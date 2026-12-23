# Visual comparison

[English](VISUAL.md) · [简体中文](zh-CN/VISUAL.md)

`compareImages(actual, baseline, options)` compares static PNG buffers.
`manager.compare(id, options)` captures the terminal and writes a diff/report without modifying the baseline.

| Option | Meaning |
| --- | --- |
| pixelThreshold | Maximum permitted channel difference, integer 0–255; default 0 |
| maxDiffRatio | Maximum differing fraction of unmasked pixels, 0–1; default 0 |
| masks | Pixel rectangles relative to the captured PNG, not terminal cells |
| cursor | `hide` (default) or `show` when capturing the actual image |

The result includes `pass`, `differentPixels`, `totalPixels`, `diffRatio`, dimensions and `diffPng`.
The artifact interface saves the PNG and returns paths instead of the buffer.
Overlapping masks are counted once. Fully masked images fail with `EMPTY_COMPARISON`.
Dimension mismatch fails with `IMAGE_DIMENSIONS_MISMATCH`.

Colors are compared after compositing onto both black and white: invisible RGB is ignored while visible alpha changes remain detectable.
Changed pixels are red; excluded pixels are blue. Keep the actual, baseline and diff together when reviewing failures.

Inputs must be regular files when using the artifact API. Reads are bounded from a single descriptor.
The decoder accepts static, non-interlaced 8-bit PNG only: 32 MiB compressed, maximum side 8192,
maximum 16777216 pixels, with container/CRC checks before accepting decoded output.

Fix font, browser, renderer, scale, terminal size and image mode for each baseline. The actual renderer is
written to observation and comparison metadata; re-record baselines when switching between `dom` and `webgl`.
Sessions start in `headless`; `manager.compare()` and screenshot captures activate `VisualRenderer` on demand.
That on-demand visual layer prefers WebGL whenever it is available and automatically falls back to DOM
otherwise; explicit `renderer: "dom"` forces DOM. WebGL draws block and box-drawing characters with
whole-cell geometry, so block progress bars and gradients have no per-glyph antialiasing seams, but its
integer cell widths can change screenshot dimensions and render fingerprints. Baselines captured with the
old default DOM renderer must be re-recorded, or run the session with `renderer: "dom"` to keep the legacy
rendering. Always check `renderer` in the observation/comparison metadata rather than assuming a backend.
If the WebGL context is lost, the runtime falls back to DOM immediately and all metadata (`engine.renderer`,
`snapshot.render.renderer`, session info, comparisons, replay/scenario/perf reports) follows the live DOM
backend; capture geometry is recalculated for DOM cell widths. Baselines captured on WebGL therefore no
longer match after a fallback.

**WebGL negative-z Kitty layers are a pixel-level approximation.** Negative-z placements under WebGL are
composited from the current WebGL frame: only pixels equal to the current default background inside
default-background, non-inverse cells become transparent; explicit RGB/palette backgrounds (even when equal
to the theme background) and inverse cells stay opaque, matching DOM. Glyph antialiasing in the WebGL frame
is already premixed with the terminal background, so glyph edges copied over bright images can show a slight
fringe/dark matte compared with DOM's alpha blending. Keying uses pixel color equality plus cell attributes,
not glyph alpha: explicit foreground glyph pixels or cursor emphasis pixels whose color happens to equal the
current default background (for example, after OSC 11 sets a pure black background, same-colored explicit
foreground text or block-cursor emphasis pixels) can also be keyed out as background and reveal the image.
Solid blocks and whole-cell backgrounds are exact; use explicit `renderer: "dom"` when comparing image
regions pixel-exactly.

**Performance on software GL:** the WebGL default removes dark seams in block characters, but in headless
or container environments without a hardware GPU (Chromium SwiftShader) the first screenshot and each
steady screenshot can be noticeably slower than DOM. On this machine (headless Chromium/Edge, SwiftShader,
160×50, no graphics) steady screenshots measured roughly 0.18–0.25 s on WebGL versus 0.12–0.15 s on DOM
(about 1.6×), and first screenshots including browser launch about 0.95–1.0 s versus 0.84 s; a small
write+paint measured about 0.03 s on both. A reviewer run on a busier machine observed up to ~0.63 s per
WebGL screenshot versus ~0.20 s for DOM and ~0.1 s versus ~0.01 s for small writes, so absolute numbers vary
with load. Choose explicit `renderer: "dom"` for higher throughput or CI stability when block-character
seams are acceptable; the default never switches to DOM automatically based on GPU detection.
If the 4 MiB replay window was truncated, `visualSyncDegraded` is set and the capture may not represent full history.
Mask only known nondeterministic regions.
Captures hide the cursor by default; set `cursor: "show"` when cursor pixels are part of the expected baseline.
Accepting a new baseline is an explicit file operation; comparisons never approve updates automatically.

## Pinning the capture font

Chromium cannot read fonts private to a terminal package. In particular, Windows Terminal's bundled
`Cascadia Mono` is not a system font, and its bundled build does not necessarily cover all circled numerals.
The DOM/WebGL visual renderer therefore injects `unicode-range`-scoped local faces from `Noto Sans`,
`MS PGothic`, `Segoe UI Symbol`, and `Apple Symbols`. They affect only circled numerals, so
`⓪` and `⑪`–`⑳` do not reach Consolas at a smaller optical size and the main ASCII/CJK font
selection remains unchanged.

For an exact font identity, set `TUILENS_FONT_FILE` or `ManagerOptions.fontFile` to a `.ttf`, `.otf`,
`.woff` or `.woff2` file. The file is bounded, embedded as a `FontFace`, and its hash appears in
`snapshot.render.fontHash`. It only supplies glyphs present in the file; missing characters continue
through the fallback stack. Apply the same setting to replay. Re-record baselines after changing a font.
`probe --font-file <path> --strict-font` treats inconsistent circled-numeral glyph metrics as a failure.
`fontScale` is a Canvas metric heuristic: it detects inconsistent scale, not the exact font used for
each character.
