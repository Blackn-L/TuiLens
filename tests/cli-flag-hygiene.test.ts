import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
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

test("invalid report flags never launch a process or print a preliminary success", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "tuilens-flags-"));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [CLI_PATH, ...args], {
      env: { ...process.env, TUILENS_HOME: home },
      encoding: "utf8",
      timeout: 15000,
    });
  t.after(async () => {
    run("shutdown");
    await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });
  for (const flag of ["--html", "--junit"]) {
    const result = run("launch", flag, join(home, "out"), "--", process.execPath, "-e", "console.log(1)");
    assert.equal(result.status, 1);
    assert.equal(result.stdout.trim().split("\n").length, 1);
    assert.equal(JSON.parse(result.stdout).error.code, "INVALID_ARGUMENT");
    assert.deepEqual(JSON.parse(run("list").stdout).data, []);
  }
});

test("--frame must preserve the JSON guard region", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "tuilens-guard-"));
  const run = (...args: string[]) =>
    JSON.parse(
      spawnSync(process.execPath, [CLI_PATH, ...args], {
        env: { ...process.env, TUILENS_HOME: home },
        encoding: "utf8",
        timeout: 15000,
      }).stdout
    );
  t.after(async () => {
    run("shutdown");
    await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });
  const { id } = run(
    "launch",
    "--",
    process.execPath,
    "-e",
    "process.stdin.setRawMode(true);process.stdin.resume();console.log('READY')"
  ).data;
  const frame = run("wait", id, "--text", "READY").data.observation.snapshot.frameId;
  const guard = { region: { bounds: { x: 0, y: 0, width: 1, height: 1 }, fingerprint: "wrong" } };
  const params = { id, guard, action: { type: "text", text: "x" } };
  for (const cmd of ["input", "input-wait"]) {
    const r = run(cmd, "--json", JSON.stringify(params), "--frame", String(frame));
    assert.equal(r.error?.code, "STALE_REGION");
  }
  assert.equal(
    run("input", "--json", JSON.stringify({ ...params, guard: { frameId: frame + 1 } }), "--frame", String(frame)).error
      ?.code,
    "INVALID_ARGUMENT"
  );
});

test("report write failures produce one final JSON error", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "tuilens-report-out-"));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [CLI_PATH, ...args], {
      env: { ...process.env, TUILENS_HOME: home },
      encoding: "utf8",
      timeout: 15000,
    });
  t.after(async () => {
    run("shutdown");
    await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });
  const spec = {
    version: 1,
    launch: { command: process.execPath, args: ["-e", "process.exit(0)"] },
    steps: [{ type: "wait", conditions: [{ kind: "exited" }] }],
  };
  const result = run("scenario", "--json", JSON.stringify(spec), "--html", home);
  assert.equal(result.status, 1);
  assert.equal(result.stdout.trim().split("\n").length, 1);
  assert.equal(JSON.parse(result.stdout).ok, false);
});

test("the command table covers every option and rejects it on unrelated commands", async () => {
  const { commandFlags, options, parseCommandOptions } = await import("../src/interfaces/cli-options.js");
  const covered = new Set<string>(["file", "json", "stdin"]);
  for (const [command, flags] of Object.entries(commandFlags)) {
    for (const flag of flags) {
      const args = ["--" + flag];
      if (options[flag].type === "string") args.push(flag === "mode" ? "events" : "1");
      if (command === "watch" && flag !== "mode") args.push("--mode", "events");
      assert.doesNotThrow(() => parseCommandOptions(command, args));
      assert.throws(() => parseCommandOptions("ping", args), { code: "INVALID_ARGUMENT" });
      covered.add(flag);
    }
  }
  assert.deepEqual(covered, new Set(Object.keys(options)));
});

test("launch --json validates the virtual clipboard policy and rejects conflicts", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "tuilens-flag-policy-"));
  const run = (...args: string[]) =>
    JSON.parse(
      spawnSync(process.execPath, [CLI_PATH, ...args], {
        env: { ...process.env, TUILENS_HOME: home },
        encoding: "utf8",
        timeout: 15000,
      }).stdout
    );
  t.after(async () => {
    run("shutdown");
    await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });
  const spec = {
    command: process.execPath,
    args: ["-e", "process.stdout.write('\\x1b]52;c;ZGVtbw==\\x07READY');process.stdin.resume()"],
  };
  const result = run("launch", "--json", JSON.stringify(spec), "--clipboard", "off");
  assert.equal(result.ok, true);
  const { id } = result.data;
  assert.ok(run("wait", id, "--text", "READY").ok);
  assert.equal(run("clipboard", "--json", JSON.stringify({ id })).data.content, "");
  for (const policy of ["read-write", "invalid"]) {
    const failed = run("launch", "--json", JSON.stringify({ ...spec, clipboard: "off" }), "--clipboard", policy);
    assert.equal(failed.error?.code, "INVALID_ARGUMENT");
  }
});
