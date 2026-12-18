import { diffStyleGrids } from "./styles.js";
import type {
  CursorState,
  FrameAccessOptions,
  Region,
  SnapshotDiff,
  SnapshotFrame,
  SnapshotLineChange,
  StyleChange,
  StyleTheme,
  TerminalCell,
  TerminalModes,
} from "./types.js";

/** Captures in-process geometry without adding callbacks or private fields to serializable engine options. */
export const snapshotLineCells = new WeakMap<FrameAccessOptions, Map<number, readonly string[]>>();

interface ChangedColumns {
  start: number;
  end: number;
}

function lineColumns(frame: SnapshotFrame, y: number): string | readonly string[] | undefined {
  const measured = frame.lineCells?.get(y);
  if (measured) return measured;
  const text = frame.lines[y] ?? "";
  if (!/[^\x00-\x7f]/u.test(text)) return text;
  // Legacy text-only frames can still locate ASCII and double-width CJK ideographs exactly.
  const cells: string[] = [];
  for (const char of text) {
    cells.push(char);
    if (char.charCodeAt(0) <= 0x7f) continue;
    if (!/^\p{Unified_Ideograph}$/u.test(char)) return undefined;
    cells.push("");
  }
  return cells;
}

function changedColumns(base: SnapshotFrame, target: SnapshotFrame, y: number): ChangedColumns {
  const before = lineColumns(base, y);
  const after = lineColumns(target, y);
  if (before === undefined || after === undefined) return { start: 0, end: target.cols };
  let start = 0;
  let end = Math.max(before.length, after.length);
  while (start < end && before[start] === after[start]) start += 1;
  while (end > start && before[end - 1] === after[end - 1]) end -= 1;
  if (start > 0 && (before[start] === "" || after[start] === "")) start -= 1;
  // Both glyphs may be wide, with their differing lead cells followed by equal continuation markers.
  if (before[end] === "" || after[end] === "") end += 1;
  return { start, end };
}

// 显式字段比较，避免每帧递归深比较。新增 CursorState/TerminalModes 字段时必须同步扩展
// 这两个函数与 tests/property.test.ts 的字段表，否则该字段的变化会被误判为 unchanged。
function cursorEqual(left: CursorState, right: CursorState): boolean {
  return (
    left.x === right.x &&
    left.y === right.y &&
    left.visible === right.visible &&
    left.style === right.style &&
    left.blink === right.blink
  );
}

function modesEqual(left: TerminalModes, right: TerminalModes): boolean {
  return (
    left.alternateScreen === right.alternateScreen &&
    left.bracketedPaste === right.bracketedPaste &&
    left.applicationCursorKeys === right.applicationCursorKeys &&
    left.mouseTracking === right.mouseTracking &&
    left.mouseEncoding === right.mouseEncoding &&
    left.synchronizedOutput === right.synchronizedOutput &&
    left.keyboard?.kitty === right.keyboard?.kitty &&
    left.keyboard?.modifyOtherKeys === right.keyboard?.modifyOtherKeys
  );
}

/** 把样式差异区域并入文本差异区域，得到夹紧到目标帧尺寸的并集包围盒。 */
function unionRegion(first: Region | undefined, second: Region, cols: number, rows: number): Region {
  if (!first) {
    const x = Math.min(Math.max(0, second.x), cols - 1);
    const y = Math.min(Math.max(0, second.y), rows - 1);
    const right = Math.min(Math.max(x + 1, second.x + second.width), cols);
    const bottom = Math.min(Math.max(y + 1, second.y + second.height), rows);
    return { x, y, width: right - x, height: bottom - y };
  }
  const left = Math.min(first.x, second.x);
  const top = Math.min(first.y, second.y);
  const right = Math.max(first.x + first.width, second.x + second.width);
  const bottom = Math.max(first.y + first.height, second.y + second.height);
  const x = Math.min(Math.max(0, left), cols - 1);
  const y = Math.min(Math.max(0, top), rows - 1);
  return {
    x,
    y,
    width: Math.min(Math.max(x + 1, right), cols) - x,
    height: Math.min(Math.max(y + 1, bottom), rows) - y,
  };
}

/**
 * 为样式 diff 构造基线帧的逐列字形：优先用引擎给出的 lineCells（续格 ""），复制并补空格到 cols；
 * 否则纯 ASCII 行可直接按字符取字形（行尾补空格），含非 ASCII 但没有 lineCells 的行保持未知 undefined。
 */
