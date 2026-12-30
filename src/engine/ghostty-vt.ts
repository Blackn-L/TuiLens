import { readFileSync } from "node:fs";
import { TuiLensError } from "../core/errors.js";
import type { VtCell, VtColor, VtCore, VtRowAnchor, VtStyle } from "./vt-core.js";

/** wasm32 ABI subset of ghostty/vt/{terminal,render,grid_ref}.h at vt-1.1.0. */
interface GhosttyExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  ghostty_type_json(): number;
  ghostty_wasm_alloc(length: number): number;
  ghostty_wasm_free(ptr: number, length: number): void;
  ghostty_terminal_new(allocator: number, out: number, cols: number, rows: number): number;
  ghostty_terminal_free(terminal: number): void;
  ghostty_terminal_get(terminal: number, key: number, out: number): number;
  ghostty_terminal_set(terminal: number, key: number, value: number): number;
  ghostty_terminal_vt_write(terminal: number, bytes: number, length: number): void;
  ghostty_terminal_resize(
    terminal: number,
    cols: number,
    rows: number,
    pixelWidth: number,
    pixelHeight: number
  ): number;
  ghostty_terminal_grid_ref(terminal: number, point: number, out: number): number;
  ghostty_terminal_grid_ref_track(terminal: number, point: number, out: number): number;
  ghostty_tracked_grid_ref_point(ref: number, tag: number, coordinate: number): number;
  ghostty_tracked_grid_ref_free(ref: number): void;
  ghostty_grid_ref_row(ref: number, out: number): number;
  ghostty_row_get(row: bigint, key: number, out: number): number;
  ghostty_grid_ref_cell(ref: number, out: number): number;
  ghostty_grid_ref_graphemes(ref: number, out: number, capacity: number, written: number): number;
  ghostty_grid_ref_style(ref: number, out: number): number;
  ghostty_render_state_new(allocator: number, out: number): number;
  ghostty_render_state_free(state: number): void;
  ghostty_render_state_update(state: number, terminal: number): number;
  ghostty_render_state_clean(state: number): number;
  ghostty_render_state_get(state: number, key: number, out: number): number;
  ghostty_render_state_row_iterator_new(allocator: number, out: number): number;
  ghostty_render_state_row_iterator_free(iterator: number): void;
  ghostty_render_state_row_iterator_next(iterator: number): number;
  ghostty_render_state_row_get(iterator: number, key: number, out: number): number;
}

const Data = { cursorX: 3, cursorY: 4, pendingWrap: 5, activeScreen: 6, cursorStyle: 10, history: 15, mode: 37 };
const Option = { historyBytes: 28, historyLines: 29, modeDefault: 34, mode: 35 };
const Point = { active: 0, screen: 2, history: 3 };
const ROW_WRAP = 1;
const ROW_WRAP_CONTINUATION = 2;
const ORIGIN = 6;
const WRAPAROUND = 7;
const ALT_BUFFER = 47;
const ROW_ITERATOR = 4;
const CELLS_RAW = 5;
const GRAPHEME_MODE = 2027;
const SCRATCH_SIZE = 128;
const BUFFER_SIZE = 65536;
const encoder = new TextEncoder();
const plain: VtStyle = {
  fg: undefined,
  bg: undefined,
  bold: false,
  italic: false,
  underline: false,
  inverse: false,
};
const linked: VtStyle = { ...plain, underline: true };

function check(result: number): void {
  if (result !== 0) throw new TuiLensError("ENGINE_FAILED", "libghostty-vt 操作失败", { result });
}

interface BitField {
  lsb: number;
  width: number;
}

// Raw cells are not ABI-stable. Derive the two 32-bit word layouts once from this build's manifest.
function readCellLayout(api: GhosttyExports) {
  const start = api.ghostty_type_json();
  const memory = new Uint8Array(api.memory.buffer);
  const manifest = JSON.parse(new TextDecoder().decode(memory.subarray(start, memory.indexOf(0, start))));
  const { content_tag, content, wide, style_id, hyperlink } = manifest.types.GhosttyCell.bits as Record<
    "content_tag" | "content" | "wide" | "style_id" | "hyperlink",
    BitField
  >;
  return {
    tagShift: content_tag.lsb,
    tagMask: (1 << content_tag.width) - 1,
    contentShift: content.lsb,
    contentMask: (1 << content.width) - 1,
    wideShift: wide.lsb - 32,
    wideMask: (1 << wide.width) - 1,
    styleShift: style_id.lsb,
    styleMask: (1 << style_id.width) - 1,
    hyperlinkMask: 1 << (hyperlink.lsb - 32),
  };
}

