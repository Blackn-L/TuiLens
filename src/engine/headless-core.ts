import { matchesCellStyle, scanTextLine } from "../core/locator.js";
import { regionWithin } from "../core/validation.js";
import { createRequire } from "node:module";
import { snapshotLineCells } from "../core/diff.js";
import {
  hexToRgb,
  MIN_FILL_CONTRAST,
  rgbChannelDiff,
  rgbToHex,
  snapshotStyleGrid,
  StyleRunCollector,
} from "../core/styles.js";
import { parseOscColorIndex, parseTerminalColor } from "../core/terminal-color.js";
import type {
  ClipboardPolicy,
  ClipboardState,
  CursorState,
  FrameAccessOptions,
  MatchStyle,
  Region,
  RendererKind,
  ResolvedTerminalProfile,
  StyleGrid,
  StyleRun,
  TerminalCell,
  TerminalEngine,
  TerminalLink,
  TerminalModes,
  TerminalSnapshot,
  TerminalState,
  TextProbe,
} from "../core/types.js";
import { TuiLensError } from "../core/errors.js";
import { defaultTerminalProfile } from "../profiles/index.js";
import { DEFAULT_TERMINAL_THEME } from "./theme.js";

const require = createRequire(import.meta.url);
const { Terminal: XtermTerminal } = require("@xterm/headless") as typeof import("@xterm/headless");
const { UnicodeGraphemesAddon } =
  require("@xterm/addon-unicode-graphemes") as typeof import("@xterm/addon-unicode-graphemes");

export const MAX_VISUAL_REPLAY_BYTES = 4 * 1024 * 1024;
export const MAX_VISUAL_REPLAY_EVENTS = 8192;
/** 单帧快照最多保留的 OSC 8 超链接数。 */
export const MAX_SNAPSHOT_LINKS = 512;
const MAX_LINK_URI_CHARS = 2048;
const MAX_LINK_ID_CHARS = 128;
/** 跟踪中的链接区间上限；按 FIFO 淘汰，避免长会话无限增长。 */
const MAX_TRACKED_LINKS = 2048;
/** 单个链接可记录的最大单元格数；超出部分不纳入 span。 */
const MAX_LINK_CELLS = 4096;
/** 所有跟踪中 span 的单元格总数预算；超限按 FIFO 淘汰最旧 span。 */
const MAX_TRACKED_LINK_CELLS = 65536;
/** 单个链接可跨越的最大行数；超出部分不纳入 span，防止异常跨度拖慢快照。 */
const MAX_LINK_LINES = 256;
/** 单次 snapshot() 收集链接时最多访问的单元格总数，防止大量 span 同步空转。 */
const MAX_LINK_COLLECT_CELLS = 262144;
/** 单个剪贴板槽解码后的字节上限（256 KiB）。 */
export const MAX_CLIPBOARD_BYTES = 256 * 1024;
/** 同时保留的剪贴板 selection 数上限。 */
const MAX_CLIPBOARD_SELECTIONS = 8;
const MAX_CLIPBOARD_SELECTION_CHARS = 8;

const BASE_PALETTE = DEFAULT_TERMINAL_THEME.palette;

function buildPalette(): string[] {
  const palette: string[] = [...BASE_PALETTE];
  const levels = [0, 95, 135, 175, 215, 255];
  const hex = (value: number): string => value.toString(16).padStart(2, "0");
  for (const red of levels) {
    for (const green of levels) {
      for (const blue of levels) palette.push(`#${hex(red)}${hex(green)}${hex(blue)}`);
    }
  }
  for (let index = 0; index < 24; index += 1) {
    const component = hex(8 + index * 10);
    palette.push(`#${component}${component}${component}`);
  }
  return palette;
}

/** xterm 默认 256 色调色板（16 个主题色 + 6×6×6 色立方 + 24 级灰阶）；冻结后作为 OSC 104 的复位来源。 */
const DEFAULT_PALETTE: readonly string[] = Object.freeze(buildPalette());

interface ReplayOutput {
  type: "output";
  data: string;
}

interface ReplayResize {
  type: "resize";
  cols: number;
  rows: number;
}

export type VisualReplayEvent = ReplayOutput | ReplayResize;

export interface VisualReplayState {
  events: VisualReplayEvent[];
  truncated: boolean;
  baseCols: number;
  baseRows: number;
  disabled: boolean;
}

/** 正在写入中的 OSC 8 链接；关闭时才固化为 span。 */
interface ActiveLink {
  uri: string;
  id?: string;
  startLine: number;
  startCol: number;
}

/** 一段由 OSC 8 声明的链接文本；坐标为缓冲区绝对行，滚动出视口后自然失效。 */
interface LinkSpan {
  uri: string;
  id?: string;
  /** 记录时所在的缓冲区；normal/alternate 的行号体系互不相干。 */
  buffer: "normal" | "alternate";
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
  /** 记录时区间内各单元格的文本；覆写后不再匹配即视为链接失效。 */
  cells: string[];
}

export interface HeadlessClipboardMetrics {
  clipboardWrites: number;
  clipboardRejected: number;
  clipboardQueries: number;
}

/** 记录可视化层挂载所需的最近输出；按事件边界淘汰，避免从 ANSI 序列中间重放。 */
class VisualReplayBuffer {
  private events: VisualReplayEvent[] = [];
  private bytes = 0;
  private truncated = false;
  private disabled = false;
  constructor(
    private baseCols: number,
    private baseRows: number,
    private readonly limit = MAX_VISUAL_REPLAY_BYTES
  ) {}

  private evict(): void {
    const removed = this.events.shift();
    if (!removed) return;
    if (removed.type === "output") {
      this.bytes -= Buffer.byteLength(removed.data);
    } else {
      // The next buffered event must be replayed from the grid state after this resize.
      this.baseCols = removed.cols;
      this.baseRows = removed.rows;
    }
    this.truncated = true;
  }

