import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { link, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SessionManager } from "../src/session/manager.js";
import { createHeadlessEngine } from "../src/engine/headless-core.js";
import { runPerf, type PerfResult } from "../src/perf/runner.js";
import { collectTree, parseDarwinProcessTable } from "../src/perf/resource.js";
import { summarize } from "../src/perf/stats.js";
import { buildPerfEvidence } from "../src/reporting/bundle.js";

const execute = promisify(execFile);

const fixture = [
  "-e",
  String.raw`
process.stdin.setRawMode(true);
let n = 0;
const dump = () => process.stdout.write("\x1b[H\x1b[2JTURN_" + n);
dump();
process.stdin.on("data", (chunk) => {
  if (!chunk.toString().includes("x")) return;
  n += 1;
  dump();
});
process.stdin.resume();
`,
];

const singleRound = {
  version: 1,
  launch: { command: process.execPath, args: fixture, cols: 40, rows: 8 },
  ready: [{ kind: "text", text: "TURN_0" }],
  rounds: 1,
  repeats: 2,
  measure: { processTree: false },
  phases: [
    {
      name: "add",
      samples: [
        {
          name: "add-turn",
          input: { type: "text", text: "x" },
          observe: [{ kind: "text", text: "TURN_{{seq}}" }],
          timeoutMs: 5000,
        },
      ],
    },
  ],
};

test("分位数统计保留极值并处理单样本", () => {
  assert.deepEqual(summarize([]), { count: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 });
  assert.deepEqual(summarize([7]), { count: 1, min: 7, p50: 7, p95: 7, p99: 7, max: 7, mean: 7 });
  const summary = summarize([1, 2, 3, 4, 5]);
  assert.equal(summary.min, 1);
  assert.equal(summary.max, 5);
  assert.equal(summary.p50, 3);
  assert.equal(summary.mean, 3);
  // 输入数组不能被排序副作用破坏。
  const values = [3, 1, 2];
  summarize(values);
  assert.deepEqual(values, [3, 1, 2]);
});

test("macOS ps 输出按 KiB 转换并构建完整进程树", () => {
  const records = parseDarwinProcessTable(
    ["  100   1  1000", "  200 100  2000", "  300 200  3000", "  400   1  4000", "malformed"].join("\n")
  );
  assert.deepEqual(records[0], { pid: 100, parentPid: 1, rssBytes: 1_024_000 });
  const tree = collectTree(records, 100);
  assert.deepEqual(
    tree.map((record) => record.pid),
    [100, 200, 300]
  );
  assert.equal(
    tree.reduce((total, record) => total + record.rssBytes, 0),
    6_144_000
  );
});

test("macOS 真实 ps 采样包含当前进程", { skip: process.platform !== "darwin" }, async () => {
  const { stdout } = await execute("ps", ["-eo", "pid=,ppid=,rss="], { maxBuffer: 16 * 1024 * 1024 });
  const records = parseDarwinProcessTable(stdout);
  const current = records.find((record) => record.pid === process.pid);
  assert.ok(current);
  assert.ok(current.rssBytes > 0);
});

