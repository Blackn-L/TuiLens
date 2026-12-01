# Testing fixtures

[English](TESTING.md) · [简体中文](zh-CN/TESTING.md)

`tuilens/testing` is a subpath export for test code. On top of the `SessionManager` API it provides a
Playwright-style `withTerminal` / `expect*` flow, automatic cleanup, and a self-contained HTML evidence
report on failure. It works with `node:test`, Vitest, Playwright Test or any runner that awaits promises.

## node:test

Install TuiLens as a development dependency of the test project.

```sh
npm install --save-dev tuilens
```

Save the following as `terminal.test.mjs`:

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

`withTerminal(launchOptions, fn, harnessOptions?)` launches the session, runs the callback, and closes the
session in `finally` whether the callback passes or throws. The callback receives the assertion handle
`app` and the harness's `SessionManager`.

When the callback throws and `htmlOnFailure` is not `false`, the harness captures the failing frame
(screenshot and snapshot when available), writes a single-file HTML report into `artifactDir`, and
rethrows with the report path at `error.assertion.htmlReport`. The original error is kept as `cause`;
an existing `TuiLensAssertionError` keeps its `expected`/`actual`/`artifact`/`screen` and only gains
`htmlReport`. Non-assertion errors are wrapped in a `TuiLensAssertionError` with their original `code`
and message. Report rendering is best-effort: if the HTML file cannot be written, the original error is
still thrown without `htmlReport`. Pass `{ htmlOnFailure: false }` as the third argument to skip
evidence capture entirely; the error is then rethrown as-is if it is already a `TuiLensAssertionError`,
otherwise wrapped with `cause` set.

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

Playwright Test only acts as the runner here; TuiLens drives the real terminal and no browser is launched
unless you request a renderer that needs one.

## Harness

`createTestHarness(options?)` owns one `SessionManager` and is useful when a test needs more than one
session or keeps state across calls:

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

| Option | Default | Purpose |
| --- | --- | --- |
| `artifactDir` | SessionManager default | Directory for HTML evidence reports and screenshots. |
| `renderer` | launch default | Applied to every launch unless the launch options override it. |
| `terminalProfile` | launch default | Built-in preset key/name or JSON profile path; applied to every launch. |
| `htmlOnFailure` | `true` | Write an HTML evidence report when a `withTerminal` callback throws. |
| `engineFactory` | real engines | Custom engine factory for injecting fakes in unit tests. |

The harness exposes:

| Member | Purpose |
| --- | --- |
| `manager` | The owned `SessionManager`. |
| `artifactDir` | Resolved evidence directory. |
| `launch(options)` | Launch a session under the harness owner. |
| `terminal(options)` | `launch` plus a `Terminal` assertion handle. |
| `withTerminal(options, fn)` | Launch, run, attach evidence on failure, always close. |
| `dispose()` | Close every session and release browser resources. |

## Assertions

The `Terminal` handle waits for the screen to settle before asserting. Default timeout is 5000 ms.

| Method | Waits until |
| --- | --- |
| `expectText(text, options?)` | The text appears in the region. |
| `expectNoText(text, options?)` | The text does not appear during the whole window. |
| `expectSize(cols, rows)` | The grid has the given size. |
| `expectLink(uriOrText, options?)` | An OSC 8 hyperlink with the given URI or visible text exists in the viewport. |
| `expectClipboard(expected, options?)` | The session's virtual clipboard content matches the string or `RegExp`. |
| `screen()` / `screenshot()` | Current text and cursor state / a PNG of the current frame. |

`expectLink` accepts a URI or visible text string, or a `RegExp` matched against both. Options:
`id` (also require an exact link id), `idIncludes` (require the link id to contain a substring),
`region` (the link region must intersect), `timeoutMs`.
It returns the matched `TerminalLink` (`uri`, `id?`, `text`, `region`).

```ts
await app.expectLink("https://example.com/docs");
await app.expectLink(/example\.com/u, { id: "link-1", timeoutMs: 10_000 });
```

On Windows, ConPTY rewrites OSC 8 ids with its own format (for example `u-link-1%...`) while keeping the
original id inside. Use `idIncludes` for cross-platform tests; `id` stays an exact match.

`expectClipboard` accepts a string or `RegExp`. Options: `selection` (clipboard slot, default `"c"`) and
`timeoutMs`. It returns the matched `ClipboardState`. The clipboard is the OSC 52 virtual clipboard held in
session memory; TuiLens never reads or writes the host system clipboard.

```ts
await app.key("y"); // the app copies through OSC 52
await app.expectClipboard("copied line");
await app.expectClipboard(/^v\d+\.\d+\.\d+$/u, { selection: "s" });
```

The launch option `clipboard: "off" | "write-only" | "read-write"` controls OSC 52 handling; the default
`write-only` accepts writes and ignores read queries, so `expectClipboard` works without letting the
application read the slot back.

## Bounds and lifecycle

- One harness owns one `SessionManager`; call `dispose()` when finished. `withTerminal` (the standalone
  function) creates and disposes a harness per call.
- The HTML evidence report is a single file with inline CSS, JavaScript and screenshots; it never
  requests remote resources. Review it before publishing if the terminal output contains secrets.
- Failure evidence is best-effort: if the screenshot or snapshot cannot be captured, the original error is
  still rethrown.
