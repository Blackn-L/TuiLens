import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { IPty } from "node-pty";
import {
  ManagedSession,
  MAX_FRAME_HISTORY,
  type SessionEvent,
  type SessionExitEvent,
  type WatchEventName,
} from "../src/session/session.js";
import { SessionManager } from "../src/session/manager.js";
import { ProtocolReplyGuard } from "../src/session/protocol-replies.js";
import { createBrowserEngine } from "../src/engine/browser-engine.js";
import { regionFingerprint } from "../src/core/locator.js";
import { TuiLensError } from "../src/core/errors.js";
import type { TerminalEngine, TerminalSnapshot } from "../src/core/types.js";
import { RecordingWriter } from "../src/recording/writer.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function fixture(engine: TerminalEngine, path: string, recorder?: RecordingWriter) {
  const data = new Set<(data: string) => void>();
  const exit = new Set<(event: { exitCode: number }) => void>();
  const written: string[] = [];
  let pauses = 0;
  let resumes = 0;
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
    pause: () => {
      pauses += 1;
    },
    resume: () => {
      resumes += 1;
    },
  } as unknown as IPty;
  const session = new ManagedSession(
    {
      id: "test",
      pid: 1,
      cols: 10,
      rows: 2,
      status: "running",
      exitCode: null,
      createdAt: "now",
    },
    engine,
    pty,
    path,
    recorder
  );
  return {
    session,
    written,
    data,
    exit,
    pressure: () => ({ pauses, resumes }),
    emit: (value: string) => {
      for (const listener of data) listener(value);
    },
  };
}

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
    modes: { alternateScreen: false, bracketedPaste: false, applicationCursorKeys: false, mouseTracking: "none" },
  };
}

