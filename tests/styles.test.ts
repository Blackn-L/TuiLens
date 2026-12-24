import assert from "node:assert/strict";
import { test } from "node:test";
import { diffSnapshots } from "../src/core/diff.js";
import {
  DECORATIVE_SYMBOLS,
  diffStyleGrids,
  hexToRgb,
  MAX_LOW_SIGNAL_RUNS,
  MAX_STYLE_CHANGES,
  MAX_STYLE_RUNS,
  MAX_STYLE_TEXT_CHARS,
  MIN_BLOCK_WIDTH,
  MIN_FILL_CONTRAST,
  MIN_FILL_WIDTH,
  packVisualStyle,
  rgbChannelDiff,
  rgbToHex,
  StyleRunCollector,
  styleDescriptor,
  unpackVisualStyle,
  visualAppearance,
} from "../src/core/styles.js";
import type {
  CellVisualStyle,
  SnapshotFrame,
  StyleDescriptor,
  StyleGrid,
  StyleRun,
  StyleTheme,
  TerminalCell,
} from "../src/core/types.js";

const THEME: StyleTheme = { foreground: "#d4d4d4", background: "#101114" };
const APP_BACKGROUND = "#0f0f17";

function visual(overrides: Partial<CellVisualStyle> = {}): CellVisualStyle {
  return {
    fg: THEME.foreground,
    bg: THEME.background,
    bold: false,
    italic: false,
    underline: false,
    inverse: false,
    ...overrides,
  };
}

function collect(
  pushes: { style: CellVisualStyle; x: number; width: number; text: string; y?: number }[],
  theme: StyleTheme = THEME,
  baselineBackground?: string
): {
  styles: StyleRun[];
  truncated: boolean;
} {
  const collector =
    baselineBackground === undefined ? new StyleRunCollector(theme) : new StyleRunCollector(theme, baselineBackground);
  let row = 0;
  for (const item of pushes) {
    if (item.y !== undefined) {
      row = item.y;
      collector.beginRow(row);
    }
    collector.push(item.style, item.x, item.width, item.text);
  }
  return collector.finish();
}

function blankRows(cols: number, rows: number): CellVisualStyle[][] {
  return Array.from({ length: rows }, () => Array.from({ length: cols }, () => visual()));
}

function gridFromRows(rows: CellVisualStyle[][], theme: StyleTheme = THEME, baselineBackground?: string): StyleGrid {
  const height = rows.length;
  const width = rows[0]?.length ?? 0;
  const packed = new Float64Array(width * height);
  rows.forEach((row, y) => {
    assert.equal(row.length, width, "test grid rows must be rectangular");
    row.forEach((style, x) => {
      packed[y * width + x] = packVisualStyle(style);
    });
  });
  return {
    cols: width,
    rows: height,
    packed,
    theme,
    baselineBackground: baselineBackground ?? theme.background,
  };
}

function gridOf(cols: number, rows: number, fill: CellVisualStyle = visual(), theme: StyleTheme = THEME): StyleGrid {
  return gridFromRows(
    Array.from({ length: rows }, () => Array.from({ length: cols }, () => fill)),
    theme
  );
}

function textCells(rows: string[]): TerminalCell[][] {
  return rows.map((row, y) => {
    const cells: TerminalCell[] = [];
    for (const char of row) {
      const wide = /[\u1100-\u115f\u2e80-\u9fff\uff00-\uffef\u3000]/u.test(char);
      const x = cells.length;
      const base = {
        x,
        y,
        fg: THEME.foreground,
        bg: THEME.background,
        bold: false,
        italic: false,
        underline: false,
        inverse: false,
      };
      cells.push({ ...base, text: char, width: wide ? 2 : 1 });
      if (wide) cells.push({ ...base, x: cells.length, text: "", width: 0 });
    }
    return cells;
  });
}

test("packVisualStyle/unpackVisualStyle：小于 2^52 的精确整数往返，十六进制颜色统一小写", () => {
  assert.equal(hexToRgb("#0f0F17"), 0x0f0f17);
  assert.equal(hexToRgb("#abc"), 0xaabbcc);
  assert.equal(rgbToHex(0x0000ee), "#0000ee");
  assert.equal(rgbToHex(0), "#000000");

  assert.equal(packVisualStyle(visual({ fg: "#000000", bg: "#000000" })), 0);
  const maximal = visual({
    fg: "#FFFFFF",
    bg: "#ffffff",
    bold: true,
    italic: true,
    underline: true,
    inverse: true,
  });
  const maxCode = packVisualStyle(maximal);
  assert.equal(maxCode, 2 ** 52 - 1);
  assert.ok(Number.isSafeInteger(maxCode));
  assert.deepEqual(unpackVisualStyle(maxCode), {
    fg: "#ffffff",
    bg: "#ffffff",
    bold: true,
    italic: true,
    underline: true,
    inverse: true,
  });

  for (const style of [
    visual(),
    visual({ fg: "#12abcd", bg: "#fedcba", bold: true }),
    visual({ fg: "#010203", bg: "#f4f5f6", italic: true, underline: true }),
    visual({ fg: THEME.background, bg: THEME.foreground, inverse: true }),
  ]) {
    assert.deepEqual(unpackVisualStyle(packVisualStyle(style)), {
      ...style,
      fg: style.fg.toLowerCase(),
      bg: style.bg.toLowerCase(),
    });
  }
});

test("visualAppearance：去掉 inverse 标志位后比较有效显示外观", () => {
  const plain = packVisualStyle(visual({ fg: "#ff0000" }));
  const inverseFlagOnly = packVisualStyle(visual({ fg: "#ff0000", inverse: true }));
  assert.notEqual(plain, inverseFlagOnly);
  assert.equal(visualAppearance(plain), visualAppearance(inverseFlagOnly));
  assert.notEqual(visualAppearance(plain), visualAppearance(packVisualStyle(visual({ fg: "#ff0001" }))));
  assert.notEqual(visualAppearance(plain), visualAppearance(packVisualStyle(visual({ fg: "#ff0000", bold: true }))));
  assert.notEqual(
    visualAppearance(plain),
    visualAppearance(packVisualStyle(visual({ fg: "#ff0000", underline: true })))
  );
  // 高位的颜色不能因 32 位位运算被截断：仅蓝色通道低位不同也必须区分。
  assert.notEqual(
    visualAppearance(packVisualStyle(visual({ fg: "#000001", bg: "#000001" }))),
    visualAppearance(packVisualStyle(visual({ fg: "#000000", bg: "#000001" })))
  );
});

test("styleDescriptor：默认样式返回空描述符，颜色统一小写", () => {
  assert.deepEqual(styleDescriptor(visual(), THEME), {});
  assert.deepEqual(styleDescriptor(visual({ fg: "#D4D4D4", bg: "#101114" }), THEME), {});
  assert.deepEqual(styleDescriptor(visual({ fg: "#FF0000", bg: "#00FF00" }), THEME), {
    fg: "#ff0000",
    bg: "#00ff00",
  });
  // 主题颜色大小写不影响默认值比较。
  assert.deepEqual(styleDescriptor(visual(), { foreground: "#D4D4D4", background: "#101114" }), {});
});

test("styleDescriptor：纯默认色反显只输出 inverse，不重复输出 fg/bg", () => {
  // 引擎已把反显折算进有效色：默认前景/背景互换。
  const inverseDefault = visual({ fg: THEME.background, bg: THEME.foreground, inverse: true });
  assert.deepEqual(styleDescriptor(inverseDefault, THEME), { inverse: true });
  assert.deepEqual(Object.keys(styleDescriptor(inverseDefault, THEME)), ["inverse"]);
  // 强调属性独立于颜色：加粗/下划线仍保留，字段顺序固定。
  const emphasized = visual({
    fg: THEME.background,
    bg: THEME.foreground,
    bold: true,
    underline: true,
    inverse: true,
  });
  const descriptor = styleDescriptor(emphasized, THEME);
  assert.deepEqual(descriptor, { bold: true, underline: true, inverse: true });
  assert.deepEqual(Object.keys(descriptor), ["bold", "underline", "inverse"]);
});

test("styleDescriptor：反显叠加自定义色输出实际显示色，字段顺序固定", () => {
  // 原始红字 + 默认背景反显后实际显示为默认背景色上的红底。
  const inverseCustom = visual({ fg: "#101114", bg: "#ff0000", inverse: true });
  const descriptor = styleDescriptor(inverseCustom, THEME);
  assert.deepEqual(descriptor, { fg: "#101114", bg: "#ff0000", inverse: true });
  assert.deepEqual(Object.keys(descriptor), ["fg", "bg", "inverse"]);

  const full = visual({
    fg: "#FF0000",
    bg: "#00FF00",
    bold: true,
    italic: true,
    underline: true,
    inverse: false,
  });
  const fullDescriptor = styleDescriptor(full, THEME);
  assert.deepEqual(fullDescriptor, { fg: "#ff0000", bg: "#00ff00", bold: true, italic: true, underline: true });
  assert.deepEqual(Object.keys(fullDescriptor), ["fg", "bg", "bold", "italic", "underline"]);

  // 反显但交换后的颜色不构成纯默认反显：两侧都偏离各自主题基准时都要输出。
  const inverseBothCustom = visual({ fg: "#00ff00", bg: "#0000ff", inverse: true });
  assert.deepEqual(styleDescriptor(inverseBothCustom, THEME), {
    fg: "#00ff00",
    bg: "#0000ff",
    inverse: true,
  });
  // 非纯默认反显中与主题默认相同的一侧被省略：实际前景等于主题前景时只输出 bg 与 inverse。
  const inverseSameForeground = visual({ fg: "#d4d4d4", bg: "#ff0000", inverse: true });
  assert.deepEqual(styleDescriptor(inverseSameForeground, THEME), { bg: "#ff0000", inverse: true });
  // 反显默认前景色与默认背景色互换即纯默认反显，不再输出 fg/bg。
  const inverseDefaultSwap = visual({ fg: "#101114", bg: "#d4d4d4", inverse: true });
  assert.deepEqual(styleDescriptor(inverseDefaultSwap, THEME), { inverse: true });
});

test("StyleRunCollector：过滤空白、线框、实心块与装饰 ASCII，保留反显/下划线标点", () => {
  const solid = visual({ fg: "#ffffff", bg: "#ffffff" });

  // 规则 1：纯空白且无可见样式；即使加粗或着色也丢弃（默认背景无对比，不是强调填充）。
  assert.deepEqual(collect([{ style: visual(), x: 0, width: 10, text: "          " }]).styles, []);
  assert.deepEqual(collect([{ style: visual({ bold: true }), x: 0, width: 4, text: "    " }]).styles, []);
  assert.deepEqual(collect([{ style: visual({ fg: "#ff0000" }), x: 0, width: 3, text: "   " }]).styles, []);
  // 反显/下划线覆盖空白是视觉范围，保留原始 x/width，text 为空。
  assert.deepEqual(collect([{ style: visual({ inverse: true }), x: 2, width: 4, text: "    " }]).styles, [
    { y: 0, x: 2, width: 4, text: "", inverse: true },
  ]);
  const underlinedGap = collect([{ style: visual({ underline: true }), x: 3, width: 2, text: "  " }]).styles;
  assert.deepEqual(underlinedGap, [{ y: 0, x: 3, width: 2, text: "", underline: true }]);

  // 规则 2：fg===bg 且只含空白/制表/块元素/盲文时一律丢弃。
  for (const decoration of ["████", "───", "⣿⣿⣿", "▀▄ ", "\t\t"]) {
    assert.deepEqual(
      collect([{ style: solid, x: 0, width: decoration.length, text: decoration }]).styles,
      [],
      decoration
    );
  }
  // fg!==bg 的彩色进度块必须保留。
  const progress = visual({ fg: "#0077ff", bg: "#1c1c2a" });
  assert.deepEqual(collect([{ style: progress, x: 11, width: 4, text: "▄▄▄▄" }]).styles, [
    { y: 0, x: 11, width: 4, text: "▄▄▄▄", fg: "#0077ff", bg: "#1c1c2a" },
  ]);
  // 实心同色但含真实文字时不是装饰。
  const sameColorText = visual({ fg: "#ff0000", bg: "#ff0000" });
  assert.deepEqual(collect([{ style: sameColorText, x: 0, width: 4, text: "TEXT" }]).styles, [
    { y: 0, x: 0, width: 4, text: "TEXT", fg: "#ff0000", bg: "#ff0000" },
  ]);

  // 规则 3/4：装饰 ASCII 集合即使着色/加粗也不算有意义文字；默认文字不输出。
  const dimDot = visual({ fg: "#323c5a" });
  assert.deepEqual(collect([{ style: dimDot, x: 0, width: 1, text: "." }]).styles, []);
  assert.deepEqual(collect([{ style: visual({ bold: true }), x: 0, width: 4, text: "+#-." }]).styles, []);
  assert.deepEqual(collect([{ style: visual({ italic: true }), x: 0, width: 1, text: "#" }]).styles, []);
  assert.deepEqual(collect([{ style: visual({ bg: "#232338" }), x: 0, width: 3, text: "..." }]).styles, []);
  assert.deepEqual(collect([{ style: visual({ fg: "#cd0000" }), x: 0, width: 1, text: "*" }]).styles, []);
  assert.deepEqual(
    collect([
      { style: visual({ fg: "#cd0000" }), x: 0, width: 5, text: "###" },
      { style: visual({ fg: "#cd0000" }), x: 4, width: 6, text: "/\\|~_" },
    ]).styles,
    []
  );
  assert.deepEqual(collect([{ style: visual(), x: 0, width: 9, text: "Plain text" }]).styles, []);
  assert.deepEqual(
    collect([{ style: visual({ fg: "#d4d4d4", bg: "#101114", bold: false }), x: 0, width: 2, text: "OK" }]).styles,
    []
  );
  // 反显或下划线的标点仍然可见（包括线框/盲文/实心块）。
  assert.deepEqual(
    collect([
      { style: visual({ fg: THEME.background, bg: THEME.foreground, inverse: true }), x: 0, width: 1, text: "." },
    ]).styles,
    [{ y: 0, x: 0, width: 1, text: ".", inverse: true }]
  );
  assert.deepEqual(collect([{ style: visual({ underline: true }), x: 0, width: 1, text: "+" }]).styles, [
    { y: 0, x: 0, width: 1, text: "+", underline: true },
  ]);
  assert.deepEqual(
    collect([{ style: visual({ underline: true, fg: "#5f87ff" }), x: 0, width: 3, text: "───" }]).styles,
    [{ y: 0, x: 0, width: 3, text: "───", fg: "#5f87ff", underline: true }]
  );
  assert.deepEqual(
    collect([
      { style: visual({ fg: THEME.background, bg: THEME.foreground, inverse: true }), x: 0, width: 2, text: "⣿⣿" },
    ]).styles,
    [{ y: 0, x: 0, width: 2, text: "⣿⣿", inverse: true }]
  );
});

