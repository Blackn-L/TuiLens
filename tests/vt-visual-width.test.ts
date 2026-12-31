import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { IDisposable, IUnicodeVersionProvider, Terminal } from "@xterm/xterm";
import { PNG } from "pngjs";
import { findText } from "../src/core/locator.js";
import type { TerminalEngine, TerminalSnapshot } from "../src/core/types.js";
import { createBrowserEngine } from "../src/engine/browser-engine.js";
import { GhosttyVt, ghosttyModule } from "../src/engine/ghostty-vt.js";
import { createHeadlessEngine } from "../src/engine/headless-core.js";
import { createVisualEngineFactory } from "../src/engine/visual-renderer.js";
import { installVisualWidths, type VisualWidths, visualWidths } from "../src/engine/visual-widths.js";

const pages = createVisualEngineFactory();
after(() => pages.shutdown());

const marks = Array.from("\u200b\u200d\ufe0e\ufe0f\u2060\u0301\u1161\u11a8");
const clear = "\x1b[?25l\x1b[2J\x1b[H";
const grid = { cols: 12, rows: 4, onData() {} };
const labels = ["0200", "0201", "0202", "0203"];
// ConPTY pads each row to the terminal width before CRLF, including the row with VS16.
const padded = labels.map((label) => label.padEnd(grid.cols)).join("\r\n");
const conpty = padded.replace("0201", "\ufe0f0201");

async function pixels(engine: TerminalEngine) {
  return PNG.sync.read((await engine.screenshot()).png).data;
}

function markerColumns(frame: TerminalSnapshot) {
  return findText(frame, "#").map(({ region }) => region.x);
}

test("every zero-width scalar outside the control ranges agrees with the actual Ghostty grid", async (t) => {
  const { changes, values } = await visualWidths();
  const ids = new Uint8Array(0x110000);
  for (const [index, [start, value]] of changes.entries()) ids.fill(value, start, changes[index + 1]?.[0]);
  const width = (cp: number): number => values[ids[cp]!]! & 3;
  const samples: string[] = [];
  for (let cp = 0xa0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    if (width(cp) === 0) samples.push(String.fromCodePoint(cp));
  }
  const size = { ...grid, rows: 200 };
  const core = await createHeadlessEngine(size);
  t.after(() => core.close());
  const page = await pages({ ...size, renderer: "dom" });
  t.after(() => page.close());
  for (let start = 0; start < samples.length; start += size.rows) {
    const rows = samples.slice(start, start + size.rows);
    const input = clear + rows.map((mark) => `${mark}# A${mark}#`).join("\r\n");
    await core.write(input);
    await page.write(input);
    const expected = await core.snapshot(start);
    const actual = await page.snapshot(start);
    assert.deepEqual(actual.lines, expected.lines);
    assert.deepEqual(markerColumns(actual), markerColumns(expected));
  }
});

for (const renderer of ["dom", "webgl"] as const) {
  test(`${renderer} places text after zero-width code points on Ghostty columns`, { timeout: 60_000 }, async (t) => {
    const size = { ...grid, rows: marks.length };
    const core = await createHeadlessEngine(size);
    t.after(() => core.close());
    // The public composite snapshot reports Ghostty cells even when the browser grid has drifted.
    const page = await pages({ ...size, renderer });
    t.after(() => page.close());
    assert.equal(page.renderer, renderer);

    for (const [name, prefix, x] of [
      ["line start", () => "", 0],
      ["CUP into empty cells", (y: number) => `\x1b[${y + 1};5H`, 4],
      ["after ASCII", () => "A", 1],
      ["after a space", () => " ", 1],
    ] as const) {
      await t.test(name, async () => {
        const input = marks.map((mark, y) => `${prefix(y)}${mark}#`).join("\r\n");
        await core.write(clear + input);
        await page.write(clear + input);
        const expected = await core.snapshot(1);
        const actual = await page.snapshot(1);
        const image = await pixels(page);
        // Ghostty drops isolated marks but can attach an accent or ZWJ to a preceding base.
        await page.write(clear + expected.lines.join("\r\n"));
        const reference = await pixels(page);
        assert.deepEqual(
          markerColumns(expected),
          marks.map(() => x)
        );
        assert.deepEqual(
          { columns: markerColumns(actual), samePixels: image.equals(reference) },
          { columns: markerColumns(expected), samePixels: true }
        );
      });
    }

    await t.test("complete and split graphemes keep their text, width and pixels", async () => {
      const clusters = ["e\u0301", "👩\u200d💻", "❤\ufe0e", "❤\ufe0f", "\u1100\u1161\u11a8"];
      const widths = [1, 2, 1, 2, 2];
      const check = async () => {
        const frame = await page.snapshot(2);
        assert.deepEqual(
          frame.cells.slice(0, clusters.length).map((row) => row[0]!.text),
          clusters
        );
        assert.deepEqual(markerColumns(frame), widths);
        return pixels(page);
      };
      await page.write(clear + clusters.map((cluster) => `${cluster}#`).join("\r\n"));
      const whole = await check();
      await page.write(clear);
      for (const cluster of clusters) {
        for (const codePoint of cluster) await page.write(codePoint);
        await page.write("#\r\n");
      }
      assert.ok(whole.equals(await check()));
    });

    await t.test("SGR, OSC 8 and split surrogates preserve the preceding cell for grapheme layout", async () => {
      const chunks = [
        `${clear}a\x1b[3`,
        "1m\u0301#\x1b[0m\r\n",
        "❤\x1b]8;;https://example.org/\x1b",
        "\\\ufe0f#\x1b]8;;\x07\r\n",
        "A\ufe0f#\r\n⌚\ufe0e#\r\n☰#\r\n",
        "\ud83c",
        "\udde8#\r\n🇨🇳#\r\nᄀ\x1b[0mᅡᆨ#",
      ];
      for (const chunk of chunks) {
        await core.write(chunk);
        await page.write(chunk);
      }
      const expected = await core.snapshot(3);
      const actual = await page.snapshot(3);
      assert.deepEqual(markerColumns(expected), [1, 2, 1, 1, 2, 2, 2, 2]);
      assert.deepEqual(markerColumns(actual), markerColumns(expected));
      assert.deepEqual(actual.lines, expected.lines);
    });

    await t.test("joins only compatible emoji and keeps Indic conjuncts in one cell", async () => {
      const lines = ["A\u200d💻", "👩🏽\u200d💻", "A🏽", "👍🏽", "शक्ति", "क्\u200dषि", "中\b\u0301", "e\u200b\u0301"];
      const input = clear + lines.map((value) => `${value}#`).join("\r\n");
      await core.write(input);
      await page.write(input);
      const expected = await core.snapshot(4);
      const actual = await page.snapshot(4);
      assert.deepEqual(markerColumns(expected), [3, 2, 3, 2, 3, 2, 1, 1]);
      assert.deepEqual(markerColumns(actual), markerColumns(expected));
      assert.deepEqual(actual.lines, expected.lines);
      const visible = await pixels(page);
      await page.write(clear + expected.lines.join("\r\n"));
      assert.ok(visible.equals(await pixels(page)));
    });
  });

  test(`${renderer} keeps all four padded ConPTY rows without scrolling`, { timeout: 30_000 }, async (t) => {
    const page = await pages({ ...grid, renderer });
    t.after(() => page.close());
    assert.equal(page.renderer, renderer);
    await page.write(clear + conpty);
    const frame = await page.snapshot(1, { scrollback: 4 });
    const image = await pixels(page);
    await page.write(clear + padded);
    const reference = await pixels(page);
    assert.deepEqual(
      { scrollback: frame.scrollback, samePixels: image.equals(reference) },
      { scrollback: [], samePixels: true }
    );
    assert.deepEqual([frame.cursor.x, frame.cursor.y], [12, 3]);
    for (const [y, text] of labels.entries()) {
      assert.deepEqual(findText(frame, text), [{ text, region: { x: 0, y, width: 4, height: 1 } }]);
    }
  });
}

