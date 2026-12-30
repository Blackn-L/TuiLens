import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { PNG } from "pngjs";
import { createBrowserEngine } from "../src/engine/browser-engine.js";

async function terminal(t: TestContext, cols = 6, rows = 2) {
  const replies: string[] = [];
  const engine = await createBrowserEngine({ cols, rows, renderer: "headless", onData: (data) => replies.push(data) });
  t.after(() => engine.close());
  return { engine, replies };
}

test("EL at pending wrap keeps the last column and reports the insertion point", async (t) => {
  const { engine } = await terminal(t);
  await engine.write("ABCDEF\x1b[K");
  const frame = await engine.snapshot(1);
  assert.deepEqual(frame.lines, ["ABCDEF", ""]);
  assert.equal(frame.cursor.x, 6);
  await engine.write("!");
  assert.deepEqual((await engine.snapshot(2)).lines, ["ABCDEF", "!"]);
});

for (const [glyph, chunks, eraseBelow] of [
  ["中", ["\x1b", "[0", "K"], false],
  ["🚀", ["\x9b", "K"], false],
  ["中", ["\x9b0", "J"], true],
  ["🚀", ["\x1b[", "J"], true],
] as const) {
  test("pending wrap preserves styled " + glyph + " across split " + (eraseBelow ? "ED" : "EL"), async (t) => {
    const { engine } = await terminal(t, 6, 4);
    await engine.write("top\r\n\r\nbelow\r\nlast\x1b[2;1H\x1b[1;31mABCD" + glyph + "\x1b[0;44m");
    const before = await engine.snapshot(1);
    for (const chunk of chunks) await engine.write(chunk);
    const frame = await engine.snapshot(2);
    assert.deepEqual(frame.lines, ["top", "ABCD" + glyph, ...(eraseBelow ? ["", ""] : ["below", "last"])]);
    assert.deepEqual(frame.cells[1], before.cells[1]);
    assert.equal(frame.cursor.x, 6);
    assert.equal(frame.cursor.y, 1);
    if (eraseBelow) {
      for (const row of frame.cells.slice(2)) assert.ok(row.every((cell) => cell.bg === "#0000ee"));
    }
    await engine.write("!");
    const next = await engine.snapshot(3);
    assert.equal(next.lines[2], eraseBelow ? "!" : "!elow");
    assert.equal(next.cells[2]![0]!.bg, "#0000ee");
    assert.equal(next.cursor.x, 1);
    assert.equal(next.cursor.y, 2);
  });
}

test("EL and ED still erase from a physical cursor, including the last column", async (t) => {
  const { engine } = await terminal(t);
  await engine.write("ABCDEF\r\nbelow\x1b[1;6H\x1b[0K");
  assert.deepEqual((await engine.snapshot(1)).lines, ["ABCDE", "below"]);
  await engine.write("\x1b[3G\x1b[J");
  assert.deepEqual((await engine.snapshot(2)).lines, ["AB", ""]);
  await engine.write("\x1b[2;1HABCD中\x1b[0J");
  const last = await engine.snapshot(3);
  assert.deepEqual(last.lines, ["AB", "ABCD中"]);
  assert.equal(last.cursor.x, 6);
});

test("ED at pending wrap keeps the application's saved cursor and SGR", async (t) => {
  const { engine, replies } = await terminal(t, 6, 4);
  await engine.write("\x1b[3;2H\x1b[31m\x1b7\x1b[1;1H\x1b[34mABCDEF\x1b[0J\x1b8!\x1b[6n");
  const frame = await engine.snapshot(1);
  assert.deepEqual(frame.lines, ["ABCDEF", "", " !", ""]);
  assert.equal(frame.cells[2]![1]!.fg, "#cd0000");
  assert.deepEqual(replies, ["\x1b[3;3R"]);
});

for (const [bank, select, reset] of [
  ["G0", "\x1b(0", "\x1b(B"],
  ["G1", "\x1b)0\x0e", "\x0f"],
  ["G2", "\x1b*0\x1bn", "\x0f"],
  ["G3", "\x1b+0\x1bo", "\x0f"],
] as const) {
  test("ED preserves the last ASCII cell after switching to DEC graphics in " + bank, async (t) => {
    const { engine } = await terminal(t);
    await engine.write("\x1b[2;1Hbelow\x1b[HABCDE\x1b[31mq\x1b[32m" + select + "\x1b[0");
    await engine.write("J");
    const frame = await engine.snapshot(1);
    assert.deepEqual(frame.lines, ["ABCDEq", ""]);
    assert.equal(frame.cursor.x, 6);
    assert.equal(frame.cells[0]![5]!.fg, "#cd0000");
    await engine.write("q" + reset + "q");
    const next = await engine.snapshot(2);
    assert.deepEqual(next.lines, ["ABCDEq", "─q"]);
    assert.equal(next.cells[1]![0]!.fg, "#00cd00");
  });
}

