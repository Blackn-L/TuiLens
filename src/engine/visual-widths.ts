import type { IDisposable, Terminal } from "@xterm/xterm";
import { TuiLensError } from "../core/errors.js";
import { ghosttyModule } from "./ghostty-vt.js";

interface UnicodeExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  ghostty_wasm_alloc(length: number): number;
  ghostty_wasm_free(pointer: number, length: number): void;
  ghostty_unicode_codepoint_width(codepoint: number): number;
  ghostty_unicode_grapheme_width(codepoints: number, length: number, width: number): number;
}

/**
 * Per-code-point value. Bits 0-1 hold the cell width, bits 2-6 the grapheme break class and bit 7 tells
 * whether a variation selector after it is valid. The page keeps one byte per code point that indexes
 * `values`, so the value must fit in a byte.
 */
export interface VisualWidths {
  /** Each entry starts a run of code points that share `values[index]`. */
  changes: [number, number][];
  /** Distinct values, one per run kind. */
  values: number[];
  /**
   * Break table for `breaks[state * 324 + previousClass * 18 + class]`: bit 0 is 1 when a grapheme break
   * separates the two classes, bits 1-3 hold the state that follows the pair.
   */
  breaks: number[];
}

const MAX_CODE_POINT = 0x10ffff;
const SCRATCH_SIZE = 64;
/** Offset of the width byte inside the scratch block, which holds 16 code points before it. */
const WIDTH_OUT = 60;

// libghostty-vt 的字素断行类别（uucode GraphemeBreakNoControl）。顺序即数值，页面按同样的数值使用。
const OTHER = 0;
const PREPEND = 1;
const REGIONAL_INDICATOR = 2;
const SPACING_MARK = 3;
const L = 4;
const V = 5;
const T = 6;
const LV = 7;
const LVT = 8;
const ZWJ = 9;
const ZWNJ = 10;
const EXTENDED_PICTOGRAPHIC = 11;
const EMOJI_MODIFIER_BASE = 12;
const EMOJI_MODIFIER = 13;
const ICB_EXTEND = 14;
const ICB_LINKER_EXTEND = 15;
const ICB_LINKER_OTHER = 16;
const ICB_CONSONANT = 17;
const CLASSES = 18;

