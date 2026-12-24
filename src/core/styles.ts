import type {
  CellVisualStyle,
  FrameAccessOptions,
  Region,
  StyleChange,
  StyleDescriptor,
  StyleGrid,
  StyleRun,
  StyleTheme,
  TerminalCell,
} from "./types.js";

/** 单帧样式摘要最多输出的段数。 */
export const MAX_STYLE_RUNS = 128;
/** 单帧样式摘要累计输出文本的 UTF-16 长度上限。 */
export const MAX_STYLE_TEXT_CHARS = 4096;
/** 两张帧之间最多输出的样式变化段数。 */
export const MAX_STYLE_CHANGES = 128;
/** 纯背景填充至少覆盖的显示列数；更窄的色块视为图形噪点。 */
export const MIN_FILL_WIDTH = 6;
/** 纯背景填充与主背景基线的最小通道差（R/G/B 最大绝对差，0–255）。 */
export const MIN_FILL_CONTRAST = 24;
/** 彩色非实心块 run 至少覆盖的显示列数；单格/三格 █ 渐变视为装饰噪点。 */
export const MIN_BLOCK_WIDTH = 4;
/** 单帧摘要/单次 diff 最多接纳的低信号段（symbol/窄彩色块）数量，防止 emoji 或彩色块刷屏。 */
export const MAX_LOW_SIGNAL_RUNS = 24;
/** 只匹配字母/数字；emoji-only（如 ✨、🚀、✅）不在此列，走 symbol 分类。 */
export const WORDLIKE = /[\p{L}\p{N}]/u;
/** 明确的装饰星点/烟花 denylist：非反显/下划线时一律静默，即使带颜色或强调。 */
export const DECORATIVE_SYMBOLS = /^[✦✧✩✪✫✬✭✮✯✰✶✷✸✹✺✻✼✽✾✿❀❁❂❃❇✳✴✨⭐🌟💫💥]+$/u;

/**
 * 引擎填、session 取的单帧有效样式表旁路；与 snapshotLineCells 一样只存在于进程内，
 * 不进入任何序列化输出。键是单次 snapshot 调用的选项对象。
 */
export const snapshotStyleGrid = new WeakMap<FrameAccessOptions, StyleGrid>();

const FLAG_BOLD = 1;
const FLAG_ITALIC = 2;
const FLAG_UNDERLINE = 4;
const FLAG_INVERSE = 8;
/** 打包基数：每格 code = (fg24 * RGB_RANGE + bg24) * FLAG_RANGE + flags。 */
const RGB_RANGE = 0x1000000;
const FLAG_RANGE = 16;

