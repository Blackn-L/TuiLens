import { privateInputs } from "./private-inputs.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { PNG } from "pngjs";
import { createBrowserEngine } from "../src/engine/browser-engine.js";
import { replayRecording } from "../src/recording/replay.js";
import { RecordingWriter } from "../src/recording/writer.js";
import { exportRecordingFrames, exportRecordingToCast, exportRecordingToGif } from "../src/recording/export.js";
import { exportRecordingToGif as exportRecordingToGifFromSdk, MAX_GIF_BYTES } from "../src/index.js";
import { DEFAULT_TERMINAL_THEME } from "../src/engine/theme.js";
import { SessionManager } from "../src/session/manager.js";
import { dispatch } from "../src/transport/dispatcher.js";
import { methodSchemas } from "../src/core/protocol.js";
import type { BrowserEngineOptions, EngineFactory, TerminalEngine, TerminalSnapshot } from "../src/core/types.js";
import { resolveTerminalProfile } from "../src/profiles/index.js";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../src/interfaces/cli.js", import.meta.url));

const header = { type: "header", version: 2, cols: 10, rows: 2, renderer: "headless" } as const;
function snapshot(frameId: number): TerminalSnapshot {
  return {
    frameId,
    capturedAt: "now",
    cols: 10,
    rows: 2,
    text: "REPLAY",
    lines: ["REPLAY"],
    cells: [],
    cursor: { x: 0, y: 0, visible: true, style: "block", blink: false },
    modes: { alternateScreen: false, bracketedPaste: false, applicationCursorKeys: false, mouseTracking: "none" },
  };
}

function fake(overrides: Partial<TerminalEngine> = {}) {
  const calls = { close: 0, screenshot: 0, write: [] as string[], resize: [] as number[][] };
  const engine: TerminalEngine = {
    write: async (data) => {
      calls.write.push(data);
    },
    resize: async (cols, rows) => {
      calls.resize.push([cols, rows]);
    },
    state: async () => snapshot(0),
    snapshot: async (frameId) => snapshot(frameId),
    screenshot: async () => {
      calls.screenshot += 1;
      return { png: Buffer.from("PNG fixture"), width: 10, height: 2 };
    },
    close: async () => {
      calls.close += 1;
    },
    ...overrides,
  };
  return { engine, calls };
}

async function recording(directory: string, events: unknown[]) {
  const file = join(directory, "input.jsonl");
  await writeFile(file, [header, ...events].map((item) => JSON.stringify(item)).join("\n") + "\n");
  return file;
}

