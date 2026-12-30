import type { CursorState, ResolvedTerminalProfile, TerminalModes } from "../core/types.js";
import type { VtColor, VtCore, VtStyle } from "./vt-core.js";

interface ProtocolHooks {
  onData(data: string): void;
  /** An oversized string has no payload. An empty payload is a valid OSC reset. */
  onOsc(code: number, data: string | undefined): void;
  onScreenChange(): void;
}

const MAX_CSI = 512;
// Includes the entire 256 KiB clipboard after base64 encoding, plus selection and line breaks.
const MAX_CONTROL_STRING = 512 * 1024;
const mouseModes = new Map([
  [9, "x10"],
  [1000, "vt200"],
  [1002, "drag"],
  [1003, "any"],
]);

function sgrColor(code: number, color: VtColor): string {
  if (color === undefined) return "";
  if (typeof color !== "number") return ";" + code + ";5;" + color.index;
  return ";" + code + ";2;" + (color >> 16) + ";" + ((color >> 8) & 255) + ";" + (color & 255);
}

function sgr(style: VtStyle): string {
  let params = "0";
  if (style.bold) params += ";1";
  if (style.italic) params += ";3";
  if (style.underline) params += ";4";
  if (style.inverse) params += ";7";
  return "\x1b[" + params + sgrColor(38, style.fg) + sgrColor(48, style.bg) + "m";
}

/**
 * The profile owns wire replies, clipboard access and the browser-compatible OSC palette.
 * Observe only these extensions and mode transitions, passing text, SGR and cursor edits through in batches.
 * No generic WASM write-to-PTY callback: it would duplicate replies and bypass profile policy.
 */
export class VtProtocol {
  private pending = "";
  private stringKind = "";
  private body = "";
  private overflow = false;
  private cursorStyle: CursorState["style"] = "block";
  private cursorBlink = false;
  private mouseEncoding: "legacy" | "sgr" | "sgr-pixels" = "legacy";
  private mouseTracking = "none";
  private kitty = 0;
  private readonly kittyStack: number[] = [];
  private modifyOtherKeys: number | undefined;
  private top = 1;
  private bottom: number;
  private protectedCell = false;
  private activeLink = "";
  private singleShift = "";
  // Each screen has its own saved cursor. Ghostty owns the position and rendition.
  private readonly savedColumnLimits = new Map<boolean, number>();

  constructor(
    readonly vt: VtCore,
    private readonly profile: ResolvedTerminalProfile,
    private readonly hooks: ProtocolHooks
  ) {
    this.bottom = vt.rows;
  }

  cursor(): CursorState {
    return {
      x: this.vt.cursorX,
      y: this.vt.cursorY,
      visible: this.vt.mode(25),
      style: this.cursorStyle,
      blink: this.cursorBlink,
    };
  }

  modes(): TerminalModes {
    const result: TerminalModes = {
      alternateScreen: this.vt.alternateScreen,
      bracketedPaste: this.vt.mode(2004),
      applicationCursorKeys: this.vt.mode(1),
      mouseTracking: this.mouseTracking,
      mouseEncoding: this.mouseEncoding,
      synchronizedOutput: this.vt.mode(2026),
    };
    if (this.kitty || this.modifyOtherKeys !== undefined) {
      result.keyboard = {};
      if (this.kitty) result.keyboard.kitty = this.kitty;
      if (this.modifyOtherKeys !== undefined) result.keyboard.modifyOtherKeys = this.modifyOtherKeys;
    }
    return result;
  }

  resize(cols: number, rows: number): void {
    if (cols === this.vt.cols && rows === this.vt.rows) return;
    // Ghostty ends synchronized output on resize. Only the producer can commit a TuiLens frame.
    const synchronized = this.vt.mode(2026);
    this.vt.resize(cols, rows);
    if (synchronized) this.vt.write("\x1b[?2026h");
    // xterm clips the saved column on resize, even if the screen grows again before restore.
    for (const [alternate, limit] of this.savedColumnLimits) {
      this.savedColumnLimits.set(alternate, Math.min(limit, cols - 1));
    }
    this.top = 1;
    this.bottom = rows;
  }