  record(event: VisualReplayEvent): void {
    if (this.disabled) return;
    if (event.type === "output" && Buffer.byteLength(event.data) > this.limit) {
      this.truncated = true;
      return;
    }
    if (this.events.length >= MAX_VISUAL_REPLAY_EVENTS) {
      this.evict();
    }
    this.events.push(event);
    if (event.type === "output") this.bytes += Buffer.byteLength(event.data);
    while (this.bytes > this.limit && this.events.length > 0) this.evict();
  }

  snapshot(): VisualReplayState {
    return {
      events: [...this.events],
      truncated: this.truncated,
      baseCols: this.baseCols,
      baseRows: this.baseRows,
      disabled: this.disabled,
    };
  }

  disable(): void {
    if (this.disabled) return;
    this.disabled = true;
    this.events.length = 0;
    this.bytes = 0;
    this.truncated = false;
  }
}

export interface HeadlessCoreOptions {
  cols: number;
  rows: number;
  onData: (data: string) => void;
  profile?: ResolvedTerminalProfile;
  scrollback?: number;
  maxVisualReplayBytes?: number;
  /** OSC 52 虚拟剪贴板策略，缺省 write-only。 */
  clipboard?: ClipboardPolicy;
}

/**
 * 默认终端解析核心：不启动浏览器，只保留 xterm VT 状态和最近输出。
 * 可视化层挂载时可从这里按序重放，之后由组合引擎保持双写。
 */
export class HeadlessTerminalCore {
  readonly renderer: RendererKind = "headless";
  private readonly terminal: InstanceType<typeof XtermTerminal>;
  private readonly profile: ResolvedTerminalProfile;
  private readonly palette: string[] = [...DEFAULT_PALETTE];
  private foreground: string = DEFAULT_TERMINAL_THEME.foreground;
  private background: string = DEFAULT_TERMINAL_THEME.background;
  private readonly replay: VisualReplayBuffer;
  private readonly listeners: { dispose(): void }[] = [];
  private cursorVisible = true;
  private cursorStyle: CursorState["style"] = "block";
  private cursorBlink = false;
  private mouseEncoding: "legacy" | "sgr" | "sgr-pixels" = "legacy";
  private kittyKeyboard = 0;
  private readonly kittyStack: number[] = [];
  private modifyOtherKeys: number | undefined;
  private closed = false;
  private readonly scrollback: number;
  private readonly clipboardPolicy: ClipboardPolicy;
  private readonly clipboard = new Map<string, ClipboardState>();
  private readonly clipboardMetrics: HeadlessClipboardMetrics = {
    clipboardWrites: 0,
    clipboardRejected: 0,
    clipboardQueries: 0,
  };
  private activeLink: ActiveLink | undefined;
  private readonly linkSpans: LinkSpan[] = [];
  /** linkSpans 中记录的单元格总数，用于 MAX_TRACKED_LINK_CELLS 预算。 */
  private trackedLinkCells = 0;

  constructor(private readonly options: HeadlessCoreOptions) {
    this.profile = options.profile ?? defaultTerminalProfile();
    const replayLimit = options.maxVisualReplayBytes ?? MAX_VISUAL_REPLAY_BYTES;
    if (!Number.isInteger(replayLimit) || replayLimit < 1 || replayLimit > MAX_VISUAL_REPLAY_BYTES) {
      throw new TuiLensError("INVALID_ARGUMENT", "maxVisualReplayBytes 必须是 1 B～4 MiB 的整数");
    }
    this.replay = new VisualReplayBuffer(options.cols, options.rows, replayLimit);
    this.scrollback = options.scrollback ?? this.profile.capabilities.scrollback ?? 2000;
    if (!Number.isInteger(this.scrollback) || this.scrollback < 0 || this.scrollback > 5000) {
      throw new TuiLensError("INVALID_PROFILE", "profile scrollback 必须是 0～5000 的整数");
    }
    this.terminal = new XtermTerminal({
      cols: options.cols,
      rows: options.rows,
      allowProposedApi: true,
      scrollback: this.scrollback,
      convertEol: false,
      drawBoldTextInBrightColors: false,
      minimumContrastRatio: 1,
      theme: {
        foreground: this.foreground,
        background: this.background,
        black: BASE_PALETTE[0]!,
        red: BASE_PALETTE[1]!,
        green: BASE_PALETTE[2]!,
        yellow: BASE_PALETTE[3]!,
        blue: BASE_PALETTE[4]!,
        magenta: BASE_PALETTE[5]!,
        cyan: BASE_PALETTE[6]!,
        white: BASE_PALETTE[7]!,
        brightBlack: BASE_PALETTE[8]!,
        brightRed: BASE_PALETTE[9]!,
        brightGreen: BASE_PALETTE[10]!,
        brightYellow: BASE_PALETTE[11]!,
        brightBlue: BASE_PALETTE[12]!,
        brightMagenta: BASE_PALETTE[13]!,
        brightCyan: BASE_PALETTE[14]!,
        brightWhite: BASE_PALETTE[15]!,
      },
    });
    this.terminal.loadAddon(new UnicodeGraphemesAddon());
    this.terminal.unicode.activeVersion = "15-graphemes";
    this.clipboardPolicy = options.clipboard ?? "write-only";
    this.listeners.push(this.terminal.onData((data) => options.onData(data)));
    this.installModeTracking();
    this.installColorTracking();
    this.installReplyHandlers();
    this.installOscExtensions();
  }

