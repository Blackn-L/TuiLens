import { privateInputs } from "./private-inputs.js";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import type { IPty } from "node-pty";
import { SessionWatch } from "../src/session/watch.js";
import { ManagedSession, type WatchEventName } from "../src/session/session.js";
import { SessionManager } from "../src/session/manager.js";
import { TuiLensError } from "../src/core/errors.js";
import type { Observation, SessionInfo, TerminalEngine, TerminalSnapshot } from "../src/core/types.js";
import { RecordingWriter } from "../src/recording/writer.js";

function snapshot(text: string, frameId: number): TerminalSnapshot {
  return {
    frameId,
    capturedAt: "now",
    cols: 10,
    rows: 2,
    text,
    lines: [text],
    cells: [],
    cursor: { x: 0, y: 0, visible: true, style: "block", blink: false },
    modes: {
      alternateScreen: false,
      bracketedPaste: true,
      applicationCursorKeys: false,
      mouseTracking: "any",
      mouseEncoding: "sgr",
    },
  };
}

function ptyFixture() {
  const data = new Set<(value: string) => void>();
  const exit = new Set<(event: { exitCode: number }) => void>();
  const written: string[] = [];
  const pty = {
    pid: 1,
    cols: 10,
    rows: 2,
    onData: (listener: (value: string) => void) => {
      data.add(listener);
      return { dispose: () => data.delete(listener) };
    },
    onExit: (listener: (event: { exitCode: number }) => void) => {
      exit.add(listener);
      return { dispose: () => exit.delete(listener) };
    },
    write: (value: string) => written.push(value),
    resize: () => {},
    kill: () => {
      for (const listener of exit) listener({ exitCode: 0 });
    },
    pause: () => {},
    resume: () => {},
  } as unknown as IPty;
  return {
    pty,
    written,
    emit: (value: string) => {
      for (const listener of data) listener(value);
    },
    exit: (code = 0) => {
      for (const listener of exit) listener({ exitCode: code });
    },
  };
}

function engineFixture(current: () => string) {
  let frame = 0;
  let screenshots = 0;
  const engine: TerminalEngine = {
    state: async () => snapshot("", 0),
    write: async () => {
      frame += 1;
    },
    resize: async () => {},
    snapshot: async (frameId) => snapshot(current(), frameId),
    screenshot: async () => {
      screenshots += 1;
      const image = new PNG({ width: 20, height: 10 });
      for (let offset = 0; offset < image.data.length; offset += 4) {
        image.data[offset] = 16;
        image.data[offset + 1] = 17;
        image.data[offset + 2] = 20;
        image.data[offset + 3] = 255;
      }
      return { png: PNG.sync.write(image), width: 20, height: 10 };
    },
    close: async () => {},
  };
  return { engine, screenshots: () => screenshots, frame: () => frame };
}

function watchSessionInfo(): SessionInfo {
  return {
    id: "watch-stub",
    pid: 1,
    cols: 10,
    rows: 2,
    status: "running",
    exitCode: null,
    createdAt: "now",
  };
}

function watchStub(observe: (control: { signal?: AbortSignal } | undefined) => Promise<Observation>) {
  let disposed = 0;
  const info = watchSessionInfo();
  const session = {
    info: () => info,
    subscribe: () => ({
      dispose: () => {
        disposed += 1;
      },
    }),
    observe: (_options: unknown, control?: { signal?: AbortSignal }) => observe(control),
  } as unknown as Pick<ManagedSession, "info" | "subscribe" | "observe">;
  return { session, info, disposed: () => disposed };
}

function pendingUntilAborted(control: { signal?: AbortSignal } | undefined): Promise<Observation> {
  return new Promise<Observation>((_resolve, reject) => {
    const signal = control?.signal;
    if (!signal) {
      reject(new Error("watch 没有传入可取消的 signal"));
      return;
    }
    if (signal.aborted) {
      reject(new TuiLensError("ABORTED", "操作已取消"));
      return;
    }
    signal.addEventListener("abort", () => reject(new TuiLensError("ABORTED", "操作已取消")), { once: true });
  });
}

