# Validation

[English](VALIDATION.md) · [简体中文](zh-CN/VALIDATION.md)

```sh
npm run check
npm run lint
npm run format:check
npm test
npm run test:coverage
npm run smoke:install
```

Tests use standalone fixtures and generated image patterns. They require no external application or model service.
`npm run soak` runs a separate bounded render-loop check; set `TUILENS_SOAK_FRAMES` to change its length.
The coverage gate requires 70% lines, 65% branches and 70% functions. `smoke:install` packs the package,
installs it into a clean project and checks the SDK/CLI version.

Coverage includes browser Unicode/styles/modes, synchronized capture, native PTY input and exit,
output backpressure, cancellation, concurrent daemon startup, CLI/MCP cleanup, image pixel rendering,
region capture, visual masks, drag encoding, guarded targeting, recording limits, replay cancellation and scenario failures.
New coverage includes timely/late terminal replies, split queries, suppress policy, reply metrics,
clickText hit areas, one-shot inputAndWait confirmation, cursor metadata, hidden screenshot cursors,
pending-frame click targeting with real PTY input, page/top/bottom scroll encoding,
PNG grid dimensions after resize, doctor checks for runtime/browser/PTY/storage/daemon state,
idempotent daemon shutdown, declarative compact/full/cells/styled/diff observations, packed style grids (exact
round-trip, palette/RGB fill thresholds, two-pass streaming collection, non-ASCII whitespace geometry and diff labels),
main-background voting (non-inverse cells only, visible glyph votes, near-theme blank votes, high-contrast blank fills
excluded, theme tie priority, white app backgrounds, DevKit-like app backgrounds), `baselineBackground` output and
stripping, shared readable-run classification (explicitly colored/emphasized non-solid blocks by complete run width,
default block art exclusion, decorative star/firework denylist `✦ ✨ ⭐`, non-decorative foreground-only symbols/emoji
such as `● ✓ ✗ 🚀` kept as low-signal priority 35, background-highlighted `❯`, bold/italic/bg symbol scores 80/60/90,
vivid/muted foreground text, non-solid emphasis fill), `MAX_LOW_SIGNAL_RUNS=24` summary and diff caps, prioritized Top-K
summary truncation and degradation, readable style-change diffs (target grapheme alignment, full-fill extension for
incremental growth/shrink/shift/recolor of non-solid fills, full contiguous block-run grading with `baseGlyphs` for
same-glyph bright/dark progress updates and unfilled-space progress growth/shrink/disappearance, decoration noise
filtering, two-tier high/low admission with 24-low cap and region rules, overlap with `changedLines`) such as selection
moves and color-only status changes, on-demand session style tracking (including `inputAndWait` compact baselines and
failed/cancelled/timed-out styled calls not enabling tracking, including abort or timeout during pending screenshot/PNG/
JSON writes), OSC 11 `themeChanged`/`baselineChanged` and `after` colors, whole-screen app-background `baselineChanged`,
headless CLI styled JSON without empty `cells`, prompt frameId disambiguation, engine-side regional probes, MCP
progress/cancellation, optional PTY workers, fixed-glyph rendering probes and JSONL watch. MCP launch is exercised with
`colorMode:"truecolor"`.

Inspect captures in `artifacts/engine/`, `artifacts/images/`, and `artifacts/visual/` for glyphs, colors and clipping.
Text assertions alone do not prove visual correctness. CI artifacts are not automatically published because terminal output may contain data.

The Windows `node-pty 1.2.0-beta.19` helper can emit `AttachConsole failed` after natural exit during cleanup.
Tests must confirm eventual process release and retain that diagnostic.
Unit tests do not establish full host-terminal, system IME or clipboard compatibility.
See [performance](PERFORMANCE.md) for benchmark limits and [image support](IMAGES.md) for protocol scope.
