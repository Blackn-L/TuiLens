# Architecture

[English](ARCHITECTURE.md) · [简体中文](zh-CN/ARCHITECTURE.md)

## Layers

| Directory | Responsibility |
| --- | --- |
| `src/core` | Public types, protocol schemas, input encoding, locators, validation, bounded reads, error catalog |
| `src/engine` | Browser-free libghostty-vt WASM core, lazy xterm.js visual layer, shared browser host, image decoding, viewport capture |
| `src/profiles` | Built-in terminal presets, JSON profile inheritance, capability/reply resolution |
| `src/session` | PTY lifecycle, optional PTY worker, ordered output, observation barriers, waits and resource limits |
| `src/recording` | Bounded versioned journals and offline replay |
| `src/reporting` | Evidence manifests, bounded artifact loading and zero-dependency single-file HTML reports |
| `src/visual` | PNG validation, pixel comparison and diff artifacts |
| `src/scenario` | Declarative execution and failure reports |
| `src/perf` | Performance scenarios, process-tree sampling, statistics and baseline comparison |
| `src/testing` | Playwright-style assertions and JUnit XML rendering |
| `src/transport` | Authenticated persistent IPC v2 daemon/client, multiplexed dispatch and server-pushed events |
| `src/interfaces` | CLI and MCP stdio |
| `src/doctor.ts` | Local diagnostics for runtime, browser, PTY, storage and daemon state without starting the daemon |
| `src/probe.ts` | Fixed-glyph rendering probe and font/grid fingerprint report |

Interfaces delegate to the same application service. Protocol schemas are in core;
scenarios do not import CLI implementations. `TerminalEngine` is the replaceable engine contract.

Each built-in session starts with a `HeadlessTerminalCore` in Node.js. The package ships the official
libghostty-vt 1.1.0 WASM binary in `vendor/ghostty-vt/` and resolves it locally via `#ghostty-vt`.
The `GhosttyVt` adapter implements the internal `VtCore` interface. It compiles the module on first
use and creates a separate WASM instance for each terminal. That instance is the sole authority for
the terminal's VT state. The headless core processes output in order and supplies the screen,
scrollback, cursor and modes used for observations, text probes and input guards.
The Node.js `VtProtocol` layer tracks protocol extensions, routes OSC sequences to the headless core
and handles standard replies under the resolved terminal profile.

`VisualRenderer` runs xterm.js (`@xterm/xterm`) and image addons in Chromium. It starts at launch for
explicit `dom`/`webgl` or enabled image protocols. Otherwise the first screenshot, visual comparison
requiring capture, paint or glyph measurement activates it. The browser can supply Kitty graphics
replies and size reports that depend on rendering.