test("StyleRunCollector：彩色线框/盲文纯装饰被过滤，块元素彩色进度块与彩色文字保留", () => {
  // 彩色圆角线框/盲文：无论前景色多鲜艳都过滤。
  for (const art of ["│──╰╯", "┌─┐│└─┘", "╭─╮╰─╯", "⣿⣶⣤", "⠋⠙⠹⠸", "─ ╰ ╯"]) {
    assert.deepEqual(
      collect([{ style: visual({ fg: "#ff5f87", bold: true }), x: 0, width: 8, text: art }]).styles,
      [],
      art
    );
  }
  // 反显/下划线覆盖线框永远保留。
  assert.deepEqual(
    collect([{ style: visual({ fg: "#5f87ff", underline: true }), x: 1, width: 4, text: "╰──╯" }]).styles,
    [{ y: 0, x: 1, width: 4, text: "╰──╯", fg: "#5f87ff", underline: true }]
  );
  // 块元素不在线框/盲文过滤集合中：彩色非实心块 width >= MIN_BLOCK_WIDTH(4) 才保留；fg===bg 的实心块丢弃。
  assert.equal(MIN_BLOCK_WIDTH, 4);
  assert.deepEqual(
    collect([{ style: visual({ fg: "#00d7ff", italic: true }), x: 4, width: 3, text: "▄▄▄" }]).styles,
    []
  );
  assert.deepEqual(collect([{ style: visual({ fg: "#00d7ff", italic: true }), x: 4, width: 4, text: "▄▄▄▄" }]).styles, [
    { y: 0, x: 4, width: 4, text: "▄▄▄▄", fg: "#00d7ff", italic: true },
  ]);
  assert.deepEqual(
    collect([{ style: visual({ fg: "#00d7ff", bg: "#00d7ff" }), x: 4, width: 8, text: "▄▄▄▄▄▄▄▄" }]).styles,
    []
  );
});

test("StyleRunCollector：语义标点与含字母数字/非 ASCII 的段保留，装饰 ASCII 集合仍过滤", () => {
  const semantic = "!?$>%:,;@&()[]{}<\"'";
  for (const [index, symbol] of [...semantic].entries()) {
    assert.deepEqual(
      collect([{ style: visual({ fg: "#cd0000" }), x: index, width: 1, text: symbol }]).styles,
      [{ y: 0, x: index, width: 1, text: symbol, fg: "#cd0000" }],
      symbol
    );
  }
  // 感叹号/问号等即使加粗也仍然保留。
  assert.deepEqual(collect([{ style: visual({ bold: true }), x: 0, width: 1, text: "!" }]).styles, [
    { y: 0, x: 0, width: 1, text: "!", bold: true },
  ]);
  // 含字母数字的路径/汉字/数字不被当成装饰 ASCII。
  assert.deepEqual(
    collect([
      { style: visual({ fg: "#00cd00" }), x: 0, width: 6, text: "/skill" },
      { style: visual({ fg: "#cdcd00" }), x: 7, width: 5, text: "2 天前" },
    ]).styles,
    [
      { y: 0, x: 0, width: 6, text: "/skill", fg: "#00cd00" },
      { y: 0, x: 7, width: 5, text: "2 天前", fg: "#cdcd00" },
    ]
  );
  // 星点 `. + #`、进度线、分隔符等纯装饰（可夹杂空白）仍然过滤。
  for (const noise of [". + #", " . . . ", "###", "***", "---+", "///", "\\\\\\", "~~~", "___", "|||"]) {
    assert.deepEqual(
      collect([{ style: visual({ fg: "#ff00ff", bold: true, bg: "#232338" }), x: 0, width: noise.length, text: noise }])
        .styles,
      [],
      noise
    );
  }
  // 只要含一个装饰集合之外的字符就不再是纯装饰。
  assert.deepEqual(collect([{ style: visual({ fg: "#cd0000" }), x: 0, width: 2, text: "!." }]).styles, [
    { y: 0, x: 0, width: 2, text: "!.", fg: "#cd0000" },
  ]);
});

test("StyleRunCollector：强调、颜色与背景按有效基线输出，并裁掉无背景段的首尾 ASCII 空格", () => {
  // 加粗宽字符：width 由调用方按列给出（4 个 CJK 字符 = 8 列）。
  assert.deepEqual(collect([{ style: visual({ bold: true }), x: 0, width: 8, text: "中文标题" }]).styles, [
    { y: 0, x: 0, width: 8, text: "中文标题", bold: true },
  ]);
  // 仅加粗时首尾空格对应列被裁掉：x=5 width=9 "  Title  " → x=7 width=5。
  const trimmed = collect([{ style: visual({ bold: true }), x: 5, width: 9, text: "  Title  " }]).styles;
  assert.deepEqual(trimmed, [{ y: 0, x: 7, width: 5, text: "Title", bold: true }]);
  // 字段顺序稳定：y,x,width,text 后接样式字段。
  assert.deepEqual(Object.keys(trimmed[0]!), ["y", "x", "width", "text", "bold"]);

  // 仅前景色。
  assert.deepEqual(
    collect([
      { style: visual({ fg: "#cd0000" }), x: 0, width: 5, text: "ERROR" },
      { style: visual({ fg: "#00cd00" }), x: 6, width: 2, text: "OK" },
    ]).styles,
    [
      { y: 0, x: 0, width: 5, text: "ERROR", fg: "#cd0000" },
      { y: 0, x: 6, width: 2, text: "OK", fg: "#00cd00" },
    ]
  );
  // 仅斜体。
  assert.deepEqual(collect([{ style: visual({ italic: true }), x: 1, width: 4, text: "Note" }]).styles, [
    { y: 0, x: 1, width: 4, text: "Note", italic: true },
  ]);

  // 背景色：保留原始 x/width（含两侧空格），text 裁剪。
  assert.deepEqual(collect([{ style: visual({ bg: "#232338" }), x: 3, width: 6, text: " CHIP " }]).styles, [
    { y: 0, x: 3, width: 6, text: "CHIP", bg: "#232338" },
  ]);
  // 下划线：保留整段范围。
  assert.deepEqual(collect([{ style: visual({ underline: true }), x: 2, width: 6, text: "  link" }]).styles, [
    { y: 0, x: 2, width: 6, text: "link", underline: true },
  ]);
  // 反显默认色：只输出 {inverse:true}，保留覆盖空格的全宽。
  const inverseStyle = visual({ fg: THEME.background, bg: THEME.foreground, inverse: true });
  assert.deepEqual(collect([{ style: inverseStyle, x: 2, width: 10, text: " Option A " }]).styles, [
    { y: 0, x: 2, width: 10, text: "Option A", inverse: true },
  ]);
  // 非 ASCII 语义符号：非装饰星点的 symbol-only 前景色变化保留为低优先级 35（含单字形 ● ✓ → 等）。
  assert.deepEqual(collect([{ style: visual({ fg: "#5c5cff" }), x: 0, width: 2, text: "→ " }]).styles, [
    { y: 0, x: 0, width: 1, text: "→", fg: "#5c5cff" },
  ]);
  assert.deepEqual(collect([{ style: visual({ fg: "#5c5cff" }), x: 0, width: 3, text: "→→ " }]).styles, [
    { y: 0, x: 0, width: 2, text: "→→", fg: "#5c5cff" },
  ]);
});

test("StyleRunCollector：摘要相对有效基线输出，app 统一底色不重复，纯默认反显仍按真实主题", () => {
  // app 自绘统一主背景 #0f0f17：红色文字只报告 fg，不重复报告每个 run 的 bg。
  assert.deepEqual(
    collect(
      [
        { style: visual({ fg: "#ff0000", bg: APP_BACKGROUND }), x: 0, width: 5, text: "ERROR" },
        { style: visual({ fg: THEME.foreground, bg: APP_BACKGROUND, bold: true }), x: 6, width: 5, text: "TITLE" },
      ],
      THEME,
      APP_BACKGROUND
    ).styles,
    [
      { y: 0, x: 0, width: 5, text: "ERROR", fg: "#ff0000" },
      { y: 0, x: 6, width: 5, text: "TITLE", bold: true },
    ]
  );
  // 与主背景不同的卡片/徽章背景仍需输出 bg；下划线在有效基线上不重复输出 bg。
  assert.deepEqual(
    collect(
      [
        { style: visual({ bg: "#252540", fg: "#ffffff" }), x: 1, width: 6, text: " CARD " },
        { style: visual({ bg: APP_BACKGROUND, underline: true }), x: 8, width: 4, text: "link" },
      ],
      THEME,
      APP_BACKGROUND
    ).styles,
    [
      { y: 0, x: 1, width: 6, text: "CARD", fg: "#ffffff", bg: "#252540" },
      { y: 0, x: 8, width: 4, text: "link", underline: true },
    ]
  );
  // 纯默认反显按真实终端主题判定：只输出 inverse，不因基线是 app 主背景而输出两个颜色。
  assert.deepEqual(
    collect(
      [
        {
          style: visual({ fg: THEME.background, bg: THEME.foreground, inverse: true }),
          x: 0,
          width: 8,
          text: "Option ",
        },
      ],
      THEME,
      APP_BACKGROUND
    ).styles,
    [{ y: 0, x: 0, width: 8, text: "Option", inverse: true }]
  );
  // app 主背景并非真实主题色时，默认前景文字在有效基线上是无样式文本，不输出。
  assert.deepEqual(
    collect([{ style: visual({ bg: APP_BACKGROUND }), x: 0, width: 5, text: "Plain" }], THEME, APP_BACKGROUND).styles,
    []
  );
});

test("StyleRunCollector：纯背景强调填充按宽且高对比保留，窄/低对比/主背景空白丢弃", () => {
  // 宽且高对比的纯背景填充：text 为空、保留原始 x/width、描述符只含 bg。
  assert.deepEqual(collect([{ style: visual({ bg: "#0000ee" }), x: 2, width: 10, text: " ".repeat(10) }]).styles, [
    { y: 0, x: 2, width: 10, text: "", bg: "#0000ee" },
  ]);
  assert.deepEqual(collect([{ style: visual({ bg: "#005f87" }), x: 0, width: 12, text: " ".repeat(12) }]).styles, [
    { y: 0, x: 0, width: 12, text: "", bg: "#005f87" },
  ]);
  assert.deepEqual(collect([{ style: visual({ bg: "#0077ff" }), x: 0, width: 8, text: " ".repeat(8) }]).styles, [
    { y: 0, x: 0, width: 8, text: "", bg: "#0077ff" },
  ]);
  // 恰好达到最小宽度与最小通道差：保留（RGB 最大通道差 24）。
  assert.equal(MIN_FILL_WIDTH, 6);
  assert.equal(MIN_FILL_CONTRAST, 24);
  assert.deepEqual(
    collect([{ style: visual({ bg: "#28282c" }), x: 0, width: MIN_FILL_WIDTH, text: " ".repeat(6) }]).styles,
    [{ y: 0, x: 0, width: 6, text: "", bg: "#28282c" }]
  );
  // 窄一格或通道差 23：丢弃。
  assert.deepEqual(collect([{ style: visual({ bg: "#28282c" }), x: 0, width: 5, text: " ".repeat(5) }]).styles, []);
  assert.deepEqual(collect([{ style: visual({ bg: "#27272b" }), x: 0, width: 20, text: " ".repeat(20) }]).styles, []);
  // 主题主背景本身、暗渐变 padding（#171722 距 #101114 仅 11）、底部亮渐变窄 4 列：全部丢弃。
  assert.deepEqual(
    collect([{ style: visual({ bg: THEME.background }), x: 0, width: 30, text: " ".repeat(30) }]).styles,
    []
  );
  assert.deepEqual(collect([{ style: visual({ bg: "#171722" }), x: 0, width: 30, text: " ".repeat(30) }]).styles, []);
  assert.deepEqual(collect([{ style: visual({ bg: "#0077ff" }), x: 0, width: 4, text: "    " }]).styles, []);
  // 实心 fg===bg 的亮色/渐变空白不是强调填充（真实彩色 TUI 底部渐变背景噪声）：即使宽且高对比也丢弃。
  for (const solidColor of ["#0077ff", "#ff5f87", "#ffd75f", "#ffffff"]) {
    assert.deepEqual(
      collect([{ style: visual({ fg: solidColor, bg: solidColor }), x: 0, width: 30, text: " ".repeat(30) }]).styles,
      [],
      solidColor
    );
  }
  // 非 ASCII 空白同样按空白处理：宽高对比背景保留为填充（text 为空）。
  assert.deepEqual(
    collect([{ style: visual({ bg: "#0000ee" }), x: 1, width: 8, text: "\u3000\u3000\u3000\u3000" }]).styles,
    [{ y: 0, x: 1, width: 8, text: "", bg: "#0000ee" }]
  );
  // 以 app 主背景 #0f0f17 为基线时：亮填充 #202040 保留；距基线仅 11 的 #171722 padding 与 5 列 #282850 丢弃。
  assert.deepEqual(
    collect([{ style: visual({ bg: "#202040" }), x: 0, width: 6, text: "      " }], THEME, APP_BACKGROUND).styles,
    [{ y: 0, x: 0, width: 6, text: "", bg: "#202040" }]
  );
  assert.deepEqual(
    collect(
      [
        { style: visual({ bg: "#171722" }), x: 0, width: 24, text: " ".repeat(24) },
        { style: visual({ bg: "#282850" }), x: 24, width: 5, text: "     " },
        { style: visual({ bg: APP_BACKGROUND }), x: 29, width: 20, text: " ".repeat(20) },
      ],
      THEME,
      APP_BACKGROUND
    ).styles,
    []
  );
  // 带文本的强调填充仍保留 text，同时保留完整背景范围。
  assert.deepEqual(collect([{ style: visual({ bg: "#0000ee" }), x: 0, width: 8, text: " PASS   " }]).styles, [
    { y: 0, x: 0, width: 8, text: "PASS", bg: "#0000ee" },
  ]);
});

test("StyleRunCollector：只裁 ASCII 空格，U+3000/NBSP 等非 ASCII 空白保留在 text 与列宽中且自洽", () => {
  // 全角空格占 2 列、NBSP 占 1 列；首尾 ASCII 空格各裁 1 列。
  // " \u3000Hi\u00a0 " 列宽 = 1 + 2 + 1 + 1 + 1 + 1 = 7 → x+1, width 5，text 为 "\u3000Hi\u00a0"（列宽 2+1+1+1=5）。
  const mixed = collect([{ style: visual({ bold: true }), x: 3, width: 7, text: " \u3000Hi\u00a0 " }]).styles;
  assert.deepEqual(mixed, [{ y: 0, x: 4, width: 5, text: "\u3000Hi\u00a0", bold: true }]);
  const run = mixed[0]!;
  assert.equal(run.text, "\u3000Hi\u00a0");
  // text 的显示列宽与输出 width 一致：U+3000 占 2 列，其余 3 个字符各 1 列。
  assert.equal(run.width, 5);

  // U+3000 与 NBSP 在首尾都不会被 ASCII 空格裁剪删掉；leading/trailing 只统计 U+0020。
  // "\u3000A\u00a0\u00a0" 列宽 = 2 + 1 + 1 + 1 = 5，无需扣列。
  const preserved = collect([{ style: visual({ fg: "#cd0000" }), x: 1, width: 5, text: "\u3000A\u00a0\u00a0" }]).styles;
  assert.deepEqual(preserved, [{ y: 0, x: 1, width: 5, text: "\u3000A\u00a0\u00a0", fg: "#cd0000" }]);

  // 纯非 ASCII 空白段视为空白：无背景时丢弃，不误报为可见文字。
  assert.deepEqual(
    collect([
      { style: visual({ bold: true }), x: 0, width: 2, text: "\u3000" },
      { style: visual({ fg: "#cd0000" }), x: 2, width: 2, text: "\u00a0\u00a0" },
    ]).styles,
    []
  );

  // 宽度裁剪与 text 偏移一致：前导是全角空格时不扣列，前导 ASCII 空格才扣列。
  const lead = collect([{ style: visual({ italic: true }), x: 0, width: 5, text: "\u3000 A " }]).styles;
  // "\u3000 A " = 2 + 1 + 1 + 1 = 5 列；尾部 ASCII 空格 1 列裁掉 → width 4，text "\u3000 A"。
  assert.deepEqual(lead, [{ y: 0, x: 0, width: 4, text: "\u3000 A", italic: true }]);
  const leadAscii = collect([{ style: visual({ italic: true }), x: 0, width: 4, text: " \u3000A" }]).styles;
  // " \u3000A" = 1 + 2 + 1 = 4 列；前导 ASCII 空格扣 1 列 → x=1 width=3，text "\u3000A" 列宽 3。
  assert.deepEqual(leadAscii, [{ y: 0, x: 1, width: 3, text: "\u3000A", italic: true }]);

  // 带背景/反显/下划线的段不裁剪，U+3000/NBSP 原样保留。
  // " \u3000AB\u00a0 " = 1 + 2 + 1 + 1 + 1 + 1 = 7 列；" \u3000\u00a0 " 前有全角空格+NBSP+ASCII 空格 = 4 列。
  assert.deepEqual(
    collect([
      { style: visual({ bg: "#0000ee" }), x: 0, width: 7, text: " \u3000AB\u00a0 " },
      { style: visual({ inverse: true }), x: 8, width: 4, text: "\u3000\u00a0 " },
    ]).styles,
    [
      { y: 0, x: 0, width: 7, text: "\u3000AB\u00a0", bg: "#0000ee" },
      // 反显覆盖的纯空白段：保留原始范围，但 blank 统一输出 text:""（不把不可见空白当作文本）。
      { y: 0, x: 8, width: 4, text: "", inverse: true },
    ]
  );
});

