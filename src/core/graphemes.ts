/** 逐字输入按完整字素拆分；禁止按 UTF-16 code unit 拆断中文或 Emoji。 */
const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });

export function splitGraphemes(text: string): string[] {
  return Array.from(segmenter.segment(text), (segment) => segment.segment);
}

/** start 已位于码点边界。按 UTF-16 下标截取，若 end 拆开代理对，则整对留给下一段。 */
export function sliceUtf16(text: string, start: number, end: number): string {
  const last = text.codePointAt(end - 1);
  return text.slice(start, last !== undefined && last > 0xffff ? end - 1 : end);
}