test("录制标记截断并在并发 append 与 close 时保留合法顺序", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-record-order-"));
  try {
    const writer = await RecordingWriter.create(directory, "order", header, 4096);
    const first = writer.append({ type: "output", data: "first" });
    const second = writer.append({ type: "resize", cols: 12, rows: 3 });
    await Promise.all([first, second, writer.close(), writer.close()]);
    const records = (await readFile(writer.path, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; truncated?: boolean });
    assert.deepEqual(
      records.map((item) => item.type),
      ["header", "output", "resize", "end"]
    );
    assert.equal(records.at(-1)?.truncated, false);
    const dropped = await RecordingWriter.create(directory, "truncated", header, 4096);
    dropped.markTruncated();
    await dropped.close();
    const file = await readFile(dropped.path, "utf8");
    assert.match(file, /"truncated":true/u);
    await assert.rejects(replayRecording(dropped.path, { artifactDir: directory }), { code: "TRUNCATED_RECORDING" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("退出码缺失时录制写出 -1 并可被自身回放", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-record-exit-code-"));
  try {
    const writer = await RecordingWriter.create(directory, "legacy-exit", header);
    await writer.append({ type: "output", data: "bye" });
    await writer.append({ type: "exit", code: undefined as unknown as number });
    await writer.close();
    const records = (await readFile(writer.path, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(records.find((record) => record.type === "exit")?.code, -1);

    const memory = fake();
    const result = await replayRecording(writer.path, {
      artifactDir: directory,
      engineFactory: async () => memory.engine,
    });
    assert.deepEqual(memory.calls.write, ["bye"]);
    assert.equal(result.totalEvents, 3);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("旧录制缺少 exit code 时仍可回放与导出 cast", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-record-legacy-exit-"));
  try {
    const path = await recording(directory, [
      { type: "output", data: "legacy", atMs: 10 },
      { type: "exit", atMs: 20 },
      { type: "end", truncated: false, atMs: 30 },
    ]);
    const memory = fake();
    const result = await replayRecording(path, {
      artifactDir: directory,
      engineFactory: async () => memory.engine,
    });
    assert.deepEqual(memory.calls.write, ["legacy"]);
    assert.equal(result.totalEvents, 3);

    const castPath = join(directory, "legacy.cast");
    const cast = await exportRecordingToCast(path, castPath);
    assert.equal(cast.events, 1);
    assert.match(await readFile(castPath, "utf8"), /"legacy"/u);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("显式畸形的 exit code 仍被回放与导出拒绝", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-record-bad-exit-code-"));
  try {
    for (const code of ["7", null, 1.5]) {
      const path = await recording(directory, [
        { type: "output", data: "x", atMs: 10 },
        { type: "exit", code, atMs: 20 },
        { type: "end", truncated: false, atMs: 30 },
      ]);
      await assert.rejects(replayRecording(path, { artifactDir: directory }), { code: "INVALID_RECORDING" });
      await assert.rejects(exportRecordingToCast(path, join(directory, "bad.cast")), {
        code: "INVALID_RECORDING",
      });
    }
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("录制容量参数与大小上限拒绝超限数据", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-record-cap-"));
  try {
    await assert.rejects(RecordingWriter.create(directory, "small", header, 1024), { code: "INVALID_RECORDING_LIMIT" });
    await assert.rejects(RecordingWriter.create(directory, "large", header, 65 * 1024 * 1024), {
      code: "INVALID_RECORDING_LIMIT",
    });
    const writer = await RecordingWriter.create(directory, "cap", header, 4096);
    await writer.append({ type: "output", data: "x".repeat(5000) });
    await writer.close();
    assert.ok((await stat(writer.path)).size <= 4096);
    await assert.rejects(replayRecording(writer.path, { artifactDir: directory }), { code: "TRUNCATED_RECORDING" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("无结尾、提前结尾、乱序和事件超限在创建引擎前拒绝", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-record-invalid-"));
  let engines = 0;
  const engineFactory: EngineFactory = async () => {
    engines += 1;
    return fake().engine;
  };
  const manager = { artifactDir: directory, engineFactory };
  try {
    const cases: [unknown[], string][] = [
      [[{ type: "output", data: "x", atMs: 1 }], "INCOMPLETE_RECORDING"],
      [
        [
          { type: "end", truncated: false, atMs: 1 },
          { type: "output", data: "x", atMs: 2 },
          { type: "end", truncated: false, atMs: 3 },
        ],
        "INVALID_RECORDING",
      ],
      [
        [
          { type: "output", data: "x", atMs: 3 },
          { type: "end", truncated: false, atMs: 2 },
        ],
        "INVALID_RECORDING",
      ],
      [
        [
          ...Array.from({ length: 100000 }, () => ({ type: "output", data: "", atMs: 0 })),
          { type: "end", truncated: false, atMs: 1 },
        ],
        "RECORDING_EVENT_LIMIT",
      ],
    ];
    for (const [events, code] of cases) {
      await assert.rejects(replayRecording(await recording(directory, events), manager), { code });
    }
    assert.equal(engines, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("回放应用输出和 resize，但不会执行录制输入", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-replay-safe-"));
  const memory = fake();
  try {
    const path = await recording(directory, [
      { type: "output", data: "first", atMs: 1 },
      { type: "input", action: { type: "raw", data: "never execute" }, atMs: 2 },
      { type: "resize", cols: 20, rows: 4, atMs: 3 },
      { type: "output", data: "last", atMs: 4 },
      { type: "end", truncated: true, atMs: 5 },
    ]);
    const result = await replayRecording(
      path,
      { artifactDir: directory, engineFactory: async () => memory.engine },
      { allowTruncated: true }
    );
    assert.deepEqual(memory.calls.write, ["first", "last"]);
    assert.deepEqual(memory.calls.resize, [[20, 4]]);
    assert.equal(result.snapshot.frameId, 3);
    assert.equal(result.truncated, true);
    assert.equal(memory.calls.close, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("新录制内嵌最终渲染 profile，无 profile 时使用默认能力", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-replay-profile-"));
  const profile = await resolveTerminalProfile("kitty");
  const { env: _env, source: _source, ...renderProfile } = profile;
  const memory = fake();
  let received: unknown;
  const engineFactory: EngineFactory = async (options) => {
    received = options;
    return memory.engine;
  };
  try {
    const writer = await RecordingWriter.create(directory, "profile", {
      ...header,
      renderer: "webgl",
      profile: renderProfile,
    });
    await writer.append({ type: "output", data: "profile" });
    await writer.close();
    const persisted = JSON.parse((await readFile(writer.path, "utf8")).split("\n")[0]!) as {
      renderer?: string;
      profile: { env?: unknown; source?: unknown; capabilities: { graphics: { kitty: boolean } } };
    };
    assert.equal(persisted.renderer, "webgl");
    assert.equal("env" in persisted.profile, false);
    assert.equal("source" in persisted.profile, false);
    assert.equal(persisted.profile.capabilities.graphics.kitty, true);
    await replayRecording(writer.path, { artifactDir: directory, engineFactory });
    const options = received as { renderer?: string; profile: { env: object; source: object; capabilities: object } };
    assert.equal(options.renderer, "webgl");
    assert.deepEqual(options.profile.env, {});
    assert.deepEqual(options.profile.source, { kind: "preset", reference: "kitty-0.40" });
    assert.deepEqual(options.profile.capabilities, profile.capabilities);
    received = undefined;
    await replayRecording(await recording(directory, [{ type: "end", truncated: false, atMs: 0 }]), {
      artifactDir: directory,
      engineFactory,
    });
    assert.equal((received as { renderer?: string }).renderer, "headless");
    assert.equal((received as { images?: string }).images, undefined);
    assert.equal("profile" in (received as object), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("成功回放允许引擎清理超过 5 秒", { timeout: 20000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-replay-slow-close-"));
  const memory = fake({
    close: async () => {
      await sleep(5100);
    },
  });
  try {
    const path = await recording(directory, [{ type: "end", truncated: false, atMs: 0 }]);
    const result = await replayRecording(path, { artifactDir: directory, engineFactory: async () => memory.engine });
    assert.equal(result.events, 1);
    assert.equal(result.snapshot.text, "REPLAY");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("快照内取消不会继续截图或写出成功产物", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-replay-snapshot-abort-"));
  const controller = new AbortController();
  const memory = fake({
    snapshot: async (frameId) => {
      controller.abort();
      return snapshot(frameId);
    },
  });
  try {
    const path = await recording(directory, [{ type: "end", truncated: false, atMs: 0 }]);
    await assert.rejects(
      replayRecording(
        path,
        { artifactDir: directory, engineFactory: async () => memory.engine },
        { signal: controller.signal }
      ),
      { code: "ABORTED" }
    );
    assert.equal(memory.calls.screenshot, 0);
    assert.equal(memory.calls.close, 1);
    assert.deepEqual(await readdir(directory), ["input.jsonl"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("写入悬挂时取消主动关闭引擎并有界返回", { timeout: 5000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-replay-write-abort-"));
  const controller = new AbortController();
  let resolveStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });
  const memory = fake({
    write: () => {
      resolveStarted();
      return new Promise<void>(() => {});
    },
  });
  try {
    const path = await recording(directory, [
      { type: "output", data: "blocked", atMs: 0 },
      { type: "end", truncated: false, atMs: 0 },
    ]);
    const replay = replayRecording(
      path,
      { artifactDir: directory, engineFactory: async () => memory.engine },
      { signal: controller.signal }
    );
    const rejected = assert.rejects(replay, { code: "ABORTED" });
    await started;
    controller.abort();
    await rejected;
    assert.equal(memory.calls.close, 1);
    assert.equal(memory.calls.screenshot, 0);
    assert.deepEqual(await readdir(directory), ["input.jsonl"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("计时回放等待取消统一为 ABORTED", { timeout: 5000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-replay-delay-abort-"));
  const controller = new AbortController();
  const memory = fake();
  try {
    const path = await recording(directory, [
      { type: "output", data: "not yet", atMs: 2000 },
      { type: "end", truncated: false, atMs: 2001 },
    ]);
    let ready!: () => void;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const replay = replayRecording(
      path,
      {
        artifactDir: directory,
        engineFactory: async () => {
          ready();
          return memory.engine;
        },
      },
      { speed: 1, signal: controller.signal }
    );
    const rejected = assert.rejects(replay, { code: "ABORTED" });
    // 等待确实进入引擎生命周期，避免并行负载下 25ms 先于文件读取完成。
    await started;
    controller.abort();
    await rejected;
    assert.deepEqual(memory.calls.write, []);
    assert.equal(memory.calls.close, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("取消时引擎关闭悬挂也会有界失败并保留清理诊断", { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-replay-cleanup-abort-"));
  const controller = new AbortController();
  const memory = fake({
    snapshot: async (frameId) => {
      controller.abort();
      return snapshot(frameId);
    },
    close: async () => new Promise<void>(() => {}),
  });
  try {
    const path = await recording(directory, [{ type: "end", truncated: false, atMs: 0 }]);
    const started = performance.now();
    await assert.rejects(
      replayRecording(
        path,
        { artifactDir: directory, engineFactory: async () => memory.engine },
        { signal: controller.signal }
      ),
      (error: unknown) => {
        assert.equal((error as { code: string }).code, "ABORTED");
        assert.match((error as { details: { cleanup: string } }).details.cleanup, /5 秒/u);
        return true;
      }
    );
    assert.ok(performance.now() - started < 7000);
    assert.deepEqual(await readdir(directory), ["input.jsonl"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("--at-ms 与 --at-event 停在时间轴中间帧，并报告 stoppedAt/total 元数据", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-replay-seek-"));
  const memory = fake();
  try {
    const path = await recording(directory, [
      { type: "output", data: "a", atMs: 10 },
      { type: "resize", cols: 20, rows: 4, atMs: 20 },
      { type: "output", data: "b", atMs: 30 },
      { type: "input", action: { type: "raw", data: "ignored" }, atMs: 40 },
      { type: "output", data: "c", atMs: 50 },
      { type: "exit", code: 0, atMs: 60 },
      { type: "end", truncated: false, atMs: 70 },
    ]);
    const manager = { artifactDir: directory, engineFactory: async () => memory.engine };
    const atMs = await replayRecording(path, manager, { untilMs: 30 });
    assert.deepEqual(memory.calls.write, ["a", "b"]);
    assert.deepEqual(memory.calls.resize, [[20, 4]]);
    assert.equal(atMs.snapshot.frameId, 3);
    assert.equal(atMs.stoppedAtMs, 30);
    assert.equal(atMs.totalEvents, 7);
    assert.equal(atMs.totalDurationMs, 70);
    // events 只计实际应用的条数；totalEvents 保留录制文件的全量计数。
    assert.equal(atMs.events, 3);
    assert.equal(atMs.screenshot?.frameId, 3);
    const metadata = JSON.parse(await readFile(atMs.screenshot!.path.replace(/\.png$/, ".json"), "utf8")) as Record<
      string,
      unknown
    >;
    assert.equal(metadata.stoppedAtMs, 30);
    assert.equal(metadata.totalEvents, 7);
    assert.equal(metadata.totalDurationMs, 70);

    memory.calls.write.length = 0;
    memory.calls.resize.length = 0;
    const atEvent = await replayRecording(path, manager, { untilEvent: 2 });
    assert.deepEqual(memory.calls.write, ["a"]);
    assert.deepEqual(memory.calls.resize, [[20, 4]]);
    assert.equal(atEvent.snapshot.frameId, 2);
    assert.equal(atEvent.stoppedAtMs, 20);
    assert.equal(atEvent.totalDurationMs, 70);
    assert.equal(atEvent.truncated, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("--at-ms 边界：0 只保留 atMs=0 事件，超出录制末尾时等价于完整回放", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-replay-seek-edge-"));
  const memory = fake();
  try {
    const path = await recording(directory, [
      { type: "output", data: "zero", atMs: 0 },
      { type: "output", data: "one", atMs: 1 },
      { type: "end", truncated: false, atMs: 2 },
    ]);
    const manager = { artifactDir: directory, engineFactory: async () => memory.engine };
    const zero = await replayRecording(path, manager, { untilMs: 0 });
    assert.deepEqual(memory.calls.write, ["zero"]);
    assert.equal(zero.snapshot.frameId, 1);
    assert.equal(zero.stoppedAtMs, 0);
    memory.calls.write.length = 0;
    const beyond = await replayRecording(path, manager, { untilMs: 7 * 24 * 60 * 60 * 1000 });
    assert.deepEqual(memory.calls.write, ["zero", "one"]);
    assert.equal(beyond.stoppedAtMs, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("untilMs/untilEvent/screenshot 非法值在创建引擎前拒绝", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-replay-seek-invalid-"));
  let engines = 0;
  const engineFactory: EngineFactory = async () => {
    engines += 1;
    return fake().engine;
  };
  const manager = { artifactDir: directory, engineFactory };
  try {
    const path = await recording(directory, [{ type: "end", truncated: false, atMs: 0 }]);
    for (const options of [
      { untilMs: -1 },
      { untilMs: 1.5 },
      { untilMs: 7 * 24 * 60 * 60 * 1000 + 1 },
      { untilMs: Number.POSITIVE_INFINITY },
      { untilEvent: 0 },
      { untilEvent: 1.5 },
      { untilEvent: 100001 },
      { screenshot: "yes" as unknown as boolean },
    ]) {
      await assert.rejects(replayRecording(path, manager, options), { code: "INVALID_ARGUMENT" });
    }
    assert.equal(engines, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("完整回放截图保留超出懒加载历史窗口的早期输出", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-replay-history-"));
  try {
    const path = await recording(directory, [
      { type: "output", data: "\x1b[48;2;255;0;0m \x1b[0m", atMs: 0 },
      { type: "output", data: "\x1b[2;1HSECOND ROW", atMs: 10 },
      { type: "end", truncated: false, atMs: 20 },
    ]);
    const result = await replayRecording(path, {
      artifactDir: directory,
      engineFactory: (options) => createBrowserEngine({ ...options, maxVisualReplayBytes: 24 }),
    });
    assert.equal(result.truncated, false);
    assert.equal(result.snapshot.cells[0]![0]!.bg, "#ff0000");
    const png = PNG.sync.read(await readFile(result.screenshot!.path));
    assert.equal(png.data.readUIntBE(0, 3), 0xff0000);
    assert.equal(result.snapshot.render?.renderer, result.renderer);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("--no-screenshot 不调用浏览器引擎工厂、不产出 PNG，只写含定位元数据的 JSON", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-replay-no-screenshot-"));
  let browserFactories = 0;
  const engineFactory: EngineFactory = async () => {
    browserFactories += 1;
    throw new Error("browser engine factory must not be used with screenshot:false");
  };
  try {
    const path = await recording(directory, [
      { type: "output", data: "plain text frame", atMs: 5 },
      { type: "resize", cols: 30, rows: 5, atMs: 10 },
      { type: "end", truncated: false, atMs: 15 },
    ]);
    const result = await replayRecording(
      path,
      { artifactDir: directory, engineFactory },
      {
        screenshot: false,
        untilMs: 10,
      }
    );
    assert.equal(browserFactories, 0);
    assert.equal(result.screenshot, null);
    assert.equal(result.renderer, "headless");
    assert.equal(result.snapshot.frameId, 2);
    assert.equal(result.snapshot.cols, 30);
    assert.equal(result.snapshot.rows, 5);
    // 真实无头核心按 30 列换行；只断言内容被应用，不绑定行布局。
    assert.match(result.snapshot.text, /plain text/u);
    assert.equal(result.stoppedAtMs, 10);
    assert.equal(result.totalEvents, 3);
    assert.equal(result.totalDurationMs, 15);
    const files = await readdir(directory);
    assert.equal(
      files.some((name) => name.endsWith(".png")),
      false
    );
    const metadataName = files.find((name) => /^replay-.*\.json$/u.test(name));
    assert.ok(metadataName);
    const metadata = JSON.parse(await readFile(join(directory, metadataName), "utf8")) as Record<string, unknown>;
    assert.equal(metadata.screenshot, null);
    assert.equal(metadata.stoppedAtMs, 10);
    assert.equal(metadata.totalEvents, 3);
    assert.equal(metadata.totalDurationMs, 15);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("默认 screenshot 保持兼容：仍使用注入引擎并产出 PNG 与同名 JSON", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-replay-default-screenshot-"));
  const memory = fake();
  try {
    const path = await recording(directory, [
      { type: "output", data: "x", atMs: 1 },
      { type: "end", truncated: false, atMs: 2 },
    ]);
    const result = await replayRecording(path, {
      artifactDir: directory,
      engineFactory: async () => memory.engine,
    });
    assert.ok(result.screenshot);
    assert.equal(memory.calls.screenshot, 1);
    const files = await readdir(directory);
    assert.deepEqual(
      files.filter((name) => name.startsWith("replay-")).map((name) => name.replace(/^replay-[0-9a-f-]+\./u, "")),
      ["json", "png"]
    );
    // stoppedAtMs 是时间轴停止位置（含 end 事件），完整回放时等于录制总时长。
    assert.equal(result.stoppedAtMs, 2);
    assert.equal(result.totalEvents, 2);
    assert.equal(result.totalDurationMs, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("录制头自动写入 startedAt，marker 有界校验并可回放", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-record-marker-"));
  try {
    const writer = await RecordingWriter.create(directory, "marker", header);
    await writer.append({ type: "output", data: "before" });
    await writer.append({ type: "marker", name: "login", label: "用户登录", data: { user: "dev" } });
    await writer.append({ type: "marker", name: "step-2" });
    await writer.close();
    const lines = (await readFile(writer.path, "utf8")).trim().split("\n");
    const head = JSON.parse(lines[0]!) as { startedAt?: string; version: number };
    assert.equal(head.version, 2);
    assert.match(head.startedAt ?? "", /^\d{4}-\d{2}-\d{2}T/u);
    const markerLine = JSON.parse(lines[2]!) as { type: string; name: string; label?: string; data?: unknown };
    assert.equal(markerLine.type, "marker");
    assert.equal(markerLine.name, "login");
    assert.equal(markerLine.label, "用户登录");
    assert.deepEqual(markerLine.data, { user: "dev" });
    // 回放接受 marker 且不执行它。
    const memory = fake();
    const result = await replayRecording(writer.path, {
      artifactDir: directory,
      engineFactory: async () => memory.engine,
    });
    assert.equal(result.totalEvents, 4);
    assert.deepEqual(memory.calls.write, ["before"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  const rejects = await mkdtemp(join(tmpdir(), "tuilens-record-marker-limit-"));
  try {
    const writer = await RecordingWriter.create(rejects, "limit", header);
    await assert.rejects(writer.append({ type: "marker", name: "" }), { code: "INVALID_ARGUMENT" });
    await assert.rejects(writer.append({ type: "marker", name: "x".repeat(129) }), { code: "INVALID_ARGUMENT" });
    await assert.rejects(writer.append({ type: "marker", name: "ok", label: "x".repeat(257) }), {
      code: "INVALID_ARGUMENT",
    });
    await assert.rejects(writer.append({ type: "marker", name: "ok", data: { payload: "x".repeat(5000) } }), {
      code: "INVALID_ARGUMENT",
    });
    await writer.close();
  } finally {
    await rm(rejects, { recursive: true, force: true });
  }
});

test("旧版 version:2 录制无 startedAt 与 marker 时仍可回放", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-record-legacy-"));
  try {
    const path = await recording(directory, [
      { type: "output", data: "legacy", atMs: 1 },
      { type: "end", truncated: false, atMs: 2 },
    ]);
    const memory = fake();
    const result = await replayRecording(path, {
      artifactDir: directory,
      engineFactory: async () => memory.engine,
    });
    assert.deepEqual(memory.calls.write, ["legacy"]);
    assert.equal(result.totalEvents, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test(".cast 导出使用共享 16 色 theme，默认脱敏 text/paste，显式开启后输出预览", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-record-cast-"));
  try {
    const source = await recording(directory, [
      { type: "output", data: "\u001b[31mhello\u001b[0m", atMs: 500 },
      { type: "resize", cols: 120, rows: 40, atMs: 1000 },
      { type: "input", action: { type: "text", text: "secret-token" }, atMs: 1500 },
      { type: "input", action: { type: "paste", text: "pasted-password" }, atMs: 1600 },
      { type: "input", action: { type: "key", key: "Enter" }, atMs: 1700 },
      { type: "input", action: { type: "click", x: 42, y: 18 }, atMs: 1800 },
      { type: "marker", name: "step-2", label: "保存配置", atMs: 2000 },
      { type: "end", truncated: false, atMs: 2500 },
    ]);
    const castPath = join(directory, "session.cast");
    const result = await exportRecordingToCast(source, castPath);
    assert.equal(result.markers, 1);
    assert.equal(result.redacted, 2);
    const lines = (await readFile(castPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const head = lines[0] as {
      version: number;
      width: number;
      height: number;
      timestamp?: number;
      theme: { fg: string; bg: string; palette: string };
    };
    assert.equal(head.version, 2);
    assert.equal(head.width, 10);
    assert.equal(head.height, 2);
    assert.equal(head.theme.fg, DEFAULT_TERMINAL_THEME.foreground);
    assert.equal(head.theme.bg, DEFAULT_TERMINAL_THEME.background);
    assert.equal(head.theme.palette.split(":").length, 16);
    assert.equal(head.theme.palette, DEFAULT_TERMINAL_THEME.palette.join(":"));
    assert.equal(lines[1]?.[0], 0.5);
    assert.equal(lines[1]?.[1], "o");
    assert.equal(lines[2]?.[1], "r");
    assert.equal(lines[2]?.[2], "120x40");
    // 默认脱敏：text/paste 只输出长度。
    const markerTexts = lines
      .filter((line) => line[1] === "m")
      .map((line) => line[2])
      .join("\n");
    assert.match(markerTexts, /text \(12 chars\)/u);
    assert.match(markerTexts, /paste \(15 chars\)/u);
    assert.doesNotMatch(markerTexts, /secret-token|pasted-password/u);
    assert.match(markerTexts, /key Enter/u);
    assert.match(markerTexts, /click \(42,18\)/u);
    assert.match(markerTexts, /保存配置/u);
    assert.equal(head.timestamp, undefined);
    // 显式开启后输出受控预览。
    const explicitPath = join(directory, "session-text.cast");
    await exportRecordingToCast(source, explicitPath, { includeInputText: true });
    const explicit = await readFile(explicitPath, "utf8");
    assert.match(explicit, /secret-token/u);
    assert.match(explicit, /pasted-password/u);
    // --no-input-markers 不映射输入。
    const noInputPath = join(directory, "session-noinput.cast");
    const noInput = await exportRecordingToCast(source, noInputPath, { includeInputMarkers: false });
    assert.equal(noInput.markers, 1);
    assert.doesNotMatch(await readFile(noInputPath, "utf8"), /secret-token|\(12 chars\)/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test(".cast 分块和输入预览在截断边界保留完整的 Unicode 码点", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-cast-unicode-"));
  try {
    const data = "a".repeat(1024 * 1024 - 1) + "😀!";
    const prefix = "b".repeat(78);
    const source = await recording(directory, [
      { type: "output", data, atMs: 0 },
      { type: "input", action: { type: "text", text: prefix + "😀!" }, atMs: 10 },
      { type: "end", truncated: false, atMs: 20 },
    ]);
    const path = join(directory, "session.cast");
    await exportRecordingToCast(source, path, { includeInputText: true });
    const events = (await readFile(path, "utf8"))
      .trim()
      .split("\n")
      .slice(1)
      .map((line) => JSON.parse(line));
    assert.equal(events[1][2], "😀!");
    assert.equal(events[0][2] + events[1][2], data);
    assert.equal(events[2][2], `text "${prefix}…"`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("PNG 和 GIF 导出窗口可从最后一次输出与 end 之间开始", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-export-tail-"));
  try {
    const source = await recording(directory, [
      { type: "output", data: "READY", atMs: 0 },
      { type: "end", truncated: false, atMs: 400 },
    ]);
    const options = { fromMs: 200, everyMs: 100, engineFactory: stubExportEngineFactory() };
    const frames = await exportRecordingFrames(source, join(directory, "frames"), options);
    assert.equal(frames.endMs, 400);
    assert.deepEqual(
      frames.frames.map((frame) => frame.atMs),
      [200, 300, 400]
    );
    const gif = await exportRecordingToGif(source, join(directory, "tail.gif"), options);
    assert.equal(gif.endMs, 400);
    assert.equal(gif.frames, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("--format frames 按固定间隔与 marker 导出 PNG 并受 maxFrames 限制", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-record-frames-"));
  try {
    const source = await recording(directory, [
      { type: "output", data: "frame-1", atMs: 0 },
      { type: "marker", name: "first", atMs: 250 },
      { type: "output", data: "frame-2", atMs: 500 },
      { type: "marker", name: "second", label: "第二个", atMs: 750 },
      { type: "end", truncated: false, atMs: 1000 },
    ]);
    const outputDir = join(directory, "frames-every");
    const result = await exportRecordingFrames(source, outputDir, {
      everyMs: 200,
      maxFrames: 3,
      engineFactory: stubExportEngineFactory(),
    });
    assert.equal(result.frames.length, 3);
    assert.equal(result.truncated, true);
    assert.deepEqual(
      result.frames.map((frame) => frame.atMs),
      [0, 200, 400]
    );
    const files = await readdir(outputDir);
    assert.ok(files.includes("frames.json"));
    assert.ok(files.includes("frame-0001.png"));
    assert.ok(files.includes("frame-0003.png"));
    // 单引擎单遍重放：目录里只能有 frames.json 与 N 张序列帧，不能残留 replay-<uuid>.png 副本。
    assert.equal(files.length, 4);
    assert.equal(
      files.some((name) => name.startsWith("replay-")),
      false
    );
    const manifest = JSON.parse(await readFile(join(outputDir, "frames.json"), "utf8")) as {
      frames: { index: number; atMs: number; file: string }[];
      truncated: boolean;
      sourceTruncated: boolean;
    };
    assert.equal(manifest.truncated, true);
    assert.equal(manifest.sourceTruncated, false);
    assert.equal(result.sourceTruncated, false);
    assert.equal(manifest.frames.length, 3);
    // marker 时间点截帧。
    const markerDir = join(directory, "frames-markers");
    const markers = await exportRecordingFrames(source, markerDir, {
      atMarkers: true,
      engineFactory: stubExportEngineFactory(),
    });
    assert.deepEqual(
      markers.frames.map((frame) => frame.marker),
      ["first", "第二个"]
    );
    assert.equal(markers.truncated, false);
    assert.equal(markers.sourceTruncated, false);
    // 参数校验。
    await assert.rejects(exportRecordingFrames(source, join(directory, "none"), {}), { code: "INVALID_ARGUMENT" });
    await assert.rejects(exportRecordingFrames(source, join(directory, "small"), { everyMs: 99 }), {
      code: "INVALID_ARGUMENT",
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("--format frames 同毫秒多条 marker 聚合为一张帧并保留列表", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-record-frames-same-ms-"));
  try {
    const source = await recording(directory, [
      { type: "output", data: "frame-1", atMs: 0 },
      { type: "marker", name: "step:1:pass", atMs: 50 },
      { type: "marker", name: "step:2:start", atMs: 50 },
      { type: "output", data: "frame-2", atMs: 100 },
      { type: "end", truncated: false, atMs: 150 },
    ]);
    const outputDir = join(directory, "frames-same-ms");
    const result = await exportRecordingFrames(source, outputDir, {
      atMarkers: true,
      engineFactory: stubExportEngineFactory(),
    });
    // 同毫秒 marker 必须聚合到同一帧，不能生成重复 PNG。
    assert.equal(result.frames.length, 1);
    assert.equal(result.frames[0]?.atMs, 50);
    assert.equal(result.frames[0]?.marker, "step:1:pass");
    assert.deepEqual(result.frames[0]?.markers, ["step:1:pass", "step:2:start"]);
    const files = await readdir(outputDir);
    assert.equal(files.filter((name) => name.endsWith(".png")).length, 1);
    const manifest = JSON.parse(await readFile(join(outputDir, "frames.json"), "utf8")) as {
      frames: { marker?: string; markers?: string[] }[];
    };
    assert.equal(manifest.frames.length, 1);
    assert.equal(manifest.frames[0]?.marker, "step:1:pass");
    assert.deepEqual(manifest.frames[0]?.markers, ["step:1:pass", "step:2:start"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("--format frames 区分 maxFrames 截断与源录制截断", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-record-frames-truncated-"));
  try {
    // 源录制被标记 truncated，但帧数远未达到 maxFrames。
    const source = await recording(directory, [
      { type: "output", data: "frame-1", atMs: 0 },
      { type: "marker", name: "only", atMs: 100 },
      { type: "end", truncated: true, atMs: 200 },
    ]);
    const outputDir = join(directory, "frames-truncated");
    const result = await exportRecordingFrames(source, outputDir, {
      atMarkers: true,
      engineFactory: stubExportEngineFactory(),
    });
    assert.equal(result.truncated, false);
    assert.equal(result.sourceTruncated, true);
    const manifest = JSON.parse(await readFile(join(outputDir, "frames.json"), "utf8")) as {
      truncated: boolean;
      sourceTruncated: boolean;
    };
    assert.equal(manifest.truncated, false);
    assert.equal(manifest.sourceTruncated, true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function recordingNamed(directory: string, name: string, head: unknown, events: unknown[]): Promise<string> {
  const file = join(directory, name);
  await writeFile(file, [head, ...events].map((item) => JSON.stringify(item)).join("\n") + "\n");
  return file;
}

const ESC = "\x1b";
const apc = (data: string): string => `${ESC}_G${data}${ESC}\\`;

function solidPng(r: number, g: number, b: number, size = 16): string {
  const png = new PNG({ width: size, height: size });
  for (let index = 0; index < png.data.length; index += 4) png.data.set([r, g, b, 255], index);
  return PNG.sync.write(png).toString("base64");
}

/** 内存 PNG stub：按输出内容和尺寸生成确定性噪声帧，供不依赖真实浏览器的导出测试使用。 */
function stubExportEngineFactory(): EngineFactory {
  return async (options) => {
    let cols = options.cols;
    let rows = options.rows;
    let content = "";
    return {
      write: async (data) => {
        content += data;
      },
      resize: async (nextCols, nextRows) => {
        cols = nextCols;
        rows = nextRows;
      },
      state: async () => snapshot(0),
      snapshot: async (frameId) => snapshot(frameId),
      screenshot: async () => {
        const width = Math.max(8, cols * 8);
        const height = Math.max(8, rows * 16);
        let hash = 2166136261;
        for (let index = 0; index < content.length; index += 1) {
          hash = Math.imul(hash ^ content.charCodeAt(index), 16777619) >>> 0;
        }
        hash = Math.imul(hash ^ cols, 2246822519) >>> 0;
        hash = Math.imul(hash ^ rows, 3266489917) >>> 0;
        // 只使用 8 种颜色，避免 gifenc 在测试中对大尺寸随机 RGB 做昂贵的量化。
        const colors = Array.from({ length: 8 }, (_, index) => {
          const value = Math.imul(hash ^ (index + 1), 2246822519) >>> 0;
          return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff] as const;
        });
        const png = new PNG({ width, height });
        for (let y = 0; y < height; y += 1) {
          for (let x = 0; x < width; x += 1) {
            const value = Math.imul(hash ^ (x * 374761393) ^ (y * 668265263), 2246822519) >>> 0;
            const color = colors[value & 7]!;
            const offset = (y * width + x) * 4;
            png.data[offset] = color[0];
            png.data[offset + 1] = color[1];
            png.data[offset + 2] = color[2];
            png.data[offset + 3] = 255;
          }
        }
        return { png: PNG.sync.write(png), width, height };
      },
      close: async () => {},
    };
  };
}

interface DecodedGifFrame {
  delayMs: number;
  width: number;
  height: number;
  pixels: Uint8Array;
}

interface DecodedGif {
  width: number;
  height: number;
  loop: number | null;
  frames: DecodedGifFrame[];
}

function lzwDecode(data: Uint8Array, minCodeSize: number, pixelCount: number): Uint8Array {
  const clearCode = 1 << minCodeSize;
  const endCode = clearCode + 1;
  let dictionary: number[][] = [];
  let codeSize = minCodeSize + 1;
  const reset = (): void => {
    dictionary = [];
    for (let index = 0; index < clearCode; index += 1) dictionary.push([index]);
    dictionary.push([], []);
    codeSize = minCodeSize + 1;
  };
  reset();
  const output = new Uint8Array(pixelCount);
  let outputIndex = 0;
  let bitOffset = 0;
  let previous: number[] | undefined;
  const readCode = (): number => {
    let code = 0;
    for (let bit = 0; bit < codeSize; bit += 1) {
      const byte = data[bitOffset >> 3];
      if (byte === undefined) return endCode;
      code |= ((byte >> (bitOffset & 7)) & 1) << bit;
      bitOffset += 1;
    }
    return code;
  };
  while (outputIndex < pixelCount) {
    const code = readCode();
    if (code === clearCode) {
      reset();
      previous = undefined;
      continue;
    }
    if (code === endCode) break;
    let entry: number[] | undefined;
    if (code < dictionary.length) entry = dictionary[code];
    else if (previous) entry = [...previous, previous[0]!];
    if (!entry) throw new Error(`invalid LZW code ${code}`);
    for (const value of entry) {
      if (outputIndex < pixelCount) output[outputIndex++] = value;
    }
    if (previous) {
      dictionary.push([...previous, entry[0]!]);
      if (dictionary.length === 1 << codeSize && codeSize < 12) codeSize += 1;
    }
    previous = entry;
  }
  return output;
}

/** 最小 GIF 解析器：只覆盖编码器会写出的块，用于验证帧数、延迟、循环与真实像素。 */
function decodeGif(bytes: Buffer): DecodedGif {
  assert.equal(bytes.toString("ascii", 0, 6), "GIF89a");
  const width = bytes.readUInt16LE(6);
  const height = bytes.readUInt16LE(8);
  let offset = 13;
  let globalTable: number[][] = [];
  const readTable = (count: number): number[][] => {
    const table: number[][] = [];
    for (let index = 0; index < count; index += 1) {
      table.push([bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!]);
      offset += 3;
    }
    return table;
  };
  const packed = bytes[10]!;
  if ((packed & 0x80) !== 0) globalTable = readTable(1 << ((packed & 0x07) + 1));
  const readSubBlocks = (): Buffer => {
    const chunks: Buffer[] = [];
    for (;;) {
      const size = bytes[offset++]!;
      if (size === 0) break;
      chunks.push(bytes.subarray(offset, offset + size));
      offset += size;
    }
    return Buffer.concat(chunks);
  };
  const frames: DecodedGifFrame[] = [];
  let loop: number | null = null;
  let pendingDelayMs = 0;
  while (offset < bytes.length) {
    const marker = bytes[offset++]!;
    if (marker === 0x3b) break;
    if (marker === 0x21) {
      const label = bytes[offset++]!;
      if (label === 0xf9) {
        const size = bytes[offset++]!;
        assert.equal(size, 4);
        offset += 1;
        pendingDelayMs = bytes.readUInt16LE(offset) * 10;
        offset += 3;
        assert.equal(bytes[offset++]!, 0);
      } else if (label === 0xff) {
        const size = bytes[offset++]!;
        const identifier = bytes.toString("ascii", offset, offset + size);
        offset += size;
        const data = readSubBlocks();
        if (identifier.startsWith("NETSCAPE") && data[0] === 1) loop = data[1]! | (data[2]! << 8);
      } else {
        const size = bytes[offset++]!;
        offset += size;
        readSubBlocks();
      }
    } else if (marker === 0x2c) {
      const left = bytes.readUInt16LE(offset);
      offset += 2;
      const top = bytes.readUInt16LE(offset);
      offset += 2;
      const frameWidth = bytes.readUInt16LE(offset);
      offset += 2;
      const frameHeight = bytes.readUInt16LE(offset);
      offset += 2;
      const framePacked = bytes[offset++]!;
      const localTable = (framePacked & 0x80) !== 0 ? readTable(1 << ((framePacked & 0x07) + 1)) : undefined;
      const palette = localTable ?? globalTable;
      const minCodeSize = bytes[offset++]!;
      const indices = lzwDecode(readSubBlocks(), minCodeSize, frameWidth * frameHeight);
      const pixels = new Uint8Array(width * height * 4);
      for (let y = 0; y < frameHeight; y += 1) {
        for (let x = 0; x < frameWidth; x += 1) {
          const color = palette[indices[y * frameWidth + x]!] ?? [0, 0, 0];
          const target = ((top + y) * width + left + x) * 4;
          pixels[target] = color[0]!;
          pixels[target + 1] = color[1]!;
          pixels[target + 2] = color[2]!;
          pixels[target + 3] = 255;
        }
      }
      frames.push({ delayMs: pendingDelayMs, width: frameWidth, height: frameHeight, pixels });
      pendingDelayMs = 0;
    } else {
      throw new Error(`unexpected GIF block 0x${marker.toString(16)}`);
    }
  }
  return { width, height, loop, frames };
}

function countGifColor(frame: DecodedGifFrame, predicate: (r: number, g: number, b: number) => boolean): number {
  let count = 0;
  for (let index = 0; index < frame.pixels.length; index += 4) {
    if (predicate(frame.pixels[index]!, frame.pixels[index + 1]!, frame.pixels[index + 2]!)) count += 1;
  }
  return count;
}

const reddish = (r: number, g: number, b: number): boolean => r > 200 && g < 80 && b < 80;
const greenish = (r: number, g: number, b: number): boolean => g > 200 && r < 80 && b < 80;
const yellowish = (r: number, g: number, b: number): boolean => r > 180 && g > 180 && b < 100;

test("SDK 顶层导出 GIF 函数与字节上限", () => {
  assert.equal(typeof exportRecordingToGifFromSdk, "function");
  assert.equal(MAX_GIF_BYTES, 16 * 1024 * 1024);
});

test("--format frames 支持 from/to 毫秒与 marker 区间裁剪", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-record-frames-range-"));
  try {
    const source = await recording(directory, [
      { type: "output", data: "A", atMs: 0 },
      { type: "marker", name: "start", atMs: 100 },
      { type: "output", data: "B", atMs: 200 },
      { type: "marker", name: "middle", label: "中间", atMs: 400 },
      { type: "output", data: "C", atMs: 600 },
      { type: "marker", name: "end", atMs: 800 },
      { type: "end", truncated: false, atMs: 1000 },
    ]);
    const millisecondDir = join(directory, "frames-ms");
    const milliseconds = await exportRecordingFrames(source, millisecondDir, {
      everyMs: 200,
      fromMs: 200,
      toMs: 600,
      engineFactory: stubExportEngineFactory(),
    });
    assert.equal(milliseconds.startMs, 200);
    assert.equal(milliseconds.endMs, 600);
    assert.deepEqual(
      milliseconds.frames.map((frame) => frame.atMs),
      [200, 400, 600]
    );
    const manifest = JSON.parse(await readFile(join(millisecondDir, "frames.json"), "utf8")) as {
      startMs: number;
      endMs: number;
    };
    assert.equal(manifest.startMs, 200);
    assert.equal(manifest.endMs, 600);

    const markerDir = join(directory, "frames-markers");
    const markers = await exportRecordingFrames(source, markerDir, {
      atMarkers: true,
      fromMarker: "start",
      toMarker: "中间",
      engineFactory: stubExportEngineFactory(),
    });
    assert.equal(markers.startMs, 100);
    assert.equal(markers.endMs, 400);
    assert.deepEqual(
      markers.frames.map((frame) => frame.atMs),
      [100, 400]
    );

    await assert.rejects(
      exportRecordingFrames(source, join(directory, "conflict-1"), { atMarkers: true, fromMs: 0, fromMarker: "start" }),
      { code: "INVALID_ARGUMENT" }
    );
    await assert.rejects(
      exportRecordingFrames(source, join(directory, "conflict-2"), { atMarkers: true, toMs: 500, toMarker: "end" }),
      { code: "INVALID_ARGUMENT" }
    );
    await assert.rejects(
      exportRecordingFrames(source, join(directory, "ordered"), { atMarkers: true, fromMs: 800, toMs: 200 }),
      { code: "INVALID_ARGUMENT" }
    );
    await assert.rejects(
      exportRecordingFrames(source, join(directory, "huge"), {
        everyMs: 100,
        toMs: 7 * 24 * 60 * 60 * 1000 + 1,
      }),
      { code: "INVALID_ARGUMENT" }
    );
    await assert.rejects(
      exportRecordingFrames(source, join(directory, "missing"), { atMarkers: true, fromMarker: "missing" }),
      (error: unknown) => {
        const failure = error as {
          code?: string;
          message: string;
          details?: { query?: string; available?: string[] };
        };
        assert.equal(failure.code, "INVALID_ARGUMENT");
        assert.match(failure.message, /missing/u);
        assert.equal(failure.details?.query, "missing");
        assert.deepEqual(failure.details?.available, ["start", "middle", "end"]);
        return true;
      }
    );
    // 可用 marker 列表最多 10 个。
    const manyEvents: unknown[] = Array.from({ length: 12 }, (_, index) => ({
      type: "marker",
      name: `m${index}`,
      atMs: index * 10,
    }));
    manyEvents.push({ type: "end", truncated: false, atMs: 200 });
    const manyMarkers = await recordingNamed(directory, "many-markers.jsonl", header, manyEvents);
    await assert.rejects(
      exportRecordingFrames(manyMarkers, join(directory, "many-out"), { atMarkers: true, fromMarker: "nope" }),
      (error: unknown) => {
        const failure = error as { details?: { available?: string[] } };
        assert.equal(failure.details?.available?.length, 10);
        return true;
      }
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("GIF 导出参数校验、去重、停顿压缩、循环与有界截断", { timeout: 120000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-record-gif-bounds-"));
  const manager = new SessionManager({ artifactDir: directory });
  try {
    const source = await recording(directory, [
      { type: "output", data: "A", atMs: 0 },
      { type: "marker", name: "m1", atMs: 100 },
      { type: "marker", name: "m2", atMs: 200 },
      { type: "output", data: "B", atMs: 300 },
      { type: "marker", name: "m3", atMs: 1000 },
      { type: "end", truncated: false, atMs: 1100 },
    ]);
    // 互斥参数、越界选项和缺失 marker 都在创建引擎前拒绝。
    await assert.rejects(
      exportRecordingToGif(source, join(directory, "conflict.gif"), { fromMs: 0, fromMarker: "m1" }),
      { code: "INVALID_ARGUMENT" }
    );
    await assert.rejects(
      exportRecordingToGif(source, join(directory, "conflict-2.gif"), { toMs: 100, toMarker: "m1" }),
      { code: "INVALID_ARGUMENT" }
    );
    await assert.rejects(exportRecordingToGif(source, join(directory, "every.gif"), { everyMs: 49 }), {
      code: "INVALID_ARGUMENT",
    });
    await assert.rejects(exportRecordingToGif(source, join(directory, "frame.gif"), { minFrameMs: 19 }), {
      code: "INVALID_ARGUMENT",
    });
    await assert.rejects(exportRecordingToGif(source, join(directory, "frames.gif"), { maxFrames: 301 }), {
      code: "INVALID_ARGUMENT",
    });
    await assert.rejects(
      exportRecordingToGif(source, join(directory, "bytes.gif"), { maxBytes: 16 * 1024 * 1024 + 1 }),
      {
        code: "INVALID_ARGUMENT",
      }
    );
    await assert.rejects(exportRecordingToGif(source, join(directory, "loop.gif"), { loop: -2 }), {
      code: "INVALID_ARGUMENT",
    });
    await assert.rejects(
      exportRecordingToGif(source, join(directory, "no-marker.gif"), {
        atMarkers: true,
        fromMs: 900,
        toMs: 950,
      }),
      { code: "INVALID_ARGUMENT" }
    );
    // CLI 对错误格式的参数和空数值都返回 INVALID_ARGUMENT。
    const cliFailure = async (args: string[]): Promise<void> => {
      await assert.rejects(run(process.execPath, [cli, "export", source, ...args]), (error: unknown) => {
        assert.match(String((error as { stdout?: string }).stdout), /INVALID_ARGUMENT/u);
        return true;
      });
    };
    await cliFailure(["--format", "cast", "--out", join(directory, "bad.cast"), "--loop", "5"]);
    await cliFailure(["--format", "gif", "--out", join(directory, "empty.gif"), "--end-hold-ms="]);

    // A 在 0/m1/m2，B 在 300/m3；atMarkers 命中 100、200、1000，连续相同帧应去重。
    // maxIdleMs 153 与 endHoldMs 95 经 gifenc 厘秒取整后应为 150 + 100。
    const dedupedPath = join(directory, "dedupe.gif");
    const deduped = await exportRecordingToGif(source, dedupedPath, {
      atMarkers: true,
      maxIdleMs: 153,
      endHoldMs: 95,
      loop: 3,
      engineFactory: stubExportEngineFactory(),
    });
    assert.equal(deduped.frames, 2);
    assert.equal(deduped.durationMs, 250);
    assert.equal(deduped.truncated, false);
    assert.equal((await stat(dedupedPath)).size, deduped.bytes);
    const decoded = decodeGif(await readFile(dedupedPath));
    assert.equal(decoded.loop, 3);
    assert.equal(decoded.frames.length, 2);
    assert.deepEqual(
      decoded.frames.map((frame) => frame.delayMs),
      [150, 100]
    );

    // 协议层互斥与范围校验发生在调度前，不会创建引擎。
    await assert.rejects(
      dispatch(
        manager,
        "exportRecording",
        { path: source, out: join(directory, "protocol.gif"), format: "gif", fromMs: 0, fromMarker: "m1" },
        new AbortController().signal
      ),
      { code: "INVALID_ARGUMENT" }
    );
    await assert.rejects(
      dispatch(
        manager,
        "exportRecording",
        { path: source, out: join(directory, "protocol-2.gif"), format: "gif", everyMs: 49 },
        new AbortController().signal
      ),
      { code: "INVALID_ARGUMENT" }
    );
    // 格式专属字段在协议层拒绝，而不是静默忽略。
    await assert.rejects(
      dispatch(
        manager,
        "exportRecording",
        { path: source, out: join(directory, "protocol-3.cast"), format: "cast", fromMs: 0 },
        new AbortController().signal
      ),
      { code: "INVALID_ARGUMENT" }
    );
    await assert.rejects(
      dispatch(
        manager,
        "exportRecording",
        { path: source, out: join(directory, "protocol-4"), format: "frames", atMarkers: true, loop: -1 },
        new AbortController().signal
      ),
      { code: "INVALID_ARGUMENT" }
    );
    // dispatcher 必须把取消信号传给导出器。
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(
      dispatch(
        manager,
        "exportRecording",
        { path: source, out: join(directory, "aborted.gif"), format: "gif" },
        aborted.signal
      ),
      { code: "ABORTED" }
    );

    // maxFrames 截断与源录制截断相互独立。
    const cappedPath = join(directory, "capped.gif");
    const capped = await exportRecordingToGif(source, cappedPath, {
      everyMs: 100,
      fromMs: 100,
      toMs: 900,
      maxFrames: 2,
      engineFactory: stubExportEngineFactory(),
    });
    assert.equal(capped.startMs, 100);
    assert.equal(capped.endMs, 900);
    assert.equal(capped.truncated, true);
    assert.equal(capped.sourceTruncated, false);

    // maxBytes 触发后停止追加后续帧。
    const largeEvents: unknown[] = Array.from({ length: 12 }, (_, index) => ({
      type: "output",
      data: `${ESC}[${(index % 20) + 1};1H\x1b[3${(index % 7) + 1}mframe-${index}-${"x".repeat(40)}`,
      atMs: index * 100,
    }));
    largeEvents.push({ type: "end", truncated: false, atMs: 1200 });
    const large = await recordingNamed(
      directory,
      "large.jsonl",
      { type: "header", version: 2, cols: 80, rows: 24, renderer: "headless" },
      largeEvents
    );
    const limitedPath = join(directory, "limited.gif");
    const limited = await exportRecordingToGif(large, limitedPath, {
      everyMs: 100,
      maxBytes: 4096,
      engineFactory: stubExportEngineFactory(),
    });
    assert.equal(limited.truncated, true);
    assert.ok(limited.frames >= 1);
    assert.ok(limited.bytes >= 4096);
    assert.equal((await stat(limitedPath)).size, limited.bytes);

    // 单帧/最终帧也必须检查 maxBytes；endHoldMs 低于 GIF 最小值时按 20 ms 输出。
    const single = await recordingNamed(
      directory,
      "single.jsonl",
      { type: "header", version: 2, cols: 80, rows: 24, renderer: "headless" },
      [
        {
          type: "output",
          data: Array.from(
            { length: 24 },
            (_, row) =>
              `${ESC}[${row + 1};1H\x1b[38;2;${(row * 37) % 256};${(row * 91) % 256};${(row * 53) % 256}m${"█".repeat(80)}`
          ).join(""),
          atMs: 0,
        },
        { type: "end", truncated: false, atMs: 0 },
      ]
    );
    const singlePath = join(directory, "single.gif");
    const singleResult = await exportRecordingToGif(single, singlePath, {
      maxBytes: 4096,
      endHoldMs: 0,
      engineFactory: stubExportEngineFactory(),
    });
    assert.equal(singleResult.frames, 1);
    assert.ok(singleResult.bytes >= 4096);
    assert.equal(singleResult.truncated, true);
    assert.equal(singleResult.durationMs, 20);
    const singleGif = decodeGif(await readFile(singlePath));
    assert.equal(singleGif.frames[0]?.delayMs, 20);
  } finally {
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("Kitty 内联图片录制可导出 GIF，区间起点从 0 预热保留图片状态", { timeout: 120000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-record-gif-kitty-"));
  try {
    const redImage = `${apc(`a=T,f=100,i=7,C=1,c=2,r=2;${solidPng(255, 0, 0)}`)}`;
    const greenImage = `${apc(`a=T,f=100,i=8,C=1,c=2,r=2;${solidPng(0, 255, 0)}`)}`;
    const source = await recordingNamed(
      directory,
      "kitty.jsonl",
      {
        type: "header",
        version: 2,
        cols: 20,
        rows: 8,
        renderer: "dom",
        profile: { name: "kitty-export", capabilities: { graphics: { kitty: true, sixel: true, iterm: true } } },
      },
      [
        {
          type: "output",
          data: `${ESC}[?25l${ESC}[2J${ESC}[H\x1b[38;2;255;255;0mPRELUDE${ESC}[2;3H${redImage}`,
          atMs: 0,
        },
        { type: "marker", name: "red", atMs: 100 },
        {
          type: "output",
          data: `${ESC}[?25l${ESC}[2;3H${apc("a=d,d=A")}${greenImage}`,
          atMs: 400,
        },
        { type: "marker", name: "green", atMs: 600 },
        { type: "end", truncated: false, atMs: 800 },
      ]
    );
    const fullPath = join(directory, "full.gif");
    const full = await exportRecordingToGif(source, fullPath, {});
    assert.ok(full.frames >= 2);
    assert.ok(full.width > 0 && full.height > 0);
    assert.equal(full.truncated, false);
    assert.equal(full.sourceTruncated, false);
    const fullGif = decodeGif(await readFile(fullPath));
    assert.equal(fullGif.loop, 0);
    assert.ok(countGifColor(fullGif.frames[0]!, reddish) > 50);
    assert.equal(countGifColor(fullGif.frames[0]!, greenish), 0);
    const lastFull = fullGif.frames.at(-1)!;
    assert.ok(countGifColor(lastFull, greenish) > 50);
    assert.equal(countGifColor(lastFull, reddish), 0);
    // 起点之前的文字在两帧中都应保留。
    assert.ok(countGifColor(fullGif.frames[0]!, yellowish) > 20);
    assert.ok(countGifColor(lastFull, yellowish) > 20);

    // fromMarker 起点为 600；若跳过 0..600 的事件，首帧不会包含绿色图片。
    const rangePath = join(directory, "range.gif");
    const ranged = await exportRecordingToGif(source, rangePath, { fromMarker: "green", toMarker: "green" });
    assert.equal(ranged.startMs, 600);
    assert.equal(ranged.endMs, 600);
    assert.equal(ranged.frames, 1);
    const rangeGif = decodeGif(await readFile(rangePath));
    assert.ok(countGifColor(rangeGif.frames[0]!, greenish) > 50);
    assert.equal(countGifColor(rangeGif.frames[0]!, reddish), 0);
    assert.ok(countGifColor(rangeGif.frames[0]!, yellowish) > 20);

    // CLI 成功路径：gif 格式、区间 marker 与 --loop=-1 一起生效。
    const cliPath = join(directory, "cli.gif");
    const cliRun = await run(
      process.execPath,
      [cli, "export", source, "--format", "gif", "--out", cliPath, "--from-marker", "green", "--loop=-1"],
      { maxBuffer: 20 * 1024 * 1024 }
    );
    const payload = JSON.parse(cliRun.stdout) as {
      ok: boolean;
      data: { format: string; frames: number; startMs: number; truncated: boolean; sourceTruncated: boolean };
    };
    assert.equal(payload.ok, true);
    assert.equal(payload.data.format, "gif");
    assert.equal(payload.data.frames, 1);
    assert.equal(payload.data.startMs, 600);
    assert.equal(payload.data.truncated, false);
    assert.equal(payload.data.sourceTruncated, false);
    assert.equal(decodeGif(await readFile(cliPath)).loop, null);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("导出引擎选择策略：显式 dom 录制保持 DOM，headless/webgl 录制请求 WebGL", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-export-renderer-"));
  try {
    for (const [recorded, requested] of [
      ["dom", "dom"],
      ["webgl", "webgl"],
      ["headless", "webgl"],
    ] as const) {
      const source = await recordingNamed(
        directory,
        `${recorded}.jsonl`,
        { type: "header", version: 2, cols: 10, rows: 2, renderer: recorded },
        [
          { type: "output", data: "EXPORT", atMs: 0 },
          { type: "marker", name: "frame", atMs: 0 },
          { type: "end", truncated: false, atMs: 0 },
        ]
      );
      const seen: BrowserEngineOptions[] = [];
      const memory = fake();
      const engineFactory: EngineFactory = async (options) => {
        seen.push(options);
        return memory.engine;
      };
      const result = await exportRecordingFrames(source, join(directory, `out-${recorded}`), {
        atMarkers: true,
        engineFactory,
      });
      assert.equal(result.frames.length, 1);
      assert.equal(seen.length, 1);
      assert.equal(seen[0]?.renderer, requested, `${recorded} 录制导出应请求 ${requested}`);
      assert.deepEqual(memory.calls.write, ["EXPORT"]);
      assert.equal(memory.calls.screenshot, 1);
      assert.equal(memory.calls.close, 1);
      // 旧自定义引擎未回报 renderer：结果与清单省略该字段，不破坏兼容性。
      assert.equal(result.renderer, undefined);
      const manifest = JSON.parse(await readFile(join(directory, `out-${recorded}`, "frames.json"), "utf8")) as {
        renderer?: string;
      };
      assert.equal("renderer" in manifest, false);
    }
    // 自定义引擎明确回报 dom（例如真实引擎回退后）：帧、清单与 GIF 结果如实透传实际 renderer。
    const source = join(directory, "headless.jsonl");
    const domStub: EngineFactory = async (options) => ({
      ...(await stubExportEngineFactory()(options)),
      renderer: "dom",
    });
    const domFrames = await exportRecordingFrames(source, join(directory, "out-stub-dom"), {
      atMarkers: true,
      engineFactory: domStub,
    });
    assert.equal(domFrames.renderer, "dom");
    const domManifest = JSON.parse(await readFile(join(directory, "out-stub-dom", "frames.json"), "utf8")) as {
      renderer?: string;
    };
    assert.equal(domManifest.renderer, "dom");
    const domGif = await exportRecordingToGif(source, join(directory, "out-stub-dom.gif"), {
      everyMs: 100,
      engineFactory: domStub,
    });
    assert.equal(domGif.renderer, "dom");
    const plainGif = await exportRecordingToGif(source, join(directory, "out-stub-plain.gif"), {
      everyMs: 100,
      engineFactory: stubExportEngineFactory(),
    });
    assert.equal(plainGif.renderer, undefined, "未回报 renderer 的旧自定义引擎不产生该字段");
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("真实 headless 录制导出 PNG 帧与 GIF 时默认优先 WebGL 视觉层", { timeout: 90_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-record-headless-export-"));
  try {
    const bar = `\x1b[?25l\x1b[38;2;0;119;255m${"▄".repeat(120)}\x1b[0m`;
    const source = await recordingNamed(
      directory,
      "headless-bar.jsonl",
      { type: "header", version: 2, cols: 160, rows: 8, renderer: "headless" },
      [
        { type: "output", data: bar, atMs: 0 },
        { type: "marker", name: "bar", atMs: 0 },
        { type: "end", truncated: false, atMs: 0 },
      ]
    );
    const frames = await exportRecordingFrames(source, join(directory, "frames"), { atMarkers: true });
    assert.equal(frames.frames.length, 1);
    assert.equal(frames.renderer, "webgl", "真实 headless 录制导出帧应回报实际使用的 WebGL renderer");
    const manifest = JSON.parse(await readFile(join(directory, "frames", "frames.json"), "utf8")) as {
      renderer?: string;
    };
    assert.equal(manifest.renderer, "webgl", "frames.json 清单应记录实际 renderer");
    const png = PNG.sync.read(await readFile(join(directory, "frames", "frame-0001.png")));
    // WebGL 整格几何绘制：120 格块条带在同一行是一段连续纯蓝，宽度覆盖全部 120 格。
    let maxRowBlue = 0;
    for (let y = 0; y < png.height; y += 1) {
      let row = 0;
      for (let x = 0; x < png.width; x += 1) {
        const offset = (y * png.width + x) * 4;
        if (png.data[offset] === 0 && png.data[offset + 1] === 119 && png.data[offset + 2] === 255) row += 1;
      }
      maxRowBlue = Math.max(maxRowBlue, row);
    }
    assert.equal(maxRowBlue, Math.round((120 * png.width) / 160), "导出帧应由 WebGL 连续绘制块条带");
    const gifPath = join(directory, "bar.gif");
    const gif = await exportRecordingToGif(source, gifPath, { everyMs: 100 });
    assert.ok(gif.frames >= 1);
    assert.ok(gif.width > 0 && gif.height > 0);
    assert.equal(gif.renderer, "webgl", "真实 headless 录制 GIF 导出应回报实际使用的 WebGL renderer");
    const gifBytes = await readFile(gifPath);
    assert.equal(gifBytes.subarray(0, 6).toString("ascii"), "GIF89a");
    // 解码首帧验证真实像素：WebGL 整格几何把 120 格块条带画成一段连续纯蓝，
    // 而不是只检查容器魔数（DOM 逐字形抗锯齿会在格间留下暗缝，连续游程明显更短）。
    const decodedGif = decodeGif(gifBytes);
    const firstFrame = decodedGif.frames[0];
    assert.ok(firstFrame, "GIF 应包含至少一帧");
    const expectedRun = Math.round((120 * decodedGif.width) / 160);
    let longestBlueRun = 0;
    for (let y = 0; y < firstFrame.height; y += 1) {
      let run = 0;
      for (let x = 0; x < firstFrame.width; x += 1) {
        const offset = (y * decodedGif.width + x) * 4;
        const r = firstFrame.pixels[offset]!;
        const g = firstFrame.pixels[offset + 1]!;
        const b = firstFrame.pixels[offset + 2]!;
        const blue = r < 80 && g > 60 && g < 180 && b > 180;
        run = blue ? run + 1 : 0;
        longestBlueRun = Math.max(longestBlueRun, run);
      }
    }
    assert.equal(longestBlueRun, expectedRun, "GIF 首帧应包含覆盖 120 格的连续纯蓝块条带");
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("GIF 导出在区间中途 resize 时固定画布并独立标记源录制截断", { timeout: 90000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-record-gif-resize-"));
  try {
    const source = await recordingNamed(
      directory,
      "resize.jsonl",
      { type: "header", version: 2, cols: 20, rows: 8, renderer: "headless" },
      [
        { type: "output", data: "small", atMs: 0 },
        { type: "resize", cols: 30, rows: 10, atMs: 200 },
        { type: "output", data: "large", atMs: 600 },
        { type: "marker", name: "done", atMs: 700 },
        { type: "end", truncated: true, atMs: 800 },
      ]
    );
    const gifPath = join(directory, "resize.gif");
    const result = await exportRecordingToGif(source, gifPath, {
      minFrameMs: 150,
      endHoldMs: 50,
      engineFactory: stubExportEngineFactory(),
    });
    assert.ok(result.frames >= 2);
    assert.equal(result.truncated, false);
    assert.equal(result.sourceTruncated, true);
    const decoded = decodeGif(await readFile(gifPath));
    assert.equal(decoded.frames.length, result.frames);
    // 首帧画布为 20x8，后续 30x10 帧被左上对齐裁剪并填充背景。
    assert.equal(decoded.width, result.width);
    assert.equal(decoded.height, result.height);
    for (const frame of decoded.frames) {
      assert.equal(frame.width, decoded.width);
      assert.equal(frame.height, decoded.height);
    }
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

/**
 * 固定深色背景的内存 PNG stub：画面始终相同，用于验证叠画与去重。
 * resize 之后像素格尺寸从 8×16 变为 10×20，用于验证落点按实时终端尺寸换算。
 */
function solidExportEngineFactory(
  beforeResize: { width: number; height: number } = { width: 8, height: 16 },
  afterResize: { width: number; height: number } = { width: 10, height: 20 }
): EngineFactory {
  return async (options) => {
    let cols = options.cols;
    let rows = options.rows;
    let resizes = 0;
    return {
      write: async () => {},
      resize: async (nextCols, nextRows) => {
        cols = nextCols;
        rows = nextRows;
        resizes += 1;
      },
      state: async () => snapshot(0),
      snapshot: async (frameId) => snapshot(frameId),
      screenshot: async () => {
        const cell = resizes > 0 ? afterResize : beforeResize;
        const width = cols * cell.width;
        const height = rows * cell.height;
        const png = new PNG({ width, height });
        for (let index = 0; index < png.data.length; index += 4) png.data.set([16, 16, 16, 255], index);
        return { png: PNG.sync.write(png), width, height };
      },
      close: async () => {},
    };
  };
}

function gifPixel(frame: DecodedGifFrame, x: number, y: number): [number, number, number] {
  const offset = (y * frame.width + x) * 4;
  return [frame.pixels[offset]!, frame.pixels[offset + 1]!, frame.pixels[offset + 2]!];
}

test("GIF --show-clicks 在点击时刻叠画落点、保留点击帧并在 resize 后对齐", { timeout: 120000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-record-gif-clicks-"));
  const manager = new SessionManager({ artifactDir: directory });
  const amber = (r: number, g: number, b: number): boolean => r > 200 && g > 150 && b < 80;
  const blue = (r: number, g: number, b: number): boolean => b > 170 && r < 90 && g < 140;
  try {
    const source = await recordingNamed(
      directory,
      "clicks.jsonl",
      { type: "header", version: 2, cols: 20, rows: 8, renderer: "headless" },
      [
        { type: "output", data: "ready", atMs: 0 },
        { type: "input", action: { type: "click", x: 2, y: 1 }, atMs: 300 },
        { type: "output", data: "clicked", atMs: 600 },
        { type: "end", truncated: false, atMs: 700 },
      ]
    );

    // 默认关闭：纯色画面全程相同，只有一帧且没有任何标记色。
    const plainPath = join(directory, "plain.gif");
    await exportRecordingToGif(source, plainPath, { engineFactory: solidExportEngineFactory() });
    const plain = decodeGif(await readFile(plainPath));
    assert.equal(plain.frames.length, 1);
    assert.equal(countGifColor(plain.frames[0]!, amber), 0);
    assert.equal(countGifColor(plain.frames[0]!, blue), 0);

    // 开启后：点击时刻固定成帧，带标记的帧不被 samePixels 去重，下一帧恢复原画面。
    const markedPath = join(directory, "marked.gif");
    const marked = await exportRecordingToGif(source, markedPath, {
      showClicks: true,
      engineFactory: solidExportEngineFactory(),
    });
    const markedGif = decodeGif(await readFile(markedPath));
    assert.equal(marked.frames, 3);
    assert.equal(markedGif.frames.length, 3);
    assert.equal(countGifColor(markedGif.frames[0]!, amber), 0);
    // 字符格 (2,1) 在 20×8、8×16 像素格下的中心是 (20,24)。
    assert.ok(amber(...gifPixel(markedGif.frames[1]!, 20, 24)));
    assert.ok(countGifColor(markedGif.frames[1]!, amber) > 0);
    assert.ok(countGifColor(markedGif.frames[1]!, blue) > 0);
    assert.equal(countGifColor(markedGif.frames[2]!, amber), 0);
    assert.equal(countGifColor(markedGif.frames[2]!, blue), 0);

    // 固定间隔采样同样纳入点击时刻：350 ms 不在 100 ms 网格上，仍单独成帧。
    const gridSource = await recordingNamed(
      directory,
      "grid-clicks.jsonl",
      { type: "header", version: 2, cols: 20, rows: 8, renderer: "headless" },
      [
        { type: "output", data: "ready", atMs: 0 },
        { type: "input", action: { type: "click", x: 2, y: 1 }, atMs: 350 },
        { type: "output", data: "clicked", atMs: 600 },
        { type: "end", truncated: false, atMs: 700 },
      ]
    );
    const gridPath = join(directory, "grid.gif");
    const grid = await exportRecordingToGif(gridSource, gridPath, {
      showClicks: true,
      everyMs: 100,
      engineFactory: solidExportEngineFactory(),
    });
    assert.equal(grid.frames, 3);
    // 点击时刻 350 ms 独立成帧：原画面停留 350 ms，点击帧停留 50 ms。
    // 若点击时刻没有进入采样点，标记会落在 400 ms 的网格帧上，停留时间变成 400 / 100。
    const gridGif = decodeGif(await readFile(gridPath));
    assert.deepEqual(
      gridGif.frames.map((frame) => frame.delayMs),
      [350, 50, 1000]
    );
    assert.ok(amber(...gifPixel(gridGif.frames[1]!, 20, 24)));

    // 只有 atMarkers 且窗口内没有 marker：点击时刻可作为采样点；关闭 showClicks 时仍报 INVALID_ARGUMENT。
    const markerOnlyPath = join(directory, "marker-only.gif");
    const markerOnly = await exportRecordingToGif(source, markerOnlyPath, {
      atMarkers: true,
      showClicks: true,
      engineFactory: solidExportEngineFactory(),
    });
    assert.equal(markerOnly.frames, 1);
    assert.ok(amber(...gifPixel(decodeGif(await readFile(markerOnlyPath)).frames[0]!, 20, 24)));
    await assert.rejects(
      exportRecordingToGif(source, join(directory, "marker-only-off.gif"), {
        atMarkers: true,
        engineFactory: solidExportEngineFactory(),
      }),
      { code: "INVALID_ARGUMENT" }
    );

    // 放大 resize 后落在裁剪区的点击：标记被固定画布裁掉，不应留下无标记的重复帧。
    // (35,5) 水平方向出画布，(2,9) 垂直方向出画布，两者都要覆盖。
    const croppedSource = await recordingNamed(
      directory,
      "cropped-clicks.jsonl",
      { type: "header", version: 2, cols: 20, rows: 8, renderer: "headless" },
      [
        { type: "output", data: "ready", atMs: 0 },
        { type: "resize", cols: 40, rows: 10, atMs: 200 },
        { type: "input", action: { type: "click", x: 35, y: 5 }, atMs: 400 },
        { type: "input", action: { type: "click", x: 2, y: 9 }, atMs: 500 },
        { type: "output", data: "done", atMs: 600 },
        { type: "end", truncated: false, atMs: 700 },
      ]
    );
    const cropped = await exportRecordingToGif(croppedSource, join(directory, "cropped.gif"), {
      showClicks: true,
      engineFactory: solidExportEngineFactory(),
    });
    const croppedBaseline = await exportRecordingToGif(croppedSource, join(directory, "cropped-baseline.gif"), {
      engineFactory: solidExportEngineFactory(),
    });
    assert.equal(cropped.frames, croppedBaseline.frames);

    // 斜向角落：标记中心在画布右下角之外，包围盒与画布相交，但圆环与十字没有任何像素落进画布。
    // 10×16 像素格下画布为 200×128，点击 (20,8) 的中心是 (205,136)，圆环半径 9。
    const cornerSource = await recordingNamed(
      directory,
      "corner-clicks.jsonl",
      { type: "header", version: 2, cols: 20, rows: 8, renderer: "headless" },
      [
        { type: "output", data: "ready", atMs: 0 },
        { type: "resize", cols: 30, rows: 10, atMs: 200 },
        { type: "input", action: { type: "click", x: 20, y: 8 }, atMs: 400 },
        { type: "output", data: "done", atMs: 600 },
        { type: "end", truncated: false, atMs: 700 },
      ]
    );
    const cornerCell = { width: 10, height: 16 };
    const corner = await exportRecordingToGif(cornerSource, join(directory, "corner.gif"), {
      showClicks: true,
      engineFactory: solidExportEngineFactory(cornerCell, cornerCell),
    });
    const cornerBaseline = await exportRecordingToGif(cornerSource, join(directory, "corner-baseline.gif"), {
      engineFactory: solidExportEngineFactory(cornerCell, cornerCell),
    });
    assert.equal(corner.frames, cornerBaseline.frames);
    for (const frame of decodeGif(await readFile(join(directory, "corner.gif"))).frames) {
      assert.equal(countGifColor(frame, amber), 0);
      assert.equal(countGifColor(frame, blue), 0);
    }

    // 标记部分落在画布内时仍然算带标记的帧：点击 (19,5) 的圆环跨过画布右边缘（中心 x=195，半径 9）。
    const straddlingSource = await recordingNamed(
      directory,
      "straddling-clicks.jsonl",
      { type: "header", version: 2, cols: 20, rows: 8, renderer: "headless" },
      [
        { type: "output", data: "ready", atMs: 0 },
        { type: "resize", cols: 30, rows: 10, atMs: 200 },
        { type: "input", action: { type: "click", x: 19, y: 5 }, atMs: 400 },
        { type: "output", data: "done", atMs: 600 },
        { type: "end", truncated: false, atMs: 700 },
      ]
    );
    const straddlingPath = join(directory, "straddling.gif");
    const straddling = await exportRecordingToGif(straddlingSource, straddlingPath, {
      showClicks: true,
      engineFactory: solidExportEngineFactory(cornerCell, cornerCell),
    });
    const straddlingGif = decodeGif(await readFile(straddlingPath));
    assert.equal(straddling.frames, 3);
    assert.equal(countGifColor(straddlingGif.frames[0]!, amber), 0);
    assert.ok(countGifColor(straddlingGif.frames[1]!, amber) > 0);
    assert.equal(countGifColor(straddlingGif.frames[2]!, amber), 0);

    // 窗口之前的点击不叠画；窗口终点恰为点击时刻时，点击帧成为最后一帧。
    const before = await exportRecordingToGif(source, join(directory, "before.gif"), {
      showClicks: true,
      everyMs: 100,
      fromMs: 400,
      engineFactory: solidExportEngineFactory(),
    });
    assert.equal(before.frames, 1);
    const endingPath = join(directory, "ending.gif");
    const ending = await exportRecordingToGif(source, endingPath, {
      showClicks: true,
      everyMs: 100,
      toMs: 300,
      engineFactory: solidExportEngineFactory(),
    });
    const endingGif = decodeGif(await readFile(endingPath));
    assert.equal(ending.frames, 2);
    assert.ok(amber(...gifPixel(endingGif.frames[1]!, 20, 24)));

    // 中途 resize：落点按本帧截图与实时终端尺寸换算，而不是首帧画布或录制头尺寸。
    const resizedSource = await recordingNamed(
      directory,
      "resize-clicks.jsonl",
      { type: "header", version: 2, cols: 20, rows: 8, renderer: "headless" },
      [
        { type: "output", data: "small", atMs: 0 },
        { type: "input", action: { type: "mouseDown", x: 1, y: 0 }, atMs: 200 },
        { type: "resize", cols: 30, rows: 10, atMs: 400 },
        { type: "input", action: { type: "click", x: 10, y: 5 }, atMs: 600 },
        { type: "output", data: "large", atMs: 800 },
        { type: "end", truncated: false, atMs: 900 },
      ]
    );
    const resizedPath = join(directory, "resized.gif");
    const resized = await exportRecordingToGif(resizedSource, resizedPath, {
      showClicks: true,
      engineFactory: solidExportEngineFactory(),
    });
    const resizedGif = decodeGif(await readFile(resizedPath));
    assert.equal(resized.frames, 5);
    // mouseDown 同样是点击落点：(1,0) 在 20×8 下的中心是 (12,8)。
    assert.ok(amber(...gifPixel(resizedGif.frames[1]!, 12, 8)));
    assert.equal(countGifColor(resizedGif.frames[2]!, amber), 0);
    // resize 后为 30×10、10×20 像素格：(10,5) 的中心是 (105,110)。
    assert.ok(amber(...gifPixel(resizedGif.frames[3]!, 105, 110)));
    assert.ok(countGifColor(resizedGif.frames[3]!, blue) > 0);
    // 若仍按录制头 20×8 换算，落点会落在 (84,88) 附近，那里不应有标记。
    assert.equal(amber(...gifPixel(resizedGif.frames[3]!, 84, 88)), false);
    assert.equal(countGifColor(resizedGif.frames[4]!, amber), 0);

    // 同坐标连续点击（双击）且画面未变：两次点击各占一帧，不会被 samePixels 合并。
    const doubleSource = await recordingNamed(
      directory,
      "double-clicks.jsonl",
      { type: "header", version: 2, cols: 20, rows: 8, renderer: "headless" },
      [
        { type: "output", data: "ready", atMs: 0 },
        { type: "input", action: { type: "click", x: 2, y: 1 }, atMs: 200 },
        { type: "input", action: { type: "click", x: 2, y: 1 }, atMs: 400 },
        { type: "output", data: "done", atMs: 600 },
        { type: "end", truncated: false, atMs: 700 },
      ]
    );
    const doublePath = join(directory, "double.gif");
    const doubled = await exportRecordingToGif(doubleSource, doublePath, {
      showClicks: true,
      engineFactory: solidExportEngineFactory(),
    });
    const doubleGif = decodeGif(await readFile(doublePath));
    assert.equal(doubled.frames, 4);
    assert.equal(countGifColor(doubleGif.frames[0]!, amber), 0);
    assert.ok(amber(...gifPixel(doubleGif.frames[1]!, 20, 24)));
    assert.ok(amber(...gifPixel(doubleGif.frames[2]!, 20, 24)));
    assert.equal(countGifColor(doubleGif.frames[3]!, amber), 0);

    // 越界坐标不叠画：负坐标不成为采样点；x === cols，以及点击后同毫秒缩小 resize 的落点，
    // 都不在当前网格内，圆环不会从画面边缘渗入残缺弧线，也不会留下无标记的幽灵帧。
    const boundsSource = await recordingNamed(
      directory,
      "bounds-clicks.jsonl",
      { type: "header", version: 2, cols: 30, rows: 10, renderer: "headless" },
      [
        { type: "output", data: "ready", atMs: 0 },
        { type: "input", action: { type: "click", x: -1, y: 2 }, atMs: 100 },
        { type: "input", action: { type: "click", x: 30, y: 3 }, atMs: 200 },
        { type: "input", action: { type: "click", x: 25, y: 5 }, atMs: 400 },
        { type: "resize", cols: 20, rows: 8, atMs: 400 },
        { type: "output", data: "done", atMs: 600 },
        { type: "end", truncated: false, atMs: 700 },
      ]
    );
    const boundsPath = join(directory, "bounds.gif");
    const bounds = await exportRecordingToGif(boundsSource, boundsPath, {
      showClicks: true,
      engineFactory: solidExportEngineFactory(),
    });
    const boundsGif = decodeGif(await readFile(boundsPath));
    // 帧数与不开 showClicks 的基线一致：越界点击既不叠画，也不会多出无标记的幽灵帧。
    const boundsBaseline = await exportRecordingToGif(boundsSource, join(directory, "bounds-baseline.gif"), {
      engineFactory: solidExportEngineFactory(),
    });
    assert.equal(bounds.frames, boundsBaseline.frames);
    for (const frame of boundsGif.frames) {
      assert.equal(countGifColor(frame, amber), 0);
      assert.equal(countGifColor(frame, blue), 0);
    }

    // 协议层：showClicks 仅适用于 gif。
    assert.equal(
      methodSchemas.exportRecording.safeParse({ path: source, out: "x.gif", format: "gif", showClicks: true }).success,
      true
    );
    await assert.rejects(
      dispatch(
        manager,
        "exportRecording",
        { path: source, out: join(directory, "protocol.cast"), format: "cast", showClicks: true },
        new AbortController().signal
      ),
      { code: "INVALID_ARGUMENT" }
    );
    await assert.rejects(
      dispatch(
        manager,
        "exportRecording",
        { path: source, out: join(directory, "protocol-frames"), format: "frames", everyMs: 100, showClicks: true },
        new AbortController().signal
      ),
      { code: "INVALID_ARGUMENT" }
    );
    await assert.rejects(
      run(process.execPath, [
        cli,
        "export",
        source,
        "--format",
        "cast",
        "--out",
        join(directory, "cli.cast"),
        "--show-clicks",
      ]),
      (error: unknown) => {
        assert.match(String((error as { stdout?: string }).stdout), /INVALID_ARGUMENT/u);
        return true;
      }
    );
  } finally {
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("CLI --show-clicks 端到端导出带点击标记的 GIF", { timeout: 120000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-record-gif-cli-clicks-"));
  try {
    const source = await recordingNamed(
      directory,
      "cli-clicks.jsonl",
      { type: "header", version: 2, cols: 20, rows: 6, renderer: "headless" },
      [
        { type: "output", data: `${ESC}[2J${ESC}[Hready`, atMs: 0 },
        { type: "input", action: { type: "click", x: 5, y: 2 }, atMs: 300 },
        { type: "output", data: `${ESC}[2J${ESC}[Hclicked`, atMs: 600 },
        { type: "end", truncated: false, atMs: 700 },
      ]
    );
    const gifPath = join(directory, "cli-clicks.gif");
    const cliRun = await run(
      process.execPath,
      [cli, "export", source, "--format", "gif", "--out", gifPath, "--show-clicks"],
      { maxBuffer: 20 * 1024 * 1024 }
    );
    const payload = JSON.parse(cliRun.stdout) as { ok: boolean; data: { format: string; frames: number } };
    assert.equal(payload.ok, true, cliRun.stdout);
    assert.equal(payload.data.format, "gif");
    const decoded = decodeGif(await readFile(gifPath));
    assert.ok(decoded.frames.length >= 2);
    const amber = (r: number, g: number, b: number): boolean => r > 200 && g > 150 && b < 80;
    const blue = (r: number, g: number, b: number): boolean => b > 170 && r < 90 && g < 140;
    const marked = decoded.frames.filter(
      (frame) => countGifColor(frame, amber) > 20 && countGifColor(frame, blue) > 20
    );
    assert.equal(marked.length, 1, "应恰有一帧带点击标记");
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("recording HTML and cast omit text, paste and raw input by default", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tuilens-private-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = await recording(dir, [
    ...privateInputs.map((action) => ({ type: "input", action, atMs: 1 })),
    { type: "input", action: { type: "paste", other: "PRIVATE" }, atMs: 1 },
    { type: "end", truncated: false, atMs: 2 },
  ]);
  const { renderRecordingHtmlReport } = await import("../src/reporting/html-report.js");
  const cast = join(dir, "result.cast");
  await exportRecordingToCast(source, cast);
  assert.doesNotMatch(await readFile(cast, "utf8"), /PRIVATE/);
  assert.doesNotMatch((await renderRecordingHtmlReport(source)).html, /PRIVATE/);
});

for (const format of ["cast", "gif", "frames", "report"] as const) {
  test("same-file protection keeps original bytes for " + format, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "tuilens-target-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const source = await recording(dir, [
      { type: "output", data: "HELLO", atMs: 0 },
      { type: "end", truncated: false, atMs: 1 },
    ]);
    const original = await readFile(source);
    const target = join(dir, format === "frames" ? "frame-0001.png" : "alias");
    const { link } = await import("node:fs/promises");
    await link(source, target);
    const engineFactory = async () =>
      fake({
        screenshot: async () => ({
          png: PNG.sync.write(new PNG({ width: 8, height: 8, fill: true })),
          width: 8,
          height: 8,
        }),
      }).engine;
    if (format === "report") {
      await assert.rejects(
        run(process.execPath, [cli, "report", source, "--out", source]),
        (e: { stdout: string }) => JSON.parse(e.stdout).error.code === "INVALID_ARGUMENT"
      );
    } else {
      const result =
        format === "cast"
          ? exportRecordingToCast(source, target)
          : format === "gif"
            ? exportRecordingToGif(source, target, { engineFactory })
            : exportRecordingFrames(source, dir, { engineFactory, everyMs: 100 });
      await assert.rejects(result, { code: "INVALID_ARGUMENT" });
    }
    assert.deepEqual(await readFile(source), original);
  });
}
for (const format of ["frames", "gif"] as const) {
  test("abort during final capture leaves no partial files: " + format, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "tuilens-cancel-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const source = await recording(dir, [
      { type: "output", data: "HELLO", atMs: 0 },
      { type: "output", data: "WORLD", atMs: 100 },
      { type: "end", truncated: false, atMs: 101 },
    ]);
    const controller = new AbortController();
    let captures = 0;
    const { engine, calls } = fake({
      screenshot: async () => {
        if (++captures === 2) controller.abort();
        return { png: PNG.sync.write(new PNG({ width: 10, height: 2, fill: true })), width: 10, height: 2 };
      },
    });
    const options = { engineFactory: async () => engine, everyMs: 100, signal: controller.signal };
    const result =
      format === "gif"
        ? exportRecordingToGif(source, join(dir, "result.gif"), options)
        : exportRecordingFrames(source, dir, options);
    await assert.rejects(result, { code: "ABORTED" });
    assert.equal(calls.close, 1);
    assert.deepEqual(await readdir(dir), ["input.jsonl"]);
  });
}

test("strict GIF budgets refuse an oversized first frame and preserve the destination", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tuilens-budget-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = await recordingNamed(dir, "input.jsonl", { ...header, cols: 80, rows: 24 }, [
    { type: "output", data: "HELLO", atMs: 0 },
    { type: "end", truncated: false, atMs: 1 },
  ]);
  const out = join(dir, "existing.gif");
  await writeFile(out, "existing");
  const options = { strictMaxBytes: true, maxBytes: 4096, engineFactory: stubExportEngineFactory() };
  await assert.rejects(exportRecordingToGif(source, out, options), { code: "EXPORT_FAILED" });
  assert.equal(await readFile(out, "utf8"), "existing");
});
test("recording format options are validated by the shared schema", () => {
  const base = { path: "recording", out: "output" };
  for (const format of ["cast", "frames", "gif"]) {
    for (const [flag, value, formats] of [
      ["strictMaxBytes", true, ["gif"]],
      ["showClicks", true, ["gif"]],
      ["everyMs", 200, ["frames", "gif"]],
      ["maxFrames", 3, ["frames", "gif"]],
      ["includeInputText", true, ["cast"]],
      ["noInputMarkers", true, ["cast"]],
    ] as [string, unknown, string[]][]) {
      const params = { ...base, format, ...(format === "frames" ? { atMarkers: true } : {}), [flag]: value };
      assert.equal(
        methodSchemas.exportRecording.safeParse(params).success,
        formats.includes(format),
        format + " " + flag
      );
    }
  }
});

test("export rejects a relative path, symlink or manifest alias of the recording", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tuilens-alias-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = await recording(dir, [
    { type: "output", data: "HELLO", atMs: 0 },
    { type: "end", truncated: false, atMs: 10 },
  ]);
  const original = await readFile(source);
  const { relative } = await import("node:path");
  const { link, symlink } = await import("node:fs/promises");
  await assert.rejects(exportRecordingToCast(source, relative(process.cwd(), source)), { code: "INVALID_ARGUMENT" });
  await link(source, join(dir, "frames.json"));
  await assert.rejects(exportRecordingFrames(source, dir, { everyMs: 100 }), { code: "INVALID_ARGUMENT" });
  if (process.platform !== "win32") {
    const target = join(dir, "alias");
    await symlink(source, target);
    await assert.rejects(exportRecordingToCast(source, target), { code: "INVALID_ARGUMENT" });
  }
  assert.deepEqual(await readFile(source), original);
});

for (const format of ["gif", "frames"] as const) {
  test("cancel during final event or progress preserves existing " + format, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "tuilens-interrupt-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const source = await recording(dir, [
      { type: "output", data: "HELLO", atMs: 0 },
      { type: "end", truncated: false, atMs: 0 },
    ]);
    const out = join(dir, format === "gif" ? "existing.gif" : "frame-0001.png");
    await writeFile(out, "old");
    for (const where of ["write", "progress"]) {
      const controller = new AbortController();
      const { engine, calls } = fake({
        async write() {
          if (where === "write") controller.abort();
        },
        async screenshot() {
          assert.equal(where, "progress");
          return { png: PNG.sync.write(new PNG({ width: 8, height: 2, fill: true })), width: 8, height: 2 };
        },
      });
      const options = {
        engineFactory: async () => engine,
        everyMs: 100,
        signal: controller.signal,
        onProgress: () => controller.abort(),
      };
      await assert.rejects(
        format === "frames" ? exportRecordingFrames(source, dir, options) : exportRecordingToGif(source, out, options),
        { code: "ABORTED" }
      );
      assert.equal(calls.close, 1);
      assert.equal(await readFile(out, "utf8"), "old");
      assert.equal((await readdir(dir)).length, 2);
    }
  });
}