  private installModeTracking(): void {
    for (const final of ["h", "l"] as const) {
      this.listeners.push(
        this.terminal.parser.registerCsiHandler({ prefix: "?", final }, (params) => {
          for (const value of params) {
            if (value === 1006) this.mouseEncoding = final === "h" ? "sgr" : "legacy";
            if (value === 1016) this.mouseEncoding = final === "h" ? "sgr-pixels" : "legacy";
            if (value === 25) this.cursorVisible = final === "h";
            if (value === 12) this.cursorBlink = final === "h";
          }
          return false;
        })
      );
    }
    this.listeners.push(
      this.terminal.parser.registerCsiHandler({ intermediates: " ", final: "q" }, (params) => {
        const raw = params[0];
        const value = Array.isArray(raw) ? raw[0] : raw;
        switch (value) {
          case 0:
          case 1:
            this.cursorStyle = "block";
            this.cursorBlink = true;
            break;
          case 2:
            this.cursorStyle = "block";
            this.cursorBlink = false;
            break;
          case 3:
            this.cursorStyle = "underline";
            this.cursorBlink = true;
            break;
          case 4:
            this.cursorStyle = "underline";
            this.cursorBlink = false;
            break;
          case 5:
            this.cursorStyle = "bar";
            this.cursorBlink = true;
            break;
          case 6:
            this.cursorStyle = "bar";
            this.cursorBlink = false;
            break;
          default:
            break;
        }
        return false;
      })
    );
    this.listeners.push(
      this.terminal.parser.registerEscHandler({ final: "c" }, () => {
        this.mouseEncoding = "legacy";
        this.cursorVisible = true;
        this.cursorStyle = "block";
        this.cursorBlink = false;
        return false;
      })
    );
    for (const prefix of [">", "=", "<"] as const) {
      this.listeners.push(
        this.terminal.parser.registerCsiHandler({ prefix, final: "u" }, (params) => {
          const raw = params[0];
          const value = Array.isArray(raw) ? (raw[0] ?? 0) : (raw ?? 0);
          if (prefix === ">") {
            this.kittyStack.push(this.kittyKeyboard);
            this.kittyKeyboard = value;
          } else if (prefix === "<") {
            const count = Math.max(1, value);
            for (let index = 0; index < count; index += 1) this.kittyKeyboard = this.kittyStack.pop() ?? 0;
          } else {
            const mode = Array.isArray(params[1]) ? params[1][0] : (params[1] ?? 1);
            if (mode === 2) this.kittyKeyboard |= value;
            else if (mode === 3) this.kittyKeyboard &= ~value;
            else this.kittyKeyboard = value;
          }
          return false;
        })
      );
    }
    this.listeners.push(
      this.terminal.parser.registerCsiHandler({ prefix: ">", final: "m" }, (params) => {
        const raw = params[0];
        const code = Array.isArray(raw) ? raw[0] : raw;
        if (code !== 4) return false;
        const level = Array.isArray(params[1]) ? params[1][0] : params[1];
        this.modifyOtherKeys = level === undefined ? 0 : level;
        return false;
      })
    );
  }

  private installColorTracking(): void {
    this.listeners.push(
      this.terminal.parser.registerOscHandler(4, (data) => {
        const parts = data.split(";");
        for (let index = 0; index + 1 < parts.length; index += 2) {
          // 与 xterm setOrReportIndexedColor 一致：非法索引仍消耗对应的颜色槽，但不改变调色板；`?` 是查询。
          const slot = parseOscColorIndex(parts[index] ?? "");
          const spec = parts[index + 1] ?? "";
          if (slot === undefined || spec === "?") continue;
          const color = parseTerminalColor(spec);
          if (color) this.palette[slot] = color;
        }
        return false;
      })
    );
    this.listeners.push(
      this.terminal.parser.registerOscHandler(10, (data) => {
        // 与 xterm _setOrReportSpecialColor 一致：OSC 10 从前景起堆叠（槽 0 前景、槽 1 背景、槽 2 光标）；
        // 无效槽或 `?` 查询不改变对应颜色，也不移动后续槽位。光标色不在样式跟踪范围内。
        const slots = data.split(";");
        for (let index = 0; index < slots.length && index < 3; index += 1) {
          const slot = slots[index] ?? "";
          if (slot === "?") continue;
          const color = parseTerminalColor(slot);
          if (!color) continue;
          if (index === 0) this.foreground = color;
          else if (index === 1) this.background = color;
        }
        return false;
      })
    );
    this.listeners.push(
      this.terminal.parser.registerOscHandler(11, (data) => {
        // OSC 11 从背景起堆叠：只有第一槽是背景，后续槽位是光标色，不得改写前景/背景。
        const slot = data.split(";")[0] ?? "";
        if (slot === "?") return false;
        const color = parseTerminalColor(slot);
        if (color) this.background = color;
        return false;
      })
    );
    this.listeners.push(
      this.terminal.parser.registerOscHandler(104, (data) => {
        if (!data) {
          // 无参数（含 `OSC 104;`，解析后同为 ""）恢复全部 256 个槽到不可变的 xterm 默认色板。
          for (let slot = 0; slot < DEFAULT_PALETTE.length; slot += 1) this.palette[slot] = DEFAULT_PALETTE[slot]!;
          return false;
        }
        // 有参数时仅纯 ASCII 数字 0–255 有效；空段/非数字/空白/负数/小数/越界一律忽略，其他合法槽仍复位。
        for (const raw of data.split(";")) {
          const slot = parseOscColorIndex(raw);
          if (slot !== undefined) this.palette[slot] = DEFAULT_PALETTE[slot]!;
        }
        return false;
      })
    );
    this.listeners.push(
      this.terminal.parser.registerOscHandler(110, () => {
        this.foreground = DEFAULT_TERMINAL_THEME.foreground;
        return false;
      })
    );
    this.listeners.push(
      this.terminal.parser.registerOscHandler(111, () => {
        this.background = DEFAULT_TERMINAL_THEME.background;
        return false;
      })
    );
  }

  private installReplyHandlers(): void {
    const firstParam = (params: (number | number[])[]): number => {
      const value = params[0];
      return Array.isArray(value) ? (value[0] ?? 0) : (value ?? 0);
    };
    const respond = (data: string | undefined): void => {
      if (data) this.options.onData(data);
    };
    const replies = this.profile.replies;
    if (replies) {
      this.listeners.push(
        this.terminal.parser.registerCsiHandler({ final: "c" }, (params) => {
          if (firstParam(params) === 0) respond(replies.da1);
          return true;
        })
      );
      this.listeners.push(
        this.terminal.parser.registerCsiHandler({ prefix: ">", final: "c" }, (params) => {
          if (firstParam(params) === 0) respond(replies.da2);
          return true;
        })
      );
      this.listeners.push(
        this.terminal.parser.registerCsiHandler({ prefix: ">", final: "q" }, (params) => {
          if (firstParam(params) === 0) respond(replies.xtversion);
          return true;
        })
      );
    }
    const keyboard = this.profile.capabilities.keyboard;
    if (keyboard?.kitty !== undefined) {
      this.listeners.push(
        this.terminal.parser.registerCsiHandler({ prefix: "?", final: "u" }, (params) => {
          if (firstParam(params) === 0) respond(`\x1b[?${keyboard.kitty}u`);
          return true;
        })
      );
    }
  }

