import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

/** 编译后位于 dist/tests/，因此 ../src 指向 dist/src，不依赖进程 cwd。 */
const CLI_PATH = fileURLToPath(new URL("../src/interfaces/cli.js", import.meta.url));

/**
 * 将消融实验中反复出现的失败模式（命令专属 CLI 标志在其他命令下被静默忽略）
 * 固化为自动化回归测试，而不是堆叠更多非结构化规则文字。
 */
test("CLI 命令专属标志在无关命令下必须以 INVALID_ARGUMENT 显式拒绝", () => {
  const cases: { args: string[]; flag: string }[] = [
    { args: [CLI_PATH, "list", "--delay-ms", "50"], flag: "--delay-ms" },
    {
      args: [CLI_PATH, "paste", "00000000-0000-0000-0000-000000000000", "hi", "--delay-ms", "50"],
      flag: "--delay-ms",
    },
    {
      args: [CLI_PATH, "export", "dummy.jsonl", "--format", "cast", "--out", "out.cast", "--show-clicks"],
      flag: "--show-clicks",
    },
    {
      args: [
        CLI_PATH,
        "export",
        "dummy.jsonl",
        "--format",
        "frames",
        "--out",
        "frames",
        "--every-ms",
        "100",
        "--show-clicks",
      ],
      flag: "--show-clicks",
    },
  ];

  for (const item of cases) {
    let failed = false;
    try {
      execFileSync(process.execPath, item.args, { stdio: "pipe", timeout: 10_000 });
    } catch (error) {
      const err = error as { stdout?: Buffer; stderr?: Buffer };
      const output = `${err.stdout?.toString("utf8") ?? ""}${err.stderr?.toString("utf8") ?? ""}`;
      assert.ok(output.includes("INVALID_ARGUMENT"), `${item.flag} expected INVALID_ARGUMENT, got: ${output}`);
      assert.ok(output.includes(item.flag), `${item.flag} rejection should name the offending flag, got: ${output}`);
      failed = true;
    }
    assert.ok(failed, `${item.flag} should have been rejected for args: ${item.args.join(" ")}`);
  }
});
