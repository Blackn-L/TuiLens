# Recordings and scenarios

[English](RECORDING.md) · [简体中文](zh-CN/RECORDING.md)

## Recording

Opt in with `launch.recording = { maxBytes: 16777216 }` or CLI `--record`.
The result includes `recordingPath`. NDJSON records use header version 2 with the renderer at recording start,
followed by output, input, resize, exit and end events.
The header also carries `startedAt`, an ISO-8601 UTC timestamp written when the recording is created.
Older version 2 recordings without `startedAt` or markers remain readable.
No command, working directory or environment is copied into the header. Terminal content and input themselves may contain sensitive data.
The header embeds the resolved renderer profile (capabilities and replies) without its source path or
environment, so image protocols and scrollback survive replay. There is no legacy `images` field or
implicit image-mode mapping.

The file limit is 4 KiB–64 MiB. Reaching capacity or discarding received output at close/failure marks it truncated.
A missing end marker is incomplete, not a successful recording. Disabled recording performs no journal I/O.
When the PTY terminates without a numeric status, the exit event carries `code: -1` (unknown); recordings written
by older versions without `code` are read as `-1` by replay, export and reports.

## Markers

`mark()` writes a bounded business marker into an active recording. It is a safe no-op that returns the current
relative time when recording is off.

```ts
const atMs = await manager.mark(session.id, "login", "user signed in", { user: "dev" });
```

CLI: `tuilens mark <id> <name> [--label <text>] [--data <JSON>]`. MCP: `terminal_mark`.
`name` is 1–128 characters, `label` is at most 256 characters, and `data` must serialize to at most 4 KiB.
Invalid markers are rejected with `INVALID_ARGUMENT`.

Scenarios automatically write `step:<n>:start`, `step:<n>:pass` and `step:<n>:fail` markers when the session
records. Offline reports render markers as clickable anchors that jump the timeline to `atMs`.

## Replay

Replay validates the entire bounded file before creating an engine. It applies output and resize only;
input events are informational and never executed. Default `speed=0` applies events immediately.
Positive speed preserves scaled intervals; a delay over 30 seconds between individual events is rejected.

Missing/early end markers, invalid timestamps and unsupported versions fail explicitly.
Truncated replay requires `allowTruncated:true` and remains labeled truncated.
At most 100000 events are accepted. Cancellation closes the replay engine and removes incomplete result artifacts.
Replays share the manager's eight-operation limit and shutdown lifecycle.

Replay checks terminal rendering. To test application behavior, run the actual program with a controlled workload.

### Jumping to a timeline point

CLI: `replay <recording> [--speed 0] [--at-ms <ms>] [--at-event <n>] [--no-screenshot]`.
`--at-ms` and `--at-event` stop the replay at a middle frame; `--no-screenshot` skips PNG output and Chromium.

```sh
tuilens replay artifacts/session.recording.jsonl --at-ms 1500
tuilens replay artifacts/session.recording.jsonl --at-event 40
tuilens replay artifacts/session.recording.jsonl --at-event 40 --no-screenshot
```

SDK: `await manager.replay(path, { untilMs, untilEvent, screenshot })` on a `SessionManager`, or the
standalone `replayRecording(path, managerOptions, { untilMs, untilEvent, screenshot })`.

| Option       | Behavior                                                                                                                           |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `untilMs`    | Applies only events with `atMs <= untilMs`; later events are skipped. Integer `0..604800000`.                                      |
| `untilEvent` | Applies only the first N events. 1-based integer `1..100000`.                                                                      |
| `screenshot` | Defaults to `true`. With `false`, the replay runs on the headless core without starting a browser and writes only the JSON result. |

`ReplayResult` reports `stoppedAtMs` (timestamp of the last applied event, `0` when none),
`totalEvents` and `totalDurationMs` (end-marker timestamp) for the whole recording; these totals are not
affected by `untilMs`/`untilEvent`. `screenshot` is `null` when `screenshot: false`; the JSON result still
carries the final snapshot. `untilMs` and `untilEvent` may be combined; the replay stops at whichever bound comes first.
Invalid values fail before any engine is created.

