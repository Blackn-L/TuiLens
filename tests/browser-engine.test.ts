import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { PNG } from "pngjs";
import { createBrowserEngine } from "../src/engine/browser-engine.js";
import type { VisualEngineFactory } from "../src/engine/browser-engine.js";
import {
  createVisualPageEngine,
  forceWebglContextLossForTests,
  runtimeRenderCountForTests,
  selectVisualRenderer,
} from "../src/engine/visual-renderer.js";
import { findText } from "../src/core/locator.js";
import type { BrowserEngineOptions, TerminalEngine } from "../src/core/types.js";

/** 统计块字符条带中明显低于中位亮度的周期暗列。 */
function darkBlockColumns(png: PNG, columns = 160, blocks = 120): number[] {
  const width = Math.round((blocks * png.width) / columns);
  const luminance = (x: number, y: number): number => {
    const offset = (y * png.width + x) * 4;
    return 0.2126 * png.data[offset]! + 0.7152 * png.data[offset + 1]! + 0.0722 * png.data[offset + 2]!;
  };
  let top = png.height;
  let bottom = -1;
  for (let y = 0; y < png.height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * png.width + x) * 4;
      const r = png.data[offset]!;
      const g = png.data[offset + 1]!;
      const b = png.data[offset + 2]!;
      if (b > 80 && b > r * 1.5 && b > g * 1.2) {
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
    }
  }
  if (bottom < top) return [];
  const values: number[] = [];
  for (let x = 0; x < width; x += 1) {
    let total = 0;
    for (let y = top; y <= bottom; y += 1) total += luminance(x, y);
    values.push(total / (bottom - top + 1));
  }
  const sorted = [...values].sort((left, right) => left - right);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
  const threshold = median * 0.95;
  const minima: number[] = [];
  for (let x = 1; x < values.length - 1; x += 1) {
    if (values[x]! <= values[x - 1]! && values[x]! < values[x + 1]! && values[x]! < threshold) {
      minima.push(x);
    }
  }
  return minima;
}

/** 沿目标色像素最多的一行统计连续纯色游程，返回游程数与最长游程像素数。 */
function solidColorRuns(png: PNG, color: readonly [number, number, number]): { runs: number; longest: number } {
  const isColor = (x: number, y: number): boolean => {
    const offset = (y * png.width + x) * 4;
    return png.data[offset] === color[0] && png.data[offset + 1] === color[1] && png.data[offset + 2] === color[2];
  };
  let row = 0;
  let most = -1;
  for (let y = 0; y < png.height; y += 1) {
    let count = 0;
    for (let x = 0; x < png.width; x += 1) if (isColor(x, y)) count += 1;
    if (count > most) {
      most = count;
      row = y;
    }
  }
  let runs = 0;
  let longest = 0;
  let current = 0;
  for (let x = 0; x < png.width; x += 1) {
    if (isColor(x, row)) {
      current += 1;
      continue;
    }
    if (current > 0) {
      runs += 1;
      longest = Math.max(longest, current);
      current = 0;
    }
  }
  if (current > 0) {
    runs += 1;
    longest = Math.max(longest, current);
  }
  return { runs, longest };
}

/** 统计 PNG 中精确等于给定 RGB 的像素数。 */
function colorCount(png: Buffer, color: readonly [number, number, number]): number {
  const decoded = PNG.sync.read(png);
  let pixels = 0;
  for (let offset = 0; offset < decoded.data.length; offset += 4) {
    if (
      decoded.data[offset] === color[0] &&
      decoded.data[offset + 1] === color[1] &&
      decoded.data[offset + 2] === color[2]
    ) {
      pixels += 1;
    }
  }
  return pixels;
}

const ESC = "\x1b";
const apc = (data: string): string => `${ESC}_G${data}${ESC}\\`;

test("快速文本条件读取当前解析状态，支持中文且不等待截图", async () => {
  const engine = await createBrowserEngine({ cols: 40, rows: 8, onData() {} });
  try {
    await engine.write("READY 中文 🚀");
    assert.equal(await engine.hasText?.("中文"), true);
    assert.equal(await engine.hasText?.("ABSENT"), false);
    await engine.write("\x1b[2J\x1b[HNEW");
    assert.equal(await engine.hasText?.("READY"), false);
    assert.equal(await engine.hasText?.("NEW"), true);
  } finally {
    await engine.close();
  }
});

test("区域文本探测在引擎内统计文本、区域与样式匹配", { timeout: 30_000 }, async () => {
  const engine = await createBrowserEngine({ cols: 40, rows: 4, onData() {} });
  try {
    await engine.write("\x1b[?25lRUN RUN \x1b[1mRUN\x1b[0m");
    const all = await engine.probeText?.("RUN");
    assert.ok(all);
    assert.equal(all.count, 3);
    assert.equal(all.matches.length, 3);
    const region = await engine.probeText?.("RUN", { x: 4, y: 0, width: 12, height: 1 });
    assert.equal(region?.count, 2);
    const styled = await engine.probeText?.("RUN", undefined, { bold: true });
    assert.equal(styled?.count, 1);
    assert.deepEqual(styled?.matches[0]?.region, { x: 8, y: 0, width: 3, height: 1 });
  } finally {
    await engine.close();
  }
});