  write(chunk: string): void {
    let data = this.pending + chunk;
    this.pending = "";
    // TextEncoder would replace a trailing high surrogate before the next PTY chunk arrives.
    const last = data.charCodeAt(data.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) {
      this.pending = data.slice(-1);
      data = data.slice(0, -1);
    }
    // String inputs can use either C1 or 7-bit introducers. Ghostty receives UTF-8.
    if (/[\x80-\x9f]/u.test(data)) {
      data = data.replace(/[\x80-\x9f]/gu, (c) => "\x1b" + String.fromCharCode(c.charCodeAt(0) - 0x40));
    }
    const controls =
      /\x1b(?:[78cNOPX\]^_]|\[([?=<>]?)([0-9;:]*)([ "$]?[chlnpqrsu]|!p)|\[>([0-9;:]*)m|\[0*([JK])|(?:\[[0-?]*[ -/]*)?$)/gu;
    let pos = 0;
    while (pos < data.length) {
      if (this.stringKind) {
        pos = this.consumeString(data, pos);
        continue;
      }
      controls.lastIndex = pos;
      const match = controls.exec(data);
      if (this.singleShift && match?.index !== pos) {
        // Only a printable character consumes SS2/SS3. Skip pass-through controls such as SGR.
        const raw = data.slice(pos, match?.index);
        if (raw.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|[ -/]*[0-~])|[\x00-\x1f\x7f]/gu, "")) this.singleShift = "";
      }
      if (!match) {
        this.vt.write(data.slice(pos));
        return;
      }
      const start = pos;
      const sequence = match[0];
      pos = controls.lastIndex;
      if (match[5]) {
        this.vt.write(data.slice(start, match.index));
        // Delayed wrap places the insertion point past the last cell. EL0 has nothing to erase.
        if (this.vt.cursorX !== this.vt.cols) this.vt.write(sequence);
        else if (match[5] === "J") this.eraseBelow();
      } else if (sequence === "\x1bN" || sequence === "\x1bO") {
        this.vt.write(data.slice(start, pos));
        this.singleShift = sequence;
      } else if (sequence === "\x1b7" || sequence === "\x1b8") {
        this.vt.write(data.slice(start, pos));
        this.onCursorSaveRestore(sequence === "\x1b7", this.vt.alternateScreen);
      } else if (match[3] || match[4] !== undefined) {
        const wasAlt = this.vt.alternateScreen;
        if (!wasAlt && match[1] === "?" && match[3] === "h" && /(?:^|;)(?:47|1047|1049)(?:;|$)/u.test(match[2]!)) {
          this.vt.write(data.slice(start, match.index));
          this.vt.preserveHistory();
          this.vt.write(sequence);
        } else {
          this.vt.write(data.slice(start, pos));
        }
        this.csi(match[1] ?? ">", match[2] ?? match[4]!, match[3] ?? "m", wasAlt);
        if (wasAlt !== this.vt.alternateScreen) {
          this.activeLink = "";
          this.hooks.onScreenChange();
        }
      } else if (sequence === "\x1bc") {
        this.vt.write(data.slice(start, pos));
        this.cursorStyle = "block";
        this.cursorBlink = false;
        this.mouseEncoding = "legacy";
        this.mouseTracking = "none";
        this.activeLink = "";
        this.savedColumnLimits.clear();
        this.resetAttributes();
        this.hooks.onScreenChange();
      } else if (sequence.length === 2 && sequence[1] !== "[") {
        this.vt.write(data.slice(start, match.index));
        this.stringKind = sequence[1]!;
      } else {
        // Hold only an incomplete CSI/ESC. A malformed, overlong sequence goes to the VT as-is.
        this.vt.write(data.slice(start, match.index));
        if (sequence.length <= MAX_CSI) this.pending = sequence + this.pending;
        else this.vt.write(sequence);
        return;
      }
    }
  }

  private onCursorSaveRestore(save: boolean, wasAlt: boolean): void {
    const vt = this.vt;
    if (save) {
      // A saved insertion point can be one past the right edge until the first resize.
      this.savedColumnLimits.set(wasAlt, vt.cols);
      return;
    }
    // DECRC restores a physical cell. CHA cancels Ghostty's delayed wrap without
    // changing the restored row, SGR or the application's saved cursor.
    const last = vt.cols - 1;
    const limit = Math.min(last, this.savedColumnLimits.get(vt.alternateScreen) ?? last);
    if (vt.cursorX > limit) vt.write("\x1b[" + (limit + 1) + "G");
  }

  private eraseBelow(): void {
    const vt = this.vt;
    const y = vt.cursorY;
    if (y + 1 === vt.rows) return;
    // Ghostty ED0 includes the last physical column and cancels delayed wrap. Repaint
    // just that grapheme to re-arm wrap without borrowing the application's DECSC slot.
    const wide = vt.cell(vt.cols - 1, y).width === 0;
    const x = vt.cols - (wide ? 2 : 1);
    const { text, style } = vt.cell(x, y, true);
    const original = sgr(style);
    const pen = sgr(vt.cursorStyle());
    const resume = style.underline ? "" : this.activeLink;
    let data = "\x1b[J";
    if (wide) data += "\x1b[D";
    if (resume) data += "\x1b]8;;\x07";
    if (original !== pen) data += original;
    // SS2 uses G2 for one character, leaving the application's current GL selected.
    const ascii = text.charCodeAt(0) < 0x80;
    if (ascii) data += "\x1bN";
    vt.write(data + text);
    if (ascii && vt.cell(x, y).text[0] !== text[0]) {
      // Ghostty's only ASCII remaps are UK '#' and DEC graphics. Temporarily
      // designate ASCII in G2 and restore the designation identified by the remap.
      const g2 = text[0] === "#" ? "A" : "0";
      vt.write("\x1b[" + (x + 1) + "G\x1b*B\x1bN" + text + "\x1b*" + g2);
    }
    vt.write((original !== pen ? pen : "") + resume + this.singleShift);
  }

  private resetAttributes(): void {
    this.top = 1;
    this.bottom = this.vt.rows;
    this.protectedCell = false;
    this.singleShift = "";
  }

  private consumeString(data: string, start: number): number {
    const osc = this.stringKind === "]";
    const end = osc ? /[\x07\x18\x1a\x1b]/gu : /[\x18\x1a\x1b]/gu;
    end.lastIndex = start;
    const stop = end.exec(data);
    const until = stop?.index ?? data.length;
    // Ignore image data (APC/DCS/OSC 1337); the visual layer receives the unmodified replay.
    if (!this.overflow && (osc || this.stringKind === "P")) {
      const remaining = MAX_CONTROL_STRING - this.body.length;
      this.body += data.slice(start, Math.min(until, start + remaining + 1));
      this.overflow = this.body.length > MAX_CONTROL_STRING;
    }
    if (!stop) return until;
    const kind = this.stringKind;
    const body = this.body;
    const overflow = this.overflow;
    this.stringKind = "";
    this.body = "";
    this.overflow = false;
    if (stop[0] === "\x18" || stop[0] === "\x1a") return until + 1;
    if (osc) {
      const separator = body.indexOf(";");
      const command = separator === -1 ? body : body.slice(0, separator);
      if (/^\d+$/u.test(command)) {
        const code = Number(command);
        const payload = separator === -1 ? "" : body.slice(separator + 1);
        // Let the VT mark actual linked cells, including wide continuations and spaces.
        // Snapshot URI and ID budgets are applied independently by the OSC hook.
        if (code === 8) {
          const sequence = overflow ? "\x1b]8;;\x07" : "\x1b]" + body + "\x07";
          const uri = payload?.indexOf(";") ?? -1;
          this.activeLink = payload && uri >= 0 && uri + 1 < payload.length ? sequence : "";
          this.vt.write(sequence);
        }
        this.hooks.onOsc(code, overflow ? undefined : payload);
      }
    } else if (kind === "P" && body.startsWith("$q") && !overflow) {
      this.reportSetting(body.slice(2));
    }
    // An ESC terminates a string and starts the next escape, including ST split across two writes.
    return stop[0] === "\x1b" ? until : until + 1;
  }

  private csi(prefix: string, raw: string, final: string, wasAlt: boolean): void {
    if (raw.length > MAX_CSI) return;
    const params = raw.split(";").map((param) => Math.min(Number(param.split(":")[0]), 0x7fffffff));
    const value = params[0]!;
    const command = prefix + final;
    if (command === "?h" || command === "?l") {
      const set = final === "h";
      for (const mode of params) {
        if (mode === 1048 || mode === 1049) this.onCursorSaveRestore(set, wasAlt);
        if (mode === 12) this.cursorBlink = set;
        if (mode === 1006) this.mouseEncoding = set ? "sgr" : "legacy";
        if (mode === 1016) this.mouseEncoding = set ? "sgr-pixels" : "legacy";
        const mouse = mouseModes.get(mode);
        if (mouse) this.mouseTracking = set ? mouse : "none";
      }
    } else if (command === "s" || command === "u") {
      this.onCursorSaveRestore(command === "s", wasAlt);
    } else if (command === "!p") {
      // DECSTR already reset margins, rendition and cursor modes in Ghostty. The profile
      // also resets focus reporting, bracketed paste and synchronized output.
      this.vt.write("\x1b[?1004;2004;2026l");
      this.resetAttributes();
    } else if (command === " q" && value <= 6) {
      this.cursorStyle = value < 3 ? "block" : value < 5 ? "underline" : "bar";
      this.cursorBlink = value === 0 || value % 2 === 1;
    } else if (command === '"q') {
      this.protectedCell = value === 1;
    } else if (command === "r") {
      const top = value || 1;
      const bottom = Math.min(params[1] || this.vt.rows, this.vt.rows);
      if (top < bottom) {
        this.top = top;
        this.bottom = bottom;
      }
    } else if (command === ">u") {
      this.kittyStack.push(this.kitty);
      this.kitty = value;
    } else if (command === "<u") {
      const index = this.kittyStack.length - Math.max(1, value);
      this.kitty = this.kittyStack[index] ?? 0;
      this.kittyStack.length = Math.max(0, index);
    } else if (command === "=u") {
      if (params[1] === 2) this.kitty |= value;
      else if (params[1] === 3) this.kitty &= ~value;
      else this.kitty = value;
    } else if (command === ">m" && value === 4) {
      this.modifyOtherKeys = params[1] ?? 0;
    } else {
      this.reply(command, value);
    }
  }

  private reply(command: string, value: number): void {
    let reply: string | undefined;
    if (command === "$p" || command === "?$p") {
      const ansi = command === "$p";
      reply = "\x1b[" + (ansi ? "" : "?") + value + ";" + this.modeStatus(value, ansi) + "$y";
    } else if (command === "n" && value === 5) {
      reply = "\x1b[0n";
    } else if ((command === "n" || command === "?n") && value === 6) {
      reply = "\x1b[" + (command === "?n" ? "?" : "") + (this.vt.cursorY + 1) + ";" + (this.vt.cursorX + 1) + "R";
    } else if (value === 0) {
      const replies = this.profile.replies;
      if (command === "c") reply = replies.da1;
      if (command === ">c") reply = replies.da2;
      if (command === ">q") reply = replies.xtversion;
      const kitty = this.profile.capabilities.keyboard?.kitty;
      if (command === "?u" && kitty !== undefined) reply = "\x1b[?" + kitty + "u";
    }
    if (reply) this.hooks.onData(reply);
  }

  /** DECRQM follows the exposed profile contract. Mouse protocols and encodings are mutually exclusive. */
  private modeStatus(mode: number, ansi: boolean): number {
    const status = (enabled: boolean) => (enabled ? 1 : 2);
    if (ansi) {
      if (mode === 2) return 4;
      if (mode === 12) return 3;
      return mode === 4 || mode === 20 ? status(this.vt.mode(mode, true)) : 0;
    }
    if (mode === 8) return 3;
    if (mode === 67 || mode === 1005 || mode === 1015) return 4;
    if (mode === 12) return status(this.cursorBlink);
    if (mode === 1048) return 1;
    if (mode === 47 || mode === 1047 || mode === 1049) return status(this.vt.alternateScreen);
    if (mouseModes.has(mode)) return status(this.mouseTracking === mouseModes.get(mode));
    if (mode === 1006) return status(this.mouseEncoding === "sgr");
    if (mode === 1016) return status(this.mouseEncoding === "sgr-pixels");
    return [1, 6, 7, 25, 45, 66, 1004, 2004, 2026].includes(mode) ? status(this.vt.mode(mode)) : 0;
  }

  private reportSetting(request: string): void {
    let setting: string | undefined;
    if (request === '"q') setting = Number(this.protectedCell) + '"q';
    if (request === '"p') setting = '61;1"p';
    if (request === "r") setting = this.top + ";" + this.bottom + "r";
    if (request === "m") setting = "0m";
    if (request === " q") {
      const shape = this.cursorStyle === "block" ? 2 : this.cursorStyle === "underline" ? 4 : 6;
      setting = shape - Number(this.cursorBlink) + " q";
    }
    this.hooks.onData("\x1bP" + (setting ? "1$r" + setting : "0$r") + "\x1b\\");
  }
}
