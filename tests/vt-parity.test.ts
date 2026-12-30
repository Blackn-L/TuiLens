import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { compactSnapshot } from "../src/core/compact.js";
import { findText } from "../src/core/locator.js";
import { HeadlessTerminalCore } from "../src/engine/headless-core.js";

// Golden values captured through TuiLens 0.7.9 HeadlessTerminalCore (xterm 6.0.0, Unicode 15-graphemes).
// Only the current engine runs here. Keep physical rows, explicit spaces and pending-wrap cursor positions.
function terminal(t: TestContext, cols: number, rows: number, scrollback = 3, replies: string[] = []) {
  const core = new HeadlessTerminalCore({ cols, rows, scrollback, onData: (data) => replies.push(data) });
  t.after(() => core.close());
  return core;
}

function screen(
  core: HeadlessTerminalCore,
  lines: string[],
  x: number,
  y: number,
  history: string[] = [],
  alt = false
) {
  const frame = core.snapshot(1, { cells: false, scrollback: 3 });
  assert.equal(frame.rows, lines.length);
  assert.deepEqual(core.state(), { cols: frame.cols, rows: frame.rows, cursor: frame.cursor, modes: frame.modes });
  assert.deepEqual(frame.lines, lines);
  assert.equal(frame.text, lines.join("\n"));
  assert.deepEqual(frame.cells, []);
  assert.deepEqual(frame.scrollback, history);
  assert.equal(frame.scrollbackTruncated, history.length < 3 ? true : undefined);
  assert.deepEqual(frame.cursor, { x, y, visible: true, style: "block", blink: false });
  assert.equal(frame.modes.alternateScreen, alt);
}

test("VT parity: ICH/DCH/ECH, EL, saved cursor, CR/BS/HT/LF and ED", async (t) => {
  const core = terminal(t, 12, 3);
  await core.write("abcdefghi\x1b[4G\x1b[2@XY\x1b[2P\x1b[C\x1b[2X");
  screen(core, ["abcXYf  i", "", ""], 6, 0);
  await core.write("\x1b[2;3H12345\x1b[3D\x1b[K\x1b7\x1b[3;11H!\x1b8*");
  screen(core, ["abcXYf  i", "  12*", "          !"], 5, 1);
  await core.write("\rZ\bQ\tT\nN");
  screen(core, ["abcXYf  i", "Q 12*   T", "         N!"], 10, 2);
  await core.write("\x1b[1J");
  screen(core, ["", "", ""], 10, 2);
});

test("VT parity: origin mode, reverse index and line edits within margins", async (t) => {
  const core = terminal(t, 8, 5);
  await core.write("A\r\nB\r\nC\r\nD\r\nE\x1b[2;4r\x1b[?6h\x1b[3;1H\nZ");
  screen(core, ["A", "C", "D", "Z", "E"], 1, 3);
  await core.write("\x1b[H\x1bM!\x1b[2;1H\x1b[L+");
  screen(core, ["A", "!", "+", "C", "E"], 1, 2);
  await core.write("\x1b[M\x1b[?6l\x1b[r");
  screen(core, ["A", "!", "C", "", "E"], 0, 0);
});

test("VT parity: pending wrap, DECAWM and a wide glyph at the last column without scrollback", async (t) => {
  const core = terminal(t, 6, 3, 0);
  await core.write("abcdef");
  screen(core, ["abcdef", "", ""], 6, 0);
  await core.write("XYZ\x1b[?7l12345");
  screen(core, ["abcdef", "XYZ125", ""], 6, 1);
  await core.write("\x1b[?7h\x1b[3;6H中!");
  screen(core, ["XYZ125", "", "中!"], 3, 2);
});