test("StyleRunCollector：beginRow 决定输出行号，finish 返回副本且可重复调用", () => {
  const collector = new StyleRunCollector(THEME);
  collector.beginRow(3);
  collector.push(visual({ bold: true }), 1, 2, "Hi");
  collector.beginRow(7);
  collector.push(visual({ fg: "#cd0000" }), 0, 3, "Err");
  const first = collector.finish();
  assert.deepEqual(first, {
    styles: [
      { y: 3, x: 1, width: 2, text: "Hi", bold: true },
      { y: 7, x: 0, width: 3, text: "Err", fg: "#cd0000" },
    ],
    truncated: false,
  });
  // finish 的返回值不随后续收集变化。
  collector.push(visual({ italic: true }), 0, 1, "x");
  assert.equal(first.styles.length, 2);
  assert.equal(collector.finish().styles.length, 3);
});

test("StyleRunCollector：段数预算恰好用满不截断；同分晚到者不替换、只标记截断", () => {
  const exact = new StyleRunCollector(THEME);
  for (let index = 0; index < MAX_STYLE_RUNS; index += 1) exact.push(visual({ fg: "#cd0000" }), 0, 1, `w${index}`);
  const exactResult = exact.finish();
  assert.equal(exactResult.styles.length, MAX_STYLE_RUNS);
  assert.equal(exactResult.truncated, false);
  assert.deepEqual(exactResult.styles[0], { y: 0, x: 0, width: 1, text: "w0", fg: "#cd0000" });
  assert.deepEqual(exactResult.styles.at(-1), { y: 0, x: 0, width: 1, text: "w127", fg: "#cd0000" });

  // 用满后到达的装饰噪点本就会被过滤，不算候选，不触发截断。
  exact.push(visual(), 0, 1, ".");
  exact.push(visual({ fg: "#323c5a" }), 0, 1, ".");
  assert.equal(exact.finish().truncated, false);

  // 用满后的同分合格候选：标记截断，但同分不替换更早的候选。
  exact.push(visual({ fg: "#00cd00" }), 0, 1, "late");
  const sameScore = exact.finish();
  assert.equal(sameScore.styles.length, MAX_STYLE_RUNS);
  assert.equal(sameScore.truncated, true);
  assert.equal(
    sameScore.styles.some((item) => item.text === "late"),
    false
  );
  assert.equal(sameScore.styles.at(-1)?.text, "w127");
});

test("StyleRunCollector：优先级 Top-K 让后出现的高信号段替换早先低优先级前景段，最终仍按 row-major 输出", () => {
  const collector = new StyleRunCollector(THEME);
  for (let index = 0; index < MAX_STYLE_RUNS; index += 1) {
    collector.beginRow(0);
    // 早先 128 段全是低优先级（muted 灰色 fg-only=45）的 gutter。
    collector.push(visual({ fg: "#5c6370" }), index, 1, `g${index}`);
  }
  // 后出现的信号：反显 100 > 下划线 95 > 背景 90 > 强调填充 85 > 加粗 80 > 斜体 60 > vivid 前景 55 > muted 前景 45。
  collector.beginRow(5);
  collector.push(visual({ fg: THEME.background, bg: THEME.foreground, inverse: true }), 0, 6, "SELECT");
  collector.push(visual({ underline: true }), 8, 4, "link");
  collector.push(visual({ bg: "#0000ee" }), 14, 6, " PASS ");
  collector.push(visual({ bold: true }), 22, 5, "TITLE");
  collector.push(visual({ italic: true }), 28, 4, "Note");
  collector.beginRow(6);
  // 后到的红色前景 ERROR：vivid chroma 205 >= 64 → 55，高于早先 muted gutter 45，因此也替换掉一个尾段。
  collector.push(visual({ fg: "#cd0000" }), 0, 5, "ERROR");

  const result = collector.finish();
  assert.equal(result.truncated, true);
  assert.equal(result.styles.length, MAX_STYLE_RUNS);
  // 最终按原始行列顺序输出：第 0 行剩余的低优先级段在前，高优先级后到者按自身到达顺序在后。
  assert.equal(result.styles[0]?.text, "g0");
  const late = result.styles.slice(-6);
  assert.deepEqual(late, [
    { y: 5, x: 0, width: 6, text: "SELECT", inverse: true },
    { y: 5, x: 8, width: 4, text: "link", underline: true },
    { y: 5, x: 14, width: 6, text: "PASS", bg: "#0000ee" },
    { y: 5, x: 22, width: 5, text: "TITLE", bold: true },
    { y: 5, x: 28, width: 4, text: "Note", italic: true },
    { y: 6, x: 0, width: 5, text: "ERROR", fg: "#cd0000" },
  ]);
  // 低优先级段只剩 g0..g121（122 段）；g122..g127 六个最晚的 muted 段被淘汰。
  const early = result.styles.slice(0, MAX_STYLE_RUNS - 6);
  assert.deepEqual(
    early.map((item) => item.text),
    Array.from({ length: 122 }, (_, index) => `g${index}`)
  );
  // 行列号始终属于原 run：g121 仍在 y=0、x=121。
  assert.deepEqual(early.at(-1), { y: 0, x: 121, width: 1, text: "g121", fg: "#5c6370" });
});

test("StyleRunCollector：优先级分数决定字符预算的接纳顺序，后到的高优先级短段挤掉早先长低优先级段", () => {
  const collector = new StyleRunCollector(THEME);
  // 9 段各 480 字的低优先级前景段共 4320 字符。
  for (let index = 0; index < 9; index += 1) {
    collector.beginRow(index);
    collector.push(visual({ fg: "#9a9a9a" }), 0, 480, "a".repeat(480));
  }
  // 末尾到达的反显短段优先级最高，应优先占用字符预算。
  collector.beginRow(12);
  collector.push(visual({ fg: THEME.background, bg: THEME.foreground, inverse: true }), 0, 3, "KEY");
  const result = collector.finish();
  assert.equal(result.truncated, true);
  // 反显 3 字优先占用字符预算：之后最多还能放下 8 段 480 字（3843 ≤ 4096）；第 9 段低优先级放不下被跳过。
  const foreground = result.styles.filter((item) => item.fg === "#9a9a9a");
  assert.equal(foreground.length, 8);
  assert.equal(foreground.length * 480 + 3, 3843);
  assert.ok(foreground.length * 480 + 3 + 480 > MAX_STYLE_TEXT_CHARS);
  // 输出仍按原始行号排序：早先的 foreground 段在前，KEY 在最后；优先级只影响谁进入预算，不改变输出顺序。
  assert.equal(result.styles.length, 9);
  assert.deepEqual(result.styles.at(-1), { y: 12, x: 0, width: 3, text: "KEY", inverse: true });
  assert.equal(result.styles[0]?.text, "a".repeat(480));
});

test("StyleRunCollector：文本字符预算恰好 4096 用满不截断，超出时跳过放不下的候选并保留后续短段", () => {
  const exact = new StyleRunCollector(THEME);
  for (let index = 0; index < 4; index += 1) exact.push(visual({ fg: "#cd0000" }), 0, 1000, "a".repeat(1000));
  exact.push(visual({ fg: "#cd0000" }), 0, 96, "b".repeat(96));
  const atLimit = exact.finish();
  assert.equal(atLimit.styles.length, 5);
  assert.equal(
    atLimit.styles.reduce((total, run) => total + run.text.length, 0),
    MAX_STYLE_TEXT_CHARS
  );
  assert.equal(atLimit.truncated, false);
  // 恰好用满后只剩装饰噪点时仍不截断。
  exact.push(visual(), 0, 1, ".");
  assert.equal(exact.finish().truncated, false);
  // 再多一个字符的合格候选放不下：被跳过并标记截断，不挤掉已经接纳的段。
  exact.push(visual({ fg: "#cd0000" }), 0, 1, "c");
  const overflow = exact.finish();
  assert.equal(overflow.styles.length, 5);
  assert.equal(overflow.truncated, true);
  assert.equal(
    overflow.styles.some((run) => run.text === "c"),
    false
  );

  // 单个超长段被跳过；后面能放下的短段（例如 ERROR）仍然进入。
  const huge = new StyleRunCollector(THEME);
  huge.push(visual({ bold: true }), 0, MAX_STYLE_TEXT_CHARS + 1, "a".repeat(MAX_STYLE_TEXT_CHARS + 1));
  assert.deepEqual(huge.finish(), { styles: [], truncated: true });
  huge.push(visual({ fg: "#cd0000" }), 0, 5, "ERROR");
  const afterHuge = huge.finish();
  assert.deepEqual(afterHuge, {
    styles: [{ y: 0, x: 0, width: 5, text: "ERROR", fg: "#cd0000" }],
    truncated: true,
  });

  // 恰好 4096 字的单段可被接纳且不截断。
  const single = new StyleRunCollector(THEME);
  single.push(visual({ fg: "#cd0000" }), 0, MAX_STYLE_TEXT_CHARS, "z".repeat(MAX_STYLE_TEXT_CHARS));
  const singleResult = single.finish();
  assert.equal(singleResult.truncated, false);
  assert.equal(singleResult.styles[0]?.text.length, MAX_STYLE_TEXT_CHARS);
});

test("StyleRunCollector：超长日志段占满字符预算时被跳过，后续短 ERROR 仍保留（A8 场景）", () => {
  const collector = new StyleRunCollector(THEME);
  // 8 行各 480 字的红色加粗日志：3840 字。
  for (let y = 0; y < 8; y += 1) {
    collector.beginRow(y);
    collector.push(visual({ fg: "#cd0000", bold: true }), 0, 480, "x".repeat(480));
  }
  // 接着 300 字绿色加粗字段：3840 + 300 = 4140 > 4096，放不下，应被跳过。
  collector.beginRow(8);
  collector.push(visual({ fg: "#00cd00", bold: true }), 0, 300, "y".repeat(300));
  // 最后的红色 ERROR 只有 5 字：3840 + 5 = 3845 ≤ 4096，仍能进入。
  collector.beginRow(9);
  collector.push(visual({ fg: "#cd0000" }), 4, 5, "ERROR");
  const result = collector.finish();
  assert.equal(result.truncated, true);
  assert.equal(result.styles.length, 9);
  assert.equal(
    result.styles.some((run) => run.fg === "#00cd00"),
    false
  );
  assert.deepEqual(result.styles.at(-1), { y: 9, x: 4, width: 5, text: "ERROR", fg: "#cd0000" });
  assert.equal(
    result.styles.reduce((total, run) => total + run.text.length, 0),
    3845
  );
  const wide = new StyleRunCollector(THEME);
  wide.push(visual({ bold: true }), 0, 8, "  中文  ");
  const wideRun = wide.finish().styles[0]!;
  assert.equal(wideRun.text, "中文");
  assert.equal(wideRun.width, 4);
});

test("diffStyleGrids：相同样式表无变化；反显标志不影响有效外观", () => {
  const cols = 6;
  const rows = 2;
  const base = gridOf(cols, rows);
  const target = gridOf(cols, rows);
  const same = diffStyleGrids(base, target);
  assert.equal(same.region, undefined);
  assert.equal("themeChanged" in same, false);
  assert.deepEqual(same, { changes: [], truncated: false });

  // 有效显示外观相同（fg/bg/bold/italic/underline 一致）但 inverse 标志不同：外观等价即无变化。
  const normalRed = visual({ fg: "#ff0000" });
  const flaggedRed = visual({ fg: "#ff0000", inverse: true });
  const before = gridFromRows([[normalRed]]);
  const after = gridFromRows([[flaggedRed]]);
  const equivalent = diffStyleGrids(before, after);
  assert.deepEqual(equivalent.changes, []);
  assert.equal(equivalent.truncated, false);
  assert.equal(equivalent.region, undefined);
  assert.equal("themeChanged" in equivalent, false);
});

test("diffStyleGrids：反显移动把移出与移入区域分为两段并附带目标文本", () => {
  const inverseDefault = visual({ fg: THEME.background, bg: THEME.foreground, inverse: true });
  const baseRows = blankRows(12, 1);
  for (let x = 2; x <= 5; x += 1) baseRows[0]![x] = inverseDefault;
  const targetRows = blankRows(12, 1);
  for (let x = 8; x <= 11; x += 1) targetRows[0]![x] = inverseDefault;
  const base = gridFromRows(baseRows);
  const target = gridFromRows(targetRows);
  const cells = textCells(["  ABCD  WXYZ"]);

  const diff = diffStyleGrids(base, target, cells);
  assert.equal(diff.truncated, false);
  assert.deepEqual(diff.region, { x: 2, y: 0, width: 10, height: 1 });
  assert.deepEqual(diff.changes, [
    { y: 0, x: 2, width: 4, text: "ABCD", before: { inverse: true }, after: {} },
    { y: 0, x: 8, width: 4, text: "WXYZ", before: {}, after: { inverse: true } },
  ]);
  // before/after 始终存在；目标文本只出现在 models 可读的字段中，且不覆盖结构化样式。
  assert.deepEqual(Object.keys(diff.changes[0]!.before), ["inverse"]);
  assert.deepEqual(diff.changes[0]!.after, {});

  // 未提供目标字符格时不带 text 字段，回退逐列精确比较。
  const withoutCells = diffStyleGrids(base, target);
  assert.equal("text" in withoutCells.changes[0]!, false);
  assert.deepEqual(
    withoutCells.changes,
    diff.changes.map(({ text: _text, ...change }) => change)
  );
});

test("diffStyleGrids：仅前景色变化、默认样式 {} 与连续同变化对合并", () => {
  const cols = 7;
  const baseRows = blankRows(cols, 3);
  const targetRows = blankRows(cols, 3);
  // y=0：连续 3 格由绿变红，应合并为一段 width=3；第 4 格保持绿色。
  for (let x = 0; x < 4; x += 1) {
    baseRows[0]![x] = visual({ fg: "#00cd00", bold: true });
    targetRows[0]![x] = x < 3 ? visual({ fg: "#cd0000", bold: true }) : visual({ fg: "#00cd00", bold: true });
  }
  // y=1：默认样式加粗，before 为 {}。
  targetRows[1]![2] = visual({ bold: true });
  // y=2：自定前景色回到默认，after 为 {}。
  baseRows[2]![4] = visual({ fg: "#5c5cff" });
  const base = gridFromRows(baseRows);
  const target = gridFromRows(targetRows);
  const cells = textCells(["ERROR!!", "  TITLE", " a  b c"].map((line) => line.padEnd(cols)));
  const diff = diffStyleGrids(base, target, cells);

  assert.equal(diff.truncated, false);
  assert.deepEqual(diff.changes, [
    { y: 0, x: 0, width: 3, text: "ERR", before: { fg: "#00cd00", bold: true }, after: { fg: "#cd0000", bold: true } },
    { y: 1, x: 2, width: 1, text: "T", before: {}, after: { bold: true } },
    { y: 2, x: 4, width: 1, text: "b", before: { fg: "#5c5cff" }, after: {} },
  ]);
  // 包围盒覆盖三行，宽由最右差异格决定（x=4），左界由最左差异格决定（x=0）。
  assert.deepEqual(diff.region, { x: 0, y: 0, width: 5, height: 3 });
});

