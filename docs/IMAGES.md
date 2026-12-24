# Image support and region capture

[English](IMAGES.md) · [简体中文](zh-CN/IMAGES.md)

Image capabilities come from a `terminalProfile` or explicit orthogonal `graphics` launch options.
`launch.images` and `--images` no longer exist.

```json
{ "command": "node", "args": ["app.mjs"], "graphics": { "sixel": true, "kitty": true, "iterm": false } }
```

Image protocols are off by default. Enabling any of them activates the lazy VisualRenderer and therefore
requires Chrome/Chromium. The visual layer prefers WebGL and falls back to DOM if WebGL is unavailable;
both backends support SIXEL, iTerm2 inline images, Kitty graphics (including virtual placeholders and
negative-z placements) and region capture. If the WebGL context is lost, the runtime disposes the addon
immediately and switches to DOM without waiting for xterm's delayed context-loss notification; the
reported renderer, snapshot metadata and capture geometry follow the DOM backend from then on. Only enabled
capabilities are advertised, and `all` is not a supported shorthand for claiming every extension. Character
pixel dimensions come from the actual terminal canvas; WebGL's integer cell width can change capture
dimensions relative to DOM.

## SIXEL

Uses `@xterm/addon-image 0.9.0`; initialization waits for the public image-query readiness probe.
SIXEL capability is advertised via DA1 attribute 4. Writes await parsing; screenshots await rendering.
Limits: 4M pixels per image, 8 MiB per sequence, 32 MiB cache.
Scrolling and text overwrite follow the addon's cell model; cursor policies may differ from other terminals.

## iTerm2 inline images (OSC 1337)

```sh
node dist/src/interfaces/cli.js launch --terminal-profile iterm2 --cols 60 --rows 12 -- node examples/osc1337.mjs
```

![OSC 1337 example](assets/osc1337.png)

`iterm` enables this family alone and does not advertise SIXEL or pretend to be iTerm2.
The protocol is associated with iTerm2, but can be decoded on any supported host OS.
The implementation reuses the image addon's decoding/storage and normalizes the input stream:

- `OSC 1337;File=...:base64 BEL`, with `ESC \` (ST) also accepted. C1 OSC/ST code points pass through the same validation.
- `MultipartFile=...`, `FilePart=...`, `FileEnd`; split terminal writes are also supported.
- `inline=1`, optional base64 `name`, optional `size`, `width`, `height`, and `preserveAspectRatio`.
- Dimensions in cells, pixels (`px`), viewport percentages (`%`), or `auto`.
- PNG, JPEG, and a static first frame from GIF. PNG is restricted to non-interlaced 8-bit images.
- Missing `size` is filled from decoded bytes. A declared size smaller than the actual file is rejected.
- When both dimensions are explicit and aspect ratio is preserved, the image fits within both bounds.

The file limit is 8 MiB decoded, header limit 8 KiB, field limit 1024 characters, multipart part limit 16384,
image size below 4M pixels with maximum side 4096. IIP and SIXEL share a 32 MiB cache.
Malformed or unsupported image requests are consumed without downloading files or invoking OSC side effects.
PNG containers are checked before decode; JPEG/GIF receive a bounded browser preflight before plugin rendering.
The plugin performs its own second decode; browser/process timeouts remain the final failure boundary.

Downloads (`inline=0`), APNG animation, native macOS formats such as PDF/PICT, shell integration,
clipboard actions and feature-reporting extensions are not implemented.
The usual wire form is the 7-bit `ESC ]` sequence. GIF animation is not played.
Images follow the addon's cell-based scrolling/erase policy; after resize, fractional cell widths
may cause a one-pixel outward rounding when stored images rescale.
Enabling the protocol is explicit; the `graphics.iterm` flag alone does not set `TERM_PROGRAM=iTerm.app`.

## Kitty subset

The browser adapter supports:

- Inline `t=d`; PNG `f=100`, RGB `f=24`, RGBA `f=32`.
- Transfer `a=t`, transfer-and-place `a=T`, place `a=p`, query `a=q`.
- Chunked `m=1/0` transfer, including APC sequences split across writes.
- Explicit IDs, updates, deletion `d=i/I/a/A`, and quiet modes `q=0/1/2`.
- Direct cell-rectangle placement and cursor preservation with `C=1`.
- `U=1` virtual placement with foreground-encoded IDs and Unicode row/column placeholders.
- Virtual image tiles following buffer scrolling and text occlusion.
- `o=z` zlib-compressed transfer, inflated with a streaming `DecompressionStream("deflate")`
  and a hard 8 MiB decoded limit; oversized output is cancelled and rejected with `E2BIG`.
- `z=<int>` layer ordering: negative layers are painted below the terminal text on a separate
  underlay canvas, zero and positive layers above the text on the overlay canvas. Within one
  canvas, placements are drawn by ascending `z` and then by insertion order.
- Source rectangle crop `x/y/w/h` (non-negative integers), clamped to the image bounds;
  `w=0` or `h=0` extends to the image's right/bottom edge (protocol semantics).
  A crop origin outside the image or an empty clamped rectangle is rejected.
- Relative placement `P=<imageId>,Q=<placementId>,H=<dx>,V=<dy>` resolved against an existing
  parent placement, with a recursion depth limit of 8 and cycle detection. The child follows the
  parent while scrolling and stops drawing if the parent is deleted.

Virtual placement supports only `p=0` and preserves aspect ratio. Display-only placeholder suppression
prevents missing-glyph boxes while preserving the terminal buffer.
Direct placement uses line markers and content invalidation. EL 0/1/2 applies only to intersecting cells.
Same-content redraw, complex scrolling regions and full layering semantics are not guaranteed;
prefer virtual placement or explicit delete/reposition where appropriate.

### WebGL negative-z compositing: pixel-level approximation

The WebGL canvas paints an opaque background for the whole screen, so negative-z Kitty placements are drawn
on the overlay canvas and the non-background pixels of the current WebGL frame are composited back on top.
A pixel is transparent only when its color equals the current default background **and** it lies in a cell
whose buffer attributes are default background and not inverse. Explicit RGB/palette backgrounds (even when
their color happens to equal the theme background) and inverse cells are opaque as a whole, matching DOM.
OSC 4/10/11/104/110/111 color updates are mirrored with the same `XParseColor` formats as xterm 6 (`#RGB`
expands each nibble by `<< 4`, and 9/12-digit `#` forms keep the high 8 bits per channel), so background
keying stays in sync after theme changes.

