import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import type { IPty } from "node-pty";
import { methodSchemas, observeViewSchema } from "../src/core/protocol.js";
import { snapshotStyleGrid, unpackVisualStyle } from "../src/core/styles.js";
import type {
  CursorState,
  FrameAccessOptions,
  Observation,
  SnapshotDiff,
  StyleRun,
  TerminalEngine,
  TerminalModes,
  TerminalSnapshot,
} from "../src/core/types.js";
import { helpText } from "../src/interfaces/cli-help.js";
import { mcpInstructions, mcpTools } from "../src/interfaces/mcp-tools.js";
import { registerMcpPrompts } from "../src/interfaces/mcp-resources.js";
import { ManagedSession } from "../src/session/session.js";
import { createHeadlessEngine, SessionManager } from "../src/index.js";

const fixture = fileURLToPath(new URL("./fixtures/style-tui.js", import.meta.url));
const cli = fileURLToPath(new URL("../src/interfaces/cli.js", import.meta.url));
const runCli = promisify(execFile);
const THEME = { foreground: "#d4d4d4", background: "#101114" };

const INITIAL_STYLES: StyleRun[] = [
  // 加粗 CJK 标题：4 个宽字符占 8 列。
  { y: 0, x: 0, width: 8, text: "中文标题", bold: true },
  // 彩色文字。
  { y: 2, x: 0, width: 5, text: "ERROR", fg: "#cd0000" },
  { y: 2, x: 6, width: 2, text: "OK", fg: "#00cd00" },
  // 反显选中项：只输出 inverse，范围包含两侧空格。
  { y: 3, x: 2, width: 10, text: "Option A", inverse: true },
  // 绿色状态词。
  { y: 5, x: 0, width: 6, text: "STATUS", fg: "#00cd00" },
  // 带背景色文本：保留空格覆盖的全宽。
  { y: 6, x: 0, width: 6, text: "CHIP", bg: "#232338" },
  // 彩色进度块（fg!==bg）保留；装饰噪点与 fg===bg 的实心块被过滤；默认样式说明文字不出现。
  { y: 7, x: 11, width: 4, text: "▄▄▄▄", fg: "#0077ff", bg: "#1c1c2a" },
  { y: 8, x: 0, width: 4, text: "Note", italic: true, underline: true },
];

async function launchFixture(t: TestContext) {
  const artifactDir = await mkdtemp(join(tmpdir(), "tuilens-styled-"));
  const manager = new SessionManager({ artifactDir });
  t.after(async () => {
    await manager.closeAll();
    await rm(artifactDir, { recursive: true, force: true, maxRetries: 5 });
  });
  const { id } = await manager.launch({ command: process.execPath, args: [fixture], cols: 60, rows: 10 });
  // 等整屏初始绘制完成（光标停放到固定行），避免在中间状态取样。
  await manager.wait(id, {
    conditions: [
      { kind: "text", text: "Option A" },
      { kind: "text", text: "Note" },
      { kind: "cursor", x: 0, y: 4, visible: true },
    ],
    timeoutMs: 10_000,
  });
  return { manager, id };
}

function assertNoStyleSummary(snapshot: TerminalSnapshot, label: string): void {
  for (const key of ["theme", "baselineBackground", "styles", "stylesTruncated"]) {
    assert.equal(key in snapshot, false, `${label} must not expose ${key}`);
  }
}

