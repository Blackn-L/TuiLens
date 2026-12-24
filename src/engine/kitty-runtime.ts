import type { IBufferCell, IDisposable, IMarker, Terminal } from "@xterm/xterm";

export interface KittyRuntime {
  write(data: string): Promise<void>;
  /** 状态已变化：置脏并合并到下一帧重绘；无变化时不会重复合成。 */
  markDirty(): void;
  /** xterm 即将/已经产生新的绘制；onRender 到达前不要用旧画布合成。 */
  expectPaint(): void;
  /** 立即刷新挂起的状态；状态与几何均未变化时幂等返回。 */
  render(): void;
  dispose(): void;
  usage(): { images: number; bytes: number; placements: number; placementCells: number };
}

export interface KittyWebglBridge {
  /** 当前页面是否仍在使用 WebGL renderer（上下文丢失回退 DOM 后为 false）。 */
  active(): boolean;
  /** WebGL 绘制画布；未激活时返回 undefined。 */
  canvas(): HTMLCanvasElement | undefined;
  /** 当前默认背景色（随 OSC 11/111 更新）。 */
  backgroundColor(): string;
}

declare global {
  interface Window {
    __tuilensCreateKitty(
      terminal: Terminal,
      reply: (data: string) => void,
      background: (cell: IBufferCell) => string,
      webgl?: KittyWebglBridge
    ): KittyRuntime;
  }
}

/**
 * 在浏览器安装有界的 Kitty PNG/RGB 子集。仅处理内联传输，不读取文件或共享内存。
 * 函数作为 page.evaluate 的自包含入口，不能引用 Node.js 运行时变量。
 */
