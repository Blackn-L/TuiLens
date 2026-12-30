import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { PNG } from "pngjs";
import { findText } from "../src/core/locator.js";
import type { TerminalEngine } from "../src/core/types.js";
import { createBrowserEngine } from "../src/engine/browser-engine.js";
import { createHeadlessEngine } from "../src/engine/headless-core.js";

async function terminal(t: TestContext, cols: number, rows: number, scrollback = 3) {
  const engine = await createHeadlessEngine({ cols, rows, scrollback, onData() {} });
  t.after(() => engine.close());
  return engine;
}

async function checkScreen(engine: TerminalEngine, lines: string[], x: number, y: number, history: string[] = []) {
  const frame = await engine.snapshot(1, { scrollback: 10 });
  assert.deepEqual(frame.lines, lines);
  assert.deepEqual(frame.scrollback, history);
  assert.deepEqual([frame.cursor.x, frame.cursor.y], [x, y]);
  assert.deepEqual((await engine.state()).cursor, frame.cursor);
  return frame;
}

async function checkMatch(engine: TerminalEngine, text: string, x: number, y: number, width = text.length) {
  const matches = [{ text, region: { x, y, width, height: 1 } }];
  assert.deepEqual(findText(await engine.snapshot(2), text), matches);
  assert.deepEqual(await engine.probeText!(text), { count: 1, matches });
}

test("widening reflows only the retained suffix of a completed wrapped line", async (t) => {
  const engine = await terminal(t, 4, 2, 1);
  await engine.write("AAAABBBBCCCCDDDD\r\nE");
  await checkScreen(engine, ["DDDD", "E"], 1, 1, ["CCCC"]);
  await engine.resize(16, 2);
  await checkScreen(engine, ["CCCCDDDD", "E"], 1, 1);
  await checkMatch(engine, "DDDD", 4, 0);
  await engine.resize(4, 2);
  await engine.resize(12, 4);
  await engine.write("!");
  await checkScreen(engine, ["CCCCDDDD", "E!", "", ""], 2, 1);
  assert.equal(await engine.hasText!("AAAA"), false);
  assert.equal((await engine.probeText!("BBBB"))?.count, 0);
});

test("the wrapped cursor line stays in physical rows across the history boundary", async (t) => {
  const engine = await terminal(t, 8, 2, 1);
  await engine.write("ERASED!!visible!display1display2");
  await engine.resize(24, 2);
  await checkScreen(engine, ["display1", "display2"], 8, 1, ["visible!"]);
  await engine.write("!");
  await checkMatch(engine, "display2!", 0, 1);
  await engine.resize(32, 5);
  const frame = await checkScreen(engine, ["visible!", "display1", "display2!", "", ""], 9, 2);
  assert.deepEqual(findText(frame, "ERASED!!"), []);
  assert.equal(await engine.hasText!("ERASED!!"), false);
  assert.equal((await engine.probeText!("ERASED!!"))?.count, 0);
});

test("resizing an alternate screen respects the retained primary history and saved cursor", async (t) => {
  const engine = await terminal(t, 4, 2, 1);
  await engine.write("ZZZZZZZZZZZZaaaaaaaa\r\nEnd");
  await engine.write("\x1b[?1049h\x1b[H\x1b[1;31malt");
  await engine.resize(8, 2);
  await engine.write("!");
  const alt = await checkScreen(engine, ["alt!", ""], 4, 0);
  assert.equal(alt.modes.alternateScreen, true);
  assert.equal(alt.cells[0]![3]!.fg, "#cd0000");
  await engine.write("\x1b[?1049l");
  await checkScreen(engine, ["aaaaaaaa", "End"], 3, 1);
  await engine.resize(12, 4);
  await engine.write("!");
  await checkScreen(engine, ["aaaaaaaa", "End!", "", ""], 4, 1);
});

for (const alternate of [false, true]) {
  test("history pruning with the primary cursor above the bottom row, alternate=" + alternate, async (t) => {
    const engine = await terminal(t, 4, 3, 1);
    await engine.write("ZZZZZZZZaaaaBBBB\r\nok\r\nC\x1b[2;2H");
    if (alternate) await engine.write("\x1b[?1049h\x1b[Halt");
    await engine.resize(8, 3);
    if (alternate) await engine.write("\x1b[?1049l");
    await engine.write("!");
    await checkScreen(engine, ["aaaaBBBB", "o!", "C"], 2, 1);
  });
}

