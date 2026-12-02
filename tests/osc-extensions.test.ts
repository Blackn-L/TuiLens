import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { SessionInfo } from "../src/core/types.js";
import {
  createHeadlessEngine,
  HeadlessTerminalCore,
  MAX_CLIPBOARD_BYTES,
  MAX_SNAPSHOT_LINKS,
} from "../src/engine/headless-core.js";
import { SessionManager } from "../src/session/manager.js";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../src/interfaces/cli.js", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/terminal.js", import.meta.url));
/**
 * 收到 "COPY" 后由应用侧输出 OSC 52，模拟 TUI 的「按 y 复制」；
 * OSC 52 必须出现在子进程的 stdout 上，不能作为 stdin 输入注入。
 */
const clipboardFixture = [
  "-e",
  String.raw`
process.stdin.setRawMode(true);
process.stdout.write("\x1b[2J\x1b[HTUILENS_READY\r\n");
process.stdin.on("data", (chunk) => {
  if (chunk.toString().includes("COPY")) {
    process.stdout.write("\x1b]52;c;" + Buffer.from("from-pty").toString("base64") + "\x07");
  }
});
process.stdin.resume();
`,
];

function link(uri: string, text: string, id?: string): string {
  const params = id === undefined ? "" : `id=${id}`;
  return `\x1b]8;${params};${uri}\x07${text}\x1b]8;;\x07`;
}

function osc52(selection: string, payload: string): string {
  return `\x1b]52;${selection};${payload}\x07`;
}