## Export

`tuilens export <recording> --format cast|frames|gif --out <path>` converts a recording for external tooling.
The CLI works locally. Exporting `.cast` requires neither a daemon nor a browser.
Each output, including every PNG and `frames.json`, must be distinct from the recording. This check follows symbolic links and detects hard links.
The exporter stages files on the destination filesystem. Cancelling before completion discards staged files and preserves existing outputs.
PNG frame and GIF export render the visual layer with WebGL first when the recording header is `headless` or `webgl`, falling back to DOM if WebGL is unavailable; a recording whose header says `dom` keeps the DOM renderer. `.cast` export never starts a browser.
`FramesExportResult.renderer`, `GifExportResult.renderer` and the `renderer` field of `frames.json` report the actual backend observed at the end of the export (`"dom"` or `"webgl"`), read from `engine.renderer` before the engine is closed. If the WebGL context is lost and falls back to DOM mid-export, the field reports `"dom"`, but frames captured earlier may still use WebGL geometry (with different cell widths/dimensions), and a GIF keeps its canvas fixed at the first-frame size. For frames that must all share one backend, re-export in a stable environment or use explicit `renderer: "dom"`. The field is omitted for legacy custom engines that do not report a renderer.

**Migration note:** recordings produced by older versions recorded the default `header.renderer` as `"headless"`. After upgrading, replay and PNG/GIF export treat `headless` (and `webgl`) as WebGL-first, so captures can have different dimensions, pixels and render fingerprints than before. To reproduce legacy DOM output, re-record with explicit `renderer: "dom"` (or run the old TuiLens version); existing DOM baselines should be regenerated or replayed with the pinned version.

### Range slicing

`--from-ms`, `--to-ms`, `--from-marker` and `--to-marker` select an inclusive time window for `frames` and `gif`.
`--from-ms`/`--from-marker` and `--to-ms`/`--to-marker` are pairs: the two forms in each pair are mutually exclusive.
Markers match by `name` or `label`; `--to-marker` takes the first match at or after the start. A missing marker fails
with `INVALID_ARGUMENT` and lists up to ten available marker names. Time bounds are integers in `0..604800000` ms,
and the start must not be later than the end.

Even when the window starts after 0, export replays every `output` and `resize` event from t=0 before sampling.
This restores text, alternate-screen state, palette changes and Kitty/SIXEL/iTerm2 images placed earlier, so a clipped
export starts from the real screen instead of an empty terminal. `FramesExportResult` and `frames.json` expose `startMs`
and `endMs`.

### asciicast v2 (`.cast`)

```sh
tuilens export artifacts/session.recording.jsonl --format cast --out session.cast
tuilens export artifacts/session.recording.jsonl --format cast --out session.cast --include-input-text
```

The header carries `width`, `height`, an optional `timestamp` derived from `startedAt`, and a `theme` with the
shared 16-color palette (`fg`, `bg` and a colon-separated `palette`). Events map to `[t, "o", data]`,
`[t, "r", "<cols>x<rows>"]` and `[t, "m", label ?? name]`; times are seconds with microsecond precision.
Input becomes an `"m"` marker such as `key Enter` or `click (42,18)`. `text`, `paste` and `raw` are redacted to length
summaries by default; `--include-input-text` opts into a single-line preview with control sequences stripped and
capped at 80 characters. `--no-input-markers` omits input markers entirely.

SDK: `exportRecordingToCast(recordingPath, outputPath, { includeInputMarkers, includeInputText, title })`.

### PNG frames

```sh
tuilens export artifacts/session.recording.jsonl --format frames --out frames/ --every-ms 500
tuilens export artifacts/session.recording.jsonl --format frames --out frames/ --at-markers
```

`--every-ms` samples at a fixed interval (minimum 100 ms) starting at the window start; `--at-markers` captures each
marker time point inside the window. Both may be combined. The recording is replayed once in order, never from the
start per frame. Output is `frame-0001.png` plus a `frames.json` manifest with `atMs`, the window (`startMs`,
`endMs`) and the optional marker label. Several markers at the same millisecond collapse into one frame: `marker`
keeps the first label for compatibility and `markers` lists all of them. The default cap is 300 frames; `maxFrames`
can lower it. `frames.json` reports `truncated` only when that cap was reached, and `sourceTruncated` when the source
recording itself was marked truncated.