test("ED preserves application-defined G2 and G3 for subsequent single shifts", async (t) => {
  const { engine } = await terminal(t);
  await engine.write("ABCDEq\x1b*0\x1b+0\x1b[J\x1bNq\x1bOqq");
  assert.deepEqual((await engine.snapshot(1)).lines, ["ABCDEq", "──q"]);
  await engine.write("\x1b[HABCDE#\x1b*A\x1b[J\x1bN#\x1bOq#");
  assert.deepEqual((await engine.snapshot(2)).lines, ["ABCDE#", "£─#"]);
});

test("ED leaves a pending SS2 or SS3 for exactly one application character", async (t) => {
  const { engine } = await terminal(t);
  await engine.write("ABCDEq\x1b*0\x1bN");
  await engine.write("\x1b[32m\x1b[J\x1b[Jqq");
  assert.deepEqual((await engine.snapshot(1)).lines, ["ABCDEq", "─q"]);
  await engine.write("\x1b[HABCDEq\x1b+0\x8f\x9bJqq");
  assert.deepEqual((await engine.snapshot(2)).lines, ["ABCDEq", "─q"]);
  await engine.write("\x1b[HABCDE\x1bOq\x1b[Jq");
  assert.deepEqual((await engine.snapshot(3)).lines, ["ABCDE─", "q"]);
});

test("ED clears below the origin margins without moving history or the saved cursor", async (t) => {
  const { engine, replies } = await terminal(t, 6, 4);
  await engine.write("old\r\ntop\r\nhere\r\nnext\r\nlast\x1b[2;3r\x1b[?6h\x1b[2;2H\x1b[31m\x1b7");
  await engine.write("\x1b[1;1H\x1b[38;2;1;2;3mABCD🚀\x1b[32m\x1b[J\x1b[?6$p");
  const frame = await engine.snapshot(1, { scrollback: 1 });
  assert.deepEqual(frame.lines, ["top", "ABCD🚀", "", ""]);
  assert.deepEqual(frame.scrollback, ["old"]);
  assert.deepEqual(replies, ["\x1b[?6;1$y"]);
  assert.equal(frame.cells[1]![4]!.fg, "#010203");
  assert.equal(frame.cursor.x, 6);
  await engine.write("G\x1b8!");
  const restored = await engine.snapshot(2);
  assert.deepEqual(restored.lines, ["top", "ABCD🚀", "G!", ""]);
  assert.equal(restored.cells[2]![0]!.fg, "#00cd00");
  assert.equal(restored.cells[2]![1]!.fg, "#cd0000");
});

test("ED keeps a closed OSC 8 link at the right edge and leaves the next pen independent", async (t) => {
  const { engine } = await terminal(t);
  await engine.write("ABCD\x1b]8;;https://example.org\x07\x1b[3;7;38;5;202m中\x1b]8;;\x07\x1b[0;48;2;1;2;3m");
  const before = await engine.snapshot(1);
  assert.equal(before.links?.[0]?.text, "中");
  await engine.write("\x1b[J!");
  const frame = await engine.snapshot(2);
  assert.deepEqual(frame.cells[0], before.cells[0]);
  assert.deepEqual(frame.links, before.links);
  assert.equal(frame.cells[1]![0]!.underline, false);
  assert.equal(frame.cells[1]![0]!.bg, "#010203");
});

test("an OSC 8 link opened after the last column starts on the following row across ED", async (t) => {
  const { engine } = await terminal(t);
  await engine.write("ABCDEF\x1b]8;;https://example.org\x07\x1b[Jnext\x1b]8;;\x07");
  const frame = await engine.snapshot(1);
  assert.equal(frame.cells[0]![5]!.underline, false);
  assert.equal(frame.cells[1]![0]!.underline, true);
  assert.deepEqual(frame.links, [
    { uri: "https://example.org", text: "next", region: { x: 0, y: 1, width: 4, height: 1 } },
  ]);
});