test("lazy screenshot replay and subsequent writes both preserve ConPTY columns", { timeout: 30_000 }, async (t) => {
  const engine = await createBrowserEngine(grid, pages);
  t.after(() => engine.close());
  await engine.write(clear + conpty);
  assert.deepEqual((await engine.snapshot(1)).lines, padded.split("\r\n"));
  assert.equal(engine.renderer, "headless");
  const replay = await pixels(engine);
  assert.notEqual(engine.renderer, "headless");
  assert.equal(engine.visualSyncDegraded, false);
  await engine.write(clear + padded);
  const reference = await pixels(engine);
  await engine.write(clear + conpty);
  const live = await pixels(engine);
  assert.deepEqual({ replay: replay.equals(reference), live: live.equals(reference) }, { replay: true, live: true });
});

test("DECAWM off drops clipped flags without joining the preceding cell", { timeout: 30_000 }, async (t) => {
  const page = await pages({ ...grid, cols: 8, renderer: "dom" });
  t.after(() => page.close());
  await page.write(clear + "\x1b[?7labcdefg🇺🇸\x1b[?7hX\r\n\x1b[?7l1234567🇨");
  await page.write("🇳!\r\nabcdef🇨🇳\x1b[?7h#");
  const frame = await page.snapshot(1);
  assert.deepEqual(frame.lines, ["abcdefgX", "1234567!", "abcdef🇨🇳", "#"]);
  const image = await pixels(page);
  await page.write(clear + "abcdefgX\r\n1234567!\r\nabcdef🇨🇳#");
  assert.ok(image.equals(await pixels(page)));
  await page.write(clear + "\x1b[?7lABCDEFGक्‍षिX\r\nABCDEF中X\r\nABCDEFG❤️\x1b[?7hX");
  assert.deepEqual((await page.snapshot(2)).lines, ["ABCDEFGX", "ABCDEF X", "ABCDEFG❤", "X"]);
  await page.write(clear + "\x1b[?7lABCDEFGH👩🏻‍💻");
  const full = await page.snapshot(3);
  assert.deepEqual([full.lines[0], full.cursor.x], ["ABCDEFGH\u200d", 7]);
});

test("REP after resize repeats across the new margin", { timeout: 30_000 }, async (t) => {
  const page = await pages({ ...grid, cols: 8, renderer: "webgl" });
  t.after(() => page.close());
  await page.write(clear + "12345678");
  await page.resize(10, 4);
  await page.write("\x1b[3b!");
  const frame = await page.snapshot(1);
  assert.deepEqual(frame.lines, ["1234567888", "8!", "", ""]);
  assert.deepEqual([frame.cursor.x, frame.cursor.y], [2, 1]);
  const image = await pixels(page);
  await page.write(clear + "12345678888!");
  assert.ok(image.equals(await pixels(page)));
});

for (const renderer of ["dom", "webgl"] as const) {
  test(`${renderer} lays out Prepend, Hangul marks and Latin-1 variation bases like Ghostty`, {
    timeout: 60_000,
  }, async (t) => {
    const lines = [
      "\u0600\u0601", // two Prepend characters stay one narrow cell
      "\u0600中", // Prepend in front of a wide follower
      "\u0890\u0890", // Prepend added after xterm's Unicode tables
      "\u0890中",
      "A\u0600", // a Prepend never joins a preceding base
      "\u0600A", // Latin-1 printables never join a Prepend
      "\u0600\u0301",
      "\u1100\u{16D63}", // Kirat Rai vowel sign after a Hangul L
      "A\u{11720}", // spacing mark that Ghostty keeps in its own cell
      "©\ufe0f", // Latin-1 variation base
      "©\ufe0e",
      "\u0600\ufeff中", // U+FEFF stays in the Prepend cell and ends the cluster there
      "\u0600\ufeff\u0937",
      "\u1100\u{16D63}\u1161", // a Kirat Rai sign is a Hangul V, so V and T still join after it
      "\u0600\u{16D63}\u{16D63}中",
      "\uAC00\u{16D63}\u11A8",
    ];
    const size = { ...grid, rows: lines.length };
    const core = await createHeadlessEngine(size);
    t.after(() => core.close());
    const page = await pages({ ...size, renderer });
    t.after(() => page.close());
    const input = clear + lines.map((value) => `${value}#`).join("\r\n");
    await core.write(input);
    await page.write(input);
    const expected = await core.snapshot(1);
    const actual = await page.snapshot(1);
    assert.deepEqual(markerColumns(expected), [1, 2, 1, 2, 2, 2, 1, 2, 2, 2, 1, 3, 2, 2, 3, 2]);
    assert.deepEqual(markerColumns(actual), markerColumns(expected));
    assert.deepEqual(actual.lines, expected.lines);
    const visible = await pixels(page);
    // Rendering the same cells a second time on one page can differ by a pixel in the DOM renderer
    // (0.7.9 shows that too), so the reference comes from a page of its own.
    const reference = await pages({ ...size, renderer });
    t.after(() => reference.close());
    await reference.write(clear + expected.lines.join("\r\n"));
    assert.ok(visible.equals(await pixels(reference)));
  });
}