// 依次启动 headless 与 visual 两个引擎；coverage 插桩下在共享 runner 上偶发超过 30 秒。
test("文本探针保留光标跳过的空格，与字符格定位一致", { timeout: 60_000 }, async () => {
  for (const create of [createBrowserEngine, createVisualPageEngine]) {
    const engine = await create({ cols: 12, rows: 2, onData() {} });
    try {
      await engine.write("A\x1b[4GB");
      const snapshot = await engine.snapshot(1);
      assert.equal(snapshot.lines[0], "A  B");
      const region = { x: 0, y: 0, width: 4, height: 1 };
      for (const query of ["AB", "A  B", "  "]) {
        const matches = findText(snapshot, query, region);
        const probe = await engine.probeText!(query, region);
        assert.equal(probe.count, matches.length);
        assert.deepEqual(probe.matches, matches);
      }
    } finally {
      await engine.close();
    }
  }
});

test("帧级绘制采样与快照 render 元数据一致", { timeout: 30_000 }, async () => {
  const engine = await createBrowserEngine({ cols: 40, rows: 4, onData() {} });
  try {
    await engine.write("PAINT");
    const paint = await engine.paint?.();
    assert.ok(paint);
    assert.ok(paint.paintMs >= 0);
    const snapshot = await engine.snapshot(1, { cells: false });
    assert.equal(snapshot.render?.paintMs, Math.round(paint.paintMs * 100) / 100);
    assert.equal(snapshot.render?.renderer, "webgl");
  } finally {
    await engine.close();
  }
});

test("默认引擎保留 xterm 原生 DA 应答", async () => {
  const responses: string[] = [];
  const engine = await createBrowserEngine({ cols: 20, rows: 4, onData: (data) => responses.push(data) });
  try {
    await engine.write("\x1b[c\x1b[>c");
    await engine.snapshot(1);
    assert.ok(responses.includes("\x1b[?1;2c"));
    assert.ok(responses.includes("\x1b[>0;276;0c"));
  } finally {
    await engine.close();
  }
});

test("鼠标编码与跟踪范围独立，模式镜像符合 xterm 查询响应", { timeout: 30_000 }, async () => {
  const responses: string[] = [];
  const engine = await createBrowserEngine({ cols: 20, rows: 4, onData: (data) => responses.push(data) });
  try {
    await engine.write("\x1b[?1003h");
    assert.equal((await engine.state()).modes.mouseTracking, "any");
    assert.equal((await engine.state()).modes.mouseEncoding, "legacy");
    await engine.write("\x1b[?1006h\x1b[?1006$p");
    assert.equal((await engine.state()).modes.mouseEncoding, "sgr");
    assert.ok(responses.includes("\x1b[?1006;1$y"));
    await engine.write("\x1b[?1016h\x1b[?1006$p\x1b[?1016$p");
    assert.equal((await engine.state()).modes.mouseEncoding, "sgr-pixels");
    assert.ok(responses.includes("\x1b[?1006;2$y"));
    assert.ok(responses.includes("\x1b[?1016;1$y"));
    await engine.write("\x1b[?1006l");
    assert.equal((await engine.state()).modes.mouseEncoding, "legacy");
    await engine.write("\x1b[?1006h\x1bc");
    assert.equal((await engine.state()).modes.mouseEncoding, "legacy");
    assert.equal((await engine.state()).modes.mouseTracking, "none");
  } finally {
    await engine.close();
  }
});

test("同步输出未提交时只允许轻量状态读取，观察必须明确返回 FRAME_PENDING", { timeout: 30_000 }, async () => {
  const engine = await createBrowserEngine({ cols: 20, rows: 4, onData() {} });
  try {
    await engine.write("\x1b[?25lBASE");
    const before = await engine.screenshot();
    await engine.write("\x1b[?2026h\rPENDING");
    const pending = await engine.state();
    assert.equal(pending.cols, 20);
    assert.equal(pending.rows, 4);
    assert.equal(pending.modes.synchronizedOutput, true);
    assert.equal("cells" in pending, false);
    assert.equal("text" in pending, false);
    await assert.rejects(engine.snapshot(1), { code: "FRAME_PENDING" });
    await assert.rejects(engine.screenshot(), { code: "FRAME_PENDING" });
    const pendingSnapshot = await engine.snapshot(1, { allowPendingFrame: true });
    assert.equal(pendingSnapshot.modes.synchronizedOutput, true);
    await assert.rejects(engine.snapshot(1), { code: "FRAME_PENDING" });
    // 结束序列是另一次写入；调用方必须能先结束观察再让此写入通过。
    await engine.write("\x1b[?2026l");
    assert.equal((await engine.state()).modes.synchronizedOutput, false);
    const committed = await engine.snapshot(2);
    assert.equal(committed.lines[0], "PENDING");
    const after = await engine.screenshot();
    assert.equal(before.png.equals(after.png), false);
  } finally {
    await engine.close();
  }
});

test("光标可见性、样式和闪烁进入状态与快照，截图默认隐藏（DOM 与默认 WebGL 双后端）", {
  timeout: 120_000,
}, async () => {
  for (const requested of [undefined, "dom"] as const) {
    const engine = await createBrowserEngine({
      cols: 20,
      rows: 4,
      ...(requested ? { renderer: requested } : {}),
      onData() {},
    });
    try {
      // 缺省 renderer 懒加载：纯写入前仍是 headless，首次截图才激活 WebGL；显式 dom 创建即 eager。
      assert.equal(engine.renderer, requested ?? "headless");
      await engine.write("\x1b[?25l\x1b[4 q");
      const hiddenState = await engine.state();
      assert.deepEqual(hiddenState.cursor, {
        x: 0,
        y: 0,
        visible: false,
        style: "underline",
        blink: false,
      });
      const hiddenSnapshot = await engine.snapshot(1);
      assert.deepEqual(hiddenSnapshot.cursor, hiddenState.cursor);

      await engine.write("\x1b[?25h\x1b[1 q\x1b[1;1HA");
      const shownState = await engine.state();
      assert.equal(shownState.cursor.visible, true);
      assert.equal(shownState.cursor.style, "block");
      assert.equal(shownState.cursor.blink, true);

      await engine.write("\x1b[2 q");
      const hidden = await engine.screenshot();
      assert.equal(engine.renderer, requested ?? "webgl");
      assert.equal((await engine.snapshot(2, { cells: false })).render?.renderer, requested ?? "webgl");
      const hiddenAgain = await engine.screenshot();
      const shown = await engine.screenshot(undefined, { cursor: "show" });
      assert.deepEqual(hidden.png, hiddenAgain.png);
      assert.notDeepEqual(hidden.png, shown.png, `${engine.renderer} 后端 cursor:"show" 必须显示光标`);
    } finally {
      await engine.close();
    }
  }
});

