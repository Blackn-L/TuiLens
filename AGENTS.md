# Agent Guidelines (TuiLens)

1. **Automated gates (source of truth)**: Run `npm run check && npm run lint && npm run format:check && npm run build` before finishing. Layer boundaries (`src/core` isolation, `playwright-core` isolation), dependency ranges, version sync, and bilingual doc parity are enforced automatically by `npm run check`.
2. **Judgment calls automation cannot catch**:
   - **Visual fidelity**: Text assertions alone do not prove visual rendering correctness; inspect generated PNG/GIF pixels for glyph clipping, color accuracy, and image protocols.
   - **Security & privacy defaults**: Never touch the host system clipboard, never execute recorded inputs, and keep sensitive user inputs (`text`/`paste`/`raw`) redacted by default in exports and streams.
   - **Performance default**: Keep the default observe/wait/find path strictly headless (never lazily boot Chromium unless visual output or image protocols are explicitly requested).
   - **Unicode & terminal geometry**: Map string offsets back to zero-based terminal cell columns (accounting for wide CJK/emoji cells, width-0 continuations, and UTF-16 length-changing case folds).