test("真实样式夹具：compact 保持旧输出，styled 返回主题与有界非默认样式摘要且仍是 headless", {
  timeout: 60000,
}, async (t) => {
  const { manager, id } = await launchFixture(t);

  const compact = await manager.observe(id);
  assertNoStyleSummary(compact.snapshot, "compact default");
  assert.deepEqual(compact.snapshot.cells, []);
  assert.equal(compact.snapshot.lines[0], "中文标题");
  assert.equal(compact.snapshot.lines[1], "Plain description text");
  assert.equal(compact.snapshot.lines[4], "");
  assert.equal(compact.snapshot.lines[8], "Note");
  assert.equal(compact.snapshot.text, compact.snapshot.lines.join("\n"));
  assert.equal(compact.screenshot, null);
  assert.equal(compact.session.renderer, "headless");

  const full = await manager.observe(id, { view: "full" });
  assertNoStyleSummary(full.snapshot, "full");
  assert.deepEqual(full.snapshot.cells, []);

  const cells = await manager.observe(id, { view: "cells" });
  assertNoStyleSummary(cells.snapshot, "cells");
  assert.equal(cells.snapshot.cells.length, 10);
  assert.equal(cells.snapshot.cells[0]?.length, 60);

  const styled = await manager.observe(id, { view: "styled" });
  assert.equal(styled.session.renderer, "headless");
  assert.equal(styled.screenshot, null);
  assert.deepEqual(styled.snapshot.theme, THEME);
  assert.equal(styled.snapshot.baselineBackground, THEME.background);
  assert.deepEqual(styled.snapshot.styles, INITIAL_STYLES);
  assert.equal("stylesTruncated" in styled.snapshot, false);
  assert.deepEqual(styled.snapshot.cells, []);
  assert.equal(styled.snapshot.text, compact.snapshot.text);
  assert.match(styled.snapshot.text, /Status|STATUS/u);
  // 装饰噪点、实心块与默认样式文字均未进入摘要。
  const styleText = styled.snapshot.styles!.map((run) => run.text).join("\n");
  assert.doesNotMatch(styleText, /^\.$/mu);
  assert.doesNotMatch(styleText, /█/u);
  assert.doesNotMatch(styleText, /Plain description/u);

  // 全程未启动浏览器，Playwright 未加载。
  const require = createRequire(import.meta.url);
  assert.equal(require.cache[require.resolve("playwright-core")], undefined);
  assert.equal(manager.list()[0]?.renderer, "headless");
});

/**
 * 轮询 diff 直到应用重绘后的目标状态出现：仅样式变化没有文本条件可等，
 * 而 PTY 输出分片可能先产生不含视觉变化的帧号。最终返回满足条件的观察结果。
 */
async function waitForDiff(
  manager: SessionManager,
  id: string,
  fromFrameId: number,
  ready: (diff: SnapshotDiff) => boolean,
  timeoutMs = 5000
): Promise<Observation> {
  const deadline = performance.now() + timeoutMs;
  let last: Observation | undefined;
  while (performance.now() < deadline) {
    const observation = await manager.observe(id, { view: "diff", fromFrameId });
    last = observation;
    if (observation.diff && ready(observation.diff)) return observation;
    await sleep(10);
  }
  throw new Error(`styled diff did not reach the expected state: ${JSON.stringify(last?.diff)}`);
}