test("性能场景按模板等待每次新证据，并能写出可比较的基线", { timeout: 120_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-perf-"));
  const manager = new SessionManager({ artifactDir: directory });
  const inputs = t.mock.method(manager, "inputAndWait");
  try {
    const spec = { ...singleRound, rounds: 2, measure: { processTree: true } };
    const baselinePath = join(directory, "baseline.json");
    const first = await runPerf(manager, { spec, directory, writeBaseline: baselinePath });
    assert.ok(!("matrix" in first));
    assert.equal(first.pass, true);
    assert.equal(first.environment.renderer, "webgl");
    const sampled = await Promise.all(inputs.mock.calls.map((call) => call.result!));
    assert.deepEqual(
      sampled.map((sample) => sample.session.renderer),
      ["webgl", "webgl", "webgl", "webgl"]
    );
    assert.equal(first.metrics[0]?.paintMs?.count, sampled.length);
    assert.equal(first.processTree.errors, 0);
    assert.ok(first.processTree.peakRootRssBytes > 0);
    // 2 轮 × 2 次重复 = 4 个样本。
    assert.equal(first.metrics.length, 1);
    assert.equal(first.metrics[0]!.samples, 4);
    assert.ok(first.metrics[0]!.elapsedMs.p50 > 0);
    assert.equal(first.rounds.length, 2);
    assert.deepEqual(first.errors, []);
    const baseline = JSON.parse(await readFile(baselinePath, "utf8")) as {
      version: number;
      environment: { renderer?: string };
      metrics: { phase: string; name: string; p50: number }[];
    };
    assert.equal(baseline.version, 1);
    assert.equal(baseline.environment.renderer, "webgl");
    assert.equal(baseline.metrics[0]?.phase, "add");
    assert.equal(baseline.metrics[0]?.name, "add-turn");

    // 与同一环境基线比较时，不应把正常波动当作回归。
    const second = await runPerf(manager, { spec, directory, baseline: baselinePath, maxRegression: 10 });
    assert.ok(!("matrix" in second));
    assert.equal(second.comparisons.length, 1);
    assert.equal(second.comparisons[0]!.baselineP50, baseline.metrics[0]!.p50);
    assert.equal(second.regressions.length, 0);
  } finally {
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("perf 支持明确要求 headless 和未提供绘制能力的引擎", { timeout: 60_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-perf-headless-"));
  const headless = new SessionManager({ artifactDir: directory });
  const custom = new SessionManager({ artifactDir: directory, engineFactory: createHeadlessEngine });
  try {
    for (const [manager, launch] of [
      [headless, { ...singleRound.launch, renderer: "headless" }],
      [custom, singleRound.launch],
    ] as const) {
      const inputs = t.mock.method(manager, "inputAndWait");
      const result = await runPerf(manager, { spec: { ...singleRound, launch }, directory });
      assert.ok(!("matrix" in result));
      assert.equal(result.pass, true);
      assert.equal(result.environment.renderer, "headless");
      assert.equal(result.metrics[0]?.samples, 2);
      assert.equal(result.metrics[0]?.paintMs, undefined);
      const sampled = await Promise.all(inputs.mock.calls.map((call) => call.result!));
      assert.deepEqual(
        sampled.map((sample) => sample.session.renderer),
        ["headless", "headless"]
      );
    }
    const graphics = await runPerf(headless, {
      spec: { ...singleRound, launch: { ...singleRound.launch, renderer: "headless", graphics: { sixel: true } } },
      directory,
    });
    assert.ok(!("matrix" in graphics));
    assert.equal(graphics.environment.renderer, "webgl");
    assert.equal(graphics.metrics[0]?.paintMs?.count, singleRound.repeats);
  } finally {
    await Promise.all([headless.closeAll(), custom.closeAll()]);
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("perf CLI 同时比较并写出基线时保留回归退出码和报告", { timeout: 60_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-perf-gate-"));
  const env = { ...process.env, TUILENS_HOME: directory };
  const cli = fileURLToPath(new URL("../src/interfaces/cli.js", import.meta.url));
  try {
    const spec = join(directory, "workload.json");
    const original = join(directory, "original.json");
    const next = join(directory, "next.json");
    const baseline = JSON.stringify({
      version: 1,
      environment: { platform: process.platform, cols: 40, rows: 8 },
      metrics: [{ phase: "add", name: "add-turn", p50: 0.001, p95: 0.001, p99: 0.001 }],
    });
    await Promise.all([writeFile(spec, JSON.stringify(singleRound)), writeFile(original, baseline)]);
    const alias = join(directory, "update-in-place.json");
    await link(original, alias);
    for (const target of [next, alias]) {
      let result: PerfResult | undefined;
      await assert.rejects(
        execute(process.execPath, [cli, "perf", "--file", spec, "--baseline", original, "--write-baseline", target], {
          env,
        }),
        (error: Error & { code?: number; stdout?: string }) => {
          assert.equal(error.code, 1);
          const output = JSON.parse(error.stdout!) as { ok: boolean; data: PerfResult };
          assert.equal(output.ok, true);
          result = output.data;
          return true;
        }
      );
      assert.ok(result?.baselinePath);
      assert.equal(result.pass, false);
      assert.equal(result.comparisons[0]?.regression, true);
      assert.equal(result.regressions.length, 1);
      assert.deepEqual(JSON.parse(await readFile(result.reportPath, "utf8")), result);
      if (target === next) assert.equal(await realpath(result.baselinePath), await realpath(original));
      assert.equal(await realpath(result.writtenBaselinePath!), await realpath(target));
      const evidence = await buildPerfEvidence(result);
      const baselines = evidence.artifacts.filter((artifact) => artifact.role === "baseline");
      assert.deepEqual(
        baselines.map((item) => item.path),
        [result.baselinePath, result.writtenBaselinePath]
      );
      assert.deepEqual(JSON.parse(await readFile(result.baselinePath, "utf8")), JSON.parse(baseline));
      assert.equal(JSON.parse(await readFile(target, "utf8")).metrics[0].p50, result.comparisons[0]?.currentP50);
    }
  } finally {
    await execute(process.execPath, [cli, "shutdown"], { env });
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("性能场景拒绝不合法规格与环境不匹配的基线", { timeout: 60_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-perf-invalid-"));
  const manager = new SessionManager({ artifactDir: directory });
  try {
    await assert.rejects(runPerf(manager, { spec: { version: 2 }, directory }), { code: "INVALID_PERF_SPEC" });
    await assert.rejects(
      runPerf(manager, { spec: { version: 1, launch: { command: "node" }, phases: [] }, directory }),
      { code: "INVALID_PERF_SPEC" }
    );
    const mismatch = join(directory, "mismatch.json");
    await (await import("node:fs/promises")).writeFile(
      mismatch,
      JSON.stringify({
        version: 1,
        createdAt: new Date().toISOString(),
        environment: { platform: "other", node: "v0", arch: "x", cols: 40, rows: 8 },
        metrics: [],
      })
    );
    await assert.rejects(
      runPerf(manager, {
        spec: {
          version: 1,
          launch: { command: process.execPath, args: fixture, cols: 40, rows: 8 },
          ready: [{ kind: "text", text: "TURN_0" }],
          rounds: 1,
          repeats: 1,
          phases: [
            {
              name: "add",
              samples: [{ input: { type: "text", text: "x" }, observe: [{ kind: "text", text: "TURN_1" }] }],
            },
          ],
        },
        directory,
        baseline: mismatch,
      }),
      { code: "PERF_ENVIRONMENT_MISMATCH" }
    );
  } finally {
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

const headlessSpec = { ...singleRound, launch: { ...singleRound.launch, renderer: "headless" }, repeats: 1 };
const validMetric = { phase: "add", name: "add-turn", p50: 10, p95: 20, p99: 30 };
for (const [name, metrics, environment, code] of [
  ["empty", [], {}, "INVALID_BASELINE"],
  ["no common metrics", [{ ...validMetric, name: "other" }], {}, "INVALID_BASELINE"],
  ["missing p50", [{ ...validMetric, p50: undefined }], {}, "INVALID_BASELINE"],
  ["zero p50", [{ ...validMetric, p50: 0 }], {}, "INVALID_BASELINE"],
  ["duplicate", [validMetric, validMetric], {}, "INVALID_BASELINE"],
  ["partial", [validMetric, { ...validMetric, name: "deleted" }], {}, "INVALID_BASELINE"],
  ["arch", [validMetric], { arch: "other" }, "PERF_ENVIRONMENT_MISMATCH"],
  ["Node major", [validMetric], { node: "v12.1.0" }, "PERF_ENVIRONMENT_MISMATCH"],
] as const) {
  test("perf rejects invalid or incompatible baselines: " + name, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "tuilens-gate-"));
    const manager = new SessionManager({ artifactDir: directory });
    t.after(async () => {
      await manager.closeAll();
      await rm(directory, { recursive: true, force: true });
    });
    const baseline = join(directory, "baseline.json");
    await writeFile(
      baseline,
      JSON.stringify({
        version: 1,
        environment: { platform: process.platform, cols: 40, rows: 8, ...environment },
        metrics,
      })
    );
    await assert.rejects(manager.perf({ spec: headlessSpec, baseline }), { code });
  });
}

test("perf respects startup opt-out and never uses input contents as a sample name", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-measure-"));
  const manager = new SessionManager({ artifactDir: directory });
  t.after(async () => {
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true });
  });
  const writeBaseline = join(directory, "nested", "data.json");
  const result = await manager.perf({
    spec: {
      ...headlessSpec,
      warmupRounds: 1,
      measure: { startup: false, processTree: false },
      phases: [
        {
          name: "add",
          samples: [{ input: { type: "text", text: "xPRIVATE" }, observe: [{ kind: "text", text: "TURN_1" }] }],
        },
      ],
    },
    writeBaseline,
  });
  assert.ok(!("matrix" in result));
  assert.equal(result.rounds[0]?.startupMs, undefined);
  assert.equal(result.warmupStartupMs, null);
  assert.equal(result.metrics[0]?.name, "text-1");
  const { renderPerfHtmlReport } = await import("../src/reporting/html-report.js");
  assert.doesNotMatch((await renderPerfHtmlReport(result)).html, /PRIVATE/);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  assert.doesNotMatch(await readFile(writeBaseline, "utf8"), /PRIVATE/);
});
test("perf applies sample.region to text conditions without their own region", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-region-"));
  const manager = new SessionManager({ artifactDir: directory });
  t.after(async () => {
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true });
  });
  const sample = { ...singleRound.phases[0]!.samples[0], timeoutMs: 200, region: { x: 0, y: 7, width: 10, height: 1 } };
  await assert.rejects(manager.perf({ spec: { ...headlessSpec, phases: [{ name: "add", samples: [sample] }] } }), {
    code: "PERF_NO_DATA",
  });
});

test("perf rejects ambiguous phase/sample pairs and incomplete comparisons even with an environment override", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-metrics-"));
  const manager = new SessionManager({ artifactDir: directory });
  t.after(async () => {
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true });
  });
  const phase = headlessSpec.phases[0]!;
  await assert.rejects(manager.perf({ spec: { ...headlessSpec, phases: [phase, phase] } }), {
    code: "INVALID_PERF_SPEC",
  });
  const baseline = join(directory, "baseline.json");
  await writeFile(
    baseline,
    JSON.stringify({ version: 1, environment: { platform: "old", cols: 40, rows: 8 }, metrics: [validMetric] })
  );
  const spec = {
    ...headlessSpec,
    phases: [{ ...phase, samples: [...phase.samples, { ...phase.samples[0], name: "new" }] }],
  };
  await assert.rejects(manager.perf({ spec, baseline, allowEnvironmentMismatch: true }), { code: "INVALID_BASELINE" });
});

test("perf rejects invalid baseline destinations before starting the program", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-invalid-destination-"));
  const manager = new SessionManager({ artifactDir: directory });
  t.after(async () => {
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  const spy = t.mock.method(manager, "launchWorkflow");
  await assert.rejects(manager.perf({ spec: headlessSpec, writeBaseline: directory }), { code: "INVALID_ARGUMENT" });
  assert.equal(spy.mock.callCount(), 0);
});

test("perf keeps phase and name distinct even when they contain separators", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-keys-"));
  const manager = new SessionManager({ artifactDir: directory });
  t.after(async () => {
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  const sample = headlessSpec.phases[0]!.samples[0]!;
  const result = await manager.perf({
    spec: {
      ...headlessSpec,
      phases: [
        { name: "a", samples: [{ ...sample, name: "b\0c" }] },
        { name: "a\0b", samples: [{ ...sample, name: "c" }] },
      ],
    },
  });
  assert.ok(!("matrix" in result));
  assert.equal(result.metrics.length, 2);
});