/** 线框绘制字符（U+2500–U+257F）与盲文图案（U+2800–U+28FF）；纯装饰，除非反显/下划线。 */
const LINE_ART_ONLY = /^[\s\u2500-\u257f\u2800-\u28ff]+$/u;
/** 实心块装饰：空白、制表符、线框、块元素（U+2580–U+259F）与盲文；仅 fg===bg 时视为实心装饰。 */
const SOLID_BLOCK_DECORATION = /^[\s\u2500-\u259f\u2800-\u28ff]+$/u;
/** 仅由块元素（U+2580–U+259F）与空白组成。 */
const BLOCK_ONLY = /^[\s\u2580-\u259f]+$/u;
/** 明确的装饰 ASCII 集合：星点、进度线、分隔符等；其余 ASCII 标点（! ? $ > % 等）有语义。 */
const DECORATIVE_ASCII = /^[.\-+*=#~_|/\\]+$/u;
/** 任意可打印 ASCII 字符（U+0021–U+007E）；装饰 ASCII 已在前一步过滤，其余 ASCII 标点/字母数字有语义。 */
const SEMANTIC_ASCII = /[\x21-\x7e]/u;

function lower(color: string): string {
  return color.toLowerCase();
}

/** 解析 `#rgb` / `#rrggbb`（大小写不敏感）为 0xRRGGBB 整数；不分配中间对象。 */
export function hexToRgb(color: string): number {
  let value = color;
  if (value.charCodeAt(0) === 35) value = value.slice(1);
  if (value.length === 3) {
    value = `${value[0]!}${value[0]!}${value[1]!}${value[1]!}${value[2]!}${value[2]!}`;
  }
  if (value.length !== 6) throw new RangeError(`无效的十六进制颜色：${color}`);
  let rgb = 0;
  for (let index = 0; index < 6; index += 1) {
    const code = value.charCodeAt(index);
    let digit: number;
    if (code >= 48 && code <= 57) digit = code - 48;
    else if (code >= 97 && code <= 102) digit = code - 87;
    else if (code >= 65 && code <= 70) digit = code - 55;
    else throw new RangeError(`无效的十六进制颜色：${color}`);
    rgb = rgb * 16 + digit;
  }
  return rgb;
}

/** 0xRRGGBB 整数转小写 `#rrggbb`。 */
export function rgbToHex(rgb: number): string {
  return `#${(rgb & 0xffffff).toString(16).padStart(6, "0")}`;
}

/**
 * 把单格有效显示样式打包成一个小于 2^52 的精确整数：
 * `((fg24 * 0x1000000 + bg24) * 16 + flags)`。fg/bg 为已折算反显的 0xRRGGBB；
 * flags：bold=1、italic=2、underline=4、inverse=8。逐格存储只需一个 Float64Array 元素（8 字节）。
 */
export function packVisualStyle(style: CellVisualStyle): number {
  const flags =
    (style.bold ? FLAG_BOLD : 0) |
    (style.italic ? FLAG_ITALIC : 0) |
    (style.underline ? FLAG_UNDERLINE : 0) |
    (style.inverse ? FLAG_INVERSE : 0);
  return (hexToRgb(style.fg) * RGB_RANGE + hexToRgb(style.bg)) * FLAG_RANGE + flags;
}

/** 打包整数的逆运算；返回小写 hex 颜色。 */
export function unpackVisualStyle(code: number): CellVisualStyle {
  const parts = unpackPacked(code);
  return {
    fg: rgbToHex(parts.fg),
    bg: rgbToHex(parts.bg),
    bold: (parts.flags & FLAG_BOLD) !== 0,
    italic: (parts.flags & FLAG_ITALIC) !== 0,
    underline: (parts.flags & FLAG_UNDERLINE) !== 0,
    inverse: (parts.flags & FLAG_INVERSE) !== 0,
  };
}

/**
 * 有效显示外观编码：去掉 inverse 标志位。fg/bg 已折算反显，因此只要
 * fg、bg、bold、italic、underline 相同，外观就等价，单独的 inverse 位不算变化。
 * 返回的仍是普通整数（低位保留 bold/italic/underline），可直接用 === 比较。
 */
export function visualAppearance(code: number): number {
  return code - ((code % FLAG_RANGE) & FLAG_INVERSE);
}

interface PackedParts {
  fg: number;
  bg: number;
  flags: number;
}

/** 把打包整数拆成三个数字部分；只用算术（不经 32 位位运算处理整个 code），保持精确。 */
function unpackPacked(code: number): PackedParts {
  const flags = code % FLAG_RANGE;
  const rest = (code - flags) / FLAG_RANGE;
  const bg = rest % RGB_RANGE;
  return { fg: (rest - bg) / RGB_RANGE, bg, flags };
}

/** 数字色外观频道的最大绝对差（0–255）；用于强调填充/主背景投票的对比度阈值。 */
export function rgbChannelDiff(left: number, right: number): number {
  const red = Math.abs(((left >> 16) & 0xff) - ((right >> 16) & 0xff));
  const green = Math.abs(((left >> 8) & 0xff) - ((right >> 8) & 0xff));
  const blue = Math.abs((left & 0xff) - (right & 0xff));
  return Math.max(red, green, blue);
}

/** RGB 色度 max(r,g,b)-min(r,g,b)；前景色-only 文本用它区分 vivid(>=64) 与 muted。 */
function fgChroma(rgb: number): number {
  const red = (rgb >> 16) & 0xff;
  const green = (rgb >> 8) & 0xff;
  const blue = rgb & 0xff;
  return Math.max(red, green, blue) - Math.min(red, green, blue);
}

/**
 * 装饰 ASCII 判定：忽略空白后全部由明确噪声字符（`.-+*=#~_|/\`）组成才算装饰；
 * 星点串 `. + #` 因此仍被过滤，而 `!`、`?`、`$`、`>`、`%`、`/skill`、`2 天前` 不是装饰。
 */
function isDecorativeAscii(text: string): boolean {
  const compact = text.replace(/\s+/gu, "");
  return compact.length > 0 && DECORATIVE_ASCII.test(compact);
}

/**
 * 把单格有效显示样式折算成相对主题默认值的描述符。
 * 字段按 fg、bg、bold、italic、underline、inverse 的固定顺序插入，只保留偏离默认值的部分。
 */
export function styleDescriptor(style: CellVisualStyle, theme: StyleTheme): StyleDescriptor {
  const fg = lower(style.fg);
  const bg = lower(style.bg);
  const themeFg = lower(theme.foreground);
  const themeBg = lower(theme.background);
  const descriptor: StyleDescriptor = {};
  // 反显默认前景/背景就是普通默认格的视觉互换；只标记 inverse，不重复输出两个颜色。
  const pureDefaultInverse = style.inverse && fg === themeBg && bg === themeFg;
  if (!pureDefaultInverse) {
    if (fg !== themeFg) descriptor.fg = fg;
    if (bg !== themeBg) descriptor.bg = bg;
  }
  if (style.bold) descriptor.bold = true;
  if (style.italic) descriptor.italic = true;
  if (style.underline) descriptor.underline = true;
  if (style.inverse) descriptor.inverse = true;
  return descriptor;
}

type RunKind = "text" | "symbol" | "block" | "fill";

interface VisualAttributes {
  fg: number;
  bg: number;
  bold: boolean;
  italic: boolean;
}

interface RunClassification {
  kind: RunKind;
  priority: number;
  /** 有效背景是否偏离该帧主背景基线。 */
  bgDiff: boolean;
}

/**
 * styled 摘要与 diff 共用的可读性/优先级分类。inverse/underline 由调用方先行无条件保留，不进入这里。
 * 返回 null 表示该段是装饰或不可读；priority 为 0 的未着色文本/符号在摘要中丢弃，但 diff 仍可作为文本变化保留。
 */
function classifyRun(
  attrs: VisualAttributes,
  width: number,
  rawText: string,
  trimmed: string,
  blank: boolean,
  themeFg: number,
  baseline: number
): RunClassification | null {
  const { fg, bg, bold, italic } = attrs;
  const bgDiff = bg !== baseline;
  const fgDiff = fg !== themeFg;
  if (blank) {
    // 强调填充只针对非实心背景（fg !== bg）；fg===bg 的实心色块/渐变空格不算填充（反显/下划线已先行保留）。
    if (fg !== bg && bgDiff && width >= MIN_FILL_WIDTH && rgbChannelDiff(bg, baseline) >= MIN_FILL_CONTRAST) {
      return { kind: "fill", priority: 85, bgDiff };
    }
    return null;
  }
  const textClassification = (): RunClassification => {
    if (!(bold || italic || fgDiff || bgDiff)) return { kind: "text", priority: 0, bgDiff };
    const priority = bgDiff ? 90 : bold ? 80 : italic ? 60 : fgChroma(fg) >= 64 ? 55 : 45;
    return { kind: "text", priority, bgDiff };
  };
  // 快速通道：含字母/数字的段必定不是线框、实心块、装饰 ASCII 或符号-only，直接按 text 评分。
  if (WORDLIKE.test(trimmed)) return textClassification();
  // 1. 线框/盲文纯装饰：无论颜色一律丢弃。
  if (LINE_ART_ONLY.test(trimmed)) return null;
  // 2. 实心块装饰：fg===bg 且只含空白/线框/块元素/盲文。
  if (fg === bg && SOLID_BLOCK_DECORATION.test(rawText)) return null;
  // 3. 显式着色/强调的彩色非实心块：完全默认样式（fg=themeFg、bg=baseline、无 bold/italic）的块艺术丢弃。
  if (BLOCK_ONLY.test(trimmed)) {
    if (fg !== bg && width >= MIN_BLOCK_WIDTH && (fg !== themeFg || bg !== baseline || bold || italic)) {
      return { kind: "block", priority: width >= MIN_FILL_WIDTH ? 85 : 30, bgDiff };
    }
    return null;
  }
  // 4. 纯装饰 ASCII（忽略空白）仍丢弃。
  if (isDecorativeAscii(trimmed)) return null;
  // 5. 非 ASCII 符号-only（● ✓ ✗ ❯ → 全角！。以及 emoji-only ✨ 🚀 ✅ 等）；可打印 ASCII 标点落到 text。
  const symbolOnly = !WORDLIKE.test(trimmed) && !SEMANTIC_ASCII.test(trimmed);
  if (symbolOnly) {
    // 装饰星点/烟花 denylist 先行静默（反显/下划线已被调用方优先保留）。
    if (DECORATIVE_SYMBOLS.test(trimmed)) return null;
    if (!(bold || italic || fgDiff || bgDiff)) return { kind: "symbol", priority: 0, bgDiff };
    return { kind: "symbol", priority: bgDiff ? 90 : bold ? 80 : italic ? 60 : 35, bgDiff };
  }
  // 6. 非装饰 ASCII 标点（没有字母数字）：text。
  return textClassification();
}

interface RunCandidate {
  /** row-major 到达顺序；同优先级保留更早者。 */
  order: number;
  y: number;
  x: number;
  width: number;
  text: string;
  priority: number;
  /** 分类结果；用于限制 symbol/窄彩色块等低信号段最多接纳 MAX_LOW_SIGNAL_RUNS 条。 */
  kind: RunKind;
  /** 数字外观：fg/bg 为反显折算后的 0xRRGGBB，flags 同打包位；只在 finish 入选时转 hex。 */
  fg: number;
  bg: number;
  flags: number;
}

/** 最小堆比较：a 比 b 更差（优先级更低，或同优先级到达更晚）。堆顶是当前最差候选。 */
function isWorseCandidate(left: RunCandidate, right: RunCandidate): boolean {
  return left.priority < right.priority || (left.priority === right.priority && left.order > right.order);
}

/**
 * 流式收集有界、按信号优先级选择的可读样式摘要。调用方按行 beginRow(y)，再按连续同有效样式段
 * push(style, x, width, text)；width 是该段覆盖的显示列数（宽字符占 2 列）。
 *
 * 内存只保留容量 MAX_STYLE_RUNS 的最小堆候选（不随输入格数增长）；finish 再按文本预算接纳并恢复
 * row-major 输出。描述符相对“有效基线”：主题前景 + 视口主背景 baselineBackground。
 */
export class StyleRunCollector {
  private readonly themeFg: string;
  private readonly themeBg: string;
  private readonly baseBg: string;
  private readonly themeFgRgb: number;
  private readonly themeBgRgb: number;
  private readonly baseBgRgb: number;
  private readonly heap: RunCandidate[] = [];
  private order = 0;
  private y = 0;
  private overflowed = false;

  constructor(
    private readonly theme: StyleTheme,
    baselineBackground: string = theme.background
  ) {
    this.themeFg = lower(theme.foreground);
    this.themeBg = lower(theme.background);
    this.baseBg = lower(baselineBackground);
    this.themeFgRgb = hexToRgb(this.themeFg);
    this.themeBgRgb = hexToRgb(this.themeBg);
    this.baseBgRgb = hexToRgb(this.baseBg);
  }

  /** 设置后续 push 使用的行号（0 起算）。 */
  beginRow(y: number): void {
    this.y = y;
  }

  /** 便于测试/自定义引擎的公开入口：hex CellVisualStyle → 数字路径。 */
  push(style: CellVisualStyle, x: number, width: number, text: string): void {
    const flags =
      (style.bold ? FLAG_BOLD : 0) |
      (style.italic ? FLAG_ITALIC : 0) |
      (style.underline ? FLAG_UNDERLINE : 0) |
      (style.inverse ? FLAG_INVERSE : 0);
    this.accept(hexToRgb(style.fg), hexToRgb(style.bg), flags, x, width, text);
  }

  /**
   * 内置引擎的零解包入口：直接接收打包整数 code（与 StyleGrid.packed 相同），
   * 只有最终入选的 ≤128 个候选才在 finish 转成 hex 描述符，不为每个游程构造临时 hex 对象。
   */
  pushPacked(code: number, x: number, width: number, text: string): void {
    const flags = code % FLAG_RANGE;
    const rest = (code - flags) / FLAG_RANGE;
    const bg = rest % RGB_RANGE;
    const fg = (rest - bg) / RGB_RANGE;
    this.accept(fg, bg, flags, x, width, text);
  }

  private accept(fg: number, bg: number, flags: number, x: number, width: number, text: string): void {
    const order = this.order;
    this.order += 1;
    const inverse = (flags & FLAG_INVERSE) !== 0;
    const underline = (flags & FLAG_UNDERLINE) !== 0;
    const bold = (flags & FLAG_BOLD) !== 0;
    const italic = (flags & FLAG_ITALIC) !== 0;
    // 有效基线：主题前景 + 视口主背景。app 自绘的统一底色不再在每个文本段上重复输出。
    const bgDiff = bg !== this.baseBgRgb;
    // 只裁 ASCII 空格（U+0020，恒占 1 列）；U+3000、NBSP 等非 ASCII 空白保留在 text 与列宽中。
    const trimmed = text.replace(/^ +| +$/gu, "");
    const blank = /^\s*$/u.test(trimmed);
    let priority: number;
    let kind: RunKind;
    if (inverse || underline) {
      // 反显/下划线永远保留（含空白、标点、线框、实心块），优先级最高；不受低信号上限约束。
      priority = inverse ? 100 : 95;
      kind = "text";
    } else {
      const classification = classifyRun(
        { fg, bg, bold, italic },
        width,
        text,
        trimmed,
        blank,
        this.themeFgRgb,
        this.baseBgRgb
      );
      // priority 0 的默认样式文本/符号不是摘要候选；装饰类返回 null 同样丢弃。
      if (!classification || classification.priority <= 0) return;
      priority = classification.priority;
      kind = classification.kind;
    }
    // 背景、反显、下划线覆盖空格属于视觉范围；否则裁掉首尾 ASCII 空格对应的列（空格宽 1）。
    let outX = x;
    let outWidth = width;
    if (!(bgDiff || inverse || underline)) {
      const leading = text.length - text.replace(/^ +/u, "").length;
      const trailing = text.length - text.replace(/ +$/u, "").length;
      outX += leading;
      outWidth -= leading + trailing;
    }
    const heap = this.heap;
    if (heap.length < MAX_STYLE_RUNS) {
      heap.push({
        order,
        y: this.y,
        x: outX,
        width: outWidth,
        text: blank ? "" : trimmed,
        priority,
        kind,
        fg,
        bg,
        flags,
      });
      this.siftUp(heap.length - 1);
    } else {
      // 堆满后每个合格候选都意味着有内容未能进入摘要；只有分数严格更高才替换最差者（同分保留更早者）。
      this.overflowed = true;
      if (priority > heap[0]!.priority) {
        // 不会入选的候选不分配对象，碎片化大屏也不产生逐格堆分配。
        heap[0] = {
          order,
          y: this.y,
          x: outX,
          width: outWidth,
          text: blank ? "" : trimmed,
          priority,
          kind,
          fg,
          bg,
          flags,
        };
        this.siftDown(0);
      }
    }
  }

  finish(): { styles: StyleRun[]; truncated: boolean } {
    let truncated = this.overflowed;
    // 文本字符预算：按信号优先级从高到低、同分先到先得接纳；放不下的候选被跳过并标记截断，
    // 但不会锁死后面更短、仍能放下的候选（例如长日志之后的短 ERROR）。
    const ranked = [...this.heap].sort((left, right) => right.priority - left.priority || left.order - right.order);
    let textChars = 0;
    let lowSignalAdmitted = 0;
    const admitted: RunCandidate[] = [];
    for (const candidate of ranked) {
      // 低信号段（fg-only symbol、4–5 列窄彩色块）最多接纳 MAX_LOW_SIGNAL_RUNS 条；超出的跳过并记为截断。
      // 带 bgDiff/bold/italic 的 symbol 与宽彩色块（85）优先级更高，不受此上限约束。
      const lowSignal = candidate.priority <= 35 && (candidate.kind === "symbol" || candidate.kind === "block");
      if (lowSignal && lowSignalAdmitted >= MAX_LOW_SIGNAL_RUNS) {
        truncated = true;
        continue;
      }
      if (textChars + candidate.text.length > MAX_STYLE_TEXT_CHARS) {
        truncated = true;
        continue;
      }
      if (lowSignal) lowSignalAdmitted += 1;
      textChars += candidate.text.length;
      admitted.push(candidate);
    }
    // 最终按原始行列顺序输出。
    admitted.sort((left, right) => left.order - right.order);
    const styles = admitted.map((candidate) => ({
      y: candidate.y,
      x: candidate.x,
      width: candidate.width,
      text: candidate.text,
      ...this.describe(candidate),
    }));
    return { styles, truncated };
  }

  /** 摘要描述符：相对有效基线；纯默认反显仍按真实终端主题判定，只输出强调标志。 */
  private describe(candidate: RunCandidate): StyleDescriptor {
    const { fg, bg, flags } = candidate;
    const inverse = (flags & FLAG_INVERSE) !== 0;
    const descriptor: StyleDescriptor = {};
    // 真实终端主题默认色上的纯反显只输出标志，即使视口主背景基线与主题背景不同。
    const pureDefaultInverse = inverse && fg === this.themeBgRgb && bg === this.themeFgRgb;
    if (!pureDefaultInverse) {
      if (fg !== this.themeFgRgb) descriptor.fg = rgbToHex(fg);
      if (bg !== this.baseBgRgb) descriptor.bg = rgbToHex(bg);
    }
    if ((flags & FLAG_BOLD) !== 0) descriptor.bold = true;
    if ((flags & FLAG_ITALIC) !== 0) descriptor.italic = true;
    if ((flags & FLAG_UNDERLINE) !== 0) descriptor.underline = true;
    if (inverse) descriptor.inverse = true;
    return descriptor;
  }

  private siftUp(index: number): void {
    const heap = this.heap;
    const item = heap[index]!;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (!isWorseCandidate(item, heap[parent]!)) break;
      heap[index] = heap[parent]!;
      index = parent;
    }
    heap[index] = item;
  }

  private siftDown(index: number): void {
    const heap = this.heap;
    const length = heap.length;
    const item = heap[index]!;
    for (;;) {
      let child = index * 2 + 1;
      if (child >= length) break;
      const right = child + 1;
      if (right < length && isWorseCandidate(heap[right]!, heap[child]!)) child = right;
      if (!isWorseCandidate(heap[child]!, item)) break;
      heap[index] = heap[child]!;
      index = child;
    }
    heap[index] = item;
  }
}

