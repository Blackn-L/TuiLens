import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const temporary = await mkdtemp(join(tmpdir(), "tuilens-clean-install-"));
const consumer = join(temporary, "consumer");
const npmCli = process.env.npm_execpath;
const npmEnvironment = { ...process.env };
delete npmEnvironment.npm_config_allow_scripts;
delete npmEnvironment.NPM_CONFIG_ALLOW_SCRIPTS;
const runNpm = (args, options) =>
  npmCli
    ? execFileSync(process.execPath, [npmCli, ...args], { ...options, env: npmEnvironment })
    : execFileSync("npm", args, {
        ...options,
        env: npmEnvironment,
        shell: process.platform === "win32",
      });

try {
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  runNpm(["run", "build"], { cwd: root, stdio: "inherit" });
  const packed = JSON.parse(
    runNpm(["pack", "--json", "--ignore-scripts", "--pack-destination", temporary], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    })
  );
  const entry = Object.values(packed)[0];
  const filename = entry?.filename;
  if (typeof filename !== "string") throw new Error("npm pack did not report a tarball filename");
  const tarball = join(temporary, filename);

  await mkdir(consumer, { recursive: true });
  await writeFile(
    join(consumer, "package.json"),
    JSON.stringify({
      name: "tuilens-clean-install",
      private: true,
      allowScripts: { [`node-pty@${manifest.dependencies["node-pty"]}`]: true },
    })
  );
  runNpm(["install", tarball, "--no-audit", "--no-fund"], {
    cwd: consumer,
    stdio: "inherit",
  });

  const packageDir = join(consumer, "node_modules", "tuilens");
  const packageJson = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8"));
  if (Object.hasOwn(packageJson.dependencies, "@xterm/headless")) {
    throw new Error("Installed tuilens still declares @xterm/headless as a production dependency");
  }
  await access(join(packageDir, "vendor", "ghostty-vt", "ghostty-vt.wasm"));

  // 在消费者目录通过公开入口实例化核心，实际走完安装包内 WASM 的加载、解析与释放。
  const headlessSmoke = String.raw`
    import assert from "node:assert/strict";
    import { createRequire } from "node:module";
    import { sep } from "node:path";
    import { HeadlessTerminalCore, VERSION } from "tuilens";

    const core = new HeadlessTerminalCore({ cols: 8, rows: 2, onData() {} });
    try {
      assert.equal(core.renderer, "headless");
      await core.write("\x1b[1;38;2;18;52;86m界🙂\x1b[0m!");
      const frame = core.snapshot(1, { cells: true });
      assert.equal(frame.lines[0], "界🙂!");
      const row = frame.cells[0];
      assert.deepEqual(row.slice(0, 5).map(({ text, width }) => [text, width]), [
        ["界", 2], ["", 0], ["🙂", 2], ["", 0], ["!", 1],
      ]);
      for (const cell of [row[0], row[2]]) {
        assert.equal(cell.fg, "#123456");
        assert.equal(cell.bold, true);
      }
      assert.equal(row[4].bold, false);
    } finally {
      await core.close();
    }
    assert.throws(() => core.snapshot(2), { code: "ENGINE_CLOSED" });
    const loaded = Object.keys(createRequire(import.meta.url).cache);
    assert.ok(!loaded.some((path) => path.includes(sep + "playwright-core" + sep)), "Headless SDK loaded Playwright");
    process.stdout.write(VERSION);
  `;
  const installedVersion = execFileSync(process.execPath, ["--input-type=module", "--eval", headlessSmoke], {
    cwd: consumer,
    encoding: "utf8",
  });
  if (installedVersion !== packageJson.version) {
    throw new Error(`Installed VERSION ${installedVersion} does not match package.json ${packageJson.version}`);
  }

  // tuilens/testing 子路径必须在干净安装后可运行时导入，且带类型声明。
  const testingExports = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      "import('tuilens/testing').then((module) => process.stdout.write(['withTerminal', 'createTestHarness', 'Terminal'].filter((name) => typeof module[name] !== 'function').join(',')))",
    ],
    { cwd: consumer, encoding: "utf8" }
  );
  if (testingExports.trim()) {
    throw new Error(`tuilens/testing is missing runtime exports: ${testingExports.trim()}`);
  }
  await access(join(packageDir, "dist", "src", "testing", "index.d.ts"));

  const cli = join(packageDir, "dist", "src", "interfaces", "cli.js");
  const printed = execFileSync(process.execPath, [cli, "--version"], { cwd: consumer, encoding: "utf8" }).trim();
  if (printed !== packageJson.version) throw new Error(`CLI --version returned ${printed}`);

  const home = join(temporary, "home");
  await mkdir(home, { recursive: true });
  const doctorOutput = execFileSync(process.execPath, [cli, "doctor"], {
    cwd: consumer,
    encoding: "utf8",
    env: {
      ...process.env,
      TUILENS_HOME: home,
      TUILENS_LANG: "en",
    },
  });
  const doctor = JSON.parse(doctorOutput);
  if (!doctor.ok || !doctor.data?.ok) {
    throw new Error("Clean install doctor reported an error");
  }
  for (const code of ["browser", "pty", "storage"]) {
    const check = doctor.data.checks?.find((item) => item.code === code);
    if (check?.status !== "ok") throw new Error(`Doctor check ${code} did not pass: ${check?.status ?? "missing"}`);
  }
  console.log(`Clean install smoke passed for tuilens ${packageJson.version}.`);
} finally {
  await rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
