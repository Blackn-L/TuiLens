import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { parseOscColorIndex, parseTerminalColor } from "../src/core/terminal-color.js";
import type { SnapshotDiff, StyleRun, StyleTheme, TerminalSnapshot } from "../src/core/types.js";
import { HeadlessTerminalCore } from "../src/engine/headless-core.js";
import { createHeadlessEngine, SessionManager } from "../src/index.js";

const DEFAULT_THEME: StyleTheme = { foreground: "#d4d4d4", background: "#101114" };
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

function createCore(t: TestContext, cols = 24, rows = 3): HeadlessTerminalCore {
  const core = new HeadlessTerminalCore({ cols, rows, onData() {} });
  t.after(() => core.close());
  return core;
}

/** 写入一行按调色板索引着色的单宽 ASCII 字符，再读取字符格有效前景色与样式摘要。 */
async function snapshotSlots(
  core: HeadlessTerminalCore,
  slots: readonly number[],
  frameId: number
): Promise<{ snapshot: TerminalSnapshot; colors: string[] }> {
  assert.ok(slots.length <= LETTERS.length);
  const painted = slots.map((slot, index) => `\x1b[38;5;${slot}m${LETTERS[index]}`).join("");
  await core.write(`\x1b[0m\x1b[2J\x1b[H${painted}\x1b[0m`);
  const snapshot = core.snapshot(frameId, { styles: true });
  return { snapshot, colors: slots.map((_, index) => snapshot.cells[0]![index]!.fg) };
}

function assertStyledSlots(snapshot: TerminalSnapshot, colors: readonly string[]): void {
  assert.equal(snapshot.styles?.length, colors.length);
  colors.forEach((color, index) => {
    assert.deepEqual(snapshot.styles![index], {
      y: 0,
      x: index,
      width: 1,
      text: LETTERS[index],
      fg: color,
    });
  });
}

/** 清屏后写一个默认色的加粗 X，用文字格、主题、主背景基线与 styles 摘要共同核对当前前景/背景跟踪值。 */
async function checkDefaultColors(
  core: HeadlessTerminalCore,
  frameId: number,
  foreground: string,
  background: string
): Promise<void> {
  await core.write("\x1b[0m\x1b[2J\x1b[H\x1b[1mX\x1b[0m");
  const snapshot = core.snapshot(frameId, { styles: true });
  assert.deepEqual(snapshot.theme, { foreground, background });
  assert.equal(snapshot.baselineBackground, background);
  const cell = snapshot.cells[0]![0]!;
  assert.equal(cell.text, "X");
  assert.equal(cell.fg, foreground);
  assert.equal(cell.bg, background);
  assert.deepEqual(snapshot.styles, [{ y: 0, x: 0, width: 1, text: "X", bold: true }]);
}

test("parseTerminalColor：与 xterm 6 对齐的 # 与 rgb: 颜色格式及拒绝表", () => {
  const valid: [string, string][] = [
    // #RGB：4 位/通道左移 4（#abc → #a0b0c0），不是重复 nibble。
    ["#abc", "#a0b0c0"],
    ["#ABC", "#a0b0c0"],
    ["#fff", "#f0f0f0"],
    ["#000", "#000000"],
    ["#f0a", "#f000a0"],
    // #RRGGBB。
    ["#abcdef", "#abcdef"],
    ["#ABCDEF", "#abcdef"],
    ["#123456", "#123456"],
    // #RRRGGGBBB：每通道 12 位截断高 8 位。
    ["#123456789", "#124578"],
    ["#abcdef123", "#abde12"],
    // #RRRRGGGGBBBB：每通道 16 位截断高 8 位。
    ["#123456789abc", "#12569a"],
    ["#123456789ABC", "#12569a"],
    ["#ffff00008000", "#ff0080"],
    // rgb:r/g/b：三通道等宽 1–4 位，按 15/255/4095/65535 归一化后四舍五入。
    ["rgb:f/0/8", "#ff0088"],
    ["rgb:F/F/0", "#ffff00"],
    ["rgb:0/1/2", "#001122"],
    ["rgb:1/2/3", "#112233"],
    ["rgb:ff/00/80", "#ff0080"],
    ["rgb:00/80/ff", "#0080ff"],
    ["rgb:12/34/56", "#123456"],
    ["rgb:fff/000/800", "#ff0080"],
    ["rgb:123/456/789", "#124578"],
    ["rgb:ffff/0000/8000", "#ff0080"],
    ["rgb:1234/5678/9abc", "#12569a"],
    ["RGB:FFFF/0000/8000", "#ff0080"],
  ];
  for (const [input, expected] of valid) {
    assert.equal(parseTerminalColor(input), expected, input);
  }

  const invalid = [
    "",
    "?",
    "red",
    "#",
    "#ab",
    "#abcd",
    "#12345",
    "#1234567",
    "#12345678",
    "#1234567890",
    "#12345678901",
    "#1234567890123",
    "#xyz",
    "#123g56",
    " #fff",
    "#fff ",
    "rgb:",
    "rgb://",
    "rgb:1/2",
    "rgb:1/2/3/4",
    "rgb:/1/2",
    "rgb:1//2",
    "rgb:f/ff/fff",
    "rgb:ff/f/ff",
    "rgb:ff/ff/f",
    "rgb:12/3456/78",
    "rgb:fffff/0000/0000",
    "rgb:12345/12345/12345",
    "rgb:g/0/0",
    "rgb:0x1/0x2/0x3",
    "rgb:f /0/0",
    "rgb:f/0/0 ",
    "rgb :f/0/0",
  ];
  for (const input of invalid) {
    assert.equal(parseTerminalColor(input), undefined, input);
  }
});

