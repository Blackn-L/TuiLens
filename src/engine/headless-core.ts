import { matchesCellStyle, scanTextLine } from "../core/locator.js";
import { regionWithin } from "../core/validation.js";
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
import { GhosttyVt } from "./ghostty-vt.js";
import { assertDimensions, type VtColor, type VtCore, type VtRowAnchor, type VtStyle } from "./vt-core.js";
import { VtProtocol } from "./vt-protocol.js";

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

/** Absolute grid coordinates of a grapheme lead. A negative line means the cell was discarded. */
interface LinkCell {
  line: number;
  column: number;
  text: string;
  width: number;
}

interface LinkSpan {
  uri: string;
  id?: string;
  cells: LinkCell[];
}

interface PinnedLinkRow {
  anchor: VtRowAnchor;
  tail?: VtRowAnchor;
  cells: LinkCell[];
}

/** A resize captures the prefix while the application keeps the same OSC 8 link open. */
interface ActiveLink extends LinkSpan {
  startLine: number;
  startCol: number;
  completedRows: number;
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
 * 无头终端解析核心：只保留 libghostty-vt 状态和最近输出。
 * 可视化层挂载时可从这里按序重放，之后由组合引擎保持双写。
 */
export class HeadlessTerminalCore {
  readonly renderer: RendererKind = "headless";
  private protocol: VtProtocol | undefined;
  private readonly palette: string[] = [...DEFAULT_PALETTE];
  private foreground: string = DEFAULT_TERMINAL_THEME.foreground;
  private background: string = DEFAULT_TERMINAL_THEME.background;
  private readonly replay: VisualReplayBuffer;
  private readonly clipboardPolicy: ClipboardPolicy;
  private readonly clipboard = new Map<string, ClipboardState>();
  private readonly clipboardMetrics: HeadlessClipboardMetrics = {
    clipboardWrites: 0,
    clipboardRejected: 0,
    clipboardQueries: 0,
  };
  private activeLink: ActiveLink | undefined;
  private linkBottom: { line: number; anchor: VtRowAnchor } | undefined;
  private readonly linkSpans: LinkSpan[] = [];
  /** linkSpans 中记录的单元格总数，用于 MAX_TRACKED_LINK_CELLS 预算。 */
  private trackedLinkCells = 0;

  constructor(private readonly options: HeadlessCoreOptions) {
    assertDimensions(options.cols, options.rows, 1);
    const profile = options.profile ?? defaultTerminalProfile();
    const replayLimit = options.maxVisualReplayBytes ?? MAX_VISUAL_REPLAY_BYTES;
    if (!Number.isInteger(replayLimit) || replayLimit < 1 || replayLimit > MAX_VISUAL_REPLAY_BYTES) {
      throw new TuiLensError("INVALID_ARGUMENT", "maxVisualReplayBytes 必须是 1 B～4 MiB 的整数");
    }
    this.replay = new VisualReplayBuffer(options.cols, options.rows, replayLimit);
    const scrollback = options.scrollback ?? profile.capabilities.scrollback ?? 2000;
    if (!Number.isInteger(scrollback) || scrollback < 0 || scrollback > 5000) {
      throw new TuiLensError("INVALID_PROFILE", "profile scrollback 必须是 0～5000 的整数");
    }
    this.clipboardPolicy = options.clipboard ?? "write-only";
    this.protocol = new VtProtocol(new GhosttyVt(options.cols, options.rows, scrollback), profile, {
      onData: options.onData,
      onOsc: (code, data) => this.handleOsc(code, data),
      onScreenChange: () => {
        // normal/alternate 的行号体系互不相干；切换时旧链接无从对应。
        this.releaseLinkBottom();
        this.activeLink = undefined;
        this.linkSpans.length = 0;
        this.trackedLinkCells = 0;
      },
    });
  }

  private get stream(): VtProtocol {
    if (!this.protocol) throw new TuiLensError("ENGINE_CLOSED", "终端引擎已关闭");
    return this.protocol;
  }