test("REP repeats the last printed base like Ghostty", { timeout: 30_000 }, async (t) => {
  const size = { ...grid, rows: 11 };
  const core = await createHeadlessEngine(size);
  t.after(() => core.close());
  const page = await pages({ ...size, renderer: "dom" });
  t.after(() => page.close());
  const lines = [
    "\x1b[3b", // nothing was printed yet
    "A\x1b[31m\x1b[2b", // an SGR between the base and REP does not stop it
    "e\u0301\x1b[2b\u0301", // only the base repeats, the next mark joins the new copy
    "👩\u200d💻\x1b[2b", // an emoji ZWJ sequence repeats as its first emoji
    "AB\x1b[D\x1b[2b", // the cursor may have moved since
    "ABC\x1b[1K\x1b[1b", // even when the cell was erased
    "A\x1b[1;2b", // two parameters are not a repeat
    "A\x1b[0b", // zero repeats once
    "A\u200b\x1b[1b", // a dropped zero-width character leaves the base in place
    "A\u0301\x1b[1b", // a joined mark does not become the repeated character
    " \x1b[2b", // a space is a printed character
  ];
  const input = clear + lines.map((value) => `${value}#`).join("\r\n");
  await core.write(input);
  await page.write(input);
  let expected = await core.snapshot(1);
  let actual = await page.snapshot(1);
  assert.deepEqual(markerColumns(expected), [0, 3, 3, 6, 3, 4, 1, 2, 2, 2, 3]);
  assert.deepEqual(markerColumns(actual), markerColumns(expected));
  assert.deepEqual(actual.lines, expected.lines);
  // RIS clears the screen, so each reset case gets a screen of its own.
  for (const [line, columns] of [
    ["A\x1bc\x1b[1b#", [0]],
    ["A\x1bcA\x1b[1b#", [2]],
  ] as const) {
    await core.write(clear + line);
    await page.write(clear + line);
    expected = await core.snapshot(2);
    actual = await page.snapshot(2);
    assert.deepEqual(markerColumns(expected), columns);
    assert.deepEqual(markerColumns(actual), columns);
    assert.deepEqual(actual.lines, expected.lines);
  }
});

test("cursor, erases and resizes settle like Ghostty", { timeout: 30_000 }, async (t) => {
  const size = { ...grid, rows: 6 };
  const core = await createHeadlessEngine(size);
  t.after(() => core.close());
  const page = await pages({ ...size, renderer: "dom" });
  t.after(() => page.close());
  const cells = (frame: TerminalSnapshot) =>
    frame.cells.map((row) => row.map((cell) => `${cell.text}:${cell.width}`).join("|"));
  const full = "A".repeat(size.cols);
  const cases: [string, string][] = [
    // A row that ends exactly on the margin leaves the cursor past it; Ghostty and xterm then disagree
    // on what the next erase, RI or restore does with it.
    ["EL0", `${full}\x1b[K#`],
    ["EL1", `${full}\x1b[1K#`],
    ["EL2", `${full}\x1b[2K#`],
    ["ED0", `${full}\x1b[J#`],
    ["ED1", `${full}\x1b[1J#`],
    ["ED2", `${full}\x1b[2J#`],
    ["RI", `${full}\x1bM#`],
    // RI keeps the pending wrap only when it scrolls down at the top of the scroll region.
    ["RI from a lower row", `${full}\r\n${full}\x1bM#`],
    ["RI twice", `${full}\r\n${full}\r\n${full}\x1bM\x1bM#`],
    ["RI at the top margin", `\x1b[2;4r\x1b[2;1H${full}\x1bM#\x1b[r`],
    ["RI below the top margin", `\x1b[2;4r\x1b[3;1H${full}\x1bM#\x1b[r`],
    ["RI above the region", `\x1b[2;4r\x1b[1;1H${full}\x1bM#\x1b[r`],
    // ED1 reads the line after the cursor row, which does not exist on the last row without scrollback.
    ["ED1 on the last row", `\x1b[${size.rows};1H${full}\x1b[1J#`],
    ["ED1 on the last row, last column", `\x1b[${size.rows};${size.cols}HX\x1b[1J`],
    ["DECSED on the last row", `\x1b[${size.rows};1H${full}\x1b[?1J#`],
    ["DECSED on the last row, last column", `\x1b[${size.rows};${size.cols}HX\x1b[?1J#`],
    ["DECSC, scroll, DECRC", `A\x1b[${size.rows};3H\x1b7B\r\nC\x1b8#`],
    // Inserting on the continuation cell of a wide character must not leave a continuation behind.
    ["ICH on a wide tail", "中\b\x1b[1@"],
    ["ICH on a wide tail with text", "A中中\b\x1b[2@X"],
    // Selective erases keep protected cells and, after a full row, still reach the last column.
    ["DECSEL keeps protected cells", `\x1bc\x1b[1"qABCD\x1b[0"q\x1b[1;3H\x1b[?1K`],
    ["DECSED keeps protected cells", `\x1bc\x1b[1"qABCD\r\nEFGH\x1b[0"q\x1b[2;3H\x1b[?1J`],
    ["DECSEL 0 after a full row", `\x1bc${full}\x1b[?K#`],
    ["DECSED 0 after a full row", `\x1bc${full}\x1b[?J#`],
    // DECSTR resets the saved cursor of the screen it runs on, not of the other one.
    [
      "DECSTR on the alternate screen",
      `\x1bc\x1b[2;2H\x1b7\x1b[?1049h\x1b[!p\x1b[?1049lA\r\nB\r\nC\r\nD\r\nE\r\nF\r\nG\r\nH\x1b8#`,
    ],
  ];
  for (const [name, body] of cases) {
    await core.write(clear + body);
    await page.write(clear + body);
    const expected = await core.snapshot(1);
    const actual = await page.snapshot(1);
    assert.deepEqual(actual.lines, expected.lines, name);
    assert.deepEqual(cells(actual), cells(expected), name);
    assert.deepEqual([actual.cursor.x, actual.cursor.y], [expected.cursor.x, expected.cursor.y], name);
  }
  // Narrowing must not leave the first half of a wide character on the last column.
  await core.write(clear + "中中中");
  await page.write(clear + "中中中");
  await core.resize(3, size.rows);
  await page.resize(3, size.rows);
  const expected = await core.snapshot(2);
  const actual = await page.snapshot(2);
  assert.deepEqual(actual.lines, expected.lines);
  assert.deepEqual(cells(actual), cells(expected));
});

test("an unpaired surrogate occupies one replacement cell", { timeout: 30_000 }, async (t) => {
  const size = { ...grid, rows: 2 };
  const core = await createHeadlessEngine(size);
  t.after(() => core.close());
  const page = await pages({ ...size, renderer: "dom" });
  t.after(() => page.close());
  for (const [chunks, columns] of [
    [["\ud800"], [2]],
    [["\udfff"], [2]],
    [["\ud83d\ud83d\udc69"], [4]], // the second high surrogate pairs with the low one
    [["\ud800\ud83d"], [3]], // a trailing high surrogate waits for the next write, like the headless core holds it back
    [["\ud800\ud83d", "\udc00"], [4]], // and pairs with the low surrogate of the next write
    [["\ud83d", "\ud83d\udc69"], [4]],
  ] as const) {
    const pieces = [clear + "A" + chunks[0], ...chunks.slice(1), "#"];
    for (const piece of pieces) {
      await core.write(piece);
      await page.write(piece);
    }
    const expected = await core.snapshot(1);
    const actual = await page.snapshot(1);
    assert.deepEqual(actual.lines, expected.lines);
    assert.deepEqual(markerColumns(actual), columns);
  }
});

