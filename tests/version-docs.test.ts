import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("version sync checks bilingual status lines without rewriting history", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "tuilens-version-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  for (const folder of ["src", "docs/zh-CN", "scripts"]) await mkdir(join(cwd, folder), { recursive: true });
  const script = "scripts/sync-version.mjs";
  await copyFile(script, join(cwd, script));
  await writeFile(join(cwd, "package.json"), JSON.stringify({ version: "1.2.3" }));
  const files = ["README.md", "README.zh-CN.md", "docs/ROADMAP.md", "docs/zh-CN/ROADMAP.md"];
  for (const file of files) await writeFile(join(cwd, file), "<!-- package-version -->1.2.2\n## 1.2.2\n");
  const run = (...args: string[]) => execFileSync(process.execPath, [script, ...args], { cwd, stdio: "pipe" });
  run();
  run("--check");
  for (const file of files) {
    const path = join(cwd, file);
    const text = await readFile(path, "utf8");
    assert.equal(text, "<!-- package-version -->1.2.3\n## 1.2.2\n");
    await writeFile(path, text.replace("1.2.3", "1.2.1"));
    assert.throws(() => run("--check"));
    run();
  }
});