function encode(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

async function withCore<T>(
  options: Partial<ConstructorParameters<typeof HeadlessTerminalCore>[0]> & {
    clipboard?: "off" | "write-only" | "read-write";
  },
  fn: (core: HeadlessTerminalCore, replies: string[]) => Promise<T>
): Promise<T> {
  const replies: string[] = [];
  const core = new HeadlessTerminalCore({
    cols: options.cols ?? 40,
    rows: options.rows ?? 5,
    onData: (data) => replies.push(data),
    ...(options.clipboard === undefined ? {} : { clipboard: options.clipboard }),
  });
  try {
    return await fn(core, replies);
  } finally {
    await core.close();
  }
}

test("OSC 8 单行超链接在快照中按连续区间合并", async () => {
  await withCore({}, async (core) => {
    await core.write(`start ${link("https://example.com/a", "docs")} end`);
    const snapshot = core.snapshot(1);
    assert.equal(snapshot.links?.length, 1);
    assert.equal(snapshot.links?.[0]?.uri, "https://example.com/a");
    assert.equal(snapshot.links?.[0]?.text, "docs");
    assert.deepEqual(snapshot.links?.[0]?.region, { x: 6, y: 0, width: 4, height: 1 });
    assert.equal(snapshot.links?.[0]?.id, undefined);
  });
});

test("OSC 8 跨宽字符链接按 cell 宽度累加 region", async () => {
  await withCore({}, async (core) => {
    await core.write(link("https://example.com/cjk", "中文🚀"));
    const snapshot = core.snapshot(1);
    assert.equal(snapshot.links?.length, 1);
    assert.equal(snapshot.links?.[0]?.text, "中文🚀");
    assert.equal(snapshot.links?.[0]?.region.width, 6, "两个 CJK 各 2 列 + 火箭 2 列");
    assert.equal(snapshot.links?.[0]?.region.x, 0);
  });
});

test("OSC 8 id 参数被保留，空 URI 关闭链接且不产生空链接", async () => {
  await withCore({}, async (core) => {
    await core.write(link("https://example.com/id", "label", "ref-1"));
    await core.write("\x1b]8;;\x07");
    const snapshot = core.snapshot(1);
    assert.equal(snapshot.links?.length, 1);
    assert.equal(snapshot.links?.[0]?.id, "ref-1");
    assert.equal(snapshot.links?.[0]?.text, "label");
  });
});

test("OSC 8 id 支持冒号分段的多参数格式", async () => {
  await withCore({}, async (core) => {
    // 协议允许 id 出现在任意冒号段；xterm 以 ':' 切分 params。
    await core.write("\x1b]8;foo=bar:id=ref-2;https://example.com/colon\x07label\x1b]8;;\x07");
    const snapshot = core.snapshot(1);
    assert.equal(snapshot.links?.length, 1);
    assert.equal(snapshot.links?.[0]?.id, "ref-2");
    assert.equal(snapshot.links?.[0]?.uri, "https://example.com/colon");
  });
});

test("OSC 8 跨越多行的同一链接不被截断", async () => {
  await withCore({ cols: 10, rows: 30 }, async (core) => {
    // 10 列终端，25 行共 250 个字符格属于同一个链接；旧守卫按单元格计数会在约 20 行处截断。
    await core.write("\x1b[2J\x1b[H\x1b]8;;https://example.com/long\x07");
    for (let row = 0; row < 25; row += 1) await core.write("0123456789");
    await core.write("\x1b]8;;\x07");
    const links = core.snapshot(1).links ?? [];
    assert.equal(links.length, 25, "每行一个连续区间");
    assert.ok(links.every((item) => item.uri === "https://example.com/long"));
    assert.equal(links.at(-1)?.region.y, 24, "最后一行仍属于该链接");
  });
});

test("OSC 8 含空格的链接文本保持为一条完整链接", async () => {
  await withCore({ cols: 40, rows: 5 }, async (core) => {
    await core.write("\x1b[2J\x1b[H\x1b]8;;https://example.com/open\x07Open Docs\x1b]8;;\x07");
    await core.write(" plain \x1b]8;;https://example.com/report\x07View  Report\x1b]8;;\x07");
    const links = core.snapshot(1).links ?? [];
    assert.equal(links.length, 2, "含空格的链接不能被切碎");
    assert.equal(links[0]?.text, "Open Docs");
    assert.equal(links[0]?.region.x, 0);
    assert.equal(links[0]?.region.width, 9, "Open Docs 共 9 格");
    assert.equal(links[1]?.text, "View  Report", "连续空格按原样保留");
    assert.equal(links[1]?.region.x, 16, "region 起点跳过前导空格后的真实文字");
    assert.equal(links[1]?.region.width, 12);
  });
});

test("OSC 8 全角空格属于链接文本，裁剪只针对 ASCII 空格", async () => {
  await withCore({ cols: 40, rows: 5 }, async (core) => {
    // U+3000 宽度为 2；不能被 trim 掉，也不能按 1 格扣减宽度。
    await core.write("\x1b[2J\x1b[H\x1b]8;;https://example.com/ideo\x07A\u3000B\x1b]8;;\x07");
    const links = core.snapshot(1).links ?? [];
    assert.equal(links.length, 1);
    assert.equal(links[0]?.text, "A\u3000B");
    assert.equal(links[0]?.region.x, 0);
    assert.equal(links[0]?.region.width, 4, "A(1) + U+3000(2) + B(1)");
  });
});

test("OSC 52 Base64 长度余 1 被拒绝，UTF-8 截断落在字符边界", async () => {
  await withCore({ clipboard: "write-only" }, async (core) => {
    // "A" 编码为 QQ==，去掉 padding 是 QQ（余 2）；"AB" → Qui（余 3）；余 1 无法由编码器产生。
    await core.write("\x1b]52;c;Q\x07");
    assert.equal(core.clipboardState("c").content, "", "余 1 的 Base64 必须被拒绝");
    // 直接写入超过 256 KiB 的多字节文本：截断后不得留下半截 UTF-8 序列。
    const huge = "中".repeat(MAX_CLIPBOARD_BYTES / 3 + 100);
    const state = core.setClipboardState(huge);
    assert.equal(state.truncated, true);
    const bytes = Buffer.from(state.content, "utf8");
    assert.ok(bytes.length <= MAX_CLIPBOARD_BYTES);
    assert.equal(state.content.endsWith("中"), true, "应在完整字符边界截断");
    assert.equal(state.content.includes("\uFFFD"), false, "不得出现替换字符");
  });
});

test("OSC 8 全空白跨度被丢弃，单元格总量受预算约束", async () => {
  await withCore({ cols: 500, rows: 250 }, async (core) => {
    // 攻击形态：在 (1,1) 开链接、跳到 (250,500) 再关闭，跨度 12.5 万格但无任何可见文本。
    // 重复 2048 次若全部记录会堆积 2.56 亿元素；全空白 span 必须在 finalize 时丢弃。
    for (let round = 0; round < 2048; round += 1) {
      await core.write("\x1b[1;1H\x1b]8;;https://example.com/blank\x07\x1b[250;500H\x1b]8;;\x07");
    }
    const started = performance.now();
    const snapshot = core.snapshot(1);
    const elapsed = performance.now() - started;
    assert.equal(snapshot.links, undefined, "全空白跨度不得产出链接");
    assert.ok(elapsed < 2000, `snapshot 不应空转，实际 ${elapsed.toFixed(0)} ms`);
    // 有文本的链接仍正常工作，预算淘汰只针对 FIFO 旧 span。
    await core.write("\x1b[2J\x1b[H" + link("https://example.com/after", "AFTER"));
    assert.equal(core.snapshot(2).links?.[0]?.text, "AFTER");
  });
});

test("OSC 8 单个 span 的单元格数受 MAX_LINK_CELLS 约束", async () => {
  await withCore({ cols: 200, rows: 50 }, async (core) => {
    // 200 列 × 30 行 = 6000 格，超过单 span 4096 上限；span 应在 4096 格附近截断而非无限记录。
    await core.write("\x1b[2J\x1b[H\x1b]8;;https://example.com/huge\x07");
    for (let row = 0; row < 30; row += 1) await core.write("x".repeat(200));
    await core.write("\x1b]8;;\x07");
    const links = core.snapshot(1).links ?? [];
    assert.ok(links.length >= 20, "至少前 20 行仍在 span 内");
    assert.ok(links.length < 30, "span 应在 4096 格处截断，不覆盖全部 30 行");
    // 截断处之后的行不再属于链接，不会把剩余 1900 格也空转出来。
    assert.ok(links.at(-1)!.region.y < 21);
  });
});

test("OSC 8 超过 300 字符的跨行链接按行守卫，不被 256 字符截断", async () => {
  await withCore({ cols: 20, rows: 30 }, async (core) => {
    // 20 列 × 20 行 = 400 格，远超 MAX_LINK_LINES 按单元格误判时的 256 格上限。
    await core.write("\x1b[2J\x1b[H\x1b]8;;https://example.com/very-long\x07");
    for (let row = 0; row < 20; row += 1) await core.write("0123456789".repeat(2));
    await core.write("\x1b]8;;\x07");
    const links = core.snapshot(1).links ?? [];
    assert.equal(links.length, 20, "每一行都应属于该链接");
    assert.equal(links.at(-1)?.region.y, 19, "最后一行（第 400 格）仍属于该链接");
    assert.ok(links.every((item) => item.region.width === 20));
  });
});

test("OSC 8 内容覆写后链接失效", async () => {
  await withCore({}, async (core) => {
    await core.write(link("https://example.com/overwrite", "OPEN"));
    assert.equal(core.snapshot(1).links?.length, 1);
    await core.write("\x1b[1;1HXXXX");
    assert.equal(core.snapshot(2).links, undefined, "被覆写的单元格不再属于链接");
  });
});

test("OSC 8 链接按 normal/alternate 缓冲区隔离，切换时整体作废", async () => {
  await withCore({ cols: 40, rows: 5 }, async (core) => {
    await core.write("\x1b[2J\x1b[H" + link("https://example.com/normal", "NORMAL"));
    assert.equal(core.snapshot(1).links?.[0]?.text, "NORMAL");
    // 进入备用屏：同样的第 1 行不再属于 normal 的链接。
    await core.write("\x1b[?1049h\x1b[2J\x1b[HXXXX");
    assert.equal(core.snapshot(2).links, undefined, "备用屏不应看到 normal 缓冲区的链接");
    await core.write("\x1b[1;1H" + link("https://example.com/alt", "ALT"));
    assert.equal(core.snapshot(3).links?.[0]?.text, "ALT");
    // 回到 normal：alternate 的链接作废，normal 的内容仍在但链接已随切换清空。
    await core.write("\x1b[?1049l");
    const links = core.snapshot(4).links ?? [];
    assert.ok(!links.some((item) => item.uri.includes("/alt")), "alternate 链接不得泄漏到 normal");
  });
});

test("OSC 52 非法 selection 被拒绝且不进入应答，空载荷清空槽位", async () => {
  await withCore({ clipboard: "read-write" }, async (core, replies) => {
    // 带控制字符/分号的选择符不能写入，也不能被拼进 read-write 应答。
    await core.write(`\x1b]52;evil;${encode("injected")}\x07`);
    await core.write("\x1b]52;evil;?");
    assert.equal((await Promise.resolve(core.clipboardState("c"))).content, "", "非法 selection 不得写入 c 槽");
    assert.ok(!replies.some((data) => data.includes("evil")), "非法 selection 不得出现在应答中");
    // 含控制字符的选择符同样拒绝，不得进入 OSC 回包。
    await core.write(`\x1b]52;c\tx;${encode("ctrl")}\x07`);
    assert.equal(core.clipboardState("c").content, "");
    // 合法选择符写入后，空载荷是协议定义的清空。
    await core.write(osc52("p", encode("primary")));
    assert.equal(core.clipboardState("p").content, "primary");
    await core.write("\x1b]52;p;\x07");
    assert.equal(core.clipboardState("p").content, "", "空载荷应清空槽位");
    // 带空格的选择符：协议层 trim 后按合法键写入，与 clipboardState 查询键一致。
    await core.write(`\x1b]52; s ;${encode("select")}\x07`);
    assert.equal(core.clipboardState("s").content, "select");
  });
});

test("OSC 8 清屏后链接失效", async () => {
  await withCore({}, async (core) => {
    await core.write(link("https://example.com/clear", "GONE"));
    await core.write("\x1b[2J\x1b[H");
    assert.equal(core.snapshot(1).links, undefined);
  });
});

test("OSC 8 快照最多保留 512 条链接", async () => {
  await withCore({ cols: 200, rows: 30 }, async (core) => {
    let data = "";
    for (let index = 0; index < 600; index += 1) {
      data += `${index.toString().padStart(3, "0")}${link(`https://example.com/${index}`, "x")}`;
      if (index % 20 === 19) data += "\r\n";
    }
    await core.write(data);
    const links = core.snapshot(1).links ?? [];
    assert.equal(links.length, MAX_SNAPSHOT_LINKS);
    assert.equal(new Set(links.map((item) => item.uri)).size, MAX_SNAPSHOT_LINKS);
  });
});

test("OSC 8 超过 2048 条后按条数淘汰时同步扣减单元格预算", async () => {
  await withCore({ cols: 200, rows: 60 }, async (core) => {
    // 2100 条 32 字符链接：条数超过 MAX_TRACKED_LINKS=2048 触发按条淘汰；
    // 2100 × 32 = 67200 格也超过 MAX_TRACKED_LINK_CELLS=65536，使单元格预算同时生效。
    // 若按条淘汰时不扣减 trackedLinkCells，计数器只增不减会误判超预算，把仍在视口内的尾部链接也淘汰掉。
    let data = "";
    for (let index = 0; index < 2100; index += 1) {
      data += link(`https://example.com/n${index}`, "x".repeat(32));
      if (index % 5 === 4) data += "\r\n";
    }
    await core.write(data);
    const links = core.snapshot(1).links ?? [];
    // 视口 60 行每行 5 条 = 300 条；最后一条必须保留，且保留下来的不应包含按条淘汰掉的旧链接。
    const uris = links.map((item) => item.uri);
    assert.ok(uris.length > 0, "应有链接保留");
    const numbers = uris.map((uri) => Number(/\/n(\d+)$/u.exec(uri)![1]));
    assert.equal(Math.max(...numbers), 2099, "最后一条链接必须保留");
    assert.ok(Math.min(...numbers) >= 52, `不应保留已淘汰的旧链接，实际最小 ${Math.min(...numbers)}`);
    // 若计数器未扣减，误判超预算后会额外 FIFO 淘汰 ~50 条，视口内链接数会明显少于此值。
    assert.ok(uris.length >= 250, `视口内应保留约 300 条链接，实际 ${uris.length}`);
  });
});

test("OSC 8 超长 URI 与 id 被安全丢弃而不崩溃", async () => {
  await withCore({}, async (core) => {
    const longUri = `https://example.com/${"a".repeat(2100)}`;
    await core.write(`before ${link(longUri, "LONG")} after ${link("https://example.com/ok", "ok", "i".repeat(200))}`);
    const snapshot = core.snapshot(1);
    assert.equal(snapshot.links?.length, 1);
    assert.equal(snapshot.links?.[0]?.uri, "https://example.com/ok");
    assert.equal(snapshot.links?.[0]?.id, undefined, "超长 id 被忽略但链接保留");
  });
});

test("OSC 52 off 策略忽略写入与查询", async () => {
  await withCore({ clipboard: "off" }, async (core, replies) => {
    await core.write(osc52("c", encode("SECRET")));
    assert.equal(core.clipboardState().content, "");
    await core.write(osc52("c", "?"));
    assert.deepEqual(replies, []);
    assert.equal(core.clipboardCounters().clipboardWrites, 0);
  });
});

test("OSC 52 write-only 接受写入但不应答查询", async () => {
  await withCore({ clipboard: "write-only" }, async (core, replies) => {
    await core.write(osc52("c", encode("copied text")));
    assert.equal(core.clipboardState().content, "copied text");
    assert.equal(core.clipboardState().selection, "c");
    assert.match(core.clipboardState().updatedAt, /^\d{4}-/u);
    await core.write(osc52("c", "?"));
    assert.deepEqual(replies, [], "write-only 不得回写应答");
    assert.equal(core.clipboardCounters().clipboardQueries, 1);
  });
});

test("OSC 52 read-write 用 Base64 回应查询", async () => {
  await withCore({ clipboard: "read-write" }, async (core, replies) => {
    await core.write(osc52("p", encode("primary?")));
    await core.write(osc52("p", "?"));
    assert.equal(replies.length, 1);
    assert.equal(replies[0], osc52("p", encode("primary?")));
    assert.equal(core.clipboardState("p").content, "primary?");
  });
});

test("OSC 52 read-write 查询空槽时不回应", async () => {
  await withCore({ clipboard: "read-write" }, async (core, replies) => {
    await core.write(osc52("c", "?"));
    assert.deepEqual(replies, []);
  });
});

test("OSC 52 非法 Base64 与超限写入被静默丢弃并计数", async () => {
  await withCore({ clipboard: "write-only" }, async (core) => {
    await core.write(osc52("c", "not*valid*base64!"));
    assert.equal(core.clipboardState().content, "");
    assert.equal(core.clipboardCounters().clipboardRejected, 1);
    const oversized = encode("x".repeat(MAX_CLIPBOARD_BYTES + 1));
    await core.write(osc52("c", oversized));
    assert.equal(core.clipboardState().content, "");
    assert.equal(core.clipboardCounters().clipboardRejected, 2);
    assert.equal(core.clipboardCounters().clipboardWrites, 0);
  });
});

test("OSC 52 恰好 256 KiB 的写入被接受", async () => {
  await withCore({ clipboard: "write-only" }, async (core) => {
    const payload = "y".repeat(MAX_CLIPBOARD_BYTES);
    await core.write(osc52("c", encode(payload)));
    assert.equal(core.clipboardState().content.length, MAX_CLIPBOARD_BYTES);
    assert.equal(core.clipboardState().truncated, undefined);
  });
});

test("OSC 52 selection 彼此隔离且数量有界", async () => {
  await withCore({ clipboard: "write-only" }, async (core) => {
    for (const selection of ["c", "p", "s", "0", "1", "2", "3", "4"]) {
      await core.write(osc52(selection, encode(`slot-${selection}`)));
    }
    assert.equal(core.clipboardState("p").content, "slot-p");
    assert.equal(core.clipboardState("4").content, "slot-4");
    await core.write(osc52("5", encode("overflow")));
    assert.equal(core.clipboardState("5").content, "");
    assert.equal(core.clipboardCounters().clipboardRejected, 1);
    assert.equal(core.clipboardState("c").content, "slot-c", "已有槽位不被淘汰");
  });
});

test("OSC 52 默认策略为 write-only", async () => {
  await withCore({}, async (core, replies) => {
    await core.write(osc52("c", encode("default")));
    assert.equal(core.clipboardState().content, "default");
    await core.write(osc52("c", "?"));
    assert.deepEqual(replies, []);
  });
});

test("setClipboardState 直接写入并截断超限文本，off 策略下拒绝", async () => {
  await withCore({ clipboard: "write-only" }, async (core) => {
    const state = core.setClipboardState("pasted 中文");
    assert.equal(state.content, "pasted 中文");
    assert.equal(core.clipboardState().content, "pasted 中文");
    const truncated = core.setClipboardState("z".repeat(MAX_CLIPBOARD_BYTES + 10));
    assert.equal(truncated.truncated, true);
    assert.equal(truncated.content.length, MAX_CLIPBOARD_BYTES);
  });
  await withCore({ clipboard: "off" }, async (core) => {
    const state = core.setClipboardState("denied");
    assert.equal(state.content, "");
    assert.equal(core.clipboardCounters().clipboardRejected, 1);
  });
});

test("createHeadlessEngine 暴露虚拟剪贴板接口且不触碰文件", async () => {
  const engine = await createHeadlessEngine({ cols: 10, rows: 3, onData() {}, clipboard: "read-write" });
  try {
    await engine.write(osc52("c", encode("via-engine")));
    assert.equal((await engine.clipboardState?.())?.content, "via-engine");
    assert.equal((await engine.setClipboardState?.("direct"))?.content, "direct");
  } finally {
    await engine.close();
  }
});

async function withManager<T>(
  options: { artifactDir: string; clipboard?: "off" | "write-only" | "read-write" },
  fn: (manager: SessionManager) => Promise<T>
): Promise<T> {
  const manager = new SessionManager({ artifactDir: options.artifactDir });
  try {
    return await fn(manager);
  } finally {
    await manager.closeAll();
  }
}

test("SessionManager 把 clipboard 策略透传给引擎并提供读写接口", { timeout: 60000 }, async () => {
  const artifactDir = await mkdtemp(join(tmpdir(), "tuilens-osc-"));
  try {
    await withManager({ artifactDir, clipboard: "read-write" }, async (manager) => {
      const session = await manager.launch({
        command: process.execPath,
        args: clipboardFixture,
        cols: 40,
        rows: 8,
        clipboard: "read-write",
      });
      try {
        await manager.wait(session.id, { conditions: [{ kind: "text", text: "TUILENS_READY" }] });
        await manager.input(session.id, { type: "text", text: "COPY" });
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline && (await manager.clipboard(session.id)).content !== "from-pty") {
          await sleep(50);
        }
        assert.equal((await manager.clipboard(session.id)).content, "from-pty");
        const set = await manager.setClipboard(session.id, "injected");
        assert.equal(set.content, "injected");
        assert.equal((await manager.clipboard(session.id, "c")).content, "injected");
      } finally {
        await manager.close(session.id);
      }
    });
  } finally {
    await rm(artifactDir, { recursive: true, force: true });
  }
});