export function installKittyRuntime(diacritics: number[]): void {
  const host = window;
  host.__tuilensCreateKitty = (terminal, reply, background, webgl) => {
    const MAX_PIXELS = 4 * 1024 * 1024;
    const MAX_PAYLOAD = 8 * 1024 * 1024;
    const MAX_STORAGE = 32 * 1024 * 1024;
    const MAX_PLACEMENTS = 256;
    const MAX_PLACEMENT_CELLS = 65536;
    const MAX_RELATIVE_DEPTH = 8;
    const indices = new Map(diacritics.map((code, index) => [code, index]));
    const placeholder = String.fromCodePoint(0x10eeee);
    const images = new Map<number, { bitmap: ImageBitmap; bytes: number }>();
    interface Placement {
      id: number;
      placementId: number;
      sequence: number;
      columns: number;
      rows: number;
      virtual: boolean;
      buffer: "normal" | "alternate";
      marker?: IMarker;
      absoluteY: number;
      x: number;
      /** 源矩形裁剪；缺省表示整张图像。 */
      source?: { x: number; y: number; width: number; height: number };
      /** 图层：负数绘制在终端文字之下，零及正数绘制在文字之上。 */
      z: number;
      /** 相对父放置；父放置被删除时该放置随 render 时的解析失败而不再绘制。 */
      relative?: { imageId: number; placementId: number; dx: number; dy: number };
      signatures: Map<string, string>;
      damaged: Set<string>;
    }
    const placements: Placement[] = [];
    let placementSequence = 0;
    let placementCells = 0;
    let bytes = 0;
    let closed = false;
    let dirty = false;
    let paintPending = false;
    let scheduled = false;
    let lastGeometryKey = "";
    let sequence = "";
    let mode: "text" | "esc" | "apc" | "apcEsc" | "string" | "stringEsc" = "text";
    let stringOsc = false;
    let pending: { keys: Record<string, string>; payload: string } | undefined;
    const canvas = document.createElement("canvas");
    canvas.className = "tuilens-kitty-layer";
    Object.assign(canvas.style, { position: "absolute", left: "0", top: "0", pointerEvents: "none", zIndex: "20" });
    // 负 z 层必须压在终端文字之下。不依赖 z-index 推理：把底层画布作为 .xterm-screen 的
    // 前置兄弟节点（同在 position:relative 的 .xterm 内，left/top 与 screen 对齐），
    // 它整体在 screen 子树之前绘制，自然落在所有文字/选区/辅助层之下，且无需改动 xterm 任何样式。
    const underlay = document.createElement("canvas");
    underlay.className = "tuilens-kitty-underlay";
    Object.assign(underlay.style, {
      position: "absolute",
      left: "0",
      top: "0",
      pointerEvents: "none",
    });
    const screen = terminal.element?.querySelector<HTMLElement>(".xterm-screen");
    if (!screen) throw new Error("终端画布尚未创建");
    screen.before(underlay);
    screen.append(canvas);
    const context = canvas.getContext("2d");
    const underlayContext = underlay.getContext("2d");
    if (!context || !underlayContext) throw new Error("无法创建图片画布");
    // WebGL 负 z 图层合成用的离屏画布：读回 WebGL 当前帧并抠掉背景色。
    const scratch = document.createElement("canvas");
    const scratchContext = scratch.getContext("2d", { willReadFrequently: true });
    interface PixelBounds {
      left: number;
      top: number;
      right: number;
      bottom: number;
    }
    interface GlyphRendererPatch {
      updateCell?: (
        x: number,
        y: number,
        code: number,
        bg: number,
        fg: number,
        ext: number,
        chars: string,
        width: number,
        lastBg: number
      ) => void;
      __tuilensPlaceholderPatch?: boolean;
    }
    /**
     * WebGL renderer 直接从终端 buffer 光栅化字形，不会读取 DOM 文本，因此 DOM 路径里
     * “把占位符 span 替换为空格”的做法对它无效。私用占位符（U+10EEEE + 组合标记）在
     * WebGL 中会被画成缺字框且向右侧相邻格溢出；这里只对 WebGL 的 GlyphRenderer 实例
     * 包装 updateCell，把占位符字素按空格绘制，buffer 本身保持原编码供定位、滚动与快照。
     * 访问路径不可用（xterm 内部结构变化）时静默跳过，不影响其余渲染。
     */
    const ensureWebglPlaceholderPatch = (): void => {
      if (!webgl?.active()) return;
      const core = (
        terminal as unknown as {
          _core?: {
            _renderService?: { _renderer?: { value?: { _glyphRenderer?: { value?: GlyphRendererPatch } } } };
          };
        }
      )._core;
      const glyph = core?._renderService?._renderer?.value?._glyphRenderer?.value;
      if (!glyph || typeof glyph.updateCell !== "function" || glyph.__tuilensPlaceholderPatch) return;
      const original = glyph.updateCell;
      glyph.updateCell = function (x, y, code, bg, fg, ext, chars, width, lastBg) {
        if (typeof chars === "string" && chars.includes(placeholder)) {
          original.call(this, x, y, 32, bg, fg, ext, " ", width, lastBg);
          return;
        }
        original.call(this, x, y, code, bg, fg, ext, chars, width, lastBg);
      };
      glyph.__tuilensPlaceholderPatch = true;
    };
    const backgroundRgb = (): [number, number, number] => {
      const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(webgl?.backgroundColor() ?? "#101114");
      return match
        ? [Number.parseInt(match[1]!, 16), Number.parseInt(match[2]!, 16), Number.parseInt(match[3]!, 16)]
        : [16, 17, 20];
    };
    /**
     * WebGL 画布整屏绘制不透明背景，放在 .xterm-screen 之前的负 z 画布会被完全遮住。
     * WebGL 模式下改为把负 z 图片画到上层 overlay 画布，再把 WebGL 当前帧（仅当 Kitty 图形
     * 启用时运行时才保留绘制缓冲，可在此读回）中的非背景像素——字形、显式单元格背景、光标——
     * 原样叠回图片之上，等价于“图片在文字之下”。
     *
     * 透明/不透明判定：像素颜色不等于当前默认背景色 → 不透明（字形、下划线、光标等）；
     * 等于默认背景色的像素只有落在“默认背景且非反显”的字符格内才允许透明。显式 RGB/调色板
     * 背景（含与主题默认色恰好同值的显式背景）与反显格整格不透明，否则负 z 图片会透出来。
     * 这是像素级近似：抗锯齿字形边缘已与终端背景预混，叠在亮色图片上会带轻微描边色差。
     */
    const compositeWebglContent = (
      target: CanvasRenderingContext2D,
      source: HTMLCanvasElement,
      bounds: PixelBounds,
      width: number,
      height: number,
      cw: number,
      ch: number
    ): void => {
      if (!scratchContext) return;
      const left = Math.max(0, Math.floor(bounds.left));
      const top = Math.max(0, Math.floor(bounds.top));
      const right = Math.min(width, Math.ceil(bounds.right));
      const bottom = Math.min(height, Math.ceil(bounds.bottom));
      const w = right - left;
      const h = bottom - top;
      if (w <= 0 || h <= 0) return;
      if (scratch.width < w) scratch.width = w;
      if (scratch.height < h) scratch.height = h;
      scratchContext.clearRect(0, 0, w, h);
      try {
        scratchContext.drawImage(source, left, top, w, h, 0, 0, w, h);
      } catch {
        return;
      }
      const image = scratchContext.getImageData(0, 0, w, h);
      const [br, bg, bb] = backgroundRgb();
      const data = image.data;
      if (!(cw > 0) || !(ch > 0)) {
        for (let index = 0; index < data.length; index += 4) {
          data[index + 3] = data[index] === br && data[index + 1] === bg && data[index + 2] === bb ? 0 : 255;
        }
        scratchContext.putImageData(image, 0, 0);
        target.drawImage(scratch, 0, 0, w, h, left, top, w, h);
        return;
      }
      // 逐行找出整格不透明的字符格（显式背景或反显）；普通默认背景行不产生额外逐像素工作。
      const buffer = terminal.buffer.active;
      const reusable = buffer.getNullCell();
      const firstCol = Math.max(0, Math.floor(left / cw));
      const lastCol = Math.min(terminal.cols - 1, Math.floor((right - 1) / cw));
      const columns = Math.max(0, lastCol - firstCol + 1);
      const opaqueCols: number[] = [];
      let cachedRow = -1;
      const loadRow = (row: number): void => {
        if (row === cachedRow) return;
        cachedRow = row;
        opaqueCols.length = 0;
        if (row < 0 || row >= terminal.rows || columns === 0) return;
        const line = buffer.getLine(buffer.viewportY + row);
        if (!line) return;
        for (let col = firstCol; col <= lastCol; col += 1) {
          let cell = line.getCell(col, reusable);
          // 宽字符续格（width=0）没有独立背景，沿用左侧基格的显式背景/反显属性。
          if (cell && cell.getWidth() === 0 && col > 0) {
            const base = line.getCell(col - 1, reusable);
            if (base) cell = base;
          }
          if (cell && (!cell.isBgDefault() || cell.isInverse())) opaqueCols.push(col);
        }
      };
      for (let py = top, offset = 0; py < bottom; py += 1) {
        const row = Math.floor(py / ch);
        const inGrid = row >= 0 && row < terminal.rows && columns > 0;
        if (inGrid) loadRow(row);
        const rowStart = offset;
        // 第一遍：颜色等于当前默认背景的像素先视为透明（默认背景格的留白、行间空隙）。
        for (let px = left; px < right; px += 1, offset += 4) {
          data[offset + 3] = data[offset] === br && data[offset + 1] === bg && data[offset + 2] === bb ? 0 : 255;
        }
        // 第二遍：显式背景/反显字符格按格边界整格恢复不透明；格宽为整数时无逐像素取整开销。
        if (inGrid) {
          for (const col of opaqueCols) {
            const x0 = Math.max(left, Math.ceil(col * cw));
            const x1 = Math.min(right, Math.ceil((col + 1) * cw));
            for (let px = x0; px < x1; px += 1) {
              data[rowStart + (px - left) * 4 + 3] = 255;
            }
          }
        }
      }
      scratchContext.putImageData(image, 0, 0);
      target.drawImage(scratch, 0, 0, w, h, left, top, w, h);
    };
    // 首次绘制前就包装 GlyphRenderer.updateCell，避免第一帧把占位符画成缺字框。
    ensureWebglPlaceholderPatch();
    const nativeWrite = (data: string): Promise<void> => new Promise((resolve) => terminal.write(data, resolve));
    const signature = (cell: IBufferCell | undefined): string =>
      cell
        ? `${cell.getChars()}:${cell.getFgColorMode()}:${cell.getFgColor()}:${cell.getBgColorMode()}:${cell.getBgColor()}`
        : "";
    const releasePlacement = (placement: Placement): void => {
      placementCells -= placement.columns * placement.rows;
      placement.marker?.dispose();
    };
    const removePlacements = (matches: (placement: Placement) => boolean): void => {
      for (let i = placements.length - 1; i >= 0; i -= 1) {
        if (matches(placements[i]!)) releasePlacement(placements.splice(i, 1)[0]!);
      }
    };
    const removeImage = (id: number): void => {
      const old = images.get(id);
      if (old) {
        old.bitmap.close();
        bytes -= old.bytes;
        images.delete(id);
      }
      removePlacements((placement) => placement.id === id);
    };
    const clear = (): void => {
      for (const id of [...images.keys()]) removeImage(id);
      pending = undefined;
    };
    const number = (keys: Record<string, string>, key: string, fallback: number): number => {
      const value = keys[key] === undefined ? fallback : Number(keys[key]);
      if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) throw new Error(`EINVAL:invalid ${key}`);
      return value;
    };
    const respond = (keys: Record<string, string>, message: string): void => {
      const quiet = number(keys, "q", 0);
      if (quiet === 2 || (quiet === 1 && message === "OK")) return;
      reply(`\x1b_Gi=${number(keys, "i", 0)}${keys.p ? `,p=${number(keys, "p", 0)}` : ""};${message}\x1b\\`);
    };
    /** 允许负数的整数键：z 层与相对偏移 H/V 都可以为负。 */
    const signed = (keys: Record<string, string>, key: string, fallback: number): number => {
      const value = keys[key] === undefined ? fallback : Number(keys[key]);
      if (!Number.isSafeInteger(value) || Math.abs(value) > 0xffffffff) throw new Error(`EINVAL:invalid ${key}`);
      return value;
    };
    const geometry = () => {
      const rectangle = screen.getBoundingClientRect();
      return {
        width: Math.ceil(rectangle.width),
        height: Math.ceil(rectangle.height),
        cellWidth: rectangle.width / terminal.cols,
        cellHeight: rectangle.height / terminal.rows,
      };
    };
    const paintTile = (
      target: CanvasRenderingContext2D,
      image: ImageBitmap,
      placement: Placement,
      imageRow: number,
      imageCol: number,
      x: number,
      y: number,
      cw: number,
      ch: number
    ): PixelBounds | undefined => {
      // 放置矩形保留源矩形纵横比，留白由占位字符原背景提供。
      const sourceX = placement.source?.x ?? 0;
      const sourceY = placement.source?.y ?? 0;
      const sourceWidth = placement.source?.width ?? image.width;
      const sourceHeight = placement.source?.height ?? image.height;
      const scale = Math.min((placement.columns * cw) / sourceWidth, (placement.rows * ch) / sourceHeight);
      const imageWidth = sourceWidth * scale;
      const imageHeight = sourceHeight * scale;
      const sx = imageCol * cw;
      const sy = imageRow * ch;
      const width = Math.min(cw, imageWidth - sx);
      const height = Math.min(ch, imageHeight - sy);
      if (width <= 0 || height <= 0) return undefined;
      // 字符像素宽可能为小数，分块直接绘制会在相邻边缘产生透明接缝。
      // 所有图块共用同一像素边界取整规则，避免每块分别产生半透明边。
      const left = Math.round(x * cw),
        top = Math.round(y * ch);
      const right = Math.round(x * cw + width),
        bottom = Math.round(y * ch + height);
      // 9 参数 drawImage：源坐标平移到裁剪矩形内，目标按格像素边界取整避免接缝。
      target.drawImage(
        image,
        sourceX + sx / scale,
        sourceY + sy / scale,
        width / scale,
        height / scale,
        left,
        top,
        right - left,
        bottom - top
      );
      return { left, top, right, bottom };
    };
    /** 沿相对父链解析最终绘制原点；父缺失、成环或超过深度上限时不绘制。 */
    const resolveOrigin = (placement: Placement): { x: number; y: number } | undefined => {
      const viewportY = terminal.buffer.active.viewportY;
      let current = placement;
      let offsetX = 0;
      let offsetY = 0;
      const visited = new Set<string>([`${placement.id}:${placement.placementId}`]);
      while (current.relative) {
        const parent = placements.find(
          (candidate) =>
            !candidate.virtual &&
            candidate.buffer === placement.buffer &&
            candidate.id === current.relative?.imageId &&
            candidate.placementId === current.relative?.placementId
        );
        if (!parent || visited.size >= MAX_RELATIVE_DEPTH) return undefined;
        const key = `${parent.id}:${parent.placementId}`;
        if (visited.has(key)) return undefined;
        visited.add(key);
        // 协议规定相对放置随父放置"被删除或其字符格被覆盖"而作废；
        // 父放置的占位格全部 damaged 即视为已覆盖，子放置不再绘制。
        if (!parent.virtual && parent.damaged.size >= parent.columns * parent.rows) return undefined;
        offsetX += current.relative.dx;
        offsetY += current.relative.dy;
        current = parent;
      }
      return {
        x: current.x + offsetX,
        y: (current.marker?.line ?? current.absoluteY) - viewportY + offsetY,
      };
    };
    const render = (allowWhilePaintPending: boolean): void => {
      if (closed || terminal.modes.synchronizedOutputMode) return;
      // xterm 的新一帧尚未画完时不要用旧 WebGL 画布合成，否则会把旧文字/光标叠在图片上并清掉脏标记。
      if (dirty && paintPending && !allowWhilePaintPending) return;
      const { width, height, cellWidth: cw, cellHeight: ch } = geometry();
      const geometryKey = `${width}x${height}:${cw}x${ch}:${terminal.cols}x${terminal.rows}:${terminal.buffer.active.type}`;
      // 幂等：没有状态变化且几何未变时直接返回，重复的 onRender/refresh/settle 不再触发合成。
      if (!dirty && geometryKey === lastGeometryKey) return;
      dirty = false;
      paintPending = false;
      lastGeometryKey = geometryKey;
      removePlacements((placement) => Boolean(placement.marker?.isDisposed));
      ensureWebglPlaceholderPatch();
      // DOM renderer 的系统字体通常没有私用占位符，缺字字形可能溢出格宽。
      // 仅替换显示层的占位符字素为空格；终端 buffer 保留原编码供定位和滚动。
      // WebGL renderer 不读这些 DOM 文本，由 ensureWebglPlaceholderPatch 在字形栅格化前替换。
      for (const span of terminal.element?.querySelectorAll(".xterm-rows span") ?? []) {
        const text = span.textContent ?? "";
        if (text.includes(placeholder)) span.textContent = text.replace(/\u{10eeee}\p{M}*/gu, " ");
      }
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      context.clearRect(0, 0, width, height);
      if (underlay.width !== width) underlay.width = width;
      if (underlay.height !== height) underlay.height = height;
      underlayContext.clearRect(0, 0, width, height);
      const buffer = terminal.buffer.active;
      const reusable = buffer.getNullCell();
      // 同层内先按 z 升序再按插入序绘制，保证稳定、可预测的遮挡关系。
      const ordered = placements
        .map((placement, index) => ({ placement, index }))
        .sort((a, b) => a.placement.z - b.placement.z || a.index - b.index)
        .map((entry) => entry.placement);
      // 第一遍：先结算本轮所有普通放置的签名，更新 damaged。
      // 必须早于 resolveOrigin()，否则父放置刚被覆写时子放置要等下一次 render 才会隐藏。
      // 相对放置没有独立签名，其作废由父放置的 damaged 承担。
      for (const placement of placements) {
        if (placement.virtual || placement.relative || placement.buffer !== buffer.type) continue;
        if (placement.marker?.isDisposed) continue;
        const originY = (placement.marker?.line ?? placement.absoluteY) - buffer.viewportY;
        for (let row = 0; row < placement.rows; row += 1) {
          const y = originY + row;
          if (y < 0 || y >= terminal.rows) continue;
          const line = buffer.getLine(buffer.viewportY + y);
          for (let col = 0; col < placement.columns; col += 1) {
            const x = placement.x + col;
            if (x < 0 || x >= terminal.cols) continue;
            const key = `${col},${row}`;
            if (signature(line?.getCell(x, reusable)) !== placement.signatures.get(key)) placement.damaged.add(key);
          }
        }
      }
      const visible: { placement: Placement; origin: { x: number; y: number } }[] = [];
      for (const placement of ordered) {
        if (placement.virtual || placement.buffer !== buffer.type || placement.marker?.isDisposed) continue;
        if (!images.get(placement.id)?.bitmap) continue;
        const origin = resolveOrigin(placement);
        if (origin) visible.push({ placement, origin });
      }
      // 先整体绘制负 z 层，再绘制文字之上的放置。
      // DOM renderer 的文字层透明：负 z 图片写入 .xterm-screen 之前的独立底层画布。
      // WebGL renderer 的画布整屏不透明：负 z 图片改画到上层 overlay 画布，随后把 WebGL
      // 当前帧的非背景像素叠回图片之上，等效于“图片在文字之下”。
      const webglCanvas = webgl?.active() ? webgl.canvas() : undefined;
      for (const layer of ["under", "over"] as const) {
        let underBounds: PixelBounds | undefined;
        for (const { placement, origin } of visible) {
          if ((placement.z < 0 ? "under" : "over") !== layer) continue;
          const image = images.get(placement.id)?.bitmap;
          if (!image) continue;
          const target = layer === "under" && !webglCanvas ? underlayContext : context;
          const originY = origin.y;
          for (let row = 0; row < placement.rows; row += 1) {
            const y = originY + row;
            if (y < 0 || y >= terminal.rows) continue;
            for (let col = 0; col < placement.columns; col += 1) {
              const x = origin.x + col;
              if (x < 0 || x >= terminal.cols) continue;
              const key = `${col},${row}`;
              if (placement.damaged.has(key)) continue;
              const painted = paintTile(target, image, placement, row, col, x, y, cw, ch);
              if (!painted || layer !== "under" || !webglCanvas) continue;
              underBounds = underBounds
                ? {
                    left: Math.min(underBounds.left, painted.left),
                    top: Math.min(underBounds.top, painted.top),
                    right: Math.max(underBounds.right, painted.right),
                    bottom: Math.max(underBounds.bottom, painted.bottom),
                  }
                : { ...painted };
            }
          }
        }
        if (layer === "under" && webglCanvas && underBounds) {
          compositeWebglContent(context, webglCanvas, underBounds, width, height, cw, ch);
        }
      }
      // 虚拟放置由屏幕内真实字符格决定。正文覆盖占位符时自然消失，滚动时随格移动。
      for (let y = 0; y < terminal.rows; y += 1) {
        const line = buffer.getLine(buffer.viewportY + y);
        let previous: { id: number; row: number; col: number } | undefined;
        for (let x = 0; x < terminal.cols; x += 1) {
          const cell = line?.getCell(x, reusable);
          const chars = cell?.getChars() ?? "";
          if (!cell || !chars.startsWith(placeholder)) {
            previous = undefined;
            continue;
          }
          const marks = [...chars].slice(1).map((char) => indices.get(char.codePointAt(0)!));
          const low = cell.isFgRGB() || cell.isFgPalette() ? cell.getFgColor() : 0;
          const high = marks[2] ?? (previous ? Math.floor(previous.id / 0x1000000) : 0);
          const id = low + high * 0x1000000;
          const same = previous?.id === id;
          const row = marks[0] ?? (same ? previous!.row : 0);
          const col = marks[1] ?? (same && row === previous!.row ? previous!.col + 1 : 0);
          previous = { id, row, col };
          // 私用占位符是图像位置标记，即使图像被删除也不应显示字体缺字框。
          context.fillStyle = background(cell);
          context.fillRect(x * cw, y * ch, cw, ch);
          const placement = placements.find((p) => p.id === id && p.virtual);
          const image = images.get(id)?.bitmap;
          if (placement && image && row < placement.rows && col < placement.columns) {
            paintTile(context, image, placement, row, col, x, y, cw, ch);
          }
        }
      }
    };
    /** 合并到下一帧刷新：同一帧内多次 markDirty/onScroll/onResize 只触发一次重绘。 */
    const schedule = (): void => {
      if (scheduled || closed) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        render(false);
      });
    };
    const markDirty = (): void => {
      if (closed) return;
      dirty = true;
      schedule();
    };
    const expectPaint = (): void => {
      paintPending = true;
    };
    const place = async (keys: Record<string, string>, id: number): Promise<void> => {
      const image = images.get(id);
      if (!image) throw new Error("ENOENT:image not found");
      const buffer = terminal.buffer.active;
      const virtual = number(keys, "U", 0) === 1;
      const placementId = number(keys, "p", 0);
      const replacing = (p: Placement): boolean =>
        p.id === id && p.placementId === placementId && p.virtual === virtual;
      // 首版虚拟位置不读取 underline-color 私有 API，只支持一个无 placement-id 的虚拟矩形。
      if (virtual && placementId !== 0) throw new Error("ENOTSUP:virtual placement id");
      // 数值列/行定位（X/Y）仍不在本子集内；裁剪、z 层与相对放置按协议解析。
      for (const key of ["X", "Y"]) {
        if (keys[key] !== undefined && Number(keys[key]) !== 0) throw new Error(`ENOTSUP:${key}`);
      }
      const z = signed(keys, "z", 0);
      const parentImageId = keys.P === undefined ? undefined : number(keys, "P", 0);
      const parentPlacementId = keys.Q === undefined ? undefined : number(keys, "Q", 0);
      if ((parentImageId === undefined) !== (parentPlacementId === undefined))
        throw new Error("EINVAL:relative placement");
      const relative: Placement["relative"] =
        parentImageId === undefined || parentPlacementId === undefined
          ? undefined
          : {
              imageId: parentImageId,
              placementId: parentPlacementId,
              dx: signed(keys, "H", 0),
              dy: signed(keys, "V", 0),
            };
      // 相对放置只在同一缓冲区内解析；normal/alternate 的行号体系互不相干。
      const findParent = (imageId: number, pid: number): Placement | undefined =>
        placements.find(
          (candidate) =>
            !candidate.virtual &&
            candidate.buffer === buffer.type &&
            candidate.id === imageId &&
            candidate.placementId === pid
        );
      // 相对放置要求父放置已存在；父链成环或超过深度上限时立即拒绝。
      if (relative) {
        // 替换自身 (i,p) 时 findParent 会命中即将被替换的旧放置；显式拒绝自引用。
        if (relative.imageId === id && relative.placementId === placementId)
          throw new Error("EINVAL:relative placement cycle");
        const parent = findParent(relative.imageId, relative.placementId);
        if (!parent) throw new Error("ENOENT:parent placement not found");
        const chain = new Set<string>([`${id}:${placementId}`]);
        let cursor: Placement | undefined = parent;
        // 旧根放置（无 relative）也必须在检查后才能退出：替换根为指向其子孙时会形成 A→B→A 间接环。
        while (cursor) {
          const key = `${cursor.id}:${cursor.placementId}`;
          if (chain.has(key)) throw new Error("EINVAL:relative placement cycle");
          chain.add(key);
          if (chain.size >= MAX_RELATIVE_DEPTH) throw new Error("EINVAL:relative placement depth");
          if (!cursor.relative) break;
          cursor = findParent(cursor.relative.imageId, cursor.relative.placementId);
          if (!cursor) throw new Error("ENOENT:parent placement not found");
        }
        // 替换父节点会拉长所有引用它的子孙链；每条下游链叠加后也不得超限。
        for (const descendant of placements) {
          if (!descendant.relative || descendant.virtual || descendant.buffer !== buffer.type) continue;
          if (replacing(descendant)) continue;
          const walk = new Set<string>([`${descendant.id}:${descendant.placementId}`]);
          let node: Placement | undefined = descendant;
          while (node?.relative) {
            const next = findParent(node.relative.imageId, node.relative.placementId);
            if (!next) break;
            const key = `${next.id}:${next.placementId}`;
            if (walk.has(key)) break;
            walk.add(key);
            // 走到即将被替换的 (id, placementId) 时，接上新链的长度。
            if (next.id === id && next.placementId === placementId) {
              walk.delete(key);
              // 与 place() 自身的 chain.size >= MAX 判定保持一致。
              if (walk.size + chain.size >= MAX_RELATIVE_DEPTH) throw new Error("EINVAL:relative placement depth");
              break;
            }
            node = next;
          }
        }
      }
      // 源矩形按协议夹紧到图像范围内；原点越界或夹紧后为空视为非法。
      let source: Placement["source"];
      if (["x", "y", "w", "h"].some((key) => keys[key] !== undefined)) {
        const sx = number(keys, "x", 0);
        const sy = number(keys, "y", 0);
        if (sx >= image.bitmap.width || sy >= image.bitmap.height) throw new Error("EINVAL:crop origin");
        // 协议约定 w/h 为 0 表示「到图像末尾」；缺省同样取剩余尺寸。
        const requestedWidth = number(keys, "w", 0);
        const requestedHeight = number(keys, "h", 0);
        const width = Math.min(requestedWidth || image.bitmap.width - sx, image.bitmap.width - sx);
        const height = Math.min(requestedHeight || image.bitmap.height - sy, image.bitmap.height - sy);
        if (width <= 0 || height <= 0) throw new Error("EINVAL:crop size");
        source = { x: sx, y: sy, width, height };
      }
      const { cellWidth: cw, cellHeight: ch } = geometry();
      const columns = number(keys, "c", Math.ceil((source?.width ?? image.bitmap.width) / cw));
      const rows = number(keys, "r", Math.ceil((source?.height ?? image.bitmap.height) / ch));
      if (!columns || !rows || columns > 500 || rows > 250) throw new Error("EINVAL:placement size");
      const replaced = placements.filter(replacing);
      const replacedCells = replaced.reduce((total, p) => total + p.columns * p.rows, 0);
      // 图片像素缓存之外，放置元数据也有独立累计预算；视口之外的声明面积同样计入。
      // 必须在构造任何逐格 Map 前拒绝超额请求，并保留此前有效放置。
      if (placementCells - replacedCells + columns * rows > MAX_PLACEMENT_CELLS)
        throw new Error("ENOSPC:placement cell limit");
      if (placements.length - replaced.length >= MAX_PLACEMENTS) throw new Error("ENOSPC:placement limit");
      const x = buffer.cursorX;
      const absoluteY = buffer.baseY + buffer.cursorY;
      const signatures = new Map<string, string>();
      const reusable = buffer.getNullCell();
      // 相对放置的字符格归属由父放置决定；子放置不登记签名，随父一起作废。
      if (!virtual && !relative) {
        for (let row = 0; row < rows; row += 1) {
          const line = buffer.getLine(absoluteY + row);
          if (!line) continue;
          for (let col = 0; col < Math.min(columns, terminal.cols - x); col += 1) {
            signatures.set(`${col},${row}`, signature(line.getCell(x + col, reusable)));
          }
        }
      }
      const marker = virtual ? undefined : terminal.registerMarker(0);
      removePlacements(replacing);
      placements.push({
        id,
        placementId,
        sequence: placementSequence++,
        columns,
        rows,
        virtual,
        buffer: buffer.type,
        ...(marker ? { marker } : {}),
        absoluteY,
        x,
        ...(source ? { source } : {}),
        z,
        ...(relative ? { relative } : {}),
        signatures,
        damaged: new Set(),
      });
      placementCells += columns * rows;
      if (!virtual && !relative && number(keys, "C", 0) !== 1) {
        // 放置完成后向下移动至图像末行，再停到右侧下一格；超出右缘时由终端处理。
        expectPaint();
        await nativeWrite(`${"\n".repeat(rows - 1)}\x1b[${Math.min(terminal.cols, x + columns + 1)}G`);
      }
    };
    /** 有界 zlib 解压：逐块累加，超过 MAX_PAYLOAD 立即取消并拒绝，免疫 Zip Bomb。 */
    const inflate = async (compressed: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> => {
      if (typeof DecompressionStream === "undefined") throw new Error("ENOTSUP:decompression");
      const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("deflate"));
      const reader = stream.getReader();
      const chunks: Uint8Array<ArrayBuffer>[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > MAX_PAYLOAD) {
            await reader.cancel();
            throw new Error("E2BIG:payload limit");
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      const result = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        result.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return result;
    };
    const decode = async (keys: Record<string, string>, payload: string): Promise<ImageBitmap> => {
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload) || payload.length % 4 !== 0) throw new Error("EINVAL:base64");
      let raw: Uint8Array<ArrayBuffer> = Uint8Array.from(atob(payload), (char) => char.charCodeAt(0));
      // o=z 载荷先有界解压再进入原有的格式校验；解压结果仍受 MAX_PAYLOAD 约束。
      if (keys.o === "z") raw = await inflate(raw);
      const format = number(keys, "f", 32);
      if (format === 100) {
        const signature = [137, 80, 78, 71, 13, 10, 26, 10];
        if (raw.length < 45 || !signature.every((value, index) => raw[index] === value)) throw new Error("EINVAL:PNG");
        const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
        if (view.getUint32(8) !== 13 || String.fromCharCode(...raw.subarray(12, 16)) !== "IHDR")
          throw new Error("EINVAL:PNG header");
        const width = view.getUint32(16);
        const height = view.getUint32(20);
        if (!width || !height || width * height > MAX_PIXELS || width > 4096 || height > 4096)
          throw new Error("E2BIG:pixel limit");
        // 浏览器可能把 APNG 当首帧接受；协议子集明确不支持动画，因此先检查整个容器。
        let offset = 8,
          idat = false,
          ended = false;
        while (offset < raw.length) {
          if (offset + 12 > raw.length) throw new Error("EINVAL:PNG chunk");
          const length = view.getUint32(offset);
          const end = offset + 12 + length;
          if (end > raw.length) throw new Error("EINVAL:PNG chunk length");
          const type = String.fromCharCode(...raw.subarray(offset + 4, offset + 8));
          if (!/^[A-Za-z]{4}$/.test(type)) throw new Error("EINVAL:PNG chunk type");
          if (["acTL", "fcTL", "fdAT"].includes(type)) throw new Error("ENOTSUP:animated PNG");
          if (type === "IHDR" && offset !== 8) throw new Error("EINVAL:duplicate PNG header");
          let crc = 0xffffffff;
          for (let index = offset + 4; index < end - 4; index += 1) {
            crc ^= raw[index]!;
            for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
          }
          if ((crc ^ 0xffffffff) >>> 0 !== view.getUint32(end - 4)) throw new Error("EINVAL:PNG CRC");
          if (type === "IDAT") idat = true;
          if (type === "IEND") {
            if (length !== 0 || end !== raw.length || !idat) throw new Error("EINVAL:PNG end");
            ended = true;
          }
          offset = end;
        }
        if (!ended) throw new Error("EINVAL:PNG missing end");
        return createImageBitmap(new Blob([raw], { type: "image/png" }));
      }
      if (format !== 24 && format !== 32) throw new Error("ENOTSUP:pixel format");
      const width = number(keys, "s", 0),
        height = number(keys, "v", 0);
      if (!width || !height || width * height > MAX_PIXELS || width > 4096 || height > 4096)
        throw new Error("E2BIG:pixel limit");
      const channels = format / 8;
      if (raw.length !== width * height * channels) throw new Error("EINVAL:pixel length");
      const pixels = new Uint8ClampedArray(width * height * 4);
      for (let i = 0; i < width * height; i += 1) {
        pixels.set(raw.subarray(i * channels, i * channels + channels), i * 4);
        if (channels === 3) pixels[i * 4 + 3] = 255;
      }
      return createImageBitmap(new ImageData(pixels, width, height));
    };
    const command = async (data: string): Promise<void> => {
      const separator = data.indexOf(";");
      const header = separator < 0 ? data : data.slice(0, separator);
      const chunk = separator < 0 ? "" : data.slice(separator + 1);
      let keys: Record<string, string> = {};
      try {
        for (const field of header.split(",")) {
          if (!field) continue;
          const match = /^([a-zA-Z])=(-?\d+|[a-zA-Z])$/.exec(field);
          if (!match) throw new Error("EINVAL:control data");
          keys[match[1]!] = match[2]!;
        }
        if (number(keys, "q", 0) > 2) throw new Error("EINVAL:quiet");
        if (pending) {
          pending.payload += chunk;
          if (pending.payload.length > MAX_PAYLOAD) {
            pending = undefined;
            throw new Error("E2BIG:payload limit");
          }
          if (keys.m === "1") return;
          keys = { ...pending.keys, m: "0" };
        } else if (keys.m === "1") {
          pending = { keys, payload: chunk };
          return;
        }
        const payload = pending?.payload ?? chunk;
        pending = undefined;
        const action = keys.a ?? "t";
        const id = number(keys, "i", 0);
        if (action === "d") {
          const target = keys.d ?? "a";
          if (!["a", "A", "i", "I"].includes(target)) throw new Error("ENOTSUP:delete mode");
          if (target.toLowerCase() === "a") {
            if (target === "A") clear();
            else removePlacements(() => true);
          } else if (target === "I") removeImage(id);
          else
            removePlacements(
              (placement) => placement.id === id && (!keys.p || placement.placementId === number(keys, "p", 0))
            );
          markDirty();
          return;
        }
        if (action === "p") {
          await place(keys, id);
          respond(keys, "OK");
          markDirty();
          return;
        }
        if (!["t", "T", "q"].includes(action)) throw new Error("ENOTSUP:action");
        if (keys.t && keys.t !== "d") throw new Error("ENOTSUP:transmission medium");
        // 仅支持 o=z（zlib）；其他压缩方式与自动图像 ID 保持拒绝。
        if (keys.o && keys.o !== "z") throw new Error("ENOTSUP:compression");
        if (keys.I) throw new Error("ENOTSUP:automatic id");
        if (!id) throw new Error("EINVAL:image id");
        const bitmap = await decode(keys, payload);
        if (action === "q") {
          bitmap.close();
          respond(keys, "OK");
          return;
        }
        const size = bitmap.width * bitmap.height * 4;
        // 替换数据保留已有位置；新缓存先逐出最旧图像。
        const old = images.get(id);
        if (old) {
          old.bitmap.close();
          bytes -= old.bytes;
          images.delete(id);
        }
        while (images.size >= 128 || bytes + size > MAX_STORAGE) removeImage(images.keys().next().value!);
        images.set(id, { bitmap, bytes: size });
        bytes += size;
        if (action === "T") await place(keys, id);
        respond(keys, "OK");
      } catch (error) {
        pending = undefined;
        const message = error instanceof Error ? error.message : "EINVAL:image decode";
        try {
          respond(keys, message);
        } catch {
          reply("\x1b_G;EINVAL:control data\x1b\\");
        }
      }
      markDirty();
    };
    const listeners: IDisposable[] = [
      terminal.onRender(() => {
        // xterm 已完成一帧绘制：清除“等待绘制”标记；有真实变化时才合成，强制 refresh 的空绘制不重复合成。
        paintPending = false;
        render(false);
      }),
      terminal.onScroll(() => {
        expectPaint();
        markDirty();
      }),
      terminal.onResize(() => {
        expectPaint();
        markDirty();
      }),
      terminal.buffer.onBufferChange(() => {
        removePlacements((p) => !p.virtual && p.buffer === "alternate");
        expectPaint();
        markDirty();
      }),
      terminal.parser.registerEscHandler({ final: "c" }, () => {
        clear();
        return false;
      }),
      terminal.parser.registerCsiHandler({ final: "J" }, (params) => {
        const value = params[0] ?? 0;
        if (value === 2 || value === 3) removePlacements((p) => !p.virtual && p.buffer === terminal.buffer.active.type);
        return false;
      }),
      terminal.parser.registerCsiHandler({ final: "K" }, (params) => {
        const buffer = terminal.buffer.active;
        const row = buffer.baseY + buffer.cursorY;
        const mode = params[0] ?? 0;
        if (mode !== 0 && mode !== 1 && mode !== 2) return false;
        const first = mode === 0 ? buffer.cursorX : 0;
        const last = mode === 1 ? buffer.cursorX : terminal.cols - 1;
        for (const placement of placements) {
          const start = placement.marker?.line ?? placement.absoluteY;
          if (
            !placement.virtual &&
            !placement.relative &&
            placement.buffer === buffer.type &&
            row >= start &&
            row < start + placement.rows
          ) {
            const from = Math.max(0, first - placement.x);
            const to = Math.min(placement.columns - 1, last - placement.x);
            for (let col = from; col <= to; col += 1) placement.damaged.add(`${col},${row - start}`);
          }
        }
        return false;
      }),
    ];
    return {
      async write(data) {
        if (closed) throw new Error("图片解码器已关闭");
        let text = "";
        const flush = async () => {
          if (text) {
            const next = text;
            text = "";
            // 交给 xterm 的正文会在下一帧绘制；等 onRender 到达后再合成，避免拿旧画布叠新文字。
            expectPaint();
            await nativeWrite(next);
          }
        };
        // 保留跨 write 的 ESC/APC 状态；其他 DCS/OSC 字符串原样交给 xterm。
        for (const char of data) {
          if (mode === "text") {
            if (char === "\x1b") mode = "esc";
            else text += char;
          } else if (mode === "esc") {
            if (char === "\x1b") text += char;
            else if (char === "_") {
              await flush();
              mode = "apc";
              sequence = "";
            } else {
              text += "\x1b" + char;
              if (char === "]" || char === "P" || char === "^") {
                mode = "string";
                stringOsc = char === "]";
              } else mode = "text";
            }
          } else if (mode === "apc" || mode === "apcEsc") {
            if (char === "\x18" || char === "\x1a") {
              sequence = "";
              pending = undefined;
              mode = "text";
              text += char;
            } else if (mode === "apcEsc" && char === "\\") {
              if (sequence.startsWith("G")) await command(sequence.slice(1));
              sequence = "";
              mode = "text";
            } else {
              if (mode === "apcEsc") sequence += "\x1b";
              mode = char === "\x1b" ? "apcEsc" : "apc";
              if (char !== "\x1b") sequence += char;
              if (sequence.length > MAX_PAYLOAD + 4096) {
                pending = undefined;
                // 抛错前复位解析状态，否则后续 write 会被当成仍在 APC 内而全部吞掉。
                sequence = "";
                mode = "text";
                throw new Error("图片控制序列超过 8 MiB 上限");
              }
            }
          } else {
            text += char;
            if (char === "\x18" || char === "\x1a") mode = "text";
            else if (mode === "stringEsc") mode = char === "\\" ? "text" : char === "\x1b" ? "stringEsc" : "string";
            else if (char === "\x1b") mode = "stringEsc";
            else if (stringOsc && char === "\x07") mode = "text";
          }
        }
        await flush();
        markDirty();
      },
      markDirty,
      expectPaint,
      // 外部显式刷新（settle 在等待绘制边界后调用）：即使 xterm 的 onRender 没有到达也强制合成最新状态。
      render: () => render(true),
      usage: () => ({ images: images.size, bytes, placements: placements.length, placementCells }),
      dispose() {
        if (closed) return;
        closed = true;
        for (const listener of listeners) listener.dispose();
        clear();
        canvas.remove();
        underlay.remove();
      },
    };
  };
}