test("真实样式夹具：反显移动只报 styleChanges，颜色-only 与普通文本 diff 均正确", { timeout: 60000 }, async (t) => {
  const { manager, id } = await launchFixture(t);
  const base = await manager.observe(id, { view: "styled" });
  const baseFrame = base.snapshot.frameId;
  assert.equal(base.session.renderer, "headless");

  // 方向键只移动菜单反显；等待 diff 报告出预期的两段样式变化。
  const expectedMenuChanges = [
    { y: 3, x: 2, width: 10, text: "Option A", before: { inverse: true }, after: {} },
    { y: 3, x: 16, width: 10, text: "Option B", before: {}, after: { inverse: true } },
  ];
  await manager.input(id, { type: "key", key: "Right" });
  const rightObservation = await waitForDiff(
    manager,
    id,
    baseFrame,
    (candidate) =>
      candidate.unchanged === false &&
      candidate.changedLines.length === 0 &&
      isDeepStrictEqual(candidate.styleChanges, expectedMenuChanges)
  );
  const diff = rightObservation;
  assert.equal(diff.session.renderer, "headless");
  const d = diff.diff!;
  const rightFrame = d.targetFrameId;
  assert.ok(rightFrame > baseFrame);
  assert.equal(d.unchanged, false);
  assert.deepEqual(d.changedLines, []);
  assert.deepEqual(d.changedRegion, { x: 2, y: 3, width: 24, height: 1 });
  assert.equal(d.cursorChanged, undefined);
  assert.equal(d.modesChanged, undefined);
  assert.equal(d.resized, undefined);
  assert.equal(d.fallbackFull, undefined);
  assert.equal(d.omittedSnapshotText, true);
  assert.equal(d.styleChangesTruncated, undefined);
  assert.deepEqual(d.styleChanges, expectedMenuChanges);
  assert.equal(d.baseFrameId, baseFrame);
  // diff 视图的可见快照仍为空文本并剥离样式摘要。
  assert.equal(diff.snapshot.frameId, rightFrame);
  assert.equal(diff.snapshot.text, "");
  assert.deepEqual(diff.snapshot.lines, []);
  assert.deepEqual(diff.snapshot.cells, []);
  assertNoStyleSummary(diff.snapshot, "diff");

  // 按 t：STATUS 只由绿变红，文字与位置不变；前后帧的选中项都停在 Option B。
  const expectedColorChanges = [
    { y: 5, x: 0, width: 6, text: "STATUS", before: { fg: "#00cd00" }, after: { fg: "#cd0000" } },
  ];
  await manager.input(id, { type: "text", text: "t" });
  const colorDiff = await waitForDiff(
    manager,
    id,
    rightFrame,
    (candidate) =>
      candidate.unchanged === false &&
      candidate.changedLines.length === 0 &&
      isDeepStrictEqual(candidate.styleChanges, expectedColorChanges)
  );
  const cd = colorDiff.diff!;
  const toggledFrame = cd.targetFrameId;
  assert.ok(toggledFrame > rightFrame);
  assert.equal(cd.unchanged, false);
  assert.deepEqual(cd.changedLines, []);
  assert.deepEqual(cd.changedRegion, { x: 0, y: 5, width: 6, height: 1 });
  assert.equal(cd.cursorChanged, undefined);
  assert.equal(cd.modesChanged, undefined);
  assert.equal(cd.styleChangesTruncated, undefined);
  assert.deepEqual(cd.styleChanges, expectedColorChanges);
  assertNoStyleSummary(colorDiff.snapshot, "color diff");

  const styledAfter = await manager.observe(id, { view: "styled" });
  assert.deepEqual(styledAfter.snapshot.styles, [
    INITIAL_STYLES[0],
    INITIAL_STYLES[1],
    INITIAL_STYLES[2],
    // 选中项已移到 Option B。
    { y: 3, x: 16, width: 10, text: "Option B", inverse: true },
    { y: 5, x: 0, width: 6, text: "STATUS", fg: "#cd0000" },
    INITIAL_STYLES[5],
    INITIAL_STYLES[6],
    INITIAL_STYLES[7],
  ]);

  // 按 u：默认样式说明文字变长，普通文本 diff 仍报告 changedLines，且没有样式变化。
  const expectedTextChanges = [{ y: 1, before: "Plain description text", after: "Plain description text updated" }];
  await manager.input(id, { type: "text", text: "u" });
  const textDiff = await waitForDiff(
    manager,
    id,
    toggledFrame,
    (candidate) => candidate.unchanged === false && isDeepStrictEqual(candidate.changedLines, expectedTextChanges)
  );
  const td = textDiff.diff!;
  const updatedFrame = td.targetFrameId;
  assert.ok(updatedFrame > toggledFrame);
  assert.equal(td.unchanged, false);
  assert.deepEqual(td.changedLines, expectedTextChanges);
  assert.deepEqual(td.changedRegion, { x: 22, y: 1, width: 8, height: 1 });
  assert.equal(td.styleChanges, undefined);
  assert.equal(td.styleChangesTruncated, undefined);
  assert.equal(td.cursorChanged, undefined);
  assert.equal(td.modesChanged, undefined);
  assert.equal(td.omittedSnapshotText, true);
  assertNoStyleSummary(textDiff.snapshot, "text diff");

  const require = createRequire(import.meta.url);
  assert.equal(require.cache[require.resolve("playwright-core")], undefined);
});

