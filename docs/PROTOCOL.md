# Protocol examples

[English](PROTOCOL.md) · [简体中文](zh-CN/PROTOCOL.md)

CLI payloads use `--json`, `--file`, or `--stdin`. MCP tool arguments use the same object.
Session IDs are returned by launch. Coordinates are zero-based cells unless a field explicitly says pixels.

## Local IPC v2

The daemon accepts only persistent NDJSON connections. The first frame authenticates the connection:

```json
{"type":"auth","version":2,"token":"<hex>"}
```

MCP instances also send a private UUID in the auth frame’s `ownerId` field and require `scoped: true`
in the `auth_ok` reply. The identity persists across reconnects for the lifetime of the MCP instance. CLI
connections omit this field and share the CLI session scope. [Ownership and handoff](MCP-SETUP.md#multi-agent-use)

The daemon answers `auth_ok` with its pid and version, or `auth_error` and closes the connection. The
default handshake timeout is 15 seconds. After authentication, one connection multiplexes requests:

```json
{"type":"req","id":"<uuid>","method":"observe","params":{},"stream":true}
{"type":"cancel","id":"<uuid>"}
{"type":"event","id":"<uuid>","event":"frame","data":{}}
{"type":"res","id":"<uuid>","ok":true,"data":{}}
```

Requests are limited to 1 MiB per line and 64 in-flight requests per connection. Cancelling an id
only aborts that request. Reusing an in-flight request ID is a connection-level protocol violation
and closes the connection without a second terminal response. `watch` is a server-pushed stream
(`frame` and `exit` events); the CLI no longer polls `observe`. `wait`, `inputAndWait`, `scenario`,
`perf` and `replay` use `progress` events with `{kind,profile?,current,total,elapsedMs}`. Progress is
only emitted from real operation progress. `wait`, `inputAndWait` and `replay` are throttled and
capped at 100 daemon events; `scenario` and `perf` report each step/round, and the MCP adapter
coalesces forwarded notifications to at most 100 per tool call.

`watch` defaults to `mode: "compact"` and pushes `frame` and `exit` exactly as before. `mode: "events"`
switches the same stream to raw events:

```json
{
  "id": "SESSION_UUID",
  "intervalMs": 50,
  "mode": "events",
  "includeOutput": true,
  "includeInput": true,
  "includeResize": true,
  "includeMarkers": true,
  "includeInputText": false
}
```

Each raw event uses its own channel, named after its `type`. The CLI adds `data.event` and writes one JSON object per line.
These three lines come from `watch <id> --mode events` with a four-character input and no application echo.

```jsonl
{"ok":true,"data":{"event":"output","type":"output","data":"\u001b[32mREADY\u001b[0m","atMs":724}}
{"ok":true,"data":{"event":"input","type":"input","action":{"type":"text","text":"(4 chars)"},"atMs":806}}
{"ok":true,"data":{"event":"exit","type":"exit","code":0,"atMs":808}}
```

The `resize` event carries `cols` and `rows`, `marker` carries `name` and optional `label` and `data`, and `dropped` reports `droppedEvents` and `droppedBytes`.
An unknown exit code is `-1`. Set `includeFrames: true` to receive compact `frame` events as well.
Input events for `text`, `paste` and `raw` show lengths unless `includeInputText: true` is set.
Every subscriber keeps an independent bounded queue (256 events or 2 MiB); when it
fills, the oldest `output` block is dropped and a `dropped` event is emitted. Resize and exit are retained
preferentially, and the PTY write path never waits for a consumer.

`timeoutMs` expiry is a normal end of watch in both modes: the call resolves with
`{ frames, timedOut: true }`, including in `mode: "events"` with `includeFrames: true` when the timeout fires
while a compact frame observation is pending or waiting to retry `FRAME_PENDING`. Already queued raw events
are flushed in order before that return.

A local timeout classifies the outcome first as above, and an aborted watch signal still maps to
`ABORTED` / `SESSION_CLOSED` first. Otherwise frame observation failures (in `compact` mode and in
`events` with `includeFrames: true`) are classified as follows:

- `FRAME_PENDING` is retried after 8 ms; a timeout or cancellation during that wait is classified as above.
- An observation rejecting with `PROCESS_EXITED` ends watch normally. Compact watch falls through to its
  status check and emits its compact `exit` event once the session is no longer running, otherwise it waits
  for a change or timeout. Events watch flushes raw events already queued during the observation and
  resolves promptly with `{ frames, timedOut: false }` without waiting for another exit notification or the
  timeout; it does not synthesize an `exit` event, so raw `exit` is delivered only if the session queued one.
- If the watch has not timed out and its signal is not aborted, and the observation itself rejects with
  `SESSION_CLOSED` (for example a stub or custom `observe`), the watch rejects promptly with that original
  error, keeping its message and details. A real session close instead aborts the watch signal first:
  pending observations and waits are cancelled and the watch rejects with `SESSION_CLOSED` from the watch
  cancellation path, whose `messageZh` is `"watch 已取消"` rather than the underlying observation's
  message. Aborting the caller's signal (without closing the session) rejects with `ABORTED` from that same
  cancellation path.
- All other observation errors (for example `ENGINE_FAILED` or non-`TuiLensError` exceptions) propagate
  unchanged.

`mark` is an ID-based method: `{ id, name, label?, data? }` returns `{ atMs }`. It writes a bounded marker
into an active recording. Live event subscribers receive the marker even when recording is off.

### CLI watch recovery and control

`launch` returns a session ID once the process starts. For automation, use `wait <id> --text READY`
with the application's actual prompt before sending input. A running snapshot confirms that
`watch --control` has attached to the session. The application may still be initializing.

If the IPC connection drops, the CLI resubscribes to the same session with the same identity.
It checks the original endpoint, token and daemon PID and never starts a daemon or recreates a PTY.
The retry delays are 75, 150 and 300 ms. A recovered stream must stay connected for 10 seconds
after its first snapshot to reset that budget. Each recovery attempt has 5 seconds to receive
a snapshot, including authentication. A positive `--timeout` covers the entire watch including
backoff and handshakes. Each subscription receives only the remaining time. With `--timeout 0`
the retry limits still apply. A session exit ends the watch. Authentication failures, daemon
replacement, remote errors and exhausted retries end it with an error. Timeout and Ctrl+C
end it with one `{ "stopped": true, "frames": … }` result.

If the daemon starts with a very short `TUILENS_IPC_TIMEOUT_MS`, it can close an idle
connection while the session is still running. Repeated idle disconnects can exhaust the
retry budget and end `watch` with `IPC_CLOSED` before it receives the exit event. Leave the
variable unset for quiet sessions and use `watch --timeout` to limit the total wait.

Compact mode emits complete snapshots and skips unchanged frame IDs. In events mode the CLI
prints one line per interruption, even when several attempts fail before a snapshot arrives:

```jsonl
{"ok":true,"data":{"event":"gap","type":"gap","reason":"ipc_disconnect"}}
```

Raw events in the gap cannot be counted or replayed. The daemon's existing `dropped` event
still counts queue overflow. On recovery, `data.event` is `"frame"` on the first complete
compact observation, with `data.session`, `data.snapshot` and `data.screenshot: null`, even if
its frame ID matches the previous screen. `--no-output` also suppresses this snapshot.
Input redaction and event filters persist across subscriptions.

Once resubscribed, the CLI streams raw events even while a synchronized frame is pending.
Events can arrive between `gap` and `frame`, and the process can exit before a complete frame
is available. Replace the local screen with the recovery snapshot, then apply only the
`output` and `resize` events that follow it. The snapshot already includes earlier screen
changes, including PTY output buffered when the subscription began.

`--control` requires a TTY. Before the first running snapshot it buffers up to 512 chunks
or 64 KiB of UTF-8, whichever comes first, then sends them in order, one request at a time.
While paste mode is unknown it discards bracketed pastes and multi-character chunks containing
CR or LF. A single Enter is a key. Once the mode is known, live input passes through as
`raw` (pending queue up to 512 chunks or 1 MiB, subject to normal request limits).
Overflow stops watch and clears the queue. Disconnect, cancellation and failure discard pending
input, including incomplete pastes. Keys typed during recovery are ignored until a fresh running
snapshot arrives. The CLI never retries an input, even when its acknowledgement was lost.
Ctrl+C detaches locally and leaves the session running.

## Recording export

`exportRecording` is a local file method:

```json
{
  "path": "artifacts/session.recording.jsonl",
  "out": "session.gif",
  "format": "gif",
  "fromMarker": "login",
  "toMarker": "done",
  "everyMs": 100,
  "maxFrames": 120,
  "loop": 0
}
```

`format` is `cast`, `frames` or `gif`. `fromMs`/`toMs` and `fromMarker`/`toMarker` select an inclusive window for
`frames` and `gif`; the two forms in each pair are mutually exclusive. Range fields are rejected for `cast`, and
GIF-only fields are rejected for any non-`gif` format. Markers match by `name` or `label`, and `toMarker` takes the
first match at or after the start. GIF-only fields are `minFrameMs` (20–5000), `maxIdleMs` (50–30000), `endHoldMs`
(0–30000), `maxBytes` (4096–16777216), `loop` (-1 or 0–65535) and `showClicks` (boolean, default false; overlays
click landing markers on frames at click times). `everyMs` has a minimum of 50 for GIF and 100 for
frames. The start must not be later than the end; otherwise the method fails with `INVALID_ARGUMENT`.

Only `cast` accepts `noInputMarkers` and `includeInputText`. Use `everyMs`, `atMarkers` and `maxFrames` only with `frames` or `gif`.
For `frames`, specify an interval, `atMarkers: true` or both. For GIF, `strictMaxBytes: true` rejects an oversized first frame with `EXPORT_FAILED`. Otherwise the exporter keeps it and sets `truncated`.

The response mirrors the SDK result and adds `format`. `frames` and `gif` results (and `frames.json`) also carry
`renderer` (`"dom"` or `"webgl"`) when the engine reports one: it is the actual backend observed at the end of the
export, read before the engine closes. If the WebGL context is lost and falls back to DOM mid-export, the field
shows `"dom"` even though frames captured earlier may still use WebGL geometry (GIF keeps its canvas at the
first-frame size); re-export in a stable environment or use explicit `renderer: "dom"` when every frame must share
one backend. `truncated` reports frame/byte limits; `sourceTruncated`
reports the source recording independently. GIF export replays once from t=0 internally when the window starts later,
preserving earlier text and inline-image state. See [Recording](RECORDING.md#gif).

## Exact targeting

```json
{
  "id": "SESSION_UUID",
  "text": "Run",
  "region": { "x": 0, "y": 0, "width": 40, "height": 10 },
  "options": { "style": { "bold": true }, "selection": "unique" }
}
```

Use with `find` or `clickText`. `selection` accepts `all`, `unique`, `first`, `last`.
`nth` is zero-based and cannot be combined with a non-`all` selection.
Every covered cell must match the requested foreground, background, bold, italic or underline style.
`find` returns the frame and a region fingerprint for each match.

`clickText` also accepts an explicit hit area:

```json
{
  "id": "SESSION_UUID",
  "text": "Collapse",
  "options": {
    "hitbox": { "right": 3 },
    "point": "right",
    "offset": { "x": 0, "y": 0 },
    "button": "left",
    "modifiers": { "shift": false }
  }
}
```

`hitbox` expands the text bounds in cells; `point` supports `center`, `left`, `right`, `top` and `bottom`.
An expanded hitbox or final point outside the grid returns `INVALID_HITBOX`, and the guard fingerprint covers the full hitbox.
`clickText` returns the session plus a `target` object: `{ text, region, hitbox, point }`. `region` is the
matched text bounds, `hitbox` is the expanded click area and `point` is the final cell. The default call
takes no screenshot and does not start Chromium.

`options.evidence` opts into visual evidence and defaults to off:

```json
{ "evidence": { "before": true, "after": true, "annotateTarget": true } }
```

`before` captures a screenshot before the click, `after` captures one after it, and `annotateTarget` draws a
highlight box around `target.region`/`target.hitbox` and a crosshair at `target.point` on the before image,
writing a separate `annotatedScreenshot`. The result carries `evidence: { beforeScreenshot, afterScreenshot,
annotatedScreenshot }`. Each screenshot reports `path`, `width`, `height` and `frameId`.

Evidence is collected in stages. The before screenshot is captured before the click. The click is then
delivered; on the success path the after screenshot is captured immediately after delivery and the requested
annotation is rendered last from the before image, so annotation work never delays the post-click capture.
Each piece is kept as soon as it completes. If the click has already been delivered and a later evidence step
fails, `clickText` rejects instead of returning a partial success, and the `TuiLensError` carries a
`ClickTextDeliveryDetails` object in `details`: `{ accepted: true, target, evidence }`. `target` is the same
object a successful result returns. `evidence` contains only screenshots that were fully acquired before the
failure:

- If the after screenshot fails, `beforeScreenshot` is retained. When `annotateTarget` was requested,
  `clickText` then makes a best-effort annotation from the before image on this failure path; if that
  succeeds, `annotatedScreenshot` is added to the partial evidence. The primary after-screenshot error is
  still thrown. If the salvage annotation also fails, the primary error's code and localized messages are
  unchanged and the secondary reason is recorded in `details.annotationError`.
- If annotation fails after a successful after screenshot, `beforeScreenshot` and `afterScreenshot` are
  retained.
- When only `after` was requested, `evidence` may be `{}`.

The error keeps the original failure's `code`, `messageZh` and `messageEn`; a non-`TuiLensError` failure is
wrapped as `INTERNAL` with the original reason in `messageZh` and `details.reason` (and the generic English
internal error in `messageEn`), matching `errorRecord`. Original object-valued `details` are preserved
alongside the fields above; non-object original details are kept under `causeDetails`. CLI and MCP errors
expose the same `details`; scenario reports keep the recovered evidence and delivery status as described in
[Recording](RECORDING.md#scenarios). A failure before delivery (target matching, before screenshot or click
guards) does not carry these delivery details.

If synchronized output never commits, `clickText` additionally accepts `options.allowPendingFrame:true`.
This is an explicit escape hatch for reading the pending character buffer, not a guarantee of a stable PNG.
The target region is still fingerprint-checked immediately before clicking; frame guards, ordinary observe and screenshots are unchanged.

## Scroll navigation

```json
{ "type": "scroll", "x": 20, "y": 10, "direction": "down", "unit": "page", "amount": 5 }
{ "type": "scroll", "x": 20, "y": 10, "to": "top" }
```

`unit:"page"` expands each requested page to the current terminal row count. `amount` is 1–100 wheel units before expansion.
`to:"top"`/`"bottom"` sends a bounded sequence of up/down wheel events at the chosen coordinates and cannot be combined with
`direction`, `unit` or `amount`. These are application-level navigation requests, not absolute history-row addressing.
The application must enable character-cell SGR mouse reporting; its scrollback size and per-event line consumption still apply.
Use `drag` for scrollbar dragging or `key` for `Home`, `End`, `PageUp` and `PageDown` when the application handles those keys.

`to:"top"`/`"bottom"` is written to the PTY in 20 batches of 100 events, yielding to the event loop between batches.
The total event count is unchanged, but the input is no longer one 20 KB burst and the operation can be cancelled.
A normal wheel scroll remains a single write.

## Scrollback

```json
{ "id": "SESSION_UUID", "screenshot": false, "scrollback": 200 }
```

Returns lines above the viewport in `snapshot.scrollback`, oldest first, text only (no cells). The count is
1–5000. When fewer lines are available than requested, `scrollbackTruncated` is `true`. Use it when the
application hands history to the terminal scrollback rather than repainting it in an alternate screen.

## Terminal profile

```json
{
  "command": "node",
  "args": ["app.mjs"],
  "renderer": "webgl",
  "terminalProfile": "kitty",
  "graphics": { "sixel": false, "kitty": true, "iterm": false }
}
```

CLI paths are relative to the invoking shell's working directory. MCP paths are relative to the
stdio server's working directory. This applies to launch `cwd`, replay files, visual baselines
(including scenario compare steps), and performance baseline files. An omitted `cwd` uses that
same directory. Relative terminal profile paths use the resulting launch directory. The program
receives its arguments unchanged. CLI `--cwd` overrides `launch.cwd` in a specification.

`terminalProfile` accepts a built-in preset key/name or a JSON profile path. The returned session includes
the resolved name in `terminalProfile`. `graphics` overrides individual image protocols. See
[terminal profiles](PROFILES.md).

`renderer` accepts `headless` (default), `dom`, or `webgl`. `headless` never loads Chromium. Explicit
`dom`/`webgl`, an enabled image protocol, or the first screenshot/visual comparison activates the visual
layer. The returned session always reflects live state, so it can start as `headless` and later report
`dom`/`webgl`. `visualSyncDegraded: true` means the bounded replay window was truncated during lazy attach.

Whenever the visual layer is activated on demand (first screenshot, visual comparison, paint, glyph probe or
image protocol) by a session whose renderer is omitted, `headless` or `webgl`, it requests WebGL first.
Explicit `dom` forces the DOM renderer, which remains the escape hatch for reproducing legacy DOM baselines;
explicit `webgl` tries WebGL immediately. If the WebGL addon is missing, context creation fails or the
context is lost, the runtime falls back to DOM. On context loss the page runtime disposes the WebGL addon
immediately (not after xterm's delayed notice) and notifies Node so `engine.renderer`, session info and
capture geometry switch to DOM together. Always read the actual backend from the returned session and
`snapshot.render.renderer` (`dom` after fallback). WebGL uses integer cell widths, so screenshot dimensions
and render fingerprints can differ from DOM. Re-record visual baselines captured with the old default DOM
renderer, or set `renderer: "dom"` to keep the old rendering.

## Keyboard protocols

`modes.keyboard` reports what the application negotiated:

```json
{ "kitty": 1, "modifyOtherKeys": 2 }
```

- `kitty` is the Kitty keyboard protocol flag set (`CSI > flags u` pushes, `CSI < n u` pops, `CSI = flags ; mode u` updates).
  When non-zero, modified keys are encoded as `CSI code ; modifier u`, so `Shift+Enter` becomes `\x1b[13;2u`.
- `modifyOtherKeys` is the xterm XTMODKEYS level. At level 2, combinations the traditional encoding cannot express
  (`Shift+Enter`, `Ctrl+Space`) use `CSI 27 ; modifier ; code ~`.
- Ctrl+letter keeps its traditional C0 byte (`Ctrl+a` → `\x01`) even under `modifyOtherKeys`, because applications
  depend on those bytes.
- Without a negotiated protocol, `Shift+Enter` and `Ctrl+Space` raise `UNSUPPORTED_KEY` instead of silently sending `\r`.

## Guarded input

```json
{
  "id": "SESSION_UUID",
  "action": { "type": "click", "x": 7, "y": 2 },
  "guard": { "frameId": 12 }
}
```

A stale frame fails with `STALE_FRAME`. Alternatively use
`guard.region = { bounds: match.region, fingerprint: match.fingerprint }` from a prior find result.
The region guard fails with `STALE_REGION` only when the target region changes.
For `input` and `input-wait` the CLI merges `--frame` into a JSON guard without replacing `guard.region`.
A conflicting `guard.frameId` causes `INVALID_ARGUMENT` before any input is sent.

## Per-grapheme typing

```json
{ "id": "SESSION_UUID", "action": { "type": "text", "text": "hello", "delayMs": 40 } }
```

`delayMs` is optional and accepted on `text` actions only: an integer from 0 to 1000, default `0`.
With `0` or omitted, the text is written in one call exactly as before. A positive value writes one complete
grapheme at a time and waits that many milliseconds between graphemes, so CJK characters, emoji and combining
sequences are never split. The wait is cancellable between graphemes and ends immediately when the process exits
or the session closes.
The waits run outside the session's serial queue: output, recording, `observe` and exit handling keep running
between graphemes, so the echo is consumed and recorded at the real time instead of being flushed after the last
grapheme. Other `input()` calls stay ordered behind a slow input and never interleave with it; without an explicit
`timeoutMs` their budget starts when their turn begins (the wait itself is capped at 40 seconds and ends at once when
the session closes or the process exits), so an ordinary
key or click is still delivered after a slow typing input. A `frameId` or region guard is checked once, before the
first grapheme, and is not re-checked while the typing continues.
The default operation timeout grows to the estimated typing time plus 10 seconds; an explicit `timeoutMs` still
wins. `graphemeCount * delayMs` must not exceed 30000 ms, otherwise the call fails with `INVALID_ARGUMENT`
before anything is written. Recording and `watch` keep a single `input` event for the whole action, written after
the last grapheme; the terminal echo arrives as ordinary `output` events at the real times.

CLI: `tuilens type <id> <text> [--delay-ms <ms>]`; `input-wait` forwards the same flag and starts its wait budget
only after the input is accepted. Any other command rejects `--delay-ms` with `INVALID_ARGUMENT`. Scenario `input`
steps accept `delayMs` on `text` actions.

## Drag

```json
{
  "id": "SESSION_UUID",
  "action": {
    "type": "drag",
    "from": { "x": 2, "y": 3 },
    "to": { "x": 20, "y": 3 },
    "steps": 10,
    "modifiers": { "shift": true }
  }
}
```

Explicit `mouseDown`/`mouseUp` use `x`, `y`, `button` and `modifiers`.
Mouse actions require negotiated character SGR; drag requires motion reporting.

## Wait for fresh styled content

```json
{
  "id": "SESSION_UUID",
  "afterFrameId": 12,
  "conditions": [
    { "kind": "text", "text": "Ready", "style": { "bold": true }, "count": 1 },
    { "kind": "stable", "region": { "x": 0, "y": 0, "width": 40, "height": 4 }, "durationMs": 250 }
  ],
  "timeoutMs": 10000
}
```

Conditions are ANDed. Text count is computed after style/region filtering.
`afterFrameId` requires newer applied state. `size` only observes terminal dimensions;
add a visible layout condition after resize. `stable` compares characters and styles, not image pixels.

On Windows, ConPTY can redraw its own viewport after a resize. If you shrink the window
and then increase its height, lines that scrolled out of view may stay off screen.
Capture any lines you need before shrinking the window.

## Input confirmation

```json
{
  "id": "SESSION_UUID",
  "action": { "type": "text", "text": "PING" },
  "wait": {
    "conditions": [{ "kind": "text", "text": "INPUT_RECEIVED" }],
    "timeoutMs": 10000
  },
  "screenshot": false
}
```

`inputAndWait` sends the input exactly once and never retries it. With no conditions it waits for at least one new `frameId`.
An explicit `exited` condition can confirm input even when the process exits without further output.
Success returns `session`, `inputFrameId`, `cursorBefore`, `observation` and `elapsedMs`.
A timeout returns `WAIT_TIMEOUT` with `accepted: true` and `inputFrameId`.
A requested screenshot uses a separate bounded capture budget, so a successful wait is not turned into an ambiguous input failure.

A cursor condition can combine `x`, `y`, `visible`, `style` and `blink` with AND semantics.
`observe`/`compare` accept `cursor: "hide"` (default) or `"show"`; snapshots always include cursor metadata.
`observe.view` is one of `compact`, `full`, `cells`, `styled` or `diff` (default `compact`). `compact` trims line
ends and omits cells, `full` skips compact trimming while omitting cells, and `cells` includes the terminal grid.
`diff` requires `fromFrameId` and returns `diff.changedLines`, `diff.changedRegion`, `diff.themeChanged` and
`diff.styleChanges` together with cursor/mode/resize flags while omitting the full snapshot text. Frames older than the
retained 16-frame ring fall back to a compact full observation with `diff.fallbackFull:true`. Screenshots require
`screenshot:true` for every view.
When a line insertion or deletion changes its display width, `changedRegion` extends through the shifted
suffix to the end of the wider line. An explicitly requested `scrollback` is retained when a diff is
available; otherwise the snapshot omits viewport text and cells.
Regional text/style waits are evaluated in the engine before a light observation is returned.
The built-in engine uses the terminal's cell widths for Unicode diff regions. When a custom engine
supplies text alone, a changed row with uncertain Unicode widths is included in full.
Empty `cells` arrays are omitted on the wire: CLI/MCP transport projects every view except `cells` without the
`cells` field (direct SDK `observe` calls return `cells: []` for `compact`, `full`, `styled` and `diff`).

### Style tracking and `view:"styled"`

Style tracking is opt-in per session and is committed only when a `view:"styled"` observation completes
successfully — snapshot, region validation, optional screenshot/artifact writes and cancellation checks must all pass.
The caller's promise can time out or be aborted while the queued observation is still writing artifacts; each observe
attempt has its own abort scope that is aborted when the controlled wait fails, and the pending work re-checks it before
committing `styleTracking`. A failed styled call (engine snapshot error, invalid region, screenshot throw, cancellation
during screenshot or during PNG/JSON `writeFile`, timeout during artifact writes, cancellation or `FRAME_PENDING`
timeout/retry) must not enable tracking for later observations; only a caller that actually receives a successful
styled observation enables it. Before the first successful `styled` observation, `compact`,
`full`, `cells` and `diff` request no style data from the engine: they keep the old output and pay no style-collection
cost. Once enabled, every later observation of that session — direct `compact`/`full`/`cells`/`diff` calls, internal
`wait`/`inputAndWait` observations used as `diff` baselines, and `watch` frames — collects and retains the effective
style grid with its frame and keeps paying style-collection cost on every frame. Typical screens add well under a
millisecond, but large screens or per-cell/per-run truecolor (high-cardinality gradients or block noise) can cost tens
of milliseconds per frame and create transient allocations, so long sessions that only need text should not enable
`styled`. Retained grid memory stays one packed 8-byte value per cell (500×250 ≈ 0.95 MiB per frame; the 16-frame
history ≈ 15.3 MiB). To use `diff.styleChanges`, start with a `styled` observation (or use a later tracked frame as
baseline). Frames observed before the first successful `styled` were never tracked and carry no style grid: a diff
based on one degrades to the previous text-only comparison and reports no `styleChanges`, `themeChanged` or
`baselineChanged`. An untracked `diff` also keeps the old lightweight path: the engine is asked for `cells:false` and
text diffs rely on the in-process `lineCells` layout; only a `diff` after tracking is on requests the target cell grid
needed for target-grapheme alignment and `text` labels.

`observe.view:"styled"` returns the compact-trimmed text (`lines`/`text`; direct SDK calls return `cells: []`, wire
transport omits the empty `cells` field), `snapshot.theme` (`{foreground, background}`, the terminal's current default
colors including OSC 10/11 overrides), `snapshot.baselineBackground` (lowercase hex of the voted main-background
baseline that summary `fg`/`bg` descriptors are compared against) and `snapshot.styles`: a bounded, prioritized
summary of readable style runs collected in the headless core without starting a browser. `theme`, `baselineBackground`,
`styles` and `stylesTruncated` are exposed only by `styled`; `compact`, `full`, `cells` and `diff` strip all of them.
Each run is `{y, x, width, text, ...descriptor}`; `width` is display columns (wide CJK/emoji cells count as 2) and
`text` only trims ASCII spaces (U+0020). Non-ASCII whitespace such as U+3000 or NBSP stays in `text` for retained runs
that mix it with visible text, and its columns stay in `x`/`width`, so text and geometry remain consistent. Pure
whitespace runs that are retained (inverse, underline or emphasis fill) always have `text: ""`. Runs are emitted in
row-major order.

Main-background voting selects `baselineBackground`: inverse cells never vote. Among non-inverse cells, a cell with a
visible non-whitespace glyph (`chars.trim() !== ""`) votes for its effective background; a blank cell votes only when
its effective background differs from `theme.background` by less than `MIN_FILL_CONTRAST` (24) in every RGB channel
(max-channel difference), so high-contrast blank fills can never hijack the baseline. The colour with most votes
wins, but if `theme.background` ties for the maximum, the theme background wins; otherwise the first colour reaching
the maximum (Map insertion order) wins, and no votes fall back to `theme.background`. Thus 12 blue fill columns plus
8 default blanks, a 6/6 vote tie, three rows of inverse blanks plus one default row, a whole screen of red blank fill
and a white app background with default text all keep or select the intended main background rather than an
emphasis fill; an app-drawn `#0f0f17` background that appears in both text and near-theme blank cells still wins.

Descriptors are relative to an effective baseline: the theme's foreground paired with `baselineBackground`.
`fg`/`bg` are lowercase hex effective display colors with inverse already folded in; `bold`, `italic`, `underline`
and `inverse: true` are boolean flags. An app-wide custom background is therefore not repeated on every text run;
only runs whose background differs from the baseline report `bg`. A plain inverse of the real terminal theme defaults
(effective fg = theme background, effective bg = theme foreground) reports only its flags, e.g. `{inverse:true}`,
even when the viewport baseline differs from `snapshot.theme.background`.

Filtering uses one shared classification before scoring so decorative animation cannot crowd out signals.
`inverse` and `underline` runs are always kept first (including over whitespace, punctuation, line art or solid
blocks). For other runs:

- Line-art/braille (box drawing U+2500–U+257F, braille U+2800–U+28FF, whitespace) is dropped regardless of color.
- Solid-block decoration (`fg === bg` with only whitespace, box drawing, block elements U+2580–U+259F or braille) is
  dropped.
- Block-only runs (`BLOCK_ONLY`: only block elements U+2580–U+259F and whitespace) are kept only as **explicitly
  colored or emphasized non-solid blocks**: `fg !== bg`, `width >= MIN_BLOCK_WIDTH` (4 columns) and at least one of
  `fg !== themeFg`, `bg !== baseline`, `bold`, `italic`. These are `block` runs. Width 4–5 is a low-priority
  decoration/small block (30); width `>= MIN_FILL_WIDTH` (6) is a wide colored block/progress bar (85). Width < 4
  (single-cell colored `█` noise) is dropped, and completely default-styled block art (`████████` with theme fg,
  baseline bg and no bold/italic) is dropped even when wide. Block scores are fixed 85/30 (not "highest applicable").
- Only pure decorative ASCII (`. - + * = # ~ _ | / \`, optionally separated by whitespace, e.g. `. + #`) is noise and
  dropped. Other printable ASCII punctuation (`! ? $ > % : , ; @ & ( ) [ ] { } < " '`) is text.
- `WORDLIKE` matches only letters and numbers (`/[\p{L}\p{N}]/u`); emoji-only text is not `text`. Non-ASCII
  symbol-only runs (`!WORDLIKE && !SEMANTIC_ASCII`: `● ○ ◉ ◆ ▲ ★ ☆ ✓ ✗ ✘ ❯ →`, fullwidth `！。`, `✔ ✖ ⚠`, emoji-only
  `🚀 ✅`, etc.) first check an explicit decorative star/firework denylist `DECORATIVE_SYMBOLS`
  (`✦✧✩✪✫✬✭✮✯✰✶✷✸✹✺✻✼✽✾✿❀❁❂❃❇✳✴✨⭐🌟💫💥`): non-emphasized matches are dropped as noise regardless of foreground,
  background or bold (inverse/underline are kept by the caller's higher-priority rule). All other non-decorative
  symbol-only runs with foreground-only styling are kept as `symbol` runs with priority **35** (including single
  glyphs `● ✓ ✗ 🚀`); a non-baseline background highlight gives 90, bold 80, italic 60; with no styling at all the
  priority is 0 (summary ignores it; diff can still classify it). Mixed text containing letters/digits such as
  `✅ PASS` and `ERROR` remains `text`.
- Everything else containing letters/numbers or non-decorative ASCII punctuation is `text`, kept only when it has at
  least one of bold, italic, foreground != theme foreground, or background != baseline.
- Pure-whitespace runs without inverse/underline are kept only as emphasis fills and must be **non-solid**
  (`fg !== bg`): background different from the viewport baseline, `width >= MIN_FILL_WIDTH` (6 columns) and maximum RGB
  channel difference from the baseline at least `MIN_FILL_CONTRAST` (24, 0–255). This keeps bar/key-hint fills such as
  10 spaces on `#0000ee`, 12 on `#005f87` or a wide `#0077ff` block, while dark padding/gradients close to the
  baseline, narrow colored blocks and `fg === bg` solid gradient spaces are dropped. Small colored blocks/gradients
  below the thresholds and denylisted stars are graphics: use a screenshot when their exact shape matters; exact
  per-cell colors use `view:"cells"`.

Runs with background, inverse or underline keep their full raw column span (including surrounding spaces); other
runs trim leading/trailing ASCII space columns. `text` is the ASCII-space-trimmed text for non-blank runs, or `""`
for pure-whitespace kept runs.

Selection is a bounded priority Top-K. Scores are category-based (not "highest applicable" across unrelated kinds):
inverse 100, underline 95, background highlight relative to the main background (`bgDiff`) 90 for text/symbols,
emphasis fill or wide colored block (`>= MIN_FILL_WIDTH`) 85, bold 80 (including symbols), italic 60 (including
symbols), foreground-only `text` vivid 55 or muted 45, and low-signal foreground-only `symbol` or narrow 4–5 column
colored block 30/35 (`symbol` 35, narrow block 30). For foreground-only text, chroma is `max(r,g,b) - min(r,g,b)` of
its effective fg colour: `chroma >= 64` is vivid (55) and lower is muted (45), so red/green status words outrank grey
gutter/line numbers. A min-heap of capacity `MAX_STYLE_RUNS` (128) keeps the highest-scoring runs; ties keep the
earlier row-major run. Once full, every further qualified run sets `snapshot.stylesTruncated:true`, and only a
strictly higher score replaces the current worst run, so late highlights, blue fills, wide progress blocks, badges or
bold titles replace earlier low-value foreground runs. At `finish`, the retained runs are admitted under
`MAX_STYLE_TEXT_CHARS` (4096 UTF-16 code units, counted on emitted `text`) in descending priority (earlier first on
ties): a run that does not fit is skipped with truncation recorded, without blocking later shorter runs that still
fit. Low-signal runs (`kind === "symbol"` or `kind === "block"` with priority `<= 35`) are additionally capped at
`MAX_LOW_SIGNAL_RUNS` (24) per frame; further low-signal runs are skipped with `stylesTruncated:true`, while
bold/italic/background-highlighted symbols (80/60/90) and wide blocks (85) are not limited by this cap. Thus an emoji
flood beyond the denylist can occupy at most 24 low-value summary entries and can never evict STATUS/selection
signals. Finally the admitted runs are emitted in original row-major order. An exact fit (128 runs, 4096 characters)
is not truncation. When `stylesTruncated:true`, the summary is lossy: use `view:"cells"` for the exact per-cell colors
and flags, use `find` or a `wait` text condition with `style` to target specific text (CLI: raw JSON find/wait style
condition via `--json`), or take a region screenshot (`region` + `screenshot:true`). Pixel-level glyph shapes, inline
images and small graphics below the fill/block thresholds still require an explicit screenshot. `compact`, `full`,
`cells` and `diff` never include `theme`, `baselineBackground`, `styles` or `stylesTruncated` in their output, even
after tracking is enabled.

### Style diffs

Style diffs compare only frames that both carry a retained effective style grid. Each entry
`{y, x, width, before, after, text?}` describes a run of target grapheme units whose effective display appearance
(fg, bg, bold, italic, underline; inverse is folded into fg/bg so the inverse flag alone is not a change) changed.
When target cells are available for the row, units start at target cells with `width > 0` and cover
`[x, x+width)`: a wide character and its width-0 continuation cells are one indivisible unit and only the lead
cell's glyph is emitted. A unit changes if any of its columns changed appearance; `before` is taken from the first
differing base column and `after` from the target lead cell. Adjacent changed units with identical before/after
appearance merge into one raw span (`width = end - start`, lead glyphs concatenated without continuation cells).
Without target cells or for a missing row, comparison falls back to exact per-column, glyph-unknown units.

Labels use the same ASCII-only trimming as `styled`: `asciiTrimmed = glyphs.replace(/^ +| +$/gu, "")` and
`blankLike = /^\s*$/u.test(asciiTrimmed)`. Non-blank spans emit `text = asciiTrimmed` (so `\u3000` and NBSP around
visible text are preserved, e.g. `"　中　"`), while blank-like spans emit no `text`. Diff `text` therefore only trims
ASCII spaces and matches the summary's treatment of non-ASCII whitespace.

Raw spans with known target glyphs pass the shared `classifyRun` readability/classification filter before they count
as changes, region, truncation or `unchanged`; spans with unknown glyphs are kept conservatively as high priority.
Inverse/underline in `before` or `after` is always high priority. Otherwise `before` and `after` attributes are each
classified relative to their own frame's theme foreground and baseline: if both sides are unreadable the span is
dropped. Line-art/braille and decorative ASCII (ignoring whitespace) are dropped; the decorative star/firework
denylist `DECORATIVE_SYMBOLS` (`✦ ✧ ✨ ⭐ 🌟 💫 💥` etc.) is dropped on either side regardless of foreground, background
or bold, while inverse/underline still wins. Non-decorative symbol-only foreground changes such as `●` green→red are
readable `symbol` runs of kind low (35); symbols with a non-baseline background highlight (`bgDiff`, e.g. DevKit `❯`)
are high, bold/italic-only symbols remain low. Mixed text (`ERROR`, `✅ PASS`) stays `text` and high. Block-only spans
follow the summary rule: a side is a `block` only when its glyphs are block elements, `fg !== bg`, the complete block
run is at least `MIN_BLOCK_WIDTH`, and the style is explicitly colored/emphasized (`fg !== themeFg`, `bg !== baseline`,
bold or italic); solid `fg === bg` and completely default-styled block art are unreadable. A non-blank span is `high`
when it is `text`, an emphasized inverse/underline span, a `block` whose complete run is `>= MIN_FILL_WIDTH`, or a
`symbol` with `bgDiff`; a narrow colored block (4–5 columns) or a non-emphasized symbol is `low`.

Block-element spans are graded by their **complete contiguous block run**, not by the changed increment width. The
optional fourth argument `baseGlyphs?: readonly (readonly string[] | undefined)[]` supplies base-frame per-column
glyphs (continuation `""`, unknown row `undefined`). `diffSnapshots` builds it from the base `SnapshotFrame`:
`frame.lineCells?.get(y)` first (copied and padded with spaces to `cols`), otherwise a row whose `lines[y]` contains
non-ASCII stays `undefined`, and pure-ASCII rows are split per character and padded with spaces. Target glyph rows come
from `targetCells[y]` (`width === 0` → `""`, otherwise `text`). For each block side, the extent helper expands left and
right over columns whose single glyph is a block element U+2580–U+259F and whose effective appearance in that frame's
packed row equals the boundary column's appearance (same-style bright/dark progress segments count as full runs;
per-cell multicolor `█` noise stays width 1); when the glyph row or `baseGlyphs` is unknown it returns `undefined` and
the span width is used as a fallback (before-side classification then falls back to target glyphs). Same-glyph bright
blue 8 / dark gray 12 progress updated to 8→9 reports only the changed boundary column `x=8,width:1` with before/after
foreground colours, and the reverse reports the inverse; spaces-unfilled progress 8→9 and 9→10 report the newly filled
column, 12→8 shrink reports the four vacated columns, and 8→0 disappearance reports the eight removed columns (their
before side is readable only when base glyphs identify the run). Default-styled block art is silent.

Pure-whitespace spans use baseline-relative emphasis fills only for non-solid backgrounds: `before.fg !== before.bg`
and `before.bg !== baseBaseline` (or the same for `after` against `targetBaseline`) with max RGB channel difference
`>= MIN_FILL_CONTRAST`. Solid `fg === bg` gradient spaces are ignored even when wide and high-contrast. Otherwise a
span whose `before` or `after` is a non-solid emphasis fill is expanded within its row in that frame to count the full
contiguous run of the same effective background (`fullWidthBefore` on the base row, `fullWidthAfter` on the target row,
including the span). The blank span is readable only if `max(fullWidthBefore, fullWidthAfter) >= MIN_FILL_WIDTH`; it
is then high priority. Reported `changes` still cover only the columns that actually changed: growing 8→12 columns
reports the new `x=8..11` four columns as `before:{} → after:{bg}`, shrinking 12→8 reports those columns as
`{bg} → {}`, a one-column shift reports one column on each side, and a whole-fill colour change reports the full
fill. Blank fills below the full-width threshold, dark gradients, solid gradient spaces and non-emphasis background
changes remain silent.

Admission is two-tier to keep low-value noise from consuming the 128-entry budget. All readable raw spans are
classified `high` or `low`; `high` candidates are admitted first in row-major order up to `MAX_STYLE_CHANGES` (128),
then any remaining slots admit `low` candidates in row-major order, capped at
`min(remaining, MAX_LOW_SIGNAL_RUNS)` = at most 24 low runs. Any readable candidate not admitted sets
`diff.styleChangesTruncated:true`. Final `changes` are emitted in original row-major order. `diff.changedRegion` covers
every `high` candidate (even when highs themselves overflow the budget) plus the admitted `low` candidates; low
candidates rejected by the budget (including those beyond the 24-run low cap) do not contribute to `region`. Without
overflow this is equivalent to emitting all readable spans as before. Per-cell multicolor `█` gradients, `. + #`
starfields, denylisted `✦/✨/⭐` stars (even bold/bg), solid blocks, line-art and dark gradients are unreadable and
completely silent; non-decorative symbol-only foreground changes (`●` green→red) remain readable as low, admitted up to
24 when no highs consume the budget; wide colored progress bars are high, and narrow 4–5 column colored blocks or
non-emphasized symbols remain as low priority that cannot displace later selection/status highlights.

`before` and `after` descriptors are both relative to the base frame's theme (`base.theme`) and are always present
(`{}` means default). When the terminal theme changed (OSC 10/11) so the two frames' themes differ in foreground or
background, the diff adds `themeChanged: {before: {foreground, background}, after: {...}}`; this alone makes
`unchanged:false` even when there are no readable cell changes. `after` then shows the actual new effective colors
relative to the old theme, e.g. `{}` → `{bg:"#fdf6e3"}` for default text on a lightened background, and an inverse
theme change is distinguishable from its `{inverse:true}` before-descriptor. When both frames carry style grids and
their `baselineBackground` values differ (lowercase comparison), the diff adds
`baselineChanged: {before, after}` and marks `unchanged:false` even if there are no `styleChanges` — so a whole-screen
or app-wide self-painted background switch (`#0f0f17` → `#202020`) is always visible. `styleChanges` reports style
changes, including style-only changes such as a moved highlight or a color-only status toggle; when text and style
change together the same area may appear in both `changedLines` and `styleChanges`. Text-only changes with unchanged
appearance (for example default-styled text) produce no `styleChanges`. Only the overlapping area of the two frames
is scanned, so resize never reads out of bounds. `styleChanges` is present only when non-empty and
`styleChangesTruncated` only when truncated. Custom engines that do not fill the in-process `snapshotStyleGrid` bypass
with a packed grid have no style diff data: they produce no `styleChanges`, `themeChanged` or `baselineChanged`, and
`diff` degrades to the previous text-only comparison. For `styled`, such engines pass through `theme`,
`baselineBackground`, `styles` and `stylesTruncated` only if the engine itself returns them (legacy summary engines
keep their old passthrough behavior); otherwise `styled` degrades to plain compact text without style fields.

## MCP resources and prompts

MCP clients can discover these read-only resources:

| URI | MIME | Content |
| --- | --- | --- |
| `tuilens://sessions` | `application/json` | Session metadata for this MCP owner. |
| `tuilens://sessions/{id}/screen` | `text/plain` | Compact screen from the browser-free core. |
| `tuilens://sessions/{id}/screenshot` | `image/png` | On-demand screenshot, 32 MiB read cap. |
| `tuilens://sessions/{id}/metrics` | `application/json` | Backpressure and protocol counters. |
| `tuilens://artifacts/{name}` | By extension | Artifact read, 16 MiB cap, strict containment. |

Artifact names are relative to `TUILENS_HOME/artifacts`. Absolute paths, `..`, NUL bytes and symlink
escapes are rejected after `resolve` and `realpath` checks. Prompts are `tui_reproduce_bug` and
`tui_visual_regression`; their descriptions and text follow `TUILENS_LANG`.

## Automatic terminal replies

`protocolReplies.mode:"auto"` forwards only known replies that match a recent query within `maxLatencyMs` (default 250).
`"forward"` disables this filtering; `"suppress"` drops recognized complete DA1/DA2, CPR/DSR and related replies.
Suppress preserves unrelated input instead of dropping all PTY input. Filtering is performed on renderer reply chunks;
an application that probes in cooked/echo mode can still need an app-side probe switch or launch-time `suppress`.
Use `metrics` to inspect forwarded/dropped reply counts. Suppression is not a substitute for correct application TTY mode handling.

## Visual comparison

```json
{
  "id": "SESSION_UUID",
  "options": {
    "baseline": "baseline.png",
    "region": { "x": 0, "y": 0, "width": 40, "height": 10 },
    "cursor": "hide",
    "pixelThreshold": 8,
    "maxDiffRatio": 0.001,
    "masks": [{ "x": 0, "y": 0, "width": 20, "height": 10 }]
  }
}
```

Here `region` is in cells; `masks` is in pixels of the cropped PNG.
A comparison mismatch returns `pass:false`, evidence paths and a nonzero CLI exit status.
