# Performance measurement

[English](PERFORMANCE.md) · [简体中文](zh-CN/PERFORMANCE.md)

Text-only sessions use `TerminalCore` without loading Playwright or starting Chromium.
Once a session requests visual output, browser IPC and rendering costs remain part of that session.
Always identify the workload, terminal engine, platform and collection method.

## Application performance (`perf`)

`perf` answers "did my TUI get slower over long sessions", not "how fast is TuiLens".
A baseline is optional: omit `--baseline` for a report-only run, or use `--write-baseline` to create
one for your own application and environment.
With both options, the CLI writes the new measurements and exits with status 1 if the comparison finds a regression.
The report's `baselinePath` identifies the data used for comparison and `writtenBaselinePath` identifies the update.
Updating a baseline in place retains a copy of its previous measurements for the report.

```sh
node dist/src/interfaces/cli.js perf --file examples/perf.json --write-baseline artifacts/perf-baseline.json
node dist/src/interfaces/cli.js perf --file examples/perf.json --baseline artifacts/perf-baseline.json
```

| Field | Meaning |
| --- | --- |
| `elapsedMs.p50/p95/p99` | Input sent → target condition satisfied, measured without screenshots |
| `stability` | `max ÷ p50`; < 1.25 stable, < 2 noisy, otherwise unstable |
| `processTree.peakRssBytes` | Peak RSS of the **application's** process tree, sampled once per second |
| `processTree.peakRootRssBytes` | Peak RSS of the root process only |
| `processTree.errors` / `lastError` | Failed process-tree samples and the most recent failure reason |
| `startupMs` | Launch through the declared `ready` condition |
| `session` | Received/applied bytes and write batches per round |
| `comparisons` | Change against the baseline, per metric; empty without a baseline |

Measurement discipline enforced by the runner:

- Every round restarts the application, so caches and history never leak between rounds.
- `setup` steps rebuild state per round, so "long history" is genuinely re-created rather than accumulated.
- `{{seq}}` expands to the running input counter. A fixed evidence string would match text that already exists,
  turning the measurement into a near-zero sample; every sample must wait for its own new evidence.
- A single text condition uses an engine probe and confirms the same frame with a compact observation. Combined text conditions and `stable` read the cell grid.
- A sample's `region` supplies the default for its `text` and `stable` conditions. A condition's own `region` takes precedence. Without conditions, the sample waits for a new frame.
- Set `measure.startup: false` to omit `startupMs` on every round. `warmupStartupMs` stays `null` and the HTML card shows `n/a`. The runner still waits for `ready`.
- `ready` is required in practice: input sent before the application enters raw mode is swallowed and
  produces a false timeout.
- A sample that times out fails its round; it is never recorded as a large but passing number.

`processTree.peakRssBytes` is a **lower bound**: sampling costs roughly hundreds of milliseconds on Windows,
so the default interval is one second and `approximate:true` is always reported.

### Baseline checks

`--write-baseline` creates missing parent directories before sampling. Use explicit, stable sample names.
An unnamed sample uses the action type and its one-based position within the phase, such as `text-2`. Regenerate older baselines that used input text in names.

Version 1 baselines must contain the same nonempty set of unique `(phase, name)` pairs as the workload.
Each entry needs finite positive values in the order `p50 <= p95 <= p99`. Missing or extra metrics cause `INVALID_BASELINE` with `missing` and `extra` lists.
Regression checks compare the relative p50 increase against `--max-regression` (default 0.15).

The platform and grid (`cols`, `rows`) must match. TuiLens also checks CPU architecture, Node.js major version,
terminal profile and renderer when the baseline contains them. Older baselines may omit these four fields.
`--allow-env-mismatch` (`allowEnvironmentMismatch`) bypasses only environment checks.
The repository CI runs the example without a baseline.

## Tool overhead (`benchmark:overhead`)

```sh
npm run benchmark:overhead -- --frames 120 --repeats 3 --pace-ms 1 \
  --renderers headless,dom,webgl --out artifacts/overhead.json
```

The same native PTY fixture runs in isolated workers with alternating order:

- `drain-only`: consumes output without ANSI parsing or drawing.
- `tuilens-headless`: uses `TerminalCore`, without screenshots or full-grid polling.
- `tuilens-dom`: eagerly activates the DOM renderer before the fixture starts.
- `tuilens-webgl`: eagerly activates WebGL, falling back to DOM if the context is unavailable.

These benchmark modes are explicit eager activations and are unchanged. Ordinary sessions still start
`headless`; when a screenshot, visual comparison, paint, glyph probe or image protocol activates the lazy
visual layer, it requests WebGL first and falls back to DOM only if WebGL is unavailable. Explicit
`renderer:"dom"` keeps DOM.

### WebGL default under software GL (SwiftShader)

WebGL is the default visual layer because whole-cell glyph geometry removes per-glyph antialiasing seams
in block characters. In headless, container or CI environments without a hardware GPU, Chromium renders
WebGL through SwiftShader, so first screenshots and steady screenshots can be clearly slower than DOM.
Measured on this machine (headless Edge/Chromium, ANGLE SwiftShader, 160×50, no graphics; median of
3 cold launches and 5–8 steady samples):

| Operation | WebGL (default) | DOM (explicit `renderer:"dom"`) |
| --- | --- | --- |
| First screenshot including browser launch | ~0.95–1.0 s | ~0.84 s |
| Steady screenshot after warm-up | ~0.18–0.25 s | ~0.12–0.15 s |
| Small write + paint boundary | ~0.03 s | ~0.03 s |
| Small write only | ~0.016 s | ~0.016 s |