test("真实会话：大量彩色词触发 styles 摘要预算截断", { timeout: 60000 }, async (t) => {
  const artifactDir = await mkdtemp(join(tmpdir(), "tuilens-styled-budget-"));
  const manager = new SessionManager({ artifactDir });
  t.after(async () => {
    await manager.closeAll();
    await rm(artifactDir, { recursive: true, force: true, maxRetries: 5 });
  });
  // 10 行 × 30 个红绿交替的单字词 → 300 个独立样式段（Windows ConPTY 可能让空格继承前一词的颜色，
  // 但相邻词颜色不同仍形成独立段；仅前景色的段会裁掉尾部空格列）。
  const script = String.raw`let s="";for(let y=0;y<10;y++){s+="\x1b["+(y+1)+";1H";for(let i=0;i<30;i++)s+="\x1b["+(i%2?"32":"31")+"mx\x1b[0m ";}s+="\x1b[10;1H";process.stdout.write(s);setInterval(()=>{},1000);`;
  const { id } = await manager.launch({ command: process.execPath, args: ["-e", script], cols: 60, rows: 10 });
  // 光标最终停在 (0,9)，此时整屏彩色词都已提交。
  await manager.wait(id, { conditions: [{ kind: "cursor", x: 0, y: 9 }], timeoutMs: 10_000 });

  const styled = await manager.observe(id, { view: "styled" });
  assert.equal(styled.session.renderer, "headless");
  assert.deepEqual(styled.snapshot.theme, THEME);
  assert.equal(styled.snapshot.stylesTruncated, true);
  assert.equal(styled.snapshot.styles?.length, 128);
  assert.ok((styled.snapshot.styles?.length ?? 0) <= 128);
  for (const run of styled.snapshot.styles ?? []) {
    assert.equal(run.text, "x");
    assert.ok(run.fg === "#cd0000" || run.fg === "#00cd00", String(run.fg));
    assert.equal(run.bg, undefined);
    assert.equal(run.bold, undefined);
  }
  // 前 4 行整整 120 段，第 5 行只输出前 8 段（x=0..14），第 128 段是绿色。
  assert.deepEqual(styled.snapshot.styles?.[0], { y: 0, x: 0, width: 1, text: "x", fg: "#cd0000" });
  assert.deepEqual(styled.snapshot.styles?.[1], { y: 0, x: 2, width: 1, text: "x", fg: "#00cd00" });
  assert.deepEqual(styled.snapshot.styles?.at(-1), { y: 4, x: 14, width: 1, text: "x", fg: "#00cd00" });

  // 同一帧的 compact 视图不携带样式摘要或截断标记。
  const compact = await manager.observe(id, { view: "compact" });
  assertNoStyleSummary(compact.snapshot, "compact after truncation");
  assert.equal(compact.snapshot.cells.length, 0);

  const require = createRequire(import.meta.url);
  assert.equal(require.cache[require.resolve("playwright-core")], undefined);
});

interface SnapshotCall {
  styles: boolean | undefined;
  cells: boolean | undefined;
}

interface LegacyHandle {
  session: ManagedSession;
  emit(value: string): void;
  calls: SnapshotCall[];
}

/** 不填充样式旁路的自定义旧引擎；可选返回摘要字段以验证 session 的剥离与保留。 */
function legacySession(id: string, artifactDir: string, withSummary: boolean): LegacyHandle {
  const dataListeners = new Set<(value: string) => void>();
  const exitListeners = new Set<(event: { exitCode: number }) => void>();
  const calls: SnapshotCall[] = [];
  let text = "";
  const cursor: CursorState = { x: 0, y: 0, visible: true, style: "block", blink: false };
  const modes: TerminalModes = {
    alternateScreen: false,
    bracketedPaste: false,
    applicationCursorKeys: false,
    mouseTracking: "none",
  };
  const engine: TerminalEngine = {
    renderer: "headless",
    write: async (value) => {
      text += value;
    },
    resize: async () => {},
    state: async () => ({ cols: 30, rows: 3, modes, cursor }),
    snapshot: async (frameId, options) => {
      calls.push({ styles: options?.styles, cells: options?.cells });
      const snapshot: TerminalSnapshot = {
        frameId,
        capturedAt: "now",
        cols: 30,
        rows: 3,
        text,
        lines: text.split("\n"),
        cells: [],
        cursor,
        modes,
      };
      if (withSummary && options?.styles === true) {
        snapshot.theme = { foreground: THEME.foreground, background: THEME.background };
        snapshot.baselineBackground = "#0f0f17";
        snapshot.styles = [{ y: 0, x: 0, width: 1, text: "x", fg: "#cd0000" }];
        snapshot.stylesTruncated = true;
      }
      return snapshot;
    },
    screenshot: async () => ({ png: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), width: 30, height: 3 }),
    close: async () => {},
  };
  const pty = {
    pid: 1,
    cols: 30,
    rows: 3,
    onData: (listener: (value: string) => void) => {
      dataListeners.add(listener);
      return { dispose: () => dataListeners.delete(listener) };
    },
    onExit: (listener: (event: { exitCode: number }) => void) => {
      exitListeners.add(listener);
      return { dispose: () => exitListeners.delete(listener) };
    },
    write: () => {},
    resize: () => {},
    kill: () => {
      for (const listener of exitListeners) listener({ exitCode: 0 });
    },
    dispose: () => {},
    pause: () => {},
    resume: () => {},
  } as unknown as IPty;
  const session = new ManagedSession(
    { id, pid: 1, cols: 30, rows: 3, status: "running", exitCode: null, createdAt: "now" },
    engine,
    pty,
    artifactDir
  );
  return {
    session,
    calls,
    emit: (value) => {
      for (const listener of dataListeners) listener(value);
    },
  };
}

