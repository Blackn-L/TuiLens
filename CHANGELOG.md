# Changelog

## 0.7.9

### Fixed

- The daemon exits after ten idle minutes. Running sessions, pending launches, offline tasks and in-flight requests reset the timer. Set `TUILENS_DAEMON_IDLE_MS` before startup to adjust the interval.
- Shared Chromium exits two minutes after the last visual page closes. A new visual session reuses the browser during that interval or starts it again on demand.
- Deleting or replacing `TUILENS_HOME` now stops the old daemon and its child processes. An immediate restart waits for the old endpoint to become available.
- Clients can reach the same daemon through directory aliases, including `/var` and `/private/var` on macOS. The shutdown and restart tests now verify that the daemon processes exit before removing their temporary directories.

## 0.7.8

### Fixed

- WebGL snaps block glyph edges to device pixels. At a cell height of 19 px, `▄` now has ten background rows and nine foreground rows with exact colors. Adjacent quadrants share an edge, and narrow cells preserve the complementary strokes of `▉` and `▕`.
- The browser engine applies writes and resizes in order during the first screenshot. Observation and replay metadata now reflect the renderer and font metrics used for the captured PNG, including after a WebGL fallback to DOM.
- Failed and cancelled observations preserve earlier `diff` baselines. Recording and watch markers keep their position between output batches received in the same event loop turn.
- Replay screenshots retain early output beyond the 4 MiB visual history window. PNG and GIF exports use the recording end time by default, so a range can start during the final idle interval.
- Asciicast chunks, input previews, HTML timelines and scenario diffs preserve complete Unicode code points at truncation boundaries.
- Failure screenshots in tests and scenarios now allow 15 seconds for a cold browser start. `withTerminal` HTML reports use the renderer and dimensions recorded at observation time.

## 0.7.7

### Fixed

- Headless OSC color tracking now matches xterm 6 and the WebGL runtime: `#RGB` uses four-bit channels shifted into the high nibble, 9/12-digit hex is accepted, and `rgb:` requires equal channel widths. OSC 4 ignores invalid palette indexes, OSC 10 updates stacked foreground/background slots, OSC 11 leaves cursor slots alone, and OSC 104 restores the full immutable 256-color default palette for bare and listed valid slots. `styled` no longer reports old colors, and style-aware `diff` no longer returns `unchanged:true` after an extended palette slot visibly changes color. Returned `snapshot.theme` objects are isolated from frame history.
- Style-aware diffs keep complete target grapheme geometry across resize. After widening, a wide glyph straddling the old right boundary is reported at its full target width in `styleChanges` and `changedRegion`. After narrowing, baseline fill and block runs are classified over the complete baseline row while only overlapping changed columns are reported.
- `clickText` keeps evidence acquired before a post-click failure. If the after screenshot or target annotation fails after the click is delivered, the rejection keeps the primary error code and localized messages and adds `details.accepted:true`, `target` and the partial `evidence`. When the after capture fails, annotation is retried from the before image on that failure path; a secondary annotation failure is recorded in `details.annotationError` without replacing the primary error. Failed scenario steps retain recovered evidence and `{target,accepted:true}`, while successful calls keep their original capture order and result shape.
- `watch` classifies pending frame observation failures consistently in `compact` and `events` modes. Normal `timeoutMs` expiry resolves with `{frames,timedOut:true}`, including for `mode:"events"` with `includeFrames:true`; `FRAME_PENDING` retries without bypassing the deadline, `PROCESS_EXITED` ends events watch promptly after flushing queued raw events, and external cancellation and session close keep `ABORTED` and `SESSION_CLOSED`.
- WebGL renders no longer drop backgrounds when every viewport cell needs its own rectangle. The compatibility workaround for `@xterm/addon-webgl` 0.19.0 expands the background buffer only at its cell-count overflow and preserves alternating per-cell colors across screenshots and resize.

## 0.7.6

### Added

- `observe.view:"styled"` returns the compact text screen plus the terminal theme, the viewport's dominant `baselineBackground` and a prioritized, bounded summary of non-default style runs (effective `fg`/`bg`, `bold`, `italic`, `underline`, `inverse`). It runs entirely in the headless core without screenshots or Chromium, and suits text-only or weak-vision models. Style collection is opt-in per session: only a fully successful `styled` observation enables it for later frames, while default `compact`/`full`/`cells`/`diff` observations keep their previous output and lightweight path.
- Style-aware `diff`: `styleChanges` reports readable effective-appearance changes aligned to target grapheme units, including selection-highlight moves, color-only status changes and small fill or block progress updates. `themeChanged` and `baselineChanged` report global theme or dominant-background changes, and `styleChangesTruncated` marks budget exhaustion. Decorative animation, solid art and low-signal noise are filtered before budgeting.
- `FramesExportResult`, `GifExportResult` and `frames.json` expose the actual `renderer` when available, so callers can tell whether an export ran on WebGL or fell back to DOM.

### Changed

