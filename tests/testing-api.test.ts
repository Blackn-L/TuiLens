import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "../src/session/manager.js";
import { createTestHarness, withTerminal } from "../src/testing/harness.js";
import { terminal, TuiLensAssertionError } from "../src/testing/assertions.js";
import { escapeXml, failureOf, renderJunit } from "../src/testing/junit.js";

const fixture = [
  "-e",
  String.raw`
process.stdin.setRawMode(true);
process.stdout.write("\x1b[2J\x1b[HREADY\r\nOK   OUTSIDE\r\n\x1b[1mBOLD_STATE\x1b[0m\r\n");
process.stdin.on("data", (chunk) => {
  const text = chunk.toString();
  if (text.includes("E")) process.stdout.write("\x1b[3;1HERROR_STATE");
  if (text.includes("Q")) process.exit(0);
});
process.stdin.resume();
`,
];

test("断言句柄提供可读期望与实际，并附失败截图", { timeout: 60_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-assert-"));
  const manager = new SessionManager({ artifactDir: directory });
  try {
    const tui = await terminal(manager, { command: process.execPath, args: fixture, cols: 40, rows: 8 });
    await tui.expectText("READY");
    await tui.expectSize(40, 8);
    await tui.expectNoText("ERROR_STATE");
    await tui.expectNoText("OUTSIDE", { region: { x: 0, y: 1, width: 3, height: 1 }, timeoutMs: 2000 });
    await tui.expectNoText("BOLD_STATE", { style: { bold: false }, timeoutMs: 2000 });
    await assert.rejects(
      tui.expectNoText("BOLD_STATE", { style: { bold: true }, timeoutMs: 2000 }),
      (error: unknown) => error instanceof TuiLensAssertionError && error.code === "EXPECT_NO_TEXT_FAILED"
    );
    const screen = await tui.screen();
    assert.equal(screen.rows, 8);
    assert.match(screen.text, /READY/u);
    assert.ok(await tui.screenshot());

    await assert.rejects(tui.expectText("NEVER_THERE", { timeoutMs: 300 }), (error: unknown) => {
      assert.ok(error instanceof TuiLensAssertionError);
      assert.equal(error.code, "EXPECT_TEXT_FAILED");
      assert.match(error.assertion.expected, /NEVER_THERE/u);
      assert.match(error.assertion.actual, /not found/u);
      // 失败证据必须真实存在，而不是只写一个路径。
      assert.ok(error.assertion.artifact);
      assert.match(error.assertion.screen ?? "", /READY/u);
      return true;
    });

    // 否定断言必须等满窗口：刚发出输入时 ERROR 还没渲染，不能立刻判定通过。
    await tui.type("E");
    await assert.rejects(
      tui.expectNoText("ERROR_STATE", { timeoutMs: 2000 }),
      (error: unknown) => error instanceof TuiLensAssertionError && error.code === "EXPECT_NO_TEXT_FAILED"
    );
    await tui.key("Q");
  } finally {
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("JUnit 输出转义 XML 并去掉非法控制字符", () => {
  assert.equal(escapeXml("a<b>&\"'"), "a&lt;b&gt;&amp;&quot;&apos;");
  // ESC 等控制字符会让解析器拒绝整份报告。
  assert.equal(escapeXml("a\u001b[31mb\u0001"), "a[31mb");
  const xml = renderJunit([
    {
      name: "suite&1",
      cases: [
        { name: "passes", timeMs: 12, output: "screenshot: <path>" },
        {
          name: "fails",
          timeMs: 34,
          failure: { message: "期望 <READY>", type: "TuiLensAssertionError", details: "expected: A\nactual:   B" },
        },
        { name: "skips", timeMs: 0, skipped: { message: "not on this platform" } },
      ],
    },
  ]);
  assert.match(xml, /<testsuites name="tuilens" tests="3" failures="1" skipped="1"/u);
  assert.match(xml, /<testsuite name="suite&amp;1"/u);
  assert.match(xml, /<failure message="期望 &lt;READY&gt;"/u);
  assert.match(xml, /<skipped message="not on this platform"\/>/u);
  assert.match(xml, /<system-out>screenshot: &lt;path&gt;<\/system-out>/u);
  assert.ok(xml.endsWith("</testsuites>\n"));
});

test("失败信息包含期望、实际与截图路径", () => {
  const error = new TuiLensAssertionError("EXPECT_TEXT_FAILED", "未找到", {
    expected: "READY",
    actual: "未找到",
    artifact: "/tmp/a.png",
    screen: "line1\nline2",
  });
  const failure = failureOf(error);
  assert.equal(failure.type, "TuiLensAssertionError");
  assert.match(failure.details ?? "", /expected: READY/u);
  assert.match(failure.details ?? "", /screenshot: \/tmp\/a\.png/u);
  assert.match(failure.details ?? "", /screen:\nline1/u);
  assert.equal(failureOf("plain").message, "plain");
});

test("withTerminal 成功时释放会话，失败时自动产出单文件 HTML 报告", { timeout: 60_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-harness-"));
  try {
    // 成功路径：回调返回值原样透传，finally 中关闭会话。
    const value = await withTerminal(
      { command: process.execPath, args: fixture, cols: 40, rows: 8 },
      async (app, manager) => {
        await app.expectText("READY");
        assert.equal(manager.list().length, 1);
        return "done";
      },
      { artifactDir: directory }
    );
    assert.equal(value, "done");

    // 失败路径：普通 Error 也被包装为携带 htmlReport 的断言错误，原 message 保留。
    let failure: unknown;
    try {
      await withTerminal(
        { command: process.execPath, args: fixture, cols: 40, rows: 8 },
        async (app) => {
          await app.expectText("READY");
          throw new Error("boom from test body");
        },
        { artifactDir: directory }
      );
    } catch (error) {
      failure = error;
    }
    assert.ok(failure instanceof TuiLensAssertionError);
    assert.equal(failure.code, "TEST_FAILED");
    assert.equal(failure.message, "boom from test body");
    assert.ok(failure.assertion.htmlReport);
    const html = await readFile(failure.assertion.htmlReport!, "utf8");
    assert.match(html, /boom from test body/u);
    // 单文件报告内联了失败时刻截图。
    assert.match(html, /data:image\/png;base64,/u);
    const manifest = html.match(/id="evidence-manifest">(.+?)<\/script>/u);
    assert.ok(manifest?.[1]);
    assert.match(JSON.parse(manifest[1]).environment.renderer, /^(webgl|dom)$/u);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("createTestHarness 复用 manager 并在 dispose 后拒绝新会话", { timeout: 60_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-harness-dispose-"));
  const harness = createTestHarness({ artifactDir: directory });
  try {
    const app = await harness.terminal({ command: process.execPath, args: fixture, cols: 40, rows: 8 });
    await app.expectText("READY");
    assert.equal(harness.manager.list().length, 1);
  } finally {
    await harness.dispose();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
  await assert.rejects(harness.launch({ command: process.execPath, args: fixture }), {
    code: "MANAGER_CLOSED",
  });
});

test("htmlOnFailure=false 时失败不生成报告", { timeout: 60_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-harness-nohtml-"));
  try {
    await assert.rejects(
      withTerminal(
        { command: process.execPath, args: fixture, cols: 40, rows: 8 },
        async () => {
          throw new Error("no report please");
        },
        { artifactDir: directory, htmlOnFailure: false }
      ),
      (error: unknown) => {
        assert.ok(error instanceof TuiLensAssertionError);
        assert.equal(error.assertion.htmlReport, undefined);
        return true;
      }
    );
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("expectLink 与 expectClipboard 等待并断言 OSC 8 链接和虚拟剪贴板", { timeout: 60_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-harness-osc-"));
  const linkFixture = [
    "-e",
    String.raw`
process.stdin.setRawMode(true);
const link = (uri, text, id) => "\x1b]8;" + (id ? "id=" + id : "") + ";" + uri + "\x07" + text + "\x1b]8;;\x07";
process.stdout.write("\x1b[2J\x1b[H" + link("https://example.com/docs", "Docs", "ref-1") + " " + link("https://example.com/blog", "Blog") + "\r\n");
process.stdin.on("data", (chunk) => {
  if (chunk.toString().includes("COPY")) process.stdout.write("\x1b]52;c;" + Buffer.from("copied ✓").toString("base64") + "\x07");
});
process.stdin.resume();
`,
  ];
  try {
    await withTerminal(
      { command: process.execPath, args: linkFixture, cols: 40, rows: 8, clipboard: "write-only" },
      async (app) => {
        const byUri = await app.expectLink("https://example.com/docs");
        assert.equal(byUri.text, "Docs");
        // Windows ConPTY 会用自己的格式改写 OSC 8 id（如 u-ref-1%...），
        // 但保留应用写入的原始 id 作为前缀；其他平台原样透传。
        assert.match(byUri.id ?? "", /ref-1/u);
        // idIncludes 兼容 ConPTY 改写格式，跨平台可用。
        assert.equal((await app.expectLink("Docs", { idIncludes: "ref-1" })).uri, "https://example.com/docs");
        await assert.rejects(
          app.expectLink("Docs", { idIncludes: "nope", timeoutMs: 300 }),
          (error: unknown) => error instanceof TuiLensAssertionError && error.code === "EXPECT_LINK_FAILED"
        );
        const byText = await app.expectLink("Blog");
        assert.equal(byText.uri, "https://example.com/blog");
        const byRegex = await app.expectLink(/example\.com\/(docs|blog)/u);
        assert.ok(byRegex);
        assert.equal(
          (await app.expectLink("Docs", { region: { x: 0, y: 0, width: 5, height: 1 } })).uri,
          "https://example.com/docs"
        );
        // Blog 在第 5 列，不在左侧 5 列区域内。
        await assert.rejects(
          app.expectLink("Blog", { region: { x: 0, y: 0, width: 5, height: 1 }, timeoutMs: 300 }),
          (error: unknown) => error instanceof TuiLensAssertionError && error.code === "EXPECT_LINK_FAILED"
        );

        // 正负向：剪贴板初始为空，COPY 后匹配字符串与正则。
        await assert.rejects(
          app.expectClipboard("copied ✓", { timeoutMs: 300 }),
          (error: unknown) => error instanceof TuiLensAssertionError && error.code === "EXPECT_CLIPBOARD_FAILED"
        );
        await app.type("COPY");
        const state = await app.expectClipboard(/^copied/u);
        assert.equal(state.content, "copied ✓");
        assert.equal(state.selection, "c");
        await app.expectClipboard("copied ✓");

        // 正负向：不存在的链接在超时后失败，并附带可见链接列表。
        await assert.rejects(app.expectLink("https://nope.example", { timeoutMs: 300 }), (error: unknown) => {
          assert.ok(error instanceof TuiLensAssertionError);
          assert.equal(error.code, "EXPECT_LINK_FAILED");
          assert.match(error.assertion.actual, /example\.com\/docs/u);
          return true;
        });
      },
      { artifactDir: directory }
    );
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("expectLink/expectClipboard 在 timeoutMs=0 时至少检查一次，带 g 标志的正则可重复匹配", {
  timeout: 60_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-harness-zero-timeout-"));
  const linkFixture = [
    "-e",
    String.raw`
process.stdin.setRawMode(true);
process.stdout.write("\x1b[2J\x1b[H\x1b]8;;https://example.com/a\x07Alpha\x1b]8;;\x07\r\n");
process.stdout.write("\x1b]52;c;" + Buffer.from("ready-now").toString("base64") + "\x07");
process.stdin.resume();
`,
  ];
  try {
    await withTerminal(
      { command: process.execPath, args: linkFixture, cols: 40, rows: 8, clipboard: "write-only" },
      async (app) => {
        // 等内容到位后，timeoutMs=0 的断言必须仍然观察到已存在的链接/剪贴板。
        await app.expectLink("https://example.com/a", { timeoutMs: 5000 });
        await app.expectClipboard("ready-now", { timeoutMs: 5000 });
        assert.equal((await app.expectLink("https://example.com/a", { timeoutMs: 0 })).text, "Alpha");
        assert.equal((await app.expectClipboard(/^ready-now$/u, { timeoutMs: 0 })).content, "ready-now");
        // 带 g 标志的正则在多次调用间不得因 lastIndex 推进而漏匹配。
        const globalPattern = /ready-now/gu;
        assert.equal((await app.expectClipboard(globalPattern)).content, "ready-now");
        assert.equal((await app.expectClipboard(globalPattern)).content, "ready-now");
        assert.equal((await app.expectClipboard(globalPattern)).content, "ready-now");
        const stickyPattern = /Alpha/uy;
        assert.equal((await app.expectLink(stickyPattern)).text, "Alpha");
        assert.equal((await app.expectLink(stickyPattern)).text, "Alpha");
        // ExpectLinkOptions 不再暴露未实现的 style 字段（类型层约束，运行时传了也不生效）。
        const link = await app.expectLink("Alpha");
        assert.equal(link.uri, "https://example.com/a");
      },
      { artifactDir: directory }
    );
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("withTerminal 失败时保留原断言信息、cause 堆栈，且报告写失败不吞原始错误", { timeout: 60_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-harness-preserve-"));
  try {
    // 1) 回调内已有的断言错误：expected/actual/artifact 必须原样保留，仅追加 htmlReport。
    let failure: unknown;
    try {
      await withTerminal(
        { command: process.execPath, args: fixture, cols: 40, rows: 8 },
        async (app) => {
          await app.expectText("NEVER_THERE", { timeoutMs: 300 });
        },
        { artifactDir: directory }
      );
    } catch (error) {
      failure = error;
    }
    assert.ok(failure instanceof TuiLensAssertionError);
    assert.equal(failure.code, "EXPECT_TEXT_FAILED");
    assert.match(failure.assertion.expected, /NEVER_THERE/u, "原 expected 不能被泛化文案覆盖");
    assert.match(failure.assertion.actual, /not found/u, "原 actual 不能被泛化文案覆盖");
    assert.ok(failure.assertion.artifact, "原断言附带的截图路径必须保留");
    assert.match(failure.assertion.screen ?? "", /READY/u);
    assert.ok(failure.assertion.htmlReport, "仍应追加 HTML 报告路径");
    assert.ok(failure.cause instanceof TuiLensAssertionError, "原始断言错误应挂在 cause 上");
    assert.equal((failure.cause as TuiLensAssertionError).code, "EXPECT_TEXT_FAILED");
    assert.match((failure.cause as Error).stack ?? "", /expectText/u, "原始堆栈应可追溯");

    // 2) 普通 Error：message/code 保留，cause 指向原始错误实例。
    const original = new Error("plain boom");
    let wrapped: unknown;
    try {
      await withTerminal(
        { command: process.execPath, args: fixture, cols: 40, rows: 8 },
        async () => {
          throw original;
        },
        { artifactDir: directory }
      );
    } catch (error) {
      wrapped = error;
    }
    assert.ok(wrapped instanceof TuiLensAssertionError);
    assert.equal(wrapped.message, "plain boom");
    assert.equal(wrapped.cause, original);
    assert.equal(wrapped.assertion.expected, "callback succeeded");
    assert.equal(wrapped.assertion.actual, "plain boom");

    // 3) HTML 报告落盘失败：不得掩盖测试本身抛出的原始异常。
    const blockingFile = join(directory, "not-a-directory");
    await writeFile(blockingFile, "occupied");
    let unwritten: unknown;
    try {
      await withTerminal(
        { command: process.execPath, args: fixture, cols: 40, rows: 8 },
        async () => {
          throw new Error("real test failure");
        },
        { artifactDir: blockingFile }
      );
    } catch (error) {
      unwritten = error;
    }
    assert.ok(unwritten instanceof TuiLensAssertionError);
    assert.equal(unwritten.message, "real test failure", "原始失败原因必须原样抛出");
    assert.equal(unwritten.assertion.htmlReport, undefined, "报告未能写出时不应伪造路径");
    assert.ok(unwritten.cause instanceof Error);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});
