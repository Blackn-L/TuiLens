import type { MatchOptions, MatchStyle, Region, TerminalCell, TerminalSnapshot, TextMatch } from "./types.js";
import { createHash } from "node:crypto";
import { matchOptions, regionWithin } from "./validation.js";
import { TuiLensError } from "./errors.js";

/** 字符格到字符串的偏移映射保留 CJK、emoji 和组合字素的真实列宽。 */
export function findText(
  snapshot: TerminalSnapshot,
  text: string,
  region?: Region,
  options: MatchOptions = {}
): TextMatch[] {
  if (typeof text !== "string" || !text || text.includes("\n") || text.includes("\r")) {
    throw new TuiLensError("INVALID_ARGUMENT", "定位文本必须非空且不能跨行");
  }
  matchOptions(options);
  const area = region ?? { x: 0, y: 0, width: snapshot.cols, height: snapshot.rows };
  regionWithin(area, snapshot.cols, snapshot.rows);
  const matches: TextMatch[] = [];
  for (let y = area.y; y < area.y + area.height; y += 1) {
    const line = snapshot.cells[y];
    if (!line) continue;
    scanTextLine(
      text,
      area,
      (x) => line[x],
      (start, end) => {
        if (options.style) {
          for (let x = start; x < end; x++) {
            const cell = line[x];
            if (!cell || !matchesCellStyle(cell, options.style)) return;
          }
        }
        matches.push({ text, region: { x: start, y, width: end - start, height: 1 } });
      }
    );
  }
  return selectMatches(matches, options);
}

/** A live buffer can reuse one cell. Read it before requesting another column.
 * Only build UTF-16 offset maps for non-uniform rows containing the target. */
export function scanTextLine(
  text: string,
  area: Region,
  at: (x: number) => Pick<TerminalCell, "text" | "width"> | undefined,
  visit: (start: number, end: number) => void
): void {
  if (!text) return;
  const right = area.x + area.width;
  let content = "";
  let uniform = true;
  for (let x = area.x; x < right; x++) {
    const cell = at(x);
    if (!cell || cell.width === 0 || x + cell.width > right) {
      uniform = false;
      continue;
    }
    const value = cell.text || " ";
    if (cell.width !== 1 || value.length !== 1) uniform = false;
    content += value;
  }
  let offset = content.indexOf(text);
  if (offset < 0) return;
  if (uniform) {
    for (; offset >= 0; offset = content.indexOf(text, offset + 1)) {
      visit(area.x + offset, area.x + offset + text.length);
    }
    return;
  }
  const starts: number[] = [];
  const ends: number[] = [];
  for (let x = area.x; x < right; x++) {
    const cell = at(x);
    if (!cell || cell.width === 0 || x + cell.width > right) continue;
    const value = cell.text || " ";
    for (let i = 0; i < value.length; i++) {
      starts.push(x);
      ends.push(x + cell.width);
    }
  }
  for (; offset >= 0; offset = content.indexOf(text, offset + 1)) {
    visit(starts[offset]!, ends[offset + text.length - 1]!);
  }
}

export function matchesCellStyle(cell: Omit<TerminalCell, "x" | "y" | "text" | "width">, style: MatchStyle): boolean {
  const fg = cell.inverse ? cell.bg : cell.fg;
  const bg = cell.inverse ? cell.fg : cell.bg;
  if (style.fg !== undefined && fg.toLowerCase() !== style.fg.toLowerCase()) return false;
  if (style.bg !== undefined && bg.toLowerCase() !== style.bg.toLowerCase()) return false;
  if (style.bold !== undefined && cell.bold !== style.bold) return false;
  if (style.italic !== undefined && cell.italic !== style.italic) return false;
  if (style.underline !== undefined && cell.underline !== style.underline) return false;
  return true;
}

function selectMatches(matches: TextMatch[], options: MatchOptions): TextMatch[] {
  if (options.nth !== undefined) {
    const result = matches[options.nth];
    if (!result)
      throw new TuiLensError("NO_MATCH", "指定序号没有匹配结果", { count: matches.length, nth: options.nth });
    return [result];
  }
  switch (options.selection) {
    case "unique":
      if (matches.length === 0) throw new TuiLensError("NO_MATCH", "未找到匹配文本");
      if (matches.length !== 1)
        throw new TuiLensError("AMBIGUOUS_MATCH", "文本存在多个匹配，请限定区域或样式", { count: matches.length });
      return matches;
    case "first":
      return matches.slice(0, 1);
    case "last":
      return matches.slice(-1);
    default:
      return matches;
  }
}

/** UTF-8 编码会把孤立代理项替换成 U+FFFD；反斜杠与会转义序列也可能彼此碰撞，先一并转义。 */
function fingerprintText(text: string): string {
  if (!/[\uD800-\uDFFF\\]/u.test(text)) return text;
  return text.replace(/[\uD800-\uDFFF\\]/gu, (unit) =>
    unit === "\\" ? "\\\\" : `\\u${unit.charCodeAt(0).toString(16)}`
  );
}

/**
 * 区域指纹的字段集合必须覆盖 TerminalCell 的全部可见属性（x/y 由循环位置隐含）。
 * 新增 TerminalCell 字段时必须同步本函数，否则该字段变化不会反映到指纹。
 */
export function regionFingerprint(snapshot: TerminalSnapshot, region?: Region): string {
  const area = region ?? { x: 0, y: 0, width: snapshot.cols, height: snapshot.rows };
  regionWithin(area, snapshot.cols, snapshot.rows);
  // 不含时间戳、frameId 或光标闪烁；直接流式喂入哈希，避免二维数组切片与整块 JSON 序列化。
  const hash = createHash("sha256");
  hash.update(`${snapshot.cols}x${snapshot.rows}@${area.x},${area.y},${area.width},${area.height}\0`);
  const endY = Math.min(snapshot.cells.length, area.y + area.height);
  for (let y = area.y; y < endY; y += 1) {
    const row = snapshot.cells[y];
    if (!row) {
      hash.update("\x1c");
      continue;
    }
    const endX = Math.min(row.length, area.x + area.width);
    let chunk = "";
    for (let x = area.x; x < endX; x += 1) {
      const cell = row[x];
      if (!cell) {
        chunk += "\x1f";
        continue;
      }
      const flags = (cell.bold ? 1 : 0) | (cell.italic ? 2 : 0) | (cell.underline ? 4 : 0) | (cell.inverse ? 8 : 0);
      // 文本与颜色都先转义孤立代理项；长度前缀用原始长度，避免与同字面量的普通文本碰撞。
      chunk += `${cell.text.length}:${fingerprintText(cell.text)}\x1d${cell.width}\x1d${cell.fg.length}:${fingerprintText(cell.fg)}\x1d${cell.bg.length}:${fingerprintText(cell.bg)}\x1d${flags}\x1f`;
    }
    hash.update(chunk);
    hash.update("\x1e");
  }
  return hash.digest("hex");
}
