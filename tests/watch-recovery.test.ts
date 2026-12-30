import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { setImmediate as nextTurn, setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import * as nodePty from "node-pty";
import { errorRecord } from "../src/core/errors.js";
import type { Observation, SessionInfo, WatchEventsOptions } from "../src/core/types.js";
import { createBrowserEngine } from "../src/engine/browser-engine.js";
import { WatchControl } from "../src/interfaces/watch-control.js";
import { SessionWatch } from "../src/session/watch.js";
import { installWindowsConptyCleanup, releaseWindowsConptyWorker } from "../src/session/pty-runtime.js";
import { ManagedSession, type SessionEventSubscriber } from "../src/session/session.js";
import { runtimeSocket } from "../src/transport/paths.js";
import { encodeFrame, type ClientFrame, type RequestFrame } from "../src/transport/protocol.js";

const cli = fileURLToPath(new URL("../src/interfaces/cli.js", import.meta.url));
const id = randomUUID();
const token = "1234abcd";
const limits = { timeout: 10000 };

function frame(request: RequestFrame, frameId: number) {
  return encodeFrame({
    type: "event",
    id: request.id,
    event: "frame",
    data: {
      session: { id, status: "running" },
      snapshot: { frameId, text: "SCREEN", modes: { bracketedPaste: false } },
      screenshot: null,
    },
  });
}

function done(request: RequestFrame) {
  return encodeFrame({ type: "res", id: request.id, ok: true, data: { timedOut: true } });
}

function auth(pid = process.pid) {
  return encodeFrame({ type: "auth_ok", version: 2, daemonPid: pid, daemonVersion: "test" });
}

async function daemon(
  t: TestContext,
  handle: (socket: Socket, request: RequestFrame, connection: number) => void,
  handshake?: (socket: Socket, connection: number) => void
) {
  const home = await mkdtemp(join(tmpdir(), "tuilens-recovery-"));
  const state = join(home, "daemon.json");
  await writeFile(state, JSON.stringify({ token, home }));
  const sockets = new Set<Socket>();
  const requests: RequestFrame[] = [];
  let connections = 0;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
    const connection = ++connections;
    const reader = createInterface({ input: socket });
    reader.on("error", () => reader.close());
    reader.on("line", (line) => {
      const message = JSON.parse(line) as ClientFrame;
      if (message.type === "auth") {
        assert.equal(message.token, token);
        assert.equal(message.ownerId, undefined);
        if (handshake) handshake(socket, connection);
        else socket.write(auth());
      } else if (message.type === "req") {
        requests.push(message);
        assert.equal((message.params as { id: string }).id, id);
        handle(socket, message, connection);
      }
    });
  });
  server.listen(runtimeSocket(home));
  await once(server, "listening");
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(home, { force: true, recursive: true });
  });
  return { requests, state, env: { ...process.env, TUILENS_HOME: home }, connections: () => connections };
}

