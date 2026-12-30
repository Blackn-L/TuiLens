import assert from "node:assert/strict";
import { after, test } from "node:test";
import { PNG } from "pngjs";
import { findText } from "../src/core/locator.js";
import type { TerminalEngine, TerminalSnapshot } from "../src/core/types.js";
import { createBrowserEngine } from "../src/engine/browser-engine.js";
import { ghosttyModule } from "../src/engine/ghostty-vt.js";
import { createHeadlessEngine } from "../src/engine/headless-core.js";
import { createVisualEngineFactory } from "../src/engine/visual-renderer.js";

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
  const width = new WebAssembly.Instance(ghosttyModule()).exports.ghostty_unicode_codepoint_width as (
    cp: number
  ) => number;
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