test("a carried high surrogate never overflows the parse buffer", { timeout: 60_000 }, async (t) => {
  const size = { ...grid, rows: 6 };
  const core = await createHeadlessEngine(size);
  t.after(() => core.close());
  const page = await pages({ ...size, renderer: "dom" });
  t.after(() => page.close());
  for (const chunks of [
    ["\ud800\ud83d", "A".repeat(4096) + "#"], // exactly the buffer xterm sizes for this write
    ["\ud800\ud83d", "A".repeat(4095) + "#"],
    ["\ud800\ud83d", "A".repeat(131072) + "#"], // two parse chunks
    ["\ud800\ud83d" + "A".repeat(4094) + "#"],
    ["\ud800\ud83d", "A".repeat(4096), "#"],
  ]) {
    await core.write(clear);
    await page.write(clear);
    for (const chunk of chunks) {
      await core.write(chunk);
      await page.write(chunk);
    }
    const expected = await core.snapshot(1);
    const actual = await page.snapshot(1);
    assert.deepEqual(actual.lines, expected.lines);
    assert.deepEqual([actual.cursor.x, actual.cursor.y], [expected.cursor.x, expected.cursor.y]);
  }
});

for (const renderer of ["dom", "webgl"] as const) {
  test(`${renderer} follows mode 2027 like Ghostty`, { timeout: 60_000 }, async (t) => {
    const sequences = [
      "A\u0301",
      "A\u0903",
      "A\u094d\u0915",
      "\u0600\u0601",
      "\u0600\u4e2d",
      "\u1100\u1161",
      "\u00a9\ufe0f",
      "\u2764\ufe0f",
      "\u{1F469}\ufe0f",
      "\u{1F44D}\ufe0f",
      "1\ufe0f\u20e3",
      "\u{1F469}\u200d\u{1F4BB}",
      "\u{1F44D}\u{1F3FD}",
      "\u{1F1E8}\u{1F1F3}",
      "A\u061c",
      "A\ufeff",
      "A\u200b",
      "\u4e2d\u0301",
      "e\u0301\u0301",
      "A\u094d\u094d\u0915",
    ];
    const size = { ...grid, rows: sequences.length };
    const core = await createHeadlessEngine(size);
    t.after(() => core.close());
    const page = await pages({ ...size, renderer });
    t.after(() => page.close());
    const cells = (frame: TerminalSnapshot) =>
      frame.cells.map((row) => row.map((cell) => `${cell.text}:${cell.width}`).join("|"));
    const rows = sequences.map((value) => `${value}#`).join("\r\n");
    const check = async (frameId: number, input: string) => {
      await core.write(input);
      await page.write(input);
      const expected = await core.snapshot(frameId);
      const actual = await page.snapshot(frameId);
      assert.deepEqual(actual.lines, expected.lines);
      assert.deepEqual(cells(actual), cells(expected));
      assert.deepEqual([actual.cursor.x, actual.cursor.y], [expected.cursor.x, expected.cursor.y]);
      return expected;
    };
    // Off: only zero-width code points join, and a variation selector only after an extended pictograph.
    const off = await check(1, clear + "\x1b[?2027l" + rows);
    assert.deepEqual(markerColumns(off), [1, 2, 2, 2, 3, 2, 1, 1, 2, 2, 1, 4, 4, 4, 1, 1, 1, 2, 1, 2]);
    await check(2, clear + rows);
    const half = (values: string[]) => values.map((value) => `${value}#`).join("\r\n");
    await check(3, clear + "\x1b[?2027l" + half(sequences.slice(0, 10)) + "\x1b[?2027h" + half(sequences.slice(10)));
    await check(4, clear + "\x1b[?2027l" + rows + "\x1bc" + rows);
    await check(5, clear + "\x1b[?2027l\x1b[!p" + rows);
    // DECAWM off at the last column: the mark joins the cell left of the cursor's cell, not the last one.
    for (const [index, body] of [
      "\x1b[1;12HA\u0301#",
      "\x1b[1;11HAA\u0301\u0301",
      "\x1b[1;10H中A\u0301#",
      "\x1b[1;11H\u00a9A\ufe0f#",
      "\x1b[1;11HA\u00a9\ufe0f#",
      "\x1b[1;12H\u0301",
    ].entries()) {
      await check(6 + index, clear + `\x1b[?2027l\x1b[?7l${body}\x1b[?7h`);
    }
  });

  test(`${renderer} paints the cell after a grapheme on its Ghostty column`, { timeout: 60_000 }, async (t) => {
    const clusters = [
      "AB",
      "中文",
      "A\u0301",
      "A\u094d",
      "A\u0903",
      "A\u094d\u0915",
      "A\u094d\u0915\u094d\u0915",
      "\u00ad\u00ad\u00ad",
      "\u0903",
      "\u{11720}",
      "\u4e2d\u094d",
      "\u1100\u1161",
      "\u1100\u1100",
      "\u0600\u4e2d",
      "\u00a9\ufe0f",
      "\u2764\ufe0f",
      "e\u0301",
      "\u{1F469}\u200d\u{1F4BB}",
      "\u{1F44D}\u{1F3FD}",
      "\u{1F1E8}\u{1F1F3}",
      "\u0915\u094d\u0915",
      "\u4e2d\u0903\u094d",
    ];
    const size = { ...grid, rows: clusters.length + 1 };
    const core = await createHeadlessEngine(size);
    t.after(() => core.close());
    const page = await pages({ ...size, renderer });
    t.after(() => page.close());
    const block = "\x1b[92m█\x1b[0m";
    const ruler = `${block}${" ".repeat(size.cols - 2)}${block}`;
    const input = clear + [ruler, ...clusters.map((cluster) => `${cluster}${block}`)].join("\r\n");
    await core.write(input);
    await page.write(input);
    const expected = await core.snapshot(1);
    const actual = await page.snapshot(1);
    assert.deepEqual(actual.lines, expected.lines);
    // The expected columns come from the Ghostty grid and are read back from the pixels, so a renderer
    // that draws a cell somewhere else than the grid says cannot pass by agreeing with itself.
    const image = PNG.sync.read((await page.screenshot()).png);
    const cellHeight = image.height / size.rows;
    // Left edges of the green runs in a row that are wide enough to be the block, in image pixels.
    const blockStarts = (row: number): number[] => {
      const starts: number[] = [];
      let run = 0;
      for (let x = 0; x < image.width; x++) {
        let green = false;
        for (let y = Math.floor(row * cellHeight); y < Math.ceil((row + 1) * cellHeight) && !green; y++) {
          const index = (y * image.width + x) * 4;
          green = image.data[index + 1]! > 110 && image.data[index]! < 110 && image.data[index + 2]! < 110;
        }
        if (green) {
          run++;
          continue;
        }
        if (run >= 5) starts.push(x - run);
        run = 0;
      }
      if (run >= 5) starts.push(image.width - run);
      return starts;
    };
    const [origin, far] = blockStarts(0);
    assert.ok(origin !== undefined && far !== undefined, "ruler not found");
    const cellWidth = (far - origin) / (size.cols - 1);
    const painted = clusters.map((_, index) => Math.round(((blockStarts(index + 1)[0] ?? -1) - origin) / cellWidth));
    const wanted = expected.cells.slice(1).map((row) => row.findIndex((cell) => cell.text === "█"));
    assert.deepEqual(painted, wanted);
  });
}