SDK: `exportRecordingFrames(recordingPath, outputDir, { everyMs, atMarkers, maxFrames, fromMs, toMs, fromMarker, toMarker, signal, onProgress })`.

### GIF

```sh
tuilens export artifacts/session.recording.jsonl --format gif --out session.gif
tuilens export artifacts/session.recording.jsonl --format gif --out session.gif --from-marker login --to-marker done
tuilens export artifacts/session.recording.jsonl --format gif --out session.gif --every-ms 100 --max-frames 120
tuilens export artifacts/session.recording.jsonl --format gif --out session.gif --show-clicks
```

GIF export replays the recording once in a single browser engine and encodes frames with the bundled pure-JS
`gifenc` encoder. ffmpeg and `agg` are not required. Screenshots include Kitty, SIXEL and iTerm2 images. Each frame
gets its own 256-color `rgb565` palette, so colorful images are not forced into the first frame's palette. Identical
consecutive frames are merged into the previous frame's delay, and gaps longer than `maxIdleMs` are compressed.
If `atMarkers` is the only sampling mode and the window contains no markers and no click times (with `showClicks`),
export fails with `INVALID_ARGUMENT`.

| Option        | Default            | Behavior                                                                             |
| ------------- | ------------------ | ------------------------------------------------------------------------------------ |
| `everyMs`     | change-driven      | Fixed sampling interval in ms; minimum 50. Without it (and without `atMarkers`), samples follow screen changes. |
| `atMarkers`   | `false`            | Sample marker times inside the window; combinable with `everyMs`.                    |
| `minFrameMs`  | `80`               | Bursts inside one window (20–5000 ms) keep only the window's final state.            |
| `maxIdleMs`   | `1500`             | Clamp adjacent-frame gaps (50–30000 ms) to remove long idle pauses.                  |
| `endHoldMs`   | `1000`             | Final-frame hold (0–30000 ms); values below 20 ms use the GIF minimum of 20 ms.     |
| `maxFrames`   | `200`              | Hard cap 300; exceeding it sets `truncated`.                                         |
| `maxBytes`    | `16777216` (16 MiB) | 4096 bytes–16 MiB; exceeding it stops appending frames and sets `truncated`.        |
| `strictMaxBytes` | `false` | With `--strict-max-bytes`, an oversized first frame fails with `EXPORT_FAILED` and leaves the destination untouched. |
| `loop`        | `0`                | `0` loops forever, `-1` omits the loop extension, a positive value is the repeat count. |
| `showClicks`  | `false`            | Overlay a click landing marker on frames at `click`/`mouseDown` times; GIF only.      |

### Click markers

`--show-clicks` (SDK `showClicks: true`) overlays a click landing marker on the frame at each click time. It is off by
default. While enabled, every `click` and `mouseDown` input event inside the window becomes its own sample time in
change-driven, `--every-ms` and `--at-markers` sampling alike, so each click is shown at the moment it happened.
The marker is a two-layer ring (blue outer, amber inner) with an amber crosshair at the cell center, blended with the
same colors as the `clickText` `evidence.annotateTarget` annotation. Cell coordinates are converted with the frame's own
screenshot size and the terminal size at that moment, so the marker stays aligned after a `resize`. A click recorded
in the same millisecond as a `resize` is drawn with the grid size in effect for that frame, after the resize. A click
is not marked when its cell is outside that grid, or when no part of its marker falls inside the fixed canvas (for
example after an enlarging `resize`). Frames that carry a visible marker are never merged with the previous frame,
even when two clicks land on the same cell with no screen change in between, so each click time keeps its own frame;
clicks recorded in the same millisecond share one frame. The next frame returns to the unmarked picture; if the click is the last event in the window, the
marker stays on the final frame for its end hold. `--show-clicks` requires `--format gif`; `cast` and `frames`
reject it with `INVALID_ARGUMENT`.