test("diffStyleGrids：按目标字素对齐，宽字符续格不单独成段也不重复文本", () => {
  // 例 1：基线 x0 加粗 'a'、x1 普通 'b'；目标 x0-x1 被普通宽字符 '中' 占据。
  // 单位 [0,2) 内任一列变化即整格变化：before 取第一个不同列（x0 bold），after 取目标 lead（x0 plain），width=2。
  const baseRows = blankRows(4, 1);
  baseRows[0]![0] = visual({ bold: true });
  const base = gridFromRows(baseRows);
  const target = gridFromRows(blankRows(4, 1));
  const first = diffStyleGrids(base, target, textCells(["中 a"]));
  assert.equal(first.truncated, false);
  assert.deepEqual(first.changes, [{ y: 0, x: 0, width: 2, text: "中", before: { bold: true }, after: {} }]);
  assert.deepEqual(first.region, { x: 0, y: 0, width: 2, height: 1 });

  // 例 2：目标宽字符 '中' 的 lead 与续格都为加粗；整格只报一段 width=2、text="中"。
  const plainBase = gridOf(4, 1);
  const styledRows = blankRows(4, 1);
  styledRows[0]![1] = visual({ bold: true });
  styledRows[0]![2] = visual({ bold: true });
  const second = diffStyleGrids(plainBase, gridFromRows(styledRows), textCells(["a中b"]));
  assert.deepEqual(second.changes, [{ y: 0, x: 1, width: 2, text: "中", before: {}, after: { bold: true } }]);
  assert.deepEqual(second.region, { x: 1, y: 0, width: 2, height: 1 });

  // 例 3：目标 lead 加粗而续格样式不一致时以 lead 为准，续格不会单独报 width=1 的无文本段。
  const inconsistentRows = blankRows(4, 1);
  inconsistentRows[0]![1] = visual({ bold: true });
  const third = diffStyleGrids(plainBase, gridFromRows(inconsistentRows), textCells(["a中b"]));
  assert.deepEqual(third.changes, [{ y: 0, x: 1, width: 2, text: "中", before: {}, after: { bold: true } }]);

  // 例 4：基线宽字符本身从加粗变普通（含续格），同样整格对齐。
  const boldWideRows = blankRows(4, 1);
  boldWideRows[0]![1] = visual({ bold: true });
  boldWideRows[0]![2] = visual({ bold: true });
  const fourth = diffStyleGrids(gridFromRows(boldWideRows), plainBase, textCells(["a中b"]));
  assert.deepEqual(fourth.changes, [{ y: 0, x: 1, width: 2, text: "中", before: { bold: true }, after: {} }]);

  // 缺少目标字符格时回退逐列精确比较（保持旧行为，不附带 text）。
  const fallback = diffStyleGrids(plainBase, gridFromRows(styledRows));
  assert.deepEqual(fallback.changes, [{ y: 0, x: 1, width: 2, before: {}, after: { bold: true } }]);
});

test("diffStyleGrids：宽字符续格不重复拼接文本，text 为空时省略字段", () => {
  // 4 列：中(2) 文(2) | 空格 + 标点。
  const base = gridOf(5, 1);
  const targetRows = blankRows(5, 1);
  for (let x = 0; x < 4; x += 1) targetRows[0]![x] = visual({ bold: true });
  // 第 5 列是纯空格区域上的反显（有效显示色为默认前景/背景互换），trim 后为空，不应输出 text。
  targetRows[0]![4] = visual({ fg: THEME.background, bg: THEME.foreground, inverse: true });
  const target = gridFromRows(targetRows);
  const cells = textCells(["中文 "]);
  const diff = diffStyleGrids(base, target, cells);
  assert.equal(diff.changes.length, 2);
  assert.deepEqual(diff.changes[0], {
    y: 0,
    x: 0,
    width: 4,
    text: "中文",
    before: {},
    after: { bold: true },
  });
  assert.equal("text" in diff.changes[1]!, false);
  assert.deepEqual(diff.changes[1], { y: 0, x: 4, width: 1, before: {}, after: { inverse: true } });

  // 目标帧字符格缺失或行较短时只是不附带文本，不会越界。
  assert.equal("text" in diffStyleGrids(base, target, []).changes[0]!, false);
  assert.equal("text" in diffStyleGrids(base, target, [[]]).changes[0]!, false);
});

test("diffStyleGrids：过滤星点/实心块/暗渐变/窄填充动画，选中移动仍只报两段且不截断", () => {
  // 12 行 60 列：前 4 行每格都是不同颜色的装饰 ASCII（每行 60 段，共 240 段旧噪声）；
  // 第 5-6 行是暗背景渐变空白动画（宽但低对比）；第 7 行是实心块颜色动画；
  // 第 8-9 行是窄亮色块动画；第 11 行才是真实反显选中移动。
  const cols = 60;
  const rows = 12;
  const baseRows = blankRows(cols, rows);
  const targetRows = blankRows(cols, rows);
  const lines: string[] = [];
  const decorative = ".+# ";
  for (let y = 0; y < 4; y += 1) {
    let line = "";
    for (let x = 0; x < cols; x += 1) {
      const phase = y * 31 + x * 7;
      baseRows[y]![x] = visual({ fg: rgbToHex((phase * 2654435) & 0x3f3f3f) });
      targetRows[y]![x] = visual({ fg: rgbToHex(((phase + 13) * 40503) & 0x7f7f7f) });
      line += decorative[x % decorative.length]!;
    }
    lines.push(line);
  }
  for (let y = 4; y < rows; y += 1) lines.push("");
  // 暗背景渐变：相对主题主背景通道差 6–14 < 24，宽 30 列也应静默。
  for (let y = 4; y <= 5; y += 1) {
    for (let x = 0; x < cols; x += 1) {
      const shade = x < 30 ? 0 : 1;
      baseRows[y]![x] = visual({ bg: shade === 0 ? "#15161c" : "#171722" });
      targetRows[y]![x] = visual({ bg: shade === 0 ? "#171722" : "#15161c" });
      lines[y] = lines[y]!.padEnd(cols, " ");
    }
  }
  // 实心块颜色动画：fg===bg，整行都是块元素，应全部静默。
  lines[6] = "█".repeat(cols);
  for (let x = 0; x < cols; x += 1) {
    baseRows[6]![x] = visual({ fg: "#335577", bg: "#335577" });
    targetRows[6]![x] = visual({ fg: "#557799", bg: "#557799" });
  }
  // 窄亮色块动画（宽 4 < MIN_FILL_WIDTH）：即使高对比也不报。
  for (let y = 7; y <= 8; y += 1) {
    lines[y] = " ".repeat(cols);
    for (let start = 0; start < cols; start += 8) {
      for (let x = start; x < start + 4; x += 1) {
        baseRows[y]![x] = visual({ bg: "#0000ee" });
        targetRows[y]![x] = visual({ bg: "#005f87" });
      }
    }
  }
  lines[9] = " ".repeat(cols);
  // y=10 留一行默认空白。y=11：真实反显选中从 Option A 移到 Option B。
  const menu = "  Option A      Option B      Option C";
  lines[11] = menu.padEnd(cols, " ");
  for (let x = 2; x <= 9; x += 1)
    baseRows[11]![x] = visual({ fg: THEME.background, bg: THEME.foreground, inverse: true });
  for (let x = 16; x <= 23; x += 1)
    targetRows[11]![x] = visual({ fg: THEME.background, bg: THEME.foreground, inverse: true });

  const cells = textCells(lines);
  const diff = diffStyleGrids(gridFromRows(baseRows), gridFromRows(targetRows), cells);
  assert.equal(diff.truncated, false);
  assert.equal("themeChanged" in diff, false);
  assert.deepEqual(diff.changes, [
    { y: 11, x: 2, width: 8, text: "Option A", before: { inverse: true }, after: {} },
    { y: 11, x: 16, width: 8, text: "Option B", before: {}, after: { inverse: true } },
  ]);
  // region 只覆盖保留的可读变化，不含任何被过滤的装饰列/行。
  assert.deepEqual(diff.region, { x: 2, y: 11, width: 22, height: 1 });

  // 只有装饰动画时：无 changes、无 region、不截断，diffSnapshots 仍视为 unchanged。
  const animatedBaseRows = baseRows.map((row) => [...row]);
  const animatedTargetRows = targetRows.map((row) => [...row]);
  for (let y = 11; y < rows; y += 1) {
    animatedBaseRows[y] = Array.from({ length: cols }, () => visual());
    animatedTargetRows[y] = Array.from({ length: cols }, () => visual());
  }
  const noSelectionBase = gridFromRows(animatedBaseRows);
  const noSelectionTarget = gridFromRows(animatedTargetRows);
  const pure = diffStyleGrids(noSelectionBase, noSelectionTarget, cells);
  assert.deepEqual(pure, { changes: [], truncated: false });
  const pureSnapshots = diffSnapshots(
    snapshotFrame(
      1,
      cols,
      lines.map((line, y) => (y >= 11 ? "" : line)),
      noSelectionBase
    ),
    snapshotFrame(
      2,
      cols,
      lines.map((line, y) => (y >= 11 ? "" : line)),
      noSelectionTarget
    ),
    cells
  );
  assert.equal(pureSnapshots.unchanged, true);
  assert.equal(pureSnapshots.changedLines.length, 0);
  assert.equal("styleChanges" in pureSnapshots, false);
  assert.equal("styleChangesTruncated" in pureSnapshots, false);
  assert.equal("changedRegion" in pureSnapshots, false);
  assert.equal("themeChanged" in pureSnapshots, false);
});

test("diffStyleGrids：宽强调填充的出现/消失/颜色变化被报告，窄/低对比/窄渐变静默", () => {
  const cols = 24;
  const baseRows = blankRows(cols, 1);
  const targetRows = blankRows(cols, 1);
  // x0..9 宽 10 高对比填充出现：#0000ee（蓝底反显键位提示）。
  for (let x = 0; x < 10; x += 1) targetRows[0]![x] = visual({ bg: "#0000ee" });
  // x10..17 宽 8 填充消失（之前 #005f87 高对比）。
  for (let x = 10; x < 18; x += 1) baseRows[0]![x] = visual({ bg: "#005f87" });
  // x18..23 宽 6 填充换色：由 #0000ee 变 #0077ff。
  for (let x = 18; x < 24; x += 1) {
    baseRows[0]![x] = visual({ bg: "#0000ee" });
    targetRows[0]![x] = visual({ bg: "#0077ff" });
  }
  const lines = [" ".repeat(cols)];
  const diff = diffStyleGrids(gridFromRows(baseRows), gridFromRows(targetRows), textCells(lines));
  assert.equal(diff.truncated, false);
  assert.deepEqual(diff.changes, [
    { y: 0, x: 0, width: 10, before: {}, after: { bg: "#0000ee" } },
    { y: 0, x: 10, width: 8, before: { bg: "#005f87" }, after: {} },
    { y: 0, x: 18, width: 6, before: { bg: "#0000ee" }, after: { bg: "#0077ff" } },
  ]);
  assert.equal("text" in diff.changes[0]!, false);
  assert.deepEqual(diff.region, { x: 0, y: 0, width: 24, height: 1 });

  // 同帧里混入的窄亮填充（宽 5）与宽暗渐变（通道差 < 24）不进入 changes/region。
  const noisyBase = blankRows(cols, 1);
  const noisyTarget = blankRows(cols, 1);
  for (let x = 2; x < 7; x += 1) noisyTarget[0]![x] = visual({ bg: "#0000ee" });
  const dark = diffStyleGrids(
    gridFromRows(Array.from({ length: 1 }, () => Array.from({ length: cols }, () => visual({ bg: "#15161c" })))),
    gridFromRows(Array.from({ length: 1 }, () => Array.from({ length: cols }, () => visual({ bg: "#171722" })))),
    textCells(lines)
  );
  assert.deepEqual(dark, { changes: [], truncated: false });
  // 仅窄亮填充变化时同样静默。
  const narrow = diffStyleGrids(gridFromRows(noisyBase), gridFromRows(noisyTarget), textCells(lines));
  assert.deepEqual(narrow, { changes: [], truncated: false });
});

test("diffStyleGrids：彩色边框/盲文/实心块与语义标点的可读性过滤；彩色进度块与反显线框保留", () => {
  // 一行内用分隔空格分段：每段测试一种过滤规则。分隔空格样式不变，避免相邻段被合并。
  const segments: { text: string; base: CellVisualStyle; target: CellVisualStyle; kept: boolean; label: string }[] = [
    { text: "│──╰╯", base: visual(), target: visual({ fg: "#5f87ff" }), kept: false, label: "彩色线框" },
    { text: "⣿⣿", base: visual(), target: visual({ fg: "#ff5f87" }), kept: false, label: "彩色盲文" },
    { text: "...", base: visual({ fg: "#323c5a" }), target: visual({ fg: "#ffffff" }), kept: false, label: "星点渐变" },
    { text: "####", base: visual({ bold: true }), target: visual({ bold: false }), kept: false, label: "装饰井号" },
    {
      text: "████",
      base: visual({ fg: "#335577", bg: "#335577" }),
      target: visual({ fg: "#557799", bg: "#557799" }),
      kept: false,
      label: "实心块换色",
    },
    { text: "!!!!", base: visual({ fg: "#cd0000" }), target: visual({ fg: "#cdcd00" }), kept: true, label: "感叹号" },
    { text: "????", base: visual(), target: visual({ fg: "#00cd00" }), kept: true, label: "问号" },
    { text: ">>>>", base: visual(), target: visual({ bold: true }), kept: true, label: "箭头提示符" },
    {
      text: "....",
      base: visual(),
      target: visual({ inverse: true, fg: THEME.background, bg: THEME.foreground }),
      kept: true,
      label: "反显标点",
    },
    { text: "───", base: visual(), target: visual({ underline: true }), kept: true, label: "下划线线框" },
    {
      text: "▄▄▄▄",
      base: visual({ fg: "#0077ff", bg: "#1c1c2a" }),
      target: visual({ fg: "#00ff00", bg: "#1c1c2a" }),
      kept: true,
      label: "彩色进度块",
    },
    {
      text: "ERROR",
      base: visual({ fg: "#00cd00" }),
      target: visual({ fg: "#cd0000" }),
      kept: true,
      label: "彩色文字",
    },
  ];
  const baseRow: CellVisualStyle[] = [];
  const targetRow: CellVisualStyle[] = [];
  const cellsRow: TerminalCell[] = [];
  const expected: {
    y: number;
    x: number;
    width: number;
    text: string;
    before: StyleDescriptor;
    after: StyleDescriptor;
  }[] = [];
  for (const segment of segments) {
    const xStart = baseRow.length;
    for (const char of segment.text) {
      const x = baseRow.length;
      baseRow.push(segment.base);
      targetRow.push(segment.target);
      cellsRow.push({
        x,
        y: 0,
        text: char,
        width: 1,
        fg: THEME.foreground,
        bg: THEME.background,
        bold: false,
        italic: false,
        underline: false,
        inverse: false,
      });
    }
    if (segment.kept) {
      expected.push({
        y: 0,
        x: xStart,
        width: segment.text.length,
        text: segment.text,
        before: styleDescriptor(segment.base, THEME),
        after: styleDescriptor(segment.target, THEME),
      });
    }
    baseRow.push(visual());
    targetRow.push(visual());
    cellsRow.push({
      x: baseRow.length - 1,
      y: 0,
      text: " ",
      width: 1,
      fg: THEME.foreground,
      bg: THEME.background,
      bold: false,
      italic: false,
      underline: false,
      inverse: false,
    });
  }
  const diff = diffStyleGrids(gridFromRows([baseRow]), gridFromRows([targetRow]), [cellsRow]);
  assert.equal(diff.truncated, false);
  assert.deepEqual(
    diff.changes.map((change) => change.text),
    segments.filter((segment) => segment.kept).map((segment) => segment.text)
  );
  for (const [index, change] of diff.changes.entries()) {
    const want = expected[index]!;
    assert.equal(change.x, want.x);
    assert.equal(change.width, want.width);
    assert.equal(change.text, want.text);
    assert.deepEqual(change.before, want.before, want.text);
    assert.deepEqual(change.after, want.after, want.text);
  }
  // region 仅覆盖保留段：从第一个保留段 !!!! 到最后的 ERROR，而不是最左侧被过滤的线框。
  const firstKept = expected[0]!;
  const lastKept = expected.at(-1)!;
  assert.deepEqual(diff.region, {
    x: firstKept.x,
    y: 0,
    width: lastKept.x + lastKept.width - firstKept.x,
    height: 1,
  });
});