let compiled: WebAssembly.Module | undefined;
let layout: ReturnType<typeof readCellLayout> | undefined;

/** Share the compiled module across terminals and visual width queries, never their mutable memory. */
export function ghosttyModule(): WebAssembly.Module {
  // Resolve relative to the installed package even in a separate tsc --outDir or a different cwd.
  compiled ??= new WebAssembly.Module(readFileSync(new URL(import.meta.resolve("#ghostty-vt"))));
  return compiled;
}

function instantiate(): GhosttyExports {
  const api = new WebAssembly.Instance(ghosttyModule()).exports as GhosttyExports;
  layout ??= readCellLayout(api);
  return api;
}

/** One isolated, import-free WASM instance per terminal. Only the compiled module and layout are shared. */
export class GhosttyVt implements VtCore {
  private readonly api = instantiate();
  private readonly bits = layout!;
  private readonly scratch = this.api.ghostty_wasm_alloc(SCRATCH_SIZE + BUFFER_SIZE);
  private readonly bytes = this.scratch + SCRATCH_SIZE;
  private readonly terminal: number;
  private memory = new DataView(this.api.memory.buffer);
  private render = 0;
  private iterator = 0;
  private readonly rowPointers: number[] = [];
  private readonly current: VtCell = { text: "", width: 1, style: plain, spacerHead: false };
  private lastStyleRow = -1;
  private lastStyleId = 0;
  private lastStyle = plain;
  private primaryX = 0;
  private primaryY = 0;
  private linkHistory = false;

  constructor(
    public cols: number,
    public rows: number,
    private readonly scrollback: number
  ) {
    if (!this.scratch) throw new TuiLensError("ENGINE_FAILED", "libghostty-vt 内存分配失败");
    check(this.api.ghostty_terminal_new(0, this.scratch, cols, rows));
    this.refreshMemory();
    this.terminal = this.memory.getUint32(this.scratch, true);
    // GhosttyModeConfig is { uint16 mode, bool value }. Enable UAX #29 initially and after RIS.
    this.set(Option.modeDefault, GRAPHEME_MODE | (1 << 16));
    this.set(Option.mode, GRAPHEME_MODE | (1 << 16));
    this.set(Option.historyBytes, scrollback ? 0xffffffff : 0);
    this.configureHistory(cols);
  }

  private configureHistory(cols: number): void {
    // Ghostty evicts whole pages. Keep one extra page internally, cap public history to the requested row count.
    this.set(Option.historyLines, this.scrollback ? this.scrollback + Math.ceil(65536 / cols) : 0);
  }

  enableLinkHistory(): void {
    if (this.scrollback || this.linkHistory || this.alternateScreen) return;
    // A zero byte limit makes Ghostty reuse viewport coordinates on every scroll.
    // The smallest positive limit enables page-granular eviction. historyRows still
    // exposes zero rows and resizePrimary prunes the hidden prefix before growing.
    this.set(Option.historyBytes, 1);
    this.linkHistory = true;
  }

  private refreshMemory(): void {
    // memory.grow detaches all previous views. Refresh after every potentially allocating call.
    if (this.memory.buffer !== this.api.memory.buffer) this.memory = new DataView(this.api.memory.buffer);
  }

  private set(option: number, value: number): void {
    this.memory.setUint32(this.scratch, value, true);
    check(this.api.ghostty_terminal_set(this.terminal, option, this.scratch));
    this.refreshMemory();
  }

  private get(key: number): number {
    // Narrow integer and bool outputs write just the low bytes.
    this.memory.setUint32(this.scratch, 0, true);
    check(this.api.ghostty_terminal_get(this.terminal, key, this.scratch));
    return this.memory.getUint32(this.scratch, true);
  }

  get cursorX(): number {
    // TuiLens exposes the insertion point one past the right margin until the next printable character.
    return this.get(Data.pendingWrap) ? this.cols : this.get(Data.cursorX);
  }

  get cursorY(): number {
    return this.get(Data.cursorY);
  }

  get alternateScreen(): boolean {
    return this.get(Data.activeScreen) === 1;
  }

  get viewportTop(): number {
    return this.get(Data.history);
  }

  get historyRows(): number {
    return Math.min(this.scrollback, this.viewportTop);
  }

  preserveHistory(): void {
    this.primaryX = this.cursorX;
    this.primaryY = this.cursorY;
  }

  mode(number: number, ansi = false): boolean {
    this.memory.setUint16(this.scratch, number | (ansi ? 0x8000 : 0), true);
    check(this.api.ghostty_terminal_get(this.terminal, Data.mode, this.scratch));
    return this.memory.getUint8(this.scratch + 2) !== 0;
  }