The first frame fixes the logical canvas. If a later `resize` changes dimensions, the new frame is aligned to the
top-left, cropped safely and the remaining area is filled with the default terminal background. `truncated` reports
the `maxFrames` sample cap or a `maxBytes` overrun. The exporter rolls back the last frame that exceeds the budget.
By default it keeps the first frame even if that frame alone exceeds the budget and sets `truncated: true`. For a hard upload limit use `--max-bytes <bytes> --strict-max-bytes`.
`sourceTruncated` independently reports a truncated source recording. `durationMs` is the encoded playback duration
after centisecond rounding, frame merging and idle compression.

SDK: `exportRecordingToGif(recordingPath, outputPath, { fromMs, toMs, fromMarker, toMarker, everyMs, atMarkers, minFrameMs, maxIdleMs, endHoldMs, maxFrames, maxBytes, loop, showClicks, signal, onProgress })`
returns `{ path, width, height, frames, durationMs, bytes, startMs, endMs, truncated, sourceTruncated }`.
CLI success output wraps the same fields in `{ "ok": true, "data": { "format": "gif", ... } }`.
Range options are shared with `exportRecordingFrames` through `ExportRangeOptions`. Both SDK exporters accept
an optional `engineFactory` for tests or custom renderers; the default starts the bundled browser engine.

## Scenarios

A scenario has `version:1`, `launch`, and up to 500 `steps`.
Supported step types: `input`, `wait`, `resize`, `observe`, `clickText`, `compare`.
See [the runnable example](https://github.com/Blackn-L/TuiLens/blob/main/examples/scenario.json).
A passing text-only scenario stays headless with the default renderer and no image protocols or visual evidence.
`observe` steps save screenshots. `compare` steps, image protocols and evidence capture can all start Chromium on a passing run.

`evidenceOnFailure` defaults to `false`. When enabled, the runner captures before and after `input` and `clickText` steps and annotates click targets.
For `clickText`, evidence is staged around the delivery. With the built-in manager the before screenshot is taken first, then the click is delivered, then the after screenshot is captured immediately, and only then is the target annotated from the before image; annotation work does not delay the successful post-click capture. If the click has already been delivered and a later evidence step fails, the scenario still fails and records the error. The failed `clickText` step retains the partial evidence acquired before the failure: `evidence.beforeScreenshot` is always present when it was requested; if the after screenshot fails and annotation was requested, the manager makes a best-effort annotation on this failure path and retains `evidence.annotatedScreenshot` when that succeeds while still throwing the primary after-screenshot error; if annotation fails after a successful after screenshot, `beforeScreenshot` and `afterScreenshot` are retained and `annotatedScreenshot` is absent. `evidence.afterScreenshot` is absent when that capture failed. When the salvage annotation also fails, the primary error's code and messages are kept and its secondary reason is recorded in `error.details.annotationError`. The step's `result` is `{ target, accepted: true }` (the same `target` as a successful click) so reports distinguish a delivered click whose evidence capture failed. The step's `error.details` carries the same `accepted`, `target` and partial `evidence` fields, and both the returned result and the report JSON on disk contain them. When the follow-up failure screenshot also fails, it is listed as a separate `failureEvidence` entry and does not discard the recovered click evidence.
On failure the report retains available evidence. On success the runner removes temporary PNGs and their JSON sidecars, keeping explicit `observe` captures and screenshots requested through `clickText.options.evidence`.
When recording is enabled, each started step gets `step:N:start` and a `step:N:pass` or `step:N:fail` marker, including a final wait for exit, as long as the recording has room. The `end` record comes last.

The runner launches one real process. Steps use the same session APIs as CLI/MCP.
On failure, it attempts a bounded screenshot and writes a structured report.
It closes the session on success, failure or cancellation; cleanup failures remain visible in the report.

CLI: `scenario --file scenario.json` reads the specification directly.
MCP: `terminal_scenario` accepts `{ "specification": { ... } }`.
A scenario explicitly launches its configured command, so only run specifications you intend to execute.