- Screenshots and the lazily activated visual layer now prefer WebGL when available and fall back to DOM. Explicit `renderer:"dom"` forces DOM for legacy baselines or throughput; explicit `webgl` still requests WebGL immediately. The same policy applies to glyph probes, replay, visual comparison and PNG-frame/GIF export.
- WebGL renders block and box-drawing characters as whole-cell custom glyphs, removing the per-cell antialiasing seams that split `▄` progress bars under the DOM renderer. WebGL uses integer cell widths, so default screenshot dimensions and render fingerprints can differ from earlier DOM captures.
- WebGL screenshot captures hide the canvas-rendered cursor, serialize concurrent captures per engine and ignore stable captures when the application already hid the cursor. Context loss falls back to DOM immediately, updates `renderer` metadata and viewport geometry, and keeps screenshots, input and Kitty layers working without a resize.
- OSC 4/10/11/104 color parsing now matches xterm.js, including `#RGB`, 9/12-digit hex and 1–4 digit `rgb:` forms. WebGL Kitty renders virtual placeholders without missing-glyph boxes, masks negative-`z` underlays by cell background attributes, bounds `preserveDrawingBuffer` to Kitty sessions and coalesces dirty renders and steady screenshots.
- Refreshed stable dependencies within their declared ranges: `@modelcontextprotocol/sdk` 1.32.3, `playwright-core` 1.66.1, `@biomejs/biome` 2.6.12, `typescript` 7.1.2 and `@types/node` 26.6.12. Transitive `hono` 4.13.28 resolves the low-severity GHSA-fchq-xxfc-3c5m advisory; `npm audit` reports no known vulnerabilities. `biome.json` migrated to the 2.6.12 schema and `THIRD_PARTY.md` was synchronized.

### Compatibility

- Existing visual-comparison and performance baselines captured with the old implicit DOM renderer must be re-recorded, or run with explicit `renderer:"dom"` to keep the legacy rendering. Reports always record the actual backend; a runtime WebGL context loss switches that session to `dom`.
- Recordings made with `renderer:"headless"` replay and export with WebGL first in 0.7.6. Recordings made with explicit `renderer:"dom"` keep DOM. Re-record with explicit `renderer:"dom"` or pin an older TuiLens release to reproduce legacy output. Export `renderer` describes the backend observed at export completion; frames captured before a mid-export fallback may retain earlier geometry, and GIF canvases stay at the first written frame size.
- `styled` tracking adds style collection to later observations of that session, including `watch`/`wait` frames. Typical screens stay in the sub-millisecond to low-millisecond range, while large, high-cardinality or software-GL (SwiftShader) screens can cost tens to hundreds of milliseconds per observation or screenshot. Explicit `renderer:"dom"` remains the throughput escape hatch. WebGL negative-`z` Kitty composition is a documented pixel-level approximation; exact per-pixel image comparisons should use explicit `renderer:"dom"`.
- `runProbe` rejects invalid `renderer` values with `INVALID_ARGUMENT`. `@xterm/xterm` 6.0.0 and `@xterm/addon-webgl` 0.19.0 are the validated versions for WebGL Kitty placeholder suppression; rerun `tests/images.test.ts` after upgrading them.

## 0.7.5

### Fixed

- Text waits verify committed frames, region bounds and cell styles. A headless timeout no longer starts Chromium. Pixel masks use PNG bounds.
- Recording HTML and scenario summaries redact input payloads. Unnamed performance samples use the action type and one-based position. Regenerate baselines that used input-derived names.
- Baseline comparisons reject missing, extra, duplicate or invalid metrics and check architecture and Node.js major version when present. Performance runs respect sample regions and `measure.startup` and create output directories.
- The CLI validates flags before dispatch, preserves region guards with `--frame` and prints one final JSON result after writing reports.
- Exports and offline reports protect their source file. Cancelled exports remove staged files. GIF export accepts `--strict-max-bytes` to reject an oversized first frame.
- Recorded scenarios finish step markers before `end`. Temporary evidence includes after-click screenshots and is removed with its JSON sidecars on success.

### Maintenance

- Shared text matching, input redaction and export validation across interfaces. Added bilingual version checks and regression coverage.

## 0.7.4

### Performance

- Snapshot diffs compare cursor and terminal modes field-by-field instead of running a generic deep-equal over
  every frame; the explicit field list covers every current mode field, including `synchronizedOutput` and the
  Kitty keyboard flags.
- `findText` uses a single-pass fast path for rows without wide characters and only builds the
  code-unit-to-column map when a wide-character row actually matches; `regionFingerprint` streams cell fields into
  SHA-256 instead of slicing the grid and serializing it as JSON.
- `unpackGrid` restores packed frames in one pass with an on-demand style-run reader and fixed-shape cell literals,
  removing `split()` temporaries and V8 hidden-class transitions.
- Replay, GIF/cast/frames export and evidence/HTML recording reports share one cursor-based recording JSONL parser
  (`src/recording/parser.ts`), dropping per-line Zod parsing and duplicate parsers while keeping the event, output,
  marker and header bounds.
- After the first frame, GIF export honors `maxBytes` by rolling back to the last complete frame and appending the GIF89a
  trailer, fills the canvas background with one 32-bit fill, and wraps PNG buffers without copying.
- Pixel comparison uses an integer fast path for opaque pixels, reuses the already-inspected PNG dimensions, and
  skips the mask lookup when no masks are configured.

### Added

- `npm run check` now runs `scripts/check-architecture.mjs`, which fails on cross-layer imports (`src/core`
  isolation and Playwright confinement) and missing bilingual doc counterparts. `AGENTS.md` documents the
  automated gates and the judgment calls they cannot cover.
