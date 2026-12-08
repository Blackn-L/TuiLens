import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { diffSnapshots } from "../src/core/diff.js";
import { TuiLensError } from "../src/core/errors.js";
import { findText, regionFingerprint } from "../src/core/locator.js";
import { createHeadlessEngine, HeadlessTerminalCore } from "../src/engine/headless-core.js";
import { exportRecordingFrames, exportRecordingToCast, exportRecordingToGif } from "../src/recording/export.js";
import { parseRecordingJsonl } from "../src/recording/parser.js";
import { RecordingWriter } from "../src/recording/writer.js";
import { renderRecordingHtmlReport } from "../src/reporting/html-report.js";
import { ManagedSession } from "../src/session/session.js";
import type { PtyHandle } from "../src/session/pty-runtime.js";
import type {
  CursorState,
  EngineFactory,
  SnapshotFrame,
  TerminalCell,
  TerminalEngine,
  TerminalModes,
  TerminalSnapshot,
} from "../src/core/types.js";

/** 确定性 PRNG（mulberry32）：任何失败都可通过固定种子 100% 复现。 */
function createRng(seed: number) {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (min: number, max: number): number => min + Math.floor(next() * (max - min + 1)),
    bool: (prob = 0.5): boolean => next() < prob,
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!,
  };
}

const DEFAULT_MODES: TerminalModes = {
  alternateScreen: false,
  bracketedPaste: false,
  applicationCursorKeys: false,
  mouseTracking: "none",
  mouseEncoding: "sgr",
};

function makeFrame(
  frameId: number,
  cols: number,
  rows: number,
  lines: string[],
  cursorX = 0,
  cursorY = 0,
  modes: TerminalModes = DEFAULT_MODES
): SnapshotFrame {
  return {
    frameId,
    cols,
    rows,
    lines,
    cursor: { x: cursorX, y: cursorY, visible: true, style: "block", blink: false },
    modes,
  };
}

/** 生成高熵伪随机条纹 PNG，确保每帧 GIF LZW 体积足够大以真实触发 maxBytes 回滚分支。 */
function noisyPng(width: number, height: number, seed: number): Buffer {
  const rng = createRng(seed);
  const png = new PNG({ width, height });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = rng.int(0, 255);
    png.data[i + 1] = rng.int(0, 255);
    png.data[i + 2] = rng.int(0, 255);
    png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}

function stubExportEngineFactory(highEntropy = false): EngineFactory {
  return async (options) => {
    let cols = options.cols;
    let rows = options.rows;
    let writes = 0;
    const snap = (frameId: number): TerminalSnapshot => ({
      frameId,
      capturedAt: "now",
      cols,
      rows,
      text: "",
      lines: Array.from({ length: rows }, () => ""),
      cells: [],
      cursor: { x: 0, y: 0, visible: true, style: "block", blink: false },
      modes: DEFAULT_MODES,
    });
    const engine: TerminalEngine = {
      state: async () => snap(writes),
      write: async () => {
        writes += 1;
      },
      resize: async (nextCols, nextRows) => {
        cols = nextCols;
        rows = nextRows;
      },
      snapshot: async (frameId) => snap(frameId),
      screenshot: async () => {
        const width = cols * 8;
        const height = rows * 16;
        if (highEntropy) {
          return { png: noisyPng(width, height, 0x9900 + writes * 17), width, height };
        }
        const png = new PNG({ width, height });
        const r = (writes * 53 + 20) % 240;
        const g = (writes * 97 + 40) % 240;
        const b = (writes * 37 + 60) % 240;
        for (let i = 0; i < png.data.length; i += 4) {
          png.data[i] = r;
          png.data[i + 1] = g;
          png.data[i + 2] = b;
          png.data[i + 3] = 255;
        }
        return { png: PNG.sync.write(png), width, height };
      },
      close: async () => {},
    };
    return engine;
  };
}

