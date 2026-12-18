import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import type { IPty } from "node-pty";
import { diffSnapshots } from "../src/core/diff.js";
import { TuiLensError } from "../src/core/errors.js";
import { snapshotStyleGrid, unpackVisualStyle } from "../src/core/styles.js";
import type {
  CursorState,
  FrameAccessOptions,
  Observation,
  SnapshotDiff,
  SnapshotFrame,
  StyleRun,
  TerminalEngine,
  TerminalModes,
  TerminalSnapshot,
} from "../src/core/types.js";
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
  const artifactDir = await mkdtemp(join(tmpdir(), "tuilens-styled-reg-"));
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

/** 用独立选项对象请求样式快照并取回进程内旁路样式表。 */
async function snapshotStyles(
  engine: TerminalEngine,
  frameId: number,
  cells = false
): Promise<{ snapshot: TerminalSnapshot; grid: NonNullable<ReturnType<typeof snapshotStyleGrid.get>> }> {
  const options: FrameAccessOptions = { cells, styles: true };
  const snapshot = await engine.snapshot(frameId, options);
  const grid = snapshotStyleGrid.get(options);
  assert.ok(grid);
  return { snapshot, grid };
}

function frameOf(frameId: number, snapshot: TerminalSnapshot, styleGrid: SnapshotFrame["styleGrid"]): SnapshotFrame {
  return {
    frameId,
    cols: snapshot.cols,
    rows: snapshot.rows,
    lines: snapshot.lines,
    ...(styleGrid ? { styleGrid } : {}),
    cursor: snapshot.cursor,
    modes: snapshot.modes,
  };
}