This compositing is a **pixel-level approximation**, not per-pixel alpha blending:
- Glyph antialiasing is already premixed with the terminal background inside the WebGL frame. Glyph edges
  copied over a bright image can therefore carry a slight dark/colored fringe (a matte) compared with DOM,
  where glyph alpha is blended directly over the image.
- Solid block characters, explicit cell backgrounds and whole-cell fills are exact; text-shaped edges on
  photos or bright images are approximate.
- Keying is based on pixel color plus cell attributes, not glyph alpha. Explicit foreground glyph pixels or
  cursor emphasis pixels whose color happens to equal the current default background can therefore also be
  keyed out as background and let the negative-z image show through (for example, after OSC 11 sets a pure
  black background, same-colored explicit foreground text or block-cursor emphasis pixels).
- For pixel-exact comparisons over images, run with explicit `renderer: "dom"`.

WebGL Kitty placeholder suppression depends on the private `GlyphRenderer.updateCell` path of the verified
`@xterm/xterm 6.0.0` + `@xterm/addon-webgl 0.19.0` pair. Upgrading either package requires re-running the
virtual-placeholder and negative-z regressions in `tests/images.test.ts`. If the internal path disappears,
the placeholder patch is skipped silently to keep the rest of rendering working, and missing-glyph boxes can
reappear.

Compressed transfers reuse the same pixel, format and storage bounds as plain transfers; the
compressed payload itself is also limited to 8 MiB. Only `o=z` is accepted; other compression
methods return `ENOTSUP`.

Unsupported: file/shared-memory transport (`t=f`, `t=s`), compression methods other than `o=z`,
animation/APNG, numeric column/row positioning (`X`/`Y`), placement IDs for virtual placement,
automatic IDs, and relative placement to a virtual parent. Unsupported requests return protocol errors unless silenced.
This subset is an explicit contract, not an implied promise of full Kitty semantics.

Independent bounds apply before allocation: 4M pixels and 4096 pixels per side; 32 MiB bitmap cache;
128 images; 256 placements; 65536 cumulative declared placement cells, including offscreen cells.
PNG container/CRC validation precedes browser decoding. Old images are evicted when the cache fills.

## Recording a range and exporting GIF

Record with an image-capable profile, then export only the segment that matters:

```sh
tuilens launch --terminal-profile kitty --cols 80 --rows 24 --record -- node app.mjs
tuilens mark <id> image-ready
# ... exercise the UI ...
tuilens mark <id> done
tuilens export <recordingPath> --format gif --out image.gif --from-marker image-ready --to-marker done
```

`<recordingPath>` is returned by `launch` when recording is enabled. The range export replays from t=0 internally, so
Kitty/SIXEL/iTerm2 images placed before `image-ready` are already present in the first GIF frame. Markers match by
name or label; `--from-ms`/`--to-ms` are the time-based equivalents.

```ts
import { exportRecordingToGif, SessionManager } from "tuilens";

const manager = new SessionManager({ artifactDir: "artifacts" });
const session = await manager.launch({
  command: "node",
  args: ["app.mjs"],
  terminalProfile: "kitty",
  recording: {},
});
await manager.mark(session.id, "image-ready");
// ... exercise the app ...
await manager.mark(session.id, "done");
await exportRecordingToGif(session.recordingPath!, "image.gif", {
  fromMarker: "image-ready",
  toMarker: "done",
});
await manager.close(session.id);
```

The same range flags work with `--format frames`; per-frame PNGs keep the image layers at full resolution.

## Capture

```json
{ "x": 2, "y": 1, "width": 10, "height": 4 }
```

`observe.region` uses zero-based cells and must fit the viewport. Pixel edges round outward using actual cell geometry.
PNG dimensions are taken from the resulting image. Text, SIXEL, IIP and Kitty layers are included.
The crop affects the PNG only; state can retain the entire viewport.

Generated-pattern tests verify pixels, capabilities, updates, deletion, virtual scrolling/occlusion, limits and crop geometry.
They do not certify complete protocol equivalence with every terminal host.