test("watch events includeFrames 正常超时返回 timedOut 而不是 ABORTED", { timeout: 10000 }, async () => {
  const close = new AbortController();
  let observeCalls = 0;
  const stub = watchStub((control) => {
    observeCalls += 1;
    return pendingUntilAborted(control);
  });
  const stream = new SessionWatch(stub.session, close.signal, () => 0);
  const emitted: WatchEventName[] = [];
  const result = await stream.watch(
    50,
    {},
    (event) => {
      emitted.push(event);
    },
    40,
    { mode: "events", includeFrames: true }
  );
  assert.deepEqual(result, { frames: 0, timedOut: true });
  assert.equal(observeCalls, 1);
  assert.deepEqual(emitted, []);
  assert.equal(stub.disposed(), 1, "timeout must dispose the watch subscription");
});

test("watch events includeFrames 外部取消与会话关闭仍分别报 ABORTED 和 SESSION_CLOSED", {
  timeout: 10000,
}, async () => {
  for (const expected of ["ABORTED", "SESSION_CLOSED"] as const) {
    const close = new AbortController();
    const control = new AbortController();
    let started!: () => void;
    const observed = new Promise<void>((resolve) => {
      started = resolve;
    });
    const stub = watchStub((options) => {
      started();
      return pendingUntilAborted(options);
    });
    const stream = new SessionWatch(stub.session, close.signal, () => 0);
    const watching = stream.watch(50, { signal: control.signal }, () => {}, 5000, {
      mode: "events",
      includeFrames: true,
    });
    await observed;
    if (expected === "ABORTED") control.abort();
    else close.abort();
    await assert.rejects(watching, (error: unknown) => error instanceof TuiLensError && error.code === expected);
    assert.equal(stub.disposed(), 1);
  }
});

test("watch events includeFrames 在 FRAME_PENDING 重试等待期间正常超时", { timeout: 10000 }, async () => {
  const close = new AbortController();
  let observeCalls = 0;
  const stub = watchStub(async () => {
    observeCalls += 1;
    throw new TuiLensError("FRAME_PENDING", "同步帧尚未结束");
  });
  const stream = new SessionWatch(stub.session, close.signal, () => 0);
  const emitted: WatchEventName[] = [];
  const result = await stream.watch(
    50,
    {},
    (event) => {
      emitted.push(event);
    },
    80,
    { mode: "events", includeFrames: true }
  );
  assert.deepEqual(result, { frames: 0, timedOut: true });
  assert.ok(observeCalls >= 2, `expected FRAME_PENDING retries, saw ${observeCalls} observation(s)`);
  assert.deepEqual(emitted, []);
  assert.equal(stub.disposed(), 1);
});

test("watch events includeFrames 从 FRAME_PENDING 恢复后推送 frame 并正常超时", { timeout: 10000 }, async () => {
  const close = new AbortController();
  let observeCalls = 0;
  const observation: Observation = {
    session: watchSessionInfo(),
    snapshot: snapshot("READY", 1),
    screenshot: null,
  };
  const stub = watchStub(async () => {
    observeCalls += 1;
    if (observeCalls <= 2) throw new TuiLensError("FRAME_PENDING", "同步帧尚未结束");
    return observation;
  });
  const stream = new SessionWatch(stub.session, close.signal, () => 0);
  const received: { event: WatchEventName; data: unknown }[] = [];
  const result = await stream.watch(
    50,
    {},
    (event, data) => {
      received.push({ event, data });
    },
    200,
    { mode: "events", includeFrames: true }
  );
  assert.deepEqual(result, { frames: 1, timedOut: true });
  assert.equal(observeCalls, 3);
  assert.deepEqual(received, [{ event: "frame", data: observation }]);
  assert.equal(stub.disposed(), 1);
});

test("watch events includeFrames 的其它观察错误原样传播", { timeout: 10000 }, async () => {
  const close = new AbortController();
  const stub = watchStub(async () => {
    throw new TuiLensError("ENGINE_FAILED", "终端引擎处理失败");
  });
  const stream = new SessionWatch(stub.session, close.signal, () => 0);
  await assert.rejects(
    stream.watch(50, {}, () => {}, 5000, { mode: "events", includeFrames: true }),
    (error: unknown) => error instanceof TuiLensError && error.code === "ENGINE_FAILED"
  );
  assert.equal(stub.disposed(), 1);
});