test("pruning preserves graphemes, SGR, OSC 8 coordinates and the application's saved cursor", async (t) => {
  const engine = await terminal(t, 4, 2, 1);
  const uri = "https://example.org";
  await engine.write("ZZZZZZZZ\x1b[1;31m中e\u0301.\x1b]8;id=one;" + uri + "\x07👩‍💻a!\x1b]8;;\x07\r\nE\x1b7");
  await engine.resize(12, 2);
  await engine.write("\x1b[0m\x1b[H\x1b8!");
  const frame = await checkScreen(engine, ["中e\u0301.👩‍💻a!", "E!"], 2, 1);
  assert.deepEqual(frame.links, [{ uri, id: "one", text: "👩‍💻a!", region: { x: 4, y: 0, width: 4, height: 1 } }]);
  assert.equal(frame.cells[1]![1]!.fg, "#cd0000");
  assert.equal(frame.cells[1]![1]!.bold, true);
  assert.equal(frame.cells[0]![5]!.width, 0);
  await checkMatch(engine, "e\u0301.👩‍💻", 2, 0, 4);
});

test("OSC 8 reflows across wide spacer heads and merges only contiguous matching cells", async (t) => {
  const engine = await terminal(t, 8, 5);
  const uri = "https://example.org/reflow";
  await engine.write("ab\x1b]8;id=a;" + uri + "\x07c中d界\x1b]8;;\x07\r\nZ");
  await engine.resize(4, 5);
  const narrow = await engine.snapshot(1);
  assert.deepEqual(narrow.lines, ["abc", "中d", "界", "Z", ""]);
  assert.deepEqual(narrow.links, [
    { uri, id: "a", text: "c", region: { x: 2, y: 0, width: 1, height: 1 } },
    { uri, id: "a", text: "中d", region: { x: 0, y: 1, width: 3, height: 1 } },
    { uri, id: "a", text: "界", region: { x: 0, y: 2, width: 2, height: 1 } },
  ]);
  await engine.resize(12, 5);
  assert.deepEqual((await engine.snapshot(2, { cells: false })).links, [
    { uri, id: "a", text: "c中d界", region: { x: 2, y: 0, width: 6, height: 1 } },
  ]);
  await engine.write("\x1b[1;6HX");
  assert.deepEqual((await engine.snapshot(3)).links, [
    { uri, id: "a", text: "c中", region: { x: 2, y: 0, width: 3, height: 1 } },
    { uri, id: "a", text: "界", region: { x: 6, y: 0, width: 2, height: 1 } },
  ]);
});

test("OSC 8 keeps only the retained rows of a link spanning the pruning boundary", async (t) => {
  const engine = await terminal(t, 4, 2, 1);
  const uri = "https://example.org/same";
  await engine.write("\x1b]8;id=evicted;" + uri + "\x07xxxx\x1b]8;;\x07");
  await engine.write("\x1b]8;id=kept;" + uri + "\x07yyyyxxxxabcd\x1b]8;;\x07\r\nZ");
  await engine.resize(12, 2);
  assert.deepEqual((await engine.snapshot(1)).links, [
    { uri, id: "kept", text: "xxxxabcd", region: { x: 0, y: 0, width: 8, height: 1 } },
  ]);
});

test("OSC 8 follows soft wraps and scrolling before resize with zero public scrollback", async (t) => {
  const engine = await terminal(t, 4, 2, 0);
  const uri = "https://example.org";
  await engine.write("ZZZZZZZZ\x1b]8;id=x;" + uri + "\x07ABCDEFGHIJK\x1b]8;;\x07\r\np");
  const expected = [{ uri, id: "x", text: "IJK", region: { x: 0, y: 0, width: 3, height: 1 } }];
  assert.deepEqual((await checkScreen(engine, ["IJK", "p"], 1, 1)).links, expected);
  await engine.resize(3, 2);
  assert.deepEqual((await checkScreen(engine, ["IJK", "p"], 1, 1)).links, expected);
  await engine.resize(12, 6);
  assert.deepEqual((await checkScreen(engine, ["IJK", "p", "", "", "", ""], 1, 1)).links, expected);
  assert.equal(await engine.hasText!("ZZZZ"), false);
  assert.equal((await engine.probeText!("EFGH"))?.count, 0);
});