test("属性 1：diffSnapshots 在任意缩放、宽字符及全部 TerminalModes 字段下保持不变量（120 组）", () => {
  const rng = createRng(0x7071_0001);
  const alphabet = ["a", "b", " ", "1", "中", "文", "测", "试"];
  for (let trial = 0; trial < 120; trial += 1) {
    const cols1 = rng.int(2, 40);
    const rows1 = rng.int(2, 30);
    const cols2 = rng.int(2, 40);
    const rows2 = rng.int(2, 30);
    const makeLines = (cols: number, rows: number): string[] =>
      Array.from({ length: rows }, () => {
        const len = rng.int(0, Math.min(cols, 12));
        let line = "";
        for (let i = 0; i < len; i += 1) line += rng.pick(alphabet);
        return line;
      });
    const baseLines = makeLines(cols1, rows1);
    const targetLines = rng.bool(0.2) ? baseLines.slice(0, rows2) : makeLines(cols2, rows2);
    const base = makeFrame(1, cols1, rows1, baseLines, rng.int(0, cols1 - 1), rng.int(0, rows1 - 1));
    const target = makeFrame(2, cols2, rows2, targetLines, rng.int(0, cols2 - 1), rng.int(0, rows2 - 1));
    const diff = diffSnapshots(base, target);

    if (diff.changedRegion) {
      const r = diff.changedRegion;
      assert.ok(r.x >= 0 && r.y >= 0, `trial ${trial}: negative origin`);
      assert.ok(r.width >= 1 && r.height >= 1, `trial ${trial}: degenerate size`);
      assert.ok(r.x + r.width <= cols2, `trial ${trial}: width overflow`);
      assert.ok(r.y + r.height <= rows2, `trial ${trial}: height overflow`);
    }
    if (diff.unchanged) {
      assert.equal(diff.changedLines.length, 0);
      assert.equal(diff.resized, undefined);
      assert.equal(diff.cursorChanged, undefined);
      assert.equal(diff.modesChanged, undefined);
    }
  }
  // 逐个字段验证：新增 TerminalModes / CursorState 字段时必须同步扩展本表与 diff.ts 的比较逻辑。
  const baseModes: TerminalModes = {
    ...DEFAULT_MODES,
    mouseEncoding: "sgr",
    synchronizedOutput: false,
    keyboard: { kitty: 0, modifyOtherKeys: 0 },
  };
  const sameBase = makeFrame(1, 10, 4, ["hi"], 0, 0, baseModes);
  const modeCases: { name: string; modes: TerminalModes }[] = [
    { name: "alternateScreen", modes: { ...baseModes, alternateScreen: true } },
    { name: "bracketedPaste", modes: { ...baseModes, bracketedPaste: true } },
    { name: "applicationCursorKeys", modes: { ...baseModes, applicationCursorKeys: true } },
    { name: "mouseTracking", modes: { ...baseModes, mouseTracking: "any" } },
    { name: "mouseEncoding", modes: { ...baseModes, mouseEncoding: "sgr-pixels" } },
    { name: "synchronizedOutput", modes: { ...baseModes, synchronizedOutput: true } },
    { name: "keyboard.kitty", modes: { ...baseModes, keyboard: { kitty: 1, modifyOtherKeys: 0 } } },
    { name: "keyboard.modifyOtherKeys", modes: { ...baseModes, keyboard: { kitty: 0, modifyOtherKeys: 2 } } },
  ];
  for (const item of modeCases) {
    const changed = diffSnapshots(sameBase, makeFrame(2, 10, 4, ["hi"], 0, 0, item.modes));
    assert.equal(changed.unchanged, false, `mode ${item.name} change missed`);
    assert.equal(changed.modesChanged, true, `mode ${item.name} flag missed`);
  }
  const cursorFrame = makeFrame(1, 10, 4, ["hi"]);
  const cursorCases: { name: string; patch: Partial<CursorState> }[] = [
    { name: "x", patch: { x: 1 } },
    { name: "y", patch: { y: 1 } },
    { name: "visible", patch: { visible: false } },
    { name: "style", patch: { style: "underline" } },
    { name: "blink", patch: { blink: true } },
  ];
  for (const item of cursorCases) {
    const changed = diffSnapshots(cursorFrame, {
      ...cursorFrame,
      frameId: 2,
      cursor: { ...cursorFrame.cursor, ...item.patch },
    });
    assert.equal(changed.unchanged, false, `cursor ${item.name} change missed`);
    assert.equal(changed.cursorChanged, true, `cursor ${item.name} flag missed`);
  }
});