export interface StyleGridDiff {
  changes: StyleChange[];
  truncated: boolean;
  region?: Region;
  /** 仅当两张样式表的终端主题（foreground/background）不同时出现。 */
  themeChanged?: true;
}

interface RawSpan {
  start: number;
  end: number;
  /** 第一个不同列的 base 打包外观（含 inverse 位，供描述符使用）。 */
  beforeCode: number;
  /** 目标单位 lead 的打包外观。 */
  afterCode: number;
  /** 去 inverse 位的外观编码，用于判断相邻单位能否合并。 */
  beforeAppearance: number;
  afterAppearance: number;
  /** 目标 lead 字形累加；宽字符续格不重复拼接。 */
  glyphs: string;
  /** 单位内所有列都有已知目标字形时为 true；缺行/缺字符格时为 false（保守保留）。 */
  glyphKnown: boolean;
}

interface ReadableSpan {
  /** row-major 出现顺序。 */
  order: number;
  y: number;
  x: number;
  width: number;
  beforeCode: number;
  afterCode: number;
  label: string;
}

function themeEquals(left: StyleTheme, right: StyleTheme): boolean {
  return lower(left.foreground) === lower(right.foreground) && lower(left.background) === lower(right.background);
}

/** 从打包整数取有效背景 24 位整数（用于扩展连续填充范围）。 */
function packedBackground(code: number): number {
  const flags = code % FLAG_RANGE;
  const rest = (code - flags) / FLAG_RANGE;
  return rest % RGB_RANGE;
}