A reviewer run on a busier machine measured up to ~0.63 s per WebGL screenshot versus ~0.20 s for DOM,
and ~0.1 s versus ~0.01 s for small writes; absolute timings vary with load and fonts. This overhead is
inherent to software WebGL and is not hidden by automatically switching backends: the default stays
WebGL-first. When block-character seams are acceptable and throughput or CI stability matters more, pass
explicit `renderer:"dom"` to regain the old renderer/speed profile.

Kitty negative-z compositing is dirty-tracked and coalesced per frame. With a full-width negative-z
image (160×24 cells at 160×50), 10 paced text writes plus paint boundaries produced 20 Kitty renders and
20 composites before this change and 10 renders/10 composites after; 10 rapid writes dropped from 20/20
to 7–9 composites (frame-coalescing dependent). Three steady screenshots of the same screen produced
24 composites (8 each) before and 0 after when the cursor was already hidden by `DECSET ?25l`; a visible
cursor needs at most 2 composites per screenshot (hide + restore). Total composite CPU time
(`getImageData` + alpha pass + `putImageData` + overlay draw) for 10 paced writes was ~44 ms before and
~32 ms after. For three steady screenshots of the same screen, composite CPU dropped from ~61 ms to
~0 ms and wall time from ~0.34 s each to ~0.19 s each. Compositing is still limited to the painted
negative-z bounds and only runs when a negative-z placement is visible.

One final screen read validates the completion marker outside the measurement window.

| Metric | Scope |
| --- | --- |
| engineStartupMs | Engine factory only; `headless` parses without Chromium, DOM/WebGL includes browser startup |
| startupMs | Module, PTY, renderer and fixture readiness; DOM/WebGL includes Chromium cold start |
| workload.elapsedMs | Fixture-reported output production time |
| controlToOutputAppliedMs | Control input to final output consumption/parser completion |
| rootCpuMs | Tool worker root-process CPU |
| rootRssPeakBytes | Sampled root-process RSS peak |
| treeRssPeakBytes | Sampled RSS peak across the tool worker and all descendants, including the same fixture, PTY host and activated Chromium |
| sessionMetrics | Received/applied bytes, queue peaks, pauses and batches |

Root CPU/RSS excludes Chromium, the PTY host and workload; `treeRssPeakBytes` includes those children,
but the workload is identical across compared modes.
Parser completion is not pixel presentation.
`engineStartupMs` isolates the engine constructor from module import and PTY fixture startup.
The PTY may transform or coalesce output, so produced and received byte counts are distinct.

## Snapshot transport

Character grids cross the browser boundary as two packed strings (`snapshot-codec.ts`) rather than as a nested
object array. Measured at 160×50 on a desktop Windows host:

| Operation | Before | After |
| --- | --- | --- |
| `observe` (no grid) | ~770 ms | ~2.7 ms |
| `observe` (with grid) | ~770 ms | ~4.1 ms |
| `find` | ~940 ms | ~5 ms |
| `wait` (already satisfied) | ~940 ms | ~4 ms |
| `wait` timeout (1 s) | ~2000 ms | ~1.1 s |

The previous cost was Playwright serialization of 8000 nested cell objects: ~660 ms versus ~7 ms for the same
payload as a flat string. Packing happens inside the page; unpacking and validation happen in Node.

Wait polling now backs off from 2 ms to 50 ms. The old fixed 50 ms tick both quantized short waits and inflated
`perf` results, because a 4 ms observation could only be sampled every 50 ms.

## Frame paint and soak

`snapshot.render.paintMs` records the most recent write-to-two-animation-frame interval. The renderer fingerprint
excludes this timing value, so font/grid identity stays stable across paints. `perf` also records `paintMs`
by waiting for the engine paint boundary when supported. By default, each measured round prepares the
visual renderer before phase setup and the first timed input; that on-demand visual layer prefers WebGL
and falls back to DOM when WebGL is unavailable. Set `launch.renderer` to `headless` for
text-only samples without `paintMs`. Profiles with graphics enabled use their active visual renderer
(also WebGL-first). Reports and baselines identify the actual renderer used during sampling. Earlier
0.6.0 runs could label a mixture of headless and DOM samples as `headless`. Baselines written when the
default on-demand renderer was DOM record `renderer: "dom"` and will not match new `webgl` runs; regenerate
those baselines, or use `--allow-env-mismatch` for an intentional cross-renderer comparison.

Run a bounded soak without a real application:

```powershell
$env:TUILENS_SOAK_FRAMES = "500"
npm run soak
```

The JSON result reports elapsed time, root RSS/heap and the last paint sample. It is a bounded tool check, not a
multi-hour application soak. `watch` streams compact JSONL observations; `--control` is an explicit human handoff
and does not improve measurement quality.

## Boundaries

For long-running tests, fix fonts, grid, engine and browser versions; sample each process tree separately;
record collection overhead and backpressure; and distinguish input delivery, application output, parsing and display.
Short synthetic output tests cannot establish hours-long latency or memory stability.
Native engines and Rust processing layers still require overhead calibration.
The accepted browser-engine costs and replacement gates are recorded in [architecture](ARCHITECTURE.md).

The browser path is an observation environment, not a zero-overhead performance probe. `perf` measures the
application through that environment, so the tool's own cost is a constant offset, not the reported metric.