test("OSC 8 drops scrolled-off IDs before growing a zero-scrollback screen", async (t) => {
  const engine = await terminal(t, 4, 2, 0);
  const uri = "https://example.org";
  await engine.write("\x1b]8;id=old;" + uri + "\x07中ab\x1b]8;;\x07\r\nnext\r\n");
  await engine.write("\x1b]8;id=new;" + uri + "\x07中ab\x1b]8;;\x07\r\np");
  const expected = [{ uri, id: "new", text: "中ab", region: { x: 0, y: 0, width: 4, height: 1 } }];
  assert.deepEqual((await checkScreen(engine, ["中ab", "p"], 1, 1)).links, expected);
  await engine.resize(4, 5);
  assert.deepEqual((await checkScreen(engine, ["中ab", "p", "", "", ""], 1, 1)).links, expected);
});

test("OSC 8 keeps visible IDs through page eviction and ED3 with zero public scrollback", async (t) => {
  const engine = await terminal(t, 80, 2, 0);
  const uri = "https://example.org";
  const link = (id: string) => "\x1b]8;id=" + id + ";" + uri + "\x07abc\x1b]8;;\x07";
  await engine.write(link("old") + "\r\n".repeat(1500) + link("visible") + "\r\np");
  const expected = [{ uri, id: "visible", text: "abc", region: { x: 0, y: 0, width: 3, height: 1 } }];
  assert.deepEqual((await checkScreen(engine, ["abc", "p"], 1, 1)).links, expected);
  await engine.write("\x1b[3J");
  assert.deepEqual((await checkScreen(engine, ["abc", "p"], 1, 1)).links, expected);
  await engine.resize(80, 4);
  assert.deepEqual((await checkScreen(engine, ["abc", "p", "", ""], 1, 1)).links, expected);
});

test("OSC 8 keeps a linked suffix when narrowing evicts its row origin without scrollback", async (t) => {
  const engine = await terminal(t, 8, 2, 0);
  const uri = "https://example.org/suffix";
  await engine.write("\x1b]8;id=suffix;" + uri + "\x07abc中d界\x1b]8;;\x07\r\nZ");
  await engine.resize(4, 3);
  const frame = await checkScreen(engine, ["中d", "界", "Z"], 1, 2);
  assert.deepEqual(frame.links, [
    { uri, id: "suffix", text: "中d", region: { x: 0, y: 0, width: 3, height: 1 } },
    { uri, id: "suffix", text: "界", region: { x: 0, y: 1, width: 2, height: 1 } },
  ]);
});

test("OSC 8 stays open across a resize, with screen-local coordinates and independent IDs", async (t) => {
  const engine = await terminal(t, 4, 4);
  const uri = "https://example.org/open";
  await engine.write("aaaa\x1b]8;id=one;" + uri + "\x07中b");
  await engine.resize(10, 4);
  await engine.write("c\x1b]8;;\x07");
  assert.deepEqual((await engine.snapshot(1)).links, [
    { uri, id: "one", text: "中bc", region: { x: 0, y: 1, width: 4, height: 1 } },
  ]);
  await engine.write("\x1b[?1049h\x1b[2;1H\x1b]8;id=two;" + uri + "\x07中bc\x1b]8;;\x07");
  await engine.resize(12, 4);
  assert.deepEqual((await engine.snapshot(2)).links, [
    { uri, id: "two", text: "中bc", region: { x: 0, y: 1, width: 4, height: 1 } },
  ]);
  await engine.write("\x1b[?1049l");
  assert.equal((await engine.snapshot(3)).links, undefined);
});

test("narrowing reflows the first retained row after losing its wrap predecessor without scrollback", async (t) => {
  const engine = await terminal(t, 8, 4, 0);
  await engine.write([..."ABCDEFG"].map((letter) => letter.repeat(8)).join("") + "\r\n0123456");
  await engine.resize(4, 7);
  await checkScreen(engine, ["EEEE", "EEEE", "FFFF", "FFFF", "GGGG", "GGGG", "0123"], 3, 6);
});