- New property tests cover diff/locator/fingerprint invariants, OSC 8/OSC 52 fuzzing, cast redaction, GIF
  byte-budget rollback, concurrent typing cancellation and HTML report escaping; CLI flag hygiene and
  architecture-gate regression tests lock in command-specific flag rejection and import-boundary enforcement.

### Compatibility

- No public API, CLI or exported-file format changes. A crash or forced kill that leaves a recording without an
  `end` line but with at least one event still exports, and frames/GIF results now report `sourceTruncated`; a file
  with neither events nor `end` remains rejected as incomplete. Records after `end` are rejected consistently by
  export, replay and reports. Input events now share one contract in export, replay and reports: `action` must be an
  object with a string `type`, so a malformed action can no longer pass replay while failing export or reporting.
- GIF output stays within `maxBytes` when at least one frame can be rolled back; a single first frame that alone
  exceeds the budget is still written and marked truncated.

## 0.7.3

### Added

- `text` input actions accept an optional `delayMs` (integer 0–1000, default `0`) for per-grapheme typing. A positive
  value writes one complete grapheme at a time and waits between graphemes, so CJK characters, emoji and combining
  sequences are never split; the wait is cancellable and ends immediately when the process exits or the session closes.
  The waits run outside the session's serial queue, so output, recording, `observe` and exit handling keep running
  between graphemes and the echo is recorded at the real time; other `input()` calls stay ordered behind a slow input
  and, without an explicit `timeoutMs`, start their budget when their turn begins.
  `graphemeCount * delayMs` must not exceed 30000 ms, otherwise the input is rejected with `INVALID_ARGUMENT` before
  anything is written. CLI `tuilens type` and `tuilens input-wait` accept `--delay-ms <ms>` (other commands reject it),
  and scenario `input` steps accept `delayMs` on `text` actions. Recording and `watch` still emit a single `input`
  event for the whole action.
- `tuilens export --format gif --show-clicks` (SDK `showClicks: true`) overlays a click landing marker on the frame at
  each `click`/`mouseDown` time. Click times inside the window become their own sample time in change-driven,
  `--every-ms` and `--at-markers` sampling alike. The marker is a two-layer ring with a center crosshair in the same
  colors as the `clickText` `evidence.annotateTarget` annotation, positioned with the frame's own screenshot size and
  the live terminal size so it stays aligned after a `resize`; clicks outside the grid at that moment, or whose marker
  has no pixel inside the fixed canvas, are not marked. Frames that carry a visible marker are never merged with the
  previous frame, so each click time keeps its own frame even when two clicks land on the same cell (clicks recorded
  in the same millisecond share one frame). `showClicks` requires `format: "gif"`; `cast` and `frames` reject it with
  `INVALID_ARGUMENT`. CLI help, `docs/RECORDING.md` and `docs/PROTOCOL.md` are updated in English and Simplified Chinese.

### Compatibility

- Both capabilities are opt-in and default to off. `text` without `delayMs` is still written in a single call, and
  GIF export without `showClicks` produces the same frames as 0.7.2.
- Slow `text` input now sizes its default operation timeout to the estimated typing time plus 10 seconds; an explicit
  `timeoutMs` still wins. `inputAndWait` applies its wait budget only after the input is accepted.

## 0.7.2

### Fixed

- Exit events no longer lose their `code`. When the PTY terminates without a numeric exit status, the recorder now
  writes `code: -1` instead of omitting the field, and replay, `.cast`/frames/GIF export and recording reports accept
  older recordings that already lack it. `-1` means the exit status is unknown; `SessionInfo.exitCode` uses the same
  sentinel after such a termination. Previously TuiLens could write a recording that its own `INVALID_RECORDING`
  parser rejected, blocking replay and export of the whole session.

## 0.7.1

### Added

- `tuilens export --format gif` produces an animated GIF from a recording without ffmpeg or `agg`. The bundled
  pure-JS `gifenc` encoder quantizes each frame with its own 256-color `rgb565` palette, merges identical frames,
  compresses idle gaps with `maxIdleMs`, keeps the first frame's canvas across resizes, and bounds output with
  `maxFrames` (default 200, hard cap 300) and `maxBytes` (default and hard cap 16 MiB). `loop` controls infinite
  (`0`), no-loop (`-1`) or repeated playback. GIF screenshots include Kitty, SIXEL and iTerm2 images.
- Range slicing for `frames` and `gif`: `--from-ms`/`--to-ms` or `--from-marker`/`--to-marker` (SDK
  `ExportRangeOptions`). Marker matching accepts `name` or `label`, each pair is mutually exclusive, and missing
  markers report up to ten available names. Exports with a start after 0 replay from t=0 first, preserving earlier
  text, alternate-screen state, palette changes and inline images. `FramesExportResult` and `frames.json` include
  `startMs` and `endMs`.
- `exportRecording` IPC and SDK surface `format: "gif"`, the range fields, `minFrameMs`, `maxIdleMs`, `endHoldMs`,
  `maxBytes` and `loop`. CLI help, `docs/RECORDING.md`, `docs/PROTOCOL.md` and `docs/IMAGES.md` are updated in
  English and Simplified Chinese.

### Compatibility