  private get terminal(): VtCore {
    return this.stream.vt;
  }

  private handleOsc(code: number, data: string | undefined): void {
    if (data === undefined) {
      if (code === 52) this.clipboardMetrics.clipboardRejected++;
      if (code === 8) this.handleLink("");
    } else if (code === 52) {
      this.handleClipboardSequence(data);
    } else if (code === 8) {
      this.handleLink(data);
    } else if (code === 4) {
      // 非法索引仍消耗对应的颜色槽，查询不改变调色板。
      const parts = data.split(";");
      for (let index = 0; index + 1 < parts.length; index += 2) {
        const slot = parseOscColorIndex(parts[index]!);
        if (slot === undefined) continue;
        const color = parseTerminalColor(parts[index + 1]!);
        if (color) this.palette[slot] = color;
      }
    } else if (code === 10 || code === 11) {
      // OSC 10 从前景起堆叠，OSC 11 从背景起堆叠。无效槽或查询不移动后续槽位。
      const slots = data.split(";", 2);
      const foreground = code === 10 && parseTerminalColor(slots[0]!);
      const background = parseTerminalColor(slots[code === 10 ? 1 : 0] ?? "");
      if (foreground) this.foreground = foreground;
      if (background) this.background = background;
    } else if (code === 104) {
      if (!data) {
        for (let slot = 0; slot < DEFAULT_PALETTE.length; slot++) this.palette[slot] = DEFAULT_PALETTE[slot]!;
      } else {
        for (const raw of data.split(";")) {
          const slot = parseOscColorIndex(raw);
          if (slot !== undefined) this.palette[slot] = DEFAULT_PALETTE[slot]!;
        }
      }
    } else if (code === 110) {
      this.foreground = DEFAULT_TERMINAL_THEME.foreground;
    } else if (code === 111) {
      this.background = DEFAULT_TERMINAL_THEME.background;
    }
  }

  private releaseLinkBottom(): void {
    this.linkBottom?.anchor.dispose();
    this.linkBottom = undefined;
  }

  private syncLinkRows(): void {
    const vt = this.terminal;
    if (vt.alternateScreen) return;
    const bottom = vt.viewportTop + vt.rows - 1;
    const previous = this.linkBottom;
    if (previous) {
      // Normal scrolling advances viewportTop without renumbering existing rows.
      // Page eviction and ED3 move the old bottom too. If it was evicted, all
      // earlier cells have gone with it, even when new text at that address matches.
      const line = previous.anchor.position()?.line ?? -1;
      const removed = previous.line - line;
      if (removed > 0) {
        const active = this.activeLink;
        if (active) active.startLine -= removed;
        for (const span of active ? [...this.linkSpans, active] : this.linkSpans) {
          for (const cell of span.cells) cell.line -= removed;
        }
      }
      if (previous.line === bottom && !removed) return;
      this.releaseLinkBottom();
    }
    this.linkBottom = { line: bottom, anchor: vt.trackRow(bottom, 0) };
  }

  private handleLink(data: string): void {
    const separator = data.indexOf(";");
    const params = separator >= 0 ? data.slice(0, separator) : "";
    const uri = separator >= 0 ? data.slice(separator + 1) : "";
    const id = params
      .split(":")
      .find((part) => part.startsWith("id="))
      ?.slice(3);
    const opening = uri.length > 0 && uri.length <= MAX_LINK_URI_CHARS;
    if (!this.activeLink && !opening) return;
    if (opening) this.terminal.enableLinkHistory();
    this.syncLinkRows();
    const line = this.terminal.viewportTop + this.terminal.cursorY;
    const column = this.terminal.cursorX;
    if (this.activeLink) this.finalizeLink(line, column);
    if (!opening) return;
    this.activeLink = {
      uri,
      ...(id && id.length <= MAX_LINK_ID_CHARS ? { id } : {}),
      startLine: line,
      startCol: column,
      cells: [],
      completedRows: 0,
    };
  }