  private installOscExtensions(): void {
    this.listeners.push(
      this.terminal.parser.registerOscHandler(8, (data) => {
        const separator = data.indexOf(";");
        const params = separator >= 0 ? data.slice(0, separator) : "";
        const uri = separator >= 0 ? data.slice(separator + 1) : "";
        // 与 xterm 一致：params 以 ':' 分段，id 可出现在任一段（如 foo=bar:id=xxx）。
        const id = params
          .split(":")
          .find((part) => part.startsWith("id="))
          ?.slice(3);
        const cursor = this.terminal.buffer.active;
        const line = cursor.baseY + cursor.cursorY;
        const column = cursor.cursorX;
        if (this.activeLink) {
          this.finalizeLink(line, column);
        }
        if (!uri || uri.length > MAX_LINK_URI_CHARS) {
          this.activeLink = undefined;
          return false;
        }
        this.activeLink = {
          uri,
          ...(id && id.length <= MAX_LINK_ID_CHARS ? { id } : {}),
          startLine: line,
          startCol: column,
        };
        return false;
      })
    );
    this.listeners.push(
      this.terminal.parser.registerOscHandler(52, (data) => {
        this.handleClipboardSequence(data);
        return false;
      })
    );
    // normal/alternate 的行号体系互不相干；切换时旧链接无从对应，整体作废。
    this.listeners.push(
      this.terminal.buffer.onBufferChange(() => {
        this.activeLink = undefined;
        this.linkSpans.length = 0;
        this.trackedLinkCells = 0;
      })
    );
  }

  /** 结算当前链接：把 [start, end) 区间内的单元格文本固化为一个 span。 */
  private finalizeLink(endLine: number, endCol: number): void {
    const active = this.activeLink;
    if (!active) return;
    this.activeLink = undefined;
    const span = this.buildLinkSpan(active, endLine, endCol);
    // 没有任何可见非空白字符的 span 永远不会产出链接，却会占用预算并拖慢每次 snapshot。
    if (!span.cells.some((text) => text.trim())) return;
    const evictedByCount = this.linkSpans.length >= MAX_TRACKED_LINKS ? this.linkSpans.shift() : undefined;
    if (evictedByCount) this.trackedLinkCells -= evictedByCount.cells.length;
    this.trackedLinkCells += span.cells.length;
    while (this.linkSpans.length && this.trackedLinkCells > MAX_TRACKED_LINK_CELLS) {
      const evicted = this.linkSpans.shift();
      if (evicted) this.trackedLinkCells -= evicted.cells.length;
    }
    this.linkSpans.push(span);
  }

  private buildLinkSpan(active: ActiveLink, endLine: number, endCol: number): LinkSpan {
    const buffer = this.terminal.buffer.active;
    const reusableCell = buffer.getNullCell();
    const cells: string[] = [];
    let line = active.startLine;
    let column = active.startCol;
    let stopLine = line;
    let stopCol = column;
    // 终端 buffer 行数本身有界；守卫只防御异常的大跨度，按行而非单元格计数，
    // 否则 100 列终端上跨 20 行的链接就会被截断。
    while (line < endLine || (line === endLine && column < endCol)) {
      if (line - active.startLine >= MAX_LINK_LINES) break;
      if (cells.length >= MAX_LINK_CELLS) break;
      const row = buffer.getLine(line);
      const cell = row?.getCell(column, reusableCell);
      const width = cell?.getWidth() ?? 1;
      // 只记录真实字符格；宽字符的占位格不单独计数，避免两遍遍历的索引错位。
      if (width !== 0) cells.push(cell?.getChars() ?? "");
      column += Math.max(1, width);
      // 记录实际覆盖到的最后一格；守卫 break 时 span 不得超出这里。
      stopLine = line;
      stopCol = column;
      if (column >= this.terminal.cols) {
        column = 0;
        line += 1;
        stopLine = line;
        stopCol = 0;
      }
    }
    // 守卫提前 break 时 endLine/endCol 必须是实际停止位置，否则 collectLinks 会按原始跨度空转。
    return {
      uri: active.uri,
      ...(active.id === undefined ? {} : { id: active.id }),
      buffer: buffer.type,
      startLine: active.startLine,
      startCol: active.startCol,
      endLine: stopLine,
      endCol: stopCol,
      cells,
    };
  }

