import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { PNG } from "pngjs";
import { chromium } from "playwright-core";
import { resolveBrowserExecutable } from "../src/engine/browser-engine.js";
import type { PerfMatrixResult, PerfResult } from "../src/perf/runner.js";
import { runScenario } from "../src/scenario/runner.js";
import type { ScenarioMatrixResult, ScenarioResult } from "../src/scenario/runner.js";
import {
  buildPerfEvidence,
  buildRecordingEvidence,
  buildScenarioEvidence,
  readRecordingReport,
  replayRecording,
  SessionManager,
  writeEvidenceBundle,
} from "../src/index.js";
import {
  MAX_SINGLE_INLINE_IMAGE_BYTES,
  renderEvidenceFileHtmlReport,
  renderPerfHtmlReport,
  renderRecordingHtmlReport,
  renderScenarioHtmlReport,
} from "../src/reporting/html-report.js";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../src/interfaces/cli.js", import.meta.url));
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
  "base64"
);

test("scenario HTML 报告包含时间轴、对比滑块、矩阵标签和转义", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-html-scenario-"));
  try {
    const baseline = join(directory, "baseline.png");
    const actual = join(directory, "actual.png");
    const diff = join(directory, "diff.png");
    const failure = join(directory, "failure.png");
    await Promise.all([baseline, actual, diff, failure].map((path) => writeFile(path, png)));
    const scenario = scenarioResult(directory, {
      pass: false,
      failureScreenshot: failure,
      steps: [
        {
          index: 0,
          type: "wait",
          name: "ready",
          detail: 'wait text "READY"',
          elapsedMs: 12,
          result: { frameId: 2 },
        },
        {
          index: 1,
          type: "compare",
          name: "</script><img src=x onerror=alert(1)>",
          detail: "</script><img src=x onerror=alert(1)>",
          elapsedMs: 8,
          result: { pass: false, baseline, actual, diff, mismatchPixels: 9 },
        },
      ],
    });
    await writeFile(scenario.reportPath, JSON.stringify(scenario));
    const matrix: ScenarioMatrixResult = {
      pass: false,
      matrix: true,
      reportPath: scenario.reportPath,
      profiles: ["xterm-256color", "kitty"],
      runs: [scenario, { ...scenario, terminalProfile: "kitty" }],
    };
    const report = await renderScenarioHtmlReport(matrix, { generatedAt: "2026-01-01T00:00:00.000Z" });
    assert.equal(report.manifest.kind, "scenario-matrix");
    assert.equal(report.inlineImages, 4);
    assert.match(report.html, /data-compare=/u);
    assert.match(report.html, /\.compare-clip\{position:absolute;inset:0;/u);
    assert.match(report.html, /\.compare\{[^}]*width:fit-content/u);
    assert.match(report.html, /clip\.style\.clipPath = "inset\(0 0 0 " \+ value \+ "%\)"/u);
    assert.doesNotMatch(report.html, /clip\.style\.right/u);
    assert.match(report.html, /Matrix summary/u);
    assert.match(report.html, /data-tab="scenario-run-1"/u);
    assert.match(report.html, /Difference image/u);
    assert.match(report.html, /&lt;\/script&gt;&lt;img/u);
    assert.doesNotMatch(report.html, /<\/script><img/u);
    assert.doesNotMatch(report.html, /<script[^>]+src=/u);
    assert.doesNotMatch(report.html, /<link[^>]+href=/u);
    assert.match(report.html, /application\/json" id="evidence-manifest"/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("scenario HTML 步骤间文本 Diff 渲染行号、区域标签、截断标记并严格转义", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-html-step-diff-"));
  try {
    const longLine = "x".repeat(300);
    const scenario = scenarioResult(directory, {
      pass: true,
      steps: [
        {
          index: 0,
          type: "input",
          name: "type name",
          detail: 'input text "<name>"',
          elapsedMs: 4,
          diff: {
            baseFrameId: 1,
            targetFrameId: 2,
            changedLines: [
              { y: 0, before: "Name: ", after: "Name: <script>alert(1)</script>" },
              { y: 3, before: "", after: "</details><img src=x onerror=alert(1)>" },
            ],
            changedRegion: { x: 6, y: 0, width: 30, height: 4 },
          },
        },
        {
          index: 1,
          type: "wait",
          name: "long",
          detail: "wait stable 250ms",
          elapsedMs: 250,
          diff: {
            baseFrameId: 2,
            targetFrameId: 3,
            changedLines: [{ y: 1, before: "", after: longLine }],
            truncated: true,
          },
        },
        { index: 2, type: "observe", name: "unchanged", detail: "observe full view", elapsedMs: 2 },
        {
          index: 3,
          type: "observe",
          name: "empty diff",
          detail: "observe full view",
          elapsedMs: 2,
          diff: { baseFrameId: 3, targetFrameId: 4, changedLines: [] },
        },
      ],
    });
    await writeFile(scenario.reportPath, JSON.stringify(scenario));
    const report = await renderScenarioHtmlReport(scenario, { generatedAt: "2026-01-01T00:00:00.000Z" });
    // 折叠块、行号、区域标签与帧范围均出现，且文本全部转义。
    assert.equal((report.html.match(/<details class="step-diff">/gu) ?? []).length, 2);
    assert.match(report.html, /Text diff · 2 line\(s\) changed/u);
    assert.match(report.html, /frames 1 → 2/u);
    assert.match(report.html, /region 6,0 30x4/u);
    assert.match(report.html, /<td class="diff-y">0<\/td>/u);
    assert.match(report.html, /<td class="diff-y">3<\/td>/u);
    assert.match(report.html, /<del>- Name: <\/del><ins>\+ Name: &lt;script&gt;alert\(1\)&lt;\/script&gt;<\/ins>/u);
    assert.match(report.html, /&lt;\/details&gt;&lt;img src=x onerror=alert\(1\)&gt;/u);
    assert.doesNotMatch(report.html, /<script>alert\(1\)/u);
    assert.doesNotMatch(report.html, /<\/details><img/u);
    // 超长行在 runner 层截断到 240 字符；报告层按原样转义并标记 truncated。
    assert.match(report.html, /Text diff · 1 line\(s\) changed · truncated/u);
    assert.match(report.html, new RegExp(`<ins>\\+ ${"x".repeat(300)}</ins>`, "u"));
    // 无变更行或 diff 缺失的步骤不渲染 Diff 块。
    assert.doesNotMatch(report.html, /frames 3 →/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("scenario runner 按步骤捕获文本 Diff，并在 32 行 / 240 字符处有界截断", { timeout: 60000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-scenario-step-diff-"));
  const script = join(directory, "flood.js");
  await writeFile(
    script,
    [
      "if (process.stdin.isTTY) process.stdin.setRawMode(true);",
      "process.stdin.setEncoding('utf8');",
      "let round = 0;",
      "process.stdin.on('data', (chunk) => {",
      "  for (const key of chunk) {",
      "    if (key !== 'x' && key !== 'q') continue;",
      "    if (key === 'q') { process.exit(0); return; }",
      "    round += 1;",
      "    const lines = [];",
      "    for (let i = 0; i < 40; i += 1) lines.push(`r${round} line ${i} ` + 'y'.repeat(i === 0 ? 260 : 1));",
      "    lines[1] = lines[1].padEnd(239, 'y') + '😀';",
      "    process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\r\\n') + '\\r\\n');",
      "  }",
      "});",
      "process.stdout.write('READY\\r\\n');",
    ].join("\n")
  );
  const manager = new SessionManager({ artifactDir: directory });
  try {
    const result = await runScenario(
      manager,
      {
        version: 1,
        // 列宽需超过 240 字符截断阈值，否则终端先换行，无法验证 runner 层截断。
        launch: { command: process.execPath, args: [script], cols: 300, rows: 45 },
        steps: [
          { type: "wait", name: "ready", conditions: [{ kind: "text", text: "READY" }] },
          { type: "input", name: "flood", action: { type: "text", text: "x" } },
          {
            type: "wait",
            name: "settled",
            conditions: [{ kind: "text", text: "r1 line 39" }],
          },
          { type: "input", name: "flood again", action: { type: "text", text: "x" } },
          {
            type: "wait",
            name: "settled again",
            conditions: [{ kind: "text", text: "r2 line 39" }],
          },
          { type: "resize", name: "resize", cols: 80, rows: 50 },
          { type: "input", name: "quit", action: { type: "text", text: "q" } },
        ],
      },
      directory
    );
    assert.ok(!("matrix" in result), "expected a single-run scenario result");
    const single: ScenarioResult = result;
    assert.equal(single.pass, true, JSON.stringify(single.steps.map((step) => step.error)));
    const [ready, flood, settled, floodAgain, settledAgain, resize] = single.steps;
    assert.ok(ready && flood && settled && floodAgain && settledAgain && resize);
    // 启动首帧（空屏）作为基线；READY 在 wait 完成前到达，ready 步骤可能只含这一行变化。
    if (ready.diff)
      assert.deepEqual(
        ready.diff.changedLines.map((line) => line.after),
        ["READY"]
      );
    // input 返回时输出可能尚未到达；以等到最后一行的 settled 步骤作为完整 diff 来源。
    const firstDiff = settled.diff;
    assert.ok(firstDiff, "settled 步骤应产生文本 diff");
    assert.equal(firstDiff.changedLines.length, 32);
    assert.equal(firstDiff.truncated, true);
    assert.ok(firstDiff.changedLines.every((line) => line.before.length <= 240 && line.after.length <= 240));
    const longLine = firstDiff.changedLines.find((line) => line.after.startsWith("r1 line 0 "));
    assert.ok(longLine);
    assert.equal(longLine.after.length, 240);
    const emojiLine = firstDiff.changedLines.find((line) => line.after.startsWith("r1 line 1 "));
    assert.equal(emojiLine?.after, "r1 line 1 ".padEnd(239, "y"));
    assert.ok(firstDiff.changedRegion);
    // 若 input 步骤已捕获到部分输出，其基线必须早于 settled 的目标帧。
    if (flood.diff) assert.ok(flood.diff.baseFrameId <= firstDiff.baseFrameId);
    // 第二次刷屏相对上一步的新基线产生 diff；resize 后文本内容不变时允许无 diff。
    const secondDiff = settledAgain.diff;
    assert.ok(secondDiff);
    assert.ok(secondDiff.baseFrameId >= firstDiff.targetFrameId);
    assert.ok(secondDiff.changedLines.some((line) => line.after.includes("r2 line")));
    if (resize.diff) assert.ok(resize.diff.baseFrameId >= secondDiff.targetFrameId);
    const report = await renderScenarioHtmlReport(result);
    assert.match(report.html, /Text diff · 32 line\(s\) changed · truncated/u);
  } finally {
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true });
  }
});

test("缩窗 resize 后步骤 Diff 的 changedRegion 不越界，且后续步骤不再丢失 Diff", { timeout: 60000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-scenario-shrink-"));
  const script = join(directory, "shrink.js");
  await writeFile(
    script,
    [
      "if (process.stdin.isTTY) process.stdin.setRawMode(true);",
      "process.stdin.setEncoding('utf8');",
      "let round = 0;",
      "process.stdin.on('data', (chunk) => {",
      "  for (const key of chunk) {",
      "    if (key === 'q') { process.exit(0); return; }",
      "    if (key !== 'x') continue;",
      "    round += 1;",
      "    const lines = [];",
      "    for (let i = 0; i < 25; i += 1) lines.push(`r${round} line ${i}`);",
      "    process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\r\\n') + '\\r\\n');",
      "  }",
      "});",
      "process.stdout.write('READY\\r\\n');",
    ].join("\n")
  );
  const manager = new SessionManager({ artifactDir: directory });
  try {
    const result = await runScenario(
      manager,
      {
        version: 1,
        launch: { command: process.execPath, args: [script], cols: 40, rows: 30 },
        steps: [
          { type: "wait", name: "ready", conditions: [{ kind: "text", text: "READY" }] },
          { type: "input", name: "flood", action: { type: "text", text: "x" } },
          { type: "wait", name: "settled", conditions: [{ kind: "text", text: "r1 line 24" }] },
          // 缩窗：30 行 → 10 行，旧帧第 10-29 行的 y 在新视口已不存在。
          { type: "resize", name: "shrink", cols: 40, rows: 10 },
          { type: "input", name: "flood again", action: { type: "text", text: "x" } },
          // 缩窗后 25 行只保留末尾 10 行；等待一定在视口内的最后一行。
          { type: "wait", name: "settled again", conditions: [{ kind: "text", text: "r2 line 24" }] },
        ],
      },
      directory
    );
    assert.ok(!("matrix" in result));
    const [, , settled, shrink, floodAgain, settledAgain] = (result as ScenarioResult).steps;
    assert.ok(settled && shrink && floodAgain && settledAgain);
    assert.ok(settled.diff, "缩窗前的 flood 应有 diff");
    // 缩窗步骤：若有 diff，changedRegion 必须完全落在新视口 10 行内。
    for (const step of [shrink, floodAgain, settledAgain]) {
      if (!step.diff?.changedRegion) continue;
      const { y, height } = step.diff.changedRegion;
      assert.ok(y >= 0 && y + height <= 10, `步骤 ${step.name} 的 changedRegion 越界: y=${y} height=${height}`);
    }
    // 基线不能卡死在缩窗前被淘汰的旧帧上：缩窗后的 flood 必须仍能产出 diff。
    assert.ok(settledAgain.diff, "缩窗后后续步骤仍应有 diff");
    assert.ok(settledAgain.diff.changedLines.some((line) => line.after.includes("r2 line")));
    if (shrink.diff) assert.ok(settledAgain.diff.baseFrameId >= shrink.diff.targetFrameId);
  } finally {
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true });
  }
});

