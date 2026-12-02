# 测试夹具

[English](../TESTING.md) · [简体中文](TESTING.md)

`tuilens/testing` 是面向测试代码的子路径导出。它在 `SessionManager` API 之上提供接近 Playwright 的
`withTerminal` / `expect*` 写法、自动清理，以及失败时自动生成的自包含 HTML 证据报告。适用于
`node:test`、Vitest、Playwright Test 或任何能 await Promise 的运行器。

## node:test

在测试项目中把 TuiLens 安装为开发依赖。

```sh
npm install --save-dev tuilens
```

将以下内容保存为 `terminal.test.mjs`：

```js
import test from "node:test";
import { withTerminal } from "tuilens/testing";

test("Node evaluates an expression in the terminal", async () => {
  await withTerminal(
    { command: process.execPath, args: ["-i"], cols: 64, rows: 8 },
    async (app) => {
      await app.expectText("Welcome to Node.js");
      await app.type("6 * 7");
      await app.key("Enter");
      await app.expectText("42");
    }
  );
});
```

```sh
node --test terminal.test.mjs
```

`withTerminal(launchOptions, fn, harnessOptions?)` 启动会话、执行回调，并在 `finally` 中关闭会话，
无论回调成功还是抛出。回调收到断言句柄 `app` 和夹具持有的 `SessionManager`。

当回调抛出且 `htmlOnFailure` 不为 `false` 时，夹具会抓取失败时刻的画面（截图和快照，能取到时），
把单文件 HTML 报告写入 `artifactDir`，并以 `error.assertion.htmlReport` 携带报告路径重新抛出。
原始错误保留为 `cause`；已有的 `TuiLensAssertionError` 保留其 `expected`/`actual`/`artifact`/`screen`，
只追加 `htmlReport`。非断言错误会被包装为 `TuiLensAssertionError`，保留原始 `code` 与消息。
报告生成为尽力而为：若 HTML 文件无法写出，仍会抛出原始错误且不带 `htmlReport`。
把 `{ htmlOnFailure: false }` 作为第三个参数传入可完全跳过证据采集；此时若已是
`TuiLensAssertionError` 则原样抛出，否则包装并设置 `cause`。

## Vitest

```ts
import { expect, it } from "vitest";
import { withTerminal } from "tuilens/testing";

it("Node evaluates an expression in the terminal", async () => {
  await withTerminal(
    { command: process.execPath, args: ["-i"], cols: 64, rows: 8 },
    async (app) => {
      await app.expectText("Welcome to Node.js");
      await app.type("6 * 7");
      await app.key("Enter");
      await app.expectText("42");
    }
  );
});
```

## Playwright Test

```ts
import { test } from "@playwright/test";
import { withTerminal } from "tuilens/testing";

test("Node evaluates an expression in the terminal", async () => {
  await withTerminal(
    { command: process.execPath, args: ["-i"], cols: 64, rows: 8 },
    async (app) => {
      await app.expectText("Welcome to Node.js");
      await app.type("6 * 7");
      await app.key("Enter");
      await app.expectText("42");
    }
  );
});
```

Playwright Test 在这里只充当运行器；TuiLens 驱动真实终端，除非你指定需要浏览器的 renderer，
否则不会启动浏览器。

## 夹具

`createTestHarness(options?)` 独占一个 `SessionManager`，适合需要多个会话或跨调用保持状态的测试：

```ts
import { createTestHarness } from "tuilens/testing";

const harness = createTestHarness({
  artifactDir: "./artifacts",
  renderer: "headless",
  terminalProfile: "xterm-256color",
  htmlOnFailure: true,
});
try {
  await harness.withTerminal({ command: "my-tui" }, async (app) => {
    await app.expectText("Ready");
  });
} finally {
  await harness.dispose();
}
```

| 选项 | 默认值 | 用途 |
| --- | --- | --- |
| `artifactDir` | SessionManager 默认值 | HTML 证据报告与截图的目录。 |
| `renderer` | launch 默认值 | 应用到每次启动，除非 launch 参数另行覆盖。 |
| `terminalProfile` | launch 默认值 | 内置 preset 键/名称或 JSON profile 路径；应用到每次启动。 |
| `htmlOnFailure` | `true` | `withTerminal` 回调抛出时写出 HTML 证据报告。 |
| `engineFactory` | 真实引擎 | 自定义引擎工厂，便于在单测中注入假引擎。 |

夹具暴露：

| 成员 | 用途 |
| --- | --- |
| `manager` | 夹具持有的 `SessionManager`。 |
| `artifactDir` | 解析后的证据目录。 |
| `launch(options)` | 以夹具归属启动会话。 |
| `terminal(options)` | `launch` 并返回 `Terminal` 断言句柄。 |
| `withTerminal(options, fn)` | 启动、执行、失败时附加证据，始终关闭。 |
| `dispose()` | 关闭全部会话并释放浏览器资源。 |

## 断言

`Terminal` 句柄会在断言前等待画面稳定。默认超时 5000 ms。

| 方法 | 等待直到 |
| --- | --- |
| `expectText(text, options?)` | 文本出现在区域内。 |
| `expectNoText(text, options?)` | 在整个窗口期间文本都不出现。 |
| `expectSize(cols, rows)` | 字符格尺寸符合预期。 |
| `expectLink(uriOrText, options?)` | 视口中存在 URI 或可见文本匹配的 OSC 8 超链接。 |
| `expectClipboard(expected, options?)` | 会话虚拟剪贴板内容匹配字符串或 `RegExp`。 |
| `screen()` / `screenshot()` | 当前文本与光标状态 / 当前帧的 PNG。 |

`expectLink` 接受 URI 或可见文本字符串，或同时匹配两者的 `RegExp`。选项：`id`（要求链接 id 精确相等）、
`idIncludes`（要求链接 id 包含子串）、`region`（链接区域须相交）、`timeoutMs`。
返回匹配到的 `TerminalLink`（`uri`、`id?`、`text`、`region`）。

```ts
await app.expectLink("https://example.com/docs");
await app.expectLink(/example\.com/u, { id: "link-1", timeoutMs: 10_000 });
```

在 Windows 上，ConPTY 会用自己的格式改写 OSC 8 的 `id`（例如 `u-link-1%...`），原始 id 仍在其中；
其他平台原样透传。跨平台测试请用 `idIncludes`；`id` 保持精确匹配。

`expectClipboard` 接受字符串或 `RegExp`。选项：`selection`（剪贴板槽位，默认 `"c"`）与
`timeoutMs`。返回匹配到的 `ClipboardState`。该剪贴板是 OSC 52 会话级虚拟剪贴板，仅存在于会话内存；
TuiLens 不会读写宿主机系统剪贴板。

```ts
await app.key("y"); // 应用通过 OSC 52 复制
await app.expectClipboard("copied line");
await app.expectClipboard(/^v\d+\.\d+\.\d+$/u, { selection: "s" });
```

launch 参数 `clipboard: "off" | "write-only" | "read-write"` 控制 OSC 52 行为；默认 `write-only`
接受写入并忽略读取查询，因此 `expectClipboard` 可用，而应用无法把槽位内容读回。

## 边界与生命周期

- 一个夹具独占一个 `SessionManager`；用完后调用 `dispose()`。独立函数 `withTerminal` 每次调用都会
  创建并释放一个夹具。
- HTML 证据报告是单文件，内联 CSS、JavaScript 与截图，不请求远程资源。若终端输出包含敏感信息，
  发布前请先审查。
- 失败证据尽力而为：截图或快照无法采集时，仍会抛出原始错误。