test("diffStyleGrids：目标文字同时变化且样式变化时，与 changedLines 重叠并各自报告", () => {
  const cols = 8;
  const baseLines = ["OK"];
  const targetLines = ["ERROR"];
  const baseRows = blankRows(cols, 1);
  for (let x = 0; x < 2; x += 1) baseRows[0]![x] = visual({ fg: "#00cd00" });
  const targetRows = blankRows(cols, 1);
  for (let x = 0; x < 5; x += 1) targetRows[0]![x] = visual({ fg: "#cd0000" });
  const diff = diffSnapshots(
    snapshotFrame(1, cols, baseLines, gridFromRows(baseRows)),
    snapshotFrame(2, cols, targetLines, gridFromRows(targetRows)),
    textCells(["ERROR   "])
  );
  assert.equal(diff.unchanged, false);
  assert.deepEqual(diff.changedLines, [{ y: 0, before: "OK", after: "ERROR" }]);
  // 文字与样式同时变化：同一行/区域可同时出现在 changedLines 与 styleChanges。
  assert.deepEqual(diff.styleChanges, [
    { y: 0, x: 0, width: 2, text: "ER", before: { fg: "#00cd00" }, after: { fg: "#cd0000" } },
    { y: 0, x: 2, width: 3, text: "ROR", before: {}, after: { fg: "#cd0000" } },
  ]);
  assert.equal(diff.styleChangesTruncated, undefined);
  // 文本区域由较短基线 "OK"→"ERROR" 得到 x0..4（宽 5），样式区域 x0..4；并集为 x0..4 宽 5。
  assert.deepEqual(diff.changedRegion, { x: 0, y: 0, width: 5, height: 1 });

  // 文字变化但样式未变（默认文字）：不产生 styleChanges。
  const textOnly = diffSnapshots(
    snapshotFrame(1, cols, ["hello"], gridOf(cols, 1)),
    snapshotFrame(2, cols, ["hello!"], gridOf(cols, 1)),
    textCells(["hello!  "])
  );
  assert.equal(textOnly.unchanged, false);
  assert.deepEqual(textOnly.changedLines, [{ y: 0, before: "hello", after: "hello!" }]);
  assert.equal("styleChanges" in textOnly, false);
  assert.equal("styleChangesTruncated" in textOnly, false);
});

test("diffStyleGrids：OSC 主题变化使 themeChanged 为 true，after 相对旧主题给出实际新有效色", () => {
  const darkTheme: StyleTheme = { foreground: "#d4d4d4", background: "#101114" };
  const lightTheme: StyleTheme = { foreground: "#d4d4d4", background: "#fdf6e3" };
  const darkDefault = visual({ fg: darkTheme.foreground, bg: darkTheme.background });
  const lightDefault = visual({ fg: lightTheme.foreground, bg: lightTheme.background });
  const baseRows = blankRows(8, 1);
  const targetRows = blankRows(8, 1);
  for (let x = 0; x < 6; x += 1) {
    baseRows[0]![x] = darkDefault;
    targetRows[0]![x] = lightDefault;
  }
  const lines = ["Status  "];
  const diff = diffStyleGrids(
    gridFromRows(baseRows, darkTheme, darkTheme.background),
    gridFromRows(targetRows, lightTheme, lightTheme.background),
    textCells(lines)
  );
  assert.equal(diff.themeChanged, true);
  assert.equal(diff.truncated, false);
  assert.deepEqual(diff.changes, [{ y: 0, x: 0, width: 6, text: "Status", before: {}, after: { bg: "#fdf6e3" } }]);
  assert.deepEqual(diff.region, { x: 0, y: 0, width: 6, height: 1 });

  // 只有空白/默认格且没有任何可读变化的主题切换：changes 为空、无 region，但 themeChanged=true。
  const blanks = diffStyleGrids(
    gridFromRows(blankRows(10, 2), darkTheme, darkTheme.background),
    gridFromRows(
      Array.from({ length: 2 }, () => Array.from({ length: 10 }, () => lightDefault)),
      lightTheme,
      lightTheme.background
    ),
    textCells([" ".repeat(10), " ".repeat(10)])
  );
  assert.deepEqual(blanks, { changes: [], truncated: false, themeChanged: true });
});

test("diffSnapshots：主题变化输出 themeChanged 对象并使 unchanged=false；反显主题变化描述可区分", () => {
  const cols = 10;
  const darkTheme: StyleTheme = { foreground: "#d4d4d4", background: "#101114" };
  const lightTheme: StyleTheme = { foreground: "#d4d4d4", background: "#fdf6e3" };
  const lines = ["Status    "];
  const darkBase = gridFromRows(
    Array.from({ length: 1 }, () =>
      Array.from({ length: cols }, () => visual({ fg: darkTheme.foreground, bg: darkTheme.background }))
    ),
    darkTheme,
    darkTheme.background
  );
  const lightTarget = gridFromRows(
    Array.from({ length: 1 }, () =>
      Array.from({ length: cols }, () => visual({ fg: lightTheme.foreground, bg: lightTheme.background }))
    ),
    lightTheme,
    lightTheme.background
  );
  // 仅主题不同、文字与单元格样式相对各自主题都是默认：没有任何可读单元格外观变化时 unchanged 仍为 false。
  const blankFrameDiff = diffSnapshots(
    snapshotFrame(1, cols, ["          "], gridFromRows(blankRows(cols, 1), darkTheme, darkTheme.background)),
    snapshotFrame(
      2,
      cols,
      ["          "],
      gridFromRows(
        Array.from({ length: 1 }, () =>
          Array.from({ length: cols }, () => visual({ fg: lightTheme.foreground, bg: lightTheme.background }))
        ),
        lightTheme,
        lightTheme.background
      )
    ),
    textCells(["          "])
  );
  assert.equal(blankFrameDiff.unchanged, false);
  assert.deepEqual(blankFrameDiff.changedLines, []);
  assert.deepEqual(blankFrameDiff.themeChanged, { before: darkTheme, after: lightTheme });
  // 主题背景变化也让默认格投票基线跟随新主题，baselineChanged 同时报告。
  assert.deepEqual(blankFrameDiff.baselineChanged, {
    before: darkTheme.background,
    after: lightTheme.background,
  });
  assert.equal("styleChanges" in blankFrameDiff, false);
  assert.equal("styleChangesTruncated" in blankFrameDiff, false);
  assert.equal("changedRegion" in blankFrameDiff, false);

  // 有可读文字时：styleChanges.after 相对旧主题输出 bg（实际新有效色），而不是相对新主题的 {}。
  const statusDiff = diffSnapshots(
    snapshotFrame(1, cols, lines, darkBase),
    snapshotFrame(2, cols, lines, lightTarget),
    textCells(lines)
  );
  assert.equal(statusDiff.unchanged, false);
  // 整行 10 列（含行尾 4 个空格）前后外观对相同，合并为一个 span；text 只保留裁剪后的可读文字。
  assert.deepEqual(statusDiff.themeChanged, { before: darkTheme, after: lightTheme });
  assert.deepEqual(statusDiff.baselineChanged, {
    before: darkTheme.background,
    after: lightTheme.background,
  });
  assert.deepEqual(statusDiff.styleChanges, [
    { y: 0, x: 0, width: 10, text: "Status", before: {}, after: { bg: "#fdf6e3" } },
  ]);
  assert.deepEqual(statusDiff.changedRegion, { x: 0, y: 0, width: 10, height: 1 });

  // 反显主题变化：before 相对旧主题是纯默认反显 {inverse:true}；after 是相对旧主题的实际新有效色，可区分。
  const inverseOld = visual({ fg: darkTheme.background, bg: darkTheme.foreground, inverse: true });
  const inverseNew = visual({ fg: lightTheme.background, bg: lightTheme.foreground, inverse: true });
  const inverseBaseRows = blankRows(8, 1);
  const inverseTargetRows = blankRows(8, 1);
  for (let x = 0; x < 6; x += 1) {
    inverseBaseRows[0]![x] = inverseOld;
    inverseTargetRows[0]![x] = inverseNew;
  }
  const inverseDiff = diffSnapshots(
    snapshotFrame(1, 8, ["Option  "], gridFromRows(inverseBaseRows, darkTheme, darkTheme.background)),
    snapshotFrame(2, 8, ["Option  "], gridFromRows(inverseTargetRows, lightTheme, lightTheme.background)),
    textCells(["Option  "])
  );
  assert.equal(inverseDiff.unchanged, false);
  assert.deepEqual(inverseDiff.themeChanged, { before: darkTheme, after: lightTheme });
  assert.deepEqual(inverseDiff.baselineChanged, {
    before: darkTheme.background,
    after: lightTheme.background,
  });
  assert.deepEqual(inverseDiff.styleChanges, [
    {
      y: 0,
      x: 0,
      width: 6,
      text: "Option",
      before: { inverse: true },
      after: { fg: "#fdf6e3", bg: "#d4d4d4", inverse: true },
    },
  ]);
});

test("diffStyleGrids：resize 时只比较重叠区域，越界部分不产生差异", () => {
  // base 更宽更高：(y=0,x=5) 的加粗在目标范围外，必须忽略。
  const baseRows = blankRows(6, 3);
  baseRows[0]![5] = visual({ bold: true });
  const targetRows = blankRows(4, 2);
  targetRows[1]![1] = visual({ bold: true });
  const shrunk = diffStyleGrids(gridFromRows(baseRows), gridFromRows(targetRows));
  assert.deepEqual(shrunk.changes, [{ y: 1, x: 1, width: 1, before: {}, after: { bold: true } }]);
  assert.deepEqual(shrunk.region, { x: 1, y: 1, width: 1, height: 1 });
  assert.equal(shrunk.truncated, false);

  // base 更小：base 4x2 全默认，target 6x3 的加粗都落在重叠范围外，忽略且不越界。
  const smallBase = gridOf(4, 2);
  const extraTargetRows = blankRows(6, 3);
  extraTargetRows[0]![5] = visual({ bold: true });
  extraTargetRows[2]![0] = visual({ bold: true });
  const clipped = diffStyleGrids(smallBase, gridFromRows(extraTargetRows));
  assert.equal(clipped.region, undefined);
  assert.deepEqual(clipped, { changes: [], truncated: false });
});

test("diffStyleGrids：缩窄后按基线完整填充宽度分类，只报告可见部分的背景清除", () => {
  const rows = blankRows(84, 1);
  rows[0]!.fill(visual({ bg: "#0000ee" }), 76);
  const diff = diffStyleGrids(gridFromRows(rows), gridOf(80, 1), textCells([" ".repeat(80)]));
  assert.deepEqual(diff, {
    changes: [{ y: 0, x: 76, width: 4, before: { bg: "#0000ee" }, after: {} }],
    truncated: false,
    region: { x: 76, y: 0, width: 4, height: 1 },
  });
});

test("diffStyleGrids：缩窄后按基线完整块游程分类，只报告可见进度条的颜色变化", () => {
  const rows = blankRows(84, 1);
  rows[0]!.fill(visual({ fg: "#cd0000" }), 77);
  const line = " ".repeat(77) + "█".repeat(7);
  const diff = diffStyleGrids(gridFromRows(rows), gridOf(80, 1), textCells([line.slice(0, 80)]), [[...line]]);
  assert.deepEqual(diff, {
    changes: [{ y: 0, x: 77, width: 3, text: "███", before: { fg: "#cd0000" }, after: {} }],
    truncated: false,
    region: { x: 77, y: 0, width: 3, height: 1 },
  });
});

test("diffStyleGrids：resize 变宽后跨重叠边界的宽字素仍按完整目标宽度报告", () => {
  // 复现真实 4x2 → 6x2：基线 abcX，目标行 abc + 加粗「中」占 x=3..4（x=4 是新增列上的续格）。
  const base = gridFromRows(blankRows(4, 2));
  const baseGlyphs = [
    ["a", "b", "c", "X"],
    [" ", " ", " ", " "],
  ];
  const targetRows = blankRows(6, 2);
  targetRows[0]![3] = visual({ bold: true });
  targetRows[0]![4] = visual({ bold: true });
  const cells = textCells(["abc中 ", "      "]);
  assert.equal(cells[0]!.length, 6);
  const widened = diffStyleGrids(base, gridFromRows(targetRows), cells, baseGlyphs);
  // 只在重叠列 x=3 检测到变化，但输出段宽取完整目标字素 [3,5)，region 同步覆盖 2 列。
  assert.deepEqual(widened, {
    changes: [{ y: 0, x: 3, width: 2, text: "中", before: {}, after: { bold: true } }],
    truncated: false,
    region: { x: 3, y: 0, width: 2, height: 1 },
  });

  // targetCells 只给到重叠边界（较短的行）时也不越界：仍以 lead 的 width=2 输出完整段宽。
  const truncatedCells = cells.map((row) => row.slice(0, 4));
  assert.deepEqual(diffStyleGrids(base, gridFromRows(targetRows), truncatedCells, baseGlyphs), widened);

  // 新增列上的纯内容不参与比较：目标在 x=4..5 才出现新的加粗宽字素，重叠区 0..3 完全一致 → 不报告。
  const addedOnlyRows = blankRows(6, 2);
  addedOnlyRows[0]![4] = visual({ bold: true });
  addedOnlyRows[0]![5] = visual({ bold: true });
  assert.deepEqual(diffStyleGrids(base, gridFromRows(addedOnlyRows), textCells(["abcd中", "      "]), baseGlyphs), {
    changes: [],
    truncated: false,
  });

  // 跨越边界的目标宽字素若在重叠列 x=3 的外观与基线相同，仅凭新增列上的字形/样式也不报告变化。
  assert.deepEqual(diffStyleGrids(base, gridFromRows(blankRows(6, 2)), cells, baseGlyphs), {
    changes: [],
    truncated: false,
  });
});