test("dom clips a grapheme to the cells it occupies", { timeout: 30_000 }, async (t) => {
  const size = { ...grid, rows: 2 };
  const page = await pages({ ...size, renderer: "dom" });
  t.after(() => page.close());
  // The virama after a wide base reaches past the two cells; Ghostty clips a grapheme to its cell.
  await page.write(clear + "中\u094d\r\nक\u094d\u0915");
  const image = PNG.sync.read((await page.screenshot()).png);
  const boundary = Math.ceil((2 * image.width) / size.cols);
  let ink = 0;
  for (let y = 0; y < image.height; y++) {
    for (let x = boundary; x < image.width; x++) {
      const index = (y * image.width + x) * 4;
      if (image.data[index]! > 40 || image.data[index + 1]! > 40 || image.data[index + 2]! > 40) ink++;
    }
  }
  assert.equal(ink, 0);
});

test("a narrowing resize blanks the cut half of a wide character like Ghostty", { timeout: 60_000 }, async (t) => {
  const size = { ...grid, rows: 4 };
  const core = await createHeadlessEngine(size);
  t.after(() => core.close());
  const page = await pages({ ...size, renderer: "dom" });
  t.after(() => page.close());
  const styles = (frame: TerminalSnapshot) =>
    frame.cells.map((row) =>
      row
        .map(
          (cell) =>
            `${cell.text}:${cell.width}:${cell.fg}/${cell.bg}${cell.bold ? "b" : ""}${cell.italic ? "i" : ""}${cell.underline ? "u" : ""}${cell.inverse ? "v" : ""}`
        )
        .join("|")
    );
  const check = async (frameId: number) => {
    const expected = await core.snapshot(frameId);
    const actual = await page.snapshot(frameId);
    assert.deepEqual(actual.lines, expected.lines);
    assert.deepEqual(styles(actual), styles(expected));
    assert.deepEqual([actual.cursor.x, actual.cursor.y], [expected.cursor.x, expected.cursor.y]);
  };
  let frame = 0;
  for (const pen of ["", "\x1b[31m", "\x1b[41m", "\x1b[7m", "\x1b[1;44m", "\x1b[48;2;10;20;30m", "\x1b[4m"]) {
    for (const cols of [3, 4, 5]) {
      const input = clear + `${pen}中中中\x1b[0m`;
      await core.write(input);
      await page.write(input);
      await core.resize(cols, size.rows);
      await page.resize(cols, size.rows);
      await check(++frame);
      await core.resize(size.cols, size.rows);
      await page.resize(size.cols, size.rows);
    }
  }
  // The primary screen is reflowed while the alternate screen is active.
  for (const cols of [3, 5]) {
    const input = clear + "\x1b[41m中中中\x1b[0m\x1b[?1049h";
    await core.write(input);
    await page.write(input);
    await core.resize(cols, size.rows);
    await page.resize(cols, size.rows);
    await core.write("\x1b[?1049l");
    await page.write("\x1b[?1049l");
    await check(++frame);
    await core.resize(size.cols, size.rows);
    await page.resize(size.cols, size.rows);
  }
  // Inserting on the second half of a wide character leaves a blank with the erase attributes.
  for (const body of [
    "\x1b[7m中\b\x1b[1@",
    "\x1b[41m中\b\x1b[1@",
    "\x1b[7mA中中\b\x1b[2@X",
    "\x1b[4;31m中中\b\x1b[3@",
  ]) {
    await core.write(clear + body);
    await page.write(clear + body);
    await check(++frame);
  }
});

test("shrinking the rows keeps the lines Ghostty keeps", { timeout: 60_000 }, async (t) => {
  const size = { ...grid, rows: 6 };
  const core = await createHeadlessEngine(size);
  t.after(() => core.close());
  const page = await pages({ ...size, renderer: "dom" });
  t.after(() => page.close());
  const cells = (frame: TerminalSnapshot) =>
    frame.cells.map((row) => row.map((cell) => `${cell.text}:${cell.width}`).join("|"));
  const five = "a\r\nb\r\nc\r\nd\r\ne";
  const six = `${five}\r\nf`;
  // Ghostty drops blank lines below the cursor and then moves the top line into scrollback, keeping
  // the cursor on its own line; xterm drops the last line whenever the cursor is above it.
  const cases: [string, string, [number, number], string][] = [
    ["cursor on the last line", five, [12, 4], "X"],
    ["cursor at the top", `${five}\x1b[1;1H`, [12, 4], "X"],
    ["cursor in the middle", `${five}\x1b[4;1H`, [12, 4], "X"],
    ["no trailing blank line", `${six}\x1b[3;1H`, [12, 4], "X"],
    ["blank lines below the cursor", "a\r\nb", [12, 2], "X"],
    ["blank lines below the cursor, cursor at the top", "a\r\nb\x1b[1;1H", [12, 2], "X"],
    ["cursor on a blank line", `${five}\x1b[6;1H`, [12, 4], "X"],
    ["one row", "a", [12, 2], "X"],
    ["pending wrap", "abcdefghijkl", [12, 4], "X"],
    ["saved cursor follows its line", `${five}\x1b7\x1b[1;1H`, [12, 4], "\x1b8X"],
    ["saved cursor on the last line", `${five}\x1b7`, [12, 4], "\x1b8X"],
    ["saved cursor pushed out", `${six}\x1b[3;1H\x1b7`, [12, 2], "\x1b8X"],
    ["saved cursor, alternate screen", `${five}\x1b7\x1b[1;1H\x1b[?1047h`, [12, 4], "\x1b[?1047l\x1b8X"],
    ["alternate screen", `\x1b[?1047h${six}\x1b[3;1H`, [12, 2], "X"],
    ["alternate screen, cursor at the top", `\x1b[?1047h${six}\x1b[1;1H`, [12, 4], "X"],
    ["narrower columns", `${six}\x1b[3;1H`, [8, 4], "X"],
    ["wider columns", six, [20, 4], "X"],
    ["wrapped line", "abcdefghijklmnopqrstuvwx\x1b[2;1H", [12, 4], "X"],
  ];
  let frame = 0;
  for (const [name, content, [cols, rows], tail] of cases) {
    await core.write(`\x1bc${content}`);
    await page.write(`\x1bc${content}`);
    await core.resize(cols, rows);
    await page.resize(cols, rows);
    await core.write(tail);
    await page.write(tail);
    const expected = await core.snapshot(++frame);
    const actual = await page.snapshot(frame);
    assert.deepEqual(actual.lines, expected.lines, name);
    assert.deepEqual(cells(actual), cells(expected), name);
    assert.deepEqual([actual.cursor.x, actual.cursor.y], [expected.cursor.x, expected.cursor.y], name);
    await core.resize(size.cols, size.rows);
    await page.resize(size.cols, size.rows);
  }
});