test("属性 2：findText 宽字符与慢路径永不越界，regionFingerprint 抗分隔符注入碰撞（100 组）", () => {
  const rng = createRng(0x7071_0002);
  const colors = ["#d4d4d4", "#ff0000", "#00ff00", "#101114"];
  for (let trial = 0; trial < 100; trial += 1) {
    const cols = rng.int(6, 24);
    const rows = rng.int(2, 12);
    const cells: TerminalCell[][] = Array.from({ length: rows }, (_, y) => {
      const row: TerminalCell[] = [];
      let x = 0;
      while (x < cols) {
        if (x + 1 < cols && rng.bool(0.25)) {
          const ch = rng.pick(["中", "文"]);
          row.push({
            x,
            y,
            text: ch,
            width: 2,
            fg: rng.pick(colors),
            bg: "#101114",
            bold: rng.bool(0.3),
            italic: false,
            underline: false,
            inverse: false,
          });
          row.push({
            x: x + 1,
            y,
            text: "",
            width: 0,
            fg: "#d4d4d4",
            bg: "#101114",
            bold: false,
            italic: false,
            underline: false,
            inverse: false,
          });
          x += 2;
        } else {
          row.push({
            x,
            y,
            text: rng.pick(["a", "b", " ", "X"]),
            width: 1,
            fg: rng.pick(colors),
            bg: "#101114",
            bold: rng.bool(0.3),
            italic: rng.bool(0.2),
            underline: rng.bool(0.2),
            inverse: rng.bool(0.2),
          });
          x += 1;
        }
      }
      return row;
    });
    const snap: TerminalSnapshot = {
      frameId: trial,
      capturedAt: `t-${trial}`,
      cols,
      rows,
      text: "",
      lines: [],
      cells,
      cursor: { x: 0, y: 0, visible: true, style: "block", blink: false },
      modes: DEFAULT_MODES,
    };
    const rx = rng.int(0, cols - 1);
    const ry = rng.int(0, rows - 1);
    const rw = rng.int(1, cols - rx);
    const rh = rng.int(1, rows - ry);
    const region = { x: rx, y: ry, width: rw, height: rh };

    const matches = findText(snap, rng.pick(["a", "中", "X"]), region);
    for (const m of matches) {
      assert.ok(m.region.x >= rx && m.region.x + m.region.width <= rx + rw);
      assert.ok(m.region.y >= ry && m.region.y + m.region.height <= ry + rh);
    }

    const fp1 = regionFingerprint(snap, region);
    assert.equal(regionFingerprint({ ...snap, frameId: trial + 999, capturedAt: "later" }, region), fp1);

    const mutatedCells = cells.map((row) => row.map((cell) => ({ ...cell })));
    const targetCell = mutatedCells[ry]![rx]!;
    targetCell.bold = !targetCell.bold;
    assert.notEqual(regionFingerprint({ ...snap, cells: mutatedCells }, region), fp1);
  }

  // 快路径与宽字符慢路径的精确列映射（随机部分只验证不越界，这里锁定具体结果）。
  const exactCell = (x: number, y: number, text: string, width: number): TerminalCell => ({
    x,
    y,
    text,
    width,
    fg: "#d4d4d4",
    bg: "#101114",
    bold: false,
    italic: false,
    underline: false,
    inverse: false,
  });
  const exactSnap: TerminalSnapshot = {
    frameId: 1,
    capturedAt: "now",
    cols: 6,
    rows: 2,
    text: "",
    lines: [],
    cells: [
      [
        exactCell(0, 0, "a", 1),
        exactCell(1, 0, "b", 1),
        exactCell(2, 0, "c", 1),
        exactCell(3, 0, "a", 1),
        exactCell(4, 0, "b", 1),
        exactCell(5, 0, "c", 1),
      ],
      [
        exactCell(0, 1, "中", 2),
        exactCell(1, 1, "", 0),
        exactCell(2, 1, "文", 2),
        exactCell(3, 1, "", 0),
        exactCell(4, 1, "!", 1),
        exactCell(5, 1, " ", 1),
      ],
    ],
    cursor: { x: 0, y: 0, visible: true, style: "block", blink: false },
    modes: DEFAULT_MODES,
  };
  assert.deepEqual(findText(exactSnap, "abc", { x: 1, y: 0, width: 5, height: 1 }), [
    { text: "abc", region: { x: 3, y: 0, width: 3, height: 1 } },
  ]);
  assert.equal(findText(exactSnap, "abc", { x: 0, y: 0, width: 6, height: 1 }).length, 2);
  assert.deepEqual(findText(exactSnap, "中文"), [{ text: "中文", region: { x: 0, y: 1, width: 4, height: 1 } }]);
  assert.deepEqual(findText(exactSnap, "文"), [{ text: "文", region: { x: 2, y: 1, width: 2, height: 1 } }]);
  // 区域右边界截断的宽字符不得参与匹配。
  assert.equal(findText(exactSnap, "中", { x: 0, y: 1, width: 1, height: 1 }).length, 0);

  // 验证分隔符注入不碰撞：含 \x1d/\x1f 的单元格与拆成两格的快照哈希必须不同。
  const baseCell = (x: number, text: string): TerminalCell => ({
    x,
    y: 0,
    text,
    width: 1,
    fg: "#fff",
    bg: "#000",
    bold: false,
    italic: false,
    underline: false,
    inverse: false,
  });
  const snapA: TerminalSnapshot = {
    frameId: 1,
    capturedAt: "now",
    cols: 2,
    rows: 1,
    text: "",
    lines: [],
    cells: [[baseCell(0, "a\x1d1\x1d#fff\x1d#000\x1d0\x1fb"), baseCell(1, "c")]],
    cursor: { x: 0, y: 0, visible: true, style: "block", blink: false },
    modes: DEFAULT_MODES,
  };
  const snapB: TerminalSnapshot = {
    ...snapA,
    cells: [[baseCell(0, "a"), baseCell(1, "b\x1d1\x1d#fff\x1d#000\x1d0\x1fc")]],
  };
  assert.notEqual(regionFingerprint(snapA), regionFingerprint(snapB));

  // 孤立代理项在 UTF-8 中会被替换为 U+FFFD；不同代理项不得产生相同指纹。
  assert.notEqual(
    regionFingerprint({ ...snapA, cells: [[baseCell(0, "\uD800"), baseCell(1, "c")]] }),
    regionFingerprint({ ...snapA, cells: [[baseCell(0, "\uD801"), baseCell(1, "c")]] })
  );
  // 颜色字段同样不能因 UTF-8 归一化而碰撞。
  assert.notEqual(
    regionFingerprint({
      ...snapA,
      cells: [
        [
          { ...baseCell(0, "a"), fg: "\uD800" },
          { ...baseCell(1, "c"), bg: "\uD801" },
        ],
      ],
    }),
    regionFingerprint({
      ...snapA,
      cells: [
        [
          { ...baseCell(0, "a"), fg: "\uD801" },
          { ...baseCell(1, "c"), bg: "\uD800" },
        ],
      ],
    })
  );
  // 代理项转义序列与同字面量的反斜杠文本也不得碰撞（反斜杠本身要再次转义）。
  assert.notEqual(
    regionFingerprint({ ...snapA, cells: [[baseCell(0, "\uD800\\ud801"), baseCell(1, "c")]] }),
    regionFingerprint({ ...snapA, cells: [[baseCell(0, "\\ud800\uD801"), baseCell(1, "c")]] })
  );
});

