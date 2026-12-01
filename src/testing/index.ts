/**
 * `tuilens/testing` 子路径导出：面向测试代码的夹具与断言层。
 *
 * 与主入口的底层 `SessionManager` API 相比，这里提供接近 Playwright 的
 * `withTerminal` / `expect*` 写法，并在失败时自动产出单文件 HTML 证据。
 */
export {
  Terminal,
  attach,
  terminal,
  TuiLensAssertionError,
} from "./assertions.js";
export type {
  ExpectClipboardOptions,
  ExpectLinkOptions,
  ExpectOptions,
  ScreenSnapshot,
} from "./assertions.js";
export {
  createTestHarness,
  withTerminal,
} from "./harness.js";
export type {
  HtmlReportAttachment,
  TestHarness,
  TestHarnessOptions,
} from "./harness.js";
export { escapeXml, failureOf, renderJunit } from "./junit.js";
export type { JunitCase, JunitSuite } from "./junit.js";