  /** 当前视口内的有效链接；覆写、清屏或滚动后文本不再匹配即自动失效。 */
  private collectLinks(): TerminalLink[] {
    let spans: LinkSpan[] = this.linkSpans;
    if (this.activeLink) {
      const cursor = this.terminal.buffer.active;
      const active = this.buildLinkSpan(this.activeLink, cursor.baseY + cursor.cursorY, cursor.cursorX);
      if (active.cells.some((text) => text.trim())) spans = [...this.linkSpans, active];
    }
    const buffer = this.terminal.buffer.active;
    const reusableCell = buffer.getNullCell();
    const viewportTop = buffer.viewportY;
    const links: TerminalLink[] = [];
    let visited = 0;
    for (const span of spans) {
      if (links.length >= MAX_SNAPSHOT_LINKS) break;
      if (span.buffer !== buffer.type) continue;
      if (span.endLine < viewportTop) continue;
      const viewportBottom = viewportTop + this.terminal.rows;
      if (span.startLine >= viewportBottom) continue;
      // 总访问守卫：即使大量 span 同时在视口内，也不能让单次 snapshot 空转数百万格。
      if (visited >= MAX_LINK_COLLECT_CELLS) break;
      let line = span.startLine;
      let column = span.startCol;
      let index = 0;
      let run: { text: string; startX: number; y: number; width: number } | undefined;
      const flush = (): void => {
        if (!run) return;
        // 链接内部匹配区间内的空格属于链接文本；只在行尾/离开链接/被覆写时结算，
        // 并去掉首尾多余空白、同步修正 region 起点与宽度。
        // 只修剪 ASCII 空格（宽度恒为 1）；全角空格等宽字符属于链接文本，不能按字符数扣宽度。
        const leading = run.text.length - run.text.replace(/^ +/u, "").length;
        const text = run.text.replace(/^ +/u, "").replace(/ +$/u, "");
        if (!text) {
          run = undefined;
          return;
        }
        const startX = run.startX + leading;
        // 每个被修剪的空白格宽度为 1，直接从总宽度中扣除。
        const width = run.width - (run.text.length - text.length);
        links.push({
          uri: span.uri,
          ...(span.id === undefined ? {} : { id: span.id }),
          text,
          region: { x: startX, y: run.y, width, height: 1 },
        });
        run = undefined;
      };
      while (
        (line < span.endLine || (line === span.endLine && column < span.endCol)) &&
        index < span.cells.length &&
        line - span.startLine < MAX_LINK_LINES &&
        visited < MAX_LINK_COLLECT_CELLS
      ) {
        visited += 1;
        const y = line - viewportTop;
        const row = buffer.getLine(line);
        const cell = row?.getCell(column, reusableCell);
        const chars = cell?.getChars() ?? "";
        const width = cell?.getWidth() ?? 1;
        if (width === 0) {
          column += 1;
        } else {
          const expected = span.cells[index++];
          if (chars !== expected || y < 0 || y >= this.terminal.rows) {
            flush();
          } else {
            // 空格子 getChars() 为空串；按宽度补成空格以保留在链接文本中。
            const piece = chars || (width === 1 ? " " : " ".repeat(width));
            if (run && run.y === y && run.startX + run.width === column) {
              run.text += piece;
              run.width += width;
            } else {
              flush();
              run = { text: piece, startX: column, y, width };
            }
          }
          column += width;
        }
        if (column >= this.terminal.cols) {
          column = 0;
          line += 1;
          flush();
        }
      }
      flush();
    }
    return links.slice(0, MAX_SNAPSHOT_LINKS);
  }

  private handleClipboardSequence(data: string): void {
    const parts = data.split(";");
    const rawSelection = (parts[0] ?? "").trim();
    const selection = rawSelection || "c";
    const payload = parts.slice(1).join(";");
    // 选择符会被拼入 read-write 应答发回 PTY，必须先过白名单，不能让任意字符进入 OSC 回包。
    if (!CLIPBOARD_SELECTION.test(selection)) {
      this.clipboardMetrics.clipboardRejected += 1;
      return;
    }
    if (payload === "?") {
      this.clipboardMetrics.clipboardQueries += 1;
      if (this.clipboardPolicy !== "read-write") return;
      const state = this.clipboard.get(selection);
      if (!state) return;
      this.options.onData(`\x1b]52;${state.selection};${Buffer.from(state.content, "utf8").toString("base64")}\x07`);
      return;
    }
    if (this.clipboardPolicy === "off") return;
    // 空载荷是协议定义的「清空该 selection」，不是非法 Base64。
    if (payload === "") {
      if (this.clipboard.delete(selection)) this.clipboardMetrics.clipboardWrites += 1;
      return;
    }
    if (this.clipboard.size >= MAX_CLIPBOARD_SELECTIONS && !this.clipboard.has(selection)) {
      this.clipboardMetrics.clipboardRejected += 1;
      return;
    }
    const decoded = decodeClipboardPayload(payload);
    if (!decoded) {
      this.clipboardMetrics.clipboardRejected += 1;
      return;
    }
    // decodeClipboardPayload 已保证解码结果不超过上限，超限写入在上方被整体拒绝。
    if (this.clipboard.has(selection)) this.clipboard.delete(selection);
    else if (this.clipboard.size >= MAX_CLIPBOARD_SELECTIONS)
      this.clipboard.delete(this.clipboard.keys().next().value!);
    this.clipboard.set(selection, {
      content: decoded,
      selection,
      updatedAt: new Date().toISOString(),
    });
    this.clipboardMetrics.clipboardWrites += 1;
  }

  /** 读取虚拟剪贴板；策略 off 时始终返回空内容。 */
  clipboardState(selection = "c"): ClipboardState {
    const key = normalizeClipboardSelection(selection);
    const state = this.clipboard.get(key);
    if (this.clipboardPolicy === "off") {
      return { content: "", selection: key, updatedAt: new Date(0).toISOString() };
    }
    return state ? { ...state } : { content: "", selection: key, updatedAt: new Date(0).toISOString() };
  }

  /** 测试辅助：直接写入虚拟剪贴板，绕过 OSC 52 编码；策略 off 时拒绝。 */
  setClipboardState(text: string, selection = "c"): ClipboardState {
    const key = normalizeClipboardSelection(selection);
    if (this.clipboardPolicy === "off") {
      this.clipboardMetrics.clipboardRejected += 1;
      return this.clipboardState(key);
    }
    const bytes = Buffer.from(text, "utf8");
    const truncated = bytes.length > MAX_CLIPBOARD_BYTES;
    const content = truncated ? truncateUtf8(bytes, MAX_CLIPBOARD_BYTES) : text;
    if (this.clipboard.has(key)) this.clipboard.delete(key);
    else if (this.clipboard.size >= MAX_CLIPBOARD_SELECTIONS)
      this.clipboard.delete(this.clipboard.keys().next().value!);
    this.clipboard.set(key, {
      content,
      selection: key,
      updatedAt: new Date().toISOString(),
      ...(truncated ? { truncated: true } : {}),
    });
    this.clipboardMetrics.clipboardWrites += 1;
    return { content, selection: key, updatedAt: new Date().toISOString(), ...(truncated ? { truncated: true } : {}) };
  }

