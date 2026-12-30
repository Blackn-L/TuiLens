import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { SessionManager, createBrowserEngine, findText } from "../src/index.js";
import { visualOptionsSchema } from "../src/core/protocol.js";
import { createVisualEngineFactory } from "../src/engine/visual-renderer.js";

async function session(t: TestContext, script: string) {
  const artifactDir = await mkdtemp(join(tmpdir(), "tuilens-observe-"));
  const manager = new SessionManager({ artifactDir });
  t.after(async () => {
    await manager.closeAll();
    await rm(artifactDir, { recursive: true, force: true });
  });
  const { id } = await manager.launch({ command: process.execPath, args: ["-e", script], cols: 40, rows: 5 });
  return { manager, id };
}

test("wait cannot confirm a transient match that disappears before synchronized output commits", async (t) => {
  const { manager, id } = await session(
    t,
    String.raw`process.stdout.write("\x1b[?2026hTEMP");setTimeout(()=>process.stdout.write("\x1b[2J\x1b[HFINAL\x1b[?2026l"),250)`
  );
  await assert.rejects(manager.wait(id, { conditions: [{ kind: "text", text: "TEMP" }], timeoutMs: 900 }), {
    code: "WAIT_TIMEOUT",
  });
  const final = await manager.wait(id, { conditions: [{ kind: "text", text: "FINAL" }] });
  assert.match(final.observation.snapshot.text, /FINAL/);
});

test("a timeout on a text-only session leaves rendering headless", async (t) => {
  const { manager, id } = await session(t, "console.log('READY')");
  await manager.wait(id, { conditions: [{ kind: "exited" }] });
  await assert.rejects(manager.wait(id, { conditions: [{ kind: "text", text: "NEVER" }], timeoutMs: 30 }), {
    code: "WAIT_TIMEOUT",
  });
  assert.equal(manager.list()[0]?.renderer, "headless");
  const require = createRequire(import.meta.url);
  assert.ok(!require.cache[require.resolve("playwright-core")]);
});

test("a stale browser path only fails visual requests and leaves the live PTY usable", async (t) => {
  const previous = process.env.TUILENS_BROWSER_PATH;
  const missing = join(process.execPath, "missing-browser");
  process.env.TUILENS_BROWSER_PATH = missing;
  try {
    const { manager, id } = await session(
      t,
      "process.stdin.setRawMode(true);process.stdin.once('data',()=>console.log('AFTER'));console.log('READY 中文')"
    );
    await manager.wait(id, { conditions: [{ kind: "text", text: "READY 中文" }] });
    assert.deepEqual((await manager.find(id, "中文"))[0]?.region, { x: 6, y: 0, width: 4, height: 1 });

    // A manager keeps its original configuration even if the environment changes before the first screenshot.
    process.env.TUILENS_BROWSER_PATH = join(process.execPath, "other-browser");
    await assert.rejects(manager.observe(id, { screenshot: true }), {
      code: "BROWSER_NOT_FOUND",
      details: { path: missing },
    });
    await manager.input(id, { type: "text", text: "x" });
    const after = await manager.wait(id, { conditions: [{ kind: "text", text: "AFTER" }] });
    assert.equal(after.observation.session.renderer, "headless");
    assert.equal((await manager.find(id, "AFTER")).length, 1);

    const options = { cols: 20, rows: 4, executablePath: missing, onData() {} };
    const failure = { code: "BROWSER_NOT_FOUND", details: { path: missing } };
    await assert.rejects(createBrowserEngine({ ...options, renderer: "dom" }), failure);
    await assert.rejects(createBrowserEngine({ ...options, graphics: { kitty: true } }), failure);
  } finally {
    if (previous === undefined) delete process.env.TUILENS_BROWSER_PATH;
    else process.env.TUILENS_BROWSER_PATH = previous;
  }
});

test("shutting down an unused visual factory prevents its first browser lookup", async () => {
  const factory = createVisualEngineFactory(join(process.execPath, "missing-browser"));
  await factory.shutdown();
  await assert.rejects(factory({ cols: 20, rows: 4, onData() {} }), { code: "ENGINE_CLOSED" });
});

test("an out-of-bounds region cannot satisfy a negative text condition", async (t) => {
  const { manager, id } = await session(t, "console.log('READY')");
  for (const extra of [{ absent: true }, { count: 0 }]) {
    await assert.rejects(
      manager.wait(id, {
        conditions: [{ kind: "text", text: "X", region: { x: 39, y: 0, width: 2, height: 1 }, ...extra }],
      }),
      { code: "INVALID_ARGUMENT" }
    );
  }
});

test("text probes count overlapping and styled matches using the same cell boundaries as find", async () => {
  const engine = await createBrowserEngine({ cols: 30, rows: 3, onData() {} });
  try {
    await engine.write("\x1b[1m中aaa中🚀\x1b[0maaa");
    const snapshot = await engine.snapshot(1);
    for (const text of ["aa", "中", "🚀", "中a", "a中", " "])
      for (const bold of [true, false])
        for (const width of [1, 6, 30]) {
          const region = { x: 0, y: 0, width, height: 1 };
          const expected = findText(snapshot, text, region, { style: { bold } });
          const probe = await engine.probeText!(text, region, { bold });
          assert.deepEqual(probe.matches, expected);
          assert.equal(probe.count, expected.length);
        }
  } finally {
    await engine.close();
  }
});

test("pixel masks can exceed the terminal row limit", () => {
  assert.ok(
    visualOptionsSchema.safeParse({ baseline: "example.png", masks: [{ x: 0, y: 0, width: 1, height: 300 }] }).success
  );
});
