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

/** The page hook's own width and join decisions, taken without a browser. */
function pageUnicode(table: VisualWidths): IUnicodeVersionProvider {
  const scope = globalThis as unknown as { window?: { __tuilensInstallWidths?(terminal: Terminal): IDisposable } };
  const previous = scope.window;
  scope.window = {};
  try {
    installVisualWidths(table);
    let provider: IUnicodeVersionProvider | undefined;
    const listener: IDisposable = { dispose() {} };
    const line = { getString: () => "", getWidth: () => 1, setCellFromCodepoint() {} };
    const terminal = {
      cols: 8,
      rows: 1,
      unicode: {
        register(value: IUnicodeVersionProvider) {
          provider = value;
        },
        activeVersion: "",
      },
      parser: { registerCsiHandler: () => listener, registerEscHandler: () => listener },
      onResize: () => listener,
      _core: {
        _inputHandler: {
          print() {},
          _parser: { precedingJoinState: 0 },
          _stringDecoder: { decode: () => 0 },
          _coreService: { decPrivateModes: { wraparound: true }, modes: { insertMode: false } },
          eraseInLine: () => true,
          eraseInDisplay: () => true,
          insertChars: () => true,
          reverseIndex: () => true,
          saveCursor: () => true,
          restoreCursor: () => true,
          _activeBuffer: { x: 0, y: 0, ybase: 0, lines: { length: 1, get: () => line } },
          _curAttrData: null,
        },
      },
    };
    scope.window.__tuilensInstallWidths?.(terminal as unknown as Terminal);
    assert.ok(provider);
    return provider;
  } finally {
    if (previous === undefined) delete scope.window;
    else scope.window = previous;
  }
}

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
function assertTerminalRows(vt: GhosttyVt, provider: IUnicodeVersionProvider, rows: number[][]): void {
  vt.write("\x1bc" + rows.map((row) => `${String.fromCodePoint(...row)}${MARK}`).join("\r\n"));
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
  timeout: 120_000,
}, async () => {
  const table = await visualWidths();
  assert.equal(await visualWidths(), table);
  const provider = pageUnicode(table);
  // Each prefix leaves the cursor behind a cell that holds it; the sweep then covers every follower.
  const contexts: { prefix: number[]; suffix?: number[] }[] = [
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
    { prefix: [0x1f4bb, 0x94d, 0x301] }, // pictograph, virama and a mark: the last break state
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

test("the page hook lays out short sequences of representative code points like Ghostty", {
  timeout: 60_000,
}, async () => {
  const provider = pageUnicode(await visualWidths());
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
  const provider = pageUnicode(await visualWidths());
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
    assert.equal(compared, 2808);
  } finally {
    api.ghostty_wasm_free(scratch, 64);
  }
});