test("属性 3：OSC 8 超链接与 OSC 52 剪贴板在随机模糊输入下有界且无空 span（60 组）", async () => {
  const rng = createRng(0x7071_0003);
  const core = new HeadlessTerminalCore({
    cols: 40,
    rows: 10,
    onData: () => {},
    clipboard: "read-write",
  });
  try {
    for (let trial = 0; trial < 60; trial += 1) {
      const kind = rng.int(0, 4);
      if (kind === 0) {
        const uri = `https://example.com/${"p".repeat(rng.int(1, 40))}`;
        const label = rng.pick(["   ", "link text", "A", "中文链接", ""]);
        await core.write(`\x1b]8;id=k${trial};${uri}\x07${label}\x1b]8;;\x07 `);
      } else if (kind === 1) {
        const sel = rng.pick(["c", "p", "s", "0", "9", "invalid-slot"]);
        const payload = rng.bool(0.7)
          ? Buffer.from(`clip-${trial}-${"x".repeat(rng.int(0, 64))}`).toString("base64")
          : "%%%NOT_BASE64%%%";
        await core.write(`\x1b]52;${sel};${payload}\x07`);
      } else if (kind === 2) {
        await core.write(rng.bool() ? "\x1b[?1049h" : "\x1b[?1049l");
      } else {
        await core.write(`line-${trial}\r\n`);
      }
      const snap = await core.snapshot(trial);
      const links = snap.links ?? [];
      assert.ok(links.length <= 512);
      for (const link of links) {
        assert.ok(link.uri.length <= 2048);
        assert.ok(link.text.trim().length > 0, `blank link span leaked: ${JSON.stringify(link)}`);
      }
      const clip = core.clipboardState();
      assert.ok(Buffer.byteLength(clip.content) <= 256 * 1024);
    }
  } finally {
    await core.close();
  }
});

