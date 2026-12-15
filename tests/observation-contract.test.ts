import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { SessionManager, createBrowserEngine, findText } from "../src/index.js";
import { visualOptionsSchema } from "../src/core/protocol.js";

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