- Existing `.cast` output, frame-export defaults, and 0.7.0 CLI/SDK/IPC/MCP contracts are unchanged.
- `GifExportResult` distinguishes `truncated` (frame/byte caps) from `sourceTruncated` (source recording truncated).

## 0.7.0

### Added

- `tuilens mcp-config --prompt` prints a setup prompt to paste into an agent. The agent checks the
  runtime, generates the configuration, writes only the `tuilens` entry after showing the change, and
  stops because stdio servers load on the next client start. After the restart it runs a one-session
  smoke test. Absolute paths reject line breaks and backticks.
- `tuilens/testing` subpath export ships `createTestHarness` and `withTerminal`. Callbacks get a
  Playwright-style `Terminal` handle; failures capture the screen and write a single-file HTML
  evidence report, with the path attached to `TuiLensAssertionError.assertion.htmlReport`.
- `Terminal.expectLink` and `Terminal.expectClipboard` wait for OSC 8 hyperlinks and the session
  clipboard. On Windows, ConPTY rewrites OSC 8 ids (for example `u-ref-1%...`) while keeping the
  original id as a prefix; other platforms pass the id through unchanged.
- OSC 8 hyperlinks are tracked per cell and returned as `snapshot.links` (bounded to 512 links, 2048-char
  URIs and 128-char ids). Links expire when their cells are overwritten, cleared or scrolled away.
- OSC 52 writes populate a session-scoped in-memory clipboard governed by `clipboard: "off" |
  "write-only" | "read-write"` (default `write-only`). Only `read-write` answers `?` queries. Writes are
  capped at 256 KiB per selection and 8 selections; invalid or oversized writes are counted, never crash.
  TuiLens never touches the host system clipboard or arbitrary paths.
- `SessionManager.clipboard` / `setClipboard`, the read-only MCP resource
  `tuilens://sessions/{id}/clipboard` and the `launch --clipboard` CLI flag expose the virtual clipboard.
- Kitty graphics: `o=z` zlib transport decoded through `DecompressionStream` with an 8 MiB bound and
  early `reader.cancel()` on overflow; `z` layering (`z<0` under text, `z>=0` over text) on two stacked
  canvases; source-rectangle cropping `x/y/w/h`; relative placement `P/Q/H/V` with cycle detection and a
  depth limit of 8. `t=f` and `t=s` remain rejected.
- Offline replay accepts `--at-ms <ms>`, `--at-event <n>` and `--no-screenshot` (`untilMs`, `untilEvent`,
  `screenshot` in the SDK and protocol). `--no-screenshot` uses the headless core only and never starts
  Chromium. `ReplayResult` reports `stoppedAtMs`, `totalEvents` and `totalDurationMs`; `screenshot` is
  `null` when capture is disabled.
- Scenario HTML reports show a collapsible text diff per step (red `-`, green `+`, row numbers and the
  changed region), bounded to 32 lines and 240 characters per line and marked `truncated` beyond that.
  All text is HTML-escaped. `ScenarioResult.steps[].diff` exposes the same summary to the SDK.

- Recording headers now carry `startedAt` (ISO-8601 UTC). `mark()` / `tuilens mark` /
  `terminal_mark` write bounded business markers (`name` 1–128, `label` ≤256, `data` ≤4 KiB) and are a
  safe no-op when recording is off. Scenarios auto-write `step:<n>:start|pass|fail` markers.
- `tuilens export --format cast|frames` exports asciicast v2 or a bounded PNG frame sequence. `.cast`
  uses the shared 16-color `DEFAULT_TERMINAL_THEME`, redacts `text`/`paste` input by default and exposes
  `--include-input-text` for a stripped 80-character preview. Frames replay once in order and cap at 300.
- Offline recording reports show `startedAt` and render markers as clickable timeline anchors while
  keeping the zero-external-request CSP.
- `watch` gains `mode: "events"` with raw ANSI `output`, redacted `input`, `resize`, `marker`, `dropped`
  and `exit` events. Each subscriber has an independent bounded queue (256 events or 2 MiB) and the PTY
  never waits for a consumer. Default `compact` mode is unchanged.
- `clickText` returns `target: { text, region, hitbox, point }`. `clickText` and `inputAndWait` accept
  opt-in `evidence: { before, after, annotateTarget }` producing before/after screenshots and a
  target-box annotation; the default path still takes no screenshot and does not start Chromium.
- `ScenarioSpec.evidenceOnFailure` retains interaction evidence on failure.

### Fixed

- `watch` events mode now dispatches every event on its own channel (`output`, `input`, `resize`,
  `marker`, `dropped`) instead of funnelling them all through `exit`; the CLI no longer needs to
  unpack `data.type` from the exit channel.
- `watch` input redaction is per-subscriber and also covers `raw` input. Previously one subscriber
  with `includeInputText: false` could overwrite the shared event for another subscriber.
- `watch` and `mark()` report a monotonic `atMs` even when disk recording is off, and `mark()`
  pushes markers to live event subscribers regardless of whether a recording is active.
- `exportRecordingFrames` uses one engine and a single sequential pass instead of replaying from
  the start per frame, and writes `frame-XXXX.png` directly so no duplicate `replay-*.png` files
  are left in the output directory.