  /** 结算当前链接：把 [start, end) 区间内的单元格文本固化为一个 span。 */
  private finalizeLink(endLine: number, endCol: number): void {
    const active = this.activeLink;
    if (!active) return;
    this.activeLink = undefined;
    const span = this.buildLinkSpan(active, endLine, endCol);
    // 没有任何可见非空白字符的 span 永远不会产出链接，却会占用预算并拖慢每次 snapshot。
    if (!span.cells.some((cell) => cell.line >= 0 && cell.text.trim())) return;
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
    const vt = this.terminal;
    const viewportTop = vt.viewportTop;
    const cells = active.cells.slice();
    const limit = Math.min(endLine + 1, active.startLine + MAX_LINK_LINES - active.completedRows);
    for (let line = Math.max(0, active.startLine); line < limit && cells.length < MAX_LINK_CELLS; line++) {
      // A link opened during pending wrap starts at cols, just after the last physical cell.
      let column = line === active.startLine ? active.startCol : 0;
      const stop = line === endLine ? endCol : vt.cols;
      while (column < stop && cells.length < MAX_LINK_CELLS) {
        const cell = vt.cell(column, line - viewportTop);
        if (cell.width && !cell.spacerHead) cells.push({ line, column, text: cell.text, width: cell.width });
        column += Math.max(1, cell.width);
      }
    }
    return { uri: active.uri, ...(active.id === undefined ? {} : { id: active.id }), cells };
  }

  private resizeLinks(cols: number, rows: number): void {
    this.syncLinkRows();
    this.releaseLinkBottom();
    const vt = this.terminal;
    const top = vt.viewportTop;
    const active = this.activeLink;
    if (active) {
      const end = top + vt.cursorY;
      active.cells = this.buildLinkSpan(active, end, vt.cursorX).cells;
      active.completedRows += Math.max(0, end - active.startLine);
    }
    // Share temporary Ghostty pins across all links on each physical row.
    // Tracking every glyph separately makes native reflow quadratic on dense linked output.
    const pinned = new Map<number, PinnedLinkRow>();
    try {
      const first = top - vt.historyRows;
      for (const span of active ? [...this.linkSpans, active] : this.linkSpans) {
        let aligned = true;
        for (const cell of span.cells) {
          if (!aligned || cell.line < first || cell.line >= top + vt.rows) {
            cell.line = -1;
            continue;
          }
          const current = vt.cell(cell.column, cell.line - top);
          // A width-changing overwrite breaks the original sequence of grapheme leads.
          aligned = current.width === cell.width;
          if (!aligned || current.spacerHead || current.text !== cell.text) {
            cell.line = -1;
            continue;
          }
          let row = pinned.get(cell.line);
          if (!row) {
            row = { anchor: vt.trackRow(cell.line, 0), cells: [] };
            pinned.set(cell.line, row);
          }
          row.cells.push(cell);
        }
      }
      for (const [line, row] of pinned) {
        row.cells.sort((a, b) => a.column - b.column);
        // Narrowing can evict the start of a row while keeping its suffix. Pin the
        // last physical column of the last linked glyph, including a wide tail.
        const last = row.cells.at(-1)!;
        const tail = last.column + last.width - 1;
        if (cols < vt.cols && tail > 0) row.tail = vt.trackRow(line, tail);
      }
      this.stream.resize(cols, rows);
      this.syncLinkRows();
      const newTop = vt.viewportTop;
      for (const row of pinned.values()) this.relocateLinkRow(row, newTop);
      if (active) {
        active.startLine = newTop + vt.cursorY;
        active.startCol = vt.cursorX;
      }
    } finally {
      for (const { anchor, tail } of pinned.values()) {
        anchor.dispose();
        tail?.dispose();
      }
    }
  }

