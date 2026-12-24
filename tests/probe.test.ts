import assert from "node:assert/strict";
import { test } from "node:test";
import { runProbe } from "../src/probe.js";

test("probe 报告固定字形宽度与渲染指纹", { timeout: 30_000 }, async () => {
  const report = await runProbe({ strictFont: process.platform === "win32" });
  assert.equal(report.ok, true);
  assert.ok(report.render);
  assert.equal(report.render.renderer, "webgl");
  assert.equal(report.render.cols, 80);
  assert.ok(report.render.cellWidth > 0);
  assert.ok(report.render.cellHeight > 0);
  assert.match(report.render.fingerprint, /^[0-9a-f]{16}$/u);
  assert.ok(
    report.glyphs.every((glyph) => glyph.pass),
    JSON.stringify(report.glyphs)
  );
  assert.ok(report.fontScale);
  assert.equal(report.fontScale.texts.length, 21);
  assert.ok(report.fontScale.texts.includes("⑫"));
  assert.ok(report.fontScale.texts.includes("⑲"));
  if (process.platform === "win32") assert.equal(report.fontScale.pass, true);
});

test("probe 显式 dom 仍报告 DOM 渲染指纹", { timeout: 30_000 }, async () => {
  const report = await runProbe({ renderer: "dom", strictFont: process.platform === "win32" });
  assert.equal(report.ok, true);
  assert.equal(report.render?.renderer, "dom");
  assert.ok(
    report.glyphs.every((glyph) => glyph.pass),
    JSON.stringify(report.glyphs)
  );
});

test("probe 显式 headless 仍按默认视觉策略报告实际 WebGL，非法 renderer 报 INVALID_ARGUMENT", {
  timeout: 30_000,
}, async () => {
  const report = await runProbe({ renderer: "headless" });
  assert.equal(report.ok, true);
  assert.equal(report.render?.renderer, "webgl");
  for (const bogus of ["bogus", "", "DOM", 1, null]) {
    await assert.rejects(
      runProbe({ renderer: bogus as never }),
      (error: { code?: string; message?: string }) =>
        error.code === "INVALID_ARGUMENT" && typeof error.message === "string" && error.message.includes("renderer"),
      `非法 renderer ${JSON.stringify(bogus)} 必须在入口被拒绝`
    );
  }
});