  private invalidate(): void {
    this.rowPointers.length = 0;
    this.lastStyleRow = -1;
  }

  write(data: string): void {
    if (!data) return;
    this.invalidate();
    let offset = 0;
    while (offset < data.length) {
      const target = new Uint8Array(this.memory.buffer, this.bytes, BUFFER_SIZE);
      const { read, written } = encoder.encodeInto(data.slice(offset), target);
      this.api.ghostty_terminal_vt_write(this.terminal, this.bytes, written);
      this.refreshMemory();
      offset += read;
    }
  }

  resize(cols: number, rows: number): void {
    if (cols === this.cols && rows === this.rows) return;
    this.invalidate();
    const origin = this.mode(ORIGIN);
    const wrap = this.mode(WRAPAROUND);
    const alt = this.alternateScreen;
    const x = this.cursorX;
    const y = this.cursorY;
    const mode47 = alt && this.mode(ALT_BUFFER);
    // CUP must address physical rows even when the application has set margins and DECOM.
    if (origin) this.set(Option.mode, ORIGIN);
    try {
      if (alt) {
        // Ghostty resizes both screens, but its grid API only addresses the active one.
        // Mode 47 copies the cursor without clearing either screen or touching DECSC.
        this.write("\x1b[?47l");
        this.position(this.primaryX, this.primaryY);
      }
      this.resizePrimary(cols, rows, alt ? this.primaryX : x);
      this.configureHistory(cols);
    } finally {
      if (this.mode(WRAPAROUND) !== wrap) this.set(Option.mode, WRAPAROUND | (Number(wrap) << 16));
      if (alt) {
        this.preserveHistory();
        this.write("\x1b[?47h");
        if (!mode47) this.set(Option.mode, ALT_BUFFER);
        this.position(x, y);
      }
      if (origin) this.set(Option.mode, ORIGIN | (1 << 16));
    }
  }

  private position(x: number, y: number): void {
    this.write("\x1b[" + (y + 1) + ";" + (x + 1) + "H");
  }

  private wraps(y: number, key = ROW_WRAP): boolean {
    const row = this.scratch + 48;
    check(this.api.ghostty_grid_ref_row(this.gridRef(0, y), row));
    check(this.api.ghostty_row_get(this.memory.getBigUint64(row, true), key, this.scratch));
    return this.memory.getUint8(this.scratch) !== 0;
  }

  private breakWrap(y: number): void {
    // At column zero OSC 133 A breaks the wrap from the preceding row. C immediately
    // removes the prompt mark. No cells are rewritten and the pen is left intact.
    this.position(0, y);
    this.write("\x1b]133;A\x07\x1b]133;C\x07");
  }

  private resizePrimary(cols: number, rows: number, cursorX: number): void {
    // A height reduction can itself evict rows before they would join at the new width.
    if (rows < this.rows) this.resizeGrid(this.cols, rows);
    const height = this.rows;
    const history = this.historyRows;
    const prune = this.viewportTop > history;
    const x = Math.min(cursorX, cols - 1);
    const y = this.cursorY;
    let first = y;
    let last = y;
    if (cols !== this.cols) {
      while (first > -history && this.wraps(first - 1)) first--;
      while (last < height - 1 && this.wraps(last)) last++;
    }
    // The application redraws the logical line containing the cursor. Other logical lines
    // still reflow. When the cursor owns the entire buffer Ghostty can clip it directly.
    const reflow = first > -history || last < height - 1;
    const edit = reflow && (cols < this.cols || first !== last);
    const pull = prune ? history : Math.max(0, -first);
    if (pull) {
      // Ghostty pulls history only with the cursor on the bottom row. Keep it there on
      // the way back too, so that trailing blank rows cannot be trimmed from the viewport.
      if (y !== height - 1) this.position(0, height - 1);
      this.resizeGrid(this.cols, height + pull);
    }
    // The page containing the first retained row may also hold an evicted prefix.
    // Physically remove that prefix before reflow can join it to the retained text.
    if (prune) this.write("\x1b[3J");
    // A retained row can still claim continuity with an evicted predecessor.
    // Narrowing would then leave its first fragment outside the enlarged viewport.
    if (cols < this.cols && !this.viewportTop && this.wraps(0, ROW_WRAP_CONTINUATION)) this.breakWrap(0);
    if (edit) this.prepareCursorLine(first + pull, last + pull, cols);
    if (pull) {
      if (this.cursorY !== this.rows - 1) this.position(0, this.rows - 1);
      this.resizeGrid(this.cols, height);
    }
    if (this.cursorX !== x || this.cursorY !== y) this.position(x, y);
    if (cols !== this.cols && this.mode(WRAPAROUND) !== reflow) {
      this.set(Option.mode, WRAPAROUND | (Number(reflow) << 16));
    }
    if (cols !== this.cols || rows !== height) this.resizeGrid(cols, rows);
    if (this.cursorX !== x) this.position(x, this.cursorY);
  }

