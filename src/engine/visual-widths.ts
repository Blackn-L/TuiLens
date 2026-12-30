import type { IDisposable, IUnicodeVersionProvider, Terminal } from "@xterm/xterm";
import { TuiLensError } from "../core/errors.js";
import { ghosttyModule } from "./ghostty-vt.js";

interface UnicodeExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  ghostty_wasm_alloc(length: number): number;
  ghostty_unicode_codepoint_width(codepoint: number): number;
  ghostty_unicode_grapheme_width(codepoints: number, length: number, width: number): number;
}

// Low two bits hold cell width. Pass the flag values to the serialized page runtime with the ranges.
const flags = {
  width: 3,
  variation: 4,
  pictograph: 8,
  modifierBase: 16,
  combining: 32,
  linker: 64,
  consonant: 128,
} as const;

export interface VisualWidths {
  /** Each entry starts a run of codepoints with the same width and grapheme properties. */
  changes: [number, number][];
  flags: typeof flags;
}

let cached: VisualWidths | undefined;

/** 仅首次创建视觉页时查询随包的 libghostty-vt，页面之间共享结果，无需向浏览器传输 WASM。 */
export function visualWidths(): VisualWidths {
  if (cached) return cached;
  const api = new WebAssembly.Instance(ghosttyModule()).exports as UnicodeExports;
  const ptr = api.ghostty_wasm_alloc(16);
  if (!ptr) throw new TuiLensError("ENGINE_FAILED", "libghostty-vt 内存分配失败");
  const sequence = new Uint32Array(api.memory.buffer, ptr, 3);
  const result = new Uint8Array(api.memory.buffer, ptr + 12, 1);
  const joins = (length: number) => api.ghostty_unicode_grapheme_width(ptr, length, ptr + 12) === length;
  const changes: VisualWidths["changes"] = [];
  let previous = -1;
  // A codepoint can have more than one role. Ask the VT whether it joins each
  // representative sequence, including cases added after xterm's Unicode version.
  const ka = 0x915;
  const virama = 0x94d;
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    const width = api.ghostty_unicode_codepoint_width(cp);
    let properties = width;
    sequence[0] = 0x41;
    sequence[1] = cp;
    if (joins(2)) properties |= flags.combining;
    // Detect both sides of an Indic conjunct: KA + linker + KA, KA + VIRAMA + consonant.
    if (width === 0) {
      sequence[0] = ka;
      sequence[2] = ka;
      if (joins(3)) properties |= flags.linker;
    } else {
      if (!(properties & flags.combining)) {
        sequence[0] = ka;
        sequence[1] = virama;
        sequence[2] = cp;
        if (joins(3)) properties |= flags.consonant;
      }
      sequence[0] = cp;
      // Only a valid emoji variation base changes width under the opposite presentation.
      sequence[1] = width === 1 ? 0xfe0f : 0xfe0e;
      if (joins(2) && result[0] !== width) properties |= flags.variation;
      sequence[1] = 0x1f3fd; // skin tone
      if (joins(2)) properties |= flags.modifierBase;
      sequence[1] = 0x200d;
      sequence[2] = 0x1f4bb; // ZWJ + laptop
      if (joins(3)) properties |= flags.pictograph;
    }
    if (properties !== previous) changes.push([cp, properties]);
    previous = properties;
  }
  cached = { changes, flags };
  return cached;
}

/** xterm 6 的公开 parser API 没有 PRINT hook，限制内部接口的使用范围。 */
interface PrintCore {
  unicodeService: { _activeProvider: IUnicodeVersionProvider };
  _inputHandler: {
    print(data: Uint32Array, start: number, end: number): void;
    _parser: { precedingJoinState: number };
    _coreService: { decPrivateModes: { wraparound: boolean } };
    _activeBuffer: {
      x: number;
      y: number;
      ybase: number;
      lines: {
        get(row: number): {
          getString(x: number): string;
          getWidth(x: number): number;
          setCellFromCodepoint(x: number, code: number, width: number, attrs: unknown): void;
        };
      };
    };
    _curAttrData: unknown;
  };
}