  clipboardCounters(): HeadlessClipboardMetrics {
    return { ...this.clipboardMetrics };
  }

  private assertOpen(): void {
    if (this.closed) throw new TuiLensError("ENGINE_CLOSED", "终端引擎已关闭");
  }

  async write(data: string): Promise<void> {
    this.assertOpen();
    this.replay.record({ type: "output", data });
    await new Promise<void>((resolve) => {
      this.terminal.write(data, resolve);
    });
  }

  async resize(cols: number, rows: number): Promise<void> {
    this.assertOpen();
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2 || cols > 500 || rows > 250) {
      throw new TuiLensError("INVALID_SIZE", "终端尺寸必须为 2–500 列、2–250 行的整数");
    }
    this.terminal.resize(cols, rows);
    this.replay.record({ type: "resize", cols, rows });
  }

  cursor(): CursorState {
    const buffer = this.terminal.buffer.active;
    return {
      x: buffer.cursorX,
      y: buffer.baseY + buffer.cursorY - buffer.viewportY,
      visible: this.cursorVisible,
      style: this.cursorStyle,
      blink: this.cursorBlink,
    };
  }

  modes(): TerminalModes {
    return {
      alternateScreen: this.terminal.buffer.active.type === "alternate",
      bracketedPaste: this.terminal.modes.bracketedPasteMode,
      applicationCursorKeys: this.terminal.modes.applicationCursorKeysMode,
      mouseTracking: this.terminal.modes.mouseTrackingMode,
      mouseEncoding: this.mouseEncoding,
      synchronizedOutput: this.terminal.modes.synchronizedOutputMode,
      ...(this.kittyKeyboard > 0 || this.modifyOtherKeys !== undefined
        ? {
            keyboard: {
              ...(this.kittyKeyboard > 0 ? { kitty: this.kittyKeyboard } : {}),
              ...(this.modifyOtherKeys !== undefined ? { modifyOtherKeys: this.modifyOtherKeys } : {}),
            },
          }
        : {}),
    };
  }

  state(): TerminalState {
    this.assertOpen();
    return {
      cols: this.terminal.cols,
      rows: this.terminal.rows,
      modes: this.modes(),
      cursor: this.cursor(),
    };
  }

  hasText(text: string): boolean {
    this.assertOpen();
    const buffer = this.terminal.buffer.active;
    for (let y = 0; y < this.terminal.rows; y += 1) {
      if (
        buffer
          .getLine(buffer.viewportY + y)
          ?.translateToString(false)
          .includes(text)
      )
        return true;
    }
    return false;
  }

  private cellColor(
    cell: NonNullable<ReturnType<NonNullable<ReturnType<typeof this.terminal.buffer.active.getLine>>["getCell"]>>,
    foregroundSide: boolean
  ): string {
    if (foregroundSide) {
      if (cell.isFgRGB()) return `#${cell.getFgColor().toString(16).padStart(6, "0")}`;
      if (cell.isFgPalette()) return this.palette[cell.getFgColor()] ?? this.foreground;
      return this.foreground;
    }
    if (cell.isBgRGB()) return `#${cell.getBgColor().toString(16).padStart(6, "0")}`;
    if (cell.isBgPalette()) return this.palette[cell.getBgColor()] ?? this.background;
    return this.background;
  }

  probeText(text: string, region?: Region, style?: MatchStyle): TextProbe {
    this.assertOpen();
    if (!text || /[\r\n]/u.test(text)) throw new TuiLensError("INVALID_ARGUMENT", "定位文本必须非空且不能跨行");
    if (this.terminal.modes.synchronizedOutputMode) throw new TuiLensError("FRAME_PENDING", "应用的同步输出帧尚未结束");
    const buffer = this.terminal.buffer.active;
    const reusableCell = buffer.getNullCell();
    const area = region ?? { x: 0, y: 0, width: this.terminal.cols, height: this.terminal.rows };
    regionWithin(area, this.terminal.cols, this.terminal.rows);
    const matches: TextProbe["matches"] = [];
    let count = 0;
    const glyph = { text: "", width: 1 };
    for (let y = area.y; y < area.y + area.height; y++) {
      const line = buffer.getLine(buffer.viewportY + y);
      if (!line) continue;
      scanTextLine(
        text,
        area,
        (x) => {
          const cell = line.getCell(x, reusableCell);
          if (!cell) return undefined;
          glyph.width = cell.getWidth();
          glyph.text = cell.getChars();
          return glyph;
        },
        (start, end) => {
          if (style) {
            for (let x = start; x < end; x++) {
              const cell = line.getCell(x, reusableCell);
              if (
                !cell ||
                !matchesCellStyle(
                  {
                    fg: this.cellColor(cell, true),
                    bg: this.cellColor(cell, false),
                    inverse: Boolean(cell.isInverse()),
                    bold: Boolean(cell.isBold()),
                    italic: Boolean(cell.isItalic()),
                    underline: Boolean(cell.isUnderline()),
                  },
                  style
                )
              )
                return;
            }
          }
          count++;
          if (matches.length < 64) matches.push({ text, region: { x: start, y, width: end - start, height: 1 } });
        }
      );
    }
    return { count, matches };
  }

  snapshot(frameId: number, options: FrameAccessOptions = {}): TerminalSnapshot {
    this.assertOpen();
    const buffer = this.terminal.buffer.active;
    const reusableCell = buffer.getNullCell();
    const includeGrid = options.cells !== false;
    const lineCells = snapshotLineCells.get(options);
    const scrollbackLines = options.scrollback ?? 0;
    const lines: string[] = [];
    const cells: TerminalCell[][] = [];
    for (let y = 0; y < this.terminal.rows; y += 1) {
      const line = buffer.getLine(buffer.viewportY + y);
      const text = line?.translateToString(true) ?? "";
      lines.push(text);
      // ASCII maps directly to columns. Only ambiguous rows need extra history, without cell style data.
      if (line && lineCells && /[^\x00-\x7f]/u.test(text)) {
        const layout: string[] = [];
        let offset = 0;
        const length = text.replace(/[ \t]+$/u, "").length;
        while (layout.length < line.length && offset < length) {
          const cell = line.getCell(layout.length, reusableCell)!;
          const chars = cell.getChars() || " ";
          layout.push(chars);
          if (cell.getWidth() === 2) layout.push("");
          offset += chars.length;
        }
        lineCells.set(y, layout);
      }
      if (!includeGrid) continue;
      const row: TerminalCell[] = [];
      for (let x = 0; x < this.terminal.cols; x += 1) {
        const cell = line?.getCell(x, reusableCell);
        const fg = cell ? this.cellColor(cell, true) : this.foreground;
        const bg = cell ? this.cellColor(cell, false) : this.background;
        row.push({
          x,
          y,
          text: cell?.getChars() ?? "",
          width: cell?.getWidth() ?? 1,
          fg,
          bg,
          bold: Boolean(cell?.isBold()),
          italic: Boolean(cell?.isItalic()),
          underline: Boolean(cell?.isUnderline()),
          inverse: Boolean(cell?.isInverse()),
        });
      }
      cells.push(row);
    }
    // 按需采集有效样式：只有 options.styles===true（styled 视图或已开启样式跟踪的会话）才遍历 xterm 字符格。
    // 默认 compact/full/cells/diff 路径完全不进入这里：不读样式、不分配样式表、不产生字段。
    let styleGrid: StyleGrid | undefined;
    let styleRuns: StyleRun[] | undefined;
    let stylesTruncated = false;
    if (options.styles === true) {
      const cols = this.terminal.cols;
      const rows = this.terminal.rows;
      // OSC 10/11/110/111 已更新 this.foreground/background，主题必须反映当前默认色。
      // 冻结内部主题：可被 session 帧历史长期持有，绝不能让返回值把它改写成后续 diff 的假 themeChanged。
      const theme = Object.freeze({
        foreground: this.foreground.toLowerCase(),
        background: this.background.toLowerCase(),
      });
      const defaultFg = hexToRgb(theme.foreground);
      const defaultBg = hexToRgb(theme.background);
      // 每次样式快照把 ≤256 项调色板转成数字色；OSC 4/104 修改后的值也随之生效。
      const paletteRgb = this.palette.map(hexToRgb);
      const packed = new Float64Array(cols * rows);
      // 主背景投票（只投给主题/普通 app 底色）：反显格不投票；非反显格中有可见非空白字形的计入其有效 bg，
      // 空白格仅在有效 bg 与 theme.background 的通道差 < MIN_FILL_CONTRAST 时计入（高对比空白填充不篡位）。
      const backgroundVotes = new Map<number, number>();
      // 第一遍：只写 packed 与计票，不保存 run 数组/字符串，也不构造描述符对象。
      for (let y = 0; y < rows; y += 1) {
        const line = buffer.getLine(buffer.viewportY + y);
        const rowOffset = y * cols;
        for (let x = 0; x < cols; x += 1) {
          const cell = line?.getCell(x, reusableCell);
          // 直接使用 xterm 数字色：RGB 取低 24 位，调色板查当次快照的数字色表，默认色用当前主题值。
          let rawFg = defaultFg;
          let rawBg = defaultBg;
          let inverse = false;
          let flags = 0;
          if (cell) {
            if (cell.isFgRGB()) rawFg = cell.getFgColor() & 0xffffff;
            else if (cell.isFgPalette()) rawFg = paletteRgb[cell.getFgColor()] ?? defaultFg;
            if (cell.isBgRGB()) rawBg = cell.getBgColor() & 0xffffff;
            else if (cell.isBgPalette()) rawBg = paletteRgb[cell.getBgColor()] ?? defaultBg;
            inverse = Boolean(cell.isInverse());
            if (cell.isBold()) flags |= 1;
            if (cell.isItalic()) flags |= 2;
            if (cell.isUnderline()) flags |= 4;
            if (inverse) flags |= 8;
          }
          // 反显时前景与背景互换，得到实际显示色；inverse 标志另行保留用于描述符。
          const fg = inverse ? rawBg : rawFg;
          const bg = inverse ? rawFg : rawBg;
          packed[rowOffset + x] = (fg * 0x1000000 + bg) * 16 + flags;
          if (!inverse) {
            const visible = (cell?.getChars() ?? "").trim() !== "";
            if (visible || rgbChannelDiff(bg, defaultBg) < MIN_FILL_CONTRAST) {
              backgroundVotes.set(bg, (backgroundVotes.get(bg) ?? 0) + 1);
            }
          }
        }
      }
      // 平票优先主题背景：以主题票数作为初始最大值，只接受严格更高票数的其他颜色（并列取 Map 插入序最先者）。
      let baselineRgb = defaultBg;
      let bestVotes = backgroundVotes.get(defaultBg) ?? 0;
      for (const [rgb, count] of backgroundVotes) {
        if (count > bestVotes) {
          bestVotes = count;
          baselineRgb = rgb;
        }
      }
      const baselineBackground = rgbToHex(baselineRgb);
      // 第二遍：复用 packed 的 code，只重新取 cell 拿 width/chars；按连续同 code 分组，在游程边界流式 push，
      // 不缓存全屏 run（无五组 run 数组/字符串驻留）。续格（width=0）不重复输出文本，宽字符列宽仍由 lead 覆盖。
      const collector = new StyleRunCollector(theme, baselineBackground);
      for (let y = 0; y < rows; y += 1) {
        const line = buffer.getLine(buffer.viewportY + y);
        const rowOffset = y * cols;
        collector.beginRow(y);
        let runCode = -1;
        let runX = 0;
        let runWidth = 0;
        let runText = "";
        const flushRun = (): void => {
          if (runCode < 0) return;
          // 直接喂打包整数：不为每个游程解包临时 hex 对象，只有最终入选的 ≤128 个候选在 finish 转 hex。
          collector.pushPacked(runCode, runX, runWidth, runText);
          runCode = -1;
          runText = "";
        };
        for (let x = 0; x < cols; x += 1) {
          const code = packed[rowOffset + x]!;
          const cell = line?.getCell(x, reusableCell);
          const width = cell?.getWidth() ?? 1;
          if (width === 0) continue;
          const piece = cell?.getChars() || (width === 2 ? "  " : " ");
          if (runCode === code && runX + runWidth === x) {
            runWidth += width;
            runText += piece;
          } else {
            flushRun();
            runCode = code;
            runX = x;
            runWidth = width;
            runText = piece;
          }
        }
        flushRun();
      }
      styleGrid = { cols, rows, packed, theme, baselineBackground };
      const summary = collector.finish();
      styleRuns = summary.styles;
      stylesTruncated = summary.truncated;
      snapshotStyleGrid.set(options, styleGrid);
    }
    const snapshot: TerminalSnapshot = {
      frameId,
      capturedAt: new Date().toISOString(),
      cols: this.terminal.cols,
      rows: this.terminal.rows,
      text: lines.join("\n"),
      lines,
      cells,
      cursor: this.cursor(),
      modes: this.modes(),
    };
    if (scrollbackLines > 0) {
      const available = Math.max(0, buffer.viewportY);
      const wanted = Math.min(scrollbackLines, available);
      const from = available - wanted;
      const scrollback: string[] = [];
      for (let y = from; y < from + wanted; y += 1) {
        scrollback.push(buffer.getLine(y)?.translateToString(true) ?? "");
      }
      snapshot.scrollback = scrollback;
      if (scrollback.length < scrollbackLines) snapshot.scrollbackTruncated = true;
    }
    const links = this.collectLinks();
    if (links.length) snapshot.links = links;
    if (styleGrid && styleRuns) {
      // 对外返回独立副本：调用方修改 snapshot.theme 不得污染帧历史中的内部主题或后续 diff。
      snapshot.theme = { ...styleGrid.theme };
      snapshot.baselineBackground = styleGrid.baselineBackground;
      snapshot.styles = styleRuns;
      if (stylesTruncated) snapshot.stylesTruncated = true;
    }
    return snapshot;
  }

  replayState(): VisualReplayState {
    return this.replay.snapshot();
  }

  /** The visual layer is attached and receives writes directly; replay history is no longer needed. */
  disableReplayBuffer(): void {
    this.replay.disable();
  }

  async replayTo(
    engine: Pick<TerminalEngine, "write" | "resize">,
    finalSize?: { cols: number; rows: number }
  ): Promise<boolean> {
    const { events, truncated, baseCols, baseRows } = this.replayState();
    let cols = baseCols;
    let rows = baseRows;
    // Browser pages are created at the current size. Restore the original grid before
    // replaying output so data written after evicted resize events keeps its wrapping.
    await engine.resize(cols, rows);
    for (const event of events) {
      if (event.type === "output") await engine.write(event.data);
      else {
        await engine.resize(event.cols, event.rows);
        cols = event.cols;
        rows = event.rows;
      }
    }
    if (finalSize && (finalSize.cols !== cols || finalSize.rows !== rows)) {
      await engine.resize(finalSize.cols, finalSize.rows);
    }
    return truncated;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const listener of this.listeners.splice(0)) listener.dispose();
    this.terminal.dispose();
  }
}