test("parseOscColorIndex：仅纯 ASCII 数字 0–255", () => {
  const valid: [string, number][] = [
    ["0", 0],
    ["1", 1],
    ["16", 16],
    ["0016", 16],
    ["196", 196],
    ["255", 255],
    ["000255", 255],
  ];
  for (const [input, expected] of valid) {
    assert.equal(parseOscColorIndex(input), expected, input);
  }
  const invalid = [
    "",
    " ",
    " 16",
    "16 ",
    "+16",
    "-1",
    "196.0",
    "196.5",
    "0x10",
    "1e2",
    "0b10",
    "0o10",
    "abc",
    "?",
    "256",
    "999",
    "999999999999999999999999999999",
    "¹",
    "１",
  ];
  for (const input of invalid) {
    assert.equal(parseOscColorIndex(input), undefined, input);
  }
});

test("headless OSC 4：所有受支持格式写入调色板，查询/非法索引/非法颜色不改槽且不错位", async (t) => {
  const core = createCore(t, 24, 3);
  // 成对解析：非法索引或非法颜色只影响自己这一对，后续合法对继续生效。
  const data = [
    "196",
    "#224466", // 扩展槽 196 → #224466
    "1",
    "rgb:f/0/8", // → #ff0088
    "4",
    "?", // 查询：保持默认 #0000ee
    "5",
    "bogus", // 非法颜色：保持默认 #cd00cd
    "6",
    "rgb:f/ff/fff", // 混合位宽：拒绝，保持默认 #00cdcd
    "7",
    "#12345", // 非法长度：保持默认 #e5e5e5
    "8",
    "#123456789abc", // 16 位/通道 → #12569a
    "9",
    "#abc", // 4 位/通道 → #a0b0c0
    "10",
    "#123456789", // 12 位/通道 → #124578
    "11",
    "#ABCDEF", // → #abcdef
    "12",
    "rgb:12/34/56", // → #123456
    "13",
    "rgb:1234/5678/9abc", // → #12569a
    "14",
    "RGB:F/F/F", // → #ffffff
    "15",
    "rgb:0000/8000/ffff", // → #0080ff
    "2",
    "rgb:1/2/3", // → #112233
    "3",
    "rgb:123/456/789", // → #124578
    "0",
    "#fedcba", // → #fedcba
    "17",
    "rgb:ff/f/f", // 混合位宽：拒绝，保持默认 #00005f
  ].join(";");
  await core.write(`\x1b]4;${data}\x07`);
  const slots = [196, 1, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 2, 3, 0, 17];
  const expected = [
    "#224466",
    "#ff0088",
    "#0000ee",
    "#cd00cd",
    "#00cdcd",
    "#e5e5e5",
    "#12569a",
    "#a0b0c0",
    "#124578",
    "#abcdef",
    "#123456",
    "#12569a",
    "#ffffff",
    "#0080ff",
    "#112233",
    "#124578",
    "#fedcba",
    "#00005f",
  ];
  const first = await snapshotSlots(core, slots, 1);
  assert.deepEqual(first.colors, expected);
  // styles 摘要也使用更新后的调色板实际颜色。
  assertStyledSlots(first.snapshot, expected);

  // 非法索引携带的颜色不得写入任何槽；旧实现 Number("")/Number("0x10")/Number("1e2") 等会误改槽位。
  const customSlots = [0, 2, 8, 16, 100, 196, 197, 232];
  const customColors = ["#abcdef", "#123456", "#234567", "#345678", "#456789", "#56789a", "#6789ab", "#789abc"];
  await core.write(`\x1b]4;${customSlots.map((slot, index) => `${slot};${customColors[index]}`).join(";")}\x07`);
  const before = await snapshotSlots(core, customSlots, 2);
  assert.deepEqual(before.colors, customColors);

  const invalidIndexes = [
    "",
    " ",
    " 16",
    "16 ",
    "196.0",
    "197.0",
    "1e2",
    "0x10",
    "0b10",
    "0o10",
    "+16",
    "-16",
    "256",
    "999",
    "999999999999999999999999999999",
    "abc",
    "?",
    "16px",
  ];
  await core.write(`\x1b]4;${invalidIndexes.map((raw) => `${raw};#ffffff`).join(";")}\x07`);
  const after = await snapshotSlots(core, customSlots, 3);
  assert.deepEqual(after.colors, customColors);
  assert.deepEqual(after.snapshot.styles, before.snapshot.styles);

  // 前导零仍按 xterm parseInt 语义指向同一槽；合法多对继续成对生效。
  await core.write("\x1b]4;0016;#fedcba;0;?\x07");
  const leadingZero = await snapshotSlots(core, [16, 0], 4);
  assert.deepEqual(leadingZero.colors, ["#fedcba", "#abcdef"]);
  assert.deepEqual(leadingZero.snapshot.styles, [
    { y: 0, x: 0, width: 1, text: "A", fg: "#fedcba" },
    { y: 0, x: 1, width: 1, text: "B", fg: "#abcdef" },
  ] satisfies StyleRun[]);
});

test("headless OSC 10/11：堆叠槽从各自起点生效，查询/非法槽不移动槽位，110/111 复位默认", async (t) => {
  const core = createCore(t, 12, 3);
  let frame = 0;
  const nextFrame = (): number => {
    frame += 1;
    return frame;
  };
  const expectColors = (foreground: string, background: string): Promise<void> =>
    checkDefaultColors(core, nextFrame(), foreground, background);

  await expectColors(DEFAULT_THEME.foreground, DEFAULT_THEME.background);

  // OSC 10：槽 0 前景、槽 1 背景、槽 2 光标。首槽非法 rgb 不移动槽位，第二槽 #111 仍写背景（4 位/通道 → #101010）。
  await core.write("\x1b]10;rgb:f/ff/fff;#111\x07");
  await expectColors(DEFAULT_THEME.foreground, "#101010");

  // 两槽均合法时同时更新前景与背景；#abc → #a0b0c0。
  await core.write("\x1b]10;#abc;#123456\x07");
  await expectColors("#a0b0c0", "#123456");

  // `?` 只查询所在槽，不改变该槽，也不影响后续槽。
  await core.write("\x1b]10;?;#445566\x07");
  await expectColors("#a0b0c0", "#445566");

  // 槽 0 合法、槽 1 查询保持、槽 2 光标色（#0a0b0c）不得改写前景/背景。
  await core.write("\x1b]10;#010203;?;#0a0b0c\x07");
  await expectColors("#010203", "#445566");

  // 槽 1 非法时保持原背景，槽 2 仍被当作光标槽而不是背景。
  await core.write("\x1b]10;#112233;rgb:f/ff/fff;#0a0b0c\x07");
  await expectColors("#112233", "#445566");

  // OSC 11：从背景起堆叠，只有第一槽写背景；第二槽是光标色，不得改前景或背景。
  await core.write("\x1b]11;#abcdef;#654321\x07");
  await expectColors("#112233", "#abcdef");

  // 非法背景（混合位宽/查询/非法 hex）保持上次背景。
  await core.write("\x1b]11;rgb:f/ff/fff\x07\x1b]11;?\x07\x1b]11;#12345\x07");
  await expectColors("#112233", "#abcdef");

  // 首槽非法时第二槽的光标色不会“顺延”成背景。
  await core.write("\x1b]11;bogus;#654321\x07");
  await expectColors("#112233", "#abcdef");

  await core.write("\x1b]11;#112233;#0a0b0c\x07");
  await expectColors("#112233", "#112233");

  // OSC 110 只复位前景，OSC 111 只复位背景。
  await core.write("\x1b]110\x07");
  await expectColors(DEFAULT_THEME.foreground, "#112233");
  await core.write("\x1b]111\x07");
  await expectColors(DEFAULT_THEME.foreground, DEFAULT_THEME.background);
});

test("headless OSC 104：按参数/裸复位扩展槽到 xterm 默认 256 色板，非法参数忽略", async (t) => {
  const core = createCore(t, 24, 3);
  let frame = 0;
  const nextFrame = (): number => {
    frame += 1;
    return frame;
  };
  const paintCustom = async (colors: Record<number, string>): Promise<void> => {
    const data = Object.entries(colors)
      .map(([slot, color]) => `${slot};${color}`)
      .join(";");
    await core.write(`\x1b]4;${data}\x07`);
  };

  // 单槽复位扩展槽 196：从自定义 #224466 恢复默认 #ff0000；styles 摘要同步为实际新颜色。
  await paintCustom({ 196: "#224466" });
  const custom = await snapshotSlots(core, [196], nextFrame());
  assert.deepEqual(custom.colors, ["#224466"]);
  assertStyledSlots(custom.snapshot, ["#224466"]);
  await core.write("\x1b]104;196\x07");
  const reset196 = await snapshotSlots(core, [196], nextFrame());
  assert.deepEqual(reset196.colors, ["#ff0000"]);
  assertStyledSlots(reset196.snapshot, ["#ff0000"]);

  // 多参数只复位列出的槽：196/201 回默认，1 保持自定义。
  await paintCustom({ 1: "#123456", 196: "#224466", 201: "#224466" });
  await core.write("\x1b]104;196;201\x07");
  const listed = await snapshotSlots(core, [1, 196, 201], nextFrame());
  assert.deepEqual(listed.colors, ["#123456", "#ff0000", "#ff00ff"]);

  // 裸 OSC 104（无 `;`）恢复全部：基础槽、立方色、灰阶都回到不可变默认表。
  const allCustom: Record<number, string> = {
    0: "#224466",
    1: "#224466",
    15: "#224466",
    16: "#224466",
    196: "#224466",
    201: "#224466",
    232: "#224466",
    255: "#224466",
  };
  await paintCustom(allCustom);
  assert.deepEqual((await snapshotSlots(core, [0, 196, 232], nextFrame())).colors, ["#224466", "#224466", "#224466"]);
  await core.write("\x1b]104\x07");
  const bare = await snapshotSlots(core, [0, 1, 15, 16, 196, 201, 232, 255], nextFrame());
  assert.deepEqual(bare.colors, [
    "#000000",
    "#cd0000",
    "#ffffff",
    "#000000",
    "#ff0000",
    "#ff00ff",
    "#080808",
    "#eeeeee",
  ]);

  // `OSC 104;` 解析为空数据，同样恢复全部 256 槽；再次自定义后复位仍得到默认值（默认表未被前次复位污染）。
  await paintCustom({ 0: "#abcdef", 196: "#010203", 232: "#abcdef", 255: "#010203" });
  await core.write("\x1b]104;\x07");
  const semicolon = await snapshotSlots(core, [0, 196, 232, 255], nextFrame());
  assert.deepEqual(semicolon.colors, ["#000000", "#ff0000", "#080808", "#eeeeee"]);

  // `OSC 104;;196`：空段不等于槽 0，只复位 196；槽 0 的自定义色保留。
  await paintCustom({ 0: "#abcdef", 196: "#224466" });
  await core.write("\x1b]104;;196\x07");
  const emptyFirst = await snapshotSlots(core, [0, 196], nextFrame());
  assert.deepEqual(emptyFirst.colors, ["#abcdef", "#ff0000"]);

  // 有参数时仅纯 ASCII 数字 0..255 有效：非法段全部忽略，列出的合法槽（196、201）仍复位。
  const protectedCustom: Record<number, string> = {
    0: "#abcdef",
    2: "#123456",
    8: "#234567",
    16: "#345678",
    100: "#456789",
    197: "#56789a",
    232: "#6789ab",
  };
  await paintCustom({ ...protectedCustom, 196: "#010203", 201: "#010203" });
  const invalidParams = [
    "",
    "abc",
    "201.0",
    "256",
    "-1",
    "197.0",
    "1e2",
    "0x10",
    " 16",
    "+16",
    "0b10",
    "0o10",
    " 232",
    "16px",
    "+201",
    "196.0",
    "999999999999999999999999999999",
  ];
  await core.write(`\x1b]104;;196;${invalidParams.join(";")};201\x07`);
  const protectedSlots = [0, 2, 8, 16, 100, 197, 232, 196, 201];
  const guarded = await snapshotSlots(core, protectedSlots, nextFrame());
  assert.deepEqual(guarded.colors, [
    "#abcdef",
    "#123456",
    "#234567",
    "#345678",
    "#456789",
    "#56789a",
    "#6789ab",
    "#ff0000",
    "#ff00ff",
  ]);
  assertStyledSlots(guarded.snapshot, guarded.colors);
});

test("SessionManager：修改返回的 snapshot.theme 不污染帧历史与后续 diff 的 themeChanged", async (t) => {
  // 纯无头引擎工厂：不启动浏览器；子进程输出初始 BASE，收到 p 写普通新帧，收到 t 才真正改 OSC 10 前景色。
  const script = String.raw`process.stdin.setRawMode(true);process.stdin.resume();process.stdout.write("BASE");process.stdin.on("data",(chunk)=>{for(const ch of chunk.toString()){if(ch==="p")process.stdout.write("\x1b[2J\x1b[HPLAIN");if(ch==="t")process.stdout.write("\x1b]10;#ff8800\x07\x1b[2J\x1b[HORANGE");}});`;
  const artifactDir = await mkdtemp(join(tmpdir(), "tuilens-terminal-colors-"));
  const manager = new SessionManager({
    artifactDir,
    engineFactory: (options) =>
      createHeadlessEngine({ cols: options.cols, rows: options.rows, onData: options.onData }),
  });
  t.after(async () => {
    await manager.closeAll();
    await rm(artifactDir, { recursive: true, force: true, maxRetries: 5 });
  });
  const { id } = await manager.launch({ command: process.execPath, args: ["-e", script], cols: 20, rows: 4 });
  await manager.wait(id, { conditions: [{ kind: "text", text: "BASE" }], timeoutMs: 10_000 });

  const first = await manager.observe(id, { view: "styled" });
  assert.deepEqual(first.snapshot.theme, DEFAULT_THEME);
  const returnedTheme = first.snapshot.theme;
  assert.ok(returnedTheme, "styled 视图应返回主题");
  // 调用方修改公开副本不得穿透到内部帧历史。
  returnedTheme.foreground = "#123456";
  returnedTheme.background = "#654321";
  assert.deepEqual(first.snapshot.theme, { foreground: "#123456", background: "#654321" });

  // 未触碰终端：同一帧到新帧的 diff 必须 unchanged=true，且没有 themeChanged/styles 变化。
  const untouched = await manager.observe(id, { view: "diff", fromFrameId: first.snapshot.frameId });
  assert.ok(untouched.diff);
  assert.equal(untouched.diff.unchanged, true);
  assert.equal("themeChanged" in untouched.diff, false);
  assert.equal("baselineChanged" in untouched.diff, false);
  assert.equal("styleChanges" in untouched.diff, false);
  assert.deepEqual(untouched.diff.changedLines, []);

  // 后续 styled 快照拿到独立副本，主题仍是真实默认值。
  const second = await manager.observe(id, { view: "styled" });
  assert.deepEqual(second.snapshot.theme, DEFAULT_THEME);
  assert.notEqual(second.snapshot.theme, returnedTheme);

  // 之后有新输出（未改主题）：从旧帧 diff 不得因被改写的旧快照伪造 themeChanged。
  await manager.input(id, { type: "text", text: "p" });
  await manager.wait(id, { conditions: [{ kind: "text", text: "PLAIN" }], timeoutMs: 5000 });
  const plain = await manager.observe(id, { view: "diff", fromFrameId: first.snapshot.frameId });
  assert.ok(plain.diff);
  assert.equal(plain.diff.unchanged, false);
  assert.equal("themeChanged" in plain.diff, false);
  assert.ok(plain.diff.changedLines.some((change) => change.after.includes("PLAIN")));

  // 真正的 OSC 10 主题变化：before 必须是原始默认主题，而不是被调用方写入的 #123456/#654321。
  await manager.input(id, { type: "text", text: "t" });
  let themed: SnapshotDiff | undefined;
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const observation = await manager.observe(id, { view: "diff", fromFrameId: first.snapshot.frameId });
    if (observation.diff?.themeChanged?.after.foreground === "#ff8800") {
      themed = observation.diff;
      break;
    }
    await sleep(10);
  }
  assert.ok(themed, "应观察到 OSC 10 前景色变化");
  const expectedThemeChange: { before: StyleTheme; after: StyleTheme } = {
    before: { ...DEFAULT_THEME },
    after: { foreground: "#ff8800", background: DEFAULT_THEME.background },
  };
  assert.deepEqual(themed.themeChanged, expectedThemeChange);

  // diff 输出自带副本：改写本次 themeChanged 不影响再次从同一旧帧比较。
  themed.themeChanged!.before.foreground = "#000000";
  themed.themeChanged!.after.background = "#000000";
  const repeated = await manager.observe(id, { view: "diff", fromFrameId: first.snapshot.frameId });
  assert.deepEqual(repeated.diff?.themeChanged, expectedThemeChange);
});
