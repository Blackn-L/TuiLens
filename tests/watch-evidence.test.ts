import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import type { IPty } from "node-pty";
import { ManagedSession, type WatchEventName } from "../src/session/session.js";
import { SessionManager } from "../src/session/manager.js";
import type { TerminalEngine, TerminalSnapshot } from "../src/core/types.js";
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
      bracketedPaste: false,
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
    f.exit(0);
    await watching;
    const types = received.map((item) => (item.data as { type?: string }).type ?? item.event);
    assert.ok(types.includes("output"));
    assert.ok(types.includes("resize"));
    assert.ok(types.includes("input"));
    assert.ok(types.includes("marker"));
    assert.ok(types.includes("exit"));
    const output = received.find((item) => (item.data as { type?: string }).type === "output");
    assert.ok(output);
    assert.match((output.data as { data: string }).data, /ANSI-OUTPUT/u);
    const input = received.find((item) => (item.data as { type?: string }).type === "input");
    assert.ok(input);
    const action = (input.data as { action: { type: string; text?: string } }).action;
    assert.equal(action.type, "text");
    assert.equal(action.text, "(15 chars)");
    assert.doesNotMatch(JSON.stringify(received), /secret-password/u);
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
  let dropped = 0;
  const droppedSeen = new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      if (dropped > 0) {
        clearInterval(timer);
        resolve();
      }
    }, 10);
  });
  const watching = session.watch(
    50,
    {},
    (_event, data) => {
      const record = data as { type?: string };
      if (record.type === "dropped") {
        dropped += 1;
      }
    },
    5000,
    { mode: "events" }
  );
  await new Promise<void>((resolve) => setTimeout(resolve, 50));
  // 直接向有界队列注入超过上限的事件，验证丢弃与 dropped 通知。
  const push = (
    session as unknown as {
      pushWatchEvent: (event: { type: "output"; data: string; atMs: number }) => void;
    }
  ).pushWatchEvent.bind(session);
  for (let index = 0; index < 300; index += 1) {
    push({ type: "output", data: `CHUNK-${index}-${"x".repeat(100)}`, atMs: index });
  }
  await Promise.race([droppedSeen, new Promise<void>((resolve) => setTimeout(resolve, 2000))]);
  assert.ok(dropped >= 1, "expected a dropped notification");
  // PTY 会话不卡死：仍可继续 resize。
  await session.resize(20, 5);
  await session.close();
  await watching.catch(() => undefined);
  await rm(directory, { recursive: true, force: true });
});

test("clickText 默认返回 target 且不截图；evidence 开启后产出三张图并高亮", { timeout: 20000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-click-evidence-"));
  const f = ptyFixture();
  let current = "  [ Run ]";
  const e = engineFixture(() => current);
  const engineWithCells: TerminalEngine = {
    ...e.engine,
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
