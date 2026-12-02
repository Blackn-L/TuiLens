/**
 * 共享的默认终端调色板。asciicast 导出、离线报告和引擎初始主题必须使用同一份常量，
 * 否则外部播放器会出现偏色。
 *
 * 注意：`initializeBrowserRuntime()` 会被整体序列化注入浏览器执行，不能直接引用本模块；
 * `RuntimeOptions.theme` 负责把这份常量透传进页面。
 */
export const DEFAULT_TERMINAL_THEME = Object.freeze({
  foreground: "#d4d4d4",
  background: "#101114",
  palette: Object.freeze([
    "#000000",
    "#cd0000",
    "#00cd00",
    "#cdcd00",
    "#0000ee",
    "#cd00cd",
    "#00cdcd",
    "#e5e5e5",
    "#7f7f7f",
    "#ff0000",
    "#00ff00",
    "#ffff00",
    "#5c5cff",
    "#ff00ff",
    "#00ffff",
    "#ffffff",
  ]),
});

export type DefaultTerminalTheme = typeof DEFAULT_TERMINAL_THEME;