test("growing the rows carries the saved cursor like Ghostty", { timeout: 60_000 }, async (t) => {
  const size = { ...grid, rows: 6 };
  const core = await createHeadlessEngine(size);
  t.after(() => core.close());
  const page = await pages({ ...size, renderer: "dom" });
  t.after(() => page.close());
  const cells = (frame: TerminalSnapshot) =>
    frame.cells.map((row) => row.map((cell) => `${cell.text}:${cell.width}`).join("|"));
  const scrolled = "1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n7\r\na\r\nb\r\nc\r\nd\r\ne";
  // Lines come back from scrollback only while the cursor is on the last line, and the saved cursor
  // follows its own line down.
  const cases: [string, string, [number, number], string][] = [
    ["cursor on the last line", scrolled, [12, 9], "X"],
    ["cursor at the top", `${scrolled}\x1b[1;1H`, [12, 9], "X"],
    ["cursor one row up", `${scrolled}\x1b[5;1H`, [12, 9], "X"],
    ["saved cursor on the last line", `${scrolled}\x1b7`, [12, 9], "\x1b8X"],
    ["saved cursor in the middle", `${scrolled}\x1b[3;1H\x1b7`, [12, 9], "\x1b[3;1H\x1b8X"],
    ["saved cursor, alternate screen", `${scrolled}\x1b7\x1b[?1049h`, [12, 9], "\x1b[?1049l\x1b8X"],
    ["no scrollback", "a\r\nb\r\nc\r\nd\r\ne", [12, 9], "X"],
    ["fewer rows of scrollback than the growth", "1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n7\r\na", [12, 9], "\x1b7\x1b8X"],
  ];
  let frame = 0;
  for (const [name, content, [cols, rows], tail] of cases) {
    await core.write(`\x1bc${content}`);
    await page.write(`\x1bc${content}`);
    await core.resize(cols, rows);
    await page.resize(cols, rows);
    await core.write(tail);
    await page.write(tail);
    const expected = await core.snapshot(++frame);
    const actual = await page.snapshot(frame);
    assert.deepEqual(actual.lines, expected.lines, name);
    assert.deepEqual(cells(actual), cells(expected), name);
    assert.deepEqual([actual.cursor.x, actual.cursor.y], [expected.cursor.x, expected.cursor.y], name);
    await core.resize(size.cols, size.rows);
    await page.resize(size.cols, size.rows);
  }
});

/** The page hook's own width and join decisions, taken without a browser. */
function pageUnicode(table: VisualWidths): {
  provider: IUnicodeVersionProvider;
  decoder: { decode(input: string, target: Uint32Array): number };
  setGraphemes(on: boolean): void;
} {
  const scope = globalThis as unknown as { window?: { __tuilensInstallWidths?(terminal: Terminal): IDisposable } };
  const previous = scope.window;
  scope.window = {};
  try {
    installVisualWidths(table);
    let provider: IUnicodeVersionProvider | undefined;
    let setMode: ((params: number[]) => boolean) | undefined;
    let resetMode: ((params: number[]) => boolean) | undefined;
    const listener: IDisposable = { dispose() {} };
    const line = { getString: () => "", getWidth: () => 1, setCellFromCodepoint() {} };
    const decoder = { decode: (): number => 0 };
    const terminal = {
      cols: 8,
      rows: 1,
      unicode: {
        register(value: IUnicodeVersionProvider) {
          provider = value;
        },
        activeVersion: "",
      },
      parser: {
        registerCsiHandler(id: { prefix?: string; final: string }, handler: (params: number[]) => boolean) {
          if (id.prefix === "?" && id.final === "h") setMode = handler;
          if (id.prefix === "?" && id.final === "l") resetMode = handler;
          return listener;
        },
        registerEscHandler: () => listener,
      },
      onResize: () => listener,
      _core: {
        _inputHandler: {
          print() {},
          _parser: { precedingJoinState: 0 },
          _stringDecoder: decoder,
          _parseBuffer: new Uint32Array(4096),
          _coreService: { decPrivateModes: { wraparound: true }, modes: { insertMode: false } },
          eraseInLine: () => true,
          eraseInDisplay: () => true,
          insertChars: () => true,
          reverseIndex: () => true,
          saveCursor: () => true,
          restoreCursor: () => true,
          _eraseAttrData: () => null,
          _activeBuffer: { x: 0, y: 0, ybase: 0, scrollTop: 0, lines: { length: 1, get: () => line } },
          _curAttrData: null,
        },
      },
    };
    scope.window.__tuilensInstallWidths?.(terminal as unknown as Terminal);
    assert.ok(provider);
    return {
      provider,
      decoder,
      setGraphemes: (on) => {
        (on ? setMode : resetMode)?.([2027]);
      },
    };
  } finally {
    if (previous === undefined) delete scope.window;
    else scope.window = previous;
  }
}

test("the page decoder keeps a carried surrogate inside its target", async () => {
  const { decoder } = pageUnicode(await visualWidths());
  const first = new Uint32Array(4);
  assert.equal(decoder.decode("\ud800\ud83d", first), 1);
  assert.deepEqual([...first.subarray(0, 1)], [0xd800]);
  // The carried high surrogate makes one more code point than the write has code units.
  const second = new Uint32Array(5);
  assert.equal(decoder.decode("AAAA#", second), 5);
  assert.deepEqual([...second], [0xd83d, 0x41, 0x41, 0x41, 0x41]);
  // The code point that did not fit waits for the next call instead of being lost.
  const third = new Uint32Array(5);
  assert.equal(decoder.decode("", third), 1);
  assert.deepEqual([...third.subarray(0, 1)], [0x23]);
  const plain = new Uint32Array(8);
  assert.equal(decoder.decode("\ufeffA\u{1F469}", plain), 3);
  assert.deepEqual([...plain.subarray(0, 3)], [0xfeff, 0x41, 0x1f469]);
});

interface PageCell {
  text: string;
  width: number;
  state: number;
}

/** Cells the page hook writes for a run of code points that never wraps. */
function pageCells(provider: IUnicodeVersionProvider, cps: number[]): PageCell[] {
  const cells: PageCell[] = [];
  for (const cp of cps) {
    const previous = cells[cells.length - 1];
    const info = provider.charProperties(cp, previous ? previous.state : 0);
    if (info & 1) {
      assert.ok(previous && cp > 0xff, `U+${cp.toString(16)} cannot join without a cell`);
      previous.text += String.fromCodePoint(cp);
      previous.width = (info >> 1) & 3;
      previous.state = info;
    } else {
      const width = provider.wcwidth(cp);
      if (width === 0) continue;
      cells.push({ text: String.fromCodePoint(cp), width, state: info });
    }
  }
  return cells;
}