test("diffStyleGrids：变宽后目标越界宽字素的填充/块游程只在真实目标列内统计", () => {
  // 4→6 列：基线 x=0..2 已是同款蓝底填充，x=3 由默认变蓝底，目标整行是蓝底强调填充，
  // x=3 为宽空白 U+3000（续格落在新增列 x=4）。分类需读取完整目标帧（含 x=4..5）的真实单元格，
  // 填充宽 6 才达到 MIN_FILL_WIDTH，按 x=3..4 整段宽 2 报告。
  const BLUE = "#0000ee";
  const baseRows = blankRows(4, 1);
  for (let x = 0; x < 3; x += 1) baseRows[0]![x] = visual({ bg: BLUE });
  const base = gridFromRows(baseRows);
  const targetRows = blankRows(6, 1);
  for (let x = 0; x < 6; x += 1) targetRows[0]![x] = visual({ bg: BLUE });
  const filled = diffStyleGrids(base, gridFromRows(targetRows), textCells(["abc\u3000 "]), [["a", "b", "c", " "]]);
  assert.deepEqual(filled, {
    changes: [{ y: 0, x: 3, width: 2, before: {}, after: { bg: BLUE } }],
    truncated: false,
    region: { x: 3, y: 0, width: 2, height: 1 },
  });

  // 4→8 列，目标 x=3..7 是同一外观的彩色非实心块游程；x=3（重叠区最后一列）由默认变着色。
  // blockExtent 需在完整目标字形行上统计到 5 列（>= MIN_BLOCK_WIDTH），只报告实际变化的 x=3 宽 1。
  const blockRows = blankRows(8, 1);
  for (let x = 3; x < 8; x += 1) blockRows[0]![x] = visual({ fg: "#0077ff" });
  const blocks = diffStyleGrids(gridFromRows(blankRows(4, 1)), gridFromRows(blockRows), textCells(["abc█████"]), [
    ["a", "b", "c", " "],
  ]);
  assert.deepEqual(blocks, {
    changes: [{ y: 0, x: 3, width: 1, text: "█", before: {}, after: { fg: "#0077ff" } }],
    truncated: false,
    region: { x: 3, y: 0, width: 1, height: 1 },
  });
});

test("diffStyleGrids：超过 128 段时截断输出但包围盒覆盖全部可读变化段", () => {
  // 每行交替差异：奇数列加粗、偶数列不变 → 每格独立成段。
  const exactCols = 256;
  const exactBase = gridOf(exactCols, 1);
  const exactTargetRows = blankRows(exactCols, 1);
  for (let x = 1; x < exactCols; x += 2) exactTargetRows[0]![x] = visual({ bold: true });
  const exact = diffStyleGrids(exactBase, gridFromRows(exactTargetRows));
  assert.equal(exact.changes.length, MAX_STYLE_CHANGES);
  assert.equal(exact.truncated, false);
  assert.deepEqual(exact.region, { x: 1, y: 0, width: exactCols - 1, height: 1 });

  const cols = 300;
  const base = gridOf(cols, 1);
  const targetRows = blankRows(cols, 1);
  for (let x = 1; x < cols; x += 2) targetRows[0]![x] = visual({ bold: true });
  const diff = diffStyleGrids(base, gridFromRows(targetRows), textCells(["x".repeat(cols)]));
  assert.equal(diff.changes.length, MAX_STYLE_CHANGES);
  assert.equal(diff.truncated, true);
  // 最后一个输出的段位于第 128 个差异格（x=255）；后续差异仍计入 region（最右 x=299）。
  assert.equal(diff.changes.at(-1)?.x, 2 * (MAX_STYLE_CHANGES - 1) + 1);
  assert.equal(diff.changes.at(-1)?.width, 1);
  assert.deepEqual(diff.region, { x: 1, y: 0, width: cols - 1, height: 1 });

  // 跨行差异同样计入包围盒：第 2 行左侧的差异把 y 覆盖到行尾。
  const multiTarget = blankRows(cols, 2);
  multiTarget[1]![0] = visual({ underline: true });
  const multi = diffStyleGrids(gridOf(cols, 2), gridFromRows(multiTarget));
  assert.equal(multi.changes.length, 1);
  assert.equal(multi.truncated, false);
  assert.deepEqual(multi.region, { x: 0, y: 1, width: 1, height: 1 });
});

test("diffStyleGrids：被过滤的装饰差异不计入截断预算；可读段超出后才标记截断", () => {
  // 200 段可读差异一定截断；在其前面插入大量动画装饰不额外占用 128 段预算。
  const cols = 420;
  const baseRows = blankRows(cols, 1);
  const targetRows = blankRows(cols, 1);
  const chars: string[] = [];
  for (let x = 0; x < cols; x += 1) {
    if (x < 20) {
      // 前 20 列是彩色 "." 动画（可读性过滤应静默）。
      baseRows[0]![x] = visual({ fg: "#323c5a" });
      targetRows[0]![x] = visual({ fg: "#5c6a8a" });
      chars.push(".");
    } else {
      // 后续奇数列由默认变加粗：可读段。
      if ((x - 20) % 2 === 1) targetRows[0]![x] = visual({ bold: true });
      chars.push("x");
    }
  }
  const diff = diffStyleGrids(gridFromRows(baseRows), gridFromRows(targetRows), textCells([chars.join("")]));
  assert.equal(diff.truncated, true);
  assert.equal(diff.changes.length, MAX_STYLE_CHANGES);
  // 第一个输出段是可读区的第一格 x=21（x=20 为偶数列不变），不是被过滤的装饰 x=0..19。
  assert.equal(diff.changes[0]?.x, 21);
  // region 从第一个可读变化 x=21 到最右可读变化 x=419。
  assert.deepEqual(diff.region, { x: 21, y: 0, width: 419 - 21 + 1, height: 1 });

  // 恰好 128 段可读 + 若干装饰噪声：不截断。
  const cols2 = 300;
  const base2 = blankRows(cols2, 1);
  const target2 = blankRows(cols2, 1);
  const chars2: string[] = [];
  for (let x = 0; x < cols2; x += 1) {
    if (x < 40) {
      base2[0]![x] = visual({ fg: "#323c5a" });
      target2[0]![x] = visual({ fg: "#5c6a8a" });
      chars2.push(".");
    } else if (x < 40 + 2 * MAX_STYLE_CHANGES) {
      if ((x - 40) % 2 === 0) target2[0]![x] = visual({ bold: true });
      chars2.push("x");
    } else {
      chars2.push("x");
    }
  }
  const exact = diffStyleGrids(gridFromRows(base2), gridFromRows(target2), textCells([chars2.join("")]));
  assert.equal(exact.changes.length, MAX_STYLE_CHANGES);
  assert.equal(exact.truncated, false);
  assert.equal(exact.changes[0]?.x, 40);
});

test("StyleRunCollector：彩色非实心块按宽度分档，默认块艺术丢弃，装饰星点静默，语义符号与 emoji-only 低优先级保留", () => {
  // BLOCK_ONLY：显式着色/强调、fg!==bg 且 width >= MIN_BLOCK_WIDTH(4) 才保留；单格/3 列 █ 渐变噪点被过滤。
  for (const width of [1, 2, 3]) {
    assert.deepEqual(collect([{ style: visual({ fg: "#ff00ff" }), x: 0, width, text: "█".repeat(width) }]).styles, []);
  }
  // 4–5 列彩色非实心块保留（低优先级 30），输出相对有效基线的描述符。
  for (const width of [4, 5]) {
    assert.deepEqual(collect([{ style: visual({ fg: "#ff00ff" }), x: 2, width, text: "█".repeat(width) }]).styles, [
      { y: 0, x: 2, width, text: "█".repeat(width), fg: "#ff00ff" },
    ]);
  }
  // 6 列以上宽彩色块保留（85）；带非主背景的块仍输出 fg/bg；仅加粗的默认块也算显式强调。
  assert.deepEqual(
    collect([{ style: visual({ fg: "#ffffff", bg: "#335577" }), x: 0, width: 6, text: "██████" }]).styles,
    [{ y: 0, x: 0, width: 6, text: "██████", fg: "#ffffff", bg: "#335577" }]
  );
  assert.deepEqual(collect([{ style: visual({ bold: true }), x: 0, width: 8, text: "████████" }]).styles, [
    { y: 0, x: 0, width: 8, text: "████████", bold: true },
  ]);
  // 完全默认样式（fg=themeFg、bg=baseline、无 bold/italic）的宽块艺术丢弃；fg===bg 的实心块同样丢弃。
  assert.deepEqual(collect([{ style: visual(), x: 0, width: 8, text: "████████" }]).styles, []);
  assert.deepEqual(collect([{ style: visual(), x: 0, width: 12, text: "▄▄▄▄▄▄▄▄▄▄▄▄" }]).styles, []);
  assert.deepEqual(
    collect([{ style: visual({ fg: "#335577", bg: "#335577" }), x: 0, width: 8, text: "████████" }]).styles,
    []
  );

  // 装饰星点/烟花 denylist：✦ ✧ ✨ ⭐ 🌟 💫 💥 等即使带前景色、bold 或背景也静默。
  for (const star of ["✦", "✧", "✩", "✨", "⭐", "🌟", "💫", "💥", "✳", "❇", "❀", "✿"]) {
    assert.equal(DECORATIVE_SYMBOLS.test(star), true, star);
    assert.deepEqual(collect([{ style: visual({ fg: "#ffd75f" }), x: 0, width: 1, text: star }]).styles, [], star);
  }
  assert.deepEqual(collect([{ style: visual({ bold: true, fg: "#ffd75f" }), x: 0, width: 1, text: "✦" }]).styles, []);
  assert.deepEqual(
    collect([{ style: visual({ fg: "#ffd75f", bg: "#333300" }), x: 0, width: 2, text: "✨✨" }]).styles,
    []
  );
  // 反显/下划线覆盖装饰星点仍由调用方优先保留。
  assert.deepEqual(
    collect([
      { style: visual({ fg: THEME.background, bg: THEME.foreground, inverse: true }), x: 0, width: 1, text: "✨" },
    ]).styles,
    [{ y: 0, x: 0, width: 1, text: "✨", inverse: true }]
  );
  assert.deepEqual(
    collect([{ style: visual({ underline: true, fg: "#ffd75f" }), x: 0, width: 1, text: "⭐" }]).styles,
    [{ y: 0, x: 0, width: 1, text: "⭐", fg: "#ffd75f", underline: true }]
  );

  // 非装饰 symbol-only（● ○ ◉ ◆ ▲ ★ ☆ ✓ ✗ ✘ ❯ → 全角标点以及 emoji-only 🚀 ✅ 等）仅前景色时保留为低优先级 symbol。
  for (const symbol of [
    "●",
    "○",
    "◉",
    "◆",
    "▲",
    "★",
    "☆",
    "✓",
    "✗",
    "✘",
    "❯",
    "→",
    "！",
    "。",
    "✔",
    "✖",
    "⚠",
    "🚀",
    "✅",
  ]) {
    assert.equal(DECORATIVE_SYMBOLS.test(symbol), false, symbol);
    assert.deepEqual(collect([{ style: visual({ fg: "#ffd75f" }), x: 0, width: 1, text: symbol }]).styles, [
      { y: 0, x: 0, width: 1, text: symbol, fg: "#ffd75f" },
    ]);
  }
  // 多字形非装饰符号串同样保留为 symbol。
  assert.deepEqual(collect([{ style: visual({ fg: "#ffd75f" }), x: 0, width: 3, text: "●●●" }]).styles, [
    { y: 0, x: 0, width: 3, text: "●●●", fg: "#ffd75f" },
  ]);
  // 单个符号带 bgDiff / bold / italic 时按 90 / 80 / 60 评分；DevKit ❯ 的深色背景高亮保留。
  assert.deepEqual(collect([{ style: visual({ bold: true }), x: 0, width: 1, text: "●" }]).styles, [
    { y: 0, x: 0, width: 1, text: "●", bold: true },
  ]);
  assert.deepEqual(collect([{ style: visual({ italic: true, fg: "#ffd75f" }), x: 0, width: 1, text: "✓" }]).styles, [
    { y: 0, x: 0, width: 1, text: "✓", fg: "#ffd75f", italic: true },
  ]);
  assert.deepEqual(
    collect([{ style: visual({ fg: "#00d787", bg: "#1c1c2a" }), x: 2, width: 1, text: "❯" }], THEME, "#0f0f17").styles,
    [{ y: 0, x: 2, width: 1, text: "❯", fg: "#00d787", bg: "#1c1c2a" }]
  );
  // 含字母数字的混合文本（如 ✅ PASS）仍按 text 分类；emoji-only 单个 🚀 则按 symbol 分类。
  assert.deepEqual(collect([{ style: visual({ fg: "#00cd00" }), x: 0, width: 8, text: "✅ PASS " }]).styles, [
    { y: 0, x: 0, width: 7, text: "✅ PASS", fg: "#00cd00" },
  ]);
  assert.deepEqual(collect([{ style: visual({ fg: "#ff5f87" }), x: 0, width: 2, text: "🚀" }]).styles, [
    { y: 0, x: 0, width: 2, text: "🚀", fg: "#ff5f87" },
  ]);
});

test("StyleRunCollector：强调填充/宽彩色块(85)高于加粗(80)与前景色(55/45)，窄块(30)不挤占高信号", () => {
  // 堆已满：128 段 vivid 红色前景文本（55）。
  const vivid = new StyleRunCollector(THEME);
  for (let index = 0; index < MAX_STYLE_RUNS; index += 1) {
    vivid.push(visual({ fg: "#ff0000" }), index, 1, `r${index}`);
  }
  vivid.beginRow(2);
  vivid.push(visual({ bg: "#0000ee" }), 0, 8, "        "); // 强调填充 85 > 55，替换最晚的 r127
  vivid.push(visual({ fg: "#0077ff" }), 10, 6, "▄▄▄▄▄▄"); // 宽彩色块 85 > 55，替换 r126
  vivid.push(visual({ fg: "#00d7ff" }), 18, 4, "████"); // 窄彩色块 30 < 55：不替换
  vivid.push(visual({ fg: "#00d7ff" }), 24, 4, "●●●●"); // 多字形非装饰符号 fg-only 35 < 55：不替换
  vivid.push(visual({ fg: "#00d7ff" }), 30, 1, "✨"); // 装饰星点 denylist：不可读，不是候选
  const vividResult = vivid.finish();
  assert.equal(vividResult.truncated, true);
  assert.equal(vividResult.styles.length, MAX_STYLE_RUNS);
  assert.deepEqual(vividResult.styles.slice(-2), [
    { y: 2, x: 0, width: 8, text: "", bg: "#0000ee" },
    { y: 2, x: 10, width: 6, text: "▄▄▄▄▄▄", fg: "#0077ff" },
  ]);
  assert.equal(vividResult.styles.filter((run) => run.fg === "#ff0000").length, MAX_STYLE_RUNS - 2);
  assert.equal(vividResult.styles.at(-1)?.text, "▄▄▄▄▄▄");

  // 对比：堆已满的 bold 文本（80）会被强调填充/宽块/带 bgDiff 的 DevKit ❯（均 >80）替换；斜体(60)不会被接纳。
  const bold = new StyleRunCollector(THEME);
  for (let index = 0; index < MAX_STYLE_RUNS; index += 1) {
    bold.push(visual({ bold: true }), index, 1, `b${index}`);
  }
  bold.beginRow(3);
  bold.push(visual({ bg: "#0000ee" }), 0, 8, "        "); // fill 85 替换 b127
  bold.push(visual({ fg: "#0077ff" }), 10, 6, "▄▄▄▄▄▄"); // 宽块 85 替换 b126
  bold.push(visual({ fg: "#00d787", bg: "#1c1c2a" }), 18, 1, "❯"); // DevKit 背景高亮符号 90 替换 b125
  bold.push(visual({ italic: true }), 24, 4, "note"); // italic 60 < 80：不替换
  const boldResult = bold.finish();
  assert.equal(boldResult.truncated, true);
  assert.equal(boldResult.styles.length, MAX_STYLE_RUNS);
  assert.equal(boldResult.styles.filter((run) => run.bold === true).length, MAX_STYLE_RUNS - 3);
  assert.equal(
    boldResult.styles.some((run) => run.italic === true),
    false
  );
  assert.deepEqual(boldResult.styles.slice(-3), [
    { y: 3, x: 0, width: 8, text: "", bg: "#0000ee" },
    { y: 3, x: 10, width: 6, text: "▄▄▄▄▄▄", fg: "#0077ff" },
    { y: 3, x: 18, width: 1, text: "❯", fg: "#00d787", bg: "#1c1c2a" },
  ]);
});