- `scenario.evidenceOnFailure` attaches interaction evidence to the step result and the HTML report,
  and deletes the temporary screenshots on passing runs. `input` steps also capture evidence.
- `replay` rejects marker `data` larger than 4 KiB, matching the writer.

### Changed

- `ReplayResult.screenshot` widens to `... | null`. Existing callers that always pass the default
  `screenshot: true` keep receiving a PNG path.

- `FramesExportResult` adds `sourceTruncated` so `truncated` now means only "the `maxFrames` cap was
  reached". Frames at the same millisecond are aggregated: `marker` keeps the first label and
  `markers` lists every marker at that `atMs`.

## 0.6.1

- Each MCP instance now owns its terminal sessions across IPC reconnects. The daemon checks ownership before
  accepting input, returning a live screen or closing a session. Use `terminal_handoff` and `terminal_adopt`
  to transfer control and disconnect cleanup together. CLI sessions remain usable across CLI invocations.
- CLI and MCP resolve relative launch directories, replay files and baselines from the caller's working directory.
  Unicode diff regions follow terminal cell widths, and `inputAndWait` can confirm an exit without further output.
- Performance reports record the renderer used for sampling. Updating a baseline preserves the previous measurements
  and the regression exit status. Recording bundles include the original replayable JSONL.
- Added bilingual getting-started guides and a reproducible terminal demo.

