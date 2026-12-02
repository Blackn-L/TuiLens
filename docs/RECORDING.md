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

`tuilens export <recording> --format cast|frames --out <path>` converts a recording for external tooling.
It is a local file operation; it never starts the daemon or a browser for `.cast`.

### asciicast v2 (`.cast`)

```sh
tuilens export artifacts/session.recording.jsonl --format cast --out session.cast
tuilens export artifacts/session.recording.jsonl --format cast --out session.cast --include-input-text
```

The header carries `width`, `height`, an optional `timestamp` derived from `startedAt`, and a `theme` with the
shared 16-color palette (`fg`, `bg` and a colon-separated `palette`). Events map to `[t, "o", data]`,
`[t, "r", "<cols>x<rows>"]` and `[t, "m", label ?? name]`; times are seconds with microsecond precision.
Input becomes an `"m"` marker such as `key Enter` or `click (42,18)`. `text` and `paste` are redacted to length
summaries by default; `--include-input-text` opts into a single-line preview with control sequences stripped and
capped at 80 characters. `--no-input-markers` omits input markers entirely.

SDK: `exportRecordingToCast(recordingPath, outputPath, { includeInputMarkers, includeInputText, title })`.

### PNG frames

```sh
tuilens export artifacts/session.recording.jsonl --format frames --out frames/ --every-ms 500
tuilens export artifacts/session.recording.jsonl --format frames --out frames/ --at-markers
```

`--every-ms` samples at a fixed interval (minimum 100 ms); `--at-markers` captures each marker time point.
Both may be combined. The recording is replayed once in order, never from the start per frame. Output is
`frame-0001.png` plus a `frames.json` manifest with `atMs` and the optional marker label. Several markers at
the same millisecond collapse into one frame: `marker` keeps the first label for compatibility and `markers`
lists all of them. The default cap is 300 frames; `maxFrames` can lower it. `frames.json` reports
`truncated` only when that cap was reached, and `sourceTruncated` when the source recording itself was
marked truncated.

SDK: `exportRecordingFrames(recordingPath, outputDir, { everyMs, atMarkers, maxFrames, signal, onProgress })`.

## Scenarios

A scenario has `version:1`, `launch`, and up to 500 `steps`.
Supported step types: `input`, `wait`, `resize`, `observe`, `clickText`, `compare`.
See [the runnable example](https://github.com/Blackn-L/TuiLens/blob/main/examples/scenario.json).
Set `evidenceOnFailure: true` to capture before/after screenshots and a target-box annotation for
`clickText` steps when the scenario fails. It is off by default and never starts Chromium on a passing run.

The runner launches one real process. Steps use the same session APIs as CLI/MCP.
On failure, it attempts a bounded screenshot and writes a structured report.
It closes the session on success, failure or cancellation; cleanup failures remain visible in the report.

CLI: `scenario --file scenario.json` reads the specification directly.
MCP: `terminal_scenario` accepts `{ "specification": { ... } }`.
A scenario explicitly launches its configured command, so only run specifications you intend to execute.
