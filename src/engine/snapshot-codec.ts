import { TuiLensError } from "../core/errors.js";
import type { TerminalCell } from "../core/types.js";

/**
 * 字符网格的跨进程编码。
 *
 * Playwright 的 `page.evaluate` 对深嵌套对象序列化极慢：160×50 网格的
 * 8000 个 cell 对象需要数百毫秒，而同样内容的扁平字符串只需数毫秒。
 * 因此浏览器侧把网格压成两个字符串，Node 侧再还原成公开的 cell 结构。
 *
 * 行格式（两种载荷各自按 "\n" 分行，行数必须等于 rows）：
 *
 * - `text`：行内 token 以 U+001F 分隔。
 *   - `e` / `E<count36>`：空字符格（text=""，width=1）
 *   - `s` / `S<count36>`：空格字符格（text=" "，width=1）
 *   - `c` / `C<count36>`：宽字符续格（text=""，width=0）
 *   - `t<chars>`：宽度 1，字符为 chars
 *   - `T<chars>`：宽度 2，字符为 chars
 * - `style`：行内游程，`<count36>,<fg>,<bg>,<flags>;` 依次拼接。
 *   fg/bg 为 6 位十六进制（不含 #），flags 为十六进制位掩码。
 *
 * 字符格文本不能跨行，也不含 U+001F，因此这两种分隔符不会与内容冲突。
 */
export interface PackedGrid {
  text: string;
  style: string;
}

const UNIT = "\u001f";
const STYLE_SEPARATOR = ";";
const STYLE_FIELDS = ",";

export const CELL_FLAG_BOLD = 1;
export const CELL_FLAG_ITALIC = 2;
export const CELL_FLAG_UNDERLINE = 4;
export const CELL_FLAG_INVERSE = 8;

function invalid(message: string): never {
  throw new TuiLensError("INVALID_SNAPSHOT", message);
}

/** 6 位小写十六进制颜色校验（charCode 判定，避免每游程执行正则）。 */
function hex(value: string, label: string): string {
  if (value.length !== 6) invalid(`${label} 不是 6 位十六进制颜色`);
  for (let i = 0; i < 6; i += 1) {
    const code = value.charCodeAt(i);
    if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 102))) {
      invalid(`${label} 不是 6 位十六进制颜色`);
    }
  }
  return `#${value}`;
}

interface ParsedStyleRun {
  remaining: number;
  fg: string;
  bg: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  inverse: boolean;
}

/** 按需消费 style 行的下一个非空游程，避免 split() 产生整行临时数组。 */
function createStyleReader(line: string, y: number) {
  let offset = 0;
  let current: ParsedStyleRun | undefined;

  const readNextRun = (): ParsedStyleRun | undefined => {
    while (offset < line.length) {
      const sep = line.indexOf(STYLE_SEPARATOR, offset);
      const end = sep < 0 ? line.length : sep;
      const run = line.slice(offset, end);
      offset = sep < 0 ? line.length : sep + 1;
      if (!run) continue;
      const c1 = run.indexOf(STYLE_FIELDS);
      if (c1 < 0) invalid(`第 ${y} 行样式游程字段数不正确`);
      const c2 = run.indexOf(STYLE_FIELDS, c1 + 1);
      if (c2 < 0) invalid(`第 ${y} 行样式游程字段数不正确`);
      const c3 = run.indexOf(STYLE_FIELDS, c2 + 1);
      if (c3 < 0 || run.indexOf(STYLE_FIELDS, c3 + 1) >= 0) invalid(`第 ${y} 行样式游程字段数不正确`);
      const count = Number.parseInt(run.slice(0, c1), 36);
      if (!Number.isSafeInteger(count) || count < 1) invalid(`第 ${y} 行样式游程长度无效`);
      const fg = hex(run.slice(c1 + 1, c2), "样式前景色");
      const bg = hex(run.slice(c2 + 1, c3), "样式背景色");
      const flags = Number.parseInt(run.slice(c3 + 1), 16);
      if (!Number.isSafeInteger(flags) || flags < 0 || flags > 15) invalid(`第 ${y} 行样式标志无效`);
      return {
        remaining: count,
        fg,
        bg,
        bold: (flags & CELL_FLAG_BOLD) !== 0,
        italic: (flags & CELL_FLAG_ITALIC) !== 0,
        underline: (flags & CELL_FLAG_UNDERLINE) !== 0,
        inverse: (flags & CELL_FLAG_INVERSE) !== 0,
      };
    }
    return undefined;
  };

  return {
    next(cols: number, consumed: number): ParsedStyleRun {
      if (!current || current.remaining === 0) {
        current = readNextRun();
        if (!current) invalid(`第 ${y} 行样式只覆盖 ${consumed} 个字符格，应为 ${cols}`);
      }
      current.remaining -= 1;
      return current;
    },
    assertExhausted(): void {
      if (current && current.remaining > 0) invalid(`第 ${y} 行样式覆盖超出字符格数`);
      if (readNextRun() !== undefined) invalid(`第 ${y} 行样式覆盖超出字符格数`);
    },
  };
}