for (const [name, save, restore] of [
  ["DECSC/DECRC", "\x1b7", "\x1b8"],
  ["CSI s/u", "\x1b[s", "\x1b[u"],
  ["?1048", "\x1b[?1048h", "\x1b[?1048l"],
  ["?1049", "\x1b[?1049h", "\x1b[?1049l"],
] as const) {
  test(name + " restores a full row at its last physical column", async (t) => {
    const { engine, replies } = await terminal(t, 8, 4);
    await engine.write("\x1b[31mabcdefgh" + save + "\x1b[0m\x1b[H" + restore.slice(0, -1));
    await engine.write(restore.slice(-1) + "\x1b[6n");
    assert.equal((await engine.state()).cursor.x, 7);
    assert.deepEqual(replies, ["\x1b[1;8R"]);
    await engine.write("!?");
    const frame = await engine.snapshot(1);
    assert.deepEqual(frame.lines, ["abcdefg!", "?", "", ""]);
    assert.equal(frame.cells[0]![7]!.fg, "#cd0000");
  });

  test(name + " keeps the saved insertion column when the screen widens", async (t) => {
    const { engine } = await terminal(t, 8, 4);
    await engine.write("abcdefgh" + save + "\x1b[H");
    await engine.resize(16, 4);
    await engine.write(restore);
    assert.equal((await engine.state()).cursor.x, 8);
    await engine.write("!");
    assert.equal((await engine.snapshot(1)).lines[0], "abcdefgh!");
  });
}

test("leaving a narrowed alternate screen overwrites the last primary column before wrapping", async (t) => {
  const { engine } = await terminal(t, 8, 4);
  await engine.write("abcdefgh\x1b[?1049h\x1b[HTEMP");
  await engine.resize(4, 2);
  await engine.write("\x1b[?1049l!");
  const frame = await engine.snapshot(1);
  assert.equal(frame.modes.alternateScreen, false);
  assert.deepEqual(frame.lines, ["abc!", ""]);
  assert.equal(frame.cursor.x, 4);
});

test("a narrowed saved column stays clipped on growth until the next save", async (t) => {
  const { engine } = await terminal(t, 8, 4);
  await engine.write("abcdefgh\x1b[?1049h\x1b[HTEMP");
  await engine.resize(4, 2);
  await engine.resize(16, 2);
  await engine.write("\x1b7\x1b[?1049l");
  assert.equal((await engine.state()).cursor.x, 3);
  await engine.write("!xyz\x1b7\x1b[H\x1b8?");
  assert.deepEqual((await engine.snapshot(1)).lines, ["abc!xyz?", ""]);
});

test("saving, keyboard negotiation and unrelated mode resets keep delayed wrap", async (t) => {
  const { engine } = await terminal(t, 8, 4);
  await engine.write("abcdefgh\x1b7\x1b[s\x1b[?1048h\x1b[>3u\x1b[=4;2u\x1b[?u");
  assert.equal((await engine.state()).modes.keyboard?.kitty, 7);
  await engine.write("\x1b[<u\x1b[?25;2004l!");
  const frame = await engine.snapshot(1);
  assert.equal(frame.modes.keyboard, undefined);
  assert.deepEqual(frame.lines, ["abcdefgh", "!", "", ""]);
});

test("resize keeps synchronized output pending through split DECRQM and DECRST", async (t) => {
  const { engine, replies } = await terminal(t);
  await engine.write("\x1b[?2026hHALF");
  await engine.resize(9, 3);
  await engine.write("\x9b?2026$");
  await engine.write("p");
  assert.deepEqual(replies, ["\x1b[?2026;1$y"]);
  assert.equal((await engine.state()).modes.synchronizedOutput, true);
  await assert.rejects(engine.probeText!("HALF"), { code: "FRAME_PENDING" });
  await assert.rejects(engine.snapshot(1), { code: "FRAME_PENDING" });
  assert.equal((await engine.snapshot(1, { allowPendingFrame: true })).modes.synchronizedOutput, true);
  await engine.write("END\x1b[?202");
  await engine.resize(10, 4);
  await assert.rejects(engine.snapshot(2), { code: "FRAME_PENDING" });
  await engine.write("6l\x1b[?2026$p");
  assert.deepEqual(replies, ["\x1b[?2026;1$y", "\x1b[?2026;2$y"]);
  assert.equal((await engine.probeText!("HALFEND")).count, 1);
  assert.equal((await engine.snapshot(3)).lines[0], "HALFEND");
  assert.equal(engine.renderer, "headless");
});

test("DECSTR ends synchronized output and bracketed paste in the same write", async (t) => {
  const { engine, replies } = await terminal(t, 10);
  await engine.write("\x1b[?2004;2026hHALF\x1b[!pEND\x1b[?2004$p\x1b[?2026$p");
  assert.deepEqual(replies, ["\x1b[?2004;2$y", "\x1b[?2026;2$y"]);
  const frame = await engine.snapshot(1);
  assert.equal(frame.lines[0], "HALFEND");
  assert.equal(frame.modes.bracketedPaste, false);
  assert.equal(frame.modes.synchronizedOutput, false);
  assert.equal((await engine.probeText!("HALFEND")).count, 1);
});

