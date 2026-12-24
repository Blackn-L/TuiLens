/**
 * 终端 OSC 颜色与调色板索引解析，行为与已安装的 `@xterm/xterm 6.0.0` 一致。
 * `engine/browser-runtime.ts` 会被整体序列化注入浏览器页面，不能 import 本模块；
 * 两处实现必须保持同步（tests/terminal-colors.test.ts 覆盖共同的行为表）。
 */

/** 解析 xterm 支持的 `#RGB`/`#RRGGBB`/`#RRRGGGBBB`/`#RRRRGGGGBBBB` 与等宽 `rgb:r/g/b`，返回小写 `#rrggbb`。 */
export function parseTerminalColor(value: string): string | undefined {
  if (!value) return undefined;
  let low = value.toLowerCase();
  if (low.startsWith("rgb:")) {
    const parts = low.slice(4).split("/");
    if (parts.length !== 3) return undefined;
    const [red, green, blue] = parts as [string, string, string];
    const width = red.length;
    if (width < 1 || width > 4 || green.length !== width || blue.length !== width) return undefined;
    if (!/^[0-9a-f]+$/u.test(red) || !/^[0-9a-f]+$/u.test(green) || !/^[0-9a-f]+$/u.test(blue)) return undefined;
    const base = width === 1 ? 15 : width === 2 ? 255 : width === 3 ? 4095 : 65535;
    const channel = (part: string): string =>
      Math.round((Number.parseInt(part, 16) / base) * 255)
        .toString(16)
        .padStart(2, "0");
    return `#${channel(red)}${channel(green)}${channel(blue)}`;
  }
  if (low.startsWith("#")) {
    low = low.slice(1);
    if (!/^[0-9a-f]+$/u.test(low) || (low.length !== 3 && low.length !== 6 && low.length !== 9 && low.length !== 12)) {
      return undefined;
    }
    // xterm 按每通道位宽取色：4 位/通道左移 4，12/16 位/通道截断到高 8 位（不是重复 nibble）。
    const width = low.length / 3;
    let result = "#";
    for (let index = 0; index < 3; index += 1) {
      const channel = Number.parseInt(low.slice(width * index, width * index + width), 16);
      const value8 = width === 1 ? channel << 4 : width === 2 ? channel : width === 3 ? channel >> 4 : channel >> 8;
      result += value8.toString(16).padStart(2, "0");
    }
    return result;
  }
  return undefined;
}

/** xterm OSC 4/104 的调色板槽索引：仅纯 ASCII 数字且位于 0–255（允许前导零，不接受空白/符号/小数/十六进制前缀）。 */
export function parseOscColorIndex(raw: string): number | undefined {
  if (!/^\d+$/u.test(raw)) return undefined;
  const index = Number.parseInt(raw, 10);
  return index >= 0 && index < 256 ? index : undefined;
}
