import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { SessionManager } from "../src/session/manager.js";
import { RecordingWriter } from "../src/recording/writer.js";
import { replayRecording } from "../src/recording/replay.js";
import { isScenarioMatrixResult } from "../src/reporting/bundle.js";
import { createBrowserEngine } from "../src/engine/browser-engine.js";
import { forceWebglContextLossForTests } from "../src/engine/visual-renderer.js";
import type { TerminalEngine } from "../src/core/types.js";

const fixture = fileURLToPath(new URL("./fixtures/sample-tui.js", import.meta.url));
test("真实终端：区域截图、比较、精确定位、过期保护、输入与离线回放", { timeout: 60000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-workflow-"));
  const manager = new SessionManager({ artifactDir: directory });
  try {
    const session = await manager.launch({
      command: process.execPath,
      args: [fixture],
      cols: 40,
      rows: 10,
      recording: {},
    });
    assert.equal(session.renderer, "headless");
    await manager.wait(session.id, {
      conditions: [
        { kind: "text", text: "READY" },
        { kind: "text", text: "COLLAPSE" },
      ],
    });
    await assert.rejects(manager.find(session.id, "Run", undefined, undefined, { selection: "unique" }), {
      code: "AMBIGUOUS_MATCH",
    });
    const matches = await manager.find(session.id, "Run", undefined, undefined, {
      style: { bold: true },
      selection: "unique",
    });
    assert.equal(matches.length, 1);
    assert.equal(matches[0]?.region.x, 6);
    await manager.clickText(session.id, "Run", undefined, { nth: 1 });
    const region = { x: 0, y: 0, width: 15, height: 4 };
    const before = await manager.observe(session.id, { screenshot: true, region });
    const full = await manager.observe(session.id, { screenshot: true });
    assert.ok(before.screenshot!.width < full.screenshot!.width);
    assert.ok(before.screenshot!.height < full.screenshot!.height);
    assert.equal((await manager.compare(session.id, { baseline: before.screenshot!.path, region })).pass, true);
    await manager.input(session.id, { type: "text", text: "g" }, { frameId: before.snapshot.frameId });
    await manager.wait(session.id, {
      conditions: [{ kind: "text", text: "UPDATED" }],
      afterFrameId: before.snapshot.frameId,
    });
    await assert.rejects(
      manager.input(session.id, { type: "key", key: "Enter" }, { frameId: before.snapshot.frameId }),
      { code: "STALE_FRAME" }
    );
    // 顶部文字改变不影响第二行按钮的区域指纹。
    await manager.input(
      session.id,
      { type: "click", x: 7, y: 1 },
      { region: { bounds: matches[0]!.region, fingerprint: matches[0]!.fingerprint! } }
    );
    await manager.clickText(session.id, "COLLAPSE", undefined, { hitbox: { right: 8 }, point: "right" });
    await manager.wait(session.id, { conditions: [{ kind: "text", text: "COLLAPSED" }] });
    const changed = await manager.compare(session.id, { baseline: before.screenshot!.path, region });
    assert.equal(changed.pass, false);
    assert.ok(changed.differentPixels > 0);
    assert.ok((await stat(changed.diff)).size > 0);
    await manager.input(session.id, {
      type: "drag",
      from: { x: 1, y: 2 },
      to: { x: 14, y: 2 },
      modifiers: { shift: true },
    });
    await manager.wait(session.id, { conditions: [{ kind: "text", text: "DRAG_RECEIVED" }] });
    await manager.input(session.id, { type: "paste", text: "你好\n🚀" });
    await manager.wait(session.id, { conditions: [{ kind: "text", text: "PASTE_RECEIVED" }] });
    await manager.resize(session.id, 50, 12);
    await manager.wait(session.id, { conditions: [{ kind: "text", text: "SIZE_50_12" }] });
    await manager.input(session.id, { type: "key", key: "Ctrl+q" });
    const final = await manager.wait(session.id, { conditions: [{ kind: "exited" }] });
    const replay = await manager.replay(session.recordingPath!);
    assert.equal(replay.renderer, "webgl");
    assert.equal(replay.snapshot.text, final.observation.snapshot.text);
    assert.match(replay.snapshot.text, /RECORD_FINAL/);
    assert.equal(replay.snapshot.cols, 50);
    assert.equal(replay.truncated, false);
    const recording = await readFile(session.recordingPath!, "utf8");
    assert.ok(recording.includes('"type":"input"'));
    assert.ok(!recording.includes('"env"'));
  } finally {
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("录制容量上限被明确标记，不会作为完整回放通过", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-recording-"));
  try {
    const writer = await RecordingWriter.create(
      directory,
      "cap",
      { type: "header", version: 2, cols: 40, rows: 10, renderer: "headless" },
      4096
    );
    await writer.append({ type: "output", data: "x".repeat(5000) });
    await writer.close();
    assert.ok((await stat(writer.path)).size <= 4096);
    await assert.rejects(replayRecording(writer.path, { artifactDir: directory }), { code: "TRUNCATED_RECORDING" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("场景执行保留失败证据，成功和失败都关闭会话", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-scenario-"));
  const manager = new SessionManager({ artifactDir: directory });
  try {
    const launch = { command: process.execPath, args: [fixture], cols: 40, rows: 10 };
    const passed = await manager.scenario({
      version: 1,
      launch,
      steps: [
        { type: "wait", conditions: [{ kind: "text", text: "READY" }] },
        { type: "input", action: { type: "text", text: "g" } },
        { type: "wait", conditions: [{ kind: "text", text: "UPDATED" }] },
        { type: "observe", region: { x: 0, y: 0, width: 15, height: 4 } },
      ],
    });
    assert.ok(!("matrix" in passed));
    assert.equal(passed.pass, true);
    assert.equal(passed.renderer, "webgl");
    assert.deepEqual(manager.list(), []);
    const failed = await manager.scenario({
      version: 1,
      launch,
      steps: [
        { type: "wait", conditions: [{ kind: "text", text: "READY" }] },
        { type: "wait", conditions: [{ kind: "text", text: "NEVER_THERE" }], timeoutMs: 200 },
      ],
    });
    assert.ok(!("matrix" in failed));
    assert.equal(failed.pass, false);
    assert.equal(failed.renderer, "webgl");
    assert.ok(failed.failureScreenshot);
    assert.ok((await stat(failed.reportPath)).size > 0);
    assert.deepEqual(manager.list(), []);
  } finally {
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("观察可以读取视口上方的回滚行，用于断言已滚出屏幕的历史", { timeout: 60_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-scrollback-"));
  const manager = new SessionManager({ artifactDir: directory });
  // 持续输出，把早期内容推出视口。
  const script = [
    "-e",
    String.raw`
let n = 0;
const tick = () => {
  n += 1;
  process.stdout.write("HISTORY_" + n + "\r\n");
  if (n < 60) setTimeout(tick, 5);
  else process.stdout.write("SCROLL_DONE\r\n");
};
tick();
`,
  ];
  try {
    const session = await manager.launch({ command: process.execPath, args: script, cols: 40, rows: 6 });
    await manager.wait(session.id, { conditions: [{ kind: "text", text: "SCROLL_DONE" }], timeoutMs: 30000 });
    const view = await manager.observe(session.id, { view: "compact", screenshot: false });
    // 早期内容已经离开视口。
    assert.equal(view.snapshot.text.includes("HISTORY_1"), false);
    const withHistory = await manager.observe(session.id, {
      view: "compact",
      screenshot: false,
      scrollback: 200,
    });
    assert.ok(withHistory.snapshot.scrollback);
    assert.ok(withHistory.snapshot.scrollback!.some((line) => line.includes("HISTORY_1")));
    // 回滚内容从旧到新排列，最后一行应早于视口。
    const joined = withHistory.snapshot.scrollback!.join("\n");
    assert.ok(joined.indexOf("HISTORY_1") < joined.indexOf("HISTORY_50"));
    // 请求行数少于可用行数时不应被标记为截断。
    const small = await manager.observe(session.id, { view: "compact", screenshot: false, scrollback: 5 });
    assert.equal(small.snapshot.scrollback!.length, 5);
    assert.equal(small.snapshot.scrollbackTruncated, undefined);
  } finally {
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("发布冒烟使用真实 Chromium 路径而不是伪造浏览器", async () => {
  const workflow = await readFile(".github/workflows/checks.yml", "utf8");
  const smoke = await readFile("scripts/clean-install-smoke.mjs", "utf8");
  assert.match(workflow, /package-smoke:[\s\S]*npx playwright-core install --with-deps chromium/u);
  assert.doesNotMatch(smoke, /TUILENS_BROWSER_PATH/u);
});

test("inputAndWait evidence 与 scenario evidenceOnFailure 保留前后截图", { timeout: 120000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-evidence-"));
  const manager = new SessionManager({ artifactDir: directory });
  try {
    const session = await manager.launch({
      command: process.execPath,
      args: [fixture],
      cols: 40,
      rows: 10,
    });
    await manager.wait(session.id, { conditions: [{ kind: "text", text: "READY" }] });
    const before = await manager.inputAndWait(session.id, { type: "text", text: "g" }, undefined, {
      conditions: [{ kind: "text", text: "UPDATED" }],
      evidence: { before: true, after: true },
    });
    assert.ok(before.evidence?.beforeScreenshot, "beforeScreenshot missing");
    assert.ok(before.evidence?.afterScreenshot, "afterScreenshot missing");
    assert.ok(before.evidence.beforeScreenshot.path.endsWith(".png"));
    assert.ok(before.evidence.afterScreenshot.path.endsWith(".png"));
    await manager.close(session.id);

    const report = await manager.scenario({
      version: 1,
      evidenceOnFailure: true,
      launch: { command: process.execPath, args: [fixture], cols: 40, rows: 10, recording: {} },
      steps: [
        { type: "wait", conditions: [{ kind: "text", text: "Run" }] },
        { type: "clickText", text: "Run", options: { selection: "all", nth: 1 } },
        { type: "wait", conditions: [{ kind: "text", text: "NEVER_APPEARS" }], timeoutMs: 2000 },
      ],
    });
    assert.equal(report.pass, false);
    assert.equal(isScenarioMatrixResult(report), false);
    if (isScenarioMatrixResult(report)) throw new Error("unexpected matrix");
    const single = report;
    // clickText 步骤因 evidenceOnFailure 产生了 annotated 截图。
    const clickStep = single.steps.find((step) => step.type === "clickText");
    assert.ok(clickStep);
    // 失败场景：clickText 步骤保留 evidence，且文件真实存在。
    assert.ok(clickStep.evidence?.beforeScreenshot);
    assert.ok(clickStep.evidence?.afterScreenshot);
    assert.ok(clickStep.evidence?.annotatedScreenshot);
    const annotatedInfo = await stat(clickStep.evidence.annotatedScreenshot.path);
    assert.ok(annotatedInfo.isFile() && annotatedInfo.size > 0);
    // 失败步骤有 failureScreenshot。
    assert.ok(single.failureScreenshot);

    // 成功场景：evidenceOnFailure 开启时不留孤儿截图，步骤也不携带 evidence。
    const existing = new Set(await readdir(directory));
    const passed = await manager.scenario({
      version: 1,
      evidenceOnFailure: true,
      launch: { command: process.execPath, args: [fixture], cols: 40, rows: 10 },
      steps: [
        { type: "wait", conditions: [{ kind: "text", text: "Run" }] },
        { type: "clickText", text: "Run", options: { selection: "all", nth: 1 } },
        { type: "input", action: { type: "key", key: "Ctrl+q" } },
        { type: "wait", conditions: [{ kind: "exited" }], timeoutMs: 30000 },
      ],
    });
    assert.equal(passed.pass, true);
    if (isScenarioMatrixResult(passed)) throw new Error("unexpected matrix");
    const passedClick = passed.steps.find((step) => step.type === "clickText");
    assert.ok(passedClick);
    assert.equal(passedClick.evidence, undefined);
    assert.deepEqual(
      (await readdir(directory)).filter((name) => !existing.has(name)).map((name) => join(directory, name)),
      [passed.reportPath]
    );
  } finally {
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("scenario reports omit un-echoed input and finish recording after the exit step", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-marks-"));
  const manager = new SessionManager({ artifactDir: directory });
  t.after(async () => {
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true });
  });
  const result = await manager.scenario({
    version: 1,
    launch: {
      command: process.execPath,
      args: [
        "-e",
        "process.stdin.setRawMode(true);process.stdin.once('data',()=>process.exit(0));console.log('\\x1b[?2004hREADY')",
      ],
      recording: {},
    },
    steps: [
      { type: "wait", conditions: [{ kind: "text", text: "READY" }] },
      { type: "input", action: { type: "paste", text: "PRIVATE_VALUE" } },
      { type: "wait", conditions: [{ kind: "exited" }] },
    ],
  });
  assert.ok(result.pass);
  const file = (await readdir(directory)).find((name) => name.endsWith(".recording.jsonl"))!;
  const lines = (await readFile(join(directory, file), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(lines.at(-1).type, "end");
  assert.equal(lines.at(-2).name, "step:3:pass");
  assert.doesNotMatch(await readFile(result.reportPath, "utf8"), /PRIVATE_VALUE/);
  const { renderScenarioHtmlReport } = await import("../src/reporting/html-report.js");
  assert.doesNotMatch((await renderScenarioHtmlReport(result)).html, /PRIVATE_VALUE/);
});

test("a passing scenario keeps explicitly requested click evidence", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-explicit-"));
  const manager = new SessionManager({ artifactDir: directory });
  t.after(async () => {
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  const result = await manager.scenario({
    version: 1,
    evidenceOnFailure: true,
    launch: { command: process.execPath, args: [fixture], cols: 40, rows: 10 },
    steps: [
      { type: "wait", conditions: [{ kind: "text", text: "Run" }] },
      { type: "clickText", text: "Run", options: { nth: 1, evidence: { after: true } } },
    ],
  });
  assert.ok(!isScenarioMatrixResult(result) && result.pass);
  const evidence = result.steps[1]?.evidence;
  assert.ok(evidence?.afterScreenshot);
  assert.equal(evidence.beforeScreenshot, undefined);
  assert.equal(evidence.annotatedScreenshot, undefined);
  assert.equal((await readdir(directory)).length, 3);
  assert.ok((await stat(evidence.afterScreenshot.path)).isFile());
});

test("the quick-start sample clears the old drag status when exiting", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-example-"));
  const manager = new SessionManager({ artifactDir: directory });
  t.after(async () => {
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  const { id } = await manager.launch({
    command: process.execPath,
    args: [join(process.cwd(), "examples", "echo-tui.mjs")],
    cols: 80,
    rows: 16,
  });
  await manager.wait(id, { conditions: [{ kind: "text", text: "READY" }] });
  await manager.inputAndWait(id, { type: "drag", from: { x: 2, y: 3 }, to: { x: 20, y: 3 } }, undefined, {
    conditions: [{ kind: "text", text: "DRAG_RECEIVED" }],
  });
  const final = await manager.inputAndWait(id, { type: "key", key: "Ctrl+q" }, undefined, {
    conditions: [{ kind: "exited" }],
  });
  assert.match(final.observation.snapshot.text, /^EXIT_OK\s*$/mu);
});

test("真实会话 WebGL 上下文丢失回退后 observe、session 信息与 compare 元数据一致报告 dom", {
  timeout: 90_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-workflow-fallback-"));
  const engines: TerminalEngine[] = [];
  const manager = new SessionManager({
    artifactDir: directory,
    engineFactory: async (options) => {
      const engine = await createBrowserEngine(options);
      engines.push(engine);
      return engine;
    },
  });
  try {
    const session = await manager.launch({
      command: process.execPath,
      args: [fixture],
      cols: 40,
      rows: 10,
      recording: {},
    });
    assert.equal(session.renderer, "headless");
    await manager.wait(session.id, {
      conditions: [
        { kind: "text", text: "READY" },
        { kind: "text", text: "COLLAPSE" },
      ],
    });
    const before = await manager.observe(session.id, { screenshot: true });
    assert.equal(before.session.renderer, "webgl");
    assert.equal(engines.length, 1);
    assert.equal(engines[0]!.renderer, "webgl");
    // 首次 observe 在截图激活视觉层前采集的 snapshot 尚无 render 元数据；激活后再观察即带实际 webgl。
    const active = await manager.observe(session.id);
    assert.equal(active.session.renderer, "webgl");
    assert.equal(active.snapshot.render?.renderer, "webgl");

    await forceWebglContextLossForTests(engines[0]!);
    const deadline = performance.now() + 1500;
    while ((engines[0]!.renderer as string) !== "dom" && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(engines[0]!.renderer, "dom");

    const after = await manager.observe(session.id, { screenshot: true });
    assert.equal(after.session.renderer, "dom");
    assert.equal(after.snapshot.render?.renderer, "dom");
    assert.equal(manager.list().find((item) => item.id === session.id)?.renderer, "dom");
    // 回退后截图为完整 DOM 尺寸且可继续作为视觉比较基线；比较元数据同样报告实际 dom。
    assert.ok(after.screenshot!.width > 0 && after.screenshot!.height > 0);
    const compared = await manager.compare(session.id, { baseline: after.screenshot!.path });
    assert.equal(compared.pass, true);
    assert.equal(compared.renderer, "dom");
    // 回退后输入仍能驱动真实 PTY 应用并正常退出。
    await manager.input(session.id, { type: "text", text: "g" });
    await manager.wait(session.id, { conditions: [{ kind: "text", text: "UPDATED" }] });
    await manager.input(session.id, { type: "key", key: "Ctrl+q" });
    await manager.wait(session.id, { conditions: [{ kind: "exited" }] });
    assert.equal(manager.list().find((item) => item.id === session.id)?.renderer, "dom");
  } finally {
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});