test("narrowing reflows both halves of the first retained history row after pruning", async (t) => {
  const engine = await terminal(t, 8, 4, 1);
  await engine.write([..."ABCDEFGHIJK"].map((letter) => letter.repeat(8)).join("") + "\r\n0123456");
  await engine.resize(4, 9);
  await checkScreen(engine, ["HHHH", "HHHH", "IIII", "IIII", "JJJJ", "JJJJ", "KKKK", "KKKK", "0123"], 3, 8);
});

test("narrowing clips the cursor line and clamps the next write to the right margin", async (t) => {
  const engine = await terminal(t, 12, 4);
  await engine.write("abcdefghij");
  await engine.resize(8, 4);
  await checkScreen(engine, ["abcdefgh", "", "", ""], 7, 0);
  await engine.write("!");
  await checkScreen(engine, ["abcdefg!", "", "", ""], 8, 0);
  await checkMatch(engine, "!", 7, 0);
  await engine.write("?");
  await checkScreen(engine, ["abcdefg!", "?", "", ""], 1, 1);
});

test("widening keeps the cursor on its wrapped row for subsequent writes and probes", async (t) => {
  const engine = await terminal(t, 8, 3);
  await engine.write("ABCDEFGHIJKLMNO");
  await engine.resize(16, 3);
  await checkScreen(engine, ["ABCDEFGH", "IJKLMNO", ""], 7, 1);
  await engine.write("!");
  await checkMatch(engine, "O!", 6, 1);
});

test("finished lines reflow while the wrapped cursor line retains its row boundaries", async (t) => {
  const grow = await terminal(t, 4, 4);
  await grow.write("01234567\r\nabcdefgh");
  await grow.resize(8, 4);
  await checkScreen(grow, ["01234567", "abcd", "efgh", ""], 4, 2);

  const shrink = await terminal(t, 8, 4);
  await shrink.write("ABCDEFGH\r\nabcdefghij");
  await shrink.resize(4, 4);
  await checkScreen(shrink, ["ABCD", "EFGH", "abcd", "ij"], 2, 3);
});

test("clipping preserves the pen background and the application's wraparound setting", async (t) => {
  const engine = await terminal(t, 8, 3);
  await engine.write("12345678\r\n\x1b[44m12345678abc");
  await engine.resize(4, 3);
  await engine.write("!");
  const frame = await checkScreen(engine, ["5678", "1234", "abc!"], 4, 2, ["1234"]);
  assert.equal(frame.cells[2]![3]!.bg, "#0000ee");

  const nowrap = await terminal(t, 8, 3);
  await nowrap.write("\x1b[?7labcdefgh");
  await nowrap.resize(4, 3);
  await checkScreen(nowrap, ["abcd", "", ""], 3, 0);
  await nowrap.write("!?");
  await checkScreen(nowrap, ["abc?", "", ""], 4, 0);
});

for (const renderer of ["dom", "webgl"] as const) {
  test(renderer + " pixels agree with physical cursor rows, snapshots and locations after resize", {
    timeout: 60_000,
  }, async (t) => {
    const engine = await createBrowserEngine({ cols: 12, rows: 4, renderer, onData() {} });
    t.after(() => engine.close());
    const pixels = async () => PNG.sync.read((await engine.screenshot()).png).data;
    await engine.write("\x1b[?25labcdefghij");
    await engine.resize(8, 4);
    await engine.write("!");
    const narrow = await pixels();
    await checkScreen(engine, ["abcdefg!", "", "", ""], 8, 0);
    await checkMatch(engine, "!", 7, 0);
    await engine.write("\x1b[2J\x1b[Habcdefg!");
    assert.ok(narrow.equals(await pixels()));

    await engine.write("\x1b[2J\x1b[H");
    await engine.resize(8, 3);
    await engine.write("ABCDEFGHIJKLMNO");
    await engine.resize(16, 3);
    await engine.write("!");
    const wide = await pixels();
    await checkScreen(engine, ["ABCDEFGH", "IJKLMNO!", ""], 8, 1);
    await checkMatch(engine, "!", 7, 1);
    await engine.write("\x1b[2J\x1b[HABCDEFGH\r\nIJKLMNO!");
    assert.ok(wide.equals(await pixels()));
    assert.equal(engine.renderer, renderer);
  });
}