test("watch events includeFrames 观察报 PROCESS_EXITED 时立即刷新已入队原始事件并正常结束", {
  timeout: 10000,
}, async () => {
  const close = new AbortController();
  const holder: { stream?: SessionWatch } = {};
  let observeCalls = 0;
  const stub = watchStub(async () => {
    observeCalls += 1;
    if (observeCalls === 1) holder.stream?.push({ type: "output", data: "BUFFERED_BEFORE_EXIT", atMs: 7 });
    throw new TuiLensError("PROCESS_EXITED", "终端进程已经退出");
  });
  const stream = new SessionWatch(stub.session, close.signal, () => 0);
  holder.stream = stream;
  const received: { event: WatchEventName; data: unknown }[] = [];
  const started = performance.now();
  const result = await stream.watch(
    50,
    {},
    (event, data) => {
      received.push({ event, data });
    },
    1000,
    { mode: "events", includeFrames: true }
  );
  const elapsed = performance.now() - started;
  // 即使会话状态尚未翻转、也没有 exit 通知唤醒 waitForEvent，PROCESS_EXITED 也立即正常收尾。
  assert.equal(stub.info.status, "running");
  assert.deepEqual(result, { frames: 0, timedOut: false });
  assert.ok(elapsed < 500, `PROCESS_EXITED must end watch promptly, took ${elapsed}ms`);
  assert.equal(observeCalls, 1);
  assert.deepEqual(received, [{ event: "output", data: { type: "output", data: "BUFFERED_BEFORE_EXIT", atMs: 7 } }]);
  assert.equal(stub.disposed(), 1);
});

test("watch events refreshes a late snapshot overtaken by raw output", async () => {
  const f = ptyFixture();
  let text = "A";
  const { engine } = engineFixture(() => text);
  const session = new ManagedSession(watchSessionInfo(), engine, f.pty, tmpdir());
  const observe = session.observe.bind(session);
  session.observe = async (...args) => {
    const frame = await observe(...args);
    if (frame.snapshot.text === "A") {
      text = "AB";
      f.emit("B");
      await session.whenQueuedOperationsSettle();
    }
    return frame;
  };
  const received: string[] = [];
  try {
    await session.watch(
      1000,
      {},
      (event, data) => {
        if (event === "output") received.push((data as { data: string }).data);
        if (event === "frame") {
          received.push((data as Observation).snapshot.text);
          f.exit();
        }
      },
      500,
      { mode: "events", includeFrames: true }
    );
    assert.deepEqual(received, ["B", "AB"]);
  } finally {
    await session.close();
  }
});

test("watch events waits for the queued exit when status changes before the recorder finishes", async () => {
  const stub = watchStub(pendingUntilAborted);
  const stream = new SessionWatch(stub.session, new AbortController().signal, () => 0);
  const events: WatchEventName[] = [];
  const watching = stream.watch(50, {}, (event) => events.push(event), 1000, { mode: "events", includeFrames: true });
  stream.push({ type: "output", data: "LAST", atMs: 1 });
  stub.info.status = "exited";
  await new Promise<void>((resolve) => setImmediate(resolve));
  stream.push({ type: "exit", code: 0, atMs: 2 });
  assert.deepEqual(await watching, { frames: 0, timedOut: false });
  assert.deepEqual(events, ["output", "exit"]);
  assert.equal(stub.disposed(), 1);
});

test("watch events includeFrames 观察直接报 SESSION_CLOSED 时立即以 SESSION_CLOSED 拒绝", {
  timeout: 10000,
}, async () => {
  const close = new AbortController();
  let observeCalls = 0;
  const stub = watchStub(async () => {
    observeCalls += 1;
    throw new TuiLensError("SESSION_CLOSED", "会话已被对端关闭");
  });
  const stream = new SessionWatch(stub.session, close.signal, () => 0);
  const started = performance.now();
  await assert.rejects(
    stream.watch(50, {}, () => {}, 1000, { mode: "events", includeFrames: true }),
    (error: unknown) => error instanceof TuiLensError && error.code === "SESSION_CLOSED"
  );
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 500, `SESSION_CLOSED must reject promptly, took ${elapsed}ms`);
  assert.equal(observeCalls, 1);
  assert.equal(stub.disposed(), 1);
});

