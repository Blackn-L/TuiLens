import { TuiLensError } from "../core/errors.js";

/** Direct headless construction also supports one-row fixtures. Interactive sessions require at least two rows. */
export function assertDimensions(cols: number, rows: number, minRows: 1 | 2 = 2): void {
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < minRows || cols > 500 || rows > 250) {
    throw new TuiLensError("INVALID_SIZE", `终端尺寸必须为 2–500 列、${minRows}–250 行的整数`);
  }
}

/** A raw color is either a 24-bit RGB value, a live palette reference, or the theme default. */
export type VtColor = number | { index: number } | undefined;

export interface VtStyle {
  fg: VtColor;
  bg: VtColor;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  inverse: boolean;
}

export interface VtCell {
  text: string;
  width: number;
  style: VtStyle;
  /** Padding before a wide glyph wrapped to the next physical row. */
  spacerHead: boolean;
}

/** A tracked grid position in absolute screen coordinates, including scrollback. */
export interface VtRowAnchor {
  position(): { line: number; column: number } | undefined;
  dispose(): void;
}

/** Synchronous VT boundary. Coordinates are zero-based, with negative rows for history. */
export interface VtCore {
  readonly cols: number;
  readonly rows: number;
  readonly historyRows: number;
  readonly viewportTop: number;
  readonly alternateScreen: boolean;
  readonly cursorX: number;
  readonly cursorY: number;
  cursorStyle(): VtStyle;
  mode(number: number, ansi?: boolean): boolean;
  write(data: string): void;
  /** Remember the primary screen's history limit before switching to an alternate screen. */
  preserveHistory(): void;
  /** Keep row coordinates distinct as linked text scrolls past the viewport. */
  enableLinkHistory(): void;
  trackRow(line: number, column: number): VtRowAnchor;
  /** Number of columns carried into a soft wrap, or zero for a hard line break. */
  wrappedWidth(y: number): number;
  resize(cols: number, rows: number): void;
  /** Prepare a bulk viewport read. Sparse cell reads also work between writes. */
  prepareViewport(): void;
  /** Borrowed until the next read. Only request style data when needed. */
  cell(x: number, y: number, styled?: boolean): VtCell;
  lineText(y: number, trimEmpty: boolean): string;
  dispose(): void;
}