test("属性 4：.cast 永不泄露脱敏明文，高熵 GIF 真实触发 maxBytes 严格回滚，越界点击与基线逐字节一致", async () => {
  const rng = createRng(0x7071_0004);
  const directory = await mkdtemp(join(tmpdir(), "tuilens-pbt-export-"));
  try {
    let hitRollback = 0;
    for (let trial = 0; trial < 12; trial += 1) {
      const secret = `SECRET_${trial}_${rng.int(10000, 99999)}`;
      const cols = 16;
      const rows = 6;
      const events: unknown[] = [
        { type: "header", version: 2, cols, rows, renderer: "headless", startedAt: "2026-12-07T00:00:00.000Z" },
      ];
      let atMs = 0;
      for (let step = 0; step < 8; step += 1) {
        atMs += 100;
        events.push({ type: "output", data: `step-${step}`, atMs });
        if (step === 2) {
          const action = rng.pick([
            { type: "text", text: secret },
            { type: "paste", text: secret },
            { type: "raw", data: secret },
          ]);
          events.push({ type: "input", action, atMs: atMs + 10 });
        }
      }
      events.push({ type: "end", truncated: false, atMs: atMs + 50 });

      const recPath = join(directory, `rec-${trial}.jsonl`);
      await writeFile(recPath, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);

      const castPath = join(directory, `out-${trial}.cast`);
      await exportRecordingToCast(recPath, castPath);
      const castText = await readFile(castPath, "utf8");
      assert.ok(!castText.includes(secret), `trial ${trial}: secret leaked into .cast`);

      // GIF 压缩后的单帧体积随平台浮动，不能写死预算。先量一帧，再取约 2.5 帧的预算：
      // 第二帧能写出，第三帧必然溢出并真实触发「保留至少两帧后回滚」分支。
      const singleFrame = await exportRecordingToGif(recPath, join(directory, `cal-${trial}.gif`), {
        maxFrames: 1,
        engineFactory: stubExportEngineFactory(true),
      });
      const maxBytes = Math.max(4096, Math.floor(singleFrame.bytes * 2.5));
      const gifPath = join(directory, `out-${trial}.gif`);
      const gifRes = await exportRecordingToGif(recPath, gifPath, {
        maxBytes,
        maxFrames: 12,
        engineFactory: stubExportEngineFactory(true),
      });
      if (gifRes.truncated && gifRes.frames >= 2) {
        hitRollback += 1;
        assert.ok(
          gifRes.bytes <= maxBytes,
          `trial ${trial}: rolled-back GIF ${gifRes.bytes} exceeded maxBytes ${maxBytes}`
        );
      }
      const rawGif = await readFile(gifPath);
      assert.equal(rawGif.subarray(0, 6).toString("ascii"), "GIF89a");
      assert.equal(rawGif[rawGif.length - 1], 0x3b, "GIF must end with 0x3B trailer");
    }
    assert.ok(hitRollback >= 6, `expected maxBytes rollback to trigger repeatedly, got ${hitRollback}`);

    // 纯越界点击与关闭 showClicks 的导出必须逐字节一致（零渗色）。
    const oobRec = join(directory, "oob.jsonl");
    await writeFile(
      oobRec,
      `${[
        { type: "header", version: 2, cols: 16, rows: 6, renderer: "headless" },
        { type: "output", data: "a", atMs: 0 },
        { type: "input", action: { type: "click", x: -1, y: 1 }, atMs: 100 },
        { type: "input", action: { type: "click", x: 16, y: 1 }, atMs: 200 },
        { type: "output", data: "b", atMs: 300 },
        { type: "end", truncated: false, atMs: 400 },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n")}\n`
    );
    const baselineGif = join(directory, "oob-off.gif");
    const oobGif = join(directory, "oob-on.gif");
    await exportRecordingToGif(oobRec, baselineGif, { showClicks: false, engineFactory: stubExportEngineFactory() });
    await exportRecordingToGif(oobRec, oobGif, { showClicks: true, engineFactory: stubExportEngineFactory() });
    assert.equal(Buffer.compare(await readFile(baselineGif), await readFile(oobGif)), 0);

    // 验证 parseRecordingJsonl 对畸形输入与缺 end 严格拒绝。
    assert.throws(() => parseRecordingJsonl("", { allowMissingEnd: true }), { code: "INCOMPLETE_RECORDING" });
    assert.throws(
      () =>
        parseRecordingJsonl(
          `${JSON.stringify({ type: "header", version: 2, cols: 10, rows: 4, renderer: "headless" })}\n${JSON.stringify({ type: "output", data: "x", atMs: 0 })}\n`,
          { allowMissingEnd: false }
        ),
      { code: "INCOMPLETE_RECORDING" }
    );
    assert.throws(
      () =>
        parseRecordingJsonl(
          `${JSON.stringify({ type: "header", version: 2, cols: 10, rows: 4, renderer: "headless" })}\n${JSON.stringify({ type: "input", atMs: 10 })}\n${JSON.stringify({ type: "end", truncated: false, atMs: 20 })}\n`
        ),
      { code: "INVALID_RECORDING" }
    );

    const framesRes = await exportRecordingFrames(oobRec, join(directory, "frames"), {
      everyMs: 100,
      maxFrames: 3,
      engineFactory: stubExportEngineFactory(),
    });
    assert.equal(framesRes.frames.length, 3);
    assert.equal(framesRes.truncated, true);

    // 崩溃/强杀导致缺少 end 的录制仍可导出证据，并明确标记 sourceTruncated。
    const crashRec = join(directory, "crash.jsonl");
    await writeFile(
      crashRec,
      `${[
        { type: "header", version: 2, cols: 16, rows: 6, renderer: "headless" },
        { type: "output", data: "a", atMs: 0 },
        { type: "output", data: "b", atMs: 200 },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n")}\n`
    );
    const crashFrames = await exportRecordingFrames(crashRec, join(directory, "crash-frames"), {
      everyMs: 100,
      engineFactory: stubExportEngineFactory(),
    });
    assert.equal(crashFrames.sourceTruncated, true);
    assert.ok(crashFrames.frames.length >= 1);
    const crashCast = join(directory, "crash.cast");
    await exportRecordingToCast(crashRec, crashCast);
    assert.ok((await readFile(crashCast, "utf8")).includes("a"));

    // 只有头部、既无事件又无 end 的文件仍按不完整录制拒绝（与旧行为一致）。
    const headerOnly = join(directory, "header-only.jsonl");
    await writeFile(
      headerOnly,
      `${JSON.stringify({ type: "header", version: 2, cols: 16, rows: 6, renderer: "headless" })}\n`
    );
    await assert.rejects(exportRecordingToCast(headerOnly, join(directory, "header-only.cast")), {
      code: "INCOMPLETE_RECORDING",
    });

    // 严格模式下缺失 action 与超深 marker data 都必须归一为 INVALID_RECORDING。
    assert.throws(
      () =>
        parseRecordingJsonl(
          `${JSON.stringify({ type: "header", version: 2, cols: 10, rows: 4, renderer: "headless" })}\n${JSON.stringify({ type: "input", atMs: 10 })}\n${JSON.stringify({ type: "end", truncated: false, atMs: 20 })}\n`,
          { strict: true }
        ),
      { code: "INVALID_RECORDING" }
    );
    // 严格/宽松模式对非对象 action 必须给出一致结论，避免 replay 通过而 export/report 拒绝。
    const strictHeader = JSON.stringify({ type: "header", version: 2, cols: 10, rows: 4, renderer: "headless" });
    const strictEnd = JSON.stringify({ type: "end", truncated: false, atMs: 20 });
    for (const action of [null, "text", 7, ["click"]]) {
      for (const strict of [true, false]) {
        assert.throws(
          () =>
            parseRecordingJsonl(
              `${strictHeader}\n${JSON.stringify({ type: "input", action, atMs: 10 })}\n${strictEnd}\n`,
              { strict }
            ),
          { code: "INVALID_RECORDING" },
          `action ${JSON.stringify(action)} (strict=${strict}) must be rejected`
        );
      }
    }
    const deepMarkerData = `${'{"a":'.repeat(60_000)}0${"}".repeat(60_000)}`;
    const deepMarkerLine = `{"type":"marker","name":"deep","data":${deepMarkerData},"atMs":10}`;
    assert.throws(
      () =>
        parseRecordingJsonl(
          `${JSON.stringify({ type: "header", version: 2, cols: 10, rows: 4, renderer: "headless" })}\n${deepMarkerLine}\n${JSON.stringify({ type: "end", truncated: false, atMs: 20 })}\n`,
          { strict: true }
        ),
      { code: "INVALID_RECORDING" }
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("属性 5：随机并发逐字输入与取消/退出交错下无未预期异常且结算必收敛（15 组）", { timeout: 15000 }, async () => {
  const rng = createRng(0x7071_0005);
  const directory = await mkdtemp(join(tmpdir(), "tuilens-pbt-session-"));
  const allowedErrors = new Set(["ABORTED", "PROCESS_EXITED", "SESSION_CLOSED"]);
  try {
    for (let trial = 0; trial < 15; trial += 1) {
      const dataListeners = new Set<(value: string) => void>();
      const exitListeners = new Set<(event: { exitCode: number }) => void>();
      const pty = {
        pid: 100 + trial,
        cols: 20,
        rows: 5,
        onData: (fn: (v: string) => void) => {
          dataListeners.add(fn);
          return { dispose: () => dataListeners.delete(fn) };
        },
        onExit: (fn: (e: { exitCode: number }) => void) => {
          exitListeners.add(fn);
          return { dispose: () => exitListeners.delete(fn) };
        },
        write: (chunk: string) => {
          for (const fn of dataListeners) fn(chunk);
        },
        resize: () => {},
        kill: () => {
          for (const fn of exitListeners) fn({ exitCode: 0 });
        },
        pause: () => {},
        resume: () => {},
      } as unknown as PtyHandle;

      const core = await createHeadlessEngine({ cols: 20, rows: 5, onData: () => {} });
      const writer = await RecordingWriter.create(directory, `s-${trial}`, {
        type: "header",
        version: 2,
        cols: 20,
        rows: 5,
        renderer: "headless",
      });
      const session = new ManagedSession(
        {
          id: `s-${trial}`,
          pid: 100 + trial,
          cols: 20,
          rows: 5,
          renderer: "headless",
          status: "running",
          exitCode: null,
          createdAt: new Date().toISOString(),
          recordingPath: writer.path,
        },
        core,
        pty,
        directory,
        writer
      );
      const timers: NodeJS.Timeout[] = [];
      try {
        const controller = new AbortController();
        const tasks: Promise<unknown>[] = [
          session.input({ type: "text", text: "abc", delayMs: rng.int(5, 15) }, undefined, {
            signal: controller.signal,
          }),
          session.input({ type: "text", text: "z" }),
        ];
        if (rng.bool(0.5)) {
          timers.push(setTimeout(() => controller.abort(), rng.int(2, 12)));
        }
        if (rng.bool(0.3)) {
          timers.push(
            setTimeout(
              () => {
                for (const fn of exitListeners) fn({ exitCode: 0 });
              },
              rng.int(5, 15)
            )
          );
        }
        const outcomes = await Promise.allSettled(tasks);
        for (const outcome of outcomes) {
          if (outcome.status === "rejected") {
            assert.ok(outcome.reason instanceof TuiLensError, `unexpected error: ${String(outcome.reason)}`);
            assert.ok(allowedErrors.has(outcome.reason.code), `unexpected code: ${outcome.reason.code}`);
          }
        }
        await session.whenQueuedOperationsSettle();
      } finally {
        for (const t of timers) clearTimeout(t);
        await session.close();
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("属性 6：离线 HTML 录制报告在任意 XSS 注入载荷下始终转义并保持零外链 CSP（40 组）", async () => {
  const rng = createRng(0x7071_0006);
  const directory = await mkdtemp(join(tmpdir(), "tuilens-pbt-html-"));
  const payloads = [
    '<script>alert("xss")</script>',
    "</script><img src=x onerror=alert(1)>",
    "'\"><svg/onload=alert(1)>",
    "<!-- --><script>1</script>",
  ];
  try {
    for (let trial = 0; trial < 40; trial += 1) {
      const payload = rng.pick(payloads);
      const recPath = join(directory, `xss-${trial}.jsonl`);
      const lines = [
        { type: "header", version: 2, cols: 40, rows: 10, renderer: "headless", startedAt: payload },
        { type: "output", data: payload, atMs: 10 },
        { type: "marker", name: `m${trial}`, label: payload, atMs: 20 },
        { type: "end", truncated: false, atMs: 30 },
      ];
      await writeFile(recPath, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
      const rendered = await renderRecordingHtmlReport(recPath);
      assert.ok(rendered.html.includes("default-src 'none'"));
      assert.ok(!rendered.html.includes('<script>alert("xss")</script>'));
      assert.ok(!rendered.html.includes("<img src=x onerror=alert(1)>"));
      assert.ok(!rendered.html.includes("<svg/onload=alert(1)>"));
      assert.ok(!rendered.html.includes("<script>1</script>"));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
