# Evidence reports

[English](REPORTING.md) · [简体中文](zh-CN/REPORTING.md)

TuiLens can turn scenario, performance and recording output into one self-contained HTML report.
The report is for debugging CI failures and sharing evidence; it never runs the recorded program or
recorded input.

## Evidence bundle

Every report embeds an `EvidenceManifest` version 1:

```json
{
  "version": 1,
  "kind": "scenario",
  "generatedAt": "2026-01-01T00:00:00.000Z",
  "environment": { "platform": "linux", "node": "v22.0.0", "arch": "x64" },
  "summary": { "pass": false, "steps": 9, "failures": 1 },
  "payloadPath": "/home/user/.tuilens/artifacts/scenario-....json",
  "artifacts": [
    {
      "role": "compare-diff",
      "path": "/home/user/.tuilens/artifacts/diff-....png",
      "mimeType": "image/png",
      "bytes": 12345,
      "stepIndex": 6
    }
  ]
}
```

Kinds are `scenario`, `scenario-matrix`, `perf`, `perf-matrix` and `recording`. Artifact roles make
the payload explicit instead of relying on filename conventions: reports, screenshots, failure
screenshots, compare baseline/actual/diff images, performance baselines and the source recording.

The manifest is embedded in the HTML as `application/json`. The SDK can also write it separately:

```ts
import { buildPerfEvidence, writeEvidenceManifest } from "tuilens";

const manifest = await buildPerfEvidence(result);
await writeEvidenceManifest("artifacts/evidence.json", manifest);
```

`writeEvidenceBundle(manifest, payload, directory)` writes a self-contained directory:
`payload.json`, `evidence.json`, and copied `artifacts/` files. Manifest artifact paths are rewritten
to relative paths inside that directory.
Recording bundles keep the parsed report in `payload.json` and the original replayable JSONL in `artifacts/`.

## CLI

Scenario and performance commands accept `--html`:

```sh
tuilens scenario --file examples/scenario.json --html artifacts/scenario.html
tuilens perf --file examples/perf.json --html artifacts/perf.html
tuilens perf --file examples/perf.json --baseline baseline.json \
  --html artifacts/perf-with-baseline.html
```

Use `--junit <path>` with either command to add XML. Passing and failing runs can both produce reports.
The CLI writes reports before printing one JSON result to stdout. A write failure returns `ok: false` and a nonzero exit code.
The offline `report` command refuses to overwrite its source, including through a symbolic link or hard link.

Render an existing result or recording offline:

```sh
tuilens report artifacts/scenario-....json --out scenario-report.html
tuilens report artifacts/perf-....json --out perf-report.html
tuilens report artifacts/session.recording.jsonl --out recording-report.html
```

`report` does not start the daemon. It reads at most 64 MiB of JSON/JSONL.
Because the input file is treated as untrusted, screenshots are only inlined when they are real
PNG/JPEG/WebP files located inside the directory tree of the input file; anything else is shown as
"Not inlined". Keep the JSON next to its screenshots (the default artifact layout) so the report
keeps its images.

## Report contents

- **Scenario:** pass/fail summary, matrix comparison, step timeline with action/condition details,
  elapsed time, errors, failure screenshot, and a baseline/actual slider plus diff image for compare
  steps.
- **Performance:** p50/p95/p99 and stability cards, startup time, process-tree peak RSS, SVG latency
  bars, an RSS timeline, baseline regression rows and matrix profile tabs.
- **Recording:** header renderer/grid/profile, resize and exit events, truncation warning, event
  inventory and a draggable offline timeline. When the recording carries `startedAt` it is shown in the
  header card. Marker events render as a clickable anchor list above the timeline; clicking one moves the
  slider to that `atMs`. ANSI is stripped in the browser; recorded input is never executed.

![Performance evidence report showing timing and memory measurements](assets/evidence-report.png)

## Scenario step diffs

The scenario timeline records what each step changed on screen. After every successful step the runner
captures a lightweight text diff against the previous step and the HTML report renders it as a
collapsible **Text diff** block under that step:

- Each changed row shows its `y` line number, the previous line in red with a `-` prefix, and the new
  line in green with a `+` prefix.
- A `region x,y widthxheight` badge shows the bounding box of the change; the frame range is shown above
  the table.
- Steps with no visible change render no block.

The diff is bounded so that a full-screen redraw cannot bloat the report: at most **32 changed lines per
step**, each `before`/`after` capped at **240 characters**. When either limit is hit the block is labeled
`truncated` and the remaining lines are dropped.

The same data is available in the SDK through `ScenarioResult.steps[].diff`:

```ts
interface StepDiff {
  baseFrameId: number;
  targetFrameId: number;
  changedLines: { y: number; before: string; after: string }[];
  changedRegion?: { x: number; y: number; width: number; height: number };
  truncated?: boolean;
}
```

`diff` is omitted when the step produced no text change or the baseline frame had already been evicted.
Diff capture failures never fail the step.

## Safety and bounds

- The HTML uses only inline CSS, JavaScript and SVG. It has no CDN, external font, external script or
  remote image request, and declares a restrictive Content-Security-Policy.
- All dynamic text is HTML-escaped. Embedded JSON replaces `<`, `>` and `&` with Unicode escapes, so
  a malicious `</script>` value cannot close the JSON block.
- A single image is inlined only when it is at most **8 MiB**; all inline images share a **24 MiB**
  budget. Larger or unreadable images fall back to their path and size without failing the report.
- Recording output embedded for replay is capped at 2 MiB. The event inventory is capped at 200 rows;
  the RSS timeline is capped at 512 points.

Recording HTML, live event streams and cast markers show lengths for `text`, `paste` and `raw` by default.
Scenario step summaries omit input payloads. Generated performance metric names use the action type and position.
Recording evidence bundles contain the original recording. Review raw recordings, terminal output (including application echo), screenshots, diffs, marker data and names you supplied before sharing.
Re-rendering an older scenario or performance JSON file preserves its existing descriptions and names. Regenerate these reports from the workload to remove old input-derived labels.