test("StyleRunCollector：低信号 symbol/窄彩色块最多接纳 MAX_LOW_SIGNAL_RUNS=24 条，高优先级文本/选中/bold/italic/bg 符号不受限", () => {
  assert.equal(MAX_LOW_SIGNAL_RUNS, 24);
  const collector = new StyleRunCollector(THEME);
  // 40 个仅前景色的 ● emoji/符号刷屏（priority 35）。
  for (let index = 0; index < 40; index += 1) {
    collector.beginRow(0);
    collector.push(visual({ fg: "#ffd75f" }), index, 1, "●");
  }
  // 真正的信号：vivid 文本、反显选中、bold symbol(80)、bgDiff symbol(90)、italic symbol(60)。
  collector.beginRow(1);
  collector.push(visual({ fg: "#00cd00" }), 0, 6, "STATUS");
  collector.beginRow(2);
  collector.push(visual({ fg: THEME.background, bg: THEME.foreground, inverse: true }), 2, 10, " Option A ");
  collector.beginRow(3);
  collector.push(visual({ bold: true, fg: "#ffd75f" }), 0, 1, "✓");
  collector.beginRow(4);
  collector.push(visual({ fg: "#00d787", bg: "#1c1c2a" }), 0, 1, "❯");
  collector.beginRow(5);
  collector.push(visual({ italic: true, fg: "#ffd75f" }), 0, 1, "✗");
  const result = collector.finish();
  assert.equal(result.truncated, true);
  const lowSymbols = result.styles.filter((run) => run.text === "●");
  // 只接纳最早的 24 个低信号符号；其余 16 个被跳过并标记截断。
  assert.equal(lowSymbols.length, MAX_LOW_SIGNAL_RUNS);
  assert.deepEqual(
    lowSymbols.map((run) => run.x),
    Array.from({ length: MAX_LOW_SIGNAL_RUNS }, (_, index) => index)
  );
  // 高优先级信号全部保留，最终仍按 row-major 输出在低信号段之后。
  assert.equal(result.styles.length, MAX_LOW_SIGNAL_RUNS + 5);
  assert.deepEqual(
    result.styles.slice(-5).map((run) => run.text),
    ["STATUS", "Option A", "✓", "❯", "✗"]
  );
  assert.equal(result.styles.find((run) => run.text === "✓")?.bold, true);
  assert.equal(result.styles.find((run) => run.text === "❯")?.bg, "#1c1c2a");
  assert.equal(result.styles.find((run) => run.text === "✗")?.italic, true);

  // 4–5 列窄彩色块（30）同属低信号，同样最多 24 条。
  const blocks = new StyleRunCollector(THEME);
  for (let index = 0; index < 30; index += 1) {
    blocks.push(visual({ fg: "#ff00ff" }), index * 5, 4, "████");
  }
  const blockResult = blocks.finish();
  assert.equal(blockResult.truncated, true);
  assert.equal(blockResult.styles.length, MAX_LOW_SIGNAL_RUNS);
  assert.equal(blockResult.styles.at(-1)?.x, (MAX_LOW_SIGNAL_RUNS - 1) * 5);
});

test("rgbChannelDiff：导出给引擎投票与填充阈值共用，按最大通道绝对差计算", () => {
  assert.equal(rgbChannelDiff(hexToRgb("#101114"), hexToRgb("#171722")), 14);
  assert.equal(rgbChannelDiff(hexToRgb("#101114"), hexToRgb("#202020")), 16);
  assert.equal(rgbChannelDiff(0x0000ee, 0x101114), 218);
  assert.equal(rgbChannelDiff(0x123456, 0x123456), 0);
});

test("diffStyleGrids：纯空白强调填充的增长/收缩/平移/整段换色按完整连续填充范围判定", () => {
  const cols = 24;
  const cells = textCells([" ".repeat(cols)]);
  const BLUE = "#0000ee";
  const makeGrid = (ranges: [number, number][], bg = BLUE): StyleGrid => {
    const rows = blankRows(cols, 1);
    for (const [start, end] of ranges) {
      for (let x = start; x < end; x += 1) rows[0]![x] = visual({ bg });
    }
    return gridFromRows(rows);
  };

  // 8→12 增长：变化增量只有 x=10..13 的 4 列（< MIN_FILL_WIDTH），但目标完整填充宽 12 → 可读。
  const growth = diffStyleGrids(makeGrid([[2, 10]]), makeGrid([[2, 14]]), cells);
  assert.equal(growth.truncated, false);
  assert.deepEqual(growth.changes, [{ y: 0, x: 10, width: 4, before: {}, after: { bg: BLUE } }]);
  assert.deepEqual(growth.region, { x: 10, y: 0, width: 4, height: 1 });

  // 12→8 收缩：变化增量同样只有 4 列，但基线完整填充宽 12 → 可读。
  const shrink = diffStyleGrids(makeGrid([[2, 14]]), makeGrid([[2, 10]]), cells);
  assert.equal(shrink.truncated, false);
  assert.deepEqual(shrink.changes, [{ y: 0, x: 10, width: 4, before: { bg: BLUE }, after: {} }]);
  assert.deepEqual(shrink.region, { x: 10, y: 0, width: 4, height: 1 });

  // 宽度 4→8 增长：增量仍只有 4 列，但目标完整宽 8；基线与目标各自完整填充都参与取最大。
  const growthFromNarrow = diffStyleGrids(makeGrid([[2, 6]]), makeGrid([[2, 10]]), cells);
  assert.deepEqual(growthFromNarrow.changes, [{ y: 0, x: 6, width: 4, before: {}, after: { bg: BLUE } }]);

  // 右移 1 列：左右各 1 列变化，各自扩展所在帧的完整 12 列填充后均可读。
  const shifted = diffStyleGrids(makeGrid([[2, 14]]), makeGrid([[3, 15]]), cells);
  assert.equal(shifted.truncated, false);
  assert.deepEqual(shifted.changes, [
    { y: 0, x: 2, width: 1, before: { bg: BLUE }, after: {} },
    { y: 0, x: 14, width: 1, before: {}, after: { bg: BLUE } },
  ]);
  assert.deepEqual(shifted.region, { x: 2, y: 0, width: 13, height: 1 });

  // 整段换色蓝→绿：报告实际变化的全宽 12 列及其前后背景。
  const recolored = diffStyleGrids(makeGrid([[2, 14]], BLUE), makeGrid([[2, 14]], "#00cd00"), cells);
  assert.deepEqual(recolored.changes, [{ y: 0, x: 2, width: 12, before: { bg: BLUE }, after: { bg: "#00cd00" } }]);
  assert.deepEqual(recolored.region, { x: 2, y: 0, width: 12, height: 1 });

  // 完整填充仍不足 6 列的新增/消失：静默，不计入 region/truncated。
  const narrowAppear = diffStyleGrids(makeGrid([]), makeGrid([[2, 7]]), cells);
  assert.deepEqual(narrowAppear, { changes: [], truncated: false });
  const narrowDisappear = diffStyleGrids(makeGrid([[2, 7]]), makeGrid([]), cells);
  assert.deepEqual(narrowDisappear, { changes: [], truncated: false });

  // 低对比暗渐变（#15161c→#171722 均距主题基线 <24）即使很宽也不作为强调填充报告。
  const darkBase = gridFromRows(
    Array.from({ length: 1 }, () => Array.from({ length: cols }, () => visual({ bg: "#15161c" })))
  );
  const darkTarget = gridFromRows(
    Array.from({ length: 1 }, () => Array.from({ length: cols }, () => visual({ bg: "#171722" })))
  );
  assert.deepEqual(diffStyleGrids(darkBase, darkTarget, cells), { changes: [], truncated: false });

  // 实心 fg===bg 的亮色渐变空白（真实 TUI 底部渐变）不是强调填充：通道差很大且宽 24 也全部静默。
  const solidBase = gridFromRows([Array.from({ length: cols }, () => visual({ fg: "#0077ff", bg: "#0077ff" }))]);
  const solidTarget = gridFromRows([Array.from({ length: cols }, () => visual({ fg: "#00ff00", bg: "#00ff00" }))]);
  assert.deepEqual(diffStyleGrids(solidBase, solidTarget, cells), { changes: [], truncated: false });
  // 只在一侧是实心 fg===bg、另一侧非实心强调填充时仍按非实心侧正常报告（仅 x2..9 由实心块变为蓝底填充）。
  const partialSolid = blankRows(cols, 1);
  for (let x = 2; x < 10; x += 1) partialSolid[0]![x] = visual({ fg: "#0077ff", bg: "#0077ff" });
  const mixedSolid = diffStyleGrids(gridFromRows(partialSolid), makeGrid([[2, 10]]), cells);
  assert.deepEqual(mixedSolid.changes, [
    { y: 0, x: 2, width: 8, before: { fg: "#0077ff", bg: "#0077ff" }, after: { bg: BLUE } },
  ]);
});

test("diffStyleGrids：text 标签只裁 ASCII 空格，U+3000/NBSP 与 styled 一致保留", () => {
  // "\u3000中\u3000" 三个宽字符各占 2 列，共 6 列；加粗后整段报告，text 必须保留两侧全角空格。
  const cols = 6;
  const base = gridOf(cols, 1);
  const targetRows = blankRows(cols, 1);
  for (let x = 0; x < cols; x += 1) targetRows[0]![x] = visual({ bold: true });
  const diff = diffStyleGrids(base, gridFromRows(targetRows), textCells(["\u3000中\u3000"]));
  assert.equal(diff.truncated, false);
  assert.deepEqual(diff.changes, [{ y: 0, x: 0, width: 6, text: "\u3000中\u3000", before: {}, after: { bold: true } }]);

  // " \u3000A\u00a0 " = ASCII 空格 1 + U+3000 2 + A 1 + NBSP 1 + ASCII 空格 1 = 6 列；
  // 只裁首尾 ASCII 空格，U+3000 与 NBSP 保留在 text 中；范围/宽度仍是原始 6 列。
  const paddedBase = gridOf(cols, 1);
  const paddedTargetRows = blankRows(cols, 1);
  for (let x = 0; x < cols; x += 1) paddedTargetRows[0]![x] = visual({ bold: true });
  const padded = diffStyleGrids(paddedBase, gridFromRows(paddedTargetRows), textCells([" \u3000A\u00a0 "]));
  assert.deepEqual(padded.changes, [
    { y: 0, x: 0, width: 6, text: "\u3000A\u00a0", before: {}, after: { bold: true } },
  ]);
});

test("diffStyleGrids：单格彩色 █ 渐变与孤立前景 ✦ 变化静默；多字形符号作为低优先级保留", () => {
  // 每格一个独立真彩前景色变化的 █（默认背景、单格宽 <4）：全部不可读，静默。
  const cols = 40;
  const rows = 2;
  const baseRows = blankRows(cols, rows);
  const targetRows = blankRows(cols, rows);
  const lines: string[] = [];
  for (let x = 0; x < cols; x += 1) {
    const before = rgbToHex((x * 2654435 + 0x102030) & 0xffffff);
    const after = rgbToHex((x * 40503 + 0x8090a0) & 0xffffff);
    baseRows[0]![x] = visual({ fg: before });
    targetRows[0]![x] = visual({ fg: after });
  }
  lines.push("█".repeat(cols));
  // 第二行：交替位置上的装饰星点 ✦ / ✨，仅前景色变化；中间空格不变。denylist 装饰星点全部静默。
  let row1 = "";
  for (let x = 0; x < cols; x += 1) {
    if (x % 2 === 0) {
      baseRows[1]![x] = visual({ fg: "#ffd75f" });
      targetRows[1]![x] = visual({ fg: "#5fd7ff" });
      row1 += x % 4 === 0 ? "✦" : "✨";
    } else row1 += " ";
  }
  lines.push(row1);
  const silent = diffStyleGrids(gridFromRows(baseRows), gridFromRows(targetRows), textCells(lines));
  assert.deepEqual(silent, { changes: [], truncated: false });

  // 单字形语义符号 ● 绿→红：symbol-only 仅前景色变化可读为 low，无 high 时被接纳（≤24 条），报告 fg 变化。
  const dotBase = blankRows(2, 1);
  const dotTarget = blankRows(2, 1);
  dotBase[0]![0] = visual({ fg: "#00cd00" });
  dotTarget[0]![0] = visual({ fg: "#cd0000" });
  const dot = diffStyleGrids(gridFromRows(dotBase), gridFromRows(dotTarget), textCells(["● "]));
  assert.equal(dot.truncated, false);
  assert.deepEqual(dot.changes, [
    { y: 0, x: 0, width: 1, text: "●", before: { fg: "#00cd00" }, after: { fg: "#cd0000" } },
  ]);
  assert.deepEqual(dot.region, { x: 0, y: 0, width: 1, height: 1 });

  // 多字形非装饰 symbol-only 前景变化可达 low（有剩余名额时报告）；✦ 装饰串仍静默。
  const symBase = blankRows(4, 1);
  const symTarget = blankRows(4, 1);
  for (let x = 0; x < 2; x += 1) {
    symBase[0]![x] = visual({ fg: "#ffd75f" });
    symTarget[0]![x] = visual({ fg: "#5fd7ff" });
  }
  const symbols = diffStyleGrids(gridFromRows(symBase), gridFromRows(symTarget), textCells(["●●  "]));
  assert.deepEqual(symbols.changes, [
    { y: 0, x: 0, width: 2, text: "●●", before: { fg: "#ffd75f" }, after: { fg: "#5fd7ff" } },
  ]);
  assert.equal(symbols.truncated, false);
  const stars = diffStyleGrids(gridFromRows(symBase), gridFromRows(symTarget), textCells(["✦✦  "]));
  assert.deepEqual(stars, { changes: [], truncated: false });
  // 装饰星点即使带 bold/bg 也静默（非装饰符号不受影响）。
  const starBoldBase = blankRows(2, 1);
  const starBoldTarget = blankRows(2, 1);
  starBoldBase[0]![0] = visual({ fg: "#ffd75f" });
  starBoldTarget[0]![0] = visual({ bold: true, fg: "#ffd75f", bg: "#333300" });
  assert.deepEqual(diffStyleGrids(gridFromRows(starBoldBase), gridFromRows(starBoldTarget), textCells(["✨ "])), {
    changes: [],
    truncated: false,
  });
});