test("观察屏障保证截图期间的新输出不会混入同帧状态", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-barrier-"));
  const started = deferred<void>();
  const finish = deferred<void>();
  let current = "";
  let closed = 0;
  const engine: TerminalEngine = {
    state: async () => snapshot("", 0),
    write: async (data) => {
      current += data;
    },
    resize: async () => {},
    snapshot: async (frameId) => snapshot(current, frameId),
    screenshot: async () => {
      started.resolve();
      await finish.promise;
      return { png: Buffer.from(current), width: 100, height: 40 };
    },
    close: async () => {
      closed += 1;
    },
  };
  const f = fixture(engine, directory);
  try {
    f.emit("BEFORE");
    const observation = f.session.observe({ screenshot: true });
    await started.promise;
    f.emit("AFTER");
    finish.resolve();
    const first = await observation;
    assert.equal(first.snapshot.text, "BEFORE");
    assert.equal((await readFile(first.screenshot!.path)).toString(), "BEFORE");
    assert.equal(first.screenshot?.frameId, first.snapshot.frameId);
    const second = await f.session.observe({ screenshot: false });
    assert.equal(second.snapshot.text, "BEFOREAFTER");
    assert.equal(second.snapshot.frameId, first.snapshot.frameId + 1);
    await Promise.all([f.session.close(), f.session.close()]);
    assert.equal(closed, 1);
    assert.equal(f.data.size, 0);
    assert.equal(f.exit.size, 0);
  } finally {
    await f.session.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("引擎写入失败不会被后续观察伪装成成功", async () => {
  const engine: TerminalEngine = {
    state: async () => snapshot("", 0),
    write: async () => {
      throw new Error("broken parser");
    },
    resize: async () => {},
    snapshot: async (frameId) => snapshot("", frameId),
    screenshot: async () => ({ png: Buffer.alloc(0), width: 0, height: 0 }),
    close: async () => {},
  };
  const f = fixture(engine, tmpdir());
  f.emit("bad");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.throws(() => f.session.observe(), /终端引擎处理失败/u);
  await f.session.close();
});

function memoryEngine() {
  let current = "";
  let snapshots = 0;
  let states = 0;
  let closes = 0;
  const writes: string[] = [];
  const snapshotWithCells = (frameId: number): TerminalSnapshot => {
    const lines = current.split("\n");
    return {
      ...snapshot(current, frameId),
      text: current,
      lines,
      cols: 160,
      rows: 50,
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
  };
  const engine: TerminalEngine = {
    write: async (value) => {
      writes.push(value);
      current += value;
    },
    state: async () => {
      states += 1;
      return snapshotWithCells(0);
    },
    hasText: async (text) => current.includes(text),
    resize: async () => {},
    snapshot: async (id) => {
      snapshots += 1;
      return snapshotWithCells(id);
    },
    screenshot: async () => ({ png: Buffer.from(current), width: 10, height: 2 }),
    close: async () => {
      closes += 1;
    },
  };
  return {
    engine,
    writes,
    get current() {
      return current;
    },
    counts: () => ({ snapshots, states, closes }),
  };
}

test("会话订阅有界、合并并在释放后停止通知", async () => {
  const memory = memoryEngine();
  const f = fixture(memory.engine, tmpdir());
  try {
    const subscriptions = Array.from({ length: 16 }, () => f.session.subscribe(() => undefined, { coalesceMs: 0 }));
    assert.throws(() => f.session.subscribe(() => undefined), { code: "SESSION_SUBSCRIBER_LIMIT" });
    for (const subscription of subscriptions) subscription.dispose();
    subscriptions[0]!.dispose();

    const events: SessionEvent[] = [];
    const subscription = f.session.subscribe((event) => events.push(event), { coalesceMs: 20 });
    f.emit("A");
    f.emit("B");
    await new Promise<void>((resolve) => setTimeout(resolve, 60));
    assert.equal(events.length, 1);
    assert.equal(events[0]?.type, "frame");
    subscription.dispose();
    f.emit("C");
    await new Promise<void>((resolve) => setTimeout(resolve, 60));
    assert.equal(events.length, 1);
  } finally {
    await f.session.close();
  }
});

test("会话退出订阅先处理最后输出，再通知 exit 和退出码", async () => {
  const memory = memoryEngine();
  const f = fixture(memory.engine, tmpdir());
  try {
    const events: SessionEvent[] = [];
    f.session.subscribe((event) => events.push(event), { coalesceMs: 0 });
    f.emit("FINAL_OUTPUT");
    for (const listener of f.exit) listener({ exitCode: 7 });
    await f.session.waitForExit({ timeoutMs: 1000 });
    const exit = events.find((event) => event.type === "exit");
    assert.ok(exit);
    assert.equal(exit.exitCode, 7);
    assert.match(memory.current, /FINAL_OUTPUT/u);
  } finally {
    await f.session.close();
  }
});

test("PTY 未提供退出码时按 -1 归一化并写入录制", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-session-exit-code-"));
  const writer = await RecordingWriter.create(directory, "session-exit", {
    type: "header",
    version: 2,
    cols: 10,
    rows: 2,
    renderer: "headless",
  });
  const memory = memoryEngine();
  const f = fixture(memory.engine, directory, writer);
  try {
    const exited = new Promise<SessionExitEvent>((resolve) => {
      f.session.subscribe(
        (event) => {
          if (event.type === "exit") resolve(event);
        },
        { coalesceMs: 0 }
      );
    });
    for (const listener of f.exit) listener({ exitCode: undefined as unknown as number });
    const exit = await exited;
    assert.equal(exit.exitCode, -1);
    assert.equal(f.session.info().exitCode, -1);
    await writer.close();
    const recorded = (await readFile(writer.path, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((record) => record.type === "exit");
    assert.equal(recorded?.code, -1);
  } finally {
    await f.session.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("watch 遇到 FRAME_PENDING 后重新观察而不依赖下一次输出通知", async () => {
  const memory = memoryEngine();
  const f = fixture(memory.engine, tmpdir());
  const observe = f.session.observe.bind(f.session);
  let observations = 0;
  f.session.observe = async (...args) => {
    observations += 1;
    if (observations === 1) throw new TuiLensError("FRAME_PENDING", "同步帧未提交");
    return observe(...args);
  };
  const eventNames: WatchEventName[] = [];
  try {
    const result = await f.session.watch(50, {}, (event) => eventNames.push(event), 120);
    assert.equal(result.timedOut, true);
    assert.equal(result.frames, 1);
    assert.ok(observations >= 2);
    assert.equal(eventNames[0], "frame");
  } finally {
    await f.session.close();
  }
});

test("同一批输出合并但显式输入保留顺序，并以轻量状态编码", async () => {
  const memory = memoryEngine();
  const f = fixture(memory.engine, tmpdir());
  try {
    for (let i = 0; i < 100; i += 1) f.emit("中文🚀");
    await f.session.input({ type: "key", key: "Enter" });
    f.emit("END");
    const observed = await f.session.observe({ screenshot: false });
    assert.deepEqual(memory.writes, ["中文🚀".repeat(100), "END"]);
    assert.equal(observed.snapshot.text, "中文🚀".repeat(100) + "END");
    assert.deepEqual(f.written, ["\r"]);
    assert.equal(memory.counts().states, 1);
    assert.equal(memory.counts().snapshots, 1);
    const metrics = f.session.metrics();
    assert.equal(metrics.receivedBytes, Buffer.byteLength(observed.snapshot.text));
    assert.equal(metrics.receivedBytes, metrics.appliedBytes);
    assert.equal(metrics.pendingBytes, 0);
    assert.equal(metrics.writeBatches, 2);
    assert.ok(metrics.peakPendingBytes > 0);
  } finally {
    await f.session.close();
  }
});

test("同步解析时首块立即调度，连续 1 KiB 输出跨轮合并且不会延长首块的期限", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(performance, "now", () => 0);
  const memory = memoryEngine();
  const f = fixture(memory.engine, tmpdir());
  const chunk = "x".repeat(1024);
  try {
    f.emit("READY");
    await nextTurn();
    assert.deepEqual(memory.writes, ["READY"]);
    f.emit(chunk);
    await nextTurn();
    t.mock.timers.tick(1);
    for (let i = 0; i < 15; i += 1) {
      f.emit(chunk);
      await nextTurn();
    }
    assert.equal(memory.writes.length, 1);
    t.mock.timers.tick(1);
    await nextTurn();
    assert.deepEqual(memory.writes, ["READY", chunk.repeat(16)]);
    // 不推进时钟，排空屏障也要包含尚在合并窗口内的尾部。
    f.emit("END");
    await f.session.whenQueuedOperationsSettle();
    assert.equal(memory.current, "READY" + chunk.repeat(16) + "END");
    assert.equal(f.session.metrics().pendingBytes, 0);
  } finally {
    await f.session.close();
  }
});

test("引擎忙时跨轮积压的 1 KiB 输出按 32K 合并，最后一批先于 exit 提交", async () => {
  const gate = deferred<void>();
  const memory = memoryEngine();
  const f = fixture(
    {
      ...memory.engine,
      write: async (data) => {
        await gate.promise;
        await memory.engine.write(data);
      },
    },
    tmpdir()
  );
  try {
    f.emit("BLOCK");
    await nextTurn();
    const chunks = Array.from({ length: 100 }, (_, i) => String(i).padStart(1024, "x"));
    for (const chunk of chunks) {
      f.emit(chunk);
      await nextTurn();
    }
    const expected = "BLOCK" + chunks.join("");
    assert.equal(f.session.metrics().pendingBytes, expected.length);
    for (const exit of f.exit) exit({ exitCode: 3 });
    const wait = f.session.waitForExit({ timeoutMs: 1000 });
    gate.resolve();
    await wait;
    assert.equal(memory.current, expected);
    assert.deepEqual(
      memory.writes.map((data) => data.length),
      [5, 32768, 32768, 32768, 4096]
    );
    assert.equal(f.session.info().exitCode, 3);
    assert.equal(f.session.metrics().writeBatches, 5);
    assert.equal(f.session.metrics().pendingBytes, 0);
  } finally {
    gate.resolve();
    await f.session.close();
  }
});

test("观察占用队列时合批到期，释放后无需新输出也会自动提交", async () => {
  const gate = deferred<void>();
  const memory = memoryEngine();
  const f = fixture(
    {
      ...memory.engine,
      snapshot: async (id) => {
        await gate.promise;
        return snapshot(memory.current, id);
      },
    },
    tmpdir()
  );
  try {
    const observation = f.session.observe();
    f.emit("A");
    await nextTurn();
    f.emit("B");
    await nextTurn();
    assert.equal(memory.current, "");
    gate.resolve();
    assert.equal((await observation).snapshot.text, "");
    await nextTurn();
    assert.deepEqual(memory.writes, ["AB"]);
    assert.equal(f.session.metrics().pendingBytes, 0);
  } finally {
    gate.resolve();
    await f.session.close();
  }
});

test("忙碌时已到期的合批不跨越文本探测、观察、输入、标记和尺寸屏障", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-output-order-"));
  const writer = await RecordingWriter.create(directory, "order", {
    type: "header",
    version: 2,
    cols: 10,
    rows: 2,
    renderer: "headless",
  });
  const gate = deferred<void>();
  const memory = memoryEngine();
  const f = fixture(
    {
      ...memory.engine,
      write: async (data) => {
        await gate.promise;
        await memory.engine.write(data);
      },
      probeText: async (text) => ({ count: memory.current.includes(text) ? 1 : 0, matches: [] }),
    },
    directory,
    writer
  );
  try {
    f.emit("A");
    await nextTurn();
    f.emit("B");
    await nextTurn();
    f.emit("C");
    const has = f.session.hasText("D", {});
    f.emit("D");
    const probe = f.session.probeText("E", undefined, undefined, {});
    f.emit("E");
    const observation = f.session.observe();
    f.emit("F");
    const input = f.session.inputWithFrame({ type: "key", key: "Enter" });
    f.emit("G");
    const marker = f.session.mark("checkpoint");
    f.emit("H");
    const resize = f.session.resize(20, 5);
    f.emit("I");
    const final = f.session.observe();
    gate.resolve();
    assert.equal(await has, false);
    assert.deepEqual(await probe, { count: 0, matches: [], frameId: 3 });
    assert.equal((await observation).snapshot.text, "ABCDE");
    assert.equal((await input).frameId, 5);
    await Promise.all([marker, resize]);
    assert.equal((await final).snapshot.text, "ABCDEFGHI");
    await writer.close();
    const events = (await readFile(writer.path, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      events.map((event) => event.data ?? event.type),
      ["header", "A", "BC", "D", "E", "F", "input", "G", "marker", "H", "resize", "I", "end"]
    );
  } finally {
    gate.resolve();
    await f.session.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("compact 观察裁剪行尾并省略字符格与默认截图", async () => {
  const memory = memoryEngine();
  const f = fixture(memory.engine, tmpdir());
  try {
    f.emit("TRAILING   \nNEXT\t ");
    const observed = await f.session.observe({ view: "compact" });
    assert.equal(observed.snapshot.text, "TRAILING\nNEXT");
    assert.deepEqual(observed.snapshot.lines.slice(0, 2), ["TRAILING", "NEXT"]);
    assert.deepEqual(observed.snapshot.cells, []);
    assert.equal(observed.screenshot, null);
  } finally {
    await f.session.close();
  }
});

test("observe view 区分 compact、full、cells，截图默认关闭", async () => {
  const memory = memoryEngine();
  const f = fixture(memory.engine, tmpdir());
  try {
    f.emit("VALUE   \nTAIL");
    const compact = await f.session.observe({ view: "compact" });
    assert.equal(compact.snapshot.lines[0], "VALUE");
    assert.deepEqual(compact.snapshot.cells, []);
    assert.equal(compact.screenshot, null);

    const full = await f.session.observe({ view: "full" });
    assert.equal(full.snapshot.lines[0], "VALUE   ");
    assert.deepEqual(full.snapshot.cells, []);
    assert.equal(full.screenshot, null);

    const cells = await f.session.observe({ view: "cells" });
    assert.equal(cells.snapshot.lines[0], "VALUE   ");
    assert.ok(cells.snapshot.cells.length > 0);
    assert.equal(cells.screenshot, null);

    const defaults = await f.session.observe();
    assert.equal(defaults.snapshot.lines[0], "VALUE");
    assert.deepEqual(defaults.snapshot.cells, []);
    assert.equal(defaults.screenshot, null);
  } finally {
    await f.session.close();
  }
});

test("observe view=diff 返回变化行并省略整屏文本", async () => {
  const memory = memoryEngine();
  const f = fixture(memory.engine, tmpdir());
  try {
    f.emit("first");
    const base = await f.session.observe({ view: "compact" });
    f.emit("\nsecond");
    const diff = await f.session.observe({ view: "diff", fromFrameId: base.snapshot.frameId });
    assert.ok(diff.diff);
    assert.equal(diff.diff.omittedSnapshotText, true);
    assert.equal(diff.diff.fallbackFull, undefined);
    assert.equal(diff.snapshot.text, "");
    assert.deepEqual(diff.snapshot.lines, []);
    assert.ok(diff.diff.changedLines.length > 0);
    assert.equal(diff.screenshot, null);

    const unchanged = await f.session.observe({ view: "diff", fromFrameId: diff.snapshot.frameId });
    assert.equal(unchanged.diff?.unchanged, true);
  } finally {
    await f.session.close();
  }
});

test("紧凑快照的 diff 区域与 xterm 的 emoji 字符格一致", async () => {
  const engine = await createBrowserEngine({ cols: 20, rows: 2, onData() {} });
  const f = fixture(engine, tmpdir());
  try {
    for (const glyph of ["❤️", "1️⃣", "☕", "👩‍💻"]) {
      f.emit("\x1b[2J\x1b[H" + glyph + "A");
      const base = await f.session.observe({ view: "compact" });
      assert.deepEqual(base.snapshot.cells, []);
      f.emit("\x1b[H" + glyph + "B");
      const diff = await f.session.observe({ view: "diff", fromFrameId: base.snapshot.frameId });
      const grid = await f.session.observe({ view: "cells" });
      const column = grid.snapshot.cells[0]!.find((cell) => cell.text === "B")!.x;
      assert.equal(column, 2);
      assert.deepEqual(diff.diff?.changedRegion, { x: column, y: 0, width: 1, height: 1 }, glyph);
      assert.deepEqual(diff.snapshot.cells, []);
    }
    f.emit("\x1b[H❤️B");
    const original = await f.session.observe();
    f.emit("\x1b[H☕B");
    const replaced = await f.session.observe({ view: "diff", fromFrameId: original.snapshot.frameId });
    assert.deepEqual(replaced.diff?.changedRegion, { x: 0, y: 0, width: 2, height: 1 });
    f.emit("\x1b[2J\x1b[H");
    const cleared = await f.session.observe();
    f.emit("\u3000");
    const wideSpace = await f.session.observe({ view: "diff", fromFrameId: cleared.snapshot.frameId });
    assert.deepEqual(wideSpace.diff?.changedRegion, { x: 0, y: 0, width: 2, height: 1 });
  } finally {
    await f.session.close();
  }
});

test("旧式自定义引擎可跨 worker 传递快照选项，并用原有字符格定位 diff", async () => {
  const { engine } = memoryEngine();
  const f = fixture(
    {
      ...engine,
      snapshot: (id, options) => engine.snapshot(id, structuredClone(options)),
    },
    tmpdir()
  );
  try {
    // This engine places each code point, including the coffee glyph, in one cell.
    f.emit("☕");
    const base = await f.session.observe({ view: "compact" });
    f.emit("A");
    const diff = await f.session.observe({ view: "diff", fromFrameId: base.snapshot.frameId });
    assert.deepEqual(diff.diff?.changedRegion, { x: 1, y: 0, width: 1, height: 1 });
  } finally {
    await f.session.close();
  }
});

test("透传序列化选项的 xterm 包装器可用紧凑观察生成 diff", async () => {
  const base = await createBrowserEngine({ cols: 20, rows: 2, onData() {} });
  const f = fixture(
    {
      ...base,
      snapshot: (id, options) => base.snapshot(id, structuredClone(options)),
    },
    tmpdir()
  );
  try {
    f.emit("❤️A");
    const previous = await f.session.observe({ view: "compact" });
    f.emit("\x1b[H❤️B");
    const diff = await f.session.observe({ view: "diff", fromFrameId: previous.snapshot.frameId });
    assert.deepEqual(diff.diff?.changedLines, [{ y: 0, before: "❤️A", after: "❤️B" }]);
    assert.deepEqual(diff.diff?.changedRegion, { x: 0, y: 0, width: 20, height: 1 });
    assert.deepEqual(diff.snapshot.cells, []);
  } finally {
    await f.session.close();
  }
});

test("diff 命中缓存时保留显式请求的 scrollback", async () => {
  const memory = memoryEngine();
  const engine: TerminalEngine = {
    ...memory.engine,
    snapshot: async (frameId, options) => ({
      ...(await memory.engine.snapshot(frameId, options)),
      ...(options?.scrollback ? { scrollback: ["OLDER"] } : {}),
    }),
  };
  const f = fixture(engine, tmpdir());
  try {
    f.emit("first");
    const base = await f.session.observe({ view: "compact" });
    f.emit("\nsecond");
    const diff = await f.session.observe({
      view: "diff",
      fromFrameId: base.snapshot.frameId,
      scrollback: 5,
    });
    assert.equal(diff.diff?.fallbackFull, undefined);
    assert.equal(diff.snapshot.text, "");
    assert.deepEqual(diff.snapshot.lines, []);
    assert.deepEqual(diff.snapshot.cells, []);
    assert.deepEqual(diff.snapshot.scrollback, ["OLDER"]);
  } finally {
    await f.session.close();
  }
});

test("view=diff 缺少 fromFrameId 或历史被淘汰时明确失败/降级", async () => {
  const memory = memoryEngine();
  const f = fixture(memory.engine, tmpdir());
  try {
    await assert.rejects(f.session.observe({ view: "diff" }), { code: "INVALID_ARGUMENT" });
    const observations: number[] = [];
    for (let index = 0; index < MAX_FRAME_HISTORY + 1; index += 1) {
      f.emit(`FRAME_${index}\n`);
      observations.push((await f.session.observe({ view: "compact" })).snapshot.frameId);
    }
    const fallback = await f.session.observe({ view: "diff", fromFrameId: observations[0]! });
    assert.equal(fallback.diff?.fallbackFull, true);
    assert.notEqual(fallback.snapshot.text, "");
  } finally {
    await f.session.close();
  }
});

test("截图失败不会挤掉最近成功观察的 diff 基线", async () => {
  const memory = memoryEngine();
  memory.engine.screenshot = async () => {
    throw new TuiLensError("ENGINE_FAILED", "截图失败");
  };
  const f = fixture(memory.engine, tmpdir());
  try {
    const base = await f.session.observe();
    for (let i = 1; i < MAX_FRAME_HISTORY; i += 1) {
      f.emit("x");
      await f.session.observe();
    }
    f.emit("y");
    await assert.rejects(f.session.observe({ screenshot: true }), { code: "ENGINE_FAILED" });
    const diff = await f.session.observe({ view: "diff", fromFrameId: base.snapshot.frameId });
    assert.equal(diff.diff?.fallbackFull, undefined);
    assert.equal(diff.diff?.changedLines[0]?.after, memory.current);
  } finally {
    await f.session.close();
  }
});

test("协议应答只转发及时且有查询匹配的数据", async () => {
  const guard = new ProtocolReplyGuard({ mode: "auto", maxLatencyMs: 20 });
  guard.observeOutput("\x1b[");
  guard.observeOutput("6n");
  assert.equal(guard.shouldForward("\x1b[1;1R"), true);
  guard.observeOutput("\x1b[c");
  await new Promise<void>((resolve) => setTimeout(resolve, 30));
  assert.equal(guard.shouldForward("\x1b[?1;2c"), false);
  assert.equal(guard.shouldForward("\x1b[<1;1;1M"), true);
  assert.equal(guard.shouldForward("\x1b[?1006;2$y"), false);
  const metrics = guard.metrics();
  assert.equal(metrics.protocolQueries, 2);
  assert.equal(metrics.protocolRepliesForwarded, 2);
  assert.equal(metrics.protocolRepliesDropped, 2);
  assert.ok(metrics.lastProtocolReplyLatencyMs >= 20);
  assert.equal(new ProtocolReplyGuard({ mode: "suppress" }).shouldForward("\x1b[1;1R"), false);
  const suppressed = new ProtocolReplyGuard({ mode: "suppress" });
  assert.equal(suppressed.shouldForward("PING"), true);
  assert.equal(suppressed.metrics().protocolRepliesForwarded, 1);
  assert.equal(suppressed.metrics().protocolRepliesDropped, 0);
  assert.equal(suppressed.shouldForward("\x1b[1;1R"), false);
});

test("输入捕获 frameId 与光标，且显式输入只写一次", async () => {
  const memory = memoryEngine();
  const f = fixture(memory.engine, tmpdir());
  try {
    const result = await f.session.inputWithFrame({ type: "key", key: "Enter" });
    assert.equal(result.frameId, 0);
    assert.deepEqual(result.cursor, { x: 0, y: 0, visible: true, style: "block", blink: false });
    assert.deepEqual(f.written, ["\r"]);
  } finally {
    await f.session.close();
  }
});

test("text 逐字输入按完整字素发送，且录制只保留一条 input 事件", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-typing-"));
  const writer = await RecordingWriter.create(directory, "typing", {
    type: "header",
    version: 2,
    cols: 10,
    rows: 2,
    renderer: "headless",
  });
  const memory = memoryEngine();
  const f = fixture(memory.engine, directory, writer);
  try {
    const started = performance.now();
    await f.session.input({ type: "text", text: "你好😀é", delayMs: 20 });
    const elapsed = performance.now() - started;
    // 中文、代理对 Emoji 与组合字素都不被拆断。
    assert.deepEqual(f.written, ["你", "好", "😀", "é"]);
    // 4 个字素之间只有 3 次等待；下界放宽到两次等待，真实间隔由回显时间戳测试精确断言。
    assert.ok(elapsed >= 40, `elapsed ${elapsed}ms`);
    await writer.close();
    const inputs = (await readFile(writer.path, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((record) => record.type === "input");
    assert.deepEqual(
      inputs.map((record) => record.action),
      [{ type: "text", text: "你好😀é", delayMs: 20 }]
    );
  } finally {
    await f.session.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("逐字输入在最后一个字素后不再等待", async () => {
  const memory = memoryEngine();
  const f = fixture(memory.engine, tmpdir());
  try {
    const started = performance.now();
    await f.session.input({ type: "text", text: "a", delayMs: 1000 });
    const elapsed = performance.now() - started;
    assert.deepEqual(f.written, ["a"]);
    // 末尾若仍等待 1000 ms，这里会接近 1 秒。
    assert.ok(elapsed < 500, `elapsed ${elapsed}ms`);
  } finally {
    await f.session.close();
  }
});

test("逐字输入可被取消信号中途打断", async () => {
  const memory = memoryEngine();
  const f = fixture(memory.engine, tmpdir());
  try {
    const controller = new AbortController();
    const pending = f.session.input({ type: "text", text: "abcdefghij", delayMs: 100 }, undefined, {
      signal: controller.signal,
    });
    for (let attempt = 0; attempt < 200 && f.written.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const beforeAbort = f.written.length;
    // 高负载下轮询可能晚于第二个字素，因此只要求已写入一部分。
    assert.ok(beforeAbort >= 1 && beforeAbort < 10, `written ${beforeAbort}`);
    controller.abort();
    await assert.rejects(pending, { code: "ABORTED" });
    // 取消后不再写入任何字素。
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(f.written.length, beforeAbort);
    await f.session.input({ type: "key", key: "Enter" });
    assert.deepEqual(f.written, [...`${"abcdefghij".slice(0, beforeAbort)}\r`]);
  } finally {
    await f.session.close();
  }
});

test("逐字输入拒绝越界 delayMs 与超限总时长", async () => {
  const memory = memoryEngine();
  const f = fixture(memory.engine, tmpdir());
  try {
    await assert.rejects(f.session.input({ type: "text", text: "a", delayMs: 1001 }), { code: "INVALID_ARGUMENT" });
    await assert.rejects(f.session.input({ type: "text", text: "a", delayMs: 1.5 }), { code: "INVALID_ARGUMENT" });
    await assert.rejects(f.session.input({ type: "text", text: "a", delayMs: -1 }), { code: "INVALID_ARGUMENT" });
    // 31 个字素 × 1000 ms = 31 s，超过 30 s 上限。
    await assert.rejects(f.session.input({ type: "text", text: "a".repeat(31), delayMs: 1000 }), {
      code: "INVALID_ARGUMENT",
    });
    assert.deepEqual(f.written, []);
  } finally {
    await f.session.close();
  }
});

test("delayMs 缺省或 0 时保持一次性写入", async () => {
  const memory = memoryEngine();
  const f = fixture(memory.engine, tmpdir());
  try {
    await f.session.input({ type: "text", text: "你好😀" });
    await f.session.input({ type: "text", text: "ab", delayMs: 0 });
    assert.deepEqual(f.written, ["你好😀", "ab"]);
    assert.equal(memory.counts().states, 2);
  } finally {
    await f.session.close();
  }
});

/** 回显 fixture：每次写入 PTY 后立即把同样的数据送回 onData，模拟终端回显并记录写入时刻。 */
function echoFixture(engine: TerminalEngine, path: string, recorder?: RecordingWriter) {
  const data = new Set<(data: string) => void>();
  const exit = new Set<(event: { exitCode: number }) => void>();
  const written: { value: string; at: number }[] = [];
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
    write: (value: string) => {
      written.push({ value, at: performance.now() });
      for (const listener of data) listener(value);
    },
    resize: () => {},
    kill: () => {
      for (const listener of exit) listener({ exitCode: 0 });
    },
    pause: () => {},
    resume: () => {},
  } as unknown as IPty;
  const session = new ManagedSession(
    { id: "echo", pid: 1, cols: 10, rows: 2, status: "running", exitCode: null, createdAt: "now" },
    engine,
    pty,
    path,
    recorder
  );
  return { session, written };
}

/**
 * 真实 PTY 回显脚本：原样回显每个输入块，并在最后一次输入约 300 ms 后写出哨兵词。
 * 哨兵与输入块是否被合并无关，可作为"全部输入已被回显"的可靠信号。
 */
const ECHO_SCRIPT =
  "process.stdin.setRawMode(true);process.stdin.resume();let timer;process.stdin.on('data',(chunk)=>{process.stdout.write(chunk);clearTimeout(timer);timer=setTimeout(()=>process.stdout.write('TYPED_DONE\\n'),300)});setInterval(()=>{},1000)";

/** 去掉 CSI 与 OSC 序列，只留可比较的可见字符。 */
function stripTerminalSequences(data: string): string {
  return data.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/gu, "").replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, "");
}

test("逐字输入期间回显被实时消费，录制中相邻字素的 output 时间戳真实拉开", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-typing-echo-"));
  const writer = await RecordingWriter.create(directory, "echo", {
    type: "header",
    version: 2,
    cols: 10,
    rows: 2,
    renderer: "headless",
  });
  const memory = memoryEngine();
  const f = echoFixture(memory.engine, directory, writer);
  try {
    await f.session.input({ type: "text", text: "abcd", delayMs: 60 });
    // 排空屏障也应包含最后一个字素尚未提交的回显。
    await f.session.whenQueuedOperationsSettle();
    await writer.close();
    const records = (await readFile(writer.path, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const outputs = records.filter((record) => record.type === "output");
    assert.deepEqual(
      outputs.map((record) => record.data),
      ["a", "b", "c", "d"]
    );
    assert.deepEqual(
      f.written.map((entry) => entry.value),
      ["a", "b", "c", "d"]
    );
    for (let index = 1; index < outputs.length; index += 1) {
      const echoGap = outputs[index]!.atMs - outputs[index - 1]!.atMs;
      const writeGap = f.written[index]!.at - f.written[index - 1]!.at;
      assert.ok(echoGap >= 10, `第 ${index} 段回显只比上一段晚 ${echoGap}ms`);
      // 回显间隔跟随写入间隔：每段回显都紧跟对应字素的写入；若被堵到输入结束才冲刷，间隔会塌缩到 0。
      assert.ok(Math.abs(echoGap - writeGap) < 50, `第 ${index} 段回显间隔 ${echoGap}ms，写入间隔 ${writeGap}ms`);
    }
    // 录制仍只有一条 input 事件，且晚于第一段回显。
    const inputs = records.filter((record) => record.type === "input");
    assert.equal(inputs.length, 1);
    assert.ok(inputs[0]!.atMs - outputs[0]!.atMs >= 100, "第一段回显应远早于整段输入结束");
  } finally {
    await f.session.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("真实 PTY 逐字输入的回显按字素间隔落入录制", { timeout: 20000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-typing-pty-"));
  const manager = new SessionManager({ artifactDir: directory, engineFactory: async () => memoryEngine().engine });
  try {
    const session = await manager.launch({
      command: process.execPath,
      args: ["-e", ECHO_SCRIPT],
      recording: {},
    });
    await manager.input(session.id, { type: "text", text: "abcd", delayMs: 100 });
    // 等最后一次输入的回显写出哨兵后再关闭，否则关闭会丢弃尚未到达的最后一段回显。
    await manager.wait(session.id, { conditions: [{ kind: "text", text: "TYPED_DONE" }], timeoutMs: 5000 });
    await manager.close(session.id);
    const records = (await readFile(session.recordingPath as string, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    // 按顺序找出每个回显字符首次出现的时刻。
    const times: number[] = [];
    let expected = 0;
    for (const record of records.filter((item) => item.type === "output")) {
      const text = stripTerminalSequences(String(record.data));
      for (const character of text) {
        if (character === "abcd"[expected]) {
          times.push(record.atMs);
          expected += 1;
        }
      }
    }
    assert.equal(expected, 4, `录制中的回显应依次包含 abcd，实际只匹配到 ${expected} 个`);
    // 三次 100 ms 等待：回显跨度至少应覆盖其中一部分，而不是在输入结束后集中出现。
    assert.ok(times[3]! - times[0]! >= 100, `回显跨度只有 ${times[3]! - times[0]!}ms`);
    assert.equal(records.filter((record) => record.type === "input").length, 1);
  } finally {
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true });
  }
});

test("inputAndWait 的 wait 预算在逐字输入被接受后才开始计时", { timeout: 15000 }, async () => {
  const manager = new SessionManager({ artifactDir: tmpdir(), engineFactory: async () => memoryEngine().engine });
  try {
    const session = await manager.launch({
      command: process.execPath,
      args: ["-e", ECHO_SCRIPT],
    });
    // 打字本身耗时 1.5 s，哨兵在最后一次输入后约 0.3 s 写出，wait 预算只有 0.8 s；
    // 预算若从输入前计时会立刻超时。
    const result = await manager.inputAndWait(session.id, { type: "text", text: "abcd", delayMs: 500 }, undefined, {
      conditions: [{ kind: "text", text: "TYPED_DONE" }],
      timeoutMs: 800,
    });
    assert.match(result.observation.snapshot.text, /TYPED_DONE/u);
    assert.equal(result.session.status, "running");
  } finally {
    await manager.closeAll();
  }
});

test("逐字输入在进程退出或会话关闭时立即中断", async () => {
  const memory = memoryEngine();
  const exiting = fixture(memory.engine, tmpdir());
  const closing = fixture(memoryEngine().engine, tmpdir());
  try {
    const first = exiting.session.input({ type: "text", text: "abcd", delayMs: 1000 });
    for (let attempt = 0; attempt < 200 && exiting.written.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const exitStarted = performance.now();
    for (const listener of exiting.exit) listener({ exitCode: 0 });
    // 进程退出必须立即唤醒等待，而不是睡满 1000 ms。
    await assert.rejects(first, { code: "PROCESS_EXITED" });
    assert.ok(performance.now() - exitStarted < 500, "进程退出后应立即中断逐字等待");
    assert.deepEqual(exiting.written, ["a"]);

    const second = closing.session.input({ type: "text", text: "abcd", delayMs: 1000 });
    for (let attempt = 0; attempt < 200 && closing.written.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await closing.session.close();
    await assert.rejects(second, { code: "SESSION_CLOSED" });
    assert.deepEqual(closing.written, ["a"]);
  } finally {
    await exiting.session.close();
    await closing.session.close();
  }
});

test("非法 delayMs 在队列被占用时仍返回 INVALID_ARGUMENT，超长文本不做预分词", async () => {
  const memory = memoryEngine();
  const gate = deferred<void>();
  const f = fixture(
    {
      ...memory.engine,
      write: async () => {
        await gate.promise;
      },
    },
    tmpdir()
  );
  try {
    f.emit("BLOCK");
    // 队列被占用期间提交超大 delayMs：不能因 32 位定时器溢出而误报 OPERATION_TIMEOUT。
    const pending = f.session.input({ type: "text", text: "a", delayMs: 2_000_000_000 });
    const rejected = assert.rejects(pending, { code: "INVALID_ARGUMENT" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    gate.resolve();
    await rejected;
    // 超过 1 MiB 的文本在排队前不做字素分词，由队列内校验拒绝。
    await assert.rejects(f.session.input({ type: "text", text: "a".repeat(1_100_000), delayMs: 10 }), {
      code: "INVALID_ARGUMENT",
    });
    assert.deepEqual(f.written, []);
  } finally {
    gate.resolve();
    await f.session.close();
  }
});

test("并发 input 不会与逐字输入交错", async () => {
  const memory = memoryEngine();
  const f = fixture(memory.engine, tmpdir());
  try {
    const typing = f.session.input({ type: "text", text: "abc", delayMs: 30 });
    const key = f.session.input({ type: "key", key: "Enter" });
    await Promise.all([typing, key]);
    assert.deepEqual(f.written, ["a", "b", "c", "\r"]);
  } finally {
    await f.session.close();
  }
});

for (const check of ["frame", "region", "Up"]) {
  test("逐字输入锁释放时，阻塞观察期间已到期的输出必须先于后续输入 " + check, async () => {
    const engine = await createBrowserEngine({ cols: 10, rows: 2, onData() {} });
    const entered = deferred<void>();
    const release = deferred<void>();
    const f = fixture(engine, tmpdir());
    try {
      f.emit("A");
      const { snapshot: before } = await f.session.observe({ view: "cells" });
      const bounds = { x: 0, y: 0, width: 1, height: 1 };
      const region = { bounds, fingerprint: regionFingerprint(before, bounds) };
      const snapshot = engine.snapshot;
      engine.snapshot = async (...args) => {
        entered.resolve();
        await release.promise;
        return snapshot(...args);
      };
      const typing = f.session.input({ type: "text", text: "aa", delayMs: 60 });
      const next =
        check === "Up"
          ? f.session.input({ type: "key", key: "Up" })
          : f.session.input(
              { type: "key", key: "Enter" },
              check === "frame" ? { frameId: before.frameId } : { region }
            );
      // 先让逐字输入开始，再让观察占用会话队列直至输入锁释放。
      await nextTurn();
      const blocked = f.session.observe();
      await entered.promise;
      f.emit("\rB\x1b[?1h");
      await typing;
      await nextTurn();
      release.resolve();
      await blocked;
      if (check === "Up") {
        await next;
        assert.deepEqual(f.written, ["a", "a", "\x1bOA"]);
      } else {
        await assert.rejects(next, { code: check === "frame" ? "STALE_FRAME" : "STALE_REGION" });
        assert.deepEqual(f.written, ["a", "a"]);
      }
    } finally {
      release.resolve();
      await f.session.close();
    }
  });
}

test("排在慢速逐字输入之后的普通输入会被送达，非法参数仍报 INVALID_ARGUMENT", { timeout: 60000 }, async () => {
  const memory = memoryEngine();
  const f = fixture(memory.engine, tmpdir());
  try {
    // 12 个字素 × 1000 ms：逐字输入占用输入互斥锁约 11 秒，超过普通输入 10 秒的缺省预算。
    const typing = f.session.input({ type: "text", text: "abcdefghijkl", delayMs: 1000 });
    const key = f.session.input({ type: "key", key: "Enter" });
    const invalid = f.session.input({ type: "text", text: "x", delayMs: 1001 });
    await typing;
    await key;
    await assert.rejects(invalid, { code: "INVALID_ARGUMENT" });
    assert.deepEqual(f.written, [...`abcdefghijkl\r`]);
  } finally {
    await f.session.close();
  }
});

test("同一事件循环内的 input、PTY 输出、mark 和 resize 保持提交顺序", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-input-order-"));
  const writer = await RecordingWriter.create(directory, "order", {
    type: "header",
    version: 2,
    cols: 10,
    rows: 2,
    renderer: "headless",
  });
  const memory = memoryEngine();
  const f = fixture(memory.engine, directory, writer);
  try {
    const input = f.session.input({ type: "key", key: "Enter" });
    f.emit("before");
    const marker = f.session.mark("after-input");
    f.emit("after");
    const resize = f.session.resize(20, 5);
    await Promise.all([input, marker, resize]);
    await writer.close();
    const records = (await readFile(writer.path, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      records.filter((record) => record.type !== "header" && record.type !== "end").map((record) => record.type),
      ["input", "output", "marker", "output", "resize"]
    );
  } finally {
    await f.session.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("被取消的逐字输入不会让同一事件循环内的后续 input 绕到 mark 之后", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-cancel-order-"));
  const writer = await RecordingWriter.create(directory, "cancel-order", {
    type: "header",
    version: 2,
    cols: 10,
    rows: 2,
    renderer: "headless",
  });
  const memory = memoryEngine();
  const f = fixture(memory.engine, directory, writer);
  try {
    const controller = new AbortController();
    const typing = f.session.input({ type: "text", text: "abcd", delayMs: 200 }, undefined, {
      signal: controller.signal,
    });
    for (let attempt = 0; attempt < 200 && f.written.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    controller.abort();
    await assert.rejects(typing, { code: "ABORTED" });
    // 调用方已拿到结果：逐字循环随后必然停下，同一事件循环内的 input 与 mark 应保持提交顺序。
    const key = f.session.input({ type: "key", key: "Enter" });
    const marker = f.session.mark("after-input");
    await Promise.all([key, marker]);
    await writer.close();
    const records = (await readFile(writer.path, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      records.filter((record) => record.type !== "header" && record.type !== "end").map((record) => record.type),
      ["input", "marker"]
    );
  } finally {
    await f.session.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("引擎故障会立即终止逐字输入", async () => {
  const memory = memoryEngine();
  let failing = false;
  const f = fixture(
    {
      ...memory.engine,
      write: async (value) => {
        if (failing) throw new Error("engine down");
        await memory.engine.write(value);
      },
    },
    tmpdir()
  );
  try {
    const typing = f.session.input({ type: "text", text: "abcd", delayMs: 100 });
    for (let attempt = 0; attempt < 200 && f.written.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    failing = true;
    f.emit("OUTPUT");
    await assert.rejects(typing, { code: "ENGINE_FAILED" });
    assert.deepEqual(f.written, ["a"]);
  } finally {
    await f.session.close();
  }
});

test("whenQueuedOperationsSettle 等待仍在进行的逐字输入", async () => {
  const memory = memoryEngine();
  const f = fixture(memory.engine, tmpdir());
  try {
    const typing = f.session.input({ type: "text", text: "abc", delayMs: 150 });
    let settled = false;
    const settle = f.session.whenQueuedOperationsSettle().then(() => {
      settled = true;
    });
    for (let attempt = 0; attempt < 200 && f.written.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // this.tail 已空闲，但逐字循环还在等待：不能提前报告已排空。
    assert.equal(settled, false);
    await typing;
    await settle;
    assert.equal(settled, true);
    assert.deepEqual(f.written, ["a", "b", "c"]);
  } finally {
    await f.session.close();
  }
});

test("inputAndWait 在可观测输出后返回，超时保留已接收证据", { timeout: 10000 }, async () => {
  const memory = memoryEngine();
  const manager = new SessionManager({ artifactDir: tmpdir(), engineFactory: async () => memory.engine });
  try {
    const session = await manager.launch({
      command: process.execPath,
      args: [
        "-e",
        "process.stdin.setRawMode(true);process.stdin.resume();process.stdout.write('READY\\n');process.stdin.once('data',()=>setTimeout(()=>process.stdout.write('WAIT_ACK\\n'),60));setInterval(()=>{},1000)",
      ],
    });
    await manager.wait(session.id, { conditions: [{ kind: "text", text: "READY" }], timeoutMs: 2000 });
    const confirmed = await manager.inputAndWait(session.id, { type: "text", text: "x" }, undefined, {
      conditions: [
        { kind: "text", text: "WAIT_ACK" },
        { kind: "cursor", x: 0, y: 0, visible: true },
      ],
      timeoutMs: 2000,
    });
    assert.match(confirmed.observation.snapshot.text, /WAIT_ACK/u);
    assert.equal(confirmed.session.status, "running");
    assert.equal(confirmed.cursorBefore.visible, true);
    await manager.close(session.id);

    const stuck = await manager.launch({
      command: process.execPath,
      args: [
        "-e",
        "process.stdin.setRawMode(true);process.stdin.resume();process.stdout.write('READY\\n');setInterval(()=>{},1000)",
      ],
    });
    await manager.wait(stuck.id, { conditions: [{ kind: "text", text: "READY" }], timeoutMs: 2000 });
    await assert.rejects(
      manager.inputAndWait(stuck.id, { type: "text", text: "x" }, undefined, {
        conditions: [{ kind: "text", text: "NEVER" }],
        timeoutMs: 50,
      }),
      (error: unknown) =>
        error instanceof TuiLensError &&
        error.code === "WAIT_TIMEOUT" &&
        (error.details as { accepted?: boolean; inputFrameId?: number }).accepted === true &&
        typeof (error.details as { inputFrameId?: number }).inputFrameId === "number"
    );
  } finally {
    await manager.closeAll();
  }
});

test("inputAndWait 可以用静默退出确认已送达的输入", { timeout: 10000 }, async () => {
  const manager = new SessionManager({ artifactDir: tmpdir(), engineFactory: async () => memoryEngine().engine });
  try {
    const session = await manager.launch({
      command: process.execPath,
      args: [
        "-e",
        "process.stdin.setRawMode(true);process.stdin.once('data',()=>process.exit(7));process.stdout.write('READY')",
      ],
    });
    await manager.wait(session.id, { conditions: [{ kind: "text", text: "READY" }] });
    const result = await manager.inputAndWait(session.id, { type: "text", text: "q" }, undefined, {
      conditions: [{ kind: "exited" }],
      timeoutMs: 2000,
    });
    assert.equal(result.session.status, "exited");
    assert.equal(result.session.exitCode, 7);
    await assert.rejects(
      manager.wait(session.id, {
        conditions: [{ kind: "exited" }],
        afterFrameId: result.observation.snapshot.frameId,
        timeoutMs: 100,
      }),
      { code: "WAIT_TIMEOUT" }
    );
  } finally {
    await manager.closeAll();
  }
});

test("inputAndWait 输入后截图失败仍保留已接收证据", { timeout: 10000 }, async () => {
  const memory = memoryEngine();
  const engine: TerminalEngine = {
    ...memory.engine,
    screenshot: async () => {
      throw new TuiLensError("OPERATION_TIMEOUT", "截图超时");
    },
  };
  const manager = new SessionManager({ artifactDir: tmpdir(), engineFactory: async () => engine });
  try {
    const session = await manager.launch({
      command: process.execPath,
      args: [
        "-e",
        "process.stdin.setRawMode(true);process.stdin.resume();process.stdout.write('READY\\n');process.stdin.once('data',()=>process.stdout.write('ACK\\n'));setInterval(()=>{},1000)",
      ],
    });
    await manager.wait(session.id, { conditions: [{ kind: "text", text: "READY" }], timeoutMs: 2000 });
    await assert.rejects(
      manager.inputAndWait(
        session.id,
        { type: "text", text: "x" },
        undefined,
        {
          conditions: [{ kind: "text", text: "ACK" }],
          timeoutMs: 2000,
        },
        undefined,
        true
      ),
      (error: unknown) =>
        error instanceof TuiLensError &&
        error.code === "OPERATION_TIMEOUT" &&
        (error.details as { accepted?: boolean; inputFrameId?: number }).accepted === true &&
        typeof (error.details as { inputFrameId?: number }).inputFrameId === "number"
    );
  } finally {
    await manager.closeAll();
  }
});

test("FRAME_PENDING 重试等待期间取消返回 ABORTED", async () => {
  const memory = memoryEngine();
  const snapshotStarted = deferred<void>();
  const f = fixture(
    {
      ...memory.engine,
      snapshot: async () => {
        snapshotStarted.resolve();
        throw new TuiLensError("FRAME_PENDING", "同步帧未提交");
      },
    },
    tmpdir()
  );
  const controller = new AbortController();
  try {
    const observing = f.session.observe({ screenshot: false }, { signal: controller.signal, timeoutMs: 5000 });
    await snapshotStarted.promise;
    controller.abort();
    await assert.rejects(observing, { code: "ABORTED" });
  } finally {
    await f.session.close();
  }
});

test("大批 Unicode 输出按上限拆分且不破坏代理对", async () => {
  const memory = memoryEngine();
  const f = fixture(memory.engine, tmpdir());
  const value = "a".repeat(32767) + "🚀" + "中".repeat(70000);
  try {
    f.emit(value);
    const observed = await f.session.observe({ screenshot: false });
    assert.equal(observed.snapshot.text, value);
    assert.ok(memory.writes.length >= 3);
    assert.ok(memory.writes.every((chunk) => chunk.length <= 32768 && !/[\ud800-\udbff]$/u.test(chunk)));
    assert.equal(f.session.metrics().appliedBytes, Buffer.byteLength(value));
    assert.equal(f.session.metrics().pendingBytes, 0);
  } finally {
    await f.session.close();
  }
});

test("跨 PTY 回调的组合字素和 CRLF 不被 32K 批次边界拆开", async () => {
  const memory = memoryEngine();
  const f = fixture(memory.engine, tmpdir());
  try {
    for (const glyph of ["e\u0301", "👩‍💻", "🇨🇳", "👍🏽", "\r\n"]) {
      const first = [...glyph][0]!;
      const prefix = "x".repeat(32768 - first.length);
      f.emit(prefix + first);
      f.emit(glyph.slice(first.length) + "中");
      await f.session.whenQueuedOperationsSettle();
      assert.deepEqual(memory.writes.slice(-2), [prefix, glyph + "中"]);
    }
    const oversized = "🚀" + "\u0301".repeat(40000);
    f.emit(oversized);
    await f.session.whenQueuedOperationsSettle();
    assert.equal(memory.writes.slice(-2).join(""), oversized);
    assert.ok(memory.writes.every((chunk) => chunk.length > 0 && chunk.length <= 32768));
    assert.equal(f.session.metrics().appliedBytes, Buffer.byteLength(memory.current));
    assert.equal(f.session.metrics().pendingBytes, 0);
  } finally {
    await f.session.close();
  }
});

test("同步引擎排空积压时让出事件循环，取消可赶在排队输入前生效", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const memory = memoryEngine();
  const f = fixture(
    {
      ...memory.engine,
      write: async (data) => {
        now += 2;
        await memory.engine.write(data);
      },
    },
    tmpdir()
  );
  try {
    const controller = new AbortController();
    const output = "Z".repeat(8 * 32768);
    f.emit(output);
    const input = f.session.input({ type: "key", key: "Enter" }, undefined, { signal: controller.signal });
    const rejected = assert.rejects(input, { code: "ABORTED" });
    await nextTurn();
    controller.abort();
    await rejected;
    assert.ok(memory.writes.length > 0 && memory.writes.length < 8);
    await f.session.whenQueuedOperationsSettle();
    assert.deepEqual(f.written, []);
    assert.equal(memory.current, output);
    assert.equal(f.session.metrics().pendingBytes, 0);
  } finally {
    await f.session.close();
  }
});

test("同步帧未结束时观察释放队列，让后续结束序列继续应用", async () => {
  let open = false;
  const memory = memoryEngine();
  const engine: TerminalEngine = {
    ...memory.engine,
    write: async (data) => {
      open = data !== "END";
      await memory.engine.write(data);
    },
    snapshot: async (id) => {
      if (open) throw new TuiLensError("FRAME_PENDING", "尚未结束");
      return memory.engine.snapshot(id);
    },
  };
  const f = fixture(engine, tmpdir());
  try {
    f.emit("BEGIN");
    const observation = f.session.observe({ screenshot: false }, { timeoutMs: 500 });
    setTimeout(() => f.emit("END"), 20);
    const result = await observation;
    assert.equal(result.snapshot.text, "BEGINEND");
    assert.equal(result.snapshot.frameId, 2);
  } finally {
    await f.session.close();
  }
});

test("取消能打断正在等待的观察，迟到快照不触发截图", async () => {
  const start = deferred<void>();
  const finish = deferred<void>();
  const memory = memoryEngine();
  let screenshots = 0;
  const f = fixture(
    {
      ...memory.engine,
      snapshot: async (id) => {
        start.resolve();
        await finish.promise;
        return snapshot("late", id);
      },
      screenshot: async () => {
        screenshots += 1;
        return { png: Buffer.alloc(0), width: 0, height: 0 };
      },
    },
    tmpdir()
  );
  try {
    const abort = new AbortController();
    const observed = f.session.observe({}, { signal: abort.signal });
    await start.promise;
    abort.abort();
    await assert.rejects(observed, { code: "ABORTED" });
    finish.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(screenshots, 0);
  } finally {
    finish.resolve();
    await f.session.close();
  }
});

test("进程退出状态等待最后输出应用完成，期间无需快照", async () => {
  const memory = memoryEngine();
  const finish = deferred<void>();
  const f = fixture(
    {
      ...memory.engine,
      write: async (data) => {
        await finish.promise;
        await memory.engine.write(data);
      },
    },
    tmpdir()
  );
  try {
    f.emit("LAST_BYTES");
    for (const callback of f.exit) callback({ exitCode: 0 });
    let exited = false;
    const wait = f.session.waitForExit({ timeoutMs: 1000 }).then(() => {
      exited = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(exited, false);
    assert.equal(memory.counts().snapshots, 0);
    finish.resolve();
    await wait;
    assert.equal(f.session.info().status, "exited");
    assert.equal((await f.session.observe({ screenshot: false })).snapshot.text, "LAST_BYTES");
    assert.equal(f.session.metrics().pendingBytes, 0);
  } finally {
    finish.resolve();
    await f.session.close();
  }
});

test("closeAll 等待正在创建的引擎完成清理，不遗漏迟到启动", async () => {
  const started = deferred<void>();
  const release = deferred<void>();
  const memory = memoryEngine();
  const manager = new SessionManager({
    artifactDir: tmpdir(),
    engineFactory: async () => {
      started.resolve();
      await release.promise;
      return memory.engine;
    },
  });
  const launching = manager.launch({ command: process.execPath, args: ["-e", ""] });
  const rejected = assert.rejects(launching, { code: "MANAGER_CLOSED" });
  await started.promise;
  let completed = false;
  const closing = manager.closeAll().then(() => {
    completed = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(completed, false);
  release.resolve();
  await rejected;
  await closing;
  assert.deepEqual(manager.runtimeStats(), {
    sessions: 0,
    pendingLaunches: 0,
    offline: 0,
    disposed: true,
  });
  // 重复关闭必须保持幂等，不能再次访问已释放的浏览器宿主。
  await manager.closeAll();
  assert.equal(memory.counts().closes, 1);
  assert.deepEqual(manager.list(), []);
});

test("丢失启动响应后，只按获取标记取消匹配的在途启动", { timeout: 10_000 }, async () => {
  const started = deferred<void>();
  const finish = deferred<void>();
  const memory = memoryEngine();
  const manager = new SessionManager({
    artifactDir: tmpdir(),
    engineFactory: async () => {
      started.resolve();
      await finish.promise;
      return memory.engine;
    },
  });
  try {
    // Cancelling while the engine is being created must also prevent spawning the program.
    const launch = manager.launch({ command: "tuilens-absent-cancelled-program" }, "owner", "pending");
    await started.promise;
    assert.equal(await manager.releaseAcquisition(undefined, "pending", "other"), false);
    assert.equal(await manager.releaseAcquisition(undefined, "unrelated", "owner"), false);
    const released = manager.releaseAcquisition(undefined, "pending", "owner");
    const rejected = assert.rejects(launch, { code: "ABORTED" });
    finish.resolve();
    await rejected;
    assert.equal(await released, true);
    assert.deepEqual(manager.list(), []);
    assert.equal(memory.counts().closes, 1);
    assert.equal(await manager.releaseAcquisition(undefined, "pending", "owner"), false);
  } finally {
    finish.resolve();
    await manager.closeAll();
  }
});

test("丢失接管响应后，只按获取标记释放当前代的会话", { timeout: 10_000 }, async () => {
  const manager = new SessionManager({ artifactDir: tmpdir(), engineFactory: async () => memoryEngine().engine });
  const options = { command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"] };
  try {
    const sibling = await manager.launch(options, "owner", "sibling");
    const { id } = await manager.launch(options, "owner", "initial");
    manager.adopt(id, manager.handoff(id, "owner").token, "recipient", "away");
    manager.adopt(id, manager.handoff(id, "recipient").token, "owner", "current");
    assert.equal(await manager.releaseAcquisition(undefined, "initial", "owner"), false);
    assert.equal(await manager.releaseAcquisition(undefined, "current", "recipient"), false);
    assert.equal(await manager.releaseAcquisition(sibling.id, "current", "owner"), false);
    assert.equal(await manager.releaseAcquisition(undefined, "current", "owner"), true);
    assert.equal(await manager.releaseAcquisition(undefined, "current", "owner"), false);
    assert.deepEqual(
      manager.listOwned("owner").map((entry) => entry.id),
      [sibling.id]
    );
  } finally {
    await manager.closeAll();
  }
});

test("并发 launch 不再被首个引擎准备阶段串行阻塞", { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-concurrent-launch-"));
  const firstStarted = deferred<void>();
  const secondStarted = deferred<void>();
  const releaseFirst = deferred<void>();
  let calls = 0;
  const manager = new SessionManager({
    artifactDir: directory,
    maxSessions: 2,
    engineFactory: async () => {
      calls += 1;
      if (calls === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
      } else if (calls === 2) {
        secondStarted.resolve();
      }
      return memoryEngine().engine;
    },
  });
  try {
    const first = manager.launch({ command: process.execPath, args: ["-e", "setInterval(()=>{}, 1000)"] });
    await firstStarted.promise;
    const second = manager.launch({ command: process.execPath, args: ["-e", "setInterval(()=>{}, 1000)"] });
    await Promise.race([
      secondStarted.promise,
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error("第二个 launch 被首个启动串行阻塞")), 1000)
      ),
    ]);
    assert.deepEqual(manager.runtimeStats(), {
      sessions: 0,
      pendingLaunches: 2,
      offline: 0,
      disposed: false,
    });
    releaseFirst.resolve();
    const [one, two] = await Promise.all([first, second]);
    assert.deepEqual(
      manager
        .list()
        .map((session) => session.id)
        .sort(),
      [one.id, two.id].sort()
    );
  } finally {
    releaseFirst.resolve();
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("真实 PTY 退出等待只读取最终快照且保留最后标记", { timeout: 15000 }, async () => {
  const memory = memoryEngine();
  const manager = new SessionManager({ artifactDir: tmpdir(), engineFactory: async () => memory.engine });
  try {
    const session = await manager.launch({
      command: process.execPath,
      args: ["-e", "process.stdout.write('FIRST\\n');setTimeout(()=>process.stdout.write('LAST_SENTINEL\\n'),50)"],
    });
    const result = await manager.wait(session.id, { conditions: [{ kind: "exited" }], timeoutMs: 10000 });
    assert.match(result.observation.snapshot.text, /LAST_SENTINEL/u);
    assert.equal(result.observation.session.exitCode, 0);
    assert.equal(memory.counts().snapshots, 1);
    const metrics = manager.metrics(session.id);
    assert.equal(metrics.pendingBytes, 0);
    assert.equal(metrics.receivedBytes, metrics.appliedBytes);
    await manager.close(session.id);
    await manager.close(session.id);
    assert.equal(manager.runtimeStats().sessions, 0);
  } finally {
    await manager.closeAll();
  }
});

test("满载启动优先回收最旧的已退出会话，运行中的会话仍占用槽位", { timeout: 15000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-exited-reap-"));
  const created: ReturnType<typeof memoryEngine>[] = [];
  const manager = new SessionManager({
    artifactDir: directory,
    maxSessions: 1,
    engineFactory: async () => {
      const memory = memoryEngine();
      created.push(memory);
      return memory.engine;
    },
  });
  try {
    const exited = await manager.launch({
      command: process.execPath,
      args: ["-e", "setTimeout(()=>{}, 50)"],
    });
    await manager.wait(exited.id, { conditions: [{ kind: "exited" }], timeoutMs: 5000 });
    assert.equal((await manager.observe(exited.id, { screenshot: false })).session.status, "exited");

    const running = await manager.launch({
      command: process.execPath,
      args: ["-e", "setInterval(()=>{}, 1000)"],
    });
    assert.deepEqual(
      manager.list().map((session) => session.id),
      [running.id]
    );
    assert.equal(created[0]?.counts().closes, 1);
    await assert.rejects(async () => manager.observe(exited.id, { screenshot: false }), { code: "SESSION_NOT_FOUND" });

    await assert.rejects(
      manager.launch({
        command: process.execPath,
        args: ["-e", "setInterval(()=>{}, 1000)"],
      }),
      { code: "SESSION_LIMIT" }
    );
  } finally {
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("普通文本等待仅在命中后传输完整快照", { timeout: 15000 }, async () => {
  const memory = memoryEngine();
  let output = "";
  let probes = 0;
  const manager = new SessionManager({
    artifactDir: tmpdir(),
    engineFactory: async () => ({
      ...memory.engine,
      write: async (data) => {
        output += data;
        await memory.engine.write(data);
      },
      hasText: async (text) => {
        probes += 1;
        return output.includes(text);
      },
      snapshot: async (frameId) => {
        const observed = await memory.engine.snapshot(frameId);
        const text = output.includes("FAST_READY") ? "FAST_READY" : "START";
        return {
          ...observed,
          cells: [
            [...text].map((character, x) => ({
              x,
              y: 0,
              text: character,
              width: 1,
              fg: "#ffffff",
              bg: "#000000",
              bold: false,
              italic: false,
              underline: false,
              inverse: false,
            })),
          ],
        };
      },
    }),
  });
  try {
    const session = await manager.launch({
      command: process.execPath,
      args: ["-e", "process.stdout.write('START\\n');setTimeout(()=>process.stdout.write('FAST_READY\\n'),150)"],
    });
    const result = await manager.wait(session.id, {
      conditions: [{ kind: "text", text: "FAST_READY" }],
      timeoutMs: 5000,
    });
    assert.match(result.observation.snapshot.text, /FAST_READY/);
    assert.ok(probes >= 2);
    assert.equal(memory.counts().snapshots, 1);
  } finally {
    await manager.closeAll();
  }
});

test("区域文本条件走引擎探测，命中前不读取整屏网格", { timeout: 15000 }, async () => {
  const memory = memoryEngine();
  let output = "";
  let probes = 0;
  let snapshots = 0;
  const manager = new SessionManager({
    artifactDir: tmpdir(),
    engineFactory: async () => ({
      ...memory.engine,
      write: async (data) => {
        output += data;
        await memory.engine.write(data);
      },
      probeText: async (text) => {
        probes += 1;
        return { count: output.includes(text) ? 1 : 0, matches: [] };
      },
      snapshot: async (frameId) => {
        snapshots += 1;
        return memory.engine.snapshot(frameId);
      },
    }),
  });
  try {
    const session = await manager.launch({
      command: process.execPath,
      args: [
        "-e",
        "process.stdout.write('WAIT\\n');setTimeout(()=>process.stdout.write('REGION_READY\\n'),80);setInterval(()=>{},1000)",
      ],
    });
    const result = await manager.wait(session.id, {
      conditions: [
        {
          kind: "text",
          text: "REGION_READY",
          region: { x: 0, y: 0, width: 40, height: 4 },
          style: { bold: true },
        },
      ],
      timeoutMs: 5000,
    });
    assert.match(result.observation.snapshot.text, /REGION_READY/u);
    assert.ok(probes >= 2);
    assert.equal(snapshots, 1);
  } finally {
    await manager.closeAll();
  }
});

test("输出积压触发背压并在消费后恢复，计数不丢失", async () => {
  const gate = deferred<void>();
  const memory = memoryEngine();
  const f = fixture(
    {
      ...memory.engine,
      write: async (data) => {
        await gate.promise;
        await memory.engine.write(data);
      },
    },
    tmpdir()
  );
  try {
    const data = "x".repeat(9 * 1024 * 1024);
    f.emit(data);
    assert.equal(f.pressure().pauses, 1);
    assert.equal(f.session.metrics().pauseCount, 1);
    assert.equal(f.session.metrics().peakPendingBytes, data.length);
    gate.resolve();
    await f.session.observe({ screenshot: false });
    assert.equal(f.pressure().resumes, 1);
    assert.equal(f.session.metrics().appliedBytes, data.length);
    assert.equal(f.session.metrics().pendingBytes, 0);
  } finally {
    gate.resolve();
    await f.session.close();
  }
});

test("FRAME_PENDING 持续存在时有界失败而不永久锁住会话", async () => {
  const memory = memoryEngine();
  const f = fixture(
    {
      ...memory.engine,
      snapshot: async () => {
        throw new TuiLensError("FRAME_PENDING", "等待同步结束");
      },
    },
    tmpdir()
  );
  try {
    const started = performance.now();
    await assert.rejects(f.session.observe({ screenshot: false }, { timeoutMs: 40 }), { code: "FRAME_PENDING" });
    assert.ok(performance.now() - started < 1000);
    await f.session.input({ type: "key", key: "Escape" });
    assert.deepEqual(f.written, ["\x1b"]);
  } finally {
    await f.session.close();
  }
});

test("clickText 显式允许未提交帧，同时保留目标区域指纹保护", async () => {
  const memory = memoryEngine();
  const frames: { id: number; pending: boolean }[] = [];
  let text = "Run";
  let mutateAfter = Number.POSITIVE_INFINITY;
  const baseState = await memory.engine.state();
  const manager = new SessionManager({
    artifactDir: tmpdir(),
    engineFactory: async () => ({
      ...memory.engine,
      state: async () => ({
        ...baseState,
        modes: { ...baseState.modes, mouseTracking: "any", mouseEncoding: "sgr", synchronizedOutput: true },
      }),
      snapshot: async (id, options) => {
        frames.push({ id, pending: options?.allowPendingFrame === true });
        if (!options?.allowPendingFrame) throw new TuiLensError("FRAME_PENDING", "同步帧未提交");
        if (frames.length > mutateAfter) text = "Changed";
        const result = await memory.engine.snapshot(id);
        return {
          ...result,
          cols: 20,
          rows: 5,
          text,
          lines: [text],
          cells: [
            [text, "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", ""].map((text, x) => ({
              x,
              y: 0,
              text,
              width: 1,
              fg: "#ffffff",
              bg: "#000000",
              bold: false,
              italic: false,
              underline: false,
              inverse: false,
            })),
          ],
          modes: { ...result.modes, mouseTracking: "any", mouseEncoding: "sgr", synchronizedOutput: true },
        };
      },
    }),
  });
  try {
    const launched = await manager.launch({ command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"] });
    await manager.clickText(launched.id, "Run", undefined, { allowPendingFrame: true });
    text = "Run";
    mutateAfter = frames.length + 1;
    await assert.rejects(manager.clickText(launched.id, "Run", undefined, { allowPendingFrame: true }), {
      code: "STALE_REGION",
    });
    await assert.rejects(manager.clickText(launched.id, "Changed", undefined, {}, { timeoutMs: 50 }), {
      code: "FRAME_PENDING",
    });
    await assert.rejects(
      manager.clickText(launched.id, "Run", undefined, { allowPendingFrame: "yes" as unknown as boolean }),
      { code: "INVALID_ARGUMENT" }
    );
    assert.equal(frames[0]?.pending, true);
    assert.ok(frames.some(({ pending }) => !pending));
  } finally {
    await manager.closeAll();
  }
});

test("取消排队中的输入和 resize 后不执行迟到操作", async () => {
  const memory = memoryEngine();
  const gate = deferred<void>();
  let resized = 0;
  const f = fixture(
    {
      ...memory.engine,
      write: async () => {
        await gate.promise;
      },
      resize: async () => {
        resized += 1;
      },
    },
    tmpdir()
  );
  try {
    f.emit("BLOCK");
    const controller = new AbortController();
    const input = f.session.input({ type: "key", key: "Enter" }, undefined, { signal: controller.signal });
    const resize = f.session.resize(20, 5, { signal: controller.signal });
    const rejectedInput = assert.rejects(input, { code: "ABORTED" });
    const rejectedResize = assert.rejects(resize, { code: "ABORTED" });
    controller.abort();
    gate.resolve();
    await Promise.all([rejectedInput, rejectedResize]);
    await f.session.observe({ screenshot: false });
    assert.deepEqual(f.written, []);
    assert.equal(resized, 0);
  } finally {
    gate.resolve();
    await f.session.close();
  }
});

test("取消已开始的 resize 后，完成尺寸更新才能交接会话", { timeout: 10000 }, async () => {
  const entered = deferred<void>();
  const finish = deferred<void>();
  const manager = new SessionManager({
    artifactDir: tmpdir(),
    engineFactory: async () => ({
      ...memoryEngine().engine,
      resize: async () => {
        entered.resolve();
        await finish.promise;
      },
    }),
  });
  try {
    const { id } = await manager.launch(
      { command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"] },
      "owner"
    );
    const { token } = manager.handoff(id, "owner");
    const controller = new AbortController();
    const resize = manager.withOwnedSession(id, "owner", () =>
      manager.resize(id, 82, 23, { signal: controller.signal })
    );
    await entered.promise;
    controller.abort();
    await assert.rejects(resize, { code: "ABORTED" });
    assert.throws(() => manager.adopt(id, token, "recipient"), { code: "SESSION_BUSY" });

    finish.resolve();
    await manager.observe(id, { screenshot: false });
    const adopted = manager.adopt(id, token, "recipient");
    assert.equal(adopted.cols, 82);
    assert.equal(adopted.rows, 23);
  } finally {
    finish.resolve();
    await manager.closeAll();
  }
});

test("显式关闭丢弃在途输出时录制标记不完整", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-incomplete-"));
  const writer = await RecordingWriter.create(directory, "close", {
    type: "header",
    version: 2,
    cols: 10,
    rows: 2,
    renderer: "headless",
  });
  const memory = memoryEngine();
  const data = new Set<(value: string) => void>();
  const exited = new Set<(event: { exitCode: number }) => void>();
  const pty = {
    onData: (fn: (data: string) => void) => {
      data.add(fn);
      return { dispose: () => data.delete(fn) };
    },
    onExit: (fn: (event: { exitCode: number }) => void) => {
      exited.add(fn);
      return { dispose: () => exited.delete(fn) };
    },
    kill: () => {
      for (const fn of exited) fn({ exitCode: 0 });
    },
    pause() {},
    resume() {},
  } as unknown as IPty;
  const session = new ManagedSession(
    { id: "cap", pid: 1, cols: 10, rows: 2, status: "running", exitCode: null, createdAt: "" },
    memory.engine,
    pty,
    directory,
    writer
  );
  try {
    for (const fn of data) fn("MUST_PERSIST");
    await session.close();
    const records = (await readFile(writer.path, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(records.at(-1).truncated, true);
  } finally {
    await session.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("回放受统一生命周期管理，关闭后禁止创建并等待迟到引擎释放", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-replay-lifecycle-"));
  const path = join(directory, "fixture.jsonl");
  await writeFile(
    path,
    [
      JSON.stringify({ type: "header", version: 2, cols: 10, rows: 2, renderer: "headless" }),
      JSON.stringify({ type: "end", truncated: false, atMs: 0 }),
      "",
    ].join("\n")
  );
  const ready = deferred<void>(),
    release = deferred<void>();
  const memory = memoryEngine();
  const manager = new SessionManager({
    artifactDir: directory,
    engineFactory: async () => {
      ready.resolve();
      await release.promise;
      return memory.engine;
    },
  });
  try {
    const replay = manager.replay(path);
    const rejected = assert.rejects(replay, { code: "ABORTED" });
    await ready.promise;
    let finished = false;
    const closing = manager.closeAll().then(() => {
      finished = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(finished, false);
    release.resolve();
    await rejected;
    await closing;
    assert.equal(memory.counts().closes, 1);
    await assert.rejects(manager.replay(path), { code: "MANAGER_CLOSED" });
  } finally {
    release.resolve();
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true });
  }
});

test("多条件等待遇到 FRAME_PENDING 时短暂重试而不是提前超时", { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-wait-frame-pending-"));
  const ready = deferred<void>();
  const memory = memoryEngine();
  let pending = true;
  const engine: TerminalEngine = {
    ...memory.engine,
    write: async (value) => {
      await memory.engine.write(value);
      if (memory.current.includes("READY")) ready.resolve();
    },
    snapshot: async (id) => {
      if (pending) throw new TuiLensError("FRAME_PENDING", "同步帧尚未结束");
      return memory.engine.snapshot(id);
    },
  };
  const manager = new SessionManager({ artifactDir: directory, engineFactory: async () => engine });
  let flip: NodeJS.Timeout | undefined;
  try {
    const session = await manager.launch({
      command: process.execPath,
      args: ["-e", "process.stdout.write('READY');setInterval(()=>{},1000)"],
    });
    await ready.promise;
    flip = setTimeout(() => {
      pending = false;
    }, 30);
    const result = await manager.wait(session.id, {
      conditions: [
        { kind: "text", text: "READY" },
        { kind: "cursor", visible: true },
      ],
      timeoutMs: 1000,
    });
    assert.match(result.observation.snapshot.text, /READY/u);
  } finally {
    if (flip) clearTimeout(flip);
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true });
  }
});

test("replay 复用 launch 的退出会话回收与槽位准入", { timeout: 15_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-replay-admission-"));
  const path = join(directory, "fixture.jsonl");
  await writeFile(
    path,
    [
      JSON.stringify({ type: "header", version: 2, cols: 10, rows: 2, renderer: "headless" }),
      JSON.stringify({ type: "end", truncated: false, atMs: 0 }),
      "",
    ].join("\n")
  );
  const manager = new SessionManager({
    artifactDir: directory,
    maxSessions: 1,
    engineFactory: async () => memoryEngine().engine,
  });
  try {
    const exited = await manager.launch({
      command: process.execPath,
      args: ["-e", "setTimeout(()=>process.exit(0), 20)"],
    });
    await manager.wait(exited.id, { conditions: [{ kind: "exited" }], timeoutMs: 5000 });
    assert.equal(manager.list().length, 1);
    const replayed = await manager.replay(path);
    assert.equal(replayed.events, 1);
    assert.equal(manager.list().length, 0);
  } finally {
    await manager.closeAll();
    await rm(directory, { recursive: true, force: true });
  }
});