function baseGlyphRows(frame: SnapshotFrame): (readonly string[] | undefined)[] {
  const rows: (readonly string[] | undefined)[] = [];
  for (let y = 0; y < frame.rows; y += 1) {
    const measured = frame.lineCells?.get(y);
    if (measured) {
      const row = new Array<string>(frame.cols);
      for (let x = 0; x < frame.cols; x += 1) row[x] = measured[x] ?? " ";
      rows.push(row);
      continue;
    }
    const text = frame.lines[y] ?? "";
    if (/[^\x00-\x7f]/u.test(text)) {
      rows.push(undefined);
      continue;
    }
    const row = new Array<string>(frame.cols);
    for (let x = 0; x < frame.cols; x += 1) row[x] = text[x] ?? " ";
    rows.push(row);
  }
  return rows;
}

/** Pure comparison over the bounded snapshot frames retained by ManagedSession. */
export function diffSnapshots(
  base: SnapshotFrame,
  target: SnapshotFrame,
  targetCells?: readonly (readonly TerminalCell[])[]
): SnapshotDiff {
  const changedLines: SnapshotLineChange[] = [];
  const rowCount = Math.max(base.lines.length, target.lines.length, base.rows, target.rows);
  for (let y = 0; y < rowCount; y += 1) {
    const before = base.lines[y] ?? "";
    const after = target.lines[y] ?? "";
    if (before !== after) changedLines.push({ y, before, after });
  }

  let changedRegion: Region | undefined;
  if (changedLines.length > 0) {
    let start = Number.POSITIVE_INFINITY;
    let end = 0;
    let top = Number.POSITIVE_INFINITY;
    let bottom = 0;
    for (const change of changedLines) {
      const columns = changedColumns(base, target, change.y);
      start = Math.min(start, columns.start);
      end = Math.max(end, columns.end);
      top = Math.min(top, change.y);
      bottom = Math.max(bottom, change.y);
    }
    const y = Math.min(Math.max(0, top), target.rows - 1);
    const lastY = Math.min(Math.max(y, bottom), target.rows - 1);
    const x = Math.min(Math.max(0, start), target.cols - 1);
    changedRegion = {
      x,
      y,
      width: Math.max(1, Math.min(target.cols, Math.max(x + 1, end)) - x),
      height: Math.max(1, lastY - y + 1),
    };
  }

  // 仅当两帧都带有引擎采集的样式表时才比较样式；从未开启 styled 跟踪的旧帧或自定义旧引擎退化为文本比较。
  let styleChanges: StyleChange[] = [];
  let styleChangesTruncated = false;
  let styleRegion: Region | undefined;
  let themeChanged: { before: StyleTheme; after: StyleTheme } | undefined;
  let baselineChanged: { before: string; after: string } | undefined;
  if (base.styleGrid && target.styleGrid) {
    // 基线字形用于块元素完整连续游程（消失/收缩时 before 侧也必须是块字形）；行未知时内部回退目标字形。
    const styled = diffStyleGrids(base.styleGrid, target.styleGrid, targetCells, baseGlyphRows(base));
    styleChanges = styled.changes;
    styleChangesTruncated = styled.truncated;
    styleRegion = styled.region;
    if (styled.themeChanged) {
      themeChanged = {
        before: { ...base.styleGrid.theme },
        after: { ...target.styleGrid.theme },
      };
    }
    // 主背景基线按小写比较；整屏/统一自绘底色的切换即使没有可读 styleChanges 也单独报告并使 unchanged=false。
    const beforeBaseline = (base.styleGrid.baselineBackground || base.styleGrid.theme.background).toLowerCase();
    const afterBaseline = (target.styleGrid.baselineBackground || target.styleGrid.theme.background).toLowerCase();
    if (beforeBaseline !== afterBaseline) baselineChanged = { before: beforeBaseline, after: afterBaseline };
  }
  // 主题/主背景基线变化即使没有任何可读单元格变化也属于样式变化；styleChangesTruncated 只在被预算截断时出现。
  const stylesChanged =
    styleChanges.length > 0 || styleChangesTruncated || themeChanged !== undefined || baselineChanged !== undefined;
  if (styleRegion) changedRegion = unionRegion(changedRegion, styleRegion, target.cols, target.rows);

  const resized = base.cols !== target.cols || base.rows !== target.rows;
  const cursorChanged = !cursorEqual(base.cursor, target.cursor);
  const modesDiffer = !modesEqual(base.modes, target.modes);
  return {
    baseFrameId: base.frameId,
    targetFrameId: target.frameId,
    unchanged: changedLines.length === 0 && !stylesChanged && !resized && !cursorChanged && !modesDiffer,
    ...(resized ? { resized: true } : {}),
    ...(cursorChanged ? { cursorChanged: true } : {}),
    ...(modesDiffer ? { modesChanged: true } : {}),
    changedLines,
    ...(changedRegion ? { changedRegion } : {}),
    ...(themeChanged ? { themeChanged } : {}),
    ...(baselineChanged ? { baselineChanged } : {}),
    ...(styleChanges.length > 0 ? { styleChanges } : {}),
    ...(styleChangesTruncated ? { styleChangesTruncated: true as const } : {}),
  };
}
