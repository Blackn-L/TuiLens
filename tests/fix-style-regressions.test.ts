import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHeadlessEngine, SessionManager } from "../src/index.js";

test("SessionManager：真实无头引擎 4x2→6x2 后跨重叠边界的加粗宽字形 styleChanges 保持完整宽度", async (t) => {
  // 子进程先输出 abcX（填满 4 列），收到 g 后在当前 6 列视口重绘 abc + 加粗「中」。
  const script = String.raw`process.stdin.setRawMode(true);process.stdin.resume();process.stdout.write("abcX");process.stdin.on("data",(chunk)=>{if(chunk.toString().includes("g"))process.stdout.write("\x1b[Habc\x1b[1m中\x1b[0m");});`;
  const artifactDir = await mkdtemp(join(tmpdir(), "tuilens-style-resize-"));
  const manager = new SessionManager({
    artifactDir,
    engineFactory: (options) =>
      createHeadlessEngine({ cols: options.cols, rows: options.rows, onData: options.onData }),
  });
  t.after(async () => {
    await manager.closeAll();
    await rm(artifactDir, { recursive: true, force: true, maxRetries: 5 });
  });
  const { id } = await manager.launch({ command: process.execPath, args: ["-e", script], cols: 4, rows: 2 });
  await manager.wait(id, { conditions: [{ kind: "text", text: "abcX" }], timeoutMs: 10_000 });
  const before = await manager.observe(id, { view: "styled" });
  assert.equal(before.session.renderer, "headless");
  assert.equal(before.snapshot.cols, 4);
  assert.equal(before.snapshot.rows, 2);
  assert.deepEqual(before.snapshot.styles, []);

  await manager.resize(id, 6, 2);
  await manager.input(id, { type: "text", text: "g" });
  await manager.wait(id, { conditions: [{ kind: "text", text: "abc中" }], timeoutMs: 5000 });

  const after = await manager.observe(id, { view: "diff", fromFrameId: before.snapshot.frameId });
  assert.ok(after.diff);
  assert.equal(after.diff.resized, true);
  assert.deepEqual(after.diff.changedLines, [{ y: 0, before: "abcX", after: "abc中" }]);
  // 「中」lead 在旧右边界最后一列 x=3，续格在新增列 x=4；差分段与 region 都必须覆盖完整目标字素 2 列。
  assert.deepEqual(after.diff.styleChanges, [{ y: 0, x: 3, width: 2, text: "中", before: {}, after: { bold: true } }]);
  assert.deepEqual(after.diff.changedRegion, { x: 3, y: 0, width: 2, height: 1 });
  assert.equal("themeChanged" in after.diff, false);

  const styled = await manager.observe(id, { view: "styled" });
  assert.equal(styled.snapshot.cols, 6);
  assert.deepEqual(styled.snapshot.styles, [{ y: 0, x: 3, width: 2, text: "中", bold: true }]);
});