test("自定义引擎未填样式旁路时退化为旧行为：styled 保留/缺省字段，其他视图剥离，diff 不报样式变化", async (t) => {
  const artifactDir = await mkdtemp(join(tmpdir(), "tuilens-legacy-"));
  const withSummary = legacySession("legacy-summary", artifactDir, true);
  const withoutSummary = legacySession("legacy-plain", artifactDir, false);
  t.after(async () => {
    await withSummary.session.close();
    await withoutSummary.session.close();
    await rm(artifactDir, { recursive: true, force: true, maxRetries: 5 });
  });

  withSummary.emit("first");
  const styled = await withSummary.session.observe({ view: "styled" });
  assert.equal(styled.session.renderer, "headless");
  assert.deepEqual(styled.snapshot.theme, THEME);
  // 旧引擎无旁路但自身返回摘要字段时：styled 原样透传 theme/baselineBackground/styles/stylesTruncated。
  assert.equal(styled.snapshot.baselineBackground, "#0f0f17");
  assert.deepEqual(styled.snapshot.styles, [{ y: 0, x: 0, width: 1, text: "x", fg: "#cd0000" }]);
  assert.equal(styled.snapshot.stylesTruncated, true);
  assert.equal(styled.snapshot.text, "first");
  assert.deepEqual(styled.snapshot.cells, []);

  const compact = await withSummary.session.observe({ view: "compact" });
  assertNoStyleSummary(compact.snapshot, "legacy compact");
  assert.equal(compact.snapshot.text, "first");
  assert.deepEqual(compact.snapshot.cells, []);

  const full = await withSummary.session.observe({ view: "full" });
  assertNoStyleSummary(full.snapshot, "legacy full");
  assert.deepEqual(full.snapshot.cells, []);

  const cells = await withSummary.session.observe({ view: "cells" });
  assertNoStyleSummary(cells.snapshot, "legacy cells");

  // styled + screenshot:true 仍落盘 PNG 与观察 JSON，并保留样式摘要。
  const captured = await withSummary.session.observe({ view: "styled", screenshot: true });
  assert.ok(captured.screenshot);
  assert.equal(captured.screenshot.width, 30);
  assert.equal(captured.screenshot.height, 3);
  assert.equal(captured.screenshot.frameId, captured.snapshot.frameId);
  assert.deepEqual([...(await readFile(captured.screenshot.path)).subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.deepEqual(captured.snapshot.theme, THEME);
  assert.deepEqual(captured.snapshot.styles, [{ y: 0, x: 0, width: 1, text: "x", fg: "#cd0000" }]);
  assert.equal(captured.snapshot.stylesTruncated, true);
  const saved = JSON.parse(await readFile(captured.screenshot.path.replace(/\.png$/u, ".json"), "utf8")) as {
    snapshot: { theme?: unknown; styles?: unknown; stylesTruncated?: unknown; cells?: unknown[] };
  };
  assert.deepEqual(saved.snapshot.theme, THEME);
  assert.deepEqual(saved.snapshot.styles, [{ y: 0, x: 0, width: 1, text: "x", fg: "#cd0000" }]);
  assert.equal(saved.snapshot.stylesTruncated, true);
  assert.deepEqual(saved.snapshot.cells, []);

  // 没有样式旁路的引擎：diff 只做旧的文本比较，不输出 styleChanges 字段。
  withSummary.emit("\nsecond");
  const diff = await withSummary.session.observe({ view: "diff", fromFrameId: styled.snapshot.frameId });
  assert.equal(diff.diff?.unchanged, false);
  assert.deepEqual(diff.diff?.changedLines, [{ y: 1, before: "", after: "second" }]);
  assert.equal(diff.diff?.styleChanges, undefined);
  assert.equal(diff.diff?.styleChangesTruncated, undefined);
  assertNoStyleSummary(diff.snapshot, "legacy diff");
  assert.equal(diff.snapshot.text, "");

  // 完全未返回 styles/theme 的旧引擎：styled 退化为 compact 文本，不报错也不伪造样式字段。
  withoutSummary.emit("plain");
  const plainStyled = await withoutSummary.session.observe({ view: "styled" });
  assertNoStyleSummary(plainStyled.snapshot, "legacy styled without summary");
  assert.equal(plainStyled.snapshot.text, "plain");
  assert.deepEqual(plainStyled.snapshot.cells, []);
  assert.equal(plainStyled.screenshot, null);
});

test("observe.view=styled 通过协议校验，MCP 与 CLI 文案同步说明 styled 与 styleChanges", () => {
  const id = randomUUID();
  assert.equal(methodSchemas.observe.parse({ id, view: "styled" }).view, "styled");
  assert.equal(observeViewSchema.safeParse("styled").success, true);
  assert.equal(observeViewSchema.safeParse("bogus").success, false);

  for (const locale of ["en", "zh-CN"] as const) {
    const observe = mcpTools(locale).observe;
    assert.match(observe, /styled/u, locale);
    assert.match(observe, /styleChanges/u, locale);
    assert.match(observe, /inverse/u, locale);
    assert.match(observe, /screenshot/u, locale);
    // 新措辞：样式变化（包含仅样式变化）、tracking 由 styled 开启、与 changedLines 可重叠、截断降级办法、
    // 暴露 baselineBackground/themeChanged/baselineChanged，并如实披露首次 styled 后的持续采集成本。
    assert.match(observe, locale === "en" ? /including style-only changes/u : /包括[^。]*仅样式变化/u, locale);
    assert.match(observe, /changedLines/u, locale);
    assert.match(observe, /fromFrameId/u, locale);
    assert.match(observe, locale === "en" ? /style tracking/iu : /样式跟踪/u, locale);
    assert.match(observe, /stylesTruncated/u, locale);
    assert.match(observe, /baselineBackground/u, locale);
    assert.match(observe, /baselineChanged/u, locale);
    assert.match(
      observe,
      locale === "en" ? /tens of ms|per frame|transient allocations/iu : /数十 ms|瞬态分配|每帧/u,
      locale
    );
    // 精确逐格颜色指向 cells：observe 描述 cells 字段含逐格颜色/标志，instructions 明确用 view:"cells"。
    assert.match(observe, locale === "en" ? /exact per-cell colors\/flags/u : /精确的逐格颜色\/标志/u, locale);
    assert.match(
      observe,
      locale === "en" ? /(cells|find\/wait).*region screenshot/isu : /cells.*find\/wait.*区域截图/su,
      locale
    );
    const instructions = mcpInstructions(locale);
    assert.match(
      instructions,
      locale === "en" ? /exact per-cell colors use view:"cells"/u : /精确逐格颜色用 view:"cells"/u,
      locale
    );
    assert.match(instructions, /view:"styled"/u, locale);
    assert.match(instructions, /styleChanges/u, locale);
    assert.match(instructions, locale === "en" ? /screenshot/u : /截图/u, locale);
    assert.match(instructions, locale === "en" ? /including style-only changes/u : /包括[^。]*仅样式变化/u, locale);
    assert.match(instructions, /changedLines/u, locale);
    assert.match(instructions, locale === "en" ? /style tracking/iu : /样式跟踪/u, locale);
    assert.match(instructions, /stylesTruncated/u, locale);
    assert.match(instructions, /baselineBackground/u, locale);
    assert.match(instructions, /themeChanged/u, locale);
    assert.match(instructions, /baselineChanged/u, locale);
    assert.match(instructions, locale === "en" ? /tens of ms|transient allocations/iu : /数十 ms|瞬态分配/u, locale);
    assert.match(instructions, locale === "en" ? /every frame|each frame/iu : /每帧/u, locale);
    assert.match(instructions, locale === "en" ? /region screenshot/u : /区域截图/u, locale);
  }
  const help = helpText();
  assert.match(help, /compact\|diff\|full\|cells\|styled/u);
  assert.match(help, /styled/u);
  assert.match(help, /styleChanges/u);
  assert.match(help, /stylesTruncated/u);
  assert.match(help, /baselineBackground/u);
  // CLI 便捷 find/wait 无 --style 参数：降级文案指向 view:"cells"、--json 原始样式条件或区域截图。
  assert.match(help, /raw JSON find\/wait style condition \(--json\)/u);
  assert.match(help, /exact per-cell colors use view:"cells"/u);
});

test("MCP prompts 同步新措辞：styled 开启样式跟踪、报告样式变化并可降级", () => {
  for (const locale of ["en", "zh-CN"] as const) {
    const promptTexts: string[] = [];
    const fakeServer = {
      registerPrompt(_name: string, _meta: unknown, handler: (args: Record<string, string>) => unknown) {
        const result = handler({ description: "menu highlight", command: "node tui.js" }) as {
          messages: { content: { text?: string } }[];
        };
        promptTexts.push(result.messages[0]?.content.text ?? "");
      },
    } as unknown as Parameters<typeof registerMcpPrompts>[0];
    const previous = process.env.TUILENS_LANG;
    process.env.TUILENS_LANG = locale;
    try {
      registerMcpPrompts(fakeServer);
    } finally {
      if (previous === undefined) delete process.env.TUILENS_LANG;
      else process.env.TUILENS_LANG = previous;
    }
    const text = promptTexts.join("\n");
    assert.match(text, /view:"styled"/u, locale);
    assert.match(text, /styleChanges/u, locale);
    assert.match(text, locale === "en" ? /style tracking/u : /样式跟踪/u, locale);
    assert.match(text, /stylesTruncated/u, locale);
    assert.match(text, locale === "en" ? /including style-only changes/u : /包括[^。]*仅样式变化/u, locale);
    assert.match(text, /baselineChanged/u, locale);
    if (locale === "en") {
      // 明确 styled 分支：THAT snapshot.frameId 才是样式 diff 基线；首次 styled 前的 compact 帧无样式数据；
      // “otherwise” 分支才使用 compact 的 frameId；后续 diff 必须用保留的 styled/更晚已跟踪帧。
      assert.match(
        text,
        /start with terminal_observe\(view:"styled"\) and keep THAT snapshot\.frameId as the style-diff baseline/u
      );
      assert.match(text, /a compact frame observed before the first styled has no style data/u);
      assert.match(text, /otherwise start with terminal_observe\(view:"compact"\) and keep its snapshot\.frameId/u);
      assert.match(text, /for style diffs it must be the styled frame or a later tracked frame/u);
      assert.match(text, /the frameId you kept/iu);
    } else {
      assert.match(text, /把这次 styled 的 snapshot\.frameId 作为样式 diff 基线保存/u);
      assert.match(text, /首次 styled 之前观察的 compact 帧没有样式数据/u);
      assert.match(text, /否则用 terminal_observe\(view:"compact"\) 观察并保存它的 snapshot\.frameId/u);
      assert.match(text, /若走 styled 分支，必须是 styled 帧或更晚的已跟踪帧/u);
      assert.match(text, /带你保存的 frameId/u);
    }
  }
});

test("headless 引擎：styles:true 反映 OSC 10/11 默认色并填充旁路，未请求时不产生新字段", async () => {
  const engine = await createHeadlessEngine({ cols: 20, rows: 2, onData() {} });
  try {
    await engine.write("\x1b]10;#112233\x07\x1b]11;#445566\x07\x1b[1mHi\x1b[0m \x1b[31mR\x1b[0m Plain");
    const options: FrameAccessOptions = { cells: false, styles: true };
    const snapshot = await engine.snapshot(1, options);
    assert.deepEqual(snapshot.cells, []);
    assert.deepEqual(snapshot.theme, { foreground: "#112233", background: "#445566" });
    assert.equal(snapshot.baselineBackground, "#445566");
    // 默认文字相对于新主题仍是默认样式（不输出）；调色板红色不变。
    assert.deepEqual(snapshot.styles, [
      { y: 0, x: 0, width: 2, text: "Hi", bold: true },
      { y: 0, x: 3, width: 1, text: "R", fg: "#cd0000" },
    ]);
    const grid = snapshotStyleGrid.get(options);
    assert.ok(grid);
    assert.deepEqual(grid.theme, { foreground: "#112233", background: "#445566" });
    assert.ok(grid.packed instanceof Float64Array);
    assert.equal(grid.packed.length, 40);
    // 打包 Float64Array：没有逐格调色板对象/ids；主题色仍是终端默认色，主背景基线取出现最多的有效背景。
    assert.equal("ids" in grid, false);
    assert.equal("palette" in grid, false);
    assert.equal(grid.baselineBackground, "#445566");
    assert.deepEqual(unpackVisualStyle(grid.packed[0]!), {
      fg: "#112233",
      bg: "#445566",
      bold: true,
      italic: false,
      underline: false,
      inverse: false,
    });
    // 调色板红格（x=3）：有效前景为 #cd0000、背景仍是主题背景基线。
    assert.deepEqual(unpackVisualStyle(grid.packed[3]!), {
      fg: "#cd0000",
      bg: "#445566",
      bold: false,
      italic: false,
      underline: false,
      inverse: false,
    });
    // 第 9 列（默认样式的 "Plain" 末尾）相对 OSC 10/11 修改后的主题仍是默认样式。
    assert.deepEqual(unpackVisualStyle(grid.packed[9]!), {
      fg: "#112233",
      bg: "#445566",
      bold: false,
      italic: false,
      underline: false,
      inverse: false,
    });

    // 未显式请求 styles 时不填旁路、不返回摘要字段。
    const plainOptions: FrameAccessOptions = { cells: false };
    const plain = await engine.snapshot(2, plainOptions);
    assert.equal("theme" in plain, false);
    assert.equal("baselineBackground" in plain, false);
    assert.equal("styles" in plain, false);
    assert.equal("stylesTruncated" in plain, false);
    assert.equal("stylesTruncated" in snapshot, false);
    assert.equal(snapshotStyleGrid.get(plainOptions), undefined);
  } finally {
    await engine.close();
  }
});

test("真实会话：styled 与 screenshot:true 同时保留样式摘要并正常落盘截图", { timeout: 60000 }, async (t) => {
  const { manager, id } = await launchFixture(t);
  const observed = await manager.observe(id, { view: "styled", screenshot: true });
  assert.ok(observed.screenshot);
  // 截图按需激活可视化层，但快照内容仍来自 headless 核心。
  assert.notEqual(observed.session.renderer, "headless");
  assert.equal(observed.screenshot.frameId, observed.snapshot.frameId);
  assert.deepEqual(observed.snapshot.theme, THEME);
  assert.deepEqual(observed.snapshot.styles, INITIAL_STYLES);
  assert.equal("stylesTruncated" in observed.snapshot, false);
  assert.deepEqual(observed.snapshot.cells, []);
  const png = await readFile(observed.screenshot.path);
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.ok(png.length > 8);
  const saved = JSON.parse(await readFile(observed.screenshot.path.replace(/\.png$/u, ".json"), "utf8")) as {
    snapshot: TerminalSnapshot;
  };
  assert.deepEqual(saved.snapshot.theme, THEME);
  assert.deepEqual(saved.snapshot.styles, INITIAL_STYLES);
  assert.deepEqual(saved.snapshot.cells, []);
});