/** One code point of every class; the probes below are built from them. */
const REPRESENTATIVES = [
  0x4e2d, 0x600, 0x1f1e8, 0x903, 0x1100, 0x1161, 0x11a8, 0xac00, 0xac01, 0x200d, 0x200c, 0x1f4bb, 0x1f44d, 0x1f3fd,
  0x301, 0x94d, 0x1cf5, 0x915,
];
const PROBE_PREFIXES: number[][] = [
  [],
  [REPRESENTATIVES[L]!],
  [REPRESENTATIVES[V]!],
  [REPRESENTATIVES[T]!],
  [REPRESENTATIVES[LV]!],
  [REPRESENTATIVES[LVT]!],
  [REPRESENTATIVES[EXTENDED_PICTOGRAPHIC]!],
  [REPRESENTATIVES[EMOJI_MODIFIER_BASE]!],
  [REPRESENTATIVES[REGIONAL_INDICATOR]!],
  [REPRESENTATIVES[ICB_LINKER_EXTEND]!],
  [REPRESENTATIVES[EXTENDED_PICTOGRAPHIC]!, REPRESENTATIVES[ZWJ]!],
  [REPRESENTATIVES[EXTENDED_PICTOGRAPHIC]!, REPRESENTATIVES[ICB_EXTEND]!],
  [REPRESENTATIVES[ICB_CONSONANT]!, REPRESENTATIVES[ICB_LINKER_EXTEND]!],
  [REPRESENTATIVES[PREPEND]!],
  [REPRESENTATIVES[ICB_CONSONANT]!, REPRESENTATIVES[ICB_LINKER_EXTEND]!, REPRESENTATIVES[ZWJ]!],
  [REPRESENTATIVES[EXTENDED_PICTOGRAPHIC]!, REPRESENTATIVES[ZWJ]!, REPRESENTATIVES[EXTENDED_PICTOGRAPHIC]!],
];
const PROBE_SUFFIXES: number[][] = [
  [REPRESENTATIVES[OTHER]!],
  [REPRESENTATIVES[L]!],
  [REPRESENTATIVES[V]!],
  [REPRESENTATIVES[T]!],
  [REPRESENTATIVES[LV]!],
  [REPRESENTATIVES[LVT]!],
  [REPRESENTATIVES[REGIONAL_INDICATOR]!],
  [REPRESENTATIVES[EXTENDED_PICTOGRAPHIC]!],
  [REPRESENTATIVES[EMOJI_MODIFIER]!],
  [REPRESENTATIVES[ICB_CONSONANT]!],
];
const PROBE_MIDDLES: [number[], number[]][] = [
  [[REPRESENTATIVES[EXTENDED_PICTOGRAPHIC]!, REPRESENTATIVES[ICB_EXTEND]!], [REPRESENTATIVES[EXTENDED_PICTOGRAPHIC]!]],
  [
    [REPRESENTATIVES[EXTENDED_PICTOGRAPHIC]!, REPRESENTATIVES[ICB_EXTEND]!],
    [REPRESENTATIVES[ZWJ]!, REPRESENTATIVES[EXTENDED_PICTOGRAPHIC]!],
  ],
  [[REPRESENTATIVES[ICB_CONSONANT]!, REPRESENTATIVES[ICB_LINKER_EXTEND]!], [REPRESENTATIVES[ICB_CONSONANT]!]],
  [
    [REPRESENTATIVES[ICB_CONSONANT]!, REPRESENTATIVES[ICB_LINKER_EXTEND]!, REPRESENTATIVES[ZWJ]!],
    [REPRESENTATIVES[ICB_CONSONANT]!],
  ],
];
const PROBES: { prefix: number[]; suffix: number[] }[] = [
  ...PROBE_PREFIXES.map((prefix) => ({ prefix, suffix: [] })),
  ...PROBE_SUFFIXES.map((suffix) => ({ prefix: [], suffix })),
  ...PROBE_MIDDLES.map(([prefix, suffix]) => ({ prefix, suffix })),
];
/** Probes that tell `OTHER` from every other class, so most code points need no further lookups. */
const FAST_PROBES = [1, 2, 7, 8, 9, 10, 16, 25];
/** States the break rule can be in: bit 0 `afterLinker`, bits 1-2 the base (default, pictograph, regional indicator). */
const STATES = 5;

const isInCBExtend = (cls: number): boolean => cls === ICB_EXTEND || cls === ZWJ;
const isLinker = (cls: number): boolean => cls === ICB_LINKER_EXTEND || cls === ICB_LINKER_OTHER;
const isExtend = (cls: number): boolean => cls === ZWNJ || cls === ICB_EXTEND || cls === ICB_LINKER_EXTEND;
const isPictographic = (cls: number): boolean => cls === EXTENDED_PICTOGRAPHIC || cls === EMOJI_MODIFIER_BASE;
const keepsPictograph = (cls: number): boolean =>
  isExtend(cls) ||
  cls === ZWJ ||
  cls === EXTENDED_PICTOGRAPHIC ||
  cls === EMOJI_MODIFIER_BASE ||
  cls === EMOJI_MODIFIER;

/**
 * The grapheme break rule libghostty-vt applies between two adjacent code points of a cell (UAX #29 GB6-GB13
 * with its emoji tailoring), as a byte: bit 0 is 1 for a break, bits 1-3 hold the next state.
 */