test("VT parity: 1049 alternate buffer isolates scrolling and restores normal cursor and history", async (t) => {
  const core = terminal(t, 8, 3);
  await core.write("one\r\ntwo\r\nthree\r\nfour");
  screen(core, ["two", "three", "four"], 4, 2, ["one"]);
  await core.write("\x1b[?1049hALT");
  screen(core, ["", "", "    ALT"], 7, 2, [], true);
  await core.write("\x1b[2J\x1b[Ha\r\nb\r\nc\r\nd");
  screen(core, ["b", "c", "d"], 1, 2, [], true);
  await core.write("\x1b[?1049l!");
  screen(core, ["two", "three", "four!"], 5, 2, ["one"]);
});

test("VT parity: scrollback eviction, ED2 and ED3", async (t) => {
  const core = terminal(t, 6, 2);
  await core.write("1\r\n2\r\n3\r\n4\r\n5\r\n6");
  screen(core, ["5", "6"], 1, 1, ["2", "3", "4"]);
  const history = core.snapshot(2, { cells: false, scrollback: 4 });
  assert.deepEqual(history.scrollback, ["2", "3", "4"]);
  assert.equal(history.scrollbackTruncated, true);
  assert.equal(core.hasText("4"), false);
  await core.write("\x1b[2J");
  screen(core, ["", ""], 1, 1, ["2", "3", "4"]);
  await core.write("\x1b[3J");
  screen(core, ["", ""], 1, 1);
});

test("VT parity: resize reflows soft wraps across the viewport boundary and preserves hard breaks", async (t) => {
  const core = terminal(t, 8, 3);
  await core.write("old\r\nabcdefghij界\r\nend");
  screen(core, ["abcdefgh", "ij界", "end"], 3, 2, ["old"]);
  for (const { cols, lines, y, history } of [
    { cols: 5, lines: ["fghij", "界", "end"], y: 2, history: ["old", "abcde"] },
    { cols: 10, lines: ["old", "abcdefghij", "界", "end"], y: 3 },
    { cols: 12, lines: ["abcdefghij界", "end"], y: 1, history: ["old"] },
    { cols: 12, lines: ["old", "abcdefghij界", "end", "", ""], y: 2 },
  ]) {
    await core.resize(cols, lines.length);
    assert.equal(core.state().cols, cols);
    screen(core, lines, 3, y, history);
  }
});

test("VT parity: split surrogate, combining mark, ZWJ and CSI preserve cell boundaries in observations", async (t) => {
  const core = terminal(t, 14, 2);
  for (const chunk of ["İ中e", "\u0301\ud83d", "\udc69\u200d", "💻", "\x1b[1;3", "1m界", "\x1b[0mOK  "]) {
    await core.write(chunk);
  }
  screen(core, ["İ中e\u0301👩‍💻界OK  ", ""], 12, 0);
  const frame = core.snapshot(2, { styles: true });
  assert.equal(compactSnapshot(frame).text, "İ中e\u0301👩‍💻界OK\n");
  assert.deepEqual(
    frame.cells[0]?.map((cell) => cell.width),
    [1, 2, 0, 1, 2, 0, 2, 0, 1, 1, 1, 1, 1, 1]
  );
  assert.deepEqual(frame.styles, [{ x: 6, y: 0, width: 2, text: "界", fg: "#cd0000", bold: true }]);
  for (const [text, x, width] of [
    ["💻界", 4, 4],
    ["界", 6, 2],
    ["OK", 8, 2],
  ] as const) {
    const matches = [{ text, region: { x, y: 0, width, height: 1 } }];
    assert.deepEqual(findText(frame, text), matches);
    assert.deepEqual(core.probeText(text), { count: 1, matches });
  }
  assert.equal(core.probeText("界", undefined, { bold: true }).count, 1);
  assert.equal(core.probeText("界", { x: 6, y: 0, width: 1, height: 1 }).count, 0);
});