export async function createHeadlessEngine(options: HeadlessCoreOptions): Promise<TerminalEngine> {
  const core = new HeadlessTerminalCore(options);
  return {
    renderer: core.renderer,
    write: (data) => core.write(data),
    resize: (cols, rows) => core.resize(cols, rows),
    state: async () => core.state(),
    hasText: async (text) => core.hasText(text),
    probeText: async (text, region, style) => core.probeText(text, region, style),
    snapshot: async (frameId, frame) => core.snapshot(frameId, frame),
    clipboardState: async (selection) => core.clipboardState(selection),
    setClipboardState: async (text, selection) => core.setClipboardState(text, selection),
    screenshot: async () => {
      throw new TuiLensError("BROWSER_REQUIRED", "纯无头引擎不能截图");
    },
    close: () => core.close(),
  };
}

function normalizeClipboardSelection(selection: string): string {
  const trimmed = selection.trim().slice(0, MAX_CLIPBOARD_SELECTION_CHARS);
  // 编程接口（SessionManager.clipboard/setClipboard）的宽容规范化；协议层另行严格校验。
  return CLIPBOARD_SELECTION.test(trimmed) ? trimmed : "c";
}

/** OSC 52 选择符白名单：xterm 的 c/p/s 加 0-7 缓冲区，1–8 个字符。 */
const CLIPBOARD_SELECTION = /^[cps0-7]{1,8}$/u;