  private prepareCursorLine(first: number, last: number, cols: number): void {
    if (cols > this.cols) {
      for (let y = first + 1; y <= last; y++) this.breakWrap(y);
      return;
    }
    // EL removes the clipped suffix (including a bisected wide glyph) and ends each
    // soft wrap. An erased cell with a background would itself reflow, so erase with
    // the default background and restore only that attribute, leaving DECSC untouched.
    const bg = this.cursorStyle().bg;
    if (bg !== undefined) this.write("\x1b[49m");
    for (let y = first; y <= last; y++) {
      this.position(cols, y);
      this.write("\x1b[K");
    }
    if (typeof bg === "number") {
      this.write("\x1b[48;2;" + (bg >> 16) + ";" + ((bg >> 8) & 255) + ";" + (bg & 255) + "m");
    } else if (bg) {
      this.write("\x1b[48;5;" + bg.index + "m");
    }
  }

  private resizeGrid(cols: number, rows: number): void {
    // Pixel reports come only from the visual renderer. The VT uses unit-sized cells.
    check(this.api.ghostty_terminal_resize(this.terminal, cols, rows, 1, 1));
    this.refreshMemory();
    this.cols = cols;
    this.rows = rows;
  }

  prepareViewport(): void {
    if (this.rowPointers.length === this.rows) return;
    const api = this.api;
    if (!this.render) {
      check(api.ghostty_render_state_new(0, this.scratch));
      check(api.ghostty_render_state_row_iterator_new(0, this.scratch + 4));
      this.refreshMemory();
      this.render = this.memory.getUint32(this.scratch, true);
      this.iterator = this.memory.getUint32(this.scratch + 4, true);
    }
    check(api.ghostty_render_state_update(this.render, this.terminal));
    this.refreshMemory();
    // A row view lives until the next render-state update. No per-cell WASM calls for ordinary text.
    this.memory.setUint32(this.scratch, this.iterator, true);
    check(api.ghostty_render_state_get(this.render, ROW_ITERATOR, this.scratch));
    this.rowPointers.length = 0;
    while (api.ghostty_render_state_row_iterator_next(this.iterator)) {
      check(api.ghostty_render_state_row_get(this.iterator, CELLS_RAW, this.scratch));
      this.rowPointers.push(this.memory.getUint32(this.scratch, true));
    }
    check(api.ghostty_render_state_clean(this.render));
  }

  private point(x: number, y: number, tag: number): number {
    // GhosttyPoint { tag, ...padding, uint16 x, ...padding, uint32 y }.
    const point = this.scratch + 8;
    this.memory.setUint32(point, tag, true);
    this.memory.setUint16(point + 8, x, true);
    this.memory.setUint32(point + 12, y, true);
    return point;
  }

  private gridRef(x: number, y: number): number {
    const point = y < 0 ? this.point(x, this.viewportTop + y, Point.history) : this.point(x, y, Point.active);
    const ref = this.scratch + 32;
    check(this.api.ghostty_terminal_grid_ref(this.terminal, point, ref));
    return ref;
  }

  trackRow(line: number, column: number): VtRowAnchor {
    check(
      this.api.ghostty_terminal_grid_ref_track(this.terminal, this.point(column, line, Point.screen), this.scratch)
    );
    this.refreshMemory();
    const ref = this.memory.getUint32(this.scratch, true);
    return {
      position: () => {
        const result = this.api.ghostty_tracked_grid_ref_point(ref, Point.screen, this.scratch);
        if (result === -4) return undefined; // GHOSTTY_NO_VALUE: row pruned during resize.
        check(result);
        return {
          column: this.memory.getUint16(this.scratch, true),
          line: this.memory.getUint32(this.scratch + 4, true),
        };
      },
      dispose: () => this.api.ghostty_tracked_grid_ref_free(ref),
    };
  }

  wrappedWidth(y: number): number {
    if (!this.wraps(y)) return 0;
    return this.cols - Number(this.cell(this.cols - 1, y).spacerHead);
  }