  private relocateLinkRow({ anchor, tail, cells }: PinnedLinkRow, top: number): void {
    const vt = this.terminal;
    const start = anchor.position();
    let line = start?.line ?? 0;
    let offset = -(start?.column ?? 0);
    if (!start) {
      const end = tail?.position();
      if (!end) {
        for (const cell of cells) cell.line = -1;
        return;
      }
      // Only a suffix remains. Count back to the first retained physical row.
      const last = cells.at(-1)!;
      offset = last.column + last.width - 1 - end.column;
      for (let y = 0; y < end.line; y++) offset -= vt.wrappedWidth(y - top);
    }
    // A wrapping wide glyph's spacer head consumes no source column, whereas
    // its width-zero continuation occupies one.
    for (const cell of cells) {
      while (cell.column - offset >= vt.cols - 1 && line + 1 < top + vt.rows) {
        const width = vt.wrappedWidth(line - top);
        if (!width || cell.column - offset < width) break;
        offset += width;
        line++;
      }
      cell.column -= offset;
      cell.line = cell.column >= 0 && cell.column < vt.cols ? line : -1;
    }
  }

  /** 当前视口内的有效链接；覆写、清屏或滚动后文本不再匹配即自动失效。 */
  private collectLinks(): TerminalLink[] {
    if (!this.activeLink && !this.linkSpans.length) return [];
    this.syncLinkRows();
    const vt = this.terminal;
    const viewportTop = vt.viewportTop;
    const spans = this.activeLink
      ? [...this.linkSpans, this.buildLinkSpan(this.activeLink, viewportTop + vt.cursorY, vt.cursorX)]
      : this.linkSpans;
    const links: TerminalLink[] = [];
    let visited = 0;
    for (const span of spans) {
      if (links.length >= MAX_SNAPSHOT_LINKS) break;
      if (visited >= MAX_LINK_COLLECT_CELLS) break;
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
      for (const { line, column, text, width } of span.cells) {
        if (visited++ >= MAX_LINK_COLLECT_CELLS || links.length >= MAX_SNAPSHOT_LINKS) break;
        const y = line - viewportTop;
        if (y < 0 || y >= vt.rows) continue;
        const cell = vt.cell(column, y);
        if (cell.width !== width) break;
        if (cell.spacerHead || cell.text !== text) {
          flush();
          continue;
        }
        const piece = text || " ".repeat(cell.width);
        if (run && run.y === y && run.startX + run.width === column) {
          run.text += piece;
          run.width += cell.width;
        } else {
          flush();
          run = { text: piece, startX: column, y, width: cell.width };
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

  async write(data: string): Promise<void> {
    const stream = this.stream;
    stream.write(data);
    this.replay.record({ type: "output", data });
  }

  async resize(cols: number, rows: number): Promise<void> {
    const stream = this.stream;
    assertDimensions(cols, rows);
    if ((this.activeLink || this.linkSpans.length) && (stream.vt.cols !== cols || stream.vt.rows !== rows)) {
      this.resizeLinks(cols, rows);
    } else {
      stream.resize(cols, rows);
    }
    this.replay.record({ type: "resize", cols, rows });
  }

  cursor(): CursorState {
    return this.stream.cursor();
  }

  modes(): TerminalModes {
    return this.stream.modes();
  }

  state(): TerminalState {
    return {
      cols: this.terminal.cols,
      rows: this.terminal.rows,
      modes: this.modes(),
      cursor: this.cursor(),
    };
  }

  hasText(text: string): boolean {
    const vt = this.terminal;
    vt.prepareViewport();
    for (let y = 0; y < vt.rows; y++) {
      if (vt.lineText(y, false).includes(text)) return true;
    }
    return false;
  }

  private cellColor(color: VtColor, fallback: string): string {
    if (color === undefined) return fallback;
    if (typeof color === "number") return rgbToHex(color);
    return this.palette[color.index] ?? fallback;
  }

  private cellStyle(style: VtStyle) {
    return {
      fg: this.cellColor(style.fg, this.foreground),
      bg: this.cellColor(style.bg, this.background),
      bold: style.bold,
      italic: style.italic,
      underline: style.underline,
      inverse: style.inverse,
    };
  }

  probeText(text: string, region?: Region, style?: MatchStyle): TextProbe {
    const vt = this.terminal;
    if (!text || /[\r\n]/u.test(text)) throw new TuiLensError("INVALID_ARGUMENT", "定位文本必须非空且不能跨行");
    if (vt.mode(2026)) throw new TuiLensError("FRAME_PENDING", "应用的同步输出帧尚未结束");
    const area = region ?? { x: 0, y: 0, width: vt.cols, height: vt.rows };
    regionWithin(area, vt.cols, vt.rows);
    vt.prepareViewport();
    const matches: TextProbe["matches"] = [];
    let count = 0;
    for (let y = area.y; y < area.y + area.height; y++) {
      scanTextLine(
        text,
        area,
        (x) => vt.cell(x, y),
        (start, end) => {
          if (style) {
            for (let x = start; x < end; x++) {
              if (!matchesCellStyle(this.cellStyle(vt.cell(x, y, true).style), style)) return;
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
    const vt = this.terminal;
    vt.prepareViewport();
    const includeGrid = options.cells !== false;
    const lineCells = snapshotLineCells.get(options);
    const scrollbackLines = options.scrollback ?? 0;
    const lines: string[] = [];
    const cells: TerminalCell[][] = [];
    for (let y = 0; y < vt.rows; y += 1) {
      const text = vt.lineText(y, true);
      lines.push(text);
      // ASCII maps directly to columns. Only ambiguous rows need extra history, without cell style data.
      if (lineCells && /[^\x00-\x7f]/u.test(text)) {
        const layout: string[] = [];
        let offset = 0;
        const length = text.replace(/[ \t]+$/u, "").length;
        while (layout.length < vt.cols && offset < length) {
          const cell = vt.cell(layout.length, y);
          const chars = cell.text || " ";
          layout.push(chars);
          if (cell.width === 2) layout.push("");
          offset += chars.length;
        }
        lineCells.set(y, layout);
      }
      if (!includeGrid) continue;
      const row: TerminalCell[] = [];
      for (let x = 0; x < vt.cols; x += 1) {
        const cell = vt.cell(x, y, true);
        row.push({ x, y, text: cell.text, width: cell.width, ...this.cellStyle(cell.style) });
      }
      cells.push(row);
    }
    // 仅在请求样式观察时建立有效样式表。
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
        const rowOffset = y * cols;
        for (let x = 0; x < cols; x += 1) {
          const cell = vt.cell(x, y, true);
          const { fg: fgColor, bg: bgColor, inverse, bold, italic, underline } = cell.style;
          const rawFg = typeof fgColor === "object" ? (paletteRgb[fgColor.index] ?? defaultFg) : (fgColor ?? defaultFg);
          const rawBg = typeof bgColor === "object" ? (paletteRgb[bgColor.index] ?? defaultBg) : (bgColor ?? defaultBg);
          const flags = (bold ? 1 : 0) | (italic ? 2 : 0) | (underline ? 4 : 0) | (inverse ? 8 : 0);
          // 反显时前景与背景互换，得到实际显示色；inverse 标志另行保留用于描述符。
          const fg = inverse ? rawBg : rawFg;
          const bg = inverse ? rawFg : rawBg;
          packed[rowOffset + x] = (fg * 0x1000000 + bg) * 16 + flags;
          if (!inverse) {
            const visible = cell.text.trim() !== "";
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
          const cell = vt.cell(x, y);
          const width = cell.width;
          if (width === 0) continue;
          const piece = cell.text || (width === 2 ? "  " : " ");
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
      const wanted = Math.min(scrollbackLines, vt.historyRows);
      const scrollback: string[] = [];
      for (let y = -wanted; y < 0; y++) scrollback.push(vt.lineText(y, true));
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
    this.releaseLinkBottom();
    this.protocol?.vt.dispose();
    this.protocol = undefined;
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