On Windows, finish active sessions and run `tuilens shutdown` before updating the global package. Restart MCP clients after installation. To run two versions side by side, use separate installations and `TUILENS_HOME` directories. [Windows upgrade steps](docs/GETTING-STARTED.md#windows-global-upgrades) · [Session handoff](docs/MCP-SETUP.md#multi-agent-use)

## 0.6.0

### Added

- Scenario, performance and recording outputs now share a versioned Evidence Bundle with explicit
  artifact roles for screenshots, failure evidence, compare images, baselines and recordings.
- `scenario --html` and `perf --html` render zero-dependency single-file HTML reports with timelines,
  compare sliders, SVG charts, matrix tabs and bounded image inlining. `tuilens report` renders an
  existing JSON result or JSONL recording offline.
- HTML reports escape dynamic text and script JSON, inline at most 8 MiB per image and 24 MiB total,
  bound recording replay text to 2 MiB, and expose the Evidence Manifest as embedded JSON.
- SDK exports the three HTML renderers, Evidence Bundle types/builders, image budgets and the bounded
  recording parser.
- MCP v2 exposes bounded `tuilens://` resources for sessions, compact screens, PNG screenshots,
  metrics and artifacts, plus `tui_reproduce_bug` and `tui_visual_regression` prompts.
- `tuilens mcp-config` generates JSON, Codex TOML and Claude Code commands for global, npx and
  absolute executable modes.

### Changed

- Text sessions now use a browser-free `@xterm/headless` terminal core by default.
  Chromium and the xterm.js DOM/WebGL surface load lazily for explicit renderers, image protocols,
  screenshots and visual comparisons.
- `renderer` now reports `headless`, `dom` or `webgl` from live session state; `visualSyncDegraded`
  marks a truncated 4 MiB visual replay when the browser layer attaches late.
- `benchmark:overhead` accepts `--renderers headless,dom,webgl` for startup and RSS comparisons.
- Recording headers move to version 2 with the renderer captured at recording start; the legacy
  image-mode field and its replay mapping are gone.
- Local IPC now uses persistent v2 NDJSON connections with one-time authentication, multiplexed
  requests, per-id cancellation, bounded in-flight requests and server-pushed `watch` frames.
- `scenario` and `perf` emit real progress events, and the CLI `watch` consumes daemon events instead
  of polling `observe`.
- MCP forwards real daemon progress for `wait`, `inputAndWait`, `replay`, `scenario` and `perf`;
  timed heartbeats are removed.
- MCP instructions and tool descriptions document the compact -> inputAndWait -> diff observation
  loop and keep screenshots explicit.
- `observe` now uses `view: "compact" | "full" | "cells" | "diff"`. `diff` requires `fromFrameId`,
  returns changed lines plus a wide-character-aware bounding region, and falls back to compact text
  after the 16-frame lightweight history is exhausted.
- Screenshots are opt-in with `screenshot:true` for every observation view.
- Performance results retain a bounded RSS timeline for reporting; scenario steps record a human-readable
  action/condition detail plus grid dimensions.

### Fixed

- Visual replay now rebases its initial grid when evicted resize events are no longer available, and
  releases the replay buffer after the visual renderer attaches.
- `watch` retries after `FRAME_PENDING` instead of waiting for an unrelated frame notification.
- IPC preserves real socket errors such as `EACCES` instead of masking them as an unavailable daemon.
- `shutdown` flushes its response before stopping the daemon, with a bounded fallback timeout.
- Diff regions now extend through a shared suffix when a per-line insertion or deletion changes the
  display width, so callers can crop or compare every shifted cell.
- `observe` with `view:"diff"` keeps explicitly requested scrollback on a cache hit while still
  omitting viewport text and cells.
- `mcp-config` invalid client/mode errors now expose the specific English message instead of placing it
  in `details`.

### Removed

- Removed the per-request short IPC connection protocol.
- Removed `observe.compact`, `includeCells`, CLI `--compact`, `--cells` and `--no-screenshot`.
- Removed `launch.images`, CLI `--images`, `ImageProfile` and `imageProfileGraphics`.
  Use `terminalProfile` capabilities or orthogonal `graphics` options.
- Removed MCP progress heartbeats.

## 0.5.5

### Fixed

- macOS performance runs now sample the real process tree through `ps`; `peakRssBytes` and
  `peakProcesses` no longer collapse to zero.
- Multi-condition waits retry `FRAME_PENDING`, advance backoff once per poll, and perform a final
  check after a deadline-truncated sleep.
- `Terminal.expectNoText()` now honors region column bounds and style filters; assertion failure
  screenshots use the same 5 second lower bound as other evidence captures.
- Concurrent `launch()` calls prepare engines in parallel while pending launches retain their slot;
  the admission lock is released after the pending launch is registered.
- `watch --control` serializes forwarded input so fast keystrokes cannot overtake each other, and
  `watch` exits after the monitored session has exited.
- Performance reports retain process-tree sampling `errors`, `lastError` and `peakRootRssBytes`
  instead of silently reducing failures to zero.
- Scenario observation and failure evidence skip character grids and use a 5 second evidence timeout.
- IPC treats `SHUTTING_DOWN` as recoverable during auto-start, and startup-lock rollback verifies the
  created file identity before unlinking.
- Browser host disposal waits for an in-flight launch before deciding whether to close the browser.
- Local IPC removes the per-request preflight ping, uses an owner-token autostart lock, cleans stale
  macOS sockets after an inode-checked bind failure, and uses constant-time token comparison.
- Replay participates in the same admission and exited-session reclamation path as launch.

### Changed

- Replaced the full `playwright` package with `playwright-core`; Chromium remains an explicit runtime
  prerequisite installed with `npx playwright-core install chromium`.
- Stable dependencies use SemVer ranges. `node-pty` moves to `1.2.0-beta.18` and remains the only exact
  prerelease pin until a stable compatibility release can replace it.
- `src/version.ts` is generated from `package.json`; mismatch checks run in the quality gate.
- Timeout evidence screenshots now use the same 5 second lower bound as confirmed-input screenshots.
- Dispatcher params are validated once; process-tree lookup uses pid/parent maps.
- Clean-install smoke now runs `doctor` and verifies browser/PTY/storage module loading, not only
  package version and CLI entry.

### Added

- Tag-driven npm publish/provenance, GitHub Release, version/tag validation and clean-install smoke
  workflows.
- Biome lint and formatting gates, coverage thresholds, scheduled soak runs, dependency drift artifacts
  and Dependabot updates.
- Release documentation and explicit renderer/image-protocol boundaries with replacement criteria.

## 0.5.0

### Performance

- **Snapshot transport rewritten.** Character grids are packed into two strings inside the browser and unpacked in Node. A 160×50 `observe` dropped from ~770 ms to ~4 ms; `find` from ~940 ms to ~5 ms.
- `observe`/`snapshot` accept `cells:false`; `find`, `wait`, `compare`, `inputAndWait` and `timeoutEvidence` skip the grid when they do not need it. `observe` over CLI/MCP now builds the grid only when `includeCells` is requested.
- Wait polling uses adaptive backoff (2 ms → 50 ms) instead of a fixed 50 ms tick, so `wait` and `perf` measurements are no longer quantized by the poll interval. Timeouts are now honored (~1.1 s for a 1 s timeout, previously ~2 s).

### Added

- `doctor` command for local runtime, browser, `node-pty`, storage and daemon diagnostics without starting the daemon.
- `ping` now reports daemon uptime plus live session, launch and replay counts; `shutdown` is idempotent when no daemon is running.
- `observe --compact` trims line ends, omits cells and defaults to no screenshot; `watch` streams changed frames as JSONL and supports explicit `--control` TTY handoff.
- Engine-side `probeText` evaluates regional text/style matches without transferring the full character grid before a match.
- MCP long-running calls emit progress heartbeats when requested; cancellation aborts the matching daemon operation.
- Optional `TUILENS_PTY_WORKER=1` / `ManagerOptions.ptyWorker` isolates `node-pty` in a per-session child process.
- `probe` reports fixed-glyph widths plus renderer/font/grid metadata and a stable fingerprint; snapshots expose `render`.
- Screenshot font pinning via `TUILENS_FONT_FILE`/`ManagerOptions.fontFile`, with a font hash in `render`;
  the default renderer injects circled-numeral-only local fallbacks, and `probe --strict-font` detects
  inconsistent circled-numeral glyph scale.
- `paint()` and `snapshot.render.paintMs` expose frame-level paint timing; `npm run soak` provides a bounded soak check.
- The macOS runner joins the CI matrix as an experimental platform.
- Optional WebGL renderer (`launch --renderer webgl`) on top of xterm.js, with DOM as the default.
  The actual renderer is returned in sessions and recorded in recording headers, scenario/perf environments,
  observation metadata and visual comparison JSON. WebGL failure falls back to DOM and reports the actual value.
- Regression coverage for 120 block glyphs: WebGL must not reintroduce periodic 9/10px dark columns.
- English-default localization for CLI help, MCP tool descriptions, errors and assertion messages;
  set `TUILENS_LANG=zh-CN` for Simplified Chinese. Structured errors retain both `messageEn` and `messageZh`.
- Terminal capability profiles: built-in `kitty`, `wezterm`, `iterm2`, `windows-terminal`, `alacritty`, `vscode`, `tmux`, `xterm-256color` and `linux` presets; JSON `extends` derivatives; `--terminal-profile`; orthogonal `graphics`; profile-driven environment, replies, image protocols, keyboard capability query and scrollback.
- Scenario and performance `profiles: [...]` matrices, with per-profile reports and a perf comparison table. The default remains `xterm-256color`.
- `perf` command/MCP tool/SDK API: declarative performance scenarios with warmup rounds, per-round process restarts, `{{seq}}` evidence templates, setup history growth, process-tree RSS sampling, baseline files and threshold-based regression gating.
- Testing assertion layer (`terminal()`, `Terminal#expectText/expectNoText/expectCursor/expectSize`) with expected/actual/screenshot on failure.
- JUnit XML output (`--junit`) for scenarios and performance runs; CI uploads evidence artifacts and runs a report-only perf smoke on pull requests.
- `observe.scrollback` reads viewport-above history lines (text only) so scrolled-away content can be asserted.
- Kitty keyboard protocol (`CSI u`) and xterm `modifyOtherKeys` detection and encoding: `Shift+Enter`, `Ctrl+Enter`, `Ctrl+Space`, `Shift+Tab` and modified function keys are now expressible. Ctrl+letter keeps its traditional C0 byte under `modifyOtherKeys`.
- `TerminalModes.keyboard` exposes negotiated keyboard protocol state.
- `ManagerOptions.maxSessions` and `TUILENS_MAX_SESSIONS`; sessions now share one Chromium process via a reference-counted host.
- `errorRecord` returns `messageEn` from a stable error-code catalog.
- `LICENSE` (MIT) and `package.json` `files`/`license`/`repository` metadata.

### Changed

- Daemon shutdown handles `SIGBREAK` on Windows and `SIGHUP` on POSIX in addition to `SIGINT`/`SIGTERM`.
- CI now covers Node.js 22 and 24 on Windows, Linux and macOS.
- Pinned `node-pty@1.2.0-beta.14`: 1.1.0 ships a non-executable macOS `spawn-helper` and leaks file descriptors across repeated PTY spawns, which prevents the macOS CI job from launching any PTY.
- `images` is deprecated and internally maps to `capabilities.graphics`. DA1 feature `4` follows the resolved SIXEL capability.
- Windows sessions that explicitly select a profile use the bundled node-pty ConPTY DLL so DA1/DA2 queries reach the emulator, with a bounded conout worker cleanup and a final profile-aware reply rewrite. The default fast path keeps system ConPTY.
- Silenced node-pty's Windows console-list helper when `AttachConsole` fails during cleanup and made it fall back immediately instead of printing a stack trace and waiting for the 5 s timeout.
- Wheel `to:"top"/"bottom"` is written to the PTY in 20 batches of 100 events with event-loop yields, so long scrolls are cancellable and do not burst the application.
- `createBrowserEngine` still owns an isolated browser; `SessionManager` uses a shared host by default.
- Launch admission reclaims the oldest exited sessions when the session budget is full; running sessions still return `SESSION_LIMIT`.

- Added explicit pending-frame `clickText` targeting with unchanged region guards.
- Added page-unit wheel scrolling and bounded top/bottom navigation across SDK, CLI and MCP.
- Preserved unrelated input under `protocolReplies:"suppress"` and improved invalid `colorMode` diagnostics.
- Added real PTY pending-click and MCP `colorMode:"truecolor"` regression coverage.

## 0.4.0

- Added delayed terminal-reply filtering, `protocolReplies` launch policy and protocol reply metrics.
- Added `clickText` hitbox/point/offset targeting and mouse button/modifier support.
- Added `inputAndWait` across SDK, CLI and MCP with text, size, stable, exit and cursor conditions.
- Added cursor visibility/style/blink metadata and default hidden cursors in screenshots.
- Added forced repaint and grid-geometry validation before capture to reduce stale resize PNGs.
- Added Windows `PATH`/`PATHEXT` executable resolution for bare commands such as `ssh`.
- Fixed `click-text --json` and `input-wait --json` method aliases.

## 0.3.0

- Added the `iterm` image profile and OSC 1337 inline images in `all`.
- Added optional-size normalization, multipart transfers, aspect-ratio fitting, and bounded image validation.
- Added image capture, malformed-input recovery, PTY and replay regressions for the new profile.

## 0.2.0

- Added opt-in SIXEL and bounded inline Kitty graphics, including Unicode virtual placements.
- Added region captures, PNG comparisons, masks, diff files and read-only baselines.
- Added mouse down/up, drag and modifiers.
- Added output recording, bounded offline replay, and declarative scenario reports.
- Added style/unique/nth targeting, frame/region input guards and fresh-frame waits.
- Added cancellation, recording-integrity, bounded-file and image-resource regression coverage.
- Added English-first documentation with Simplified Chinese translations.

## 0.1.0

- Initial PTY, browser engine, CLI, MCP, SDK, observation and input support.

## 简体中文

未发布：`tuilens mcp-config --prompt` 输出一段可粘贴给 Agent 的接入提示词。Agent 检查运行环境、生成配置、
在展示改动后只写入 `tuilens` 条目，然后停下来，因为 stdio server 只在客户端下次启动时加载。重启后它用一个
会话跑冒烟测试。绝对路径拒绝换行符和反引号。

0.6.1 为每个 MCP 实例分配独立的会话归属。跨实例操作终端前，通过一次性令牌交接控制权和断开清理责任。
CLI 和 MCP 按调用方目录解析相对路径，修复了 Unicode 差异区域和无输出退出时的输入确认。
性能报告记录实际渲染器，更新基线时保留旧测量值和回归退出状态。录制包保留可回放的原始 JSONL。
新增双语入门指南和可复现的终端演示。Windows 全局升级时，请待活动会话结束后运行 `tuilens shutdown`，再安装新版并重启 MCP 客户端。并行使用两个版本时，请分别使用独立的安装目录和 `TUILENS_HOME`。[Windows 升级步骤](docs/zh-CN/GETTING-STARTED.md#windows-全局升级) · [会话交接](docs/zh-CN/MCP-SETUP.md#多-agent-协作)

0.6.0：完成 TerminalCore/VisualRenderer 分层、持久化 IPC v2、声明式观察与增量 diff、
Agent 原生 MCP v2 与统一 Evidence Bundle。新增零外部依赖单文件 HTML 报告、`scenario/perf --html`、
`tuilens report`、三类报告 SDK 导出与 CI 证据归档；单图内联上限 8 MiB、总计 24 MiB，
动态文本与内嵌 JSON 均安全转义。版本升级至 0.6.0，npm 发布保持手动安排。

0.5.5：修复 macOS 进程树采样、组合等待 `FRAME_PENDING`/退避/末次检查、浏览器宿主 dispose 竞态、
本机 IPC 自动启动竞态、macOS 残留 socket 和回放槽位回收；`playwright` 替换为 `playwright-core`，
稳定依赖改用 SemVer 范围，`node-pty` 更新至 `1.2.0-beta.18`。版本号从 `package.json` 生成，
新增 Biome/格式/覆盖率门禁、定时 soak、依赖漂移归档、tag 驱动的 npm publish/GitHub Release、
干净安装烟测和发布文档，并记录浏览器引擎与图片协议边界。

0.5.0：新增 `doctor` 本地诊断命令，检查运行时、浏览器、`node-pty`、存储和 daemon 状态但不启动 daemon；
`ping` 返回 daemon 运行时长和会话/启动/回放计数，未运行 daemon 时 `shutdown` 可幂等成功。
新增 compact 观察、watch/control、引擎侧区域 probeText、MCP 进度与取消、可选 PTY worker、
固定字形 probe、render/paint 元数据、soak 脚本；CI 覆盖 Windows/Linux/macOS 上的 Node.js 22 与 24。
截图字体可用 `TUILENS_FONT_FILE`/`ManagerOptions.fontFile` 固定，并在 `render` 中记录字体哈希；
默认渲染注入只覆盖圈码的本地 fallback，`probe --strict-font` 会检查圈码字阶。
新增可选 WebGL renderer（默认 DOM），session、录制、scenario/perf、观察和视觉比较元数据
记录实际 renderer；WebGL 不可用时回退并回传 DOM。增加 120 个块字符的周期暗列回归测试。
新增终端能力画像与 9 个内置 preset，支持 JSON `extends` 派生、`--terminal-profile`、
正交 `graphics` 和 profile 驱动的环境/应答/图片/键盘查询/回滚缓冲；场景与性能测试支持
`profiles: [...]` 矩阵并输出 profile 维度对比表。`images` 标记为弃用并映射到 `capabilities.graphics`。
Windows 显式选择 profile 时使用随包 ConPTY DLL，并在应答进入 PTY 前按 profile 做最终改写；
未显式选择 profile 的默认路径继续使用系统 ConPTY。另新增未提交帧的显式 clickText 定位
（保留区域指纹）、按页和首尾滚动导航；
suppress 不再吞掉无关输入，非法 colorMode 诊断包含收到的值，并补充真实 PTY 与 MCP 回归。
Windows 清理阶段的 node-pty 辅助进程在 `AttachConsole` 失败时不再输出告警，并立即回退，
不再空等 5 秒超时。node-pty 固定到 `1.2.0-beta.14`：1.1.0 的 macOS npm 包缺少
`spawn-helper` 执行位，并在反复启动 PTY 时泄漏文件描述符。
会话额度满时，新启动会先回收最旧的已退出会话，运行中的会话不会被自动关闭。

0.4.0：新增迟到终端应答过滤与策略、clickText 命中区、inputAndWait、光标元数据与截图默认隐藏光标、
截图强制重绘和 resize 网格校验、Windows 裸命令 PATH/PATHEXT 解析，并修复 JSON 命令别名。

0.3.0：新增 iterm 图片档与 OSC 1337 内联图片，支持分段传输、可选尺寸字段、
宽高比例适配和有界校验；补充截图、异常恢复、PTY 和回放回归。

0.2.0：新增原生图片子集、区域截图与视觉比较、拖拽和修饰键、录制回放与场景、样式定位与过期保护；
补充取消/完整性/容量回归，以及默认英文和中文对应文档。

0.1.0：初始 PTY、浏览器引擎、CLI、MCP、SDK、观察与输入支持。