test("SessionManager off 策略下 clipboard 始终为空", { timeout: 60000 }, async () => {
  const artifactDir = await mkdtemp(join(tmpdir(), "tuilens-osc-"));
  try {
    await withManager({ artifactDir, clipboard: "off" }, async (manager) => {
      const session = await manager.launch({
        command: process.execPath,
        args: clipboardFixture,
        cols: 40,
        rows: 8,
        clipboard: "off",
      });
      try {
        await manager.wait(session.id, { conditions: [{ kind: "text", text: "TUILENS_READY" }] });
        await manager.input(session.id, { type: "text", text: "COPY" });
        await sleep(300);
        assert.equal((await manager.clipboard(session.id)).content, "");
        assert.equal((await manager.setClipboard(session.id, "blocked-too")).content, "");
      } finally {
        await manager.close(session.id);
      }
    });
  } finally {
    await rm(artifactDir, { recursive: true, force: true });
  }
});

test("CLI launch --clipboard 透传策略", { timeout: 60000 }, async () => {
  const artifactDir = await mkdtemp(join(tmpdir(), "tuilens-osc-"));
  const env = Object.fromEntries(
    Object.entries({ ...process.env, TUILENS_HOME: artifactDir, TUILENS_LANG: "en" }).filter(
      (item): item is [string, string] => item[1] !== undefined
    )
  );
  try {
    const { stdout } = await run(
      process.execPath,
      [
        cli,
        "launch",
        "--clipboard",
        "read-write",
        "--json",
        JSON.stringify({ command: process.execPath, args: [fixture], cols: 40, rows: 8 }),
      ],
      { env }
    );
    const result = JSON.parse(stdout);
    assert.equal(result.ok, true, result.error?.message);
    const session = result.data as SessionInfo;
    const list = JSON.parse((await run(process.execPath, [cli, "list"], { env })).stdout);
    assert.ok(list.data.some((item: SessionInfo) => item.id === session.id));
    await run(process.execPath, [cli, "close", session.id], { env });
  } finally {
    // daemon 在 TUILENS_HOME 内持有文件锁；先关闭服务再删目录。
    await run(process.execPath, [cli, "shutdown"], { env }).catch(() => undefined);
    await rm(artifactDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
  }
});

async function mcpReadText(client: Client, uri: string): Promise<string> {
  const result = await client.readResource({ uri });
  const [content] = result.contents;
  assert.ok(content && "text" in content, uri);
  assert.equal(content.mimeType, "text/plain");
  return content.text!;
}

test("MCP clipboard 资源可读且受会话归属隔离保护", { timeout: 90000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), "tuilens-osc-mcp-"));
  const env = Object.fromEntries(
    Object.entries({ ...process.env, TUILENS_HOME: home, TUILENS_LANG: "en" }).filter(
      (item): item is [string, string] => item[1] !== undefined
    )
  );
  const owner = new Client({ name: "owner", version: "1" });
  const recipient = new Client({ name: "recipient", version: "1" });
  const launch = {
    command: process.execPath,
    args: clipboardFixture,
    cols: 40,
    rows: 8,
    clipboard: "write-only" as const,
  };
  async function mcpCall<T>(client: Client, method: string, params: Record<string, unknown>): Promise<T> {
    const result = await client.callTool({ name: `terminal_${method}`, arguments: params });
    const [content] = result.content as { type: string; text?: string }[];
    const data = JSON.parse(content!.text!);
    if (result.isError) throw new Error(`${method}: ${JSON.stringify(data)}`);
    return data as T;
  }
  try {
    for (const client of [owner, recipient]) {
      await client.connect(
        new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], env, stderr: "pipe" })
      );
    }
    const session = await mcpCall<SessionInfo>(owner, "launch", launch);
    await mcpCall(owner, "wait", { id: session.id, conditions: [{ kind: "text", text: "TUILENS_READY" }] });
    await mcpCall(owner, "input", { id: session.id, action: { type: "text", text: "COPY" } });
    const resources = await owner.listResourceTemplates();
    assert.ok(
      resources.resourceTemplates.some((item) => item.uriTemplate === "tuilens://sessions/{id}/clipboard"),
      "clipboard resource template must be listed"
    );
    const deadline = Date.now() + 5000;
    let text = "";
    while (Date.now() < deadline) {
      text = await mcpReadText(owner, `tuilens://sessions/${session.id}/clipboard`);
      if (text === "from-pty") break;
      await sleep(50);
    }
    assert.equal(text, "from-pty");
    const listed = await owner.listResources();
    assert.ok(
      listed.resources.some((item) => item.uri === `tuilens://sessions/${session.id}/clipboard`),
      "owner must see its own clipboard resource"
    );
    const recipientResources = await recipient.listResources();
    assert.ok(!recipientResources.resources.some((item) => item.uri.startsWith(`tuilens://sessions/${session.id}/`)));
    await assert.rejects(
      recipient.readResource({ uri: `tuilens://sessions/${session.id}/clipboard` }),
      /SESSION_NOT_OWNED|not authorized|未获授权/u
    );
    await mcpCall(owner, "close", { id: session.id });
  } finally {
    await owner.close();
    await recipient.close();
    await run(process.execPath, [cli, "shutdown"], { env }).catch(() => undefined);
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
  }
});