test("VT parity: overwriting a continuation clears its lead and EL preserves the erase background", async (t) => {
  const core = terminal(t, 8, 2);
  await core.write("A中BC\x1b[3Gx\x1b[44m\x1b[5G\x1b[K");
  screen(core, ["A xB", ""], 4, 0);
  const row = core.snapshot(2).cells[0]!;
  assert.deepEqual(
    row.map((cell) => cell.text),
    ["A", "", "x", "B", "", "", "", ""]
  );
  assert.ok(row.every((cell) => cell.width === 1 && cell.bg === (cell.x < 4 ? "#101114" : "#0000ee")));
});

test("VT parity: SGR flags, inverse, indexed and true colors across OSC palette and theme changes", async (t) => {
  const core = terminal(t, 8, 2);
  await core.write(
    "\x1b[1;3;4;7;31;104mA\x1b[22;23;24;27;38;5;202;48;5;240mB\x1b[38;2;1;35;69;48;2;171;205;239mC\x1b[0mD"
  );
  const initial = core.snapshot(1, { styles: true });
  const flags = { bold: true, italic: true, underline: true, inverse: true };
  assert.deepEqual(initial.styles, [
    { x: 0, y: 0, width: 1, text: "A", fg: "#5c5cff", bg: "#cd0000", ...flags },
    { x: 1, y: 0, width: 1, text: "B", fg: "#ff5f00", bg: "#585858" },
    { x: 2, y: 0, width: 1, text: "C", fg: "#012345", bg: "#abcdef" },
  ]);
  assert.equal(core.probeText("A", undefined, { fg: "#5c5cff", bg: "#cd0000" }).count, 1);
  await core.write("\x1b]4;1;#123456;202;rgb:ff/00/11\x07\x1b]10;#abcdef;#010203\x1b\\");
  const changed = core.snapshot(2, { styles: true });
  assert.deepEqual(changed.theme, { foreground: "#abcdef", background: "#010203" });
  assert.deepEqual(
    changed.cells[0]?.slice(0, 4).map(({ fg, bg }) => [fg, bg]),
    [
      ["#123456", "#5c5cff"],
      ["#ff0011", "#585858"],
      ["#012345", "#abcdef"],
      ["#abcdef", "#010203"],
    ]
  );
  await core.write("\x1b]104\x07\x1b]110\x07\x1b]111\x07");
  const reset = core.snapshot(3, { styles: true });
  assert.deepEqual(reset.theme, { foreground: "#d4d4d4", background: "#101114" });
  assert.deepEqual(reset.styles, initial.styles);
});

test("VT parity: OSC 8 split ST, wrapped wide link and partial overwrite", async (t) => {
  const core = terminal(t, 6, 2);
  const uri = "https://example.org";
  await core.write(`xx\x1b]8;id=42;${uri}\x1b`);
  await core.write("\\中ab🙂Z\x1b]8;;\x07");
  assert.deepEqual(core.snapshot(1).links, [
    { uri, id: "42", text: "中ab", region: { x: 2, y: 0, width: 4, height: 1 } },
    { uri, id: "42", text: "🙂Z", region: { x: 0, y: 1, width: 3, height: 1 } },
  ]);
  await core.write("\x1b[1;3H--");
  assert.equal(core.snapshot(2).links, undefined);
});

test("VT parity: profile DA and XTVERSION, device status, CPR and DECRQM replies in wire order", async (t) => {
  const replies: string[] = [];
  const core = terminal(t, 12, 3, 3, replies);
  await core.write("\x1b[2;4H\x1b[c\x1b[>c\x1b[>");
  await core.write("q\x1b[5n\x1b[6");
  await core.write("n\x1b[?6n\x1b[?25$p\x1b[?25l\x1b[?25$p");
  assert.equal(
    replies.join(""),
    "\x1b[?1;2c\x1b[>0;276;0c\x1bP>|XTerm(276)\x1b\\\x1b[0n\x1b[2;4R\x1b[?2;4R\x1b[?25;1$y\x1b[?25;2$y"
  );
});

