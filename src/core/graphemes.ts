/** 逐字输入按完整字素拆分；禁止按 UTF-16 code unit 拆断中文或 Emoji。 */
const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });

export function splitGraphemes(text: string): string[] {
  return Array.from(segmenter.segment(text), (segment) => segment.segment);
}