function computeBreak(previous: number, cls: number, state: number): number {
  const afterLinker = isLinker(previous) || ((state & 1) === 1 && isInCBExtend(previous));
  let base = (state >> 1) & 3;
  if (base === 2) {
    if (previous !== REGIONAL_INDICATOR || cls !== REGIONAL_INDICATOR) base = 0;
  } else if (base === 1 && !(keepsPictograph(previous) && keepsPictograph(cls))) {
    base = 0;
  }
  const pack = (brk: boolean): number =>
    (brk ? 1 : 0) | (((afterLinker && isInCBExtend(cls) ? 1 : 0) | (base << 1)) << 1);
  // GB6: L × (L | V | LV | LVT)
  if (previous === L && (cls === L || cls === V || cls === LV || cls === LVT)) return pack(false);
  // GB7: (LV | V) × (V | T)
  if ((previous === LV || previous === V) && (cls === V || cls === T)) return pack(false);
  // GB8: (LVT | T) × T
  if ((previous === LVT || previous === T) && cls === T) return pack(false);
  // GB9a: × SpacingMark; GB9b: Prepend ×
  if (cls === SPACING_MARK || previous === PREPEND) return pack(false);
  // GB9c: InCB=Linker InCB=Extend* × InCB=Consonant
  if (afterLinker && cls === ICB_CONSONANT) {
    base = 0;
    return pack(false);
  }
  // GB11: emoji ZWJ and modifier sequences
  if (isPictographic(previous)) {
    if (isExtend(cls) || cls === ZWJ || (previous === EMOJI_MODIFIER_BASE && cls === EMOJI_MODIFIER)) {
      base = 1;
      return pack(false);
    }
  } else if (base === 1) {
    if ((isExtend(previous) || previous === EMOJI_MODIFIER) && (isExtend(cls) || cls === ZWJ)) return pack(false);
    if (previous === ZWJ && isPictographic(cls)) {
      base = 0;
      return pack(false);
    }
    base = 0;
  }
  // GB12 and GB13: regional indicators pair up
  if (previous === REGIONAL_INDICATOR && cls === REGIONAL_INDICATOR) {
    if (base === 0) {
      base = 2;
      return pack(false);
    }
    base = 0;
    return pack(true);
  }
  // GB9: × (Extend | ZWJ); GB999: break everywhere else
  return pack(!(isExtend(cls) || cls === ZWJ));
}

/** Length of the first grapheme cluster of a class sequence under `computeBreak`. */
function clusterLength(classes: number[]): number {
  let state = 0;
  for (let index = 1; index < classes.length; index++) {
    const entry = computeBreak(classes[index - 1]!, classes[index]!, state);
    if (entry & 1) return index;
    state = entry >> 1;
  }
  return classes.length;
}

const yieldToLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

let cached: Promise<VisualWidths> | undefined;

/**
 * 首次创建视觉层时从随包的 libghostty-vt 导出每个码位的格宽、断行类别与变体基字符标志，
 * 并生成它的断行规则表。页面之间共享结果，无需向浏览器传输 WASM。
 */
export function visualWidths(): Promise<VisualWidths> {
  cached ??= buildVisualWidths().catch((error: unknown) => {
    cached = undefined;
    throw error;
  });
  return cached;
}