test("HTML 报告按单图和总预算降级图片，不使报告失败", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-html-budget-"));
  try {
    const one = join(directory, "one.png");
    const two = join(directory, "two.png");
    // 必须是带 PNG 魔数的真实图片；报告层会校验文件头，伪造字节不会被内联。
    await writeFile(one, png);
    await writeFile(two, solidPng(2, 2, [255, 0, 0]));
    const scenario = scenarioResult(directory, {
      steps: [
        {
          index: 0,
          type: "observe",
          elapsedMs: 1,
          result: { path: one, width: 1, height: 1 },
        },
      ],
      failureScreenshot: two,
    });
    const total = await renderScenarioHtmlReport(scenario, {
      maxSingleImageBytes: 100,
      // one.png 约 68 B 可内联；再叠加 two.png 即超出 70 B 总预算。
      maxTotalImageBytes: 70,
    });
    assert.equal(total.inlineImages, 1);
    assert.match(total.html, /Not inlined: report image budget/u);

    const large = join(directory, "large.png");
    // 保留 PNG 魔数但超出单图上限：IEND 之后追加填充即可。
    await writeFile(large, png);
    await truncate(large, MAX_SINGLE_INLINE_IMAGE_BYTES + 1);
    const tooLarge = await renderScenarioHtmlReport(scenarioResult(directory, { failureScreenshot: large }), {
      maxSingleImageBytes: 10,
    });
    assert.equal(tooLarge.inlineImages, 0);
    assert.match(tooLarge.html, /single-image limit/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("scenario HTML 对比滑块固定几何裁剪，25% 处分隔线与图层边界一致", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-html-compare-"));
  try {
    const baseline = join(directory, "baseline.png");
    const actual = join(directory, "actual.png");
    const diff = join(directory, "diff.png");
    await Promise.all([
      writeFile(baseline, solidPng(480, 300, [205, 45, 55])),
      writeFile(actual, solidPng(480, 300, [30, 95, 210])),
      writeFile(diff, solidPng(480, 300, [30, 95, 210])),
    ]);
    const scenario = scenarioResult(directory, {
      steps: [
        {
          index: 0,
          type: "compare",
          elapsedMs: 1,
          result: { pass: false, baseline, actual, diff, mismatchPixels: 9 },
        },
      ],
    });
    const report = await renderScenarioHtmlReport(scenario, { generatedAt: "2026-01-01T00:00:00.000Z" });
    const reportPath = join(directory, "report.html");
    await writeFile(reportPath, report.html);
    const executablePath = resolveBrowserExecutable();
    const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
    try {
      const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
      await page.goto(pathToFileURL(reportPath).href, { waitUntil: "load" });
      const sizes = await page.evaluate(() => {
        const root = document.querySelector("[data-compare]");
        const baselineImage = root?.querySelector(".compare-stage > img");
        const clip = root?.querySelector(".compare-clip");
        const actualImage = clip?.querySelector("img");
        const range = root?.querySelector("input[type=range]");
        if (
          !(baselineImage instanceof HTMLImageElement) ||
          !(clip instanceof HTMLElement) ||
          !(actualImage instanceof HTMLImageElement) ||
          !(range instanceof HTMLInputElement)
        ) {
          throw new Error("compare widget is incomplete");
        }
        return [20, 50, 80].map((value) => {
          range.value = String(value);
          range.dispatchEvent(new Event("input", { bubbles: true }));
          return {
            value,
            baselineWidth: baselineImage.getBoundingClientRect().width,
            actualWidth: actualImage.getBoundingClientRect().width,
            actualHeight: actualImage.getBoundingClientRect().height,
            clipPath: getComputedStyle(clip).clipPath,
          };
        });
      });
      for (const size of sizes) {
        assert.ok(Math.abs(size.actualWidth - size.baselineWidth) < 0.5, JSON.stringify(size));
        assert.ok(Math.abs(size.actualWidth - sizes[0]!.actualWidth) < 0.5, JSON.stringify(sizes));
        assert.match(size.clipPath, /inset/u);
      }
      await page.evaluate(() => {
        const range = document.querySelector("[data-compare] input[type=range]");
        if (!(range instanceof HTMLInputElement)) throw new Error("compare range is missing");
        range.value = "25";
        range.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const stage = PNG.sync.read(await page.locator(".compare-stage").screenshot());
      const left = pixelAt(stage, 0.22, 0.5);
      const right = pixelAt(stage, 0.28, 0.5);
      assert.ok(left[0] > 150 && left[1] < 100 && left[2] < 100, JSON.stringify(left));
      assert.ok(right[2] > 150 && right[0] < 100, JSON.stringify(right));
    } finally {
      await browser.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("perf HTML 报告包含指标、SVG 图表、RSS 时间线和基线回归", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-html-perf-"));
  try {
    const perf = perfResult(directory);
    await writeFile(perf.reportPath, JSON.stringify(perf));
    const matrix: PerfMatrixResult = {
      pass: true,
      matrix: true,
      reportPath: perf.reportPath,
      profiles: ["xterm-256color", "kitty"],
      table: [
        {
          phase: "short",
          name: "add-turn",
          values: [
            { profile: "xterm-256color", p50: 2.5, p95: 4, stability: "stable" },
            { profile: "kitty", p50: 3.5, p95: 5, stability: "noisy" },
          ],
        },
      ],
      runs: [perf, { ...perf, environment: { ...perf.environment, terminalProfile: "kitty" } }],
    };
    const report = await renderPerfHtmlReport(matrix, { generatedAt: "2026-01-01T00:00:00.000Z" });
    assert.equal(report.manifest.kind, "perf-matrix");
    assert.match(report.html, /Metric latency/u);
    assert.match(report.html, /<polyline/u);
    assert.match(report.html, /RSS timeline/u);
    assert.match(report.html, /Baseline comparison/u);
    assert.match(report.html, /regression/u);
    assert.match(report.html, /data-tab="perf-run-1"/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("离线 JSON 的数值/状态字段被转义，恶意值不能注入 HTML", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-html-xss-"));
  const payload = "<img src=x onerror=alert(1)>";
  try {
    // 模拟 tuilens report 读入被篡改的 JSON：本应为数值的字段被换成字符串。
    const perf = JSON.parse(JSON.stringify(perfResult(directory))) as Record<string, unknown>;
    const metric = (perf.metrics as Record<string, unknown>[])[0]!;
    metric.samples = payload;
    metric.elapsedMs = { p50: payload, p95: "1<script>", p99: Number.NaN, max: {} };
    const tree = perf.processTree as Record<string, unknown>;
    tree.intervalMs = payload;
    const run = (perf.rounds as Record<string, unknown>[])[0]!;
    const roundMetric = (run.metrics as Record<string, unknown>[])[0]!;
    roundMetric.elapsedMs = { p50: payload, p95: payload };
    perf.comparisons = [
      {
        phase: "p",
        name: "n",
        baselineP50: payload,
        currentP50: payload,
        baselineP95: payload,
        currentP95: payload,
        changeRatio: payload,
        regression: true,
      },
    ];
    perf.regressions = ["p/n: regression"];
    const perfReport = await renderPerfHtmlReport(perf as unknown as PerfResult, {
      generatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.doesNotMatch(perfReport.html, /<img src=x onerror/u);
    // 报告自身含合法的内联 <script>；只断言恶意载荷以转义形式出现、且不存在未转义的注入。
    assert.doesNotMatch(perfReport.html, /1<script>/u);
    assert.match(perfReport.html, /&lt;img src=x onerror=alert\(1\)&gt;/u, "恶意值应被转义显示");
    assert.match(perfReport.html, /1&lt;script&gt;/u);
    assert.match(perfReport.html, /—/u, "非有限数值显示为占位符");
    assert.doesNotMatch(perfReport.html, /NaN/u);

    const scenario = {
      pass: false,
      reportPath: join(directory, "scenario.json"),
      steps: [
        {
          index: payload,
          type: "step",
          elapsedMs: 0,
          error: { code: "X" },
          // changedLines 混入非对象元素：渲染层必须过滤而不是崩溃或注入。
          diff: {
            baseFrameId: 1,
            targetFrameId: 2,
            changedLines: [null, "<b>raw</b>", 42, { y: 0, before: "a", after: "b" }],
          },
        },
      ],
    };
    const scenarioReport = await renderScenarioHtmlReport(scenario as unknown as ScenarioResult);
    assert.doesNotMatch(scenarioReport.html, /<img src=x onerror/u);
    assert.match(scenarioReport.html, /Text diff · 1 line\(s\) changed/u, "只渲染合法对象行");
    assert.doesNotMatch(scenarioReport.html, /<b>raw<\/b>/u, "非对象元素不得被插入");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("离线 report 只内联输入目录内的真实图片，拒绝任意路径与伪造扩展名", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-html-paths-"));
  const outside = await mkdtemp(join(tmpdir(), "tuilens-html-outside-"));
  try {
    const secret = join(outside, "secret.txt");
    await writeFile(secret, "TOKEN=do-not-leak");
    const envAsPng = join(directory, "env.png");
    await writeFile(envAsPng, "DATABASE_URL=postgres://user:pass@host/db");
    const realPng = join(directory, "real.png");
    await writeFile(realPng, png);
    const scenario = scenarioResult(directory, {
      steps: [
        { index: 0, type: "observe", elapsedMs: 1, result: { path: realPng, width: 1, height: 1 } },
        { index: 1, type: "observe", elapsedMs: 1, result: { path: envAsPng, width: 1, height: 1 } },
      ],
      failureScreenshot: secret,
    });
    const reportPath = join(directory, "scenario.json");
    await writeFile(reportPath, JSON.stringify(scenario));
    const report = await renderEvidenceFileHtmlReport(reportPath);
    assert.match(report.html, /data:image\/png;base64,/u, "目录内的真实 PNG 应内联");
    assert.doesNotMatch(report.html, /do-not-leak/u, "目录外文件内容不得被嵌入");
    assert.doesNotMatch(report.html, /postgres:\/\/user:pass/u, "伪造 .png 扩展名的文本不得被嵌入");
    assert.match(report.html, /Not inlined/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("缩窗后 changedRegion 要么省略要么完全落在新视口内，绝不输出退化区域", { timeout: 60000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-scenario-degenerate-"));
  const script = join(directory, "tail.js");
  await writeFile(
    script,
    [
      "if (process.stdin.isTTY) process.stdin.setRawMode(true);",
      "process.stdin.setEncoding('utf8');",
      "let round = 0;",
      "process.stdin.on('data', (chunk) => {",
      "  for (const key of chunk) {",
      "    if (key === 'q') { process.exit(0); return; }",
      "    if (key !== 'x') continue;",
      "    round += 1;",
      "    // 只改写第 20-24 行；缩窗到 10 行后这些行全部消失，与旧视口的交集为空。",
      "    const lines = [];",
      "    for (let i = 0; i < 25; i += 1) lines.push(i >= 20 ? `r${round} tail ${i}` : `static ${i}`);",
      "    process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\r\\n') + '\\r\\n');",
      "  }",
      "});",
      "process.stdout.write('READY\\r\\n');",
    ].join("\n")
  );
  const manager = new SessionManager({ artifactDir: directory });
  try {
    const result = await runScenario(
      manager,
      {
        version: 1,
        launch: { command: process.execPath, args: [script], cols: 40, rows: 30 },
        steps: [
          { type: "wait", name: "ready", conditions: [{ kind: "text", text: "READY" }] },
          { type: "input", name: "flood", action: { type: "text", text: "x" } },
          { type: "wait", name: "settled", conditions: [{ kind: "text", text: "r1 tail 24" }] },
          { type: "resize", name: "shrink", cols: 40, rows: 10 },
        ],
      },
      directory
    );
    assert.ok(!("matrix" in result));
    const shrink = (result as ScenarioResult).steps[3];
    assert.ok(shrink);
    if (shrink.diff) {
      assert.ok(shrink.diff.changedLines.length > 0);
      const region = shrink.diff.changedRegion;
      // 交集为空时省略；否则 y/height 必须构成 [0, rows) 内的非空区间，不得是 height:0 或 y>=rows 的退化区域。
      if (region) {
        assert.ok(region.y >= 0 && region.y < 10, `y 越界: ${JSON.stringify(region)}`);
        assert.ok(region.height > 0, `退化区域: ${JSON.stringify(region)}`);
        assert.ok(region.y + region.height <= 10, `越界: ${JSON.stringify(region)}`);
      }
    }
  } finally {
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Evidence Bundle 目录复制并重定位所有 artifact，且 matrix 回归数正确汇总", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-bundle-"));
  try {
    const report = join(directory, "scenario.json");
    const screenshot = join(directory, "shot.png");
    await Promise.all([writeFile(report, JSON.stringify({ ok: true })), writeFile(screenshot, png)]);
    const scenario = scenarioResult(directory, {
      reportPath: report,
      steps: [{ index: 0, type: "observe", elapsedMs: 1, result: { path: screenshot, width: 1, height: 1 } }],
    });
    const manifest = await buildScenarioEvidence(scenario, { generatedAt: "2026-01-01T00:00:00.000Z" });
    const bundleDir = join(directory, "bundle");
    const written = await writeEvidenceBundle(manifest, scenario, bundleDir);
    assert.equal(written.manifest.payloadPath, "payload.json");
    assert.equal(written.manifest.artifacts.find((artifact) => artifact.role === "report")?.path, "payload.json");
    for (const artifact of written.manifest.artifacts) {
      assert.ok((await readFile(join(bundleDir, artifact.path))).length > 0);
    }

    const first = perfResult(directory);
    const second = { ...first, regressions: ["second regression"] };
    const matrix: PerfMatrixResult = {
      pass: false,
      matrix: true,
      reportPath: first.reportPath,
      profiles: ["xterm-256color", "kitty"],
      table: [],
      runs: [first, second],
    };
    const perfManifest = await buildPerfEvidence(matrix);
    assert.equal(perfManifest.summary.regressions, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Evidence Bundle 按角色校验扩展名，角色不符的条目不进清单也不复制", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-bundle-role-"));
  try {
    const report = join(directory, "scenario.json");
    const screenshot = join(directory, "shot.png");
    const secret = join(directory, "secret.env");
    const mislabeled = join(directory, "not-an-image.png");
    await Promise.all([
      writeFile(report, JSON.stringify({ ok: true })),
      writeFile(screenshot, png),
      writeFile(secret, "TOKEN=leak"),
      writeFile(mislabeled, "plain text"),
    ]);
    // addArtifact 阶段：screenshot 角色配 .env 不得进入清单。
    const scenario = scenarioResult(directory, {
      reportPath: report,
      steps: [{ index: 0, type: "observe", elapsedMs: 1, result: { path: screenshot, width: 1, height: 1 } }],
      failureScreenshot: secret,
    });
    const manifest = await buildScenarioEvidence(scenario);
    assert.ok(!manifest.artifacts.some((artifact) => artifact.path === secret), ".env 不得进入清单");
    // writeEvidenceBundle 阶段：手工篡改清单把 report 角色指向 .env，入口复验必须跳过。
    const tampered = {
      ...manifest,
      artifacts: [
        ...manifest.artifacts,
        { role: "report" as const, path: secret, mimeType: "application/json" },
        { role: "screenshot" as const, path: mislabeled, mimeType: "image/png" },
      ],
    };
    const bundleDir = join(directory, "bundle");
    const written = await writeEvidenceBundle(tampered, scenario, bundleDir);
    assert.ok(!written.manifest.artifacts.some((artifact) => artifact.path.includes("secret")), "篡改条目不得被复制");
    assert.ok(!(written.manifest.artifacts ?? []).some((artifact) => artifact.path === "artifacts/secret.env"));
    await assert.rejects(readFile(join(bundleDir, "artifacts", "secret.env")));
    // 被复制出的文件权限收紧为 0o600（POSIX 生效；Windows 仅验证存在）。
    for (const artifact of written.manifest.artifacts) {
      if (artifact.path.startsWith("artifacts/")) {
        const info = await stat(join(bundleDir, artifact.path));
        assert.ok(info.isFile());
        if (process.platform !== "win32") assert.equal(info.mode & 0o777, 0o600);
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("录制证据包保留 JSON 报告和可独立回放的原始 JSONL", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-bundle-recording-"));
  try {
    const path = join(directory, "session.recording.jsonl");
    const source =
      [
        { type: "header", version: 2, cols: 20, rows: 4, renderer: "headless" },
        { type: "output", atMs: 10, data: "PACKED" },
        { type: "end", atMs: 20, truncated: false },
      ]
        .map((line) => JSON.stringify(line))
        .join("\r\n") + "\r\n";
    await writeFile(path, source);
    const recording = await readRecordingReport(path);
    const bundle = join(directory, "bundle");
    const written = await writeEvidenceBundle(buildRecordingEvidence(recording), recording, bundle);
    await rm(path);
    assert.deepEqual(JSON.parse(await readFile(written.payloadPath, "utf8")), recording);
    const artifact = written.manifest.artifacts.find((item) => item.role === "recording");
    assert.equal(artifact?.mimeType, "application/x-ndjson");
    const packed = join(bundle, artifact.path);
    assert.equal(await readFile(packed, "utf8"), source);
    const replay = await replayRecording(packed, { artifactDir: directory });
    assert.match(replay.snapshot.text, /PACKED/u);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("recording HTML 报告解析 header、resize、exit 与 truncated", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-html-recording-"));
  try {
    const path = join(directory, "sample.recording.jsonl");
    const lines = [
      {
        type: "header",
        version: 2,
        cols: 80,
        rows: 24,
        renderer: "headless",
        profile: { name: "xterm-256color" },
      },
      { type: "output", data: "\u001b[32mHELLO\u001b[0m\n", atMs: 10 },
      { type: "resize", cols: 100, rows: 30, atMs: 20 },
      { type: "exit", code: 7, atMs: 30 },
      { type: "end", truncated: true, atMs: 30 },
    ];
    await writeFile(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
    const report = await renderRecordingHtmlReport(path, { generatedAt: "2026-01-01T00:00:00.000Z" });
    assert.equal(report.manifest.kind, "recording");
    assert.match(report.html, /recording-data/u);
    assert.match(report.html, /recording-screen/u);
    assert.match(report.html, /truncated/u);
    assert.match(report.html, /100 x 30/u);
    assert.match(report.html, /code 7/u);
    assert.match(report.html, /xterm-256color/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("录制 HTML 时间轴在字节预算边界只嵌入连续且完整的 Unicode 前缀", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-report-unicode-"));
  try {
    const path = join(directory, "unicode.recording.jsonl");
    const prefix = "a".repeat(1021);
    const lines = [
      { type: "header", version: 2, cols: 20, rows: 4, renderer: "headless" },
      { type: "output", data: prefix + "😀", atMs: 10 },
      { type: "output", data: "b", atMs: 20 },
      { type: "end", truncated: false, atMs: 30 },
    ];
    await writeFile(path, lines.map((line) => JSON.stringify(line)).join("\n"));
    const report = await renderRecordingHtmlReport(path, { maxRecordingTextBytes: 1024 });
    const embedded = report.html.match(/id="recording-data">(.+?)<\/script>/u);
    assert.ok(embedded?.[1]);
    const timeline = JSON.parse(embedded[1]);
    assert.equal(timeline.truncated, true);
    assert.deepEqual(timeline.events, [{ type: "output", data: prefix, atMs: 10 }]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("旧录制缺少 exit code 时报告按 -1 读取", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-html-legacy-exit-"));
  try {
    const path = join(directory, "legacy.recording.jsonl");
    const lines = [
      { type: "header", version: 2, cols: 20, rows: 4, renderer: "headless" },
      { type: "output", data: "LEGACY", atMs: 10 },
      { type: "exit", atMs: 20 },
      { type: "end", truncated: false, atMs: 30 },
    ];
    await writeFile(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
    const recording = await readRecordingReport(path);
    assert.equal(recording.exitCode, -1);
    const exit = recording.events.find((event) => event.type === "exit");
    assert.ok(exit && exit.type === "exit");
    assert.equal(exit.code, -1);
    const report = await renderRecordingHtmlReport(path, { generatedAt: "2026-01-01T00:00:00.000Z" });
    assert.equal(report.manifest.kind, "recording");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("显式畸形的 exit code 仍被报告拒绝", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-html-bad-exit-"));
  try {
    const path = join(directory, "bad.recording.jsonl");
    const lines = [
      { type: "header", version: 2, cols: 20, rows: 4, renderer: "headless" },
      { type: "output", data: "BAD", atMs: 10 },
      { type: "exit", code: "7", atMs: 20 },
      { type: "end", truncated: false, atMs: 30 },
    ];
    await writeFile(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
    await assert.rejects(readRecordingReport(path), { code: "INVALID_RECORDING" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("recording HTML 报告展示 startedAt 与可跳转的 marker 锚点并转义 XSS", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-html-recording-marker-"));
  try {
    const path = join(directory, "markers.recording.jsonl");
    const lines = [
      {
        type: "header",
        version: 2,
        cols: 80,
        rows: 24,
        renderer: "headless",
        startedAt: "2026-01-02T03:04:05.000Z",
      },
      { type: "output", data: "READY", atMs: 10 },
      {
        type: "marker",
        name: "step-1",
        label: '<script>alert("x")</script>',
        atMs: 100,
      },
      { type: "marker", name: "step-2", label: "保存配置", atMs: 200 },
      { type: "end", truncated: false, atMs: 300 },
    ];
    await writeFile(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
    const report = await renderRecordingHtmlReport(path, { generatedAt: "2026-01-01T00:00:00.000Z" });
    assert.match(report.html, /2026-01-02T03:04:05\.000Z/u);
    assert.match(report.html, /id="recording-markers"/u);
    assert.match(report.html, /class="marker-jump" data-at-ms="100"/u);
    assert.match(report.html, /data-at-ms="200"/u);
    assert.match(report.html, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;/u);
    assert.doesNotMatch(report.html, /<script>alert/u);
    // 零外链 CSP 保持不变。
    assert.match(report.html, /default-src 'none'/u);
    assert.doesNotMatch(report.html, /<script[^>]+src=/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("scenario HTML 报告在失败步骤中展示 interaction evidence 截图", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-html-scenario-evidence-"));
  try {
    const before = join(directory, "before.png");
    const annotated = join(directory, "annotated.png");
    const after = join(directory, "after.png");
    await Promise.all([before, annotated, after].map((path) => writeFile(path, png)));
    const report = await renderScenarioHtmlReport({
      pass: false,
      reportPath: join(directory, "scenario.json"),
      steps: [
        {
          index: 0,
          type: "clickText",
          name: "open settings",
          detail: 'clickText "Settings"',
          elapsedMs: 8,
          result: { target: { text: "Settings", region: { x: 2, y: 1, width: 8, height: 1 } } },
          evidence: {
            beforeScreenshot: { path: before, width: 80, height: 24, frameId: 3 },
            annotatedScreenshot: { path: annotated, width: 80, height: 24, frameId: 3 },
            afterScreenshot: { path: after, width: 80, height: 24, frameId: 4 },
          },
          error: { code: "WAIT_TIMEOUT", message: "等待条件未在期限内满足" },
        },
      ],
    });
    assert.match(report.html, /Step 1 before interaction/u);
    assert.match(report.html, /Step 1 target annotation/u);
    assert.match(report.html, /Step 1 after interaction/u);
    const roles = report.manifest.artifacts.map((artifact) => artifact.role);
    assert.ok(roles.includes("interaction-before"));
    assert.ok(roles.includes("interaction-after"));
    assert.ok(roles.includes("interaction-annotated"));
    assert.equal(report.inlineImages, 3);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("scenario --html、perf --html 与 report 端到端生成单文件报告", { timeout: 90000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), "tuilens-html-e2e-"));
  const env = { ...process.env, TUILENS_HOME: home, TUILENS_LANG: "en" };
  try {
    const scenarioSpec = join(home, "scenario.json");
    const scenarioHtml = join(home, "scenario.html");
    await writeFile(
      scenarioSpec,
      JSON.stringify({
        version: 1,
        launch: {
          command: process.execPath,
          args: [join(process.cwd(), "examples", "echo-tui.mjs")],
          cols: 80,
          rows: 16,
        },
        steps: [
          { type: "wait", conditions: [{ kind: "text", text: "READY" }] },
          { type: "input", action: { type: "key", key: "Ctrl+q" } },
          { type: "wait", conditions: [{ kind: "exited" }] },
        ],
      })
    );
    const scenarioRun = await run(process.execPath, [cli, "scenario", "--file", scenarioSpec, "--html", scenarioHtml], {
      env,
      maxBuffer: 20 * 1024 * 1024,
    });
    const scenarioPayload = JSON.parse(scenarioRun.stdout) as {
      ok: boolean;
      data: { reportPath: string };
    };
    assert.equal(scenarioPayload.ok, true);
    assert.match(await readFile(scenarioHtml, "utf8"), /TuiLens scenario evidence/u);
    const offline = join(home, "offline.html");
    await run(process.execPath, [cli, "report", scenarioPayload.data.reportPath, "--out", offline], {
      env,
      maxBuffer: 20 * 1024 * 1024,
    });
    assert.match(await readFile(offline, "utf8"), /scenario/u);

    const perfSpec = join(home, "perf.json");
    const perfHtml = join(home, "perf.html");
    await writeFile(
      perfSpec,
      JSON.stringify({
        version: 1,
        launch: {
          command: process.execPath,
          args: [join(process.cwd(), "examples", "perf-tui.mjs")],
          cols: 80,
          rows: 24,
        },
        ready: [{ kind: "text", text: "TURN_0" }],
        warmupRounds: 0,
        rounds: 1,
        repeats: 1,
        phases: [
          {
            name: "short",
            samples: [
              {
                name: "add-turn",
                input: { type: "text", text: "x" },
                observe: [{ kind: "text", text: "TURN_{{seq}}" }],
                timeoutMs: 10000,
              },
            ],
          },
        ],
      })
    );
    const perfRun = await run(process.execPath, [cli, "perf", "--file", perfSpec, "--html", perfHtml], {
      env,
      maxBuffer: 20 * 1024 * 1024,
    });
    const perfPayload = JSON.parse(perfRun.stdout) as { ok: boolean };
    assert.equal(perfPayload.ok, true);
    assert.match(await readFile(perfHtml, "utf8"), /TuiLens performance evidence/u);
  } finally {
    await run(process.execPath, [cli, "shutdown"], { env, maxBuffer: 1024 * 1024 }).catch(() => undefined);
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

function scenarioResult(directory: string, overrides: Partial<ScenarioResult> = {}): ScenarioResult {
  return {
    pass: true,
    reportPath: join(directory, "scenario.json"),
    cols: 80,
    rows: 24,
    terminalProfile: "xterm-256color",
    renderer: "headless",
    steps: [{ index: 0, type: "wait", name: "ready", detail: 'wait text "READY"', elapsedMs: 3 }],
    ...overrides,
  };
}

function solidPng(width: number, height: number, color: [number, number, number]): Buffer {
  const png = new PNG({ width, height });
  for (let offset = 0; offset < png.data.length; offset += 4) png.data.set([...color, 255], offset);
  return PNG.sync.write(png);
}

function pixelAt(image: PNG, xRatio: number, yRatio: number): [number, number, number] {
  const x = Math.floor(image.width * xRatio);
  const y = Math.floor(image.height * yRatio);
  const offset = (y * image.width + x) * 4;
  return [image.data[offset]!, image.data[offset + 1]!, image.data[offset + 2]!];
}

function perfResult(directory: string): PerfResult {
  const summary = { count: 3, min: 1, p50: 2.5, p95: 4, p99: 4.5, max: 5, mean: 2.8 };
  return {
    pass: false,
    reportPath: join(directory, "perf.json"),
    environment: {
      platform: "linux",
      node: "v22.0.0",
      arch: "x64",
      cols: 80,
      rows: 24,
      terminalProfile: "xterm-256color",
      renderer: "headless",
    },
    settings: { rounds: 1, repeats: 1, warmupRounds: 0, maxRegression: 0.15 },
    metrics: [
      {
        phase: "short",
        name: "add-turn",
        elapsedMs: summary,
        samples: 3,
        stability: { spread: 2, verdict: "noisy" },
      },
    ],
    warmupStartupMs: null,
    processTree: {
      peakRssBytes: 2048,
      peakRootRssBytes: 1024,
      peakProcesses: 2,
      samples: 2,
      errors: 0,
      intervalMs: 1000,
      approximate: true,
      timeline: [
        { round: 1, atMs: 0, rssBytes: 1000, rootRssBytes: 500, processes: 1 },
        { round: 1, atMs: 1000, rssBytes: 2000, rootRssBytes: 1000, processes: 2 },
      ],
    },
    rounds: [
      {
        round: 1,
        startupMs: 20,
        metrics: [
          {
            phase: "short",
            name: "add-turn",
            elapsedMs: summary,
            samples: 3,
          },
        ],
        session: { receivedBytes: 10, appliedBytes: 10, writeBatches: 1 },
      },
    ],
    comparisons: [
      {
        phase: "short",
        name: "add-turn",
        baselineP50: 1,
        currentP50: 2.5,
        changeRatio: 1.5,
        baselineP95: 2,
        currentP95: 4,
        regression: true,
      },
    ],
    regressions: ["short/add-turn: regression"],
    errors: [],
  };
}