On the first visual request, Node derives one byte per code point from the bundled libghostty-vt:
cell width, grapheme break class, and whether a variation selector after it is valid. Control
characters and surrogates are given width 1; they never reach the page's PRINT path. The classes
come from libghostty-vt's own grapheme function, and the break table reproduces the rule
libghostty-vt applies between the code points of a cell (UAX #29 with its emoji tailoring). Node
caches the resulting ranges and passes them with the table to each page. DOM and WebGL use the
same xterm.js Unicode provider for live output and replay, so the page never consults xterm's own
width tables. The page filters isolated zero-width code points after VT parsing, so they cannot
advance the cursor or wrap a padded row. Marks that extend a preceding cell stay with that cell,
even across writes. The page also keeps U+FEFF, which xterm.js drops while decoding, and answers
REP (CSI b) itself: xterm.js repeats nothing after a control sequence and repeats a whole cluster,
while Ghostty repeats the last code point that started a cell. xterm.js cannot tell `CSI 1; b`
from `CSI 1;0 b`, so every REP whose last parameter is empty is ignored where Ghostty repeats
once.
The hook also settles what xterm.js leaves different from Ghostty around the cursor. EL1/EL2/ED1/ED2
clear a pending wrap, and so does RI unless it scrolls down at the top of the scroll region. ED1 on
the last row no longer fails on the line xterm.js reads after the cursor row. DECRC restores the
viewport row Ghostty saved, and that row follows its line through a row shrink. ICH on the second
half of a wide character leaves a blank with the erase attributes, not with the pen. A narrowing
resize blanks the half of a wide character that xterm.js can leave on the last column, on both
screens and with default attributes. Shrinking the rows drops blank lines below the cursor first
and then moves the top line into scrollback, as Ghostty does, instead of dropping the last line
whenever the cursor is above it. Mode 2027 is tracked in the page: with it off, only zero-width
code points join and a variation selector only after an extended pictograph. The string decoder
keeps a carried high surrogate inside the parse buffer xterm.js sizes for the write. Insert mode is
printed one code point at a time, because xterm.js shifts the new row when a wide character wraps at
the last column and Ghostty does not. Ghostty keeps at most 65 code points in one cell and xterm.js
keeps all of them: a cell that collects more joining marks than that has a longer text in the
screenshot page, and a mark that Ghostty drops for that reason can also make the next character
start a new cell there. No terminal output with fewer than 65 code points in one cell is affected.
The DOM renderer sizes each cell from the glyph's own width plus letter spacing. Chrome ignores
letter spacing for complex scripts and applies it once per cluster when a cell holds several, which
moves every later cell off its column; the hook gives every span the width of the cells it covers
instead, so the cell after a grapheme is painted on its Ghostty column. A cell that holds several
code points is clipped to its cells, as Ghostty clips a grapheme to its cell, so a grapheme wider
than its cells loses the ink beyond the cell edge.
The print hook uses xterm.js 6 internals. Run `tests/vt-visual-width.test.ts` when upgrading
xterm.js or libghostty-vt; it checks every printable code point against a scratch libghostty-vt
terminal in every grapheme state the hook can reach, and reads the painted column back from the
pixels for both renderers.

When the lazy visual layer activates, `selectVisualRenderer` requests WebGL for omitted, `headless` and
`webgl` renderer settings; only explicit `dom` forces DOM. WebGL uses whole-cell geometry for block and
line-drawing characters, avoiding the per-glyph antialiasing seams of the DOM renderer. If the WebGL
addon is missing or context creation fails, the runtime falls back to DOM. For a lost context the page
runtime listens to `webglcontextlost` on the real xterm WebGL canvas and disposes the addon immediately
(idempotently; `addon.onContextLoss` stays only as a fallback), instead of leaving a multi-second window
where the canvas is damaged but still reported as `webgl`. It notifies Node through an exposed callback;
the engine's `renderer` is a live getter, and Node re-runs viewport sizing for the DOM cell geometry.
`screenshot()` synchronizes the actual page renderer and awaits that recovery before capturing. DOM
remains both the explicit escape hatch and the fallback backend.

When activated mid-session, `VisualRenderer` replays retained output and resize events (4 MiB by
default, up to 8192 events), waits for two painted frames, then receives subsequent writes and resizes
in order. The engine reports `headless`, `dom` or `webgl` from live state. Truncated replay history sets
`visualSyncDegraded` because the browser may lack earlier drawing state. Screenshot cursor hiding
and Kitty graphics work under both backends: WebGL hides the
cursor through a temporary unfocused `none` cursor style, suppresses Kitty placeholder glyphs before
rasterization, and composites negative-z Kitty placements beneath the WebGL canvas content. That
placeholder suppression wraps the private `GlyphRenderer.updateCell` of the verified
`@xterm/xterm 6.0.0` / `@xterm/addon-webgl 0.19.0` pair; upgrading either requires re-running the
virtual-placeholder and negative-z regressions in `tests/images.test.ts` because the patch skips
silently if the internal path changes. Kitty rendering is dirty-tracked and coalesced per frame so one
state change composites once; steady screenshots with the cursor already hidden by the application
(`DECSET ?25l`) neither change cursor inactive style/focus nor force xterm repaints. When the cursor is
visible, capture temporarily hides and restores it (WebGL through an unfocused `none` inactive style),
which repaints for cursor hiding. Public screenshot calls are serialized per engine so concurrent
hide/show/region captures keep their own cursor option.

## Transport and sharing

- A `SessionManager` owns one lazy `BrowserHost`. Each visual session holds a separate context and
  page in a shared Chromium process. The last release starts a two-minute idle timer. A new visual
  session cancels the timer or starts a fresh process after cleanup. Pure-text sessions hold no
  browser reference. Manager shutdown closes all sessions before awaiting browser cleanup.
- The daemon checks the identity of its runtime directory every two seconds and shuts down if the
  directory disappears or is replaced. Running sessions, in-flight requests, pending launches and
  offline work reset the ten-minute idle countdown (`TUILENS_DAEMON_IDLE_MS`). Exited sessions
  retain their last frame until reclaimed or shut down. Idle IPC connections do not extend this period.
- `createBrowserEngine` keeps an isolated lazy host for callers that want one browser per engine.
- `maxSessions` (default 8, `TUILENS_MAX_SESSIONS`) caps sessions plus offline replays; matrix testing needs a
  higher value. When a launch finds the budget full, the oldest exited sessions are reclaimed first; running
  sessions are never evicted automatically.

## Snapshot codec

`HeadlessTerminalCore` maps the WASM screen to `TerminalCell[][]`, preserving zero-width continuation
cells for wide glyphs. After visual activation the engine still derives text, styles and region
fingerprints from the same core cells. The page snapshot contributes only renderer and font metadata.

The optional page snapshot uses the existing Playwright codec: two strings per row, one token stream
and one style run-length stream. Unpacking validates row count, cell count and style coverage; a mismatch
raises `INVALID_SNAPSHOT` rather than silently filling defaults.

`cells:false` skips packing entirely. Callers that only need text, size, cursor or a screenshot use it;
`observe` returns cells only for `view:"cells"`, and internally for `view:"diff"` targets only after session style
tracking is on (so style changes can align to target graphemes and carry target text). A default `diff` that never
saw `styled` keeps the old lightweight `cells:false` path and uses the `lineCells` bypass for text diffs.

Style tracking is opt-in and session-scoped. `compact`, `full`, `cells` and `diff` skip the style summary until a
`view:"styled"` observation completes successfully (snapshot, region validation, optional screenshot/artifact writes and
cancellation checks); engine errors, invalid regions, screenshot failures, `FRAME_PENDING` timeouts/retries and caller
cancellation or timeout during a pending screenshot/`writeFile` window never enable it. Each observe attempt has its own
`AbortController` combined with the caller/close signal; when the controlled wait rejects or times out the attempt is
aborted, and pending work re-checks that signal before committing `styleTracking`, so only a caller that actually
receives a successful styled observation opts into tracking. After the first successful `styled`, every
observation in that session (including compact views, internal `wait`/`inputAndWait` observations and `watch` frames)
collects and retains an effective style grid with its frame. Cost depends on screen size and style complexity.
For an older frame or custom engine without a retained grid, `diff` compares text only.

`FrameAccessOptions.styles:true` resolves RGB, palette and default colors in the headless core, folding inverse
into fg/bg. A `Float64Array` stores each cell's effective appearance as one exact integer below 2^52
(8 bytes per cell). The encoding is `((fg24 * 0x1000000 + bg24) * 16 + flags)` with bold=1, italic=2,
underline=4 and inverse=8. Only non-inverse cells vote for the main background. A cell with a
visible non-whitespace glyph votes for its effective background; a blank cell votes only when that background differs
from `theme.background` by less than `MIN_FILL_CONTRAST`, so high-contrast blank fills cannot hijack the baseline. Theme
background wins ties; otherwise the first colour reaching the maximum wins, and no votes fall back to
`theme.background`. The summary groups consecutive equal codes by row and uses cell widths and text to identify
readable runs. The grid holds `{cols, rows, packed, theme, baselineBackground}`.
`snapshot.theme` gives the terminal defaults (OSC 10/11), `snapshot.baselineBackground` exposes the
voted baseline (only in `styled` output; other views strip it), and summary `fg`/`bg` descriptors are relative to the
theme foreground plus that baseline. At 500×250 each grid is 125,000 × 8 bytes ≈ 0.95 MiB, so the 16-frame history
retains about 15.3 MiB of typed arrays with no per-frame palette-object growth. Grids travel only through the in-process
`snapshotStyleGrid` WeakMap into frame history and never enter serialized output.

The summary is a bounded priority score Top-K over shared-classified readable runs with category-fixed scores:
inverse 100, underline 95, `bgDiff` background highlight 90 (text/symbol), emphasis fill or wide colored block 85 (block
scores fixed 85/30), bold 80 (including symbols), italic 60 (including symbols), foreground-only vivid/muted `text`
55/45, foreground-only `symbol` 35, narrow 4–5 column colored block 30. `WORDLIKE` matches only letters/numbers;
emoji-only glyphs take the `symbol` path. Shared classification drops line-art/braille, `fg===bg` solid blocks,
sub-4-column colored non-solid blocks, decorative ASCII, the explicit star/firework denylist `DECORATIVE_SYMBOLS`
(`✦ ✨ ⭐ …`, even when bold/background-colored; inverse/underline still wins), completely default-styled block art
(`fg===themeFg`, `bg===baseline`, no bold/italic) and non-solid emphasis fills must satisfy `fg !== bg`. Non-decorative
symbol-only runs (`● ✓ ✗ ❯ → 🚀 ✅` foreground-only) stay as low-signal symbols; bold/italic/bgDiff symbols score
80/60/90. Wide explicitly colored/emphasized blocks and non-solid whitespace fills are kept. A 128-slot min-heap and a
4096 UTF-16 code-unit budget drop low-value decoration and keep later high-signal runs, emitted in original row-major
order; low-signal runs (`symbol` or narrow `block` with priority <=35) are additionally capped at
`MAX_LOW_SIGNAL_RUNS` (24) per frame so emoji floods cannot evict STATUS/selection. Style diffs compare packed
appearance codes (ignoring the inverse bit), align to target grapheme lead cells, trim labels with ASCII spaces only,
and reuse the same classification. Blank non-solid emphasis fills are judged by their full contiguous fill width in each
frame (so small growth/shrink/shift still reports the changed columns); solid `fg===bg` gradient spaces are silent.
Block-element spans are graded by their complete contiguous block-glyph run with the same effective appearance in the
side's frame (`baseGlyphs` optional fourth argument built by `diffSnapshots` from the base frame's `lineCells`, ASCII
line fallback, or undefined for unknown non-ASCII rows), so same-glyph bright/dark progress updates and unfilled-space
progress growth/shrink/disappear report only the changed columns while per-cell multicolor `█` noise stays width 1.
Readable diff spans are admitted high-first then low (row-major, 128 total), with `low` capped at
`min(remaining, MAX_LOW_SIGNAL_RUNS)` (24): per-cell colored `█` gradients, `. + #` starfields, denylisted `✦/✨/⭐`,
solid blocks, line art and dark gradients are silent; non-decorative symbol-only foreground changes (`●` green→red) are
readable low; wide colored progress bars are high; narrow 4–5 column blocks or non-emphasized symbols are low and cannot
displace later high-priority selection/status changes. Colored wide progress bars or spinner animations that fall under
those retained categories are reported or downgraded by the rules rather than universally silenced. `before`/`after` are
both relative to the base theme; a terminal theme change is reported once as `diff.themeChanged` with the actual new
effective colors in `after`, and a baseline change as `diff.baselineChanged` even without readable style changes.
Everything here stays in the headless core: neither `styled` nor style diffing loads Playwright or starts Chromium.