async function buildVisualWidths(): Promise<VisualWidths> {
  const api = new WebAssembly.Instance(ghosttyModule()).exports as UnicodeExports;
  const scratch = api.ghostty_wasm_alloc(SCRATCH_SIZE);
  if (!scratch) throw new TuiLensError("ENGINE_FAILED", "libghostty-vt 内存分配失败");
  try {
    let sequence = new Uint32Array(api.memory.buffer, scratch, 16);
    const widthOut = scratch + WIDTH_OUT;
    const widthAt = (): number => new Uint8Array(api.memory.buffer, widthOut, 1)[0]!;
    /** Length of the first grapheme cluster of `prefix + [codepoint] + suffix`, the way libghostty-vt segments it. */
    const probe = (index: number, codepoint: number): number => {
      if (sequence.buffer !== api.memory.buffer) sequence = new Uint32Array(api.memory.buffer, scratch, 16);
      const { prefix, suffix } = PROBES[index]!;
      for (let i = 0; i < prefix.length; i++) sequence[i] = prefix[i]!;
      sequence[prefix.length] = codepoint;
      for (let i = 0; i < suffix.length; i++) sequence[prefix.length + 1 + i] = suffix[i]!;
      return api.ghostty_unicode_grapheme_width(scratch, prefix.length + 1 + suffix.length, widthOut);
    };
    const classOf = (codepoint: number): number => REPRESENTATIVES.indexOf(codepoint);
    // 每个类别在全部探针下的簇长签名必须互不相同，否则无法从探针反推类别。
    const signatures = REPRESENTATIVES.map((_, cls) =>
      PROBES.map(({ prefix, suffix }) => clusterLength([...prefix.map(classOf), cls, ...suffix.map(classOf)])).join(",")
    );
    const signatureToClass = new Map(signatures.map((signature, cls) => [signature, cls]));
    if (signatureToClass.size !== CLASSES) throw new TuiLensError("ENGINE_FAILED", "libghostty-vt 断行类别无法区分");
    // 模型给出的签名必须与随包 libghostty-vt 对代表码位的实测一致，否则类别会整体错位。
    for (const [cls, representative] of REPRESENTATIVES.entries()) {
      if (PROBES.map((_, index) => probe(index, representative)).join(",") !== signatures[cls])
        throw new TuiLensError("ENGINE_FAILED", "libghostty-vt 的断行规则与页面模型不一致");
    }
    // 簇长不超过 6，按八进制把快速探针的簇长压成一个整数，避免为每个码位拼接字符串。
    const pack = (values: number[]): number => values.reduce((key, value) => key * 8 + value, 0);
    const fastKey = pack(FAST_PROBES.map((index) => Number(signatures[OTHER]!.split(",")[index])));
    if (
      signatures.some(
        (signature, cls) =>
          cls !== OTHER && pack(FAST_PROBES.map((index) => Number(signature.split(",")[index]))) === fastKey
      )
    )
      throw new TuiLensError("ENGINE_FAILED", "libghostty-vt 断行类别无法区分");

    const table = new Uint8Array(MAX_CODE_POINT + 1);
    for (let cp = 0; cp <= MAX_CODE_POINT; cp++) {
      const raw = api.ghostty_unicode_codepoint_width(cp);
      // 孤立代理项到达终端时已是 U+FFFD，占一格；Latin-1 可打印字符不查表。
      let width: number;
      if (cp <= 0xff || (cp >= 0xd800 && cp <= 0xdfff)) width = 1;
      else if (raw === 0 || raw === 1 || raw === 2) width = raw;
      else
        throw new TuiLensError(
          "ENGINE_FAILED",
          `libghostty-vt 返回了非法格宽 ${raw}（U+${cp.toString(16).toUpperCase()}）`
        );
      let cls = OTHER;
      let key = 0;
      for (const index of FAST_PROBES) key = key * 8 + probe(index, cp);
      if (key !== fastKey) {
        const found = signatureToClass.get(PROBES.map((_, index) => probe(index, cp)).join(","));
        if (found === undefined)
          throw new TuiLensError("ENGINE_FAILED", `libghostty-vt 断行类别未知（U+${cp.toString(16).toUpperCase()}）`);
        cls = found;
      }
      // 变体选择符只对 emoji 变体基字符生效：VS16 把窄基字符扩宽，VS15 把宽基字符收窄。
      let variation = 0;
      if (width === 1 || width === 2) {
        if (sequence.buffer !== api.memory.buffer) sequence = new Uint32Array(api.memory.buffer, scratch, 16);
        sequence[0] = cp;
        sequence[1] = width === 1 ? 0xfe0f : 0xfe0e;
        api.ghostty_unicode_grapheme_width(scratch, 2, widthOut);
        if (widthAt() === (width === 1 ? 2 : 1)) variation = 1;
      }
      table[cp] = width | (cls << 2) | (variation << 7);
      if ((cp & 0xffff) === 0xffff) await yieldToLoop();
    }
    const values: number[] = [];
    const indexes = new Map<number, number>();
    const changes: VisualWidths["changes"] = [];
    let previous = -1;
    for (let cp = 0; cp <= MAX_CODE_POINT; cp++) {
      const value = table[cp]!;
      if (value === previous) continue;
      previous = value;
      let index = indexes.get(value);
      if (index === undefined) {
        index = values.length;
        values.push(value);
        indexes.set(value, index);
      }
      changes.push([cp, index]);
    }
    const breaks: number[] = [];
    for (let state = 0; state < STATES; state++)
      for (let first = 0; first < CLASSES; first++)
        for (let second = 0; second < CLASSES; second++) breaks.push(computeBreak(first, second, state));
    return { changes, values, breaks };
  } finally {
    api.ghostty_wasm_free(scratch, SCRATCH_SIZE);
  }
}