const MARK = "!";
const label = (cps: number[]): string =>
  cps.map((cp) => `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`).join(" ");

/** Every row must match the Ghostty terminal cell by cell, up to the marker that follows the row. */
function assertTerminalRows(vt: GhosttyVt, provider: IUnicodeVersionProvider, rows: number[][], reset = "\x1bc"): void {
  vt.write(reset + rows.map((row) => `${String.fromCodePoint(...row)}${MARK}`).join("\r\n"));
  vt.prepareViewport();
  for (let y = 0; y < rows.length; y++) {
    let x = 0;
    for (const cell of pageCells(provider, rows[y]!)) {
      const actual = vt.cell(x, y);
      const text = actual.text;
      const width = actual.width;
      assert.equal(`${text}:${width}`, `${cell.text}:${cell.width}`, `${label(rows[y]!)} at column ${x}`);
      if (cell.width === 2) {
        assert.equal(vt.cell(x + 1, y).width, 0, `${label(rows[y]!)} needs a continuation cell`);
        x += 2;
      } else x += 1;
    }
    const marker = vt.cell(x, y);
    assert.equal(`${marker.text}:${marker.width}`, `${MARK}:1`, `${label(rows[y]!)} marker`);
  }
}

test("the page hook lays out every code point like the Ghostty terminal in every grapheme state", {
  timeout: 600_000,
}, async () => {
  const table = await visualWidths();
  assert.equal(await visualWidths(), table);
  const { provider } = pageUnicode(table);
  const { changes, values } = table;
  const ids = new Uint8Array(0x110000);
  for (const [index, [start, value]] of changes.entries()) ids.fill(value, start, changes[index + 1]?.[0]);
  // Each prefix leaves the cursor behind a cell that holds it; the sweep then covers every follower.
  const curated: { prefix: number[]; suffix?: number[] }[] = [
    { prefix: [] }, // nothing in front
    { prefix: [0x41] }, // a narrow base
    { prefix: [0x4e2d] }, // a wide base
    { prefix: [0x1100] }, // Hangul L
    { prefix: [0x1100, 0x1161] }, // L V
    { prefix: [0x1100, 0x1161, 0x11a8] }, // L V T
    { prefix: [0xac00] }, // LV
    { prefix: [0xac01] }, // LVT
    { prefix: [0x600] }, // Prepend
    { prefix: [0x1f1e8] }, // one regional indicator
    { prefix: [0x1f1e8, 0x1f1f3] }, // a flag
    { prefix: [0x41, 0x200d] }, // ZWJ after a plain base
    { prefix: [0x1f469, 0x200d] }, // ZWJ after a pictograph
    { prefix: [0x1f469, 0x301] }, // pictograph and a mark
    { prefix: [0x1f4bb, 0x94d] }, // pictograph and a virama
    { prefix: [0x1f4bb, 0x94d, 0x301] }, // pictograph, virama and a mark
    { prefix: [0x1f4bb, 0x94d, 0x200d] }, // pictograph, virama and ZWJ: linker and pictograph state together
    { prefix: [0x915, 0x94d] }, // consonant and virama
    { prefix: [0x915, 0x94d, 0x301] }, // consonant, virama and a mark
    { prefix: [0x915, 0x94d, 0x200d] }, // consonant, virama and ZWJ
    { prefix: [0x1f44d] }, // emoji modifier base
    { prefix: [0x1f44d, 0x1f3fd] }, // modifier sequence
    { prefix: [0x2764, 0xfe0f] }, // variation base with VS16
    { prefix: [0x600, 0xfeff] }, // Prepend with U+FEFF
    { prefix: [0x1100, 0x16d63] }, // Hangul L with a Kirat Rai vowel sign
    { prefix: [0x1f1e8, 0x301] }, // regional indicator and a mark
    { prefix: [], suffix: [0xfe0f] }, // the swept code point as a variation base
    { prefix: [], suffix: [0xfe0e] },
    // Cells that end in a class the prefixes above only reach through a join.
    { prefix: [0x903] }, // a spacing mark that starts a line on its own
    { prefix: [0x41, 0x903] }, // a spacing mark that widened a narrow base
    { prefix: [0x915] }, // a consonant
    { prefix: [0x600, 0x915] }, // Prepend and a consonant
    { prefix: [0x1b44] }, // a linker that starts a line on its own
    { prefix: [0x41, 0x1b44] }, // a linker that widened a narrow base
    { prefix: [0x1b44, 0x9be] }, // linker and a mark
    { prefix: [0x1cf5] }, // a linker outside the Indic conjunct rule
    { prefix: [0x600, 0x1cf5] },
    { prefix: [0x9be] }, // a mark with a width of its own
    { prefix: [0x302e] }, // a wide mark
    { prefix: [0x2764] }, // a narrow pictograph and variation base
    { prefix: [0x231a] }, // a wide pictograph and variation base
    { prefix: [0x1f02c] }, // a narrow pictograph
    { prefix: [0x1f0cf] }, // a wide pictograph
    { prefix: [0x261d] }, // a narrow emoji modifier base and variation base
    { prefix: [0x270a] }, // a wide emoji modifier base and variation base
    { prefix: [0x1f385] }, // an emoji modifier base
    { prefix: [0x1f3fb] }, // an emoji modifier that starts a line on its own
    { prefix: [0x261d, 0x9be] }, // pictograph and a mark
  ];
  // Walk the hook's own state machine with one representative per class, cell width and variation
  // bit. Whatever the curated prefixes do not reach gets a prefix of its own, so a rule that only
  // differs in one state cannot slip through.
  const representatives: number[] = [];
  for (let cls = 0; cls < 18; cls++) {
    const found = new Set<number>();
    for (let cp = 0x100; cp <= 0x10ffff && found.size < 6; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const value = values[ids[cp]!] ?? 0;
      const kind = (value & 3) | (value & 0x80);
      if (((value >> 2) & 31) === cls && !found.has(kind)) {
        found.add(kind);
        representatives.push(cp);
      }
    }
  }
  // The bits the hook reads in grapheme mode: cell width, class, break state, variation base.
  const DECISION = 6 | (31 << 3) | (7 << 8) | (1 << 11);
  const reached = new Map<number, number[]>();
  const queue: { prefix: number[]; state: number }[] = [];
  for (const cp of representatives) {
    if (provider.wcwidth(cp) === 0) continue;
    const state = provider.charProperties(cp, 0);
    if (!reached.has(state & DECISION)) {
      reached.set(state & DECISION, [cp]);
      queue.push({ prefix: [cp], state });
    }
  }
  while (queue.length) {
    const { prefix, state } = queue.shift()!;
    for (const cp of representatives) {
      const info = provider.charProperties(cp, state);
      if (!(info & 1) && provider.wcwidth(cp) === 0) continue;
      if (!reached.has(info & DECISION)) {
        const next = [...prefix, cp];
        reached.set(info & DECISION, next);
        queue.push({ prefix: next, state: info });
      }
    }
  }
  const covered = new Set<number>();
  for (const { prefix } of curated) {
    const last = pageCells(provider, prefix).at(-1);
    if (last) covered.add(last.state & DECISION);
  }
  const contexts: { prefix: number[]; suffix?: number[] }[] = [
    ...curated,
    ...[...reached].filter(([key]) => !covered.has(key)).map(([, prefix]) => ({ prefix })),
  ];
  const rows = 2048;
  const vt = new GhosttyVt(8, rows, 0);
  try {
    for (const { prefix, suffix = [] } of contexts) {
      const batch: number[][] = [];
      for (let cp = 0x20; cp <= 0x10ffff; cp++) {
        if ((cp >= 0x7f && cp < 0xa0) || (cp >= 0xd800 && cp <= 0xdfff)) continue;
        batch.push([...prefix, cp, ...suffix]);
        if (batch.length === rows) {
          assertTerminalRows(vt, provider, batch);
          batch.length = 0;
        }
      }
      assertTerminalRows(vt, provider, batch);
    }
  } finally {
    vt.dispose();
  }
});