declare global {
  interface Window {
    __tuilensInstallWidths(terminal: Terminal): IDisposable;
  }
}

/** Serialized into the visual page. Intercept PRINT only, after xterm has parsed control strings. */
export function installVisualWidths(config: VisualWidths): void {
  window.__tuilensInstallWidths = (terminal) => {
    const core = (terminal as unknown as { _core: PrintCore })._core;
    const input = core._inputHandler;
    const graphemes = core.unicodeService._activeProvider;
    const parser = input._parser;
    const { changes, flags } = config;
    const properties = new Uint8Array(0x110000);
    for (const [i, [start, value]] of changes.entries()) properties.fill(value, start, changes[i + 1]?.[0]);

    // xterm 6 UnicodeService uses 24 bits of state above the join and width bits.
    // Carry the Ghostty grapheme context across writes in spare bits, opaque to the addon.
    const JOIN = 1;
    const WIDTH = 6;
    const ADDON_STATE = (1 << 27) - 1;
    const VARIATION_BASE = 1 << 27;
    const MODIFIER_BASE = 1 << 28;
    const PICTOGRAPH = 1 << 29;
    const AFTER_ZWJ = 1 << 30;
    const AFTER_LINKER = 1 << 31;
    const wcwidth = (cp: number) => (properties[cp]! & flags.width) as 0 | 1 | 2;
    const charProperties = (cp: number, preceding: number): number => {
      // Ghostty 将 Latin-1 可打印字符直接写入新格，即使前一格是 Prepend。
      const props = properties[cp]!;
      const previous = cp <= 0xff ? 0 : preceding & ADDON_STATE;
      let info = graphemes.charProperties(cp, previous);
      let width = props & flags.width;
      if (props & flags.variation) info |= VARIATION_BASE;
      if (props & flags.modifierBase) info |= MODIFIER_BASE;
      if (props & flags.pictograph) info |= PICTOGRAPH;
      if (previous) {
        const modifier = cp >= 0x1f3fb && cp <= 0x1f3ff;
        if (modifier) {
          if (!(preceding & MODIFIER_BASE)) info &= ~JOIN;
        } else if (props & flags.combining || (props & flags.consonant && preceding & AFTER_LINKER)) {
          info |= JOIN;
        } else if (width && preceding & AFTER_ZWJ) {
          // Only an extended pictograph on each side of ZWJ forms a single emoji.
          if (preceding & PICTOGRAPH && info & PICTOGRAPH) info |= JOIN;
          else info &= ~JOIN;
        }
        if (cp === 0x200d) info |= AFTER_ZWJ;
        if (info & JOIN) {
          // A conjunct may contain further combining marks and ZWJ. ZWNJ breaks it.
          if (props & flags.linker || (!width && cp !== 0x200c && preceding & AFTER_LINKER)) info |= AFTER_LINKER;
          if (!(preceding & AFTER_ZWJ) && (modifier || !width)) info |= preceding & PICTOGRAPH;
          if (cp === 0xfe0e) width = 1;
          else if (cp === 0xfe0f || width > 0) width = 2;
          else width = (preceding & WIDTH) >> 1;
        }
      }
      return (info & ~WIDTH) | (width << 1);
    };
    terminal.unicode.register({ version: "ghostty", wcwidth, charProperties });
    terminal.unicode.activeVersion = "ghostty";

    const previousChars = (): string => {
      const buffer = input._activeBuffer;
      if (!buffer.x) return "";
      const line = buffer.lines.get(buffer.ybase + buffer.y);
      let x = buffer.x - 1;
      // 只有完整落在光标左侧的字符格才能交给 print 合并。
      const width = line.getWidth(x);
      if (width === 2) return "";
      if (width === 0) {
        x--;
        if (x < 0 || line.getWidth(x) !== 2) return "";
      }
      return line.getString(x);
    };
    const print = input.print.bind(input);
    const printRun = (data: Uint32Array, start: number, end: number): void => {
      const buffer = input._activeBuffer;
      const margin = input._coreService.decPrivateModes.wraparound ? Infinity : terminal.cols - 1;
      // 只处理 VT 解析后的正文。InputHandler.print 即使得到 0 宽也会对非 join 字符
      // 执行 x++，所以在调用原生 print 之前跳过孤立零宽字符，其余内容仍成段写入。
      for (let i = start; i < end; i++) {
        const cp = data[i]!;
        const width = wcwidth(cp);
        // DECAWM 关闭时按每个码位最多两格估算，到达末列前仍批量写入。
        if (width && (margin === Infinity || buffer.x + 2 * (i - start) < margin)) continue;
        if (start < i) print(data, start, i);
        if (width && buffer.x < margin) {
          start = i;
          continue;
        }
        start = i + 1;
        const preceding = parser.precedingJoinState;
        const info = charProperties(cp, preceding);
        if (!(info & JOIN)) {
          if (!width) continue;
          // 末列只能覆写一格。从续格起写时让 xterm 先清掉左侧的宽字首格。
          buffer.x = margin;
          if (width === 1) print(data, i, i + 1);
          continue;
        }
        if ((cp === 0xfe0e || cp === 0xfe0f) && !(preceding & VARIATION_BASE)) continue;
        // 宽字被裁掉后光标回到末列。若末格已有内容，组合标记仍归该格。
        const line = buffer.x === margin && buffer.lines.get(buffer.ybase + buffer.y);
        const onLast = line && (line.getWidth(margin) === 0 || line.getString(margin) !== "");
        // 扩宽超界时保留原字素和待换行位置。
        if ((onLast || buffer.x > margin) && (info & WIDTH) > (preceding & WIDTH)) continue;
        if (onLast) {
          buffer.x++;
          print(data, i, i + 1);
          buffer.x = margin;
          continue;
        }
        if (cp === 0xfe0e && (preceding & WIDTH) === 4) {
          // xterm 能在 join 时扩宽并换行，但缩窄时只改首格，需收回光标并清掉续格。
          print(data, i, i + 1);
          buffer.lines.get(buffer.ybase + buffer.y).setCellFromCodepoint(--buffer.x, 0, 1, input._curAttrData);
        } else {
          start = i;
        }
      }
      if (start < end) print(data, start, end);
    };
    let resized = false;
    input.print = (data, start, end) => {
      if (resized) {
        parser.precedingJoinState = 0;
        resized = false;
      }
      // SGR、OSC、CUP 等都会清空 xterm 的 join 状态。只从当前行实际相邻的格恢复，
      // 区分未写入的空格和显式写入的 SPACE，也能跨 write 延续字素。
      if (!parser.precedingJoinState && data[start]! > 0xff) {
        const buffer = input._activeBuffer;
        const x = buffer.x;
        const line = buffer.lines.get(buffer.ybase + buffer.y);
        const onTail = x > 0 && x < terminal.cols && line.getWidth(x - 1) === 2 && line.getWidth(x) === 0;
        // 光标退到宽字续格时，原生 print 会先擦掉首格。只在追加同一字素期间
        // 从宽字之后调用它，普通覆写仍从续格开始。VS15 缩窄时已收回一格。
        if (onTail) buffer.x++;
        for (const char of previousChars()) {
          parser.precedingJoinState = charProperties(char.codePointAt(0)!, parser.precedingJoinState);
        }
        if (onTail) {
          while (start < end && buffer.x > x) {
            const cp = data[start]!;
            if (wcwidth(cp) && !(charProperties(cp, parser.precedingJoinState) & JOIN)) break;
            printRun(data, start, start + 1);
            start++;
          }
          if (buffer.x > x) {
            buffer.x = x;
            parser.precedingJoinState = 0;
          }
        }
      }
      if (start < end) printRun(data, start, end);
    };
    return terminal.onResize(() => {
      // REP 在调用 PRINT 前要读取前一字符的宽度。等到 PRINT 才按重排后的位置恢复。
      resized = true;
    });
  };
}