/** xterm 6 的公开 parser API 没有 PRINT hook，限制内部接口的使用范围。 */
interface PrintCore {
  _inputHandler: {
    print(data: Uint32Array, start: number, end: number): void;
    _parser: { precedingJoinState: number };
    _stringDecoder: { decode(input: string, target: Uint32Array): number };
    _coreService: { decPrivateModes: { wraparound: boolean }; modes: { insertMode: boolean } };
    eraseInLine(params: { params: number[] }, respectProtect?: boolean): boolean;
    eraseInDisplay(params: { params: number[] }, respectProtect?: boolean): boolean;
    insertChars(params: { params: number[] }): boolean;
    reverseIndex(): boolean;
    saveCursor(): boolean;
    restoreCursor(): boolean;
    _activeBuffer: {
      x: number;
      y: number;
      ybase: number;
      lines: {
        length: number;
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
    const parser = input._parser;
    const { changes, values, breaks } = config;
    const ids = new Uint8Array(0x110000);
    for (const [index, [start, value]] of changes.entries()) ids.fill(value, start, changes[index + 1]?.[0]);
    const properties = (cp: number): number => values[ids[cp]!] ?? 0;

    // xterm 只读 charProperties 返回值的低三位（合并位与两格宽度），其余位是页面自用的字素状态。
    const JOIN = 1;
    const WIDTH = 6;
    const CLASS = 31 << 3;
    const STATE = 7 << 8;
    const VS_BASE = 1 << 11;
    const VALID = 1 << 12;
    const PREPEND = 1;
    const REPLACEMENT = Uint32Array.of(0xfffd);
    const REPEAT = new Uint32Array(4096);

    const wcwidth = (cp: number) => (properties(cp) & 3) as 0 | 1 | 2;
    const charProperties = (cp: number, preceding: number): number => {
      const props = properties(cp);
      const width = props & 3;
      const cls = (props >> 2) & 31;
      const variation = props & 0x80 ? VS_BASE : 0;
      const base = VALID | (cls << 3) | variation | (width << 1);
      // Latin-1 可打印字符总是写入新格。
      if (!preceding || cp <= 0xff) return base;
      const entry = breaks[((preceding & STATE) >> 8) * 324 + ((preceding & CLASS) >> 3) * 18 + cls]!;
      if (entry & 1) return base;
      const next = VALID | (cls << 3) | ((entry >> 1) << 8) | variation;
      if (cp === 0xfe0f || cp === 0xfe0e) {
        // 变体选择符只对 emoji 变体基字符生效，其余直接丢弃，所在格与状态都不变。
        if (!(preceding & VS_BASE)) return (preceding & ~WIDTH & ~JOIN) | (width << 1);
        return next | ((cp === 0xfe0f ? 2 : 1) << 1) | JOIN;
      }
      // 自身占宽的后随字符把整格扩到两格，零宽字符与 Prepend 保持原宽。
      const joined = width === 0 || cls === PREPEND ? (preceding & WIDTH) >> 1 : 2;
      return next | (joined << 1) | JOIN;
    };
    terminal.unicode.register({ version: "ghostty", wcwidth, charProperties });
    terminal.unicode.activeVersion = "ghostty";

    // xterm 的字符串解码器会直接丢弃 U+FEFF，Ghostty 却会把它留在格内并影响后续合并。
    // 换成一个保留 U+FEFF 的同构实现；相邻的两个高代理项里，后一个要等它自己的下一个码元，
    // 与无头核心对块尾高代理项的处理一致。
    let interim = 0;
    input._stringDecoder.decode = (data: string, target: Uint32Array): number => {
      const length = data.length;
      if (!length) return 0;
      let size = 0;
      let start = 0;
      if (interim) {
        const second = data.charCodeAt(start++);
        if (second >= 0xdc00 && second <= 0xdfff)
          target[size++] = (interim - 0xd800) * 0x400 + second - 0xdc00 + 0x10000;
        else {
          target[size++] = interim;
          if (second >= 0xd800 && second <= 0xdbff) start--;
          else target[size++] = second;
        }
        interim = 0;
      }
      for (let i = start; i < length; ++i) {
        const code = data.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          if (++i >= length) {
            interim = code;
            return size;
          }
          const second = data.charCodeAt(i);
          if (second >= 0xdc00 && second <= 0xdfff)
            target[size++] = (code - 0xd800) * 0x400 + second - 0xdc00 + 0x10000;
          else {
            target[size++] = code;
            if (second >= 0xd800 && second <= 0xdbff) {
              i--;
              continue;
            }
            target[size++] = second;
          }
          continue;
        }
        target[size++] = code;
      }
      return size;
    };

    /** Text of the cell libghostty-vt would extend, as xterm stores it. */
    const previousChars = (): string => {
      const buffer = input._activeBuffer;
      const cols = terminal.cols;
      const line = buffer.lines.get(buffer.ybase + buffer.y);
      let x = buffer.x;
      // 待换行时光标在末列之后；DECAWM 关闭且末列已有内容时，被扩展的是光标下的格。
      if (x >= cols) x = cols - 1;
      else if (x === cols - 1 && !input._coreService.decPrivateModes.wraparound && line.getString(x) !== "") {
        if (line.getWidth(x) !== 0) return line.getString(x);
      } else if (x > 0) x--;
      else return "";
      // 只有完整落在光标左侧的字符格才能交给 print 合并。
      if (line.getWidth(x) === 2) return "";
      if (line.getWidth(x) === 0) {
        x--;
        if (x < 0 || line.getWidth(x) !== 2) return "";
      }
      return line.getString(x);
    };
    /** Text of the cell the last print wrote, which is always the one before the cursor. */
    const printedChars = (): string => {
      const buffer = input._activeBuffer;
      if (!buffer.x) return "";
      const line = buffer.lines.get(buffer.ybase + buffer.y);
      let x = buffer.x - 1;
      if (line.getWidth(x) === 0) {
        x--;
        if (x < 0 || line.getWidth(x) !== 2) return "";
      }
      return line.getString(x);
    };
    /** REP repeats the last code point that started a cell; joined and dropped code points leave it alone. */
    let lastPrinted: number | undefined;
    const print = input.print.bind(input);
    const printBatch = (data: Uint32Array, start: number, end: number): void => {
      const before = parser.precedingJoinState;
      print(data, start, end);
      const cp = data[end - 1]!;
      if (!wcwidth(cp)) return;
      if (printedChars() === String.fromCodePoint(cp)) {
        lastPrinted = cp;
        return;
      }
      // 末位合并进了前一格（或被字符集改写）：按打印前的状态重放这一段，找出最后一个开启新格的码位。
      let state = before;
      for (let i = start; i < end; i++) {
        const info = charProperties(data[i]!, state);
        if (!(info & JOIN) && wcwidth(data[i]!)) lastPrinted = data[i]!;
        state = info;
      }
    };
    const printRun = (data: Uint32Array, start: number, end: number): void => {
      const buffer = input._activeBuffer;
      const wraparound = input._coreService.decPrivateModes.wraparound;
      const margin = wraparound ? Infinity : terminal.cols - 1;
      // 只处理 VT 解析后的正文。InputHandler.print 即使得到 0 宽也会对非 join 字符
      // 执行 x++，所以在调用原生 print 之前跳过孤立零宽字符，其余内容仍成段写入。
      for (let i = start; i < end; i++) {
        const cp = data[i]!;
        if (cp >= 0xd800 && cp <= 0xdfff) {
          // 终端收到的是 U+FFFD，页面也必须占一格并显示同一字符。
          if (start < i) printBatch(data, start, i);
          printBatch(REPLACEMENT, 0, 1);
          start = i + 1;
          continue;
        }
        const width = wcwidth(cp);
        if (wraparound && input._coreService.modes.insertMode) {
          // 插入模式下逐个写入：放不进末列的宽字会折到下一行，Ghostty 不会在新行上再做插入。
          if (start < i) printBatch(data, start, i);
          const joins = (charProperties(cp, parser.precedingJoinState) & JOIN) !== 0;
          if (!width && !joins) {
            start = i + 1;
            continue;
          }
          if (cp === 0xfe0e && joins && (parser.precedingJoinState & WIDTH) === 4) {
            // xterm 缩窄时只改首格，需收回光标并清掉续格。
            print(data, i, i + 1);
            buffer.lines.get(buffer.ybase + buffer.y).setCellFromCodepoint(--buffer.x, 0, 1, input._curAttrData);
            start = i + 1;
            continue;
          }
          const wraps = width === 2 && !joins && buffer.x === terminal.cols - 1;
          if (wraps) input._coreService.modes.insertMode = false;
          printBatch(data, i, i + 1);
          if (wraps) input._coreService.modes.insertMode = true;
          start = i + 1;
          continue;
        }
        // DECAWM 关闭时按每个码位最多两格估算，到达末列前仍批量写入。
        if (width && (margin === Infinity || buffer.x + 2 * (i - start) < margin)) continue;
        if (start < i) printBatch(data, start, i);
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
          if (width === 1) printBatch(data, i, i + 1);
          else lastPrinted = cp;
          continue;
        }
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
      if (start < end) printBatch(data, start, end);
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
    // 待换行时 xterm 把光标放在末列之后。Ghostty 执行 EL1/EL2/ED1/ED2 会取消待换行，
    // 执行 RI 则保留它；xterm 两者都把光标夹回末列。选择性擦除（DECSEL/DECSED）的参数 0
    // 在 Ghostty 里同样按末列处理，普通 EL0/ED0 则被无头核心整个丢弃。
    const settleErase = (params: { params: number[] }, respectProtect: boolean | undefined): boolean => {
      const buffer = input._activeBuffer;
      if (buffer.x < terminal.cols) return false;
      if (respectProtect && params.params[0] === 0) buffer.x = terminal.cols - 1;
      return true;
    };
    const eraseLine = input.eraseInLine.bind(input);
    input.eraseInLine = (params, respectProtect) => {
      const pending = settleErase(params, respectProtect);
      const result = eraseLine(params, respectProtect);
      if (pending && (params.params[0] === 1 || params.params[0] === 2)) input._activeBuffer.x = terminal.cols - 1;
      return result;
    };
    const eraseDisplay = input.eraseInDisplay.bind(input);
    input.eraseInDisplay = (params, respectProtect) => {
      const pending = settleErase(params, respectProtect);
      const result = eraseDisplay(params, respectProtect);
      if (pending && (params.params[0] === 1 || params.params[0] === 2)) input._activeBuffer.x = terminal.cols - 1;
      return result;
    };
    const reverseIndex = input.reverseIndex.bind(input);
    input.reverseIndex = () => {
      const pending = input._activeBuffer.x >= terminal.cols;
      const result = reverseIndex();
      if (pending) input._activeBuffer.x = terminal.cols;
      return result;
    };
    // 光标停在宽字续格上插入字符时，xterm 只清掉首格，续格会被右移成没有首格的孤立续格；
    // Ghostty 把整个宽字擦掉。
    const insertChars = input.insertChars.bind(input);
    input.insertChars = (params) => {
      const buffer = input._activeBuffer;
      const x = Math.min(buffer.x, terminal.cols - 1);
      const line = buffer.lines.get(buffer.ybase + buffer.y);
      const onTail = x > 0 && line.getWidth(x) === 0 && line.getWidth(x - 1) === 2;
      const result = insertChars(params);
      if (onTail) {
        const orphan = x + (params.params[0] || 1);
        const row = buffer.lines.get(buffer.ybase + buffer.y);
        if (orphan < terminal.cols && row.getWidth(orphan) === 0 && row.getWidth(orphan - 1) !== 2)
          row.setCellFromCodepoint(orphan, 0, 1, input._curAttrData);
      }
      return result;
    };
    // DECSC 记住的是视口内的行号，Ghostty 的 DECRC 也按视口行恢复；xterm 记住绝对行，
    // 两次操作之间发生滚动（回滚区增长）时就会差出滚动的行数。
    const savedRows = new Map<object, number>();
    const saveCursor = input.saveCursor.bind(input);
    input.saveCursor = () => {
      const buffer = input._activeBuffer;
      savedRows.set(buffer, buffer.y);
      return saveCursor();
    };
    const restoreCursor = input.restoreCursor.bind(input);
    input.restoreCursor = () => {
      const buffer = input._activeBuffer;
      const row = savedRows.get(buffer);
      const result = restoreCursor();
      if (row !== undefined) buffer.y = Math.min(row, terminal.rows - 1);
      return result;
    };
    const listeners: IDisposable[] = [
      terminal.onResize(({ cols }) => {
        // REP 在调用 PRINT 前要读取前一字符的宽度。等到 PRINT 才按重排后的位置恢复。
        resized = true;
        // 缩窄后 xterm 可能把宽字的首格留在末列，Ghostty 不会留下这种半个字符。
        const buffer = input._activeBuffer;
        const erased = (input._curAttrData as { clone(): { bgColorMode: number; bgColor: number } }).clone();
        erased.bgColorMode = 0;
        erased.bgColor = 0;
        for (let row = 0; row < buffer.lines.length; row++) {
          const line = buffer.lines.get(row);
          if (line.getWidth(cols - 1) === 2) line.setCellFromCodepoint(cols - 1, 0, 1, erased);
        }
      }),
      // RIS 清空终端记住的重复字符。
      terminal.parser.registerEscHandler({ final: "c" }, () => {
        lastPrinted = undefined;
        return false;
      }),
      // DECSTR 复位当前屏保存的光标，页面记住的行号也要跟着清掉。
      terminal.parser.registerCsiHandler({ intermediates: "!", final: "p" }, () => {
        savedRows.delete(input._activeBuffer);
        return false;
      }),
      // Ghostty 的 REP：无参数重复一次，一个参数按其值重复（0 也算一次），更多参数直接忽略。
      // xterm 的参数对象区分不了尾随的空参数，`CSI 1; b` 这类写法因此也被忽略。
      terminal.parser.registerCsiHandler({ final: "b" }, (params) => {
        const count = params[0];
        if (params.length > 1 || typeof count !== "number" || lastPrinted === undefined) return true;
        REPEAT.fill(lastPrinted);
        let remaining = Math.min(Math.max(count, 1), 65535);
        while (remaining > 0) {
          const chunk = Math.min(remaining, REPEAT.length);
          input.print(REPEAT, 0, chunk);
          remaining -= chunk;
        }
        return true;
      }),
    ];
    return {
      dispose: () => {
        for (const listener of listeners) listener.dispose();
      },
    };
  };
}