test("VT parity: synchronized output, cursor shape, mouse encoding and keyboard stack", async (t) => {
  const core = terminal(t, 12, 3);
  await core.write("\x1b[?1;2004;1003;1016;2026h\x1b[?25l\x1b[5 q\x1b[>3u\x1b[=4;2u\x1b[>4;2mOK");
  const active = {
    alternateScreen: false,
    bracketedPaste: true,
    applicationCursorKeys: true,
    mouseTracking: "any",
    mouseEncoding: "sgr-pixels",
    synchronizedOutput: true,
    keyboard: { kitty: 7, modifyOtherKeys: 2 },
  };
  assert.deepEqual(core.state().modes, active);
  assert.deepEqual(core.state().cursor, { x: 2, y: 0, visible: false, style: "bar", blink: true });
  assert.throws(() => core.probeText("OK"), { code: "FRAME_PENDING" });
  await core.write("\x1b[?2026;1003;1016l\x1b[?1000;1006;25h\x1b[4 q\x1b[>8u\x1b[<u\x1b[=2;3u");
  assert.deepEqual(core.state().modes, {
    ...active,
    mouseTracking: "vt200",
    mouseEncoding: "sgr",
    synchronizedOutput: false,
    keyboard: { kitty: 5, modifyOtherKeys: 2 },
  });
  assert.deepEqual(core.state().cursor, { x: 2, y: 0, visible: true, style: "underline", blink: false });
  assert.equal(core.probeText("OK").count, 1);
  await core.write("\x1b[<u\x1b[>4m\x1bc");
  screen(core, ["", "", ""], 0, 0);
  assert.deepEqual(core.state().modes, {
    alternateScreen: false,
    bracketedPaste: false,
    applicationCursorKeys: false,
    mouseTracking: "none",
    mouseEncoding: "legacy",
    synchronizedOutput: false,
    keyboard: { modifyOtherKeys: 0 },
  });
});

test("VT parity: growing twice with scrollback=1 never restores evicted lines", async (t) => {
  const core = terminal(t, 8, 2, 1);
  await core.write("1\r\n2\r\n3\r\n4\r\n5\r\n6");
  screen(core, ["5", "6"], 1, 1, ["4"]);
  await core.resize(8, 4);
  screen(core, ["4", "5", "6", ""], 1, 2);
  await core.resize(8, 6);
  screen(core, ["4", "5", "6", "", "", ""], 1, 2);
  await core.write("\r\n7");
  screen(core, ["4", "5", "6", "7", "", ""], 1, 3);
});

test("VT parity: growing twice with scrollback=3 consumes two history lines then one", async (t) => {
  const core = terminal(t, 8, 2, 3);
  await core.write("1\r\n2\r\n3\r\n4\r\n5\r\n6");
  screen(core, ["5", "6"], 1, 1, ["2", "3", "4"]);
  await core.resize(8, 4);
  screen(core, ["3", "4", "5", "6"], 1, 3, ["2"]);
  await core.resize(8, 6);
  screen(core, ["2", "3", "4", "5", "6", ""], 1, 4);
  await core.write("\r\n7");
  screen(core, ["2", "3", "4", "5", "6", "7"], 1, 5);
});

test("VT parity: OSC 8 underlines only linked cells, including wide glyph continuations", async (t) => {
  const core = terminal(t, 12, 4);
  await core.write("a\x1b]8;id=link;https://example.org/link\x1b\\中文a\x1b]8;;\x1b\\b");
  const frame = core.snapshot(1, { styles: true, scrollback: 3 });
  assert.equal(frame.lines[0], "a中文ab");
  assert.deepEqual(frame.links, [
    { uri: "https://example.org/link", id: "link", text: "中文a", region: { x: 1, y: 0, width: 5, height: 1 } },
  ]);
  assert.deepEqual(frame.styles, [{ x: 1, y: 0, width: 5, text: "中文a", underline: true }]);
  assert.deepEqual(
    frame.cells[0]?.map((cell) => cell.underline),
    [false, true, true, true, true, true, false, false, false, false, false, false]
  );
});