test("diffStyleGrids：两档准入让 low 窄块/符号不挤占后到 high，region 只含全部 high 与被接纳 low", () => {
  const cols = 490;
  const rows = 3;
  const baseRows = blankRows(cols, rows);
  const targetRows = blankRows(cols, rows);
  const lineRows = Array.from({ length: rows }, () => Array.from({ length: cols }, () => " "));
  // y=0：60 个 4 列彩色非实心块变化；y=1：80 个，共 140 个 low（每个宽 4 < MIN_FILL_WIDTH）。
  const addBlocks = (y: number, count: number): void => {
    for (let index = 0; index < count; index += 1) {
      const start = index * 6;
      for (let x = start; x < start + 4; x += 1) {
        baseRows[y]![x] = visual({ fg: "#ff5f87" });
        targetRows[y]![x] = visual({ fg: "#5fd7ff" });
        lineRows[y]![x] = "█";
      }
    }
  };
  addBlocks(0, 60);
  addBlocks(1, 80);
  // y=2：远在右侧的真实反显选中移动（两个 high span，各 8 列）。
  for (const x of [400, 401, 402, 403, 404, 405, 406, 407]) {
    baseRows[2]![x] = visual({ fg: THEME.background, bg: THEME.foreground, inverse: true });
    lineRows[2]![x] = "Option A"[x - 400]!;
  }
  for (const x of [420, 421, 422, 423, 424, 425, 426, 427]) {
    targetRows[2]![x] = visual({ fg: THEME.background, bg: THEME.foreground, inverse: true });
    lineRows[2]![x] = "Option B"[x - 420]!;
  }
  const lines = lineRows.map((chars) => chars.join(""));
  const diff = diffStyleGrids(gridFromRows(baseRows), gridFromRows(targetRows), textCells(lines));
  assert.equal(diff.truncated, true);
  // high 2 段全部保留；low 最多接纳 MAX_LOW_SIGNAL_RUNS=24 段，共 26 段。
  assert.equal(diff.changes.length, 2 + MAX_LOW_SIGNAL_RUNS);
  assert.deepEqual(diff.changes.slice(-2), [
    { y: 2, x: 400, width: 8, text: "Option A", before: { inverse: true }, after: {} },
    { y: 2, x: 420, width: 8, text: "Option B", before: {}, after: { inverse: true } },
  ]);
  // 低信号窄块只按 row-major 接纳最早的 24 个（y=0 x=0..23*6）；其余 116 个 low 被截断。
  const lows = diff.changes.slice(0, -2);
  assert.equal(lows.length, MAX_LOW_SIGNAL_RUNS);
  assert.equal(
    lows.every((change) => change.text === "████" && change.y <= 1),
    true
  );
  assert.deepEqual(lows.at(-1), {
    y: 0,
    x: (MAX_LOW_SIGNAL_RUNS - 1) * 6,
    width: 4,
    text: "████",
    before: { fg: "#ff5f87" },
    after: { fg: "#5fd7ff" },
  });
  // region = 全部 high（两段选中，最右 x=428）+ 被接纳 low 的外包框；不含未接纳 low 的范围。
  assert.deepEqual(diff.region, { x: 0, y: 0, width: 428, height: 3 });

  // 若只有 low 超出预算：high 为空时接纳最早的 24 个 low，其余截断；region 不覆盖被拒 low 的右侧范围。
  // 布局：130 个 4 列彩色块，每块之间隔 1 列默认空白（避免相邻块合并）。
  const lowOnlyCols = 5 * 130 + 1;
  const lowOnlyBase = blankRows(lowOnlyCols, 1);
  const lowOnlyTarget = blankRows(lowOnlyCols, 1);
  const lowOnlyChars = Array.from({ length: lowOnlyCols }, () => " ");
  for (let index = 0; index < 130; index += 1) {
    const start = index * 5;
    for (let x = start; x < start + 4; x += 1) {
      lowOnlyBase[0]![x] = visual({ fg: "#ff5f87" });
      lowOnlyTarget[0]![x] = visual({ fg: "#5fd7ff" });
      lowOnlyChars[x] = "█";
    }
  }
  const lowOnly = diffStyleGrids(
    gridFromRows(lowOnlyBase),
    gridFromRows(lowOnlyTarget),
    textCells([lowOnlyChars.join("")])
  );
  assert.equal(lowOnly.truncated, true);
  assert.equal(lowOnly.changes.length, MAX_LOW_SIGNAL_RUNS);
  // 接纳最早的 24 个 low：最后一个起始 x=23*5；region 最右 = 23*5+4 = 119，不包含被拒的 low。
  assert.equal(lowOnly.changes.at(-1)?.x, (MAX_LOW_SIGNAL_RUNS - 1) * 5);
  assert.deepEqual(lowOnly.region, { x: 0, y: 0, width: (MAX_LOW_SIGNAL_RUNS - 1) * 5 + 4, height: 1 });

  // 30 个 symbol-only 前景变化（●）：low 同样最多接纳 24 条并 truncated；高优先级文本仍不受影响。
  const symCols = 61;
  const symLowBase = blankRows(symCols, 2);
  const symLowTarget = blankRows(symCols, 2);
  const symChars = Array.from({ length: symCols }, () => " ");
  for (let index = 0; index < 30; index += 1) {
    const x = index * 2;
    symLowBase[0]![x] = visual({ fg: "#00cd00" });
    symLowTarget[0]![x] = visual({ fg: "#cd0000" });
    symChars[x] = "●";
  }
  // 后到的高优先级文本 STATUS 必须保留。
  for (let x = 0; x < 6; x += 1) symLowTarget[1]![x] = visual({ fg: "#00cd00" });
  const symFlood = diffStyleGrids(
    gridFromRows(symLowBase),
    gridFromRows(symLowTarget),
    textCells([symChars.join(""), "STATUS" + " ".repeat(symCols - 6)])
  );
  assert.equal(symFlood.truncated, true);
  assert.equal(symFlood.changes.length, MAX_LOW_SIGNAL_RUNS + 1);
  assert.deepEqual(symFlood.changes.at(-1), {
    y: 1,
    x: 0,
    width: 6,
    text: "STATUS",
    before: {},
    after: { fg: "#00cd00" },
  });
  assert.equal(symFlood.changes.at(-2)?.x, (MAX_LOW_SIGNAL_RUNS - 1) * 2);
});

test("diffStyleGrids：块元素按完整连续块游程判断档位，baseGlyphs 保留消失/收缩的 before 字形", () => {
  const cols = 24;
  const BLUE = "#0077ff";
  const block = visual({ fg: BLUE });
  const row = (count: number): string => "█".repeat(count) + " ".repeat(cols - count);
  const grid = (count: number): StyleGrid => {
    const rows = blankRows(cols, 1);
    for (let x = 0; x < count; x += 1) rows[0]![x] = visual({ fg: BLUE });
    return gridFromRows(rows);
  };
  const baseGlyphsFor = (count: number) => [Array.from({ length: count }, () => "█")];

  // 空格未填充进度：8→9 增长，增量 1 列 <4，但目标完整亮块游程宽 9 >= MIN_FILL_WIDTH → 可读。
  const grow89 = diffStyleGrids(grid(8), grid(9), textCells([row(9)]), baseGlyphsFor(8));
  assert.equal(grow89.truncated, false);
  assert.deepEqual(grow89.changes, [{ y: 0, x: 8, width: 1, text: "█", before: {}, after: { fg: BLUE } }]);
  assert.deepEqual(grow89.region, { x: 8, y: 0, width: 1, height: 1 });
  // 9→10 增长。
  const grow910 = diffStyleGrids(grid(9), grid(10), textCells([row(10)]), baseGlyphsFor(9));
  assert.deepEqual(grow910.changes, [{ y: 0, x: 9, width: 1, text: "█", before: {}, after: { fg: BLUE } }]);
  // 12→8 收缩：变化增量是 4 列空格，但基线 before 侧亮块游程宽 12；没有 baseGlyphs 时 before 字形未知回退目标
  // 空格会静默，提供 lineCells 字形后应报告 x=8..11。
  const shrink = diffStyleGrids(grid(12), grid(8), textCells([row(8)]), baseGlyphsFor(12));
  assert.deepEqual(shrink.changes, [{ y: 0, x: 8, width: 4, before: { fg: BLUE }, after: {} }]);
  assert.deepEqual(shrink.region, { x: 8, y: 0, width: 4, height: 1 });
  assert.deepEqual(diffStyleGrids(grid(12), grid(8), textCells([row(8)])), { changes: [], truncated: false });
  // 8→0 全部消失：目标全空格、before 侧 8 列亮块游程；无 baseGlyphs 回退目标空格则无法识别 before 块。
  const disappear = diffStyleGrids(grid(8), grid(0), textCells([row(0)]), baseGlyphsFor(8));
  assert.deepEqual(disappear.changes, [{ y: 0, x: 0, width: 8, before: { fg: BLUE }, after: {} }]);
  assert.deepEqual(disappear.region, { x: 0, y: 0, width: 8, height: 1 });
  assert.deepEqual(diffStyleGrids(grid(8), grid(0), textCells([row(0)])), { changes: [], truncated: false });

  // 完全默认样式的同字形宽块（fg=themeFg、bg=baseline、无 bold/italic）即使完整游程 12 也丢弃：
  // 用 OSC 主题切换制造真实外观变化，两侧相对各自主题都是默认块 → 只有 themeChanged，无 styleChanges。
  const darkTheme: StyleTheme = { foreground: "#d4d4d4", background: "#101114" };
  const lightTheme: StyleTheme = { foreground: "#d4d4d4", background: "#fdf6e3" };
  const defaultBase = blankRows(cols, 1);
  const defaultTarget = blankRows(cols, 1);
  for (let x = 0; x < 12; x += 1) {
    defaultBase[0]![x] = visual({ fg: darkTheme.foreground, bg: darkTheme.background });
    defaultTarget[0]![x] = visual({ fg: lightTheme.foreground, bg: lightTheme.background });
  }
  const defaultArt = diffStyleGrids(
    gridFromRows(defaultBase, darkTheme, darkTheme.background),
    gridFromRows(defaultTarget, lightTheme, lightTheme.background),
    textCells([row(12)]),
    baseGlyphsFor(12)
  );
  assert.deepEqual(defaultArt, { changes: [], truncated: false, themeChanged: true });
});

test("diffSnapshots：主背景基线变化输出 baselineChanged 并使 unchanged=false，即使没有 styleChanges", () => {
  const cols = 8;
  const baseGrid = gridFromRows(blankRows(cols, 1), THEME, "#0f0f17");
  const targetGrid = gridFromRows(blankRows(cols, 1), THEME, "#202020");
  // packed/主题完全相同，仅主背景基线字段不同：无 styleChanges/themeChanged/region，但基线变化可见。
  const changed = diffSnapshots(
    snapshotFrame(1, cols, [""], baseGrid),
    snapshotFrame(2, cols, [""], targetGrid),
    textCells([" ".repeat(cols)])
  );
  assert.equal(changed.unchanged, false);
  assert.deepEqual(changed.changedLines, []);
  assert.deepEqual(changed.baselineChanged, { before: "#0f0f17", after: "#202020" });
  for (const key of ["themeChanged", "styleChanges", "styleChangesTruncated", "changedRegion"]) {
    assert.equal(key in changed, false, key);
  }

  // 小写比较：仅大小写不同不算变化。
  const upper = gridFromRows(blankRows(cols, 1), THEME, "#0F0F17");
  const lower = gridFromRows(blankRows(cols, 1), THEME, "#0f0f17");
  const same = diffSnapshots(snapshotFrame(1, cols, [""], upper), snapshotFrame(2, cols, [""], lower));
  assert.equal(same.unchanged, true);
  assert.equal("baselineChanged" in same, false);

  // 只有一帧带样式表时不报告 baselineChanged（旧引擎退化路径）。
  const legacy = diffSnapshots(snapshotFrame(1, cols, [""], baseGrid), snapshotFrame(2, cols, [""]));
  assert.equal("baselineChanged" in legacy, false);
});

function snapshotFrame(frameId: number, cols: number, lines: string[], styleGrid?: StyleGrid): SnapshotFrame {
  return {
    frameId,
    cols,
    rows: lines.length,
    lines,
    ...(styleGrid ? { styleGrid } : {}),
    cursor: { x: 0, y: 0, visible: true, style: "block", blink: false },
    modes: {
      alternateScreen: false,
      bracketedPaste: false,
      applicationCursorKeys: false,
      mouseTracking: "none",
    },
  };
}

test("diffSnapshots：仅样式变化使 unchanged=false 并只在非空/截断时输出样式字段", () => {
  const baseGrid = gridOf(8, 1);
  const targetRows = blankRows(8, 1);
  targetRows[0]![3] = visual({ fg: "#cd0000" });
  targetRows[0]![4] = visual({ fg: "#cd0000" });
  const targetGrid = gridFromRows(targetRows);
  const sameLines = ["abcdefgh"];

  // 文本完全相同，仅两格前景色变化：changedLines 为空，但帧不再视为未变化。
  const changed = diffSnapshots(
    snapshotFrame(1, 8, sameLines, baseGrid),
    snapshotFrame(2, 8, sameLines, targetGrid),
    textCells(sameLines)
  );
  assert.equal(changed.unchanged, false);
  assert.deepEqual(changed.changedLines, []);
  assert.deepEqual(changed.changedRegion, { x: 3, y: 0, width: 2, height: 1 });
  assert.deepEqual(changed.styleChanges, [{ y: 0, x: 3, width: 2, text: "de", before: {}, after: { fg: "#cd0000" } }]);
  assert.equal(changed.styleChangesTruncated, undefined);
  assert.equal("themeChanged" in changed, false);

  // 样式表相同：不输出 styleChanges 字段，unchanged 仍由文本/光标/模式/尺寸决定。
  const identical = diffSnapshots(snapshotFrame(1, 8, sameLines, baseGrid), snapshotFrame(2, 8, sameLines, baseGrid));
  assert.equal(identical.unchanged, true);
  assert.equal("styleChanges" in identical, false);
  assert.equal("styleChangesTruncated" in identical, false);
  assert.equal(identical.changedRegion, undefined);

  // 缺少样式旁路的旧帧保持原有行为。
  const legacy = diffSnapshots(snapshotFrame(1, 8, sameLines), snapshotFrame(2, 8, sameLines));
  assert.equal(legacy.unchanged, true);
  assert.equal("styleChanges" in legacy, false);
});

test("diffSnapshots：changedRegion 合并文本变化与样式变化的并集包围盒", () => {
  const cols = 20;
  const baseLines = ["hello", "plain", "0123456789ABC"];
  const targetLines = ["hello!", "plain", "0123456789ABC"];
  const baseGrid = gridOf(cols, 3);
  const targetRows = blankRows(cols, 3);
  for (let x = 10; x <= 12; x += 1) targetRows[2]![x] = visual({ bold: true });
  const targetCells = textCells(baseLines.map((line, index) => (index === 0 ? targetLines[0]! : line).padEnd(cols)));
  const diff = diffSnapshots(
    snapshotFrame(1, cols, baseLines, baseGrid),
    snapshotFrame(2, cols, targetLines, gridFromRows(targetRows)),
    targetCells
  );
  assert.equal(diff.unchanged, false);
  // changedLines 仍只包含文本行变化。
  assert.deepEqual(diff.changedLines, [{ y: 0, before: "hello", after: "hello!" }]);
  assert.deepEqual(diff.styleChanges, [{ y: 2, x: 10, width: 3, text: "ABC", before: {}, after: { bold: true } }]);
  // 文本区域 (x=5,y=0,w=1,h=1) 与样式区域 (x=10,y=2,w=3,h=1) 的并集。
  assert.deepEqual(diff.changedRegion, { x: 5, y: 0, width: 8, height: 3 });
});

test("diffSnapshots：样式变化段超过预算时输出 styleChangesTruncated 与完整包围盒", () => {
  const cols = 300;
  const lines = ["x".repeat(cols)];
  const targetRows = blankRows(cols, 1);
  for (let x = 1; x < cols; x += 2) targetRows[0]![x] = visual({ bold: true });
  const diff = diffSnapshots(
    snapshotFrame(1, cols, lines, gridOf(cols, 1)),
    snapshotFrame(2, cols, lines, gridFromRows(targetRows)),
    textCells(lines)
  );
  assert.equal(diff.unchanged, false);
  assert.deepEqual(diff.changedLines, []);
  assert.equal(diff.styleChanges?.length, MAX_STYLE_CHANGES);
  assert.equal(diff.styleChangesTruncated, true);
  assert.deepEqual(diff.changedRegion, { x: 1, y: 0, width: cols - 1, height: 1 });
  // 文本未变时 custom 引擎即使不提供字符格，也能仅凭样式表报告变化。
  const withoutCells = diffSnapshots(
    snapshotFrame(1, cols, lines, gridOf(cols, 1)),
    snapshotFrame(2, cols, lines, gridFromRows(targetRows))
  );
  assert.equal(withoutCells.unchanged, false);
  assert.equal(withoutCells.styleChanges?.length, MAX_STYLE_CHANGES);
  assert.equal(withoutCells.styleChangesTruncated, true);
  assert.equal("text" in withoutCells.styleChanges![0]!, false);
});