## Engine boundary

The session coalesces adjacent PTY chunks before writing to the engine. After an idle period it
schedules a flush with `setImmediate`. During bursts it uses a short timer (currently 2 ms) starting
with the first chunk of a batch. Later chunks do not restart the timer. If the queue is busy,
output can continue to accumulate until the batch runs, reaches its size limit or encounters a barrier.
Input, resize, text probes, observations, recording markers and process exit seal preceding output
before entering the queue. Each successful output batch advances `frameId` once.
PTY callbacks, batches and screen paints can have different boundaries. With a sustained backlog
the session periodically yields to the event loop.

Callers must stay on the public `TerminalEngine` contract and must not depend on Playwright internals.
See [performance](PERFORMANCE.md), [images](IMAGES.md) and [roadmap](ROADMAP.md).

## Contracts

- Public coordinates are zero-based terminal cells; PNG masks are pixels.
- The default engine is `headless`. A normal observe/find/wait path does not load Playwright or start Chromium.
- On-demand visual activation prefers WebGL (falling back to DOM); only explicit `renderer:"dom"` forces DOM. `recording export` follows the same rule: explicit DOM recordings stay DOM, while `headless`/`webgl` headers request WebGL for PNG frames and GIF.
- `HeadlessTerminalCore` is the canonical snapshot source after visual activation. The browser contributes only render metadata.
- Wide-character continuation cells have width 0. Locators use buffer cells rather than JavaScript string length.
- A capture reads state and PNG behind one observation barrier; newer output queues until capture ends.
- Synchronized output must finish before capture. `FRAME_PENDING` retries happen outside the queue.
- Explicit `clickText.allowPendingFrame` permits pending character-buffer targeting while retaining the region guard; screenshots remain strict.
- Wheel input supports page expansion and bounded top/bottom navigation; it does not invent application-independent absolute scroll offsets.
- Image decode is part of ordered processing. Only enabled protocols are advertised.
- Terminal identity is a resolved profile. It drives environment, image protocols, scrollback and
  DA1/DA2/XTVERSION/Kitty replies; Windows uses the bundled ConPTY DLL plus a final pre-PTY reply rewrite.