function run(t: TestContext, env: NodeJS.ProcessEnv, ...args: string[]) {
  const child = spawn(process.execPath, [cli, "watch", id, ...args], { env });
  t.after(() => {
    if (child.exitCode === null) child.kill();
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const result = once(child, "close").then(([code]) => {
    assert.equal(stderr, "");
    const lines = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    return { code, lines };
  });
  return { child, result };
}

// Keep the real CLI, IPC client, session queue and VT. Control only the PTY timing and pipe lifetime.
async function watchedSession(t: TestContext) {
  let output!: (data: string) => void;
  let exit!: (event: { exitCode: number }) => void;
  const engine = await createBrowserEngine({ cols: 16, rows: 2, onData() {} });
  const session = new ManagedSession(
    { id, pid: 1, cols: 16, rows: 2, status: "running", exitCode: null, createdAt: "now" },
    engine,
    {
      pid: 1,
      cols: 16,
      rows: 2,
      onData(cb) {
        output = cb;
        return { dispose() {} };
      },
      onExit(cb) {
        exit = cb;
        return { dispose() {} };
      },
      write() {},
      resize() {},
      pause() {},
      resume() {},
      kill() {
        exit({ exitCode: 0 });
      },
    },
    tmpdir()
  );
  t.after(() => session.close());
  function relay(socket: Socket, request: RequestFrame) {
    const params = request.params as WatchEventsOptions & { intervalMs: number; timeoutMs: number };
    const stop = new AbortController();
    socket.once("close", () => stop.abort());
    void session
      .watch(
        params.intervalMs,
        { signal: stop.signal },
        (event, data) => {
          socket.write(encodeFrame({ type: "event", id: request.id, event, data }));
        },
        params.timeoutMs,
        params
      )
      .then(
        (data) => socket.end(encodeFrame({ type: "res", id: request.id, ok: true, data })),
        (error: unknown) => {
          if (!stop.signal.aborted) {
            socket.end(encodeFrame({ type: "res", id: request.id, ok: false, error: errorRecord(error) }));
          }
        }
      );
  }
  return { session, output, exit, relay };
}

for (const noOutput of [false, true]) {
  test(
    "CLI recovery snapshot separates buffered PTY data from subsequent mutations, noOutput=" + noOutput,
    limits,
    async (t) => {
      const { session, output, exit, relay } = await watchedSession(t);
      output("A");
      await session.whenQueuedOperationsSettle();
      const fake = await daemon(t, (socket, req, n) => {
        if (n === 1) return socket.end();
        output("B");
        relay(socket, req);
        output("C");
        void session.resize(18, 2);
        void session.input({ type: "raw", data: "hidden" });
        void session.mark("after").then(() => exit({ exitCode: 7 }));
      });
      const { code, lines } = await run(
        t,
        fake.env,
        "--mode",
        "events",
        "--timeout",
        "2000",
        ...(noOutput ? ["--no-output"] : [])
      ).result;
      assert.equal(code, 0);
      const events = lines.map((line) => line.data);
      assert.deepEqual(
        events.map((item) => item.event),
        ["gap", ...(noOutput ? [] : ["output", "frame", "output"]), "resize", "input", "marker", "exit", undefined]
      );
      if (!noOutput) {
        assert.equal(events[1].data, "B");
        assert.equal(events[2].snapshot.lines[0], "AB");
        assert.equal(events[3].data, "C");
      }
      assert.equal(events.at(-4).action.data, "(6 chars)");
      assert.equal(events.at(-2).code, 7);
    }
  );
}

test(
  "CLI events streams output and exit while control or recovery waits for a synchronized frame",
  limits,
  async (t) => {
    for (const control of [false, true]) {
      const { session, output, exit, relay } = await watchedSession(t);
      output("\x1b[?2026hSTART");
      await session.whenQueuedOperationsSettle();
      const fake = await daemon(t, (socket, req, n) => {
        if (!control && n === 1) return socket.end();
        relay(socket, req);
        output("MIDDLE");
      });
      // Wait for live delivery before allowing exit. Flushing only at exit or timeout cannot pass.
      let stdout = "";
      let exiting = false;
      const receive = (chunk: string | Buffer) => {
        stdout += chunk;
        if (!exiting && stdout.includes("MIDDLE")) {
          exiting = true;
          output("LAST");
          exit({ exitCode: 9 });
        }
      };
      const args = ["--mode", "events", "--interval", "50", "--timeout", "1500"];
      if (control) {
        const terminal = nodePty.spawn(process.execPath, [cli, "watch", id, "--control", ...args], {
          env: fake.env,
          cols: 200,
          rows: 20,
        });
        installWindowsConptyCleanup(terminal);
        let exited = false;
        t.after(() => {
          if (!exited) terminal.kill();
          releaseWindowsConptyWorker(terminal);
        });
        terminal.onData(receive);
        const status = await new Promise<number>((resolve) => terminal.onExit(({ exitCode }) => resolve(exitCode)));
        exited = true;
        assert.equal(status, 0);
      } else {
        const { child, result } = run(t, fake.env, ...args);
        child.stdout.on("data", receive);
        assert.equal((await result).code, 0);
      }
      assert.match(stripVTControlCharacters(stdout), /MIDDLE.*LAST.*"event":"exit".*"code":9.*"stopped":true/su);
    }
  }
);

test("CLI watch retries a partial frame on the original session within one deadline", limits, async (t) => {
  const fake = await daemon(t, (socket, request, n) => {
    assert.equal(request.method, "watch");
    assert.equal(request.stream, true);
    if (n === 1) socket.end(frame(request, 4) + frame(request, 5).slice(0, -5));
    else socket.end(frame(request, 4) + frame(request, 5) + done(request));
  });
  const { code, lines } = await run(t, fake.env, "--interval", "53", "--timeout", "2000").result;
  assert.equal(code, 0);
  assert.deepEqual(
    lines.map((line) => line.data.snapshot?.frameId),
    [4, 5, undefined]
  );
  assert.deepEqual(lines.at(-1).data, { stopped: true, frames: 2 });
  assert.equal(fake.requests.length, 2);
  assert.notEqual(fake.requests[0]!.id, fake.requests[1]!.id);
  const [a, b] = fake.requests.map((request) => request.params as { timeoutMs: number; intervalMs: number });
  assert.equal(b!.intervalMs, 53);
  assert.ok(b!.timeoutMs > 0 && b!.timeoutMs < a!.timeoutMs && a!.timeoutMs <= 2000);
});

test("CLI events reports a gap, takes one fresh snapshot, preserves filters and stops on exit", limits, async (t) => {
  for (const noOutput of [false, true]) {
    const fake = await daemon(t, (socket, request, n) => {
      const options = request.params as Record<string, unknown>;
      assert.equal(options.mode, "events");
      assert.equal(options.includeInput, false);
      assert.equal(options.includeOutput, noOutput ? false : undefined);
      assert.equal(options.includeInputText, undefined);
      const marker = encodeFrame({
        type: "event",
        id: request.id,
        event: "marker",
        data: { type: "marker", name: "same" },
      });
      if (n === 1) socket.end(marker);
      else if (n === 2) socket.destroy();
      else {
        assert.equal(options.includeFrames, true);
        const exit = encodeFrame({ type: "event", id: request.id, event: "exit", data: { type: "exit", code: 0 } });
        socket.end(frame(request, 6) + marker + frame(request, 7) + exit);
      }
    });
    const { code, lines } = await run(
      t,
      fake.env,
      "--mode",
      "events",
      "--no-input",
      ...(noOutput ? ["--no-output"] : [])
    ).result;
    assert.equal(code, 0);
    assert.equal(fake.connections(), 3);
    assert.deepEqual(
      lines.map((line) => line.data.event),
      ["marker", "gap", ...(noOutput ? [] : ["frame"]), "marker", "exit", undefined]
    );
    assert.equal(lines[1].data.reason, "ipc_disconnect");
    assert.equal(JSON.stringify(lines).includes("SCREEN"), !noOutput);
  }
});

test("CLI watch does not loop on flapping, replace the daemon, or retry a server error", limits, async (t) => {
  for (const which of ["flap", "pid", "token", "remote", "IPC_CLOSED"] as const) {
    const fake = await daemon(
      t,
      (socket, request) => {
        if (which === "remote" || which === "IPC_CLOSED") {
          const message = "closed";
          socket.end(
            encodeFrame({
              type: "res",
              id: request.id,
              ok: false,
              error: {
                code: which === "remote" ? "SESSION_CLOSED" : which,
                message,
                messageZh: message,
                messageEn: message,
              },
            })
          );
        } else if (which === "token") {
          void writeFile(fake.state, JSON.stringify({ token: "abcd" })).then(() => socket.end(frame(request, 1)));
        } else socket.end(frame(request, 1));
      },
      (socket, n) => socket.write(auth(which === "pid" && n > 1 ? process.pid + 1 : process.pid))
    );
    const { code, lines } = await run(t, fake.env).result;
    assert.equal(code, 1);
    assert.equal(fake.requests.length, which === "flap" ? 4 : 1);
    assert.equal(fake.connections(), which === "pid" ? 2 : fake.requests.length);
    assert.equal(lines.at(-1).error.code, which === "flap" || which === "IPC_CLOSED" ? "IPC_CLOSED" : "SESSION_CLOSED");
    assert.ok(fake.requests.every((req) => req.method === "watch"));
    assert.ok(lines.length <= 2);
  }
});

test("CLI watch with unlimited duration still bounds recovery when no snapshot arrives", limits, async (t) => {
  const fake = await daemon(t, (socket, request, n) => {
    if (n === 1) socket.end(frame(request, 1));
  });
  const { code, lines } = await run(t, fake.env, "--timeout", "0").result;
  assert.equal(code, 1);
  assert.equal(lines.at(-1).error.code, "IPC_TIMEOUT");
  assert.equal(fake.requests.length, 2);
});

test("events watch retains a filtered frame notification during initial observation", async () => {
  const session: SessionInfo = { id, status: "running", pid: 1, createdAt: "now", cols: 20, rows: 3, exitCode: null };
  let notify: SessionEventSubscriber;
  let observations = 0;
  const stream = new SessionWatch(
    {
      info: () => session,
      subscribe: (listener) => {
        notify = listener;
        return { dispose: () => {} };
      },
      observe: async () => {
        observations++;
        if (observations === 1) notify({ type: "frame", session, frameId: 2 });
        return { session, snapshot: { frameId: observations }, screenshot: null } as Observation;
      },
    },
    new AbortController().signal,
    () => 0
  );
  const sent: number[] = [];
  await stream.watch(50, {}, (_, data) => sent.push((data as Observation).snapshot.frameId), 60, {
    mode: "events",
    includeFrames: true,
    includeOutput: false,
  });
  assert.deepEqual(sent, [1, 2]);
});

test("CLI timeout and SIGINT stop an incomplete recovery handshake", limits, async (t) => {
  // On Windows child.kill("SIGINT") terminates the child directly. Exercise Ctrl+C via ConPTY below.
  for (const interrupt of process.platform === "win32" ? [false] : [false, true]) {
    const fake = await daemon(
      t,
      (socket, request) => socket.end(frame(request, 1)),
      (socket, n) => {
        if (n === 1) socket.write(auth());
        else if (interrupt) child.kill("SIGINT");
      }
    );
    const { child, result } = run(t, fake.env, "--timeout", interrupt ? "0" : "500");
    const { code, lines } = await result;
    assert.equal(code, 0);
    assert.equal(fake.connections(), 2);
    assert.equal(fake.requests.length, 1);
    assert.deepEqual(lines.at(-1).data, { stopped: true, frames: 1 });
  }
});

test(
  "real TTY control waits for attach, drops pending and offline keys, then accepts fresh raw input",
  limits,
  async (t) => {
    const received: string[] = [];
    const fake = await daemon(t, (socket, req, n) => {
      if (req.method === "watch") {
        assert.equal((req.params as { includeFrames: boolean }).includeFrames, true);
        terminal.write(n === 1 ? "!" : "@");
        setTimeout(() => {
          assert.equal(received.length, n - 1);
          socket.write(frame(req, 1));
        }, 150);
        return;
      }
      assert.equal(req.method, "input");
      received.push((req.params as { action: { data: string } }).action.data);
      if (n === 1) {
        // The input may have committed. Drop the acknowledgement.
        socket.destroy();
      } else {
        socket.write(done(req));
        if (/[\r\n]$/u.test(received.join(""))) terminal.write("\x03");
      }
    });
    const terminal = nodePty.spawn(process.execPath, [cli, "watch", id, "--control", "--mode", "events"], {
      env: fake.env,
      cols: 200,
      rows: 20,
    });
    installWindowsConptyCleanup(terminal);
    let exited = false;
    t.after(() => {
      if (!exited) terminal.kill();
      releaseWindowsConptyWorker(terminal);
    });
    let output = "";
    let replied = false;
    terminal.onData((chunk) => {
      output += chunk;
      if (!replied && stripVTControlCharacters(output).includes('"event":"frame"')) {
        replied = true;
        terminal.write("ok\r");
      }
    });
    const status = await new Promise<number>((resolve) => terminal.onExit(({ exitCode }) => resolve(exitCode)));
    exited = true;
    assert.equal(status, 0);
    assert.equal(fake.connections(), 2);
    // ConPTY can split a write into several reads and translate Enter.
    assert.match(received.join(""), /^!ok(?:\r\n?|\n)$/u);
    const plain = stripVTControlCharacters(output);
    assert.doesNotMatch(plain, /[!@]/u);
    assert.match(plain, /"stopped":true/u);
  }
);

test("control FIFO handles split UTF-8, live raw, and paste delimiters across disconnects", async () => {
  const received: string[] = [];
  const control = new WatchControl(() => assert.fail());
  const send = async (input: string) => {
    received.push(input);
  };
  const wide = Buffer.from("你");
  control.read("a");
  control.read("\r");
  control.read(wide.subarray(0, 1));
  control.read(wide.subarray(1));
  control.read("unsafe\npaste");
  control.read("\x1b[20");
  assert.deepEqual(received, []);
  control.attach(send, false);
  control.read("0~early");
  control.read("tail\x1b[201~b");
  control.read("ok\r");
  control.read("x".repeat(70_000));
  await sleep(0);
  assert.deepEqual(received, ["a", "\r", "你", "b", "ok\r", "x".repeat(70_000)]);
  received.length = 0;
  control.read(wide.subarray(0, 1));
  control.disconnect();
  control.read("lost");
  control.attach(send, true);
  control.read(wide.subarray(1));
  control.read("\x1b[200~interrupted");
  control.disconnect();
  control.attach(send, true);
  control.read("tail\r\n\x1b[20");
  control.read("1~new");
  control.read("\x1b[200~normal\npaste\x1b[201~");
  await sleep(0);
  assert.deepEqual(received, ["new", "\x1b[200~normal\npaste\x1b[201~"]);
});

for (const phase of ["early", "gap", "live"]) {
  test("control never releases a delayed paste opener or tail: " + phase, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const start = "\x1b[200~";
    const end = "\x1b[201~";
    for (const split of [2, 3, 4, 5]) {
      const received: string[] = [];
      const send = async (data: string) => {
        received.push(data);
      };
      const expected: string[] = [];
      for (let stop = 1; stop < end.length; stop++) {
        const input = new WatchControl(() => assert.fail());
        if (phase !== "early") input.attach(send, true);
        input.read(start.slice(0, split));
        t.mock.timers.tick(80);
        if (phase === "gap") input.disconnect();
        if (phase === "early") input.attach(send, true);
        input.read(start.slice(split) + "body");
        if (phase === "gap") input.attach(send, true);
        input.read("tail\r\n" + end.slice(0, stop));
        t.mock.timers.tick(80);
        input.read(end.slice(stop) + "ok\r");
        if (phase === "live") expected.push(start + "bodytail\r\n" + end);
        expected.push("ok\r");
        await nextTurn();
        assert.deepEqual(received, expected, "split " + split + "/" + stop);
      }
    }
  });
}

test("control preserves a split arrow across first attach and discards a late paste after a lone Esc", async () => {
  const received: string[] = [];
  const control = new WatchControl(() => assert.fail());
  control.read("\x1b[");
  control.attach(async (data) => {
    received.push(data);
  }, true);
  control.read("A");
  control.read("\x1b");
  await sleep(60);
  control.disconnect();
  control.read("[200~ignored");
  control.attach(async (data) => {
    received.push(data);
  }, true);
  control.read("tail\r\x1b[201~X");
  await sleep(0);
  assert.deepEqual(received, ["\x1b[A", "\x1b", "X"]);
});

test("control clears queued input on overflow, Ctrl+C, disconnect or a rejected send", async () => {
  for (const which of ["count", "bytes", "cancel", "disconnect", "fail"]) {
    const stopped: string[] = [];
    const received: string[] = [];
    const control = new WatchControl((error) => stopped.push(error?.code ?? "stop"));
    control.read("first");
    if (which === "count") for (let i = 0; i < 512; i++) control.read("x");
    if (which === "bytes") control.read("你".repeat(22_000));
    if (which === "cancel") control.read("bad\x03");
    if (which === "disconnect") control.disconnect();
    if (which === "fail") control.read("pending");
    control.attach(async (data) => {
      received.push(data);
      throw new Error("PRIVATE");
    }, true);
    await sleep(0);
    assert.deepEqual(received, which === "fail" ? ["first"] : []);
    if (which === "disconnect") assert.deepEqual(stopped, []);
    else assert.deepEqual(stopped, [which === "cancel" ? "stop" : which === "fail" ? "INPUT_FAILED" : "REQUEST_LIMIT"]);
  }
});