  private grapheme(x: number, y: number): string {
    const ref = this.gridRef(x, y);
    check(this.api.ghostty_grid_ref_graphemes(ref, this.bytes, BUFFER_SIZE / 4, this.scratch));
    const count = this.memory.getUint32(this.scratch, true);
    let text = "";
    for (let i = 0; i < count; i++) text += String.fromCodePoint(this.memory.getUint32(this.bytes + i * 4, true));
    return text;
  }

  private color(at: number): VtColor {
    const kind = this.memory.getUint8(at);
    if (kind === 1) return { index: this.memory.getUint8(at + 1) };
    // GhosttyStyleColor stores the tag followed by r,g,b bytes in that order.
    if (kind === 2) return this.memory.getUint32(at, false) & 0xffffff;
    return undefined;
  }

  private readStyle(at: number): VtStyle {
    const flags = this.memory.getUint16(at + 12, true);
    return {
      fg: this.color(at),
      bg: this.color(at + 4),
      bold: (flags & 1) !== 0,
      italic: (flags & 2) !== 0,
      inverse: (flags & 16) !== 0,
      underline: (flags & 0x700) !== 0,
    };
  }

  cursorStyle(): VtStyle {
    const at = this.scratch + 48;
    check(this.api.ghostty_terminal_get(this.terminal, Data.cursorStyle, at));
    return this.readStyle(at);
  }

  private style(x: number, y: number, id: number): VtStyle {
    if (!id) return plain;
    // Style IDs are page-local. Within a single row consecutive cells may share the lookup.
    if (y === this.lastStyleRow && id === this.lastStyleId) return this.lastStyle;
    const at = this.scratch + 48;
    check(this.api.ghostty_grid_ref_style(this.gridRef(x, y), at));
    this.lastStyleRow = y;
    this.lastStyleId = id;
    this.lastStyle = this.readStyle(at);
    return this.lastStyle;
  }

  cell(x: number, y: number, styled = false): VtCell {
    const row = this.rowPointers[y];
    let ptr: number;
    if (row === undefined) {
      // Sparse link capture between writes and scrollback reads must not refresh the whole viewport.
      ptr = this.scratch + 40;
      check(this.api.ghostty_grid_ref_cell(this.gridRef(x, y), ptr));
    } else {
      ptr = row + x * 8;
    }
    const low = this.memory.getUint32(ptr, true);
    const high = this.memory.getUint32(ptr + 4, true);
    const bits = this.bits;
    const tag = (low >>> bits.tagShift) & bits.tagMask;
    const content = (low >>> bits.contentShift) & bits.contentMask;
    const wide = (high >>> bits.wideShift) & bits.wideMask;
    const cell = this.current;
    // Spacer tail continues a wide glyph. Spacer head fills the last column before a wrapping wide glyph.
    cell.width = wide === 1 ? 2 : wide === 2 ? 0 : 1;
    cell.spacerHead = wide === 3;
    if (tag === 1) cell.text = this.grapheme(x, y);
    else cell.text = tag === 0 && content ? String.fromCodePoint(content) : "";
    cell.style = plain;
    if (styled) {
      // Erased cells may encode their background directly in the content instead of a style ID.
      if (tag === 2) cell.style = { ...plain, bg: { index: content & 255 } };
      else if (tag === 3) {
        const rgb = ((content & 255) << 16) | (content & 0xff00) | (content >>> 16);
        cell.style = { ...plain, bg: rgb };
      } else {
        const id = ((low >>> bits.styleShift) | (high << (32 - bits.styleShift))) & bits.styleMask;
        cell.style = this.style(x, y, id);
        if (high & bits.hyperlinkMask && !cell.style.underline) {
          cell.style = id ? { ...cell.style, underline: true } : linked;
        }
      }
    }
    return cell;
  }

  lineText(y: number, trimEmpty: boolean): string {
    let text = "";
    let gap = 0;
    for (let x = 0; x < this.cols; x++) {
      const cell = this.cell(x, y);
      if (cell.width === 0) continue;
      if (!cell.text) {
        gap += cell.width;
        continue;
      }
      if (gap) text += " ".repeat(gap);
      gap = 0;
      text += cell.text;
    }
    // Explicit spaces are part of the text. Only empty trailing cells are trimmed.
    return trimEmpty ? text : text + " ".repeat(gap);
  }

  dispose(): void {
    if (this.iterator) this.api.ghostty_render_state_row_iterator_free(this.iterator);
    if (this.render) this.api.ghostty_render_state_free(this.render);
    this.api.ghostty_terminal_free(this.terminal);
    this.api.ghostty_wasm_free(this.scratch, SCRATCH_SIZE + BUFFER_SIZE);
  }
}
