# Recordings and scenarios

[English](RECORDING.md) · [简体中文](zh-CN/RECORDING.md)

## Recording

Opt in with `launch.recording = { maxBytes: 16777216 }` or CLI `--record`.
The result includes `recordingPath`. NDJSON records use header version 2 with the renderer at recording start,
followed by output, input, resize, exit and end events.
No command, working directory or environment is copied into the header. Terminal content and input themselves may contain sensitive data.
The header embeds the resolved renderer profile (capabilities and replies) without its source path or
environment, so image protocols and scrollback survive replay. There is no legacy `images` field or
implicit image-mode mapping.

The file limit is 4 KiB–64 MiB. Reaching capacity or discarding received output at close/failure marks it truncated.
A missing end marker is incomplete, not a successful recording. Disabled recording performs no journal I/O.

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

## Scenarios

A scenario has `version:1`, `launch`, and up to 500 `steps`.
Supported step types: `input`, `wait`, `resize`, `observe`, `clickText`, `compare`.
See [the runnable example](https://github.com/Blackn-L/TuiLens/blob/main/examples/scenario.json).

The runner launches one real process. Steps use the same session APIs as CLI/MCP.
On failure, it attempts a bounded screenshot and writes a structured report.
It closes the session on success, failure or cancellation; cleanup failures remain visible in the report.

CLI: `scenario --file scenario.json` reads the specification directly.
MCP: `terminal_scenario` accepts `{ "specification": { ... } }`.
A scenario explicitly launches its configured command, so only run specifications you intend to execute.
