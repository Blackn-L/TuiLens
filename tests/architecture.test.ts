import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const gateScript = fileURLToPath(new URL("../../scripts/check-architecture.mjs", import.meta.url));
const DEFAULT_DOCS = { "a.md": "# a\n", "zh-CN/a.md": "# a\n" };

/** 在临时目录复制真实门禁脚本并构建假仓库，返回退出码与输出。 */
async function runGate(
  files: Record<string, string>,
  docs: Record<string, string> = DEFAULT_DOCS
): Promise<{ code: number; output: string }> {
  const directory = await mkdtemp(join(tmpdir(), "tuilens-arch-gate-"));
  try {
    await mkdir(join(directory, "scripts"), { recursive: true });
    await copyFile(gateScript, join(directory, "scripts", "check-architecture.mjs"));
    for (const [name, content] of Object.entries(docs)) {
      const target = join(directory, "docs", name);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content);
    }
    for (const [name, content] of Object.entries(files)) {
      const target = join(directory, name);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content);
    }
    try {
      const stdout = execFileSync(process.execPath, [join(directory, "scripts", "check-architecture.mjs")], {
        encoding: "utf8",
        stdio: "pipe",
        timeout: 10_000,
      });
      return { code: 0, output: stdout };
    } catch (error) {
      const failure = error as { status?: number; stdout?: string; stderr?: string };
      return { code: failure.status ?? 1, output: `${failure.stdout ?? ""}${failure.stderr ?? ""}` };
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("架构门禁：side-effect / export* / 动态 import / require / 字符串导出名不得漏检", async () => {
  const cases = [
    'import "../engine/x.js";\nimport { a } from "./a.js";\n',
    'export * from "../visual/v.js";\n',
    'const m = await import("../recording/r.js", { with: { type: "json" } });\n',
    "const m = await import(`../recording/r.js`);\n",
    'export { "a-b" as c } from "../session/s.js";\n',
    'const n = require("../perf/p.js");\n',
    'import x = require("../transport/t.js");\n',
    'const s = `${await import("../recording/r.js")}`;\n',
    'foo(/* c */ /[\'`]/);\nimport "../engine/x.js";\n',
    'import foo from "../engine/x.js";\n',
    'import * as ns from "../engine/x.js";\n',
    'import {\n  a,\n  b,\n} from "../engine/x.js";\n',
    'export { a } from "../engine/x.js";\n',
    'export type { T } from "../engine/x.js";\n',
    'import { type T } from "../engine/x.js";\n',
  ];
  for (const content of cases) {
    const result = await runGate({ "src/core/f.ts": content });
    assert.equal(result.code, 1, `should fail:\n${content}\n${result.output}`);
    assert.match(result.output, /violation|escapes/u);
  }
});

test("架构门禁：注释/模板/正则字面量不误报，且正则不会吞掉后续真实 import", async () => {
  const clean = await runGate({
    "src/core/ok.ts": [
      'import "./a.js";',
      '// import "../engine/x.js";',
      '/* import "../engine/y.js"; */',
      'const s = `import "../engine/z.js"`;',
      "const re = /[&<>\"'`]/gu;",
      'const text = "import x from \\"../visual/fake.js\\"";',
      "const fakeImport = \"import '../engine/x.js'\";",
      "const fakeFrom = \"loaded from 'playwright-core'\";",
      "const obj = { import() {}, require() {} };",
      'obj.import("../engine/x.js");',
      'obj.require("../engine/x.js");',
      "",
    ].join("\n"),
    "src/core/a.ts": "export const a = 1;\n",
  });
  assert.equal(clean.code, 0, clean.output);
  // 正则字符类里的反引号曾让状态机把后续代码当成模板字面量。
  const desync = await runGate({
    "src/core/bad.ts": 'const re = /[`"\']/gu;\nimport "../engine/x.js";\n',
  });
  assert.equal(desync.code, 1, desync.output);
  assert.match(desync.output, /engine/u);
});

test("架构门禁：core 只能依赖 core 内部与 version.js", async () => {
  for (const target of ["../doctor.js", "../index.js", "../probe.js"]) {
    const result = await runGate({ "src/core/f.ts": `import "${target}";\n` });
    assert.equal(result.code, 1, `${target} should be rejected:\n${result.output}`);
    assert.match(result.output, /core.*must not import/u);
  }
  const version = await runGate({ "src/core/f.ts": 'import { VERSION } from "../version.js";\n' });
  assert.equal(version.code, 0, version.output);
});

test("架构门禁：导入逃出 src 与 Playwright 边界", async () => {
  const escaped = await runGate({ "src/core/e.ts": 'import "../../outside.js";\n' });
  assert.equal(escaped.code, 1);
  assert.match(escaped.output, /escapes src/u);
  const corePlaywright = await runGate({ "src/core/p.ts": 'import { chromium } from "playwright-core";\n' });
  assert.equal(corePlaywright.code, 1);
  assert.match(corePlaywright.output, /Playwright boundary/u);
  const enginePlaywright = await runGate({ "src/engine/p.ts": 'import { chromium } from "playwright-core";\n' });
  assert.equal(enginePlaywright.code, 0, enginePlaywright.output);
});

test("架构门禁：文档缺少中文对应版本必须失败", async () => {
  const result = await runGate(
    { "src/core/a.ts": "export {};\n" },
    { "a.md": "# a\n", "b.md": "# b\n", "zh-CN/a.md": "# a\n" }
  );
  assert.equal(result.code, 1);
  assert.match(result.output, /Bilingual doc parity/u);
});