/** 单个显示列的字形是块元素 U+2580–U+259F 时返回 true（用于统计完整连续块游程）。 */
const BLOCK_CHAR = /^[\u2580-\u259f]$/u;

function asciiTrimmedText(text: string): string {
  return text.replace(/^ +| +$/gu, "");
}

/**
 * 比较两张打包样式表在重叠区域内的有效显示外观，并按共享分类做可读性过滤与两档预算准入。
 *
 * - 目标字素对齐：提供 targetCells 且该行存在时，以目标单元格 width>0 的 lead 为不可分割单位；
 *   缺行/缺字符格时回退逐列、glyph 未知并保守保留。
 * - glyph 已知的 span 用 classifyRun 判定：反显/下划线永远 high；线框/盲文、装饰 ASCII、实心块、
 *   装饰星点/烟花与单格彩色块噪声丢弃；强调填充仅限非实心 fg!==bg 并按完整连续填充范围判断；
 *   块元素按完整连续块游程（baseGlyphs/target 行字形）判断宽度档位，支持亮/暗进度同字形小步变化与
 *   空格未填充进度的增长/收缩/消失。
 * - high（反显/下划线、text、强调填充、完整游程>=MIN_FILL_WIDTH 的彩色块、带背景高亮的符号）先按
 *   row-major 占用 MAX_STYLE_CHANGES；剩余名额再给 low（4–5 列彩色块、非强调符号），且 low 最多
 *   MAX_LOW_SIGNAL_RUNS 条。最终按 row-major 输出。
 * - before/after 描述符都相对 base.theme；主题变化时 after 给出相对旧主题的实际新有效色。
 *
 * @param baseGlyphs 可选的基线逐列字形（续格 ""，未知行为 undefined）；缺省时 before 侧回退使用目标字形。
 */