/**
 * 轮询 diff 直到应用重绘后的目标状态出现：仅样式变化没有文本条件可等，
 * 而 PTY 输出分片可能先产生不含目标变化的帧号。最终返回满足条件的观察结果。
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
function legacySession(
  id: string,
  artifactDir: string,
  withSummary: boolean,
  onSnapshot?: (options?: FrameAccessOptions) => void,
  screenshotHook?: { bytes?: number; onCapture?: () => void }
): LegacyHandle {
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
      onSnapshot?.(options);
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
    screenshot: async () => {
      const bytes = screenshotHook?.bytes ?? 8;
      const png = Buffer.alloc(bytes, 0);
      png.set([137, 80, 78, 71, 13, 10, 26, 10]);
      screenshotHook?.onCapture?.();
      return { png, width: 30, height: 3 };
    },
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

test("headless 引擎：纯背景强调填充按调色板/256 色/RGB 保留，窄/低对比/主背景丢弃；基线取视口主背景", async () => {
  const engine = await createHeadlessEngine({ cols: 40, rows: 4, onData() {} });
  try {
    await engine.write(
      [
        "\x1b[44m          \x1b[0m", // 调色板 4 号蓝底，宽 10
        "\x1b[2;1H\x1b[48;5;24m            \x1b[0m", // 256 色索引 24 → #005f87，宽 12
        "\x1b[3;1H\x1b[48;2;0;119;255m        \x1b[0m", // 真彩色 #0077ff，宽 8
        "\x1b[48;2;40;40;80m     \x1b[0m", // 宽 5 的亮色块 → 窄，丢弃
        "\x1b[48;2;23;23;34m            \x1b[0m", // 宽 12 的 #171722，距主背景仅 11 → 低对比，丢弃
      ].join("")
    );
    const options: FrameAccessOptions = { cells: false, styles: true };
    const snapshot = await engine.snapshot(1, options);
    assert.deepEqual(snapshot.cells, []);
    assert.deepEqual(snapshot.theme, THEME);
    assert.equal(snapshot.baselineBackground, "#101114");
    assert.equal(snapshot.stylesTruncated, undefined);
    assert.deepEqual(snapshot.styles, [
      { y: 0, x: 0, width: 10, text: "", bg: "#0000ee" },
      { y: 1, x: 0, width: 12, text: "", bg: "#005f87" },
      { y: 2, x: 0, width: 8, text: "", bg: "#0077ff" },
    ]);
    const grid = snapshotStyleGrid.get(options);
    assert.ok(grid);
    assert.ok(grid.packed instanceof Float64Array);
    assert.equal(grid.packed.length, 40 * 4);
    assert.equal("ids" in grid, false);
    assert.equal("palette" in grid, false);
    assert.deepEqual(grid.theme, THEME);
    assert.equal(grid.baselineBackground, "#101114");
    // 有效色与背景基线在打包表里逐格可还原（含 fg/bg 已折算的有效显示色）。
    assert.deepEqual(unpackVisualStyle(grid.packed[0]!), {
      fg: "#d4d4d4",
      bg: "#0000ee",
      bold: false,
      italic: false,
      underline: false,
      inverse: false,
    });
    assert.equal(unpackVisualStyle(grid.packed[1 * 40 + 0]!).bg, "#005f87");
    assert.equal(unpackVisualStyle(grid.packed[2 * 40 + 20]!).bg, "#171722");
  } finally {
    await engine.close();
  }
});

test("headless 引擎：app 自绘统一主背景成为基线，文本 run 不重复 bg，theme 仍是终端默认色", async () => {
  const engine = await createHeadlessEngine({ cols: 20, rows: 3, onData() {} });
  try {
    const fill = Array.from({ length: 3 }, (_, y) => `\x1b[${y + 1};1H\x1b[48;2;15;15;23m${" ".repeat(20)}`).join("");
    await engine.write(fill);
    // 覆盖三个区域的文字/卡片：均显式带上 app 主背景 #0f0f17（除 CHIP 卡片用 #252540）。
    await engine.write(
      [
        "\x1b[1;1H\x1b[0m\x1b[48;2;15;15;23m\x1b[38;2;255;0;0mERROR",
        "\x1b[2;1H\x1b[0m\x1b[48;2;15;15;23m\x1b[1mTITLE",
        "\x1b[3;1H\x1b[0m\x1b[48;2;37;37;64m CHIP ",
      ].join("")
    );
    const options: FrameAccessOptions = { cells: false, styles: true };
    const snapshot = await engine.snapshot(1, options);
    // 视口主背景是投票选出的 app 主背景 #0f0f17（文字格 + 贴近主题的空白格都计入）；终端主题仍是默认 #101114。
    assert.deepEqual(snapshot.theme, THEME);
    assert.equal(snapshot.baselineBackground, "#0f0f17");
    const grid = snapshotStyleGrid.get(options);
    assert.ok(grid);
    assert.equal(grid.baselineBackground, "#0f0f17");
    assert.deepEqual(grid.theme, THEME);
    // app 统一底色不再在每个文本 run 上重复 bg；只有不同的卡片背景输出 bg。
    assert.deepEqual(snapshot.styles, [
      { y: 0, x: 0, width: 5, text: "ERROR", fg: "#ff0000" },
      { y: 1, x: 0, width: 5, text: "TITLE", bold: true },
      { y: 2, x: 0, width: 6, text: "CHIP", bg: "#252540" },
    ]);
    // 有效样式表记录的实际有效色：ERROR 是红字 #ff0000 叠在 app 主背景上。
    assert.deepEqual(unpackVisualStyle(grid.packed[0]!), {
      fg: "#ff0000",
      bg: "#0f0f17",
      bold: false,
      italic: false,
      underline: false,
      inverse: false,
    });
  } finally {
    await engine.close();
  }
});

test("headless 引擎：非 ASCII 空白（U+3000/NBSP）在真实 styled 输出中 text 与列宽自洽", async () => {
  const engine = await createHeadlessEngine({ cols: 20, rows: 2, onData() {} });
  try {
    // " \u3000Hi\u00a0 " = ASCII 空格 1 + U+3000 2 + H 1 + i 1 + NBSP 1 + ASCII 空格 1 = 7 列。
    await engine.write("\x1b[1m \u3000Hi\u00a0 \x1b[0m");
    const options: FrameAccessOptions = { cells: false, styles: true };
    const snapshot = await engine.snapshot(1, options);
    assert.deepEqual(snapshot.theme, THEME);
    assert.equal(snapshot.baselineBackground, THEME.background);
    assert.deepEqual(snapshot.styles, [{ y: 0, x: 1, width: 5, text: "\u3000Hi\u00a0", bold: true }]);
    const run = snapshot.styles![0]!;
    // 只裁掉首尾 ASCII 空格：输出 width=5 与 "\u3000"(2 列)+"H"(1)+"i"(1)+"\u00a0"(1) 完全一致。
    assert.equal(run.text, "\u3000Hi\u00a0");
    assert.equal(run.width, 5);
    assert.equal(run.x, 1);
    const grid = snapshotStyleGrid.get(options);
    assert.ok(grid);
    // 第 0 列（被裁掉的 ASCII 空格）与第 6 列（被裁掉的尾部 ASCII 空格）仍是加粗默认色；第 7 列已恢复默认。
    assert.equal(unpackVisualStyle(grid.packed[0]!).bold, true);
    assert.equal(unpackVisualStyle(grid.packed[6]!).bold, true);
    assert.equal(unpackVisualStyle(grid.packed[7]!).bold, false);
  } finally {
    await engine.close();
  }
});

test("真实样式夹具：动画帧之间 diff 不报任何装饰 styleChanges，styled 摘要不含动画噪声", {
  timeout: 60000,
}, async (t) => {
  const { manager, id } = await launchFixture(t);
  const styled = await manager.observe(id, { view: "styled" });
  assert.deepEqual(styled.snapshot.styles, INITIAL_STYLES);
  assert.equal(styled.snapshot.baselineBackground, THEME.background);
  // 开启跟踪后，其他视图仍剥离 theme/baselineBackground/styles/stylesTruncated。
  const fullAfterStyled = await manager.observe(id, { view: "full" });
  assertNoStyleSummary(fullAfterStyled.snapshot, "full after styled");
  const cellsAfterStyled = await manager.observe(id, { view: "cells" });
  assertNoStyleSummary(cellsAfterStyled.snapshot, "cells after styled");
  const styleText = styled.snapshot.styles!.map((run) => run.text).join("\n");
  // 彩色线框、盲文、星点、暗渐变空白、实心块都不进入摘要。
  assert.doesNotMatch(styleText, /[╭╮╰╯─⣾⣽█]/u);
  assert.doesNotMatch(styleText, /^[.+#]+$/mu);
  const baseFrame = styled.snapshot.frameId;
  // 等下一次（或更后）纯装饰动画帧：文本/光标/模式/可读样式都没变，diff 应保持 unchanged:true 且无任何样式字段。
  const animated = await waitForDiff(
    manager,
    id,
    baseFrame,
    (candidate) => candidate.targetFrameId > baseFrame && candidate.unchanged === true
  );
  assert.ok(animated.diff);
  assert.equal(animated.diff.unchanged, true);
  assert.ok(animated.diff.targetFrameId > baseFrame);
  assert.deepEqual(animated.diff.changedLines, []);
  for (const key of ["styleChanges", "styleChangesTruncated", "themeChanged", "changedRegion"]) {
    assert.equal(key in animated.diff, false, key);
  }
  const again = await manager.observe(id, { view: "styled" });
  assert.deepEqual(again.snapshot.styles, styled.snapshot.styles);
  assert.equal(again.session.renderer, "headless");
  assertNoStyleSummary(animated.snapshot, "animation diff");
  const require = createRequire(import.meta.url);
  assert.equal(require.cache[require.resolve("playwright-core")], undefined);
});

test("真实会话：按需开启样式跟踪；未 styled 的 compact/diff 只做文本比较，styled 后 inputAndWait 返回的 compact 帧可作样式 diff 基线", {
  timeout: 60000,
}, async (t) => {
  // 无动画的确定性菜单：初始反显 Option A、绿色 STATUS；Right 只移动反显，t 只切换 STATUS 颜色，Left 移回。
  const script = String.raw`process.stdin.setRawMode(true);let selected=0,statusRed=false;const park="\x1b[2;1H\x1b[?25h";function status(){return statusRed?"\x1b[31mRED\x1b[0m":"\x1b[32mSTATUS\x1b[0m";}function menu(){const a=" Option A ",b=" Option B ";return "  "+(selected===0?"\x1b[7m"+a+"\x1b[0m":a)+"  "+(selected===1?"\x1b[7m"+b+"\x1b[0m":b);}function drawAll(){process.stdout.write("\x1b[?25l\x1b[2J\x1b[1;1H"+status()+"\x1b[3;1H"+menu()+park);}function drawMenu(){process.stdout.write("\x1b[?25l\x1b[3;1H\x1b[0m"+menu()+park);}function drawStatus(){process.stdout.write("\x1b[?25l\x1b[1;1H\x1b[0m\x1b[2K"+status()+park);}drawAll();process.stdin.on("data",(d)=>{const s=d.toString();for(let i=0;i<s.length;i+=1){if(s.startsWith("\x1b[C",i)){selected=1;drawMenu();i+=2;}else if(s.startsWith("\x1b[D",i)){selected=0;drawMenu();i+=2;}else if(s[i]==="t"){statusRed=!statusRed;drawStatus();}}});process.stdin.resume();`;
  const artifactDir = await mkdtemp(join(tmpdir(), "tuilens-on-demand-"));
  const manager = new SessionManager({ artifactDir });
  t.after(async () => {
    await manager.closeAll();
    await rm(artifactDir, { recursive: true, force: true, maxRetries: 5 });
  });
  const { id } = await manager.launch({ command: process.execPath, args: ["-e", script], cols: 32, rows: 5 });
  await manager.wait(id, {
    conditions: [
      { kind: "text", text: "STATUS" },
      { kind: "text", text: "Option A" },
      { kind: "cursor", x: 0, y: 1, visible: true },
    ],
    timeoutMs: 10000,
  });

  // 1) 从未使用 styled：compact 不产生样式字段；随后 Right 造成的纯样式变化在 diff 中完全不可见（退化为旧文本 diff）。
  const compact = await manager.observe(id);
  assert.equal(compact.session.renderer, "headless");
  assertNoStyleSummary(compact.snapshot, "compact before styled");
  assert.deepEqual(compact.snapshot.cells, []);
  const baseline = compact.snapshot.frameId;
  await manager.input(id, { type: "key", key: "Right" });
  // PTY 分片可能先产生重绘中的中间帧；等完整重绘后的帧：纯样式变化在旧文本 diff 下 unchanged 仍为 true。
  const beforeTracking = await waitForDiff(
    manager,
    id,
    baseline,
    (candidate) => candidate.targetFrameId > baseline && candidate.unchanged === true
  );
  const textOnly = beforeTracking.diff!;
  assert.ok(textOnly.targetFrameId > baseline);
  assert.equal(textOnly.unchanged, true);
  assert.deepEqual(textOnly.changedLines, []);
  for (const key of ["styleChanges", "styleChangesTruncated", "themeChanged", "changedRegion"]) {
    assert.equal(key in textOnly, false, key);
  }
  assertNoStyleSummary(beforeTracking.snapshot, "diff before styled");

  // 2) 首次 styled 开启会话级样式跟踪：反显选中项已移到 Option B。
  const styled = await manager.observe(id, { view: "styled" });
  assert.deepEqual(styled.snapshot.theme, THEME);
  assert.deepEqual(styled.snapshot.styles, [
    { y: 0, x: 0, width: 6, text: "STATUS", fg: "#00cd00" },
    { y: 2, x: 14, width: 10, text: "Option B", inverse: true },
  ]);
  const styledFrame = styled.snapshot.frameId;

  // 旧的非跟踪 compact 帧作 base、即使目标帧已带样式表：仍退化为文本 diff，不报 styleChanges/themeChanged。
  const againstLegacy = await waitForDiff(manager, id, baseline, (candidate) => candidate.targetFrameId > baseline);
  assert.equal(againstLegacy.diff?.unchanged, true);
  assert.deepEqual(againstLegacy.diff?.changedLines, []);
  assert.equal("styleChanges" in (againstLegacy.diff ?? {}), false);
  assert.equal("themeChanged" in (againstLegacy.diff ?? {}), false);

  // 3) inputAndWait 内部观察返回的是 compact 帧（不携带样式字段），但会话已开启跟踪，因此该帧历史里保留了样式表。
  // 条件等到状态行真正从 STATUS 重绘为 RED：PTY 分片可能先产生不含目标重绘的帧号，避免把旧的绿色状态当作基线。
  const waited = await manager.inputAndWait(id, { type: "text", text: "t" }, undefined, {
    conditions: [{ kind: "text", text: "RED" }],
    timeoutMs: 5000,
  });
  const compactObservation = waited.observation;
  assert.equal(compactObservation.session.renderer, "headless");
  assertNoStyleSummary(compactObservation.snapshot, "inputAndWait compact after styled");
  assert.deepEqual(compactObservation.snapshot.cells, []);
  assert.match(compactObservation.snapshot.text, /Option B/u);
  assert.match(compactObservation.snapshot.text, /\bRED\b/u);
  const trackedCompactFrame = compactObservation.snapshot.frameId;
  assert.ok(trackedCompactFrame >= styledFrame);

  // 4) 以 inputAndWait 返回的 compact 帧作为 diff 基线：Left 只移动反显（STATUS 已是红色，不再变化），
  //    styleChanges 仍准确报告 Option A/B 两段。
  await manager.input(id, { type: "key", key: "Left" });
  const expected = [
    { y: 2, x: 2, width: 10, text: "Option A", before: {}, after: { inverse: true } },
    { y: 2, x: 14, width: 10, text: "Option B", before: { inverse: true }, after: {} },
  ];
  const moved = await waitForDiff(
    manager,
    id,
    trackedCompactFrame,
    (candidate) =>
      candidate.unchanged === false &&
      candidate.changedLines.length === 0 &&
      isDeepStrictEqual(candidate.styleChanges, expected)
  );
  const d = moved.diff!;
  assert.equal(d.unchanged, false);
  assert.equal(d.baseFrameId, trackedCompactFrame);
  assert.ok(d.targetFrameId > trackedCompactFrame);
  assert.deepEqual(d.changedLines, []);
  assert.deepEqual(d.changedRegion, { x: 2, y: 2, width: 22, height: 1 });
  assert.equal(d.styleChangesTruncated, undefined);
  assert.deepEqual(d.styleChanges, expected);
  assertNoStyleSummary(moved.snapshot, "diff after styled tracking");
  const require = createRequire(import.meta.url);
  assert.equal(require.cache[require.resolve("playwright-core")], undefined);
});

test("真实会话：stylesTruncated 由信号优先级决定取舍，后出现的反显/下划线/背景/加粗/斜体替换早先低价值前景段", {
  timeout: 60000,
}, async (t) => {
  // 7 行 × 24 个红绿交替单字词 = 168 个仅前景色（优先级 50）的候选，超过 128 段预算；
  // 底部依次是反显(100)、下划线(95)、背景徽章(90)、加粗(80)、斜体(60)。
  const script = String.raw`let s="";for(let y=0;y<7;y++){s+="\x1b["+(y+1)+";1H";for(let i=0;i<24;i++)s+="\x1b["+(i%2?"32":"31")+"mx\x1b[0m";}s+="\x1b[8;1H\x1b[0m\x1b[7mSELECTED\x1b[0m";s+="\x1b[9;1H\x1b[0m\x1b[4mLINK\x1b[0m";s+="\x1b[10;1H\x1b[0m\x1b[48;2;200;30;30mBADGE\x1b[0m";s+="\x1b[11;1H\x1b[0m\x1b[1mTITLE\x1b[0m";s+="\x1b[12;1H\x1b[0m\x1b[3mNOTE\x1b[0m";s+="\x1b[13;1H";process.stdout.write(s);setInterval(()=>{},1000);`;
  const artifactDir = await mkdtemp(join(tmpdir(), "tuilens-priority-"));
  const manager = new SessionManager({ artifactDir });
  t.after(async () => {
    await manager.closeAll();
    await rm(artifactDir, { recursive: true, force: true, maxRetries: 5 });
  });
  const { id } = await manager.launch({ command: process.execPath, args: ["-e", script], cols: 60, rows: 13 });
  await manager.wait(id, { conditions: [{ kind: "cursor", x: 0, y: 12, visible: true }], timeoutMs: 10000 });

  const styled = await manager.observe(id, { view: "styled" });
  assert.equal(styled.session.renderer, "headless");
  assert.deepEqual(styled.snapshot.theme, THEME);
  assert.equal(styled.snapshot.stylesTruncated, true);
  const runs = styled.snapshot.styles ?? [];
  assert.equal(runs.length, 128);
  // 前 123 段是保留下来的最早低优先级前景段（y0..y4 整行 120 + y5 的 x0..2）；尾部 5 段让位给高优先级信号。
  const foreground: StyleRun[] = [];
  for (let index = 0; index < 123; index += 1) {
    const y = Math.floor(index / 24);
    const x = index % 24;
    foreground.push({ y, x, width: 1, text: "x", fg: index % 2 === 0 ? "#cd0000" : "#00cd00" });
  }
  assert.deepEqual(runs.slice(0, 123), foreground);
  // 最终仍按 row-major 输出：底部重要信号按各自行号排在低优先级段之后。
  assert.deepEqual(runs.slice(123), [
    { y: 7, x: 0, width: 8, text: "SELECTED", inverse: true },
    { y: 8, x: 0, width: 4, text: "LINK", underline: true },
    { y: 9, x: 0, width: 5, text: "BADGE", bg: "#c81e1e" },
    { y: 10, x: 0, width: 5, text: "TITLE", bold: true },
    { y: 11, x: 0, width: 4, text: "NOTE", italic: true },
  ]);
  // 晚到的低优先级前景段（被淘汰的 y5 x3..23、y6 全部）不在摘要中。
  assert.equal(
    runs.some((run) => run.fg !== undefined && run.y > 5),
    false
  );
  assert.equal(
    runs.some((run) => run.fg !== undefined && run.y === 5 && run.x > 2),
    false
  );
  const require = createRequire(import.meta.url);
  assert.equal(require.cache[require.resolve("playwright-core")], undefined);
});

test("真实会话：OSC 11 切换主题后 diff.themeChanged 报告前后主题，after 相对旧主题给出实际新有效色", {
  timeout: 60000,
}, async (t) => {
  const script = String.raw`process.stdin.setRawMode(true);process.stdout.write("\x1b[32mSTATUS\x1b[0m Report\x1b[2;1H");process.stdin.on("data",(d)=>{if(d.toString().includes("b")){process.stdout.write("\x1b]11;#fdf6e3\x07\x1b[2;1H");}});process.stdin.resume();`;
  const artifactDir = await mkdtemp(join(tmpdir(), "tuilens-osc-theme-"));
  const manager = new SessionManager({ artifactDir });
  t.after(async () => {
    await manager.closeAll();
    await rm(artifactDir, { recursive: true, force: true, maxRetries: 5 });
  });
  const { id } = await manager.launch({ command: process.execPath, args: ["-e", script], cols: 30, rows: 4 });
  await manager.wait(id, { conditions: [{ kind: "cursor", x: 0, y: 1, visible: true }], timeoutMs: 10000 });
  const base = await manager.observe(id, { view: "styled" });
  const baseFrame = base.snapshot.frameId;
  assert.deepEqual(base.snapshot.theme, THEME);
  assert.equal(base.snapshot.baselineBackground, THEME.background);
  assert.deepEqual(base.snapshot.styles, [{ y: 0, x: 0, width: 6, text: "STATUS", fg: "#00cd00" }]);

  // 输入 b 只触发 OSC 11 动态改色（背景 #101114 → #fdf6e3），不改变任何字符。
  await manager.input(id, { type: "text", text: "b" });
  const changed = await waitForDiff(manager, id, baseFrame, (candidate) => candidate.themeChanged !== undefined);
  const d = changed.diff!;
  assert.equal(d.unchanged, false);
  assert.deepEqual(d.changedLines, []);
  assert.deepEqual(d.themeChanged, {
    before: { foreground: "#d4d4d4", background: "#101114" },
    after: { foreground: "#d4d4d4", background: "#fdf6e3" },
  });
  // 默认格投票基线随新主题背景变化，baselineChanged 同样报告主背景基线切换。
  assert.deepEqual(d.baselineChanged, { before: "#101114", after: "#fdf6e3" });
  assert.equal(d.styleChangesTruncated, undefined);
  const changes = d.styleChanges ?? [];
  // STATUS：旧主题下是绿字默认底 → {fg}；新主题下绿字落在亮底上，after 相对旧主题必须同时给出实际新 bg。
  const status = changes.find((change) => change.text === "STATUS");
  assert.ok(status, JSON.stringify(changes));
  assert.equal(status.x, 0);
  assert.ok(status.width >= 6);
  assert.deepEqual(status.before, { fg: "#00cd00" });
  assert.deepEqual(status.after, { fg: "#00cd00", bg: "#fdf6e3" });
  // 默认文字 Report：旧主题下 {}，新主题下实际显示为亮底，after 不再是 {}。
  const report = changes.find((change) => change.text === "Report");
  assert.ok(report, JSON.stringify(changes));
  assert.deepEqual(report.before, {});
  assert.deepEqual(report.after, { bg: "#fdf6e3" });
  // 所有输出的 after 都相对旧主题；没有任何一段出现两个相同空描述符的“无信息”变化。
  for (const change of changes) {
    assert.ok(Object.keys(change.before).length + Object.keys(change.after).length > 0, JSON.stringify(change));
    assert.notDeepEqual(change.before, change.after);
  }
  assert.ok(d.changedRegion && d.changedRegion.y === 0 && d.changedRegion.height === 1);
  assertNoStyleSummary(changed.snapshot, "theme diff");

  // 之后的 styled 摘要使用新主题作为有效基线：STATUS 仍是绿字，bg 不再偏离基线。
  const after = await manager.observe(id, { view: "styled" });
  assert.deepEqual(after.snapshot.theme, { foreground: "#d4d4d4", background: "#fdf6e3" });
  assert.equal(after.snapshot.baselineBackground, "#fdf6e3");
  assert.deepEqual(after.snapshot.styles, [{ y: 0, x: 0, width: 6, text: "STATUS", fg: "#00cd00" }]);
});

test("会话按需开启样式跟踪：首次 styled 之前 compact/full/cells/diff 均不请求 styles，之后所有 observe 都请求", async (t) => {
  const artifactDir = await mkdtemp(join(tmpdir(), "tuilens-tracking-"));
  const handle = legacySession("legacy-tracking", artifactDir, true);
  t.after(async () => {
    await handle.session.close();
    await rm(artifactDir, { recursive: true, force: true, maxRetries: 5 });
  });
  handle.emit("first");
  const compact = await handle.session.observe({ view: "compact" });
  assertNoStyleSummary(compact.snapshot, "compact before styled");
  const frameId = compact.snapshot.frameId;
  const full = await handle.session.observe({ view: "full" });
  assertNoStyleSummary(full.snapshot, "full before styled");
  const cells = await handle.session.observe({ view: "cells" });
  assertNoStyleSummary(cells.snapshot, "cells before styled");
  const diff = await handle.session.observe({ view: "diff", fromFrameId: frameId });
  assert.equal(diff.diff?.unchanged, true);
  assert.equal(diff.diff?.styleChanges, undefined);
  assertNoStyleSummary(diff.snapshot, "diff before styled");
  // 未跟踪的默认 diff 保持旧轻量路径：不请求 styles，也不请求 cells（仅靠 lineCells 旁路做文本 diff）。
  assert.deepEqual(handle.calls.slice(0, 4), [
    { styles: false, cells: false },
    { styles: false, cells: false },
    { styles: false, cells: true },
    { styles: false, cells: false },
  ]);

  // 首次 styled 开启跟踪；该次观察本身请求 styles，但 styled 仍不含字符格。
  const styled = await handle.session.observe({ view: "styled" });
  assert.deepEqual(styled.snapshot.theme, THEME);
  assert.deepEqual(styled.snapshot.styles, [{ y: 0, x: 0, width: 1, text: "x", fg: "#cd0000" }]);
  assert.deepEqual(styled.snapshot.cells, []);
  // 开启后整个会话后续的 compact/full/cells/diff 都采集样式，但非 styled 视图仍剥离样式字段。
  const afterCompact = await handle.session.observe({ view: "compact" });
  assertNoStyleSummary(afterCompact.snapshot, "compact after styled");
  const afterFull = await handle.session.observe({ view: "full" });
  assertNoStyleSummary(afterFull.snapshot, "full after styled");
  const afterCells = await handle.session.observe({ view: "cells" });
  assertNoStyleSummary(afterCells.snapshot, "cells after styled");
  handle.emit("\nsecond");
  const diffAfter = await handle.session.observe({ view: "diff", fromFrameId: styled.snapshot.frameId });
  assert.equal(diffAfter.diff?.unchanged, false);
  assertNoStyleSummary(diffAfter.snapshot, "diff after styled");
  // 开启跟踪后才请求 styles；diff 也在此后才额外请求 cells 做字素对齐与附带目标文本。
  assert.deepEqual(handle.calls.slice(4), [
    { styles: true, cells: false },
    { styles: true, cells: false },
    { styles: true, cells: false },
    { styles: true, cells: true },
    { styles: true, cells: true },
  ]);
});

test("headless 引擎：主背景投票只计非反显格——可见字形计票、近主题空白计票、高对比空白不篡位、平票主题优先", async () => {
  // 12 蓝填充 + 8 默认空白：蓝填充是高对比空白不投票，默认空白 8 票 → 基线默认；仅蓝 12 报告填充。
  {
    const engine = await createHeadlessEngine({ cols: 20, rows: 1, onData() {} });
    try {
      await engine.write(`\x1b[44m${" ".repeat(12)}\x1b[0m${" ".repeat(8)}`);
      const { snapshot, grid } = await snapshotStyles(engine, 1);
      assert.deepEqual(snapshot.theme, THEME);
      assert.equal(snapshot.baselineBackground, "#101114");
      assert.equal(grid.baselineBackground, "#101114");
      assert.deepEqual(snapshot.styles, [{ y: 0, x: 0, width: 12, text: "", bg: "#0000ee" }]);
      assert.equal(snapshot.stylesTruncated, undefined);
    } finally {
      await engine.close();
    }
  }
  // 6 蓝底可见字形 vs 6 默认可见字形：票数 6/6 平票 → 主题背景优先，强调蓝不赢。
  {
    const engine = await createHeadlessEngine({ cols: 12, rows: 1, onData() {} });
    try {
      await engine.write("\x1b[44mXXXXXX\x1b[0mYYYYYY");
      const { snapshot, grid } = await snapshotStyles(engine, 1);
      assert.equal(snapshot.baselineBackground, "#101114");
      assert.equal(grid.baselineBackground, "#101114");
      assert.deepEqual(snapshot.styles, [{ y: 0, x: 0, width: 6, text: "XXXXXX", bg: "#0000ee" }]);
    } finally {
      await engine.close();
    }
  }
  // 3 行反显空白 + 1 行默认文字：反显格不投票；基线保持默认，Plain 不报 bg，只有反显段。
  {
    const engine = await createHeadlessEngine({ cols: 10, rows: 4, onData() {} });
    try {
      const inverseRows = Array.from({ length: 3 }, (_, y) => `\x1b[${y + 1};1H\x1b[7m${" ".repeat(10)}\x1b[0m`).join(
        ""
      );
      await engine.write(`${inverseRows}\x1b[4;1HPlain\x1b[0m`);
      const { snapshot, grid } = await snapshotStyles(engine, 1);
      assert.equal(snapshot.baselineBackground, "#101114");
      assert.equal(grid.baselineBackground, "#101114");
      assert.deepEqual(snapshot.styles, [
        { y: 0, x: 0, width: 10, text: "", inverse: true },
        { y: 1, x: 0, width: 10, text: "", inverse: true },
        { y: 2, x: 0, width: 10, text: "", inverse: true },
      ]);
      assert.equal(
        snapshot.styles?.some((run) => run.text.includes("Plain") || run.bg !== undefined),
        false
      );
    } finally {
      await engine.close();
    }
  }
  // 整屏纯红空白填充：高对比空白全部不投票 → 无票回退主题默认；红色填充仍作为强调填充逐个 run 报告。
  {
    const engine = await createHeadlessEngine({ cols: 20, rows: 2, onData() {} });
    try {
      const blank = await snapshotStyles(engine, 0, true);
      assert.deepEqual(blank.snapshot.styles, []);
      await engine.write(`\x1b[48;2;205;0;0m${" ".repeat(20)}\x1b[2;1H${" ".repeat(20)}\x1b[0m`);
      const { snapshot, grid } = await snapshotStyles(engine, 1, true);
      assert.deepEqual(snapshot.theme, THEME);
      assert.equal(snapshot.baselineBackground, "#101114");
      assert.equal(grid.baselineBackground, "#101114");
      assert.deepEqual(snapshot.styles, [
        { y: 0, x: 0, width: 20, text: "", bg: "#cd0000" },
        { y: 1, x: 0, width: 20, text: "", bg: "#cd0000" },
      ]);
      // 整屏红色强调填充在 diff 中可见（两行各一段），基线仍是终端默认，不触发 baselineChanged。
      const diff = diffSnapshots(frameOf(0, blank.snapshot, blank.grid), frameOf(1, snapshot, grid), snapshot.cells);
      assert.equal(diff.unchanged, false);
      assert.equal("baselineChanged" in diff, false);
      assert.deepEqual(diff.styleChanges, [
        { y: 0, x: 0, width: 20, before: {}, after: { bg: "#cd0000" } },
        { y: 1, x: 0, width: 20, before: {}, after: { bg: "#cd0000" } },
      ]);
    } finally {
      await engine.close();
    }
  }
  // 白底 app：可见文字的白色背景计票（Warning 7 + ERROR 5 = 12 票），空白白色填充不计票；
  // 基线暴露为 #ffffff；默认样式 Warning 相对白底基线省略，红 ERROR 只报 fg。
  {
    const engine = await createHeadlessEngine({ cols: 20, rows: 1, onData() {} });
    try {
      await engine.write(
        "\x1b[48;2;255;255;255mWarning\x1b[38;2;255;0;0mERROR\x1b[0m\x1b[48;2;255;255;255m" + " ".repeat(8)
      );
      const { snapshot, grid } = await snapshotStyles(engine, 1);
      assert.deepEqual(snapshot.theme, THEME);
      assert.equal(snapshot.baselineBackground, "#ffffff");
      assert.equal(grid.baselineBackground, "#ffffff");
      assert.deepEqual(snapshot.styles, [{ y: 0, x: 7, width: 5, text: "ERROR", fg: "#ff0000" }]);
    } finally {
      await engine.close();
    }
  }
  // DevKit 类 app 底色 #0f0f17 同时出现在文字格与贴近主题的空白格：两处都计票，基线仍是 #0f0f17。
  {
    const engine = await createHeadlessEngine({ cols: 12, rows: 2, onData() {} });
    try {
      await engine.write(`\x1b[1;1H\x1b[48;2;15;15;23m\x1b[1mTITLE${" ".repeat(7)}\x1b[2;1H${" ".repeat(12)}\x1b[0m`);
      const { snapshot } = await snapshotStyles(engine, 1);
      assert.deepEqual(snapshot.theme, THEME);
      assert.equal(snapshot.baselineBackground, "#0f0f17");
      assert.deepEqual(snapshot.styles, [{ y: 0, x: 0, width: 5, text: "TITLE", bold: true }]);
    } finally {
      await engine.close();
    }
  }
});

test("headless 引擎：统一自绘底色 #0f0f17→#202020 全屏变化输出 baselineChanged 且 unchanged=false", async () => {
  const cols = 20;
  const rows = 2;
  const paint = (background: string): string =>
    `\x1b[1;1H\x1b[0m\x1b[48;2;${background}mWARNING${" ".repeat(13)}\x1b[2;1H${" ".repeat(20)}`;
  const engine = await createHeadlessEngine({ cols, rows, onData() {} });
  try {
    await engine.write(paint("15;15;23"));
    const a = await snapshotStyles(engine, 1);
    assert.equal(a.snapshot.baselineBackground, "#0f0f17");
    assert.deepEqual(a.snapshot.theme, THEME);
    assert.deepEqual(a.snapshot.styles, []);

    // 文字与空白都改涂 #202020；空白的通道差 16 < 24 仍计入 app 底色票。
    await engine.write(paint("32;32;32"));
    const b = await snapshotStyles(engine, 2, true);
    assert.equal(b.snapshot.baselineBackground, "#202020");
    assert.deepEqual(b.snapshot.theme, THEME);
    assert.deepEqual(b.snapshot.styles, []);

    const diff = diffSnapshots(frameOf(1, a.snapshot, a.grid), frameOf(2, b.snapshot, b.grid), b.snapshot.cells);
    assert.equal(diff.unchanged, false);
    assert.deepEqual(diff.changedLines, []);
    assert.deepEqual(diff.baselineChanged, { before: "#0f0f17", after: "#202020" });
    assert.equal("themeChanged" in diff, false);
    // WARNING 文字的有效背景确实变化，按可读文本报告；基线切换本身即使无任何可读变化也会输出。
    assert.deepEqual(diff.styleChanges, [
      { y: 0, x: 0, width: 20, text: "WARNING", before: { bg: "#0f0f17" }, after: { bg: "#202020" } },
    ]);
  } finally {
    await engine.close();
  }
});

test("headless 引擎：纯空白强调填充增长/收缩/整段换色按完整连续范围报告实际变化列", async () => {
  const cols = 20;
  const paint = (bgSgr: string, width: number): string =>
    `\x1b[1;1H\x1b[0m  \x1b[${bgSgr}m${" ".repeat(width)}\x1b[0m${" ".repeat(cols - 2 - width)}`;
  const engine = await createHeadlessEngine({ cols, rows: 1, onData() {} });
  try {
    // 基线 8 列蓝填充（x=2..9）。
    await engine.write(paint("44", 8));
    const a = await snapshotStyles(engine, 1, true);
    assert.equal(a.snapshot.baselineBackground, "#101114");
    assert.deepEqual(a.snapshot.styles, [{ y: 0, x: 2, width: 8, text: "", bg: "#0000ee" }]);
    // 增长到 12 列（x=2..13）：变化增量 4 列 <6，但完整目标填充宽 12 → 报告新增的 x=10..13。
    await engine.write(paint("44", 12));
    const b = await snapshotStyles(engine, 2, true);
    assert.deepEqual(b.snapshot.styles, [{ y: 0, x: 2, width: 12, text: "", bg: "#0000ee" }]);
    const growth = diffSnapshots(frameOf(1, a.snapshot, a.grid), frameOf(2, b.snapshot, b.grid), b.snapshot.cells);
    assert.deepEqual(growth.styleChanges, [{ y: 0, x: 10, width: 4, before: {}, after: { bg: "#0000ee" } }]);
    assert.equal(growth.styleChangesTruncated, undefined);
    assert.equal("baselineChanged" in growth, false);
    assert.deepEqual(growth.changedRegion, { x: 10, y: 0, width: 4, height: 1 });
    // 收缩回 8 列：报告消失的 x=10..13。
    await engine.write(paint("44", 8));
    const c = await snapshotStyles(engine, 3, true);
    const shrink = diffSnapshots(frameOf(2, b.snapshot, b.grid), frameOf(3, c.snapshot, c.grid), c.snapshot.cells);
    assert.deepEqual(shrink.styleChanges, [{ y: 0, x: 10, width: 4, before: { bg: "#0000ee" }, after: {} }]);
    // 整段换色 8 列蓝 → 绿：报告全宽 8 及前后背景。
    await engine.write(paint("48;2;0;205;0", 8));
    const d = await snapshotStyles(engine, 4, true);
    assert.deepEqual(d.snapshot.styles, [{ y: 0, x: 2, width: 8, text: "", bg: "#00cd00" }]);
    const recolored = diffSnapshots(frameOf(3, c.snapshot, c.grid), frameOf(4, d.snapshot, d.grid), d.snapshot.cells);
    assert.deepEqual(recolored.styleChanges, [
      { y: 0, x: 2, width: 8, before: { bg: "#0000ee" }, after: { bg: "#00cd00" } },
    ]);
  } finally {
    await engine.close();
  }
});

test("headless 引擎真实屏：逐格变色真彩 █ 噪声不挤占 styled 摘要与 diff，STATUS/反显移动完整保留", async () => {
  const cols = 60;
  const rows = 10;
  const frame = (phase: number, selected: number): string => {
    let out = "\x1b[0m\x1b[2J\x1b[H";
    for (let y = 0; y < 6; y += 1) {
      out += `\x1b[${y + 1};1H`;
      for (let x = 0; x < cols; x += 1) {
        const seed = (y * cols + x) * 2654435761 + phase * 40503;
        const fg = seed & 0xffffff;
        // 真彩前景 █，默认背景（fg!==bg），每格逐帧变色；每格颜色不同 → 每格独立 width=1 run。
        out += `\x1b[0m\x1b[38;2;${(fg >> 16) & 0xff};${(fg >> 8) & 0xff};${fg & 0xff}m█`;
      }
    }
    out += `\x1b[7;1H\x1b[0m\x1b[32mSTATUS\x1b[0m`;
    const a = " Option A ";
    const b = " Option B ";
    out += `\x1b[8;1H\x1b[0m  ${selected === 0 ? `\x1b[7m${a}\x1b[0m` : a}  ${selected === 1 ? `\x1b[7m${b}\x1b[0m` : b}`;
    out += "\x1b[10;1H\x1b[0m";
    return out;
  };
  const engine = await createHeadlessEngine({ cols, rows, onData() {} });
  try {
    await engine.write(frame(0, 0));
    const first = await snapshotStyles(engine, 1, true);
    assert.deepEqual(first.snapshot.theme, THEME);
    assert.equal(first.snapshot.baselineBackground, THEME.background);
    assert.equal(first.snapshot.stylesTruncated, undefined);
    // 单格彩色 █ 全部过滤；STATUS 与反显 Option A 不被挤出：正好两段。
    assert.deepEqual(first.snapshot.styles, [
      { y: 6, x: 0, width: 6, text: "STATUS", fg: "#00cd00" },
      { y: 7, x: 2, width: 10, text: "Option A", inverse: true },
    ]);

    await engine.write(frame(1, 1));
    const second = await snapshotStyles(engine, 2, true);
    assert.equal(second.snapshot.stylesTruncated, undefined);
    assert.deepEqual(second.snapshot.styles, [
      { y: 6, x: 0, width: 6, text: "STATUS", fg: "#00cd00" },
      { y: 7, x: 14, width: 10, text: "Option B", inverse: true },
    ]);

    const diff = diffSnapshots(
      frameOf(1, first.snapshot, first.grid),
      frameOf(2, second.snapshot, second.grid),
      second.snapshot.cells
    );
    assert.equal(diff.unchanged, false);
    assert.equal(diff.styleChangesTruncated, undefined);
    assert.deepEqual(diff.styleChanges, [
      { y: 7, x: 2, width: 10, text: "Option A", before: { inverse: true }, after: {} },
      { y: 7, x: 14, width: 10, text: "Option B", before: {}, after: { inverse: true } },
    ]);
    assert.deepEqual(diff.changedRegion, { x: 2, y: 7, width: 22, height: 1 });
    assert.equal("baselineChanged" in diff, false);
  } finally {
    await engine.close();
  }
});

test("headless 引擎真实屏：同字形 █ 亮暗进度与空格未填充进度的增长/收缩/消失按完整块游程报告实际变化列", async () => {
  const cols = 20;
  const bright = "\x1b[38;2;0;119;255m";
  const dark = "\x1b[38;2;80;80;90m";
  const engine = await createHeadlessEngine({ cols, rows: 1, onData() {} });
  const frameFrom = (frameId: number, item: Awaited<ReturnType<typeof snapshotStyles>>): SnapshotFrame => {
    const line = item.snapshot.lines[0] ?? "";
    const lineCells = /[^\x00-\x7f]/u.test(line)
      ? new Map<number, readonly string[]>([[0, Array.from(line)]])
      : undefined;
    return {
      frameId,
      cols,
      rows: 1,
      lines: item.snapshot.lines,
      ...(lineCells ? { lineCells } : {}),
      styleGrid: item.grid,
      cursor: item.snapshot.cursor,
      modes: item.snapshot.modes,
    };
  };
  try {
    // 同字形 █ 20 格：亮蓝 8 + 暗灰 12 → 亮蓝 9 + 暗灰 11。只改边界 1 列，但完整亮/暗游程都 >=6 → 可读。
    const paintTwoTone = (brightCount: number): string =>
      `\x1b[1;1H\x1b[0m${bright}${"█".repeat(brightCount)}${dark}${"█".repeat(cols - brightCount)}\x1b[0m`;
    await engine.write(paintTwoTone(8));
    const a = await snapshotStyles(engine, 1, true);
    assert.deepEqual(a.snapshot.styles, [
      { y: 0, x: 0, width: 8, text: "████████", fg: "#0077ff" },
      { y: 0, x: 8, width: 12, text: "████████████", fg: "#50505a" },
    ]);
    await engine.write(paintTwoTone(9));
    const b = await snapshotStyles(engine, 2, true);
    assert.deepEqual(b.snapshot.styles, [
      { y: 0, x: 0, width: 9, text: "█████████", fg: "#0077ff" },
      { y: 0, x: 9, width: 11, text: "███████████", fg: "#50505a" },
    ]);
    const growth = diffSnapshots(frameFrom(1, a), frameFrom(2, b), b.snapshot.cells);
    assert.equal(growth.unchanged, false);
    assert.deepEqual(growth.changedLines, []);
    assert.deepEqual(growth.styleChanges, [
      { y: 0, x: 8, width: 1, text: "█", before: { fg: "#50505a" }, after: { fg: "#0077ff" } },
    ]);
    assert.equal(growth.styleChangesTruncated, undefined);
    assert.deepEqual(growth.changedRegion, { x: 8, y: 0, width: 1, height: 1 });

    // 反向：亮蓝 9→8（暗灰段 11→12），只报边界 x=8 的亮→暗变化。
    await engine.write(paintTwoTone(8));
    const c = await snapshotStyles(engine, 3, true);
    const shrinkTone = diffSnapshots(frameFrom(2, b), frameFrom(3, c), c.snapshot.cells);
    assert.equal(shrinkTone.unchanged, false);
    assert.deepEqual(shrinkTone.styleChanges, [
      { y: 0, x: 8, width: 1, text: "█", before: { fg: "#0077ff" }, after: { fg: "#50505a" } },
    ]);
  } finally {
    await engine.close();
  }

  // 空格未填充进度：统一亮蓝 █ 块 + 默认样式空格。
  const progressEngine = await createHeadlessEngine({ cols, rows: 1, onData() {} });
  const paintProgress = (count: number): string =>
    `\x1b[1;1H\x1b[0m${bright}${"█".repeat(count)}\x1b[0m${" ".repeat(cols - count)}`;
  const frameOfProgress = (frameId: number, item: Awaited<ReturnType<typeof snapshotStyles>>): SnapshotFrame => {
    const line = item.snapshot.lines[0] ?? "";
    const lineCells = /[^\x00-\x7f]/u.test(line)
      ? new Map<number, readonly string[]>([[0, Array.from(line)]])
      : undefined;
    return {
      frameId,
      cols,
      rows: 1,
      lines: item.snapshot.lines,
      ...(lineCells ? { lineCells } : {}),
      styleGrid: item.grid,
      cursor: item.snapshot.cursor,
      modes: item.snapshot.modes,
    };
  };
  try {
    await progressEngine.write(paintProgress(8));
    const p8a = await snapshotStyles(progressEngine, 10, true);
    await progressEngine.write(paintProgress(9));
    const p9 = await snapshotStyles(progressEngine, 11, true);
    await progressEngine.write(paintProgress(10));
    const p10 = await snapshotStyles(progressEngine, 12, true);
    await progressEngine.write(paintProgress(12));
    const p12 = await snapshotStyles(progressEngine, 13, true);
    await progressEngine.write(paintProgress(8));
    const p8b = await snapshotStyles(progressEngine, 14, true);
    await progressEngine.write(paintProgress(0));
    const p0 = await snapshotStyles(progressEngine, 15, true);

    // 8→9 增长：实际变化只有 x=8 一列空格→█。
    const grow89 = diffSnapshots(frameOfProgress(10, p8a), frameOfProgress(11, p9), p9.snapshot.cells);
    assert.equal(grow89.unchanged, false);
    assert.deepEqual(grow89.styleChanges, [{ y: 0, x: 8, width: 1, text: "█", before: {}, after: { fg: "#0077ff" } }]);
    assert.deepEqual(grow89.changedRegion, { x: 8, y: 0, width: 1, height: 1 });
    // 9→10 增长：只报 x=9。
    const grow910 = diffSnapshots(frameOfProgress(11, p9), frameOfProgress(12, p10), p10.snapshot.cells);
    assert.deepEqual(grow910.styleChanges, [{ y: 0, x: 9, width: 1, text: "█", before: {}, after: { fg: "#0077ff" } }]);
    // 12→8 收缩：目标 x=8..11 变成空格，before 侧完整亮块游程宽 12 → 报告这 4 列，无 text。
    const shrink = diffSnapshots(frameOfProgress(13, p12), frameOfProgress(14, p8b), p8b.snapshot.cells);
    assert.equal(shrink.unchanged, false);
    assert.deepEqual(shrink.styleChanges, [{ y: 0, x: 8, width: 4, before: { fg: "#0077ff" }, after: {} }]);
    assert.deepEqual(shrink.changedRegion, { x: 8, y: 0, width: 4, height: 1 });
    // 8→0 消失：before 侧 8 列块全部消失，目标无 text。
    const gone = diffSnapshots(frameOfProgress(14, p8b), frameOfProgress(15, p0), p0.snapshot.cells);
    assert.equal(gone.unchanged, false);
    assert.deepEqual(gone.styleChanges, [{ y: 0, x: 0, width: 8, before: { fg: "#0077ff" }, after: {} }]);
    assert.deepEqual(gone.changedRegion, { x: 0, y: 0, width: 8, height: 1 });

    // 默认样式块艺术不进入摘要（无显式着色/强调）；加粗默认块才算显式强调。
    await progressEngine.write(`\x1b[1;1H\x1b[0m${"█".repeat(8)}\x1b[0m${" ".repeat(cols - 8)}`);
    const plainBlocks = await snapshotStyles(progressEngine, 16);
    assert.deepEqual(plainBlocks.snapshot.styles, []);
    await progressEngine.write(`\x1b[1;1H\x1b[0m\x1b[1m${"█".repeat(8)}\x1b[0m${" ".repeat(cols - 8)}`);
    const boldBlocks = await snapshotStyles(progressEngine, 17);
    assert.deepEqual(boldBlocks.snapshot.styles, [{ y: 0, x: 0, width: 8, text: "████████", bold: true }]);
  } finally {
    await progressEngine.close();
  }
});

test("headless 引擎真实屏：fg===bg 的实心亮色渐变空白不报告为强调填充", async () => {
  const cols = 20;
  const engine = await createHeadlessEngine({ cols, rows: 1, onData() {} });
  try {
    // 底部亮渐变常见的实心空格：fg 与 bg 同为每帧渐变色（通道差远大于 24），仍不应作为填充噪声进入 styled/diff。
    await engine.write(`\x1b[1;1H\x1b[0m\x1b[38;2;0;119;255;48;2;0;119;255m${" ".repeat(cols)}\x1b[0m`);
    const a = await snapshotStyles(engine, 1, true);
    assert.deepEqual(a.snapshot.styles, []);
    await engine.write(`\x1b[1;1H\x1b[0m\x1b[38;2;0;255;135;48;2;0;255;135m${" ".repeat(cols)}\x1b[0m`);
    const b = await snapshotStyles(engine, 2, true);
    assert.deepEqual(b.snapshot.styles, []);
    const diff = diffSnapshots(frameOf(1, a.snapshot, a.grid), frameOf(2, b.snapshot, b.grid), b.snapshot.cells);
    assert.equal("styleChanges" in diff, false);
    assert.equal("changedRegion" in diff, false);
    assert.equal(diff.unchanged, true);
  } finally {
    await engine.close();
  }
});

test("styled 失败不开启样式跟踪：首次 styled snapshot 抛错或 region 非法后，后续 compact/diff 仍不请求 styles", async (t) => {
  const artifactDir = await mkdtemp(join(tmpdir(), "tuilens-fail-track-"));
  const failing = legacySession("legacy-styled-throw", artifactDir, true, (options) => {
    if (options?.styles === true) throw new Error("styled snapshot failed");
  });
  const regionInvalid = legacySession("legacy-styled-region", artifactDir, true);
  t.after(async () => {
    await failing.session.close();
    await regionInvalid.session.close();
    await rm(artifactDir, { recursive: true, force: true, maxRetries: 5 });
  });

  // 1) snapshot 抛错：styled 观察失败，跟踪未提交。
  failing.emit("first");
  await assert.rejects(() => failing.session.observe({ view: "styled" }), /styled snapshot failed/u);
  assert.deepEqual(failing.calls[0], { styles: true, cells: false });
  const compactAfterFailure = await failing.session.observe({ view: "compact" });
  assert.deepEqual(failing.calls[1], { styles: false, cells: false });
  assertNoStyleSummary(compactAfterFailure.snapshot, "compact after failed styled snapshot");
  const diffAfterFailure = await failing.session.observe({
    view: "diff",
    fromFrameId: compactAfterFailure.snapshot.frameId,
  });
  assert.deepEqual(failing.calls[2], { styles: false, cells: false });
  assert.equal(diffAfterFailure.diff?.styleChanges, undefined);
  assertNoStyleSummary(diffAfterFailure.snapshot, "diff after failed styled snapshot");

  // 2) snapshot 成功但 region 非法导致整个 styled 观察失败：同样不能提前开启跟踪。
  regionInvalid.emit("first");
  await assert.rejects(() =>
    regionInvalid.session.observe({ view: "styled", region: { x: 100, y: 0, width: 2, height: 1 } })
  );
  assert.deepEqual(regionInvalid.calls[0], { styles: true, cells: false });
  const compactAfterRegion = await regionInvalid.session.observe({ view: "compact" });
  assert.deepEqual(regionInvalid.calls[1], { styles: false, cells: false });
  assertNoStyleSummary(compactAfterRegion.snapshot, "compact after invalid-region styled");
  // 之后成功的 styled 才提交跟踪；后续 compact/diff 才请求 styles。
  const styled = await regionInvalid.session.observe({ view: "styled" });
  assert.deepEqual(regionInvalid.calls[2], { styles: true, cells: false });
  assert.equal(styled.snapshot.baselineBackground, "#0f0f17");
  const compactAfterSuccess = await regionInvalid.session.observe({ view: "compact" });
  assert.deepEqual(regionInvalid.calls[3], { styles: true, cells: false });
  assertNoStyleSummary(compactAfterSuccess.snapshot, "compact after successful styled");
  const diffAfterSuccess = await regionInvalid.session.observe({
    view: "diff",
    fromFrameId: styled.snapshot.frameId,
  });
  assert.deepEqual(regionInvalid.calls[4], { styles: true, cells: true });
  assertNoStyleSummary(diffAfterSuccess.snapshot, "diff after successful styled");
});

test("styled+screenshot 落盘期间取消或超时不会提交样式跟踪：等待队列收敛后 compact/diff 仍不请求 styles", async (t) => {
  const artifactDir = await mkdtemp(join(tmpdir(), "tuilens-cancel-track-"));
  const caller = new AbortController();
  // 大 PNG 让 writeFile(png/json) 有真实 I/O 窗口；onCapture 在 screenshot 返回前安排下一个宏任务 abort，
  // 使取消发生在 pending 进入落盘 await 之后、提交 styleTracking 之前。
  const cancelled = legacySession("legacy-cancel-write", artifactDir, true, undefined, {
    bytes: 24 * 1024 * 1024,
    onCapture: () => {
      setTimeout(() => caller.abort(), 0);
    },
  });
  const timedOut = legacySession("legacy-timeout-write", artifactDir, true, undefined, {
    bytes: 24 * 1024 * 1024,
  });
  t.after(async () => {
    await cancelled.session.whenQueuedOperationsSettle();
    await timedOut.session.whenQueuedOperationsSettle();
    await cancelled.session.close();
    await timedOut.session.close();
    await rm(artifactDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  });

  // 1) 调用方在写入窗口 abort：observe reject ABORTED；pending 继续完成 I/O 后在最终检查点看到取消，不提交跟踪。
  cancelled.emit("first");
  await assert.rejects(
    () => cancelled.session.observe({ view: "styled", screenshot: true }, { signal: caller.signal }),
    (error: unknown) => error instanceof TuiLensError && error.code === "ABORTED"
  );
  assert.equal(cancelled.calls[0]?.styles, true);
  // 等待队列里的 pending 真正收敛（包括被取消但仍在写的 PNG/JSON 完成并抛 ABORTED），再观察后续请求。
  await cancelled.session.whenQueuedOperationsSettle();
  const compactAfterCancel = await cancelled.session.observe({ view: "compact" });
  assert.deepEqual(cancelled.calls[1], { styles: false, cells: false });
  assertNoStyleSummary(compactAfterCancel.snapshot, "compact after cancelled styled screenshot");
  const diffAfterCancel = await cancelled.session.observe({
    view: "diff",
    fromFrameId: compactAfterCancel.snapshot.frameId,
  });
  assert.deepEqual(cancelled.calls[2], { styles: false, cells: false });
  assert.equal(diffAfterCancel.diff?.styleChanges, undefined);

  // 2) 超时发生在写入窗口：调用方收到 OPERATION_TIMEOUT；本次 attempt 被中止，同样不提交跟踪。
  timedOut.emit("first");
  await assert.rejects(
    () => timedOut.session.observe({ view: "styled", screenshot: true }, { timeoutMs: 1 }),
    (error: unknown) => error instanceof TuiLensError && error.code === "OPERATION_TIMEOUT"
  );
  assert.equal(timedOut.calls[0]?.styles, true);
  await timedOut.session.whenQueuedOperationsSettle();
  const compactAfterTimeout = await timedOut.session.observe({ view: "compact" });
  assert.deepEqual(timedOut.calls[1], { styles: false, cells: false });
  assertNoStyleSummary(compactAfterTimeout.snapshot, "compact after timed-out styled screenshot");

  // 3) 只有完整成功（含截图落盘）的 styled 才提交；之后 compact 才请求 styles:true，diff 才请求 cells:true。
  const healthy = legacySession("legacy-success-shot", artifactDir, true);
  try {
    healthy.emit("first");
    const observed = await healthy.session.observe({ view: "styled", screenshot: true });
    assert.ok(observed.screenshot);
    assert.deepEqual(healthy.calls[0], { styles: true, cells: false });
    const compactAfterSuccess = await healthy.session.observe({ view: "compact" });
    assert.deepEqual(healthy.calls[1], { styles: true, cells: false });
    assertNoStyleSummary(compactAfterSuccess.snapshot, "compact after successful styled screenshot");
    const diffAfterSuccess = await healthy.session.observe({
      view: "diff",
      fromFrameId: observed.snapshot.frameId,
    });
    assert.deepEqual(healthy.calls[2], { styles: true, cells: true });
    assertNoStyleSummary(diffAfterSuccess.snapshot, "diff after successful styled screenshot");
  } finally {
    await healthy.session.close();
  }
});

test("CLI 协议层端到端：observe --view styled 走线上 JSON，返回 theme/styles 且 headless；紧凑视图不泄漏样式字段，线上省略空 cells 字段", {
  timeout: 120000,
}, async () => {
  const home = await mkdtemp(join(tmpdir(), "tuilens-styled-cli-"));
  const env = { ...process.env, TUILENS_HOME: home, TUILENS_LANG: "en" };
  const call = async (args: string[]): Promise<unknown> => {
    const { stdout } = await runCli(process.execPath, [cli, ...args], { env, maxBuffer: 20 * 1024 * 1024 });
    const payload = JSON.parse(stdout) as { ok: boolean; data: unknown };
    assert.equal(payload.ok, true, stdout);
    return payload.data;
  };
  try {
    const session = (await call([
      "launch",
      "--json",
      JSON.stringify({ command: process.execPath, args: [fixture], cols: 60, rows: 10 }),
    ])) as { id: string; renderer?: string };
    assert.equal(session.renderer, "headless");
    await call(["wait", session.id, "--text", "Option A"]);
    await call(["wait", session.id, "--text", "Note"]);

    // 默认 compact：线上 JSON 由 dispatcher 投影，空 cells 字段被省略（SDK 直调才是 cells: []）。
    const compact = (await call(["observe", session.id])) as {
      snapshot: Record<string, unknown>;
      session: { renderer?: string };
    };
    assert.equal(compact.session.renderer, "headless");
    assert.equal("cells" in compact.snapshot, false);
    for (const key of ["theme", "baselineBackground", "styles", "stylesTruncated"]) {
      assert.equal(key in compact.snapshot, false, key);
    }
    assert.equal(typeof compact.snapshot.text, "string");

    // 轮询 styled 直到整屏初始绘制完成（动画帧只有装饰变化，不影响摘要）。
    let styled: { snapshot: Record<string, unknown>; session: { renderer?: string }; screenshot: unknown } | undefined;
    const styledDeadline = performance.now() + 15000;
    while (performance.now() < styledDeadline) {
      styled = (await call(["observe", session.id, "--view", "styled"])) as typeof styled;
      if (isDeepStrictEqual(styled?.snapshot.styles, INITIAL_STYLES)) break;
      await sleep(30);
    }
    assert.ok(styled);
    assert.deepEqual(styled.snapshot.styles, INITIAL_STYLES);
    assert.deepEqual(styled.snapshot.theme, THEME);
    assert.equal(styled.snapshot.baselineBackground, THEME.background);
    assert.equal("stylesTruncated" in styled.snapshot, false);
    assert.equal("cells" in styled.snapshot, false);
    assert.equal(styled.session.renderer, "headless");
    assert.equal(styled.screenshot, null);
    assert.equal(styled.snapshot.text, compact.snapshot.text);

    // 之后的 compact 仍不携带样式字段（会话已开启跟踪，但输出投影只保留 styled 摘要字段）。
    const compactAfter = (await call(["observe", session.id])) as { snapshot: Record<string, unknown> };
    assert.equal("cells" in compactAfter.snapshot, false);
    for (const key of ["theme", "baselineBackground", "styles", "stylesTruncated"]) {
      assert.equal(key in compactAfter.snapshot, false, key);
    }

    // 经 CLI 发送 Right：styled 基线之后的线上 diff 只报告 Option A→B 两段（动画装饰静默）。
    const baseFrame = styled.snapshot.frameId as number;
    await call(["key", session.id, "Right"]);
    const expected = [
      { y: 3, x: 2, width: 10, text: "Option A", before: { inverse: true }, after: {} },
      { y: 3, x: 16, width: 10, text: "Option B", before: {}, after: { inverse: true } },
    ];
    let moved: { diff?: Record<string, unknown>; snapshot: Record<string, unknown> } | undefined;
    const diffDeadline = performance.now() + 20000;
    while (performance.now() < diffDeadline) {
      moved = (await call([
        "observe",
        session.id,
        "--view",
        "diff",
        "--from-frame",
        String(baseFrame),
      ])) as typeof moved;
      if (isDeepStrictEqual(moved?.diff?.styleChanges, expected)) break;
      await sleep(20);
    }
    assert.ok(moved);
    assert.deepEqual(moved.diff?.styleChanges, expected);
    assert.equal(moved.diff?.unchanged, false);
    assert.deepEqual(moved.diff?.changedLines, []);
    assert.equal(moved.diff?.styleChangesTruncated, undefined);
    assert.equal("themeChanged" in (moved.diff ?? {}), false);
    assert.equal("baselineChanged" in (moved.diff ?? {}), false);
    assert.equal("cells" in moved.snapshot, false);
    assert.equal("baselineBackground" in moved.snapshot, false);
  } finally {
    await call(["shutdown"]).catch(() => undefined);
    await sleep(100);
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  }
});