test("split DECSTR resets margins, protection, focus and cursor modes without changing mouse tracking", async (t) => {
  const { engine, replies } = await terminal(t, 10, 4);
  await engine.write('\x1b[2;3r\x1b[?6;1;1004;1003;1006;2004;2026h\x1b[?7;25l\x1b[4h\x1b[1"q\x1b[31mA\x9b!');
  await assert.rejects(engine.snapshot(1), { code: "FRAME_PENDING" });
  await engine.write('pB\x1bP$qr\x1b\\\x1bP$q"q\x1b\\\x1b[?6$p\x1b[?7$p\x1b[?25$p\x1b[?1004$p\x1b[4$p');
  assert.deepEqual(replies, [
    "\x1bP1$r1;4r\x1b\\",
    '\x1bP1$r0"q\x1b\\',
    "\x1b[?6;2$y",
    "\x1b[?7;1$y",
    "\x1b[?25;1$y",
    "\x1b[?1004;2$y",
    "\x1b[4;2$y",
  ]);
  const frame = await engine.snapshot(2, { styles: true });
  assert.deepEqual(frame.modes, {
    alternateScreen: false,
    applicationCursorKeys: false,
    bracketedPaste: false,
    synchronizedOutput: false,
    mouseTracking: "any",
    mouseEncoding: "sgr",
  });
  assert.deepEqual(frame.styles, [{ x: 0, y: 1, width: 1, text: "A", fg: "#cd0000" }]);
  await engine.write("\r\nC\r\nD");
  assert.deepEqual((await engine.snapshot(3)).lines, ["", "AB", "C", "D"]);
});

test("split RIS clears a pending frame after resize and restores default modes", async (t) => {
  const { engine, replies } = await terminal(t);
  await engine.write("\x9b?2004;2026;1003hHALF\x1b");
  await engine.resize(9, 3);
  await engine.write("cEND\x9b?2004$p\x9b?2026$p");
  assert.deepEqual(replies, ["\x1b[?2004;2$y", "\x1b[?2026;2$y"]);
  const frame = await engine.snapshot(1);
  assert.deepEqual(frame.lines, ["END", "", ""]);
  assert.equal(frame.modes.mouseTracking, "none");
});

test("WebGL hides the cursor by default after DECSTR restores visibility", { timeout: 30_000 }, async (t) => {
  const engine = await createBrowserEngine({ cols: 12, rows: 3, renderer: "webgl", onData() {} });
  t.after(() => engine.close());
  await engine.write("\x1b[?25lAB\x1b[?2004;2026h\x1b[!p");
  assert.equal((await engine.state()).cursor.visible, true);
  const hidden = PNG.sync.read((await engine.screenshot()).png);
  const shown = PNG.sync.read((await engine.screenshot(undefined, { cursor: "show" })).png);
  assert.equal(engine.renderer, "webgl");
  await engine.write("\x1b[?25h");
  const reference = PNG.sync.read((await engine.screenshot()).png);
  assert.ok(hidden.data.equals(reference.data));
  assert.ok(!shown.data.equals(hidden.data));
});

for (const renderer of ["dom", "webgl"] as const) {
  test(renderer + " keeps the cursor row when narrowing and growing without scrollback", {
    timeout: 30_000,
  }, async (t) => {
    const engine = await createBrowserEngine({ cols: 8, rows: 4, scrollback: 0, renderer, onData() {} });
    t.after(() => engine.close());
    const wrapped = Array.from("ABCDEFG", (letter) => letter.repeat(8)).join("");
    await engine.write("\x1b[?25l" + wrapped + "\r\n0123456");
    await engine.resize(4, 5);
    const resized = PNG.sync.read((await engine.screenshot()).png);
    // Rewriting the clipped cursor cell must not change a pixel on any row.
    await engine.write("3");
    const overwritten = PNG.sync.read((await engine.screenshot()).png);

    const expected = ["FFFF", "FFFF", "GGGG", "GGGG", "0123"];
    await engine.write("\x1bc\x1b[?25l" + expected.join("\r\n"));
    const direct = PNG.sync.read((await engine.screenshot()).png);
    assert.equal(engine.renderer, renderer);
    assert.ok(resized.data.equals(direct.data));
    assert.ok(overwritten.data.equals(direct.data));
  });
}