test("真实 PTY：events includeFrames 在同步输出未提交时正常超时而非 ABORTED", { timeout: 15000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-watch-events-sync-"));
  const manager = new SessionManager({ artifactDir: directory });
  // 先注册 stdin data 监听并恢复读取，等到下一个事件循环轮次（setImmediate）再输出 READY，
  // 避免父进程在慢机器上提前写入的输入落入监听/底层读取尚未就绪的空窗。
  const script = [
    "process.stdin.setRawMode(true);",
    'process.stdin.on("data", () => process.stdout.write("\\x1b[?2026hBUSY"));',
    "process.stdin.resume();",
    'setImmediate(() => process.stdout.write("READY\\r\\n"));',
    "setInterval(() => {}, 1000);",
  ].join("\n");
  try {
    const session = await manager.launch({ command: process.execPath, args: ["-e", script], cols: 20, rows: 4 });
    await manager.wait(session.id, { conditions: [{ kind: "text", text: "READY" }], timeoutMs: 10000 });
    let firstFrame!: () => void;
    const observed = new Promise<void>((resolve) => {
      firstFrame = resolve;
    });
    const received: { event: WatchEventName; data: unknown }[] = [];
    const watching = manager.watch(
      session.id,
      50,
      {},
      (event, data) => {
        received.push({ event, data });
        if (event === "frame") firstFrame();
      },
      800,
      { mode: "events", includeFrames: true }
    );
    await observed;
    // 应用进入未提交的同步输出帧：后续 compact 观察会保持 FRAME_PENDING，直到 watch 超时中止 signal。
    await manager.input(session.id, { type: "raw", data: "x" });
    const result = await watching;
    assert.deepEqual(result, { frames: 1, timedOut: true });
    assert.ok(received.some((item) => item.event === "frame"));
    assert.ok(
      received.some((item) => item.event === "output" && (item.data as { data?: string }).data?.includes("BUSY")),
      "raw output from the uncommitted frame is still delivered"
    );
  } finally {
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("watch 默认 compact 模式只推送 frame/exit，零回归", { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-watch-compact-"));
  const f = ptyFixture();
  const e = engineFixture(() => "HELLO");
  const session = new ManagedSession(
    { id: "compact", pid: 1, cols: 10, rows: 2, status: "running", exitCode: null, createdAt: "now" },
    e.engine,
    f.pty,
    directory
  );
  const events: WatchEventName[] = [];
  try {
    const watching = session.watch(
      50,
      {},
      (event, data) => {
        events.push(event);
        assert.ok("snapshot" in (data as object));
      },
      200
    );
    f.emit("HELLO");
    const result = await watching;
    assert.equal(result.timedOut, true);
    assert.ok(events.includes("frame"));
    assert.ok(events.every((event) => event === "frame" || event === "exit"));
  } finally {
    await session.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("watch events 模式推送原始 ANSI、脱敏 input、resize、marker 与 exit", { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-watch-events-"));
  const f = ptyFixture();
  const e = engineFixture(() => "READY");
  const recorder = await RecordingWriter.create(
    directory,
    "events",
    { type: "header", version: 2, cols: 10, rows: 2, renderer: "headless" },
    1024 * 1024
  );
  const session = new ManagedSession(
    { id: "events", pid: 1, cols: 10, rows: 2, status: "running", exitCode: null, createdAt: "now" },
    e.engine,
    f.pty,
    directory,
    recorder
  );
  const received: { event: string; data: unknown }[] = [];
  try {
    const watching = session.watch(
      50,
      {},
      (event, data) => {
        received.push({ event, data });
      },
      5000,
      { mode: "events" }
    );
    f.emit("\u001b[32mANSI-OUTPUT\u001b[0m");
    await session.resize(12, 3);
    await session.input({ type: "text", text: "secret-password" });
    await session.mark("step-1", "第一步");
    await session.input({ type: "raw", data: "RAW-SECRET-TOKEN" });
    f.exit(0);
    await watching;
    const types = received.map((item) => (item.data as { type?: string }).type ?? item.event);
    assert.ok(types.includes("output"));
    assert.ok(types.includes("resize"));
    assert.ok(types.includes("input"));
    assert.ok(types.includes("marker"));
    assert.ok(types.includes("exit"));
    // 事件必须按真实类型分发，不能全部挤在 exit 通道。
    assert.deepEqual([...new Set(received.map((item) => item.event))].sort(), [
      "exit",
      "input",
      "marker",
      "output",
      "resize",
    ]);
    for (const item of received) {
      assert.equal(item.event, (item.data as { type: string }).type);
    }
    // 未开启落盘录制时 atMs 也必须单调非零。
    assert.ok(received.every((item) => (item.data as { atMs: number }).atMs >= 0));
    assert.ok(received.some((item) => (item.data as { atMs: number }).atMs > 0));
    const output = received.find((item) => (item.data as { type?: string }).type === "output");
    assert.ok(output);
    assert.match((output.data as { data: string }).data, /ANSI-OUTPUT/u);
    const input = received.find((item) => (item.data as { type?: string }).type === "input");
    assert.ok(input);
    const action = (input.data as { action: { type: string; text?: string } }).action;
    assert.equal(action.type, "text");
    assert.equal(action.text, "(15 chars)");
    assert.doesNotMatch(JSON.stringify(received), /secret-password/u);
    // raw 输入也必须脱敏。
    const raw = received.find((item) => (item.data as { action?: { type?: string } }).action?.type === "raw");
    assert.ok(raw);
    assert.equal((raw.data as { action: { data: string } }).action.data, "(16 chars)");
    assert.doesNotMatch(JSON.stringify(received), /RAW-SECRET-TOKEN/u);
  } finally {
    await session.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("watch events 多订阅者脱敏互不污染，includeInputText 各自独立", { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-watch-isolation-"));
  const f = ptyFixture();
  const e = engineFixture(() => "READY");
  const session = new ManagedSession(
    { id: "isolate", pid: 1, cols: 10, rows: 2, status: "running", exitCode: null, createdAt: "now" },
    e.engine,
    f.pty,
    directory
  );
  const redacted: unknown[] = [];
  const explicit: unknown[] = [];
  const stopA = new AbortController();
  const stopB = new AbortController();
  const watchA = session.watch(
    50,
    { signal: stopA.signal },
    (event, data) => {
      if (event === "input") redacted.push(data);
    },
    5000,
    { mode: "events" }
  );
  const watchB = session.watch(
    50,
    { signal: stopB.signal },
    (event, data) => {
      if (event === "input") explicit.push(data);
    },
    5000,
    { mode: "events", includeInputText: true }
  );
  try {
    await new Promise<void>((resolve) => setTimeout(resolve, 60));
    for (const action of privateInputs) await session.input(action);
    await new Promise<void>((resolve) => setTimeout(resolve, 120));
    stopA.abort();
    stopB.abort();
    await Promise.allSettled([watchA, watchB]);
    assert.deepEqual(
      explicit.map((item) => (item as { action: unknown }).action),
      privateInputs
    );
    assert.doesNotMatch(JSON.stringify(redacted), /PRIVATE/);
    assert.deepEqual(
      redacted.map((item) => (item as { action: unknown }).action),
      [
        { type: "text", text: "(11 chars)" },
        { type: "paste", text: "(12 chars)" },
        { type: "raw", data: "(10 chars)" },
      ]
    );
  } finally {
    await session.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("未开启录制时 mark() 仍向 events 订阅者推送 marker", { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-watch-mark-norecord-"));
  const f = ptyFixture();
  const e = engineFixture(() => "READY");
  const session = new ManagedSession(
    { id: "mark-norecord", pid: 1, cols: 10, rows: 2, status: "running", exitCode: null, createdAt: "now" },
    e.engine,
    f.pty,
    directory
  );
  const markers: unknown[] = [];
  const controller = new AbortController();
  const watching = session.watch(
    50,
    { signal: controller.signal },
    (event, data) => {
      if (event === "marker") markers.push(data);
    },
    5000,
    { mode: "events" }
  );
  try {
    await new Promise<void>((resolve) => setTimeout(resolve, 60));
    const atMs = await session.mark("live", "直播标记", { step: 3 });
    assert.ok(atMs >= 0);
    await new Promise<void>((resolve) => setTimeout(resolve, 120));
    controller.abort();
    await watching.catch(() => undefined);
    assert.equal(markers.length, 1);
    assert.deepEqual(markers[0], { type: "marker", name: "live", label: "直播标记", data: { step: 3 }, atMs });
  } finally {
    await session.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("watch events 慢消费端触发有界丢弃并收到 dropped", { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-watch-drop-"));
  const f = ptyFixture();
  const e = engineFixture(() => "FLOOD");
  const session = new ManagedSession(
    { id: "drop", pid: 1, cols: 10, rows: 2, status: "running", exitCode: null, createdAt: "now" },
    e.engine,
    f.pty,
    directory
  );
  const stop = new AbortController();
  const stream = new SessionWatch(session, stop.signal, () => 0);
  let dropped = 0;
  const watching = stream.watch(
    50,
    {},
    (event, data) => {
      if (event === "dropped") dropped += (data as { droppedEvents: number }).droppedEvents;
    },
    5000,
    { mode: "events" }
  );
  try {
    // Fill the queue in one event-loop turn before the subscriber can drain it.
    for (let index = 0; index < 300; index++) {
      stream.push({ type: "output", data: "CHUNK-" + index, atMs: index });
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(dropped, 44);
    await session.resize(20, 5);
  } finally {
    stop.abort();
    await watching.catch(() => undefined);
    await session.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("clickText 默认返回 target 且不截图；evidence 开启后按 before→after→标注顺序产出三张图并高亮", {
  timeout: 20000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-click-evidence-"));
  const f = ptyFixture();
  let current = "  [ Run ]";
  const e = engineFixture(() => current);
  let shots = 0;
  let annotatedSeenDuringAfter: string[] | undefined;
  const engineWithCells: TerminalEngine = {
    ...e.engine,
    screenshot: async (region, options) => {
      shots += 1;
      if (shots === 2)
        annotatedSeenDuringAfter = (await readdir(directory)).filter((name) => name.endsWith("-annotated.png"));
      return e.engine.screenshot(region, options);
    },
    snapshot: async (frameId) => {
      const base = snapshot(current, frameId);
      const lines = [current];
      return {
        ...base,
        lines,
        cells: lines.map((line, y) =>
          [...line].map((character, x) => ({
            x,
            y,
            text: character,
            width: 1,
            fg: "#ffffff",
            bg: "#000000",
            bold: false,
            italic: false,
            underline: false,
            inverse: false,
          }))
        ),
      };
    },
  };
  const session = new ManagedSession(
    { id: "click", pid: 1, cols: 10, rows: 2, status: "running", exitCode: null, createdAt: "now" },
    engineWithCells,
    f.pty,
    directory
  );
  try {
    const plain = await clickTextViaManager(session, directory, "Run");
    assert.equal(plain.target.text, "Run");
    assert.equal(plain.target.region.width, 3);
    assert.equal(plain.target.point.y, plain.target.region.y);
    assert.equal(e.screenshots(), 0, "default clickText must not screenshot");
    current = "  [ Run ]  Done";
    const evidenced = await clickTextViaManager(session, directory, "Run", undefined, {
      evidence: { before: true, after: true, annotateTarget: true },
    });
    assert.ok(evidenced.evidence?.beforeScreenshot);
    assert.ok(evidenced.evidence?.afterScreenshot);
    assert.ok(evidenced.evidence?.annotatedScreenshot);
    assert.equal(shots, 2);
    // 成功路径保持原始顺序：点击后截图发生时，标注尚未开始写入任何 annotated PNG。
    assert.deepEqual(annotatedSeenDuringAfter, [], "annotation work must not delay the after screenshot");
    const annotated = PNG.sync.read(await readFileSafe(evidenced.evidence!.annotatedScreenshot!.path));
    // 落点十字应在目标中心附近产生琥珀色像素。
    const cellWidth = annotated.width / 10;
    const cellHeight = annotated.height / 2;
    const px = Math.floor(3 * cellWidth + cellWidth / 2);
    const py = Math.floor(0 * cellHeight + cellHeight / 2);
    const offset = (py * annotated.width + px) * 4;
    // 0.95 alpha 混合背景 (16,17,20) 后，十字像素应接近琥珀色而非原始深色背景。
    assert.ok(annotated.data[offset]! > 200, `red channel too low: ${annotated.data[offset]}`);
    assert.ok(annotated.data[offset + 1]! > 150, `green channel too low: ${annotated.data[offset + 1]}`);
    assert.ok(annotated.data[offset + 2]! < 40, `blue channel too high: ${annotated.data[offset + 2]}`);
  } finally {
    await session.close();
    await rm(directory, { recursive: true, force: true });
  }
});

async function clickTextViaManager(
  session: ManagedSession,
  artifactDir: string,
  text: string,
  region?: import("../src/core/types.js").Region,
  options?: import("../src/core/types.js").ClickTextOptions
) {
  const manager = {
    options: { artifactDir },
    session: () => session,
  } as unknown as SessionManager;
  return SessionManager.prototype.clickText.call(manager, "click", text, region, options);
}

async function readFileSafe(path: string): Promise<Buffer> {
  const { readFile } = await import("node:fs/promises");
  return readFile(path);
}