- Resize delivery and application layout completion are separate. Callers wait for visible layout conditions.
- Input reads lightweight dimensions/modes. Guards are checked immediately before input, and cancelled queued actions are dropped.
- A single text condition probes the committed buffer. A compact observation confirms the same frame ID before returning. A frame change triggers another probe. Combined text conditions and `stable` use the cell grid.
- A headless wait returns `WAIT_TIMEOUT` without starting Chromium. Sessions already using DOM or WebGL may attach a bounded timeout screenshot.
- Automatic terminal replies can be forwarded or dropped by latency policy; suppress drops recognized replies rather than all input. Screenshots hide the cursor by default while snapshots retain visibility, style and blink metadata.
- Capture forces a repaint and validates the grid and PNG dimensions; resize waits for stable canvas geometry.
- inputAndWait sends one action and waits for observable evidence without automatic retry; timeouts retain accepted-input evidence.
- `doctor` stays local and does not start the daemon. `ping` exposes uptime and live session counts; `shutdown` is idempotent when no daemon is running.
- Exited sessions remain observable at normal capacity. A new launch under capacity pressure reclaims the oldest
  exited sessions before reporting `SESSION_LIMIT`; explicit `close` still releases them immediately.
- `observe` defaults to `view:"compact"`; `full` omits cells without trimming, `cells` returns the grid,
  `styled` returns compact text plus the theme defaults, `baselineBackground` and a prioritized bounded summary of
  readable style runs (fg/bg relative to the theme foreground and voted main-background baseline, bold/italic/underline,
  inverse) from the headless core with no screenshot or browser, and commits session style tracking only when the caller
  actually receives a complete successful styled observation (per-attempt abort on timeout/cancel during writes);
  denylisted decorative stars and default block art are excluded, foreground-only symbols/narrow blocks are low-signal
  and capped at 24 per frame. Once enabled, later observations in that session collect styles each frame. `diff` compares
  against one of 16 bounded lightweight frames. `diff.styleChanges` reports style changes, including style-only changes
  such as a moved selection highlight (it may overlap `changedLines` when text changes too), from retained packed style
  grids using high/low two-tier admission with lows capped at 24; block progress spans use complete contiguous block runs
  (base glyphs from lineCells/ASCII fallback) and emphasis fills are non-solid only. `diff.themeChanged` reports OSC 10/11
  theme changes and `diff.baselineChanged` reports main-background baseline changes. Untracked frames and text-only custom
  engines degrade to the old diff. Screenshots are opt-in for every view. Regional text/style waits use the engine-side
  `probeText` path.
