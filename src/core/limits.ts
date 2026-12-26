/** 单次 text/paste/raw 输入的字节上限；与协议层 256 KiB 字符上限共同约束输入体积。 */
export const MAX_INPUT_BYTES = 1_048_576;

/** 取证截图可能触发 Chromium 冷启动，给慢速 CI 运行器留出启动时间。 */
export const EVIDENCE_SCREENSHOT_TIMEOUT_MS = 15_000;