test("the page hook lays out every code point like Ghostty with mode 2027 off", { timeout: 300_000 }, async () => {
  const { provider, setGraphemes } = pageUnicode(await visualWidths());
  setGraphemes(false);
  const rows = 2048;
  const vt = new GhosttyVt(8, rows, 0);
  try {
    for (const prefix of [
      [], // nothing in front
      [0x41], // a narrow base
      [0x4e2d], // a wide base
      [0x1f4bb], // an extended pictograph: a variation selector attaches
      [0x2764], // a narrow pictograph
      [0x1f44d], // an emoji modifier base is not an extended pictograph
      [0x600], // Prepend
    ]) {
      const batch: number[][] = [];
      for (let cp = 0x20; cp <= 0x10ffff; cp++) {
        if ((cp >= 0x7f && cp < 0xa0) || (cp >= 0xd800 && cp <= 0xdfff)) continue;
        batch.push([...prefix, cp]);
        if (batch.length === rows) {
          assertTerminalRows(vt, provider, batch, "\x1bc\x1b[?2027l");
          batch.length = 0;
        }
      }
      assertTerminalRows(vt, provider, batch, "\x1bc\x1b[?2027l");
    }
  } finally {
    vt.dispose();
  }
});

test("the page hook lays out short sequences of representative code points like Ghostty", {
  timeout: 60_000,
}, async () => {
  const { provider } = pageUnicode(await visualWidths());
  const alphabet = [
    0x41, 0x23, 0x31, 0xa9, 0xad, 0x430, 0x4e2d, 0x600, 0x1f1e8, 0x903, 0x11720, 0x1100, 0x1161, 0x11a8, 0xac00, 0xac01,
    0x200d, 0x200c, 0x1f4bb, 0x1f469, 0x1f44d, 0x1f3fd, 0x301, 0x16d63, 0xfe0f, 0xfe0e, 0x94d, 0x1cf5, 0x915, 0xfeff,
    0x200b, 0x2764,
  ];
  const rows = 2048;
  const vt = new GhosttyVt(8, rows, 0);
  try {
    const batch: number[][] = [];
    for (const first of alphabet) {
      assertTerminalRows(vt, provider, [[first]]);
      for (const second of alphabet) {
        for (const third of alphabet) {
          batch.push([first, second, third]);
          if (batch.length === rows) {
            assertTerminalRows(vt, provider, batch);
            batch.length = 0;
          }
        }
      }
    }
    assertTerminalRows(vt, provider, batch);
  } finally {
    vt.dispose();
  }
});

test("the break table matches the libghostty-vt grapheme function for every class pair", {
  timeout: 30_000,
}, async () => {
  const { provider } = pageUnicode(await visualWidths());
  const api = new WebAssembly.Instance(ghosttyModule()).exports as {
    memory: WebAssembly.Memory;
    ghostty_wasm_alloc(length: number): number;
    ghostty_wasm_free(pointer: number, length: number): void;
    ghostty_unicode_grapheme_width(codepoints: number, length: number, width: number): number;
  };
  const scratch = api.ghostty_wasm_alloc(64);
  try {
    const sequence = new Uint32Array(api.memory.buffer, scratch, 16);
    const cluster = (cps: number[]): number => {
      for (const [index, cp] of cps.entries()) sequence[index] = cp;
      return api.ghostty_unicode_grapheme_width(scratch, cps.length, scratch + 60);
    };
    const classes = [
      0x4e2d, 0x600, 0x1f1e8, 0x903, 0x1100, 0x1161, 0x11a8, 0xac00, 0xac01, 0x200d, 0x200c, 0x1f4bb, 0x1f44d, 0x1f3fd,
      0x301, 0x94d, 0x1cf5, 0x915,
    ];
    const prefixes = [
      [],
      [0x1f4bb, 0x301],
      [0x1f4bb, 0x200d],
      [0x1f4bb, 0x94d],
      [0x1f4bb, 0x94d, 0x301],
      [0x1f4bb, 0x94d, 0x200d],
      [0x915, 0x94d],
      [0x915, 0x94d, 0x301],
      [0x915, 0x94d, 0x200d],
      [0x1f1e8],
      [0x1f1e8, 0x1f1e8],
      [0x1f1e8, 0x301],
      [0x1f44d, 0x1f3fd],
    ];
    let compared = 0;
    for (const prefix of prefixes) {
      for (const first of classes) {
        const cells = pageCells(provider, [...prefix, first]);
        const cell = cells[cells.length - 1];
        const text = String.fromCodePoint(first);
        if (!cell || !cell.text.endsWith(text)) {
          // A zero-width code point that joins nothing is dropped, so it cannot continue a cluster either.
          assert.equal(provider.wcwidth(first), 0, label([...prefix, first]));
          assert.ok(cluster([...prefix, first]) <= Math.max(prefix.length, 1), label([...prefix, first]));
          continue;
        }
        // The pair is read inside the prefix cluster when `first` joined it, and on its own otherwise.
        const inCluster = prefix.length > 0 && cluster([...prefix, first]) > prefix.length;
        assert.equal(inCluster, cell.text.length > text.length, label([...prefix, first]));
        for (const second of classes) {
          const joined: boolean = (provider.charProperties(second, cell.state) & 1) === 1;
          const length = inCluster ? cluster([...prefix, first, second]) : cluster([first, second]);
          const expected = length === (inCluster ? prefix.length : 0) + 2;
          assert.equal(joined, expected, `${label([...prefix, first, second])}: cluster ${length}, joined ${joined}`);
          compared++;
        }
      }
    }
    assert.equal(compared, 3672);
  } finally {
    api.ghostty_wasm_free(scratch, 64);
  }
});