/** 有界解码 OSC 52 Base64；非法或解码后超过 256 KiB 时返回 undefined。 */
function decodeClipboardPayload(payload: string): string | undefined {
  if (!payload) return undefined;
  const normalized = payload.replace(/=+$/u, "").replace(/[\r\n]/gu, "");
  if (!/^[A-Za-z0-9+/]*$/u.test(normalized)) return undefined;
  // 合法 Base64 去掉 padding 后长度不可能余 1；这种输入无法由编码器产生，直接拒绝。
  if (normalized.length % 4 === 1) return undefined;
  // Base64 每 4 个字符解码 3 字节；先按去掉 padding 的编码长度做上限预检，
  // 避免为超大输入分配解码缓冲，同时不把恰好到达上限的合法写入误判为超限。
  if (Math.floor((normalized.length * 3) / 4) > MAX_CLIPBOARD_BYTES) return undefined;
  const buffer = Buffer.from(normalized, "base64");
  if (buffer.length > MAX_CLIPBOARD_BYTES) return undefined;
  if (buffer.length === 0 && normalized.length > 0) return undefined;
  return buffer.toString("utf8");
}

/** 按字节上限截断 UTF-8，并回退到完整字符边界，避免留下半截多字节序列。 */
function truncateUtf8(bytes: Buffer, limit: number): string {
  let end = Math.min(limit, bytes.length);
  // 续字节形如 10xxxxxx；若 end 落在字符中间，向前回退到该字符首字节之前。
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
}