export function diffStyleGrids(
  base: StyleGrid,
  target: StyleGrid,
  targetCells?: readonly (readonly TerminalCell[])[],
  baseGlyphs?: readonly (readonly string[] | undefined)[]
): StyleGridDiff {
  // cols/rows 只界定两帧重叠、参与打包样式比较的范围；目标字素的实际显示范围可越过 cols 到 target.cols。
  const cols = Math.min(base.cols, target.cols);
  const rows = Math.min(base.rows, target.rows);
  const targetCols = target.cols;
  const baseTheme = base.theme;
  const targetTheme = target.theme;
  const baseBaseline = hexToRgb(lower(base.baselineBackground || base.theme.background));
  const targetBaseline = hexToRgb(lower(target.baselineBackground || target.theme.background));
  const baseFg = hexToRgb(lower(baseTheme.foreground));
  const targetFg = hexToRgb(lower(targetTheme.foreground));
  const basePacked = base.packed;
  const targetPacked = target.packed;

  const highKept: ReadableSpan[] = [];
  const lowPending: ReadableSpan[] = [];
  let highCount = 0;
  let lowCount = 0;
  let candidateOrder = 0;
  let minX = cols;
  let minY = rows;
  let maxX = -1;
  let maxY = -1;

  const isEmphasisFill = (bg: number, baseline: number): boolean => {
    return bg !== baseline && rgbChannelDiff(bg, baseline) >= MIN_FILL_CONTRAST;
  };
  /**
   * 从 span 向左右扩展，返回同一行中与 bg 相同的连续有效背景列数。
   * 只在 [0, limit) 内读取 packed，且起止列先夹到 limit，避免把宽字素越出该帧可用列的续格或帧外列计成填充。
   */
  const fillExtent = (
    packed: Float64Array,
    rowOffset: number,
    bg: number,
    start: number,
    end: number,
    limit: number
  ): number => {
    let left = Math.min(start, limit);
    while (left > 0 && packedBackground(packed[rowOffset + left - 1]!) === bg) left -= 1;
    let right = Math.min(end, limit);
    while (right < limit && packedBackground(packed[rowOffset + right]!) === bg) right += 1;
    return right - left;
  };
  /**
   * 从 span 向左右扩展，返回同一行中连续块元素字形（U+2580–U+259F）且保持与边界列相同有效外观的列数。
   * 行未知返回 undefined。要求同一外观使 20 格亮蓝8/暗灰12 等同色进度段仍按完整游程计数，而每格颜色
   * 各异的真彩 █ 噪声每列只是宽 1 的孤立块，不会因相邻列恰好也是块字形而被误当成宽进度条。
   * 只在 [0, limit) 内读取 glyphRow/packed（越界字形按 "" 视为非块），起止列先夹到 limit，返回值恒非负。
   */
  const blockExtent = (
    packed: Float64Array,
    rowOffset: number,
    appearance: number,
    glyphRow: readonly string[] | undefined,
    start: number,
    end: number,
    limit: number
  ): number | undefined => {
    if (!glyphRow) return undefined;
    let left = Math.min(start, limit);
    while (
      left > 0 &&
      BLOCK_CHAR.test(glyphRow[left - 1] ?? "") &&
      visualAppearance(packed[rowOffset + left - 1]!) === appearance
    ) {
      left -= 1;
    }
    let right = Math.min(end, limit);
    while (
      right < limit &&
      BLOCK_CHAR.test(glyphRow[right] ?? "") &&
      visualAppearance(packed[rowOffset + right]!) === appearance
    ) {
      right += 1;
    }
    return right - left;
  };
  const includeRegion = (item: ReadableSpan): void => {
    if (item.x < minX) minX = item.x;
    if (item.y < minY) minY = item.y;
    const right = item.x + item.width;
    if (right > maxX) maxX = right;
    if (item.y > maxY) maxY = item.y;
  };

  for (let y = 0; y < rows; y += 1) {
    const baseOffset = y * base.cols;
    const targetOffset = y * target.cols;
    const row = targetCells?.[y];
    const baseGlyphRow = baseGlyphs?.[y];
    // 目标逐列字形（续格 ""）；行缺失时 undefined。用于块元素完整连续游程统计。
    // 覆盖完整目标行（target.cols）而非仅重叠列：目标更宽时，越界宽字素的续格仍能按真实目标字形分类。
    let targetGlyphRow: readonly string[] | undefined;
    if (row) {
      const glyphsRow = new Array<string>(targetCols);
      for (let x = 0; x < targetCols; x += 1) {
        const cell = row[x];
        glyphsRow[x] = cell ? (cell.width === 0 ? "" : cell.text) : "";
      }
      targetGlyphRow = glyphsRow;
    }
    let span: RawSpan | undefined;

    const consider = (candidate: RawSpan): void => {
      const spanWidth = candidate.end - candidate.start;
      // 目标侧字形；基线侧优先用 baseGlyphs 行（缺失/未知时回退目标字形，保持旧行为）。
      const targetText = candidate.glyphs;
      const targetTrim = asciiTrimmedText(targetText);
      const targetBlank = /^\s*$/u.test(targetTrim);
      // 目标宽字素可越过重叠列延伸到新增列；基线字形只取基线帧真实拥有的列（<= base.cols）。
      const baseText = baseGlyphRow
        ? baseGlyphRow.slice(candidate.start, Math.min(candidate.end, base.cols)).join("")
        : targetText;
      const baseTrim = asciiTrimmedText(baseText);
      const baseBlank = /^\s*$/u.test(baseTrim);
      const label = targetBlank ? "" : targetTrim;
      let high: boolean;
      if (!candidate.glyphKnown) {
        // 缺目标字符格：无 glyph 可判定，保守保留为 high。
        high = true;
      } else {
        const before = unpackPacked(candidate.beforeCode);
        const after = unpackPacked(candidate.afterCode);
        const emphasized = ((before.flags | after.flags) & (FLAG_INVERSE | FLAG_UNDERLINE)) !== 0;
        if (emphasized) {
          high = true;
        } else if (targetBlank && baseBlank) {
          // 两侧都是纯空白：强调填充只针对非实心背景（fg !== bg），按完整连续填充范围判断宽度。
          const beforeEmphasis = before.fg !== before.bg && isEmphasisFill(before.bg, baseBaseline);
          const afterEmphasis = after.fg !== after.bg && isEmphasisFill(after.bg, targetBaseline);
          if (!beforeEmphasis && !afterEmphasis) return;
          // 两侧均按各自完整行分类，避免缩窄时把原本可读的填充截成低于阈值的短段。
          const fullWidth = Math.max(
            beforeEmphasis
              ? fillExtent(basePacked, baseOffset, before.bg, candidate.start, candidate.end, base.cols)
              : 0,
            afterEmphasis
              ? fillExtent(targetPacked, targetOffset, after.bg, candidate.start, candidate.end, targetCols)
              : 0
          );
          if (fullWidth < MIN_FILL_WIDTH) return;
          high = true;
        } else {
          // 至少一侧非空白：分别用各自帧的字形/样式分类。块元素按完整连续块游程宽度分档，
          // 因此亮/暗进度同字形小步更新、空格未填充进度的增长/收缩/消失仍可读并只报告实际变化列。
          const beforeWidth =
            !baseBlank && BLOCK_ONLY.test(baseTrim)
              ? (blockExtent(
                  basePacked,
                  baseOffset,
                  visualAppearance(candidate.beforeCode),
                  baseGlyphRow,
                  candidate.start,
                  candidate.end,
                  base.cols
                ) ?? spanWidth)
              : spanWidth;
          const afterWidth =
            !targetBlank && BLOCK_ONLY.test(targetTrim)
              ? (blockExtent(
                  targetPacked,
                  targetOffset,
                  visualAppearance(candidate.afterCode),
                  targetGlyphRow,
                  candidate.start,
                  candidate.end,
                  targetCols
                ) ?? spanWidth)
              : spanWidth;
          const beforeClass = baseBlank
            ? null
            : classifyRun(
                {
                  fg: before.fg,
                  bg: before.bg,
                  bold: (before.flags & FLAG_BOLD) !== 0,
                  italic: (before.flags & FLAG_ITALIC) !== 0,
                },
                beforeWidth,
                baseText,
                baseTrim,
                false,
                baseFg,
                baseBaseline
              );
          const afterClass = targetBlank
            ? null
            : classifyRun(
                {
                  fg: after.fg,
                  bg: after.bg,
                  bold: (after.flags & FLAG_BOLD) !== 0,
                  italic: (after.flags & FLAG_ITALIC) !== 0,
                },
                afterWidth,
                targetText,
                targetTrim,
                false,
                targetFg,
                targetBaseline
              );
          if (!beforeClass && !afterClass) return;
          if (beforeClass?.kind === "text" || afterClass?.kind === "text") {
            high = true;
          } else if (beforeClass?.kind === "block" || afterClass?.kind === "block") {
            // 完整块游程 >= MIN_FILL_WIDTH 时 classifyRun 给 85 → high；4–5 列宽 30 → low。
            high =
              (beforeClass?.kind === "block" && beforeClass.priority >= 85) ||
              (afterClass?.kind === "block" && afterClass.priority >= 85);
          } else {
            // 非强调符号：相对各自帧基线有背景高亮（如 DevKit ❯ 的深色底）为 high，其余前景/装饰符号 low。
            high = before.bg !== baseBaseline || after.bg !== targetBaseline;
          }
        }
      }
      const entry: ReadableSpan = {
        order: candidateOrder,
        y,
        x: candidate.start,
        width: spanWidth,
        beforeCode: candidate.beforeCode,
        afterCode: candidate.afterCode,
        label,
      };
      candidateOrder += 1;
      if (high) {
        highCount += 1;
        includeRegion(entry);
        if (highKept.length < MAX_STYLE_CHANGES) highKept.push(entry);
      } else {
        lowCount += 1;
        if (lowPending.length < MAX_STYLE_CHANGES) lowPending.push(entry);
      }
    };

    const flush = (): void => {
      if (!span) return;
      consider(span);
      span = undefined;
    };

    let x = 0;
    while (x < cols) {
      // 目标字素单位：有目标字符格时以 lead（width>0）为起点并一次跳过整个字素；否则回退逐列、glyph 未知。
      // end 是该字素在目标帧中的完整显示右界（受 target.cols 约束），决定输出段宽、文本与游程分类；
      // compareEnd 是它与基线重叠、可做打包样式比较的右界（受 cols 约束）。
      // 例如 base 4 列扩到 target 6 列后，x=3 的 2 列宽字素 end=5 而 compareEnd=4：只比较重叠列 x=3 检测变化，
      // 但一旦判定变化，整段仍报告完整目标字素 width=2，不会截成 1 列或读取重叠区外的基线单元格。
      let end = x + 1;
      let compareEnd = x + 1;
      let glyph: string | undefined;
      if (row) {
        const cell = row[x];
        if (cell && cell.width > 0) {
          end = Math.min(targetCols, x + Math.max(1, cell.width));
          compareEnd = Math.min(cols, end);
          glyph = cell.text;
        }
      }
      let firstDiff = -1;
      for (let column = x; column < compareEnd; column += 1) {
        const before = basePacked[baseOffset + column]!;
        const after = targetPacked[targetOffset + column]!;
        if (visualAppearance(before) !== visualAppearance(after)) {
          firstDiff = column;
          break;
        }
      }
      if (firstDiff < 0) {
        flush();
        x = end;
        continue;
      }
      const beforeCode = basePacked[baseOffset + firstDiff]!;
      const afterCode = targetPacked[targetOffset + x]!;
      const beforeAppearance = visualAppearance(beforeCode);
      const afterAppearance = visualAppearance(afterCode);
      if (
        span &&
        span.end === x &&
        span.beforeAppearance === beforeAppearance &&
        span.afterAppearance === afterAppearance
      ) {
        // 相邻单位的前后外观对相同：合并为一个原始 span，累加目标 lead 字形。
        span.end = end;
        if (glyph === undefined) span.glyphKnown = false;
        else span.glyphs += glyph;
      } else {
        flush();
        span = {
          start: x,
          end,
          beforeCode,
          afterCode,
          beforeAppearance,
          afterAppearance,
          glyphs: glyph ?? "",
          glyphKnown: glyph !== undefined,
        };
      }
      x = end;
    }
    flush();
  }

  // 两档准入：high 已按 row-major 占位；剩余名额按 row-major 给 low，且 low 最多 MAX_LOW_SIGNAL_RUNS 条；
  // 只有被接纳的 low 计入 region。
  const remaining = MAX_STYLE_CHANGES - highKept.length;
  const admittedLow = remaining > 0 ? lowPending.slice(0, Math.min(remaining, MAX_LOW_SIGNAL_RUNS)) : [];
  for (const item of admittedLow) includeRegion(item);
  const truncated = highCount > MAX_STYLE_CHANGES || lowCount > admittedLow.length;
  const admitted = [...highKept, ...admittedLow].sort((left, right) => left.order - right.order);
  const changes: StyleChange[] = admitted.map((item) => ({
    y: item.y,
    x: item.x,
    width: item.width,
    ...(item.label ? { text: item.label } : {}),
    before: styleDescriptor(unpackVisualStyle(item.beforeCode), baseTheme),
    // 主题变化时 after 仍是相对旧主题 base.theme 的实际新有效色，而不是相对新主题的默认值。
    after: styleDescriptor(unpackVisualStyle(item.afterCode), baseTheme),
  }));
  const result: StyleGridDiff = { changes, truncated };
  if (maxX >= 0) result.region = { x: minX, y: minY, width: maxX - minX, height: maxY - minY + 1 };
  if (!themeEquals(baseTheme, targetTheme)) result.themeChanged = true;
  return result;
}