- `snapshot.render` records renderer, font/grid metrics, a timing-independent fingerprint and the latest `paintMs`; `probe` compares fixed glyph widths.
- A configured font file is read with a byte limit, embedded as a `FontFace` before xterm starts, and represented by a SHA-256 prefix in `snapshot.render`; `unicode-range`-scoped symbol faces cover circled numerals without changing primary font selection.
- `TUILENS_PTY_WORKER=1` moves `node-pty` into a per-session child process. The default fast path remains in-process; neither mode is a sandbox.
- `watch` is a read-only JSONL stream by default; `--control` requires a TTY and explicitly forwards input.
- A changed global frame rejects a frame guard. A region fingerprint can tolerate animation outside the target.
- Replays and live sessions share an eight-operation budget and manager shutdown lifecycle.
- Recordings are opt-in. They retain terminal content and mark dropped/truncated output explicitly.
- Baseline images are never overwritten by comparisons.
- Scenario failure attempts bounded evidence capture and always closes its session.
- Scenario, performance and recording outputs can be represented by a versioned `EvidenceManifest`;
  HTML reports escape all dynamic text, embed script-safe JSON, and never execute recorded input.

## Bounds

Output batches contain at most 32K UTF-16 code units. Size-based splits prefer grapheme boundaries
in the buffered data and preserve surrogate pairs even when a single grapheme exceeds the limit.
More than 8 MiB of queued output pauses PTY reading. Reading resumes below 4 MiB. Exceeding 16 MiB raises an error.
Recording files have explicit byte limits. Replay, PNG reads and image placement metadata also have independent limits.
The visual replay ring defaults to 4 MiB and retains at most 8192 whole output/resize events.
MCP resource reads and tool image content cap screenshots at 32 MiB and artifacts at 16 MiB; artifact
listings scan at most 1024 directory entries and return at most 256 resources. `wait`, `inputAndWait`
and `replay` throttle daemon progress to 100 events; `scenario`/`perf` emit per step/round, and the
MCP adapter coalesces forwarded notifications to 100 per tool call.
Evidence HTML caps each inline image at 8 MiB and the total at 24 MiB, recording replay text at 2 MiB,
the event inventory at 200 rows and the RSS timeline at 512 points.
See [images](IMAGES.md), [recording](RECORDING.md), and [visual testing](VISUAL.md).

Windows uses named pipes; Linux uses abstract Unix sockets. A local token authenticates requests.
The daemon verifies live endpoints instead of treating an on-disk state file as proof of liveness.
MCP stdio instances authenticate with a private owner identity that survives IPC reconnections. The
daemon checks it for live session operations and resource reads. A graceful MCP disconnect cancels
pending requests and releases sessions the instance still owns. Adoption transfers ownership and
cleanup together. CLI invocations share a separate owner across processes. [Session handoff](MCP-SETUP.md#multi-agent-use)

The browser path is an observation environment, not a zero-overhead performance probe.
[Performance boundaries](PERFORMANCE.md) remain part of every measurement claim.
