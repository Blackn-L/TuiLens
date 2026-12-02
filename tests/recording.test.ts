import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { replayRecording } from "../src/recording/replay.js";
import { RecordingWriter } from "../src/recording/writer.js";
import { exportRecordingFrames, exportRecordingToCast } from "../src/recording/export.js";
import { DEFAULT_TERMINAL_THEME } from "../src/engine/theme.js";
import type { EngineFactory, TerminalEngine, TerminalSnapshot } from "../src/core/types.js";
import { resolveTerminalProfile } from "../src/profiles/index.js";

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
    const result = await exportRecordingFrames(source, outputDir, { everyMs: 200, maxFrames: 3 });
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
    const markers = await exportRecordingFrames(source, markerDir, { atMarkers: true });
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
    const result = await exportRecordingFrames(source, outputDir, { atMarkers: true });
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
    const result = await exportRecordingFrames(source, outputDir, { atMarkers: true });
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