test("截图隐藏块光标时保留宽字符光标格（DOM 与默认 WebGL 双后端）", { timeout: 90_000 }, async () => {
  for (const requested of [undefined, "dom"] as const) {
    const engine = await createBrowserEngine({
      cols: 12,
      rows: 4,
      ...(requested ? { renderer: requested } : {}),
      onData() {},
    });
    try {
      assert.equal(engine.renderer, requested ?? "headless");
      await engine.write("\x1b[2 q\x1b[1;1H\x1b[38;2;255;255;255m\x1b[48;2;35;35;56m输\x1b[1;1H");
      const cursorOnText = await engine.screenshot();
      assert.equal(engine.renderer, requested ?? "webgl");

      await engine.write("\x1b[4;4H\x1b[?25l");
      const cursorHidden = await engine.screenshot();

      assert.deepEqual(cursorOnText.png, cursorHidden.png);
    } finally {
      await engine.close();
    }
  }
});

test("WebGL 下应用已隐藏光标时截图不改失焦样式/焦点且稳态不触发 xterm 重绘，cursor:show 也不显示光标", {
  timeout: 90_000,
}, async () => {
  const engine = await createBrowserEngine({ cols: 24, rows: 4, onData() {} });
  try {
    // 应用通过 DECSET ?25l 隐藏光标；?2 q 请求稳态块光标（若显示应有可见像素差异）。
    await engine.write("\x1b[?25l\x1b[2 q\x1b[1;1H\x1b[38;2;255;255;255mAB\x1b[0m\x1b[2;5H");
    const first = await engine.screenshot();
    assert.equal(engine.renderer, "webgl");
    const hidden = await engine.screenshot();
    assert.deepEqual(hidden.png, first.png);
    // 稳态基线：首次激活后不再写入；后续每次默认隐藏或 cursor:"show" 都不应触发 xterm onRender。
    const before = await runtimeRenderCountForTests(engine);
    const steady = [];
    for (let index = 0; index < 5; index += 1) steady.push(await engine.screenshot());
    for (const shot of steady) assert.deepEqual(shot.png, hidden.png);
    const shown = await engine.screenshot(undefined, { cursor: "show" });
    assert.deepEqual(shown.png, hidden.png, "应用已隐藏光标时 cursor:show 不应强行显示光标");
    const shownAgain = await engine.screenshot(undefined, { cursor: "show" });
    assert.deepEqual(shownAgain.png, hidden.png);
    assert.equal(
      await runtimeRenderCountForTests(engine),
      before,
      "光标已隐藏的 WebGL 稳态截图不得改 cursorInactiveStyle/blur/focus 触发额外重绘"
    );
  } finally {
    await engine.close();
  }
});

test("resize 后截图直接使用新网格并保持 PNG 尺寸一致", { timeout: 30_000 }, async () => {
  const engine = await createBrowserEngine({ cols: 20, rows: 8, onData() {} });
  try {
    await engine.write("\x1b[?25l\x1b[48;2;0;255;0m\x1b[2J");
    const before = await engine.screenshot();
    await engine.resize(60, 12);
    const after = await engine.screenshot();
    const state = await engine.state();
    assert.equal(state.cols, 60);
    assert.equal(state.rows, 12);
    assert.equal(after.width, after.png.readUInt32BE(16));
    assert.equal(after.height, after.png.readUInt32BE(20));
    assert.ok(after.width > before.width);
    await engine.resize(30, 10);
    const again = await engine.screenshot();
    assert.equal(again.width, again.png.readUInt32BE(16));
    assert.equal(again.height, again.png.readUInt32BE(20));
    assert.equal((await engine.state()).cols, 30);
  } finally {
    await engine.close();
  }
});

test("懒加载首次截图保留 resize 前历史尺寸", { timeout: 90_000 }, async () => {
  const lazy = await createBrowserEngine({ cols: 5, rows: 2, onData() {} });
  // 显式 webgl 才会在创建时 eager 激活；与懒加载默认策略（WebGL 优先）对比同一渲染路径。
  const eager = await createBrowserEngine({ cols: 5, rows: 2, renderer: "webgl", onData() {} });
  try {
    assert.equal(lazy.renderer, "headless");
    assert.equal(eager.renderer, "webgl");
    for (const engine of [lazy, eager]) {
      await engine.write("ABCDEF");
      await engine.resize(8, 2);
      await engine.write("GH");
    }
    const lazyScreenshot = await lazy.screenshot();
    const eagerScreenshot = await eager.screenshot();
    // 实际 renderer 以引擎回报为准：WebGL 可用时两者都是 webgl；不可用时两者都回退 dom 仍应一致。
    assert.equal(lazy.renderer, eager.renderer);
    assert.deepEqual(lazyScreenshot.png, eagerScreenshot.png);
    assert.deepEqual(
      (await lazy.snapshot(1, { cells: false })).lines,
      (await eager.snapshot(1, { cells: false })).lines
    );
    assert.equal(lazy.visualSyncDegraded, false);
  } finally {
    await Promise.all([lazy.close(), eager.close()]);
  }
});