/** 单维上限；真实终端为 500×250，远小于此。 */
function validGridSize(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= 65_536;
}

/** 总字符格上限；防止合法单维组合触发数百 MB 的二维数组分配。 */
const MAX_GRID_CELLS = 250_000;

/**
 * 还原为公开的 `TerminalCell` 二维数组。单遍双游标构造固定 Hidden Class 对象字面量，
 * 避免 `{} as TerminalCell` 两遍赋值触发 V8 Map 迁移，同时严格校验 token 与样式覆盖。
 */
export function unpackGrid(packed: PackedGrid, cols: number, rows: number): TerminalCell[][] {
  if (typeof packed?.text !== "string" || typeof packed.style !== "string") {
    invalid("压缩网格必须是字符串载荷");
  }
  // 先校验尺寸再分配二维数组：非法长度/超大组合应报 INVALID_SNAPSHOT，而不是 RangeError / 巨量分配。
  if (!validGridSize(cols) || !validGridSize(rows) || cols * rows > MAX_GRID_CELLS) {
    invalid(`压缩网格尺寸无效：${cols}x${rows}`);
  }
  const textRows = packed.text.split("\n");
  const styleRows = packed.style.split("\n");
  if (textRows.length !== rows) invalid(`压缩网格行数 ${textRows.length} 与 rows ${rows} 不一致`);
  const cells: TerminalCell[][] = new Array<TerminalCell[]>(rows);
  for (let y = 0; y < rows; y += 1) {
    const row: TerminalCell[] = new Array<TerminalCell>(cols);
    const textLine = textRows[y] ?? "";
    const style = createStyleReader(styleRows[y] ?? "", y);
    let x = 0;
    let tOffset = 0;
    while (tOffset < textLine.length) {
      const sep = textLine.indexOf(UNIT, tOffset);
      const end = sep < 0 ? textLine.length : sep;
      const token = textLine.slice(tOffset, end);
      tOffset = sep < 0 ? textLine.length : sep + 1;
      if (!token) continue;
      const kind = token[0]!;
      switch (kind) {
        case "e":
        case "s":
        case "c": {
          const raw = token.slice(1);
          const count = raw === "" ? 1 : Number.parseInt(raw, 36);
          if (!Number.isSafeInteger(count) || count < 1 || count > cols) {
            invalid(`无效的字符格游程长度：${raw}`);
          }
          if (x + count > cols) invalid(`第 ${y} 行字符格超过 ${cols} 列`);
          const text = kind === "s" ? " " : "";
          const width = kind === "c" ? 0 : 1;
          for (let index = 0; index < count; index += 1) {
            const s = style.next(cols, x);
            row[x] = {
              x,
              y,
              text,
              width,
              fg: s.fg,
              bg: s.bg,
              bold: s.bold,
              italic: s.italic,
              underline: s.underline,
              inverse: s.inverse,
            };
            x += 1;
          }
          break;
        }
        case "t":
        case "T": {
          const text = token.slice(1);
          if (!text) invalid("文本 token 缺少内容");
          if (x >= cols) invalid(`第 ${y} 行字符格超过 ${cols} 列`);
          const s = style.next(cols, x);
          row[x] = {
            x,
            y,
            text,
            width: kind === "T" ? 2 : 1,
            fg: s.fg,
            bg: s.bg,
            bold: s.bold,
            italic: s.italic,
            underline: s.underline,
            inverse: s.inverse,
          };
          x += 1;
          break;
        }
        default:
          invalid(`未知的字符格 token：${kind}`);
      }
    }
    if (x !== cols) invalid(`第 ${y} 行字符格数 ${x} 与 cols ${cols} 不一致`);
    style.assertExhausted();
    cells[y] = row;
  }
  return cells;
}