test("浏览器终端解析宽字符、样式与模式，并从同一画面输出 PNG", { timeout: 30_000 }, async () => {
  const responses: string[] = [];
  const engine = await createBrowserEngine({
    cols: 40,
    rows: 8,
    renderer: "dom",
    onData: (data) => responses.push(data),
  });
  try {
    await engine.write("\x1b[?1049h\x1b[?2004h\x1b[?1003h\x1b[?1006h");
    await engine.write("\x1b[38;2;18;52;86m\x1b[48;2;23;58;40m\x1b[1m中A⠀🚀\x1b[0m");
    const snapshot = await engine.snapshot(17);
    assert.equal(snapshot.frameId, 17);
    assert.equal(snapshot.cols, 40);
    assert.equal(snapshot.rows, 8);
    assert.match(snapshot.text, /中A⠀🚀/u);
    assert.equal(snapshot.cells[0]?.[0]?.width, 2);
    assert.equal(snapshot.cells[0]?.[1]?.width, 0);
    assert.equal(snapshot.cells[0]?.[2]?.text, "A");
    assert.equal(snapshot.cells[0]?.[2]?.fg, "#123456");
    assert.equal(snapshot.cells[0]?.[2]?.bg, "#173a28");
    assert.equal(snapshot.cells[0]?.[2]?.bold, true);
    assert.equal(snapshot.modes.alternateScreen, true);
    assert.equal(snapshot.modes.bracketedPaste, true);
    assert.equal(snapshot.modes.mouseTracking, "any");

    await engine.write("\x1b[6n\x1b[16t");
    await engine.snapshot(18);
    assert.ok(
      responses.some((data) => /^\x1b\[\d+;\d+R$/.test(data)),
      "必须将光标查询响应交还 PTY"
    );
    assert.ok(
      responses.some((data) => /^\x1b\[6;\d+;\d+t$/.test(data)),
      "必须返回真实字符像素尺寸"
    );
    const image = await engine.screenshot();
    assert.deepEqual(image.png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    assert.equal(image.png.readUInt32BE(16), image.width);
    assert.equal(image.png.readUInt32BE(20), image.height);
    assert.ok(image.png.byteLength > 1000);
    await engine.resize(60, 10);
    const resized = await engine.snapshot(19);
    assert.equal(resized.cols, 60);
    assert.equal(resized.rows, 10);
    assert.match(resized.text, /中A⠀🚀/u);
  } finally {
    await engine.close();
    await engine.close();
  }
  await assert.rejects(engine.write("late"), { code: "ENGINE_CLOSED" });
});

test("同一管理器的多个会话共享浏览器进程并按引用释放", { timeout: 60_000 }, async () => {
  const { createBrowserEngineFactory } = await import("../src/engine/browser-engine.js");
  const factory = createBrowserEngineFactory();
  const first = await factory({ cols: 20, rows: 4, renderer: "dom", onData() {} });
  const second = await factory({ cols: 20, rows: 4, renderer: "dom", onData() {} });
  try {
    await first.write("FIRST");
    await second.write("SECOND");
    // 两个会话各自独立解析，不能串屏。
    assert.equal((await first.snapshot(1)).lines[0], "FIRST");
    assert.equal((await second.snapshot(1)).lines[0], "SECOND");
    await first.close();
    // 关闭一个会话不影响另一个。
    assert.equal((await second.snapshot(2)).lines[0], "SECOND");
  } finally {
    await second.close();
    await factory.shutdown();
  }
  // 显式 shutdown 后拒绝新引擎。
  await assert.rejects(factory({ cols: 20, rows: 4, onData() {} }), { code: "ENGINE_CLOSED" });
});

test("会话上限可配置，默认值仍为 8", async () => {
  const { SessionManager } = await import("../src/session/manager.js");
  const limited = new SessionManager({ artifactDir: tmpdir(), maxSessions: 1 });
  try {
    assert.throws(() => new SessionManager({ artifactDir: tmpdir(), maxSessions: 0 }), { code: "INVALID_ARGUMENT" });
    // 上限 1：第二次启动在创建引擎前就被拒绝，因此不需要真实浏览器。
    const engine: TerminalEngine = {
      write: async () => {},
      state: async () => ({
        cols: 10,
        rows: 2,
        cursor: { x: 0, y: 0, visible: true, style: "block", blink: false },
        modes: { alternateScreen: false, bracketedPaste: false, applicationCursorKeys: false, mouseTracking: "none" },
      }),
      snapshot: async (id) => ({
        frameId: id,
        capturedAt: "",
        cols: 10,
        rows: 2,
        text: "",
        lines: [],
        cells: [],
        cursor: { x: 0, y: 0, visible: true, style: "block", blink: false },
        modes: { alternateScreen: false, bracketedPaste: false, applicationCursorKeys: false, mouseTracking: "none" },
      }),
      screenshot: async () => ({ png: Buffer.alloc(0), width: 1, height: 1 }),
      resize: async () => {},
      close: async () => {},
    };
    const manager = new SessionManager({ artifactDir: tmpdir(), maxSessions: 1, engineFactory: async () => engine });
    try {
      await manager.launch({ command: process.execPath, args: ["-e", "setTimeout(()=>{},5000)"] });
      await assert.rejects(
        manager.launch({ command: process.execPath, args: ["-e", "setTimeout(()=>{},5000)"] }),
        (error: unknown) =>
          error instanceof Error &&
          "code" in error &&
          error.code === "SESSION_LIMIT" &&
          (error as { details?: { maxSessions?: number } }).details?.maxSessions === 1
      );
    } finally {
      await manager.closeAll();
    }
  } finally {
    await limited.closeAll().catch(() => undefined);
  }
});

test("默认 headless；显式 DOM 与 WebGL 才会启动浏览器", { timeout: 30_000 }, async () => {
  const headless = await createBrowserEngine({ cols: 40, rows: 8, onData() {} });
  try {
    assert.equal(headless.renderer, "headless");
    await headless.write("HEADLESS");
    assert.equal((await headless.snapshot(1)).lines[0], "HEADLESS");
  } finally {
    await headless.close();
  }

  const dom = await createBrowserEngine({ cols: 40, rows: 8, renderer: "dom", onData() {} });
  try {
    assert.equal(dom.renderer, "dom");
  } finally {
    await dom.close();
  }

  const engine = await createBrowserEngine({ cols: 160, rows: 8, renderer: "webgl", onData() {} });
  try {
    assert.equal(engine.renderer, "webgl");
    await engine.write(`\x1b[?25l\x1b[38;2;0;120;255m${"▄".repeat(120)}\x1b[0m`);
    const png = PNG.sync.read((await engine.screenshot()).png);
    assert.deepEqual(darkBlockColumns(png), [], "WebGL 块字符条带不应出现 9/10px 周期暗列");
  } finally {
    await engine.close();
  }
});

test("WebGL 半块和象限块的边界在字形图集重建前后均为纯色", { timeout: 60_000 }, async () => {
  const engine = await createBrowserEngine({
    cols: 3,
    rows: 2,
    renderer: "webgl",
    // 16px Menlo 在 macOS 上可复现 9×19 的奇数格宽高，断言按实际字体度量计算。
    fontFamily: "Menlo, 'DejaVu Sans Mono', Consolas, monospace",
    onData() {},
  });
  try {
    const background = 0x1c1c2a;
    const colors = [0x0077ff, 0x4a88ff, 0x32bee1];
    const blocks =
      "\x1b[?25l\x1b[48;2;28;28;42m\x1b[38;2;0;119;255m▄\x1b[38;2;74;136;255m▄\x1b[38;2;50;190;225m▄\r\n▛▛▛";
    // OSC 4 令 xterm 更换字形图集，已写入的真彩色块应保持原色。
    for (const data of [blocks, "\x1b]4;1;#abcdef\x07"]) {
      await engine.write(data);
      const png = PNG.sync.read((await engine.screenshot()).png);
      assert.equal(engine.renderer, "webgl");
      const cellWidth = png.width / 3;
      const cellHeight = png.height / 2;
      for (let y = 0; y < png.height; y++) {
        const upper = y % cellHeight < Math.round(cellHeight / 2);
        for (let x = 0; x < png.width; x++) {
          const pixel = png.data.readUIntBE((y * png.width + x) * 4, 3);
          if (y < cellHeight) {
            const color = colors[Math.floor(x / cellWidth)];
            assert.equal(pixel, upper ? background : color, `▄ @ ${x},${y}`);
          } else {
            const left = x % cellWidth < Math.round(cellWidth / 2);
            assert.equal(pixel, upper || left ? 0x32bee1 : background, `▛ @ ${x},${y}`);
          }
        }
      }
    }
  } finally {
    await engine.close();
  }
});

test("WebGL 窄格内的 ▉ 和 ▕ 各自可见且互补", { timeout: 30_000 }, async () => {
  const engine = await createBrowserEngine({ cols: 2, rows: 2, fontSize: 8, onData() {} });
  try {
    await engine.write("\x1b[?25l\x1b[48;2;28;28;42m\x1b[38;2;0;119;255m▉▕");
    const png = PNG.sync.read((await engine.screenshot()).png);
    assert.equal(engine.renderer, "webgl");
    const cellWidth = png.width / 2;
    const boundary = Math.min(cellWidth - 1, Math.round((cellWidth * 7) / 8));
    for (let x = 0; x < cellWidth; x++) {
      const last = x >= boundary;
      assert.equal(png.data.readUIntBE(x * 4, 3), last ? 0x1c1c2a : 0x0077ff, `▉ @ ${x}`);
      assert.equal(png.data.readUIntBE((cellWidth + x) * 4, 3), last ? 0x0077ff : 0x1c1c2a, `▕ @ ${x}`);
    }
  } finally {
    await engine.close();
  }
});

test("WebGL 全屏逐格交替背景在首次截图和扩容后均保留每格颜色", { timeout: 60_000 }, async () => {
  const engine = await createBrowserEngine({ cols: 16, rows: 16, onData() {} });
  try {
    for (const [cols, rows] of [
      [16, 16],
      [80, 24],
    ] as const) {
      if (cols !== 16) await engine.resize(cols, rows);
      const pair = "\x1b[41m \x1b[44m ";
      await engine.write("\x1b[?25l\x1b[0m\x1b[H\x1b[2J" + pair.repeat((cols * rows) / 2));
      const png = PNG.sync.read((await engine.screenshot()).png);
      assert.equal(engine.renderer, "webgl");
      for (let y = 0; y < rows; y++) {
        const py = Math.floor(((y + 0.5) * png.height) / rows);
        for (let x = 0; x < cols; x++) {
          const px = Math.floor(((x + 0.5) * png.width) / cols);
          const offset = (py * png.width + px) * 4;
          assert.equal(
            png.data.readUIntBE(offset, 3),
            x % 2 === 0 ? 0xcd0000 : 0x0000ee,
            `${cols}x${rows} @ ${x},${y}`
          );
        }
      }
    }
  } finally {
    await engine.close();
  }
});

test("selectVisualRenderer 仅显式 dom 保持 DOM，其余请求优先 WebGL，非法值报 INVALID_ARGUMENT", () => {
  assert.equal(selectVisualRenderer(), "webgl");
  assert.equal(selectVisualRenderer(undefined), "webgl");
  assert.equal(selectVisualRenderer("headless"), "webgl");
  assert.equal(selectVisualRenderer("webgl"), "webgl");
  assert.equal(selectVisualRenderer("dom"), "dom");
  assert.throws(() => selectVisualRenderer("bogus" as never), { code: "INVALID_ARGUMENT" });
});

test("默认懒加载首次截图请求 WebGL，块字符条带为连续纯色且无暗缝", { timeout: 60_000 }, async () => {
  const bar = `\x1b[?25l\x1b[38;2;0;119;255m${"▄".repeat(120)}\x1b[0m`;
  const engine = await createBrowserEngine({ cols: 160, rows: 8, onData() {} });
  try {
    assert.equal(engine.renderer, "headless");
    await engine.write(bar);
    assert.equal(engine.renderer, "headless", "纯文本写入不能激活可视化层");
    const capture = await engine.screenshot();
    assert.equal(engine.renderer, "webgl");
    const snapshot = await engine.snapshot(1, { cells: false });
    assert.equal(snapshot.render?.renderer, "webgl");
    const png = PNG.sync.read(capture.png);
    assert.deepEqual(darkBlockColumns(png), [], "默认 WebGL 块字符条带不应出现 9/10px 周期暗列");
    const solid = solidColorRuns(png, [0, 119, 255]);
    assert.equal(solid.runs, 1, "WebGL 整格几何绘制的块条带应是一段连续纯色");
    assert.equal(solid.longest, Math.round((120 * png.width) / 160));
  } finally {
    await engine.close();
  }

  const dom = await createBrowserEngine({ cols: 160, rows: 8, renderer: "dom", onData() {} });
  try {
    assert.equal(dom.renderer, "dom");
    await dom.write(bar);
    await dom.screenshot();
    assert.equal(dom.renderer, "dom", "显式 dom 仍是强制 DOM 的逃生口");
    assert.equal((await dom.snapshot(1, { cells: false })).render?.renderer, "dom");
  } finally {
    await dom.close();
  }
});

/** 模拟 WebGL 不可用：视觉工厂收到请求后回退为实际 renderer 为 dom 的轻量引擎。 */
function domFallbackVisual(optionsSeen: BrowserEngineOptions[], calls: string[]) {
  let closes = 0;
  const cursor = { x: 0, y: 0, visible: true, style: "block" as const, blink: false };
  const modes = {
    alternateScreen: false,
    bracketedPaste: false,
    applicationCursorKeys: false,
    mouseTracking: "none" as const,
  };
  const engine: TerminalEngine = {
    renderer: "dom",
    async write(data) {
      calls.push(`write:${data}`);
    },
    async resize(cols, rows) {
      calls.push(`resize:${cols}x${rows}`);
    },
    async state() {
      return { cols: 20, rows: 4, cursor, modes };
    },
    async snapshot(frameId) {
      return {
        frameId,
        capturedAt: "stub",
        cols: 20,
        rows: 4,
        text: "",
        lines: [""],
        cells: [],
        cursor,
        modes,
        render: {
          renderer: "dom",
          fontFamily: "stub",
          fontSize: 16,
          cols: 20,
          rows: 4,
          cellWidth: 9.38,
          cellHeight: 19,
          deviceScaleFactor: 1,
          fingerprint: "stub-fallback",
        },
      };
    },
    async paint() {
      calls.push("paint");
      return { paintMs: 0 };
    },
    async screenshot() {
      calls.push("screenshot");
      return { png: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), width: 188, height: 76 };
    },
    async close() {
      closes += 1;
    },
  };
  const factory = (async (options: BrowserEngineOptions) => {
    optionsSeen.push(options);
    return engine;
  }) as VisualEngineFactory;
  factory.shutdown = async () => {};
  return { factory, calls, closes: () => closes };
}

test("注入视觉工厂：默认请求 WebGL，WebGL 不可用回退 DOM 时以实际 renderer 为准", { timeout: 30_000 }, async () => {
  const seen: BrowserEngineOptions[] = [];
  const calls: string[] = [];
  const fallback = domFallbackVisual(seen, calls);
  const engine = await createBrowserEngine({ cols: 20, rows: 4, onData() {} }, fallback.factory);
  try {
    assert.equal(engine.renderer, "headless");
    assert.equal(seen.length, 0, "缺省请求仍懒加载，首次视觉操作前不创建可视化层");
    await engine.write("FALLBACK");
    const capture = await engine.screenshot();
    assert.equal(capture.width, 188);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.renderer, "webgl", "缺省应请求 WebGL");
    assert.equal(engine.renderer, "dom", "实际 renderer 以引擎回报为准");
    assert.equal(engine.visualSyncDegraded, false);
    const snapshot = await engine.snapshot(1, { cells: false });
    assert.equal(snapshot.render?.renderer, "dom");
    assert.equal(snapshot.lines[0], "FALLBACK");
    assert.ok(calls.includes("paint"));
    assert.ok(calls.includes("screenshot"));
  } finally {
    await engine.close();
  }
  assert.equal(fallback.closes(), 1);

  const explicit: BrowserEngineOptions[] = [];
  const domStub = domFallbackVisual(explicit, []);
  const dom = await createBrowserEngine({ cols: 20, rows: 4, renderer: "dom", onData() {} }, domStub.factory);
  try {
    assert.equal(dom.renderer, "dom");
    assert.equal(explicit.length, 1, "显式 dom 仍在创建时 eager 激活");
    assert.equal(explicit[0]?.renderer, "dom");
  } finally {
    await dom.close();
  }
  assert.equal(domStub.closes(), 1);

  const headlessRequested: BrowserEngineOptions[] = [];
  const headlessStub = domFallbackVisual(headlessRequested, []);
  const onDemand = await createBrowserEngine(
    { cols: 20, rows: 4, renderer: "headless", onData() {} },
    headlessStub.factory
  );
  try {
    assert.equal(onDemand.renderer, "headless");
    assert.equal(headlessRequested.length, 0);
    await onDemand.paint?.();
    assert.equal(headlessRequested.length, 1);
    assert.equal(headlessRequested[0]?.renderer, "webgl", "显式 headless 的按需视觉层同样优先 WebGL");
    assert.equal(onDemand.renderer, "dom");
  } finally {
    await onDemand.close();
  }
  assert.equal(headlessStub.closes(), 1);
});

test("真实 WebGL 上下文丢失后立即回退 DOM，Node/snapshot/几何一致且写入、滚动、resize、区域截图继续工作", {
  timeout: 120_000,
}, async () => {
  const engine = await createBrowserEngine({ cols: 20, rows: 8, onData() {} });
  try {
    assert.equal(engine.renderer, "headless");
    await engine.write("\x1b[?25l\x1b[48;2;255;0;0mRED\x1b[0m");
    const before = await engine.screenshot();
    assert.equal(engine.renderer, "webgl");
    const beforeSnapshot = await engine.snapshot(1, { cells: false });
    assert.equal(beforeSnapshot.render?.renderer, "webgl");
    const redBefore = colorCount(before.png, [255, 0, 0]);
    assert.ok(redBefore > 100, "WebGL 首帧应包含显式红色背景像素");

    const startedAt = performance.now();
    await forceWebglContextLossForTests(engine);
    const deadline = startedAt + 1500;
    while ((engine.renderer as string) !== "dom" && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const elapsed = performance.now() - startedAt;
    assert.equal(engine.renderer, "dom", "WebGL 上下文丢失后 Node 侧实际 renderer 必须尽快变为 dom");
    assert.ok(elapsed < 1000, `回退耗时 ${elapsed.toFixed(1)}ms 过长，不能等待 xterm 约 3 秒的 onContextLoss 兜底`);

    // 不额外 resize，立即截图：应按 DOM 实际几何输出，而不是被旧 WebGL viewport 裁切。
    const after = await engine.screenshot();
    assert.equal(engine.renderer, "dom");
    assert.equal(after.width, after.png.readUInt32BE(16));
    assert.equal(after.height, after.png.readUInt32BE(20));
    const afterSnapshot = await engine.snapshot(2, { cells: false });
    assert.equal(afterSnapshot.render?.renderer, "dom");
    assert.equal(afterSnapshot.render?.renderer, engine.renderer);
    const domWidth = (afterSnapshot.render?.cellWidth ?? 0) * afterSnapshot.cols;
    assert.ok(
      Math.abs(after.width - domWidth) <= 1,
      `截图宽 ${after.width} 应与 DOM 实际画布 ${domWidth.toFixed(2)} 一致`
    );
    const redAfter = colorCount(after.png, [255, 0, 0]);
    assert.ok(redAfter > 100, "回退后应立即绘制真实 DOM 内容（保留显式红色背景）");
    assert.ok(colorCount(after.png, [255, 255, 255]) < 50, "回退后不应得到白底损坏帧");
    assert.equal(afterSnapshot.lines[0], "RED");

    // 连续多次截图不再出现 ENGINE_FAILED 尺寸不一致。
    for (let index = 0; index < 4; index += 1) {
      const repeated = await engine.screenshot();
      assert.equal(repeated.width, after.width);
      assert.equal(repeated.height, after.height);
    }

    // 继续写入
    await engine.write("\x1b[3;2H\x1b[48;2;0;255;0mAFTER");
    const written = await engine.screenshot();
    assert.ok(colorCount(written.png, [0, 255, 0]) > 100, "回退后写入应继续渲染");

    // 滚动：写入超过视口高度，底部新行可见且尺寸保持稳定。
    for (let index = 0; index < 12; index += 1) {
      await engine.write(`\r\n\x1b[48;2;0;0;255mROW${index}`);
    }
    const scrolled = await engine.screenshot();
    assert.equal(scrolled.width, written.width);
    assert.equal(scrolled.height, written.height);
    assert.ok(colorCount(scrolled.png, [0, 0, 255]) > 100, "回退后滚动应继续渲染新行");

    // 区域截图
    const region = await engine.screenshot({ x: 0, y: 0, width: 10, height: 2 });
    assert.equal(region.width, region.png.readUInt32BE(16));
    assert.equal(region.height, region.png.readUInt32BE(20));
    assert.ok(Math.abs(region.width - Math.ceil(after.width / 2)) <= 2);
    assert.ok(Math.abs(region.height - Math.ceil(after.height / 4)) <= 2);

    // resize 后 DOM 几何随新网格更新
    await engine.resize(30, 10);
    const resized = await engine.screenshot();
    assert.equal(engine.renderer, "dom");
    assert.ok(resized.width > after.width);
    assert.equal(resized.width, resized.png.readUInt32BE(16));
    assert.equal(resized.height, resized.png.readUInt32BE(20));
    assert.equal((await engine.snapshot(3, { cells: false })).render?.renderer, "dom");
    for (let index = 0; index < 3; index += 1) {
      const repeated = await engine.screenshot();
      assert.equal(repeated.width, resized.width);
      assert.equal(repeated.height, resized.height);
    }
  } finally {
    await engine.close();
  }
});

test("真实 WebGL 上下文丢失后 Kitty 负 z 图层在 DOM 路径继续正确渲染", { timeout: 90_000 }, async () => {
  const engine = await createBrowserEngine({ cols: 20, rows: 8, graphics: { kitty: true }, onData() {} });
  try {
    assert.equal(engine.renderer, "webgl");
    const red = Buffer.alloc(16 * 16 * 3);
    for (let pixel = 0; pixel < 16 * 16; pixel += 1) red[pixel * 3] = 255;
    await engine.write("\x1b[?25l\x1b[38;2;0;255;0m\x1b[2;3H██\x1b[0m");
    await engine.write(`\x1b[2;3H${apc(`a=T,f=24,s=16,v=16,i=61,C=1,c=3,r=3,z=-1,q=2;${red.toString("base64")}`)}`);
    const before = await engine.screenshot();
    assert.equal(engine.renderer, "webgl");
    assert.ok(colorCount(before.png, [255, 0, 0]) > 100);
    assert.ok(colorCount(before.png, [0, 255, 0]) > 200);

    await forceWebglContextLossForTests(engine);
    const deadline = performance.now() + 1500;
    while ((engine.renderer as string) !== "dom" && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(engine.renderer, "dom");
    const after = await engine.screenshot();
    assert.equal((await engine.snapshot(1, { cells: false })).render?.renderer, "dom");
    assert.ok(colorCount(after.png, [255, 0, 0]) > 100, "回退 DOM 后负 z 图片应改由 DOM 底层画布继续显示");
    assert.ok(colorCount(after.png, [0, 255, 0]) > 200, "回退 DOM 后文字仍应压在负 z 图片之上");
  } finally {
    await engine.close();
  }
});

test("公开引擎并发截图按引擎互斥：默认隐藏、cursor:show 与区域截图各遵循自身选项，失败不阻塞队列", {
  timeout: 180_000,
}, async () => {
  for (const requested of [undefined, "dom"] as const) {
    const engine = await createBrowserEngine({
      cols: 24,
      rows: 4,
      ...(requested ? { renderer: requested } : {}),
      onData() {},
    });
    try {
      assert.equal(engine.renderer, requested ?? "headless");
      // 稳态块光标位于第 2 行第 5 列，正文在首行，区域 x=1..6 覆盖光标。
      await engine.write("\x1b[?25h\x1b[2 q\x1b[1;1H\x1b[38;2;255;255;255mAB\x1b[0m\x1b[2;5H");
      const hidden = await engine.screenshot();
      assert.equal(engine.renderer, requested ?? "webgl");
      assert.equal((await engine.snapshot(2, { cells: false })).render?.renderer, requested ?? "webgl");
      const shown = await engine.screenshot(undefined, { cursor: "show" });
      assert.notDeepEqual(hidden.png, shown.png, `${engine.renderer} 后端 cursor:show 应显示光标`);
      const region = { x: 1, y: 1, width: 6, height: 1 };
      const regionHidden = await engine.screenshot(region);
      const regionShown = await engine.screenshot(region, { cursor: "show" });
      assert.notDeepEqual(regionHidden.png, regionShown.png);

      const concurrent = await Promise.all([
        engine.screenshot(),
        engine.screenshot(),
        engine.screenshot(undefined, { cursor: "show" }),
        engine.screenshot(region),
        engine.screenshot(),
        engine.screenshot(undefined, { cursor: "show" }),
        engine.screenshot(region, { cursor: "show" }),
        engine.screenshot(),
      ]);
      assert.deepEqual(concurrent[0]!.png, hidden.png);
      assert.deepEqual(concurrent[1]!.png, hidden.png);
      assert.deepEqual(concurrent[2]!.png, shown.png);
      assert.deepEqual(concurrent[3]!.png, regionHidden.png);
      assert.deepEqual(concurrent[4]!.png, hidden.png);
      assert.deepEqual(concurrent[5]!.png, shown.png);
      assert.deepEqual(concurrent[6]!.png, regionShown.png);
      assert.deepEqual(concurrent[7]!.png, hidden.png);

      // 顺序结果不变
      assert.deepEqual((await engine.screenshot()).png, hidden.png);
      assert.deepEqual((await engine.screenshot(undefined, { cursor: "show" })).png, shown.png);
      assert.deepEqual((await engine.screenshot(region)).png, regionHidden.png);

      // 单次异常只拒绝自己，不阻塞后续排队截图。
      const settled = await Promise.allSettled([
        engine.screenshot({ x: 0, y: 0, width: 999, height: 1 }),
        engine.screenshot(),
        engine.screenshot(undefined, { cursor: "show" }),
      ]);
      assert.equal(settled[0].status, "rejected");
      assert.equal((settled[0] as PromiseRejectedResult).reason.code, "INVALID_REGION");
      assert.equal(settled[1].status, "fulfilled");
      assert.deepEqual((settled[1] as PromiseFulfilledResult<{ png: Buffer }>).value.png, hidden.png);
      assert.equal(settled[2].status, "fulfilled");
      assert.deepEqual((settled[2] as PromiseFulfilledResult<{ png: Buffer }>).value.png, shown.png);
    } finally {
      await engine.close();
    }
  }
});
