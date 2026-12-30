import type { Terminal } from "@xterm/xterm";
import type { ImageAddon, IImageAddonOptions } from "@xterm/addon-image";
import type {
  CursorState,
  GlyphMetric,
  MatchStyle,
  Region,
  RenderMetadata,
  VisualRendererKind,
  TerminalGraphicsCapabilities,
  TerminalKeyboardCapabilities,
  TerminalModes,
  TerminalReplies,
  TerminalState,
  TextProbe,
} from "../core/types.js";
import type { KittyRuntime } from "./kitty-runtime.js";
import type { PackedGrid } from "./snapshot-codec.js";

/**
 * `snapshot` 的页面侧返回结构。字符网格以压缩字符串传出，
 * `grid` 未请求时完全不构造，避免为大网格付出无谓的打包成本。
 */
export interface PackedSnapshot {
  frameId: number;
  capturedAt: string;
  cols: number;
  rows: number;
  text: string;
  lines: string[];
  grid?: PackedGrid;
  cursor: CursorState;
  modes: TerminalModes;
  /** 视口上方的回滚行；只有显式请求时才出现。 */
  scrollback?: string[];
  scrollbackTruncated?: boolean;
  render?: Omit<RenderMetadata, "fingerprint">;
}

export interface BrowserRuntime {
  write(data: string): Promise<void>;
  resize(cols: number, rows: number): void;
  settle(): Promise<void>;
  state(): TerminalState;
  hasText(text: string): boolean;
  probeText(text: string, region?: Region, style?: MatchStyle): TextProbe;
  glyphMetrics(texts: string[]): GlyphMetric[];
  paint(): Promise<{ paintMs: number }>;
  size(): { width: number; height: number };
  renderer(): VisualRendererKind;
  renderMetadata(): Omit<RenderMetadata, "fingerprint">;
  /** 截图期间临时隐藏/恢复光标；WebGL 把光标画在 canvas 上，不能靠 DOM 类名隐藏。 */
  setCaptureCursorHidden(hidden: boolean): Promise<void>;
  /** 运行时镜像的当前有效主题色（随 OSC 4/10/11/104/110/111 更新）；用于合成与诊断。 */
  themeColors(): { foreground: string; background: string; palette: string[] };
  /** xterm 已完成绘制的帧数（仅诊断/测试用，观察稳态截图是否触发额外重绘）。 */
  renderCount(): number;
  snapshot(frameId: number, includeGrid: boolean, scrollbackLines: number): PackedSnapshot;
  dispose(): void;
}

interface WebglAddonRuntime {
  _renderer?: {
    _canvas?: HTMLCanvasElement;
    _charAtlas?: {
      _tmpCtx?: CanvasRenderingContext2D;
      _config?: { deviceCellWidth: number; deviceCellHeight: number };
    };
    _rectangleRenderer?: {
      value?: {
        _vertices: { attributes: Float32Array; count: number };
        updateBackgrounds(model: unknown): void;
      };
    };
  };
  activate(terminal: Terminal): void;
  dispose(): void;
  onContextLoss(listener: () => void): unknown;
  onChangeTextureAtlas?(listener: () => void): unknown;
}

interface RuntimeWindow extends Window {
  Terminal: typeof Terminal;
  UnicodeGraphemesAddon: {
    UnicodeGraphemesAddon: new () => { activate(terminal: Terminal): void; dispose(): void };
  };
  ImageAddon: { ImageAddon: new (options: IImageAddonOptions) => ImageAddon };
  /** 仅 Kitty 图形启用时传 `preserveDrawingBuffer=true`，供负 z 图层读回画布像素。 */
  WebglAddon?: { WebglAddon: new (preserveDrawingBuffer?: boolean) => WebglAddonRuntime };
  __tuilensCreateKitty: Window["__tuilensCreateKitty"];
  __tuilens: BrowserRuntime;
  __tuilensData(data: string): Promise<void>;
  /** Node 侧由 exposeFunction 注入：运行时切换渲染后端时通知实际 renderer 变化。 */
  __tuilensRendererChange?(renderer: VisualRendererKind): unknown;
}

export interface RuntimeOptions {
  cols: number;
  rows: number;
  fontFamily: string;
  fontSize: number;
  fontHash?: string;
  renderer: VisualRendererKind;
  scrollback: number;
  /** 启用的图片协议；只有 kitty 需要保留 WebGL 绘制缓冲供负 z 图层读回画布像素。 */
  graphics: Required<TerminalGraphicsCapabilities>;
  replies?: TerminalReplies;
  keyboard?: TerminalKeyboardCapabilities;
  /**
   * 默认调色板；由 Node 侧从共享 `DEFAULT_TERMINAL_THEME` 透传。
   * 本函数被整体序列化注入浏览器，不能直接 import 外部模块变量。
   */
  theme: { foreground: string; background: string; palette: readonly string[] };
}

/** 此函数整体传入浏览器执行，不能引用外部运行时变量或 Node.js API。 */
export async function initializeBrowserRuntime(options: RuntimeOptions): Promise<VisualRendererKind> {
  const host = window as unknown as RuntimeWindow;
  const basePalette = options.theme.palette;
  const palette = [...basePalette];
  const levels = [0, 95, 135, 175, 215, 255];
  const hex = (value: number): string => value.toString(16).padStart(2, "0");
  for (let r = 0; r < 6; r += 1) {
    for (let g = 0; g < 6; g += 1) {
      for (let b = 0; b < 6; b += 1) {
        palette.push(`#${hex(levels[r] ?? 0)}${hex(levels[g] ?? 0)}${hex(levels[b] ?? 0)}`);
      }
    }
  }
  for (let index = 0; index < 24; index += 1) {
    const component = hex(8 + index * 10);
    palette.push(`#${component}${component}${component}`);
  }
  const defaultPalette = [...palette];
  let foreground = options.theme.foreground;
  let background = options.theme.background;
  const terminal = new host.Terminal({
    cols: options.cols,
    rows: options.rows,
    fontFamily: options.fontFamily,
    fontSize: options.fontSize,
    lineHeight: 1,
    letterSpacing: 0,
    customGlyphs: true,
    cursorBlink: false,
    allowProposedApi: true,
    scrollback: options.scrollback,
    convertEol: false,
    drawBoldTextInBrightColors: false,
    minimumContrastRatio: 1,
    theme: {
      foreground,
      background,
      black: basePalette[0]!,
      red: basePalette[1]!,
      green: basePalette[2]!,
      yellow: basePalette[3]!,
      blue: basePalette[4]!,
      magenta: basePalette[5]!,
      cyan: basePalette[6]!,
      white: basePalette[7]!,
      brightBlack: basePalette[8]!,
      brightRed: basePalette[9]!,
      brightGreen: basePalette[10]!,
      brightYellow: basePalette[11]!,
      brightBlue: basePalette[12]!,
      brightMagenta: basePalette[13]!,
      brightCyan: basePalette[14]!,
      brightWhite: basePalette[15]!,
    },
    windowOptions: {
      getCellSizePixels: true,
      getWinSizePixels: true,
      getWinSizeChars: true,
    },
  });
  terminal.loadAddon(new host.UnicodeGraphemesAddon.UnicodeGraphemesAddon());
  terminal.unicode.activeVersion = "15-graphemes";
  const widthListener = host.__tuilensInstallWidths(terminal);
  const container = document.querySelector<HTMLElement>("#terminal");
  if (!container) throw new Error("Terminal container is missing");
  terminal.open(container);
  let rendererKind: VisualRendererKind = "dom";
  let webglAddon: WebglAddonRuntime | undefined;
  let webglCanvas: HTMLCanvasElement | undefined;
  let webglContextListener: { canvas: HTMLCanvasElement; listener: (event: Event) => void } | undefined;
  let imageAddon: ImageAddon | undefined;
  let kittyRuntime: KittyRuntime | undefined;
  /** 是否有需要 xterm 绘制的新状态；仅此时 settle 才强制 refresh 并等待 onRender，避免稳态截图重复全量重绘。 */
  let paintRequested = true;
  const notifyRendererChange = (kind: VisualRendererKind): void => {
    try {
      const result = host.__tuilensRendererChange?.(kind);
      if (result && typeof (result as Promise<unknown>).catch === "function") {
        void (result as Promise<unknown>).catch(() => undefined);
      }
    } catch {
      /* 宿主未注册回调（例如直接调用页面运行时）时忽略。 */
    }
  };
  /**
   * WebGL 上下文丢失后立即回退 DOM（幂等）。xterm 的 WebglRenderer 自己会等 3 秒尝试恢复，
   * 期间 WebGL 画布内容已丢失，截图会得到白底/损坏 PNG 却仍报告 webgl。这里监听真实画布的
   * webglcontextlost 事件，立刻释放 addon 让 xterm 切回 DOM renderer，并通知 Node 侧更新
   * 实际 renderer、按 DOM 几何重设 viewport。onContextLoss 仅作为兜底保留。
   */
  const fallbackToDom = (): void => {
    if (rendererKind !== "webgl") return;
    rendererKind = "dom";
    const addon = webglAddon;
    webglAddon = undefined;
    const attached = webglContextListener;
    webglContextListener = undefined;
    if (attached) {
      try {
        attached.canvas.removeEventListener("webglcontextlost", attached.listener);
      } catch {
        /* 画布可能已被移除。 */
      }
    }
    try {
      // addon.dispose() 会移除 WebGL 画布并让 xterm 重新创建/挂载 DOM renderer。
      addon?.dispose();
    } catch {
      /* 上下文已丢失时释放可能抛错；rendererKind 已切换，后续绘制由 DOM 路径接管。 */
    }
    // DOM renderer 会在下一帧重绘；等它触发 onRender 后再重绘 Kitty 图层并合成。
    paintRequested = true;
    kittyRuntime?.expectPaint();
    kittyRuntime?.markDirty();
    notifyRendererChange("dom");
  };
  if (options.renderer === "webgl" && host.WebglAddon) {
    try {
      // 只有 Kitty 图形（含虚拟占位符与负 z 图层）需要读回 WebGL 画布，才保留绘制缓冲；
      // 普通会话与仅启用 SIXEL/iTerm 的会话保持默认不保留，避免无谓的显存/性能开销。
      // 该条件与下方安装 kittyRuntime 的 `if (kittyGraphics)` 使用同一个 options.graphics.kitty。
      const preserveDrawingBuffer = options.graphics.kitty === true;
      const addon = new host.WebglAddon.WebglAddon(preserveDrawingBuffer);
      webglAddon = addon;
      addon.onContextLoss(() => {
        // 兜底：若真实画布监听未能挂载，xterm 3 秒后触发的 onContextLoss 仍会回退；已回退时为 no-op。
        fallbackToDom();
      });
      terminal.loadAddon(addon);

      // @xterm/addon-webgl 0.19.0 在图集的临时画布上按 1/8 格绘制块字符。奇数格高时
      // ▄ 的上沿落在半像素，▛ 等相邻矩形也会留下混色缝。按设备像素对齐两端，共用同一边界。
      const snapSpan = (start: number, size: number, cellSize: number): [number, number] => {
        const first = Math.round(start);
        const pixels = Math.round(start + size) - first;
        // 窄格的 1/8 可能不足一个像素。▕ 至少留一列前景，互补的 ▉ 至少留一列背景。
        if (pixels === 0 && size > 0) return [Math.floor(start + size / 2), 1];
        if (pixels === cellSize && size < cellSize && cellSize > 1) return [Math.ceil(start), cellSize - 1];
        return [first, pixels];
      };
      const alignBlockEdges = (): void => {
        const atlas = addon._renderer?._charAtlas;
        const context = atlas?._tmpCtx;
        if (!atlas?._config || !(context instanceof CanvasRenderingContext2D) || Object.hasOwn(context, "fillRect")) {
          return;
        }
        const { deviceCellWidth, deviceCellHeight } = atlas._config;
        const fillRect = context.fillRect.bind(context);
        context.fillRect = (x, y, width, height) => {
          // 跳过整张临时画布的清屏和整格填充。
          if (width >= deviceCellWidth && height >= deviceCellHeight) return fillRect(x, y, width, height);
          const [left, pixelWidth] = snapSpan(x, width, deviceCellWidth);
          const [top, pixelHeight] = snapSpan(y, height, deviceCellHeight);
          fillRect(left, top, pixelWidth, pixelHeight);
        };
      };
      alignBlockEdges();
      // 调色板等变化会重建图集，addon 在赋值 _charAtlas 之前发出事件。
      addon.onChangeTextureAtlas?.(() => queueMicrotask(alignBlockEdges));

      // @xterm/addon-webgl 0.19.0 的背景缓冲区上限为每格一个矩形，漏算了第 0 个清屏矩形。
      // 仅在逐格异色铺满屏幕且实际容量不足时扩容，保留清屏矩形并在上传 GPU 前重建背景。
      const rectangles = addon._renderer?._rectangleRenderer?.value;
      if (
        rectangles?._vertices?.attributes instanceof Float32Array &&
        typeof rectangles.updateBackgrounds === "function"
      ) {
        const updateBackgrounds = rectangles.updateBackgrounds.bind(rectangles);
        rectangles.updateBackgrounds = (model) => {
          updateBackgrounds(model);
          const vertices = rectangles._vertices;
          const cells = terminal.cols * terminal.rows;
          const floatsPerRectangle = 8; // 位置、尺寸各 2 个分量，RGBA 4 个分量
          if (vertices.count !== cells + 1 || vertices.attributes.length !== cells * floatsPerRectangle) return;
          const expanded = new Float32Array(vertices.count * floatsPerRectangle);
          expanded.set(vertices.attributes.subarray(0, floatsPerRectangle));
          vertices.attributes = expanded;
          updateBackgrounds(model);
        };
      }
      const candidate =
        addon._renderer?._canvas ??
        container.querySelector<HTMLCanvasElement>(
          ".xterm-screen canvas:not(.xterm-link-layer):not(.tuilens-kitty-layer):not(.xterm-image-layer)"
        ) ??
        undefined;
      webglCanvas = candidate;
      rendererKind = "webgl";
      if (candidate) {
        const listener = (event: Event): void => {
          // 不等待浏览器恢复上下文：立即释放 addon 回到 DOM，消除可截到损坏画布的 3 秒窗口。
          event.preventDefault();
          fallbackToDom();
        };
        candidate.addEventListener("webglcontextlost", listener);
        webglContextListener = { canvas: candidate, listener };
      }
    } catch {
      rendererKind = "dom";
      webglCanvas = undefined;
      const addon = webglAddon;
      webglAddon = undefined;
      try {
        addon?.dispose();
      } catch {
        /* WebGL 上下文创建失败，保留 DOM renderer。 */
      }
    }
  }
  const listeners = [
    widthListener,
    terminal.onData((data) => {
      void host.__tuilensData(data);
    }),
  ];
  let cursorVisible = true;
  let cursorStyle: CursorState["style"] = "block";
  let cursorBlink = false;
  let lastPaintMs: number | undefined;
  let paintSerial = 0;
  let lastPaint: Promise<number> | undefined;
  let mouseEncoding: "legacy" | "sgr" | "sgr-pixels" = "legacy";
  // xterm 的公开 modes 只暴露跟踪范围，编码需镜像已支持的 DECSET/DECRST。
  // 返回 false 让 xterm 继续执行默认处理；1005/1015 在 xterm 6 中不受支持。
  for (const final of ["h", "l"] as const) {
    listeners.push(
      terminal.parser.registerCsiHandler({ prefix: "?", final }, (params) => {
        for (const value of params) {
          if (value === 1006) mouseEncoding = final === "h" ? "sgr" : "legacy";
          if (value === 1016) mouseEncoding = final === "h" ? "sgr-pixels" : "legacy";
          if (value === 25) cursorVisible = final === "h";
          if (value === 12) cursorBlink = final === "h";
        }
        return false;
      })
    );
  }
  listeners.push(
    terminal.parser.registerCsiHandler({ intermediates: " ", final: "q" }, (params) => {
      const raw = params[0];
      const value = Array.isArray(raw) ? raw[0] : raw;
      switch (value) {
        case 0:
        case 1:
          cursorStyle = "block";
          cursorBlink = true;
          break;
        case 2:
          cursorStyle = "block";
          cursorBlink = false;
          break;
        case 3:
          cursorStyle = "underline";
          cursorBlink = true;
          break;
        case 4:
          cursorStyle = "underline";
          cursorBlink = false;
          break;
        case 5:
          cursorStyle = "bar";
          cursorBlink = true;
          break;
        case 6:
          cursorStyle = "bar";
          cursorBlink = false;
          break;
        default:
          break;
      }
      return false;
    })
  );
  listeners.push(
    terminal.parser.registerCsiHandler({ intermediates: "!", final: "p" }, () => {
      // DECSTR 使 xterm 重新显示光标，WebGL 截图需要同步恢复隐藏处理。
      cursorVisible = true;
      return false;
    }),
    terminal.parser.registerEscHandler({ final: "c" }, () => {
      mouseEncoding = "legacy";
      cursorVisible = true;
      cursorStyle = "block";
      cursorBlink = false;
      return false;
    })
  );
  // xterm 6 既不跟踪 Kitty keyboard protocol 也不处理 modifyOtherKeys，
  // 但真实终端会在应用协商后改变按键编码。这里镜像协商状态供输入编码使用；
  // 所有 handler 返回 false，让 xterm 继续按传统规则解析，不影响画面。
  let kittyKeyboard = 0;
  const kittyStack: number[] = [];
  for (const prefix of [">", "=", "<"] as const) {
    listeners.push(
      terminal.parser.registerCsiHandler({ prefix, final: "u" }, (params) => {
        const raw = params[0];
        const value = Array.isArray(raw) ? (raw[0] ?? 0) : (raw ?? 0);
        if (prefix === ">") {
          // CSI > flags u：压栈并启用。
          kittyStack.push(kittyKeyboard);
          kittyKeyboard = value;
        } else if (prefix === "<") {
          // CSI < number u：按数量弹栈，超量视为清空。
          const count = Math.max(1, value);
          for (let index = 0; index < count; index += 1) kittyKeyboard = kittyStack.pop() ?? 0;
        } else {
          // CSI = flags ; mode u：1 覆盖，2 增加，3 移除。
          const mode = Array.isArray(params[1]) ? params[1][0] : (params[1] ?? 1);
          if (mode === 2) kittyKeyboard |= value;
          else if (mode === 3) kittyKeyboard &= ~value;
          else kittyKeyboard = value;
        }
        return false;
      })
    );
  }
  let modifyOtherKeys: number | undefined;
  listeners.push(
    terminal.parser.registerCsiHandler({ prefix: ">", final: "m" }, (params) => {
      const raw = params[0];
      const code = Array.isArray(raw) ? raw[0] : raw;
      if (code !== 4) return false;
      const level = Array.isArray(params[1]) ? params[1][0] : params[1];
      modifyOtherKeys = level === undefined ? 0 : level;
      return false;
    })
  );
  // 查询响应走与用户输入相同的 PTY 回路；仅加载的图片协议才能被检测到。
  /**
   * 与已安装的 `@xterm/xterm 6.0.0` 的 `XParseColor.parseColor` 逐条对齐：
   * - `rgb:<r>/<g>/<b>`：三通道同为 1/2/3/4 位十六进制，按 15/255/4095/65535 归一化后四舍五入到 8 位；
   * - `#RGB`（4 位/通道，nibble 左移 4 位：`#fff` → `#f0f0f0`，不是重复 nibble）、`#RRGGBB`、
   *   `#RRRGGGBBB`（12 位截断高 8 位）、`#RRRRGGGGBBBB`（16 位截断高 8 位）；
   * 大小写不敏感；其它格式（含 `?` 查询、混合位宽、命名色）一律无效。
   * 之前只认 `#RGB/#RRGGBB` 且把 `#RGB` 展开为 `#ffffff`，会让 WebGL 合成继续用旧背景色抠底而吞掉负 z 图片。
   */
  const parseColor = (value: string): string | undefined => {
    if (!value) return undefined;
    let low = value.toLowerCase();
    if (low.startsWith("rgb:")) {
      const parts = low.slice(4).split("/");
      if (parts.length !== 3) return undefined;
      const [r, g, b] = parts as [string, string, string];
      if (r.length < 1 || r.length > 4 || g.length !== r.length || b.length !== r.length) return undefined;
      if (!/^[0-9a-f]+$/.test(r) || !/^[0-9a-f]+$/.test(g) || !/^[0-9a-f]+$/.test(b)) return undefined;
      const base = r.length === 1 ? 15 : r.length === 2 ? 255 : r.length === 3 ? 4095 : 65535;
      const channel = (part: string): string => hex(Math.round((Number.parseInt(part, 16) / base) * 255));
      return `#${channel(r)}${channel(g)}${channel(b)}`;
    }
    if (low.startsWith("#")) {
      low = low.slice(1);
      if (/^[0-9a-f]+$/.test(low) && (low.length === 3 || low.length === 6 || low.length === 9 || low.length === 12)) {
        const adv = low.length / 3;
        let result = "#";
        for (let index = 0; index < 3; index += 1) {
          const c = Number.parseInt(low.slice(adv * index, adv * index + adv), 16);
          const channel = adv === 1 ? c << 4 : adv === 2 ? c : adv === 3 ? c >> 4 : c >> 8;
          result += hex(channel);
        }
        return result;
      }
    }
    return undefined;
  };
  /** 主题色/调色板变化会让 xterm 全量重绘；通知 Kitty 层等 onRender 后重新合成。 */
  const markColorChanged = (): void => {
    paintRequested = true;
    if (!kittyRuntime) return;
    kittyRuntime.expectPaint();
    kittyRuntime.markDirty();
  };
  // public buffer 只保存颜色索引；镜像 OSC 调色板更新，颜色快照才能对应实际渲染。
  listeners.push(
    terminal.parser.registerOscHandler(4, (data) => {
      const parts = data.split(";");
      let changed = false;
      for (let index = 0; index + 1 < parts.length; index += 2) {
        const raw = parts[index]!;
        const spec = parts[index + 1]!;
        // xterm 仅接受纯数字索引（parseInt 后 0–255）；`?` 是查询，不改变调色板。
        if (!/^\d+$/.test(raw)) continue;
        const slot = Number.parseInt(raw, 10);
        if (slot < 0 || slot >= 256 || spec === "?") continue;
        const color = parseColor(spec);
        if (color && palette[slot] !== color) {
          palette[slot] = color;
          changed = true;
        }
      }
      if (changed) markColorChanged();
      return false;
    })
  );
  // OSC 10/11 与 xterm 的 _setOrReportSpecialColor 一样支持 `;` 堆叠多个颜色槽：
  // OSC 10 从前景开始（槽 0 前景、槽 1 背景、槽 2 光标），OSC 11 从背景开始（槽 0 背景、槽 1 光标）。
  listeners.push(
    terminal.parser.registerOscHandler(10, (data) => {
      const slots = data.split(";");
      let changed = false;
      for (let index = 0; index < slots.length && index < 3; index += 1) {
        const slot = slots[index]!;
        if (slot === "?") continue;
        const color = parseColor(slot);
        if (!color) continue;
        if (index === 0 && color !== foreground) {
          foreground = color;
          changed = true;
        } else if (index === 1 && color !== background) {
          background = color;
          changed = true;
        }
      }
      if (changed) markColorChanged();
      return false;
    })
  );
  listeners.push(
    terminal.parser.registerOscHandler(11, (data) => {
      const slot = data.split(";")[0] ?? "";
      if (slot === "?") return false;
      const color = parseColor(slot);
      if (color && color !== background) {
        background = color;
        markColorChanged();
      }
      return false;
    })
  );
  listeners.push(
    terminal.parser.registerOscHandler(104, (data) => {
      let changed = false;
      if (!data) {
        // 无参数：恢复全部 256 个 ANSI 调色板槽到主题默认值。
        for (let slot = 0; slot < defaultPalette.length; slot += 1) {
          if (palette[slot] !== defaultPalette[slot]) {
            palette[slot] = defaultPalette[slot]!;
            changed = true;
          }
        }
      } else {
        // 与 xterm 一致：仅纯数字且 0–255 的槽有效，忽略空段/非数字/越界。
        for (const raw of data.split(";")) {
          if (!/^\d+$/.test(raw)) continue;
          const slot = Number.parseInt(raw, 10);
          if (slot < 0 || slot >= 256 || !defaultPalette[slot]) continue;
          if (palette[slot] !== defaultPalette[slot]) {
            palette[slot] = defaultPalette[slot]!;
            changed = true;
          }
        }
      }
      if (changed) markColorChanged();
      return false;
    })
  );
  listeners.push(
    terminal.parser.registerOscHandler(110, () => {
      if (foreground !== options.theme.foreground) {
        foreground = options.theme.foreground;
        markColorChanged();
      }
      return false;
    })
  );
  listeners.push(
    terminal.parser.registerOscHandler(111, () => {
      if (background !== options.theme.background) {
        background = options.theme.background;
        markColorChanged();
      }
      return false;
    })
  );
  let renderVersion = 0;
  let renderCount = 0;
  const renderWaiters = new Set<() => void>();
  listeners.push(
    terminal.onRender(() => {
      paintRequested = false;
      renderVersion += 1;
      renderCount += 1;
      for (const wake of renderWaiters) wake();
      renderWaiters.clear();
    })
  );
  const nextFrame = (): Promise<void> => new Promise((resolve) => requestAnimationFrame(() => resolve()));
  const waitForRender = (version: number, timeoutMs = 2000): Promise<void> =>
    new Promise((resolve) => {
      if (renderVersion > version) {
        resolve();
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        if (timer !== undefined) clearTimeout(timer);
        renderWaiters.delete(done);
        resolve();
      };
      renderWaiters.add(done);
      timer = setTimeout(done, timeoutMs);
    });
  const settle = async (): Promise<void> => {
    await document.fonts.ready;
    if (paintRequested) {
      // 有真实变化（写入/resize/光标/主题色/回退）才强制刷新并等待 xterm 绘制边界；
      // 稳态截图（无变化）只等两帧合成，不再每次 settle 都全量重绘 WebGL/DOM。
      paintRequested = false;
      const version = renderVersion;
      terminal.refresh(0, terminal.rows - 1);
      await waitForRender(version);
    }
    // write 回调只保证解析完成；两次动画帧让 xterm 已排队的绘制及浏览器合成完成。
    await nextFrame();
    await nextFrame();
    kittyRuntime?.render();
  };
  const nativeWrite = (data: string): Promise<void> => new Promise((resolve) => terminal.write(data, resolve));
  const { sixel, iterm, kitty: kittyGraphics } = options.graphics;
  if (sixel || iterm) {
    imageAddon = new host.ImageAddon.ImageAddon({
      enableSizeReports: true,
      sixelSupport: sixel,
      iipSupport: iterm,
      iipSizeLimit: 8 * 1024 * 1024,
      sixelPaletteLimit: 4096,
      sixelSizeLimit: 8 * 1024 * 1024,
      pixelLimit: 4 * 1024 * 1024,
      storageLimit: 32,
      showPlaceholder: false,
    });
    terminal.loadAddon(imageAddon);
    // 上游解码器异步初始化但没有公开 ready Promise。用公开图像查询做有界预热，
    // 避免启动后的第一张图片在解码器尚未就绪时被无声丢弃。
    if (sixel) {
      const deadline = Date.now() + 5000;
      let ready = false;
      do {
        await nativeWrite('\x1b[H\x1bPq"1;1;1;6#1;2;100;0;0#1~\x1b\\');
        ready = Boolean(imageAddon.getImageAtBufferCell(0, 0));
        if (!ready) await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      } while (!ready && Date.now() < deadline);
      await nativeWrite("\x1bc");
      if (!ready) throw new Error("SIXEL 解码器未能初始化");
    }
    if (iterm) {
      // 插件对损坏 JPEG/GIF 的异步解码拒绝没有恢复路径。公共 OSC hook
      // 在它之前有界预检，失败消费序列，成功才交给插件进行布局与存储。
      listeners.push(
        terminal.parser.registerOscHandler(1337, async (data) => {
          if (!data.startsWith("File=")) return true;
          const colon = data.indexOf(":");
          if (colon < 0) return true;
          try {
            const raw = Uint8Array.from(atob(data.slice(colon + 1)), (character) => character.charCodeAt(0));
            let timer: ReturnType<typeof setTimeout> | undefined;
            let expired = false;
            const decoding = createImageBitmap(new Blob([raw]));
            void decoding.then(
              (bitmap) => {
                if (expired) bitmap.close();
              },
              () => {}
            );
            try {
              const bitmap = await Promise.race([
                decoding,
                new Promise<never>((_, reject) => {
                  timer = setTimeout(() => {
                    expired = true;
                    reject(new Error("image timeout"));
                  }, 2000);
                }),
              ]);
              const valid =
                bitmap.width > 0 &&
                bitmap.height > 0 &&
                bitmap.width <= 4096 &&
                bitmap.height <= 4096 &&
                bitmap.width * bitmap.height < 4 * 1024 * 1024;
              bitmap.close();
              if (!valid) return true;
            } finally {
              clearTimeout(timer);
            }
            return false;
          } catch {
            return true;
          }
        })
      );
    }
  }
  if (kittyGraphics) {
    kittyRuntime = host.__tuilensCreateKitty(
      terminal,
      (data) => {
        void host.__tuilensData(data);
      },
      (cell) => {
        if (cell.isBgRGB()) return `#${cell.getBgColor().toString(16).padStart(6, "0")}`;
        if (cell.isBgPalette()) return palette[cell.getBgColor()] ?? background;
        return background;
      },
      {
        // 回退 DOM 后 active() 立即为 false：负 z 图层改回 .xterm-screen 之前的 DOM 底层画布路径。
        active: () => rendererKind === "webgl",
        canvas: () => (rendererKind === "webgl" ? webglCanvas : undefined),
        backgroundColor: () => background,
      }
    );
  }
  // profile 应答必须最后注册，才能压过 xterm 内置 DA 与 image addon 的 DA1 处理器。
  const firstParam = (params: (number | number[])[]): number => {
    const value = params[0];
    return Array.isArray(value) ? (value[0] ?? 0) : (value ?? 0);
  };
  const respond = (data: string | undefined): void => {
    if (data) void host.__tuilensData(data);
  };
  if (options.replies) {
    listeners.push(
      terminal.parser.registerCsiHandler({ final: "c" }, (params) => {
        if (firstParam(params) === 0) respond(options.replies?.da1);
        return true;
      })
    );
    listeners.push(
      terminal.parser.registerCsiHandler({ prefix: ">", final: "c" }, (params) => {
        if (firstParam(params) === 0) respond(options.replies?.da2);
        return true;
      })
    );
    listeners.push(
      terminal.parser.registerCsiHandler({ prefix: ">", final: "q" }, (params) => {
        if (firstParam(params) === 0) respond(options.replies?.xtversion);
        return true;
      })
    );
  }
  if (options.keyboard?.kitty !== undefined) {
    listeners.push(
      terminal.parser.registerCsiHandler({ prefix: "?", final: "u" }, (params) => {
        if (firstParam(params) === 0) respond(`\x1b[?${options.keyboard?.kitty}u`);
        return true;
      })
    );
  }
  // 输入和性能采样只读取协议状态，不能隐式遍历整个屏幕或等待动画帧。
  const cursorState = (): CursorState => {
    const buffer = terminal.buffer.active;
    return {
      x: buffer.cursorX,
      y: buffer.baseY + buffer.cursorY - buffer.viewportY,
      visible: cursorVisible,
      style: cursorStyle,
      blink: cursorBlink,
    };
  };
  const state = (): TerminalState => ({
    cols: terminal.cols,
    rows: terminal.rows,
    modes: {
      alternateScreen: terminal.buffer.active.type === "alternate",
      bracketedPaste: terminal.modes.bracketedPasteMode,
      applicationCursorKeys: terminal.modes.applicationCursorKeysMode,
      mouseTracking: terminal.modes.mouseTrackingMode,
      mouseEncoding,
      synchronizedOutput: terminal.modes.synchronizedOutputMode,
      ...(kittyKeyboard > 0 || modifyOtherKeys !== undefined
        ? {
            keyboard: {
              ...(kittyKeyboard > 0 ? { kitty: kittyKeyboard } : {}),
              ...(modifyOtherKeys !== undefined ? { modifyOtherKeys } : {}),
            },
          }
        : {}),
    },
    cursor: cursorState(),
  });
  const probeText = (text: string, region?: Region, style?: MatchStyle): TextProbe => {
    const buffer = terminal.buffer.active;
    const reusableCell = buffer.getNullCell();
    const area = region ?? { x: 0, y: 0, width: terminal.cols, height: terminal.rows };
    const matches: TextProbe["matches"] = [];
    let count = 0;
    const hex6 = (value: number): string => value.toString(16).padStart(6, "0");
    const color = (
      cell: ReturnType<NonNullable<ReturnType<typeof buffer.getLine>>["getCell"]>,
      foregroundSide: boolean
    ): string => {
      if (foregroundSide) {
        if (cell?.isFgRGB()) return `#${hex6(cell.getFgColor())}`;
        if (cell?.isFgPalette()) return palette[cell.getFgColor()] ?? foreground;
        return foreground;
      }
      if (cell?.isBgRGB()) return `#${hex6(cell.getBgColor())}`;
      if (cell?.isBgPalette()) return palette[cell.getBgColor()] ?? background;
      return background;
    };
    const matchesStyle = (
      line: NonNullable<ReturnType<typeof buffer.getLine>>,
      start: number,
      end: number
    ): boolean => {
      if (!style) return true;
      for (let x = start; x < end; x += 1) {
        const cell = line.getCell(x, reusableCell);
        if (!cell) return false;
        const fg = color(cell, true);
        const bg = color(cell, false);
        const shownFg = cell.isInverse() ? bg : fg;
        const shownBg = cell.isInverse() ? fg : bg;
        if (style.fg !== undefined && shownFg.toLowerCase() !== style.fg.toLowerCase()) return false;
        if (style.bg !== undefined && shownBg.toLowerCase() !== style.bg.toLowerCase()) return false;
        if (style.bold !== undefined && Boolean(cell.isBold()) !== style.bold) return false;
        if (style.italic !== undefined && Boolean(cell.isItalic()) !== style.italic) return false;
        if (style.underline !== undefined && Boolean(cell.isUnderline()) !== style.underline) return false;
      }
      return true;
    };
    for (let y = area.y; y < area.y + area.height; y += 1) {
      const line = buffer.getLine(buffer.viewportY + y);
      if (!line) continue;
      let content = "";
      const starts: number[] = [];
      const ends: number[] = [];
      for (let x = area.x; x < area.x + area.width; x += 1) {
        const cell = line.getCell(x, reusableCell);
        if (!cell) continue;
        const width = cell.getWidth();
        if (width === 0) continue;
        const value = cell.getChars() || " ";
        if (x + width > area.x + area.width) continue;
        for (let offset = 0; offset < value.length; offset += 1) {
          starts.push(x);
          ends.push(x + Math.max(1, width));
        }
        content += value;
      }
      for (let offset = content.indexOf(text); offset >= 0; offset = content.indexOf(text, offset + 1)) {
        const start = starts[offset];
        const end = ends[offset + text.length - 1];
        if (start === undefined || end === undefined || !matchesStyle(line, start, end)) continue;
        count += 1;
        if (matches.length < 64) {
          matches.push({ text, region: { x: start, y, width: end - start, height: 1 } });
        }
      }
    }
    return { count, matches };
  };
  const glyphMetrics = (texts: string[]): GlyphMetric[] => {
    const context = document.createElement("canvas").getContext("2d");
    if (!context) return [];
    context.font = `${options.fontSize}px ${options.fontFamily}`;
    return texts.map((text) => {
      const metrics = context.measureText(text);
      return {
        text,
        advance: metrics.width,
        ascent: metrics.actualBoundingBoxAscent,
        descent: metrics.actualBoundingBoxDescent,
      };
    });
  };
  let captureCursorHidden = false;
  let captureSavedInactiveStyle: NonNullable<Terminal["options"]["cursorInactiveStyle"]> = "outline";
  let captureRestoreFocus = false;
  /**
   * DOM renderer 的光标由 `.xterm-cursor` 类标记，由 Node 侧摘除类名隐藏；
   * WebGL renderer 把光标直接画进 canvas（块光标还会改写单元格配色），摘类无效。
   * 这里用公开的失焦光标样式 `none` + 临时 blur 让 WebGL 不画光标，截图后恢复原样式与焦点。
   */
  const setCaptureCursorHidden = async (hidden: boolean): Promise<void> => {
    if (hidden) {
      if (captureCursorHidden || rendererKind !== "webgl") return;
      // 应用已通过 DECSET ?25l 隐藏光标：WebGL 画布本来就不画光标，改失焦样式或 blur/focus
      // 只会触发无谓的 xterm 重绘；默认隐藏与 cursor:"show" 都直接保持原样。
      if (!cursorVisible) return;
      captureCursorHidden = true;
      captureRestoreFocus = terminal.element?.contains(document.activeElement) === true;
      captureSavedInactiveStyle = terminal.options.cursorInactiveStyle ?? "outline";
      terminal.options.cursorInactiveStyle = "none";
      terminal.blur();
      // 光标在 WebGL 画布内：失焦重绘后负 z 合成需要重新叠回不含光标的画布内容。
      paintRequested = true;
      kittyRuntime?.expectPaint();
      kittyRuntime?.markDirty();
      // 等 WebGL 按失焦样式重绘完成再截图。
      await settle();
      return;
    }
    if (!captureCursorHidden) return;
    captureCursorHidden = false;
    terminal.options.cursorInactiveStyle = captureSavedInactiveStyle;
    if (captureRestoreFocus) terminal.focus();
    captureRestoreFocus = false;
    if (cursorVisible) {
      paintRequested = true;
      if (rendererKind === "webgl") {
        kittyRuntime?.expectPaint();
        kittyRuntime?.markDirty();
      }
    }
    await settle();
    // DOM renderer 的光标由 .xterm-cursor 类标记：Node 侧摘除/恢复类名后不能再 refresh，
    // 否则 xterm 会重新生成带光标类的节点；此处不做 settle。
  };
  const screenRect = () => {
    const element = container.querySelector<HTMLElement>(".xterm-screen");
    if (!element) throw new Error("Terminal screen is missing");
    return element.getBoundingClientRect();
  };
  const renderMetadata = (): Omit<RenderMetadata, "fingerprint"> => {
    const rectangle = screenRect();
    return {
      renderer: rendererKind,
      fontFamily: options.fontFamily,
      ...(options.fontHash ? { fontHash: options.fontHash } : {}),
      fontSize: options.fontSize,
      cols: terminal.cols,
      rows: terminal.rows,
      cellWidth: Math.round((rectangle.width / terminal.cols) * 100) / 100,
      cellHeight: Math.round((rectangle.height / terminal.rows) * 100) / 100,
      deviceScaleFactor: window.devicePixelRatio,
      ...(lastPaintMs === undefined ? {} : { paintMs: Math.round(lastPaintMs * 100) / 100 }),
    };
  };
  host.__tuilens = {
    write: async (data) => {
      const serial = ++paintSerial;
      const started = performance.now();
      await (kittyRuntime ? kittyRuntime.write(data) : nativeWrite(data));
      paintRequested = true;
      lastPaint = new Promise<number>((resolve) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            const elapsed = performance.now() - started;
            if (serial === paintSerial) lastPaintMs = elapsed;
            resolve(lastPaintMs ?? elapsed);
          })
        )
      );
    },
    resize: (cols, rows) => {
      // 无回滚区时同时缩窄、增高，xterm 重排可能让光标越过末行。先预留一行再裁到目标高度。
      if (options.scrollback === 0 && rows > terminal.rows && cols < terminal.cols) {
        terminal.resize(cols, rows + 1);
      }
      terminal.resize(cols, rows);
      paintRequested = true;
    },
    settle,
    state,
    hasText: (text) => {
      const buffer = terminal.buffer.active;
      for (let y = 0; y < terminal.rows; y += 1) {
        if (
          buffer
            .getLine(buffer.viewportY + y)
            ?.translateToString(false)
            .includes(text)
        )
          return true;
      }
      return false;
    },
    probeText,
    glyphMetrics,
    paint: async () => ({ paintMs: await (lastPaint ?? Promise.resolve(lastPaintMs ?? 0)) }),
    size: () => {
      const rectangle = screenRect();
      return { width: Math.ceil(rectangle.width), height: Math.ceil(rectangle.height) };
    },
    renderer: () => rendererKind,
    renderMetadata,
    setCaptureCursorHidden,
    themeColors: () => ({ foreground, background, palette: [...palette] }),
    renderCount: () => renderCount,
    snapshot: (frameId, includeGrid, scrollbackLines) => {
      const buffer = terminal.buffer.active;
      const reusableCell = buffer.getNullCell();
      const hex6 = (value: number): string => value.toString(16).padStart(6, "0");
      const lines: string[] = [];
      const textRows: string[] = [];
      const styleRows: string[] = [];
      // 回滚区只取视口之上的行；startY 为 0 表示没有可回滚内容。
      const scrollback: string[] | undefined =
        scrollbackLines > 0
          ? (() => {
              const available = Math.max(0, buffer.viewportY);
              const wanted = Math.min(scrollbackLines, available);
              const from = available - wanted;
              const rows: string[] = [];
              for (let y = from; y < from + wanted; y += 1) {
                rows.push(buffer.getLine(y)?.translateToString(true) ?? "");
              }
              return rows;
            })()
          : undefined;
      for (let y = 0; y < terminal.rows; y += 1) {
        const line = buffer.getLine(buffer.viewportY + y);
        lines.push(line?.translateToString(true) ?? "");
        if (!includeGrid) continue;
        // 单行内同时累积文本 token 与样式游程；空/空格/续格合并成游程以减小载荷。
        const tokens: string[] = [];
        const runs: string[] = [];
        let pendingKind = "";
        let pendingCount = 0;
        let runCount = 0;
        let runFg = "";
        let runBg = "";
        let runFlags = -1;
        const flushRun = (): void => {
          if (runCount === 0) return;
          runs.push(`${runCount.toString(36)},${runFg},${runBg},${(runFlags >>> 0).toString(16)};`);
          runCount = 0;
          runFlags = -1;
        };
        for (let x = 0; x < terminal.cols; x += 1) {
          const cell = line?.getCell(x, reusableCell);
          const width = cell?.getWidth() ?? 1;
          const chars = cell?.getChars() ?? "";
          const kind = width === 0 ? "c" : chars === "" ? "e" : chars === " " ? "s" : width === 2 ? "T" : "t";
          if (kind === "t" || kind === "T") {
            if (pendingCount > 0) {
              tokens.push(pendingCount === 1 ? pendingKind : `${pendingKind}${pendingCount.toString(36)}`);
              pendingCount = 0;
            }
            tokens.push(kind + chars);
          } else if (kind === pendingKind) {
            pendingCount += 1;
          } else {
            if (pendingCount > 0) {
              tokens.push(pendingCount === 1 ? pendingKind : `${pendingKind}${pendingCount.toString(36)}`);
            }
            pendingKind = kind;
            pendingCount = 1;
          }
          const fg = cell?.isFgRGB()
            ? hex6(cell.getFgColor())
            : cell?.isFgPalette()
              ? (palette[cell.getFgColor()] ?? foreground).slice(1)
              : foreground.slice(1);
          const bg = cell?.isBgRGB()
            ? hex6(cell.getBgColor())
            : cell?.isBgPalette()
              ? (palette[cell.getBgColor()] ?? background).slice(1)
              : background.slice(1);
          const flags =
            (cell?.isBold() ? 1 : 0) |
            (cell?.isItalic() ? 2 : 0) |
            (cell?.isUnderline() ? 4 : 0) |
            (cell?.isInverse() ? 8 : 0);
          if (fg !== runFg || bg !== runBg || flags !== runFlags) {
            flushRun();
            runFg = fg;
            runBg = bg;
            runFlags = flags;
          }
          runCount += 1;
        }
        if (pendingCount > 0) {
          tokens.push(pendingCount === 1 ? pendingKind : `${pendingKind}${pendingCount.toString(36)}`);
        }
        flushRun();
        textRows.push(tokens.join("\u001f"));
        styleRows.push(runs.join(""));
      }
      const snapshot: PackedSnapshot = {
        frameId,
        capturedAt: new Date().toISOString(),
        cols: terminal.cols,
        rows: terminal.rows,
        text: lines.join("\n"),
        lines,
        cursor: cursorState(),
        modes: state().modes,
        render: renderMetadata(),
      };
      if (includeGrid) snapshot.grid = { text: textRows.join("\n"), style: styleRows.join("\n") };
      if (scrollback) {
        snapshot.scrollback = scrollback;
        // 请求行数超过实际可用时明确标记，避免调用方误以为拿到了完整历史。
        if (scrollback.length < scrollbackLines) snapshot.scrollbackTruncated = true;
      }
      return snapshot;
    },
    dispose: () => {
      if (webglContextListener) {
        try {
          webglContextListener.canvas.removeEventListener("webglcontextlost", webglContextListener.listener);
        } catch {
          /* 画布可能已被移除。 */
        }
        webglContextListener = undefined;
      }
      webglAddon = undefined;
      for (const listener of listeners) listener.dispose();
      kittyRuntime?.dispose();
      imageAddon?.dispose();
      terminal.dispose();
    },
  };
  terminal.focus();
  await settle();
  return rendererKind;
}

declare global {
  interface Window {
    __tuilens: BrowserRuntime;
  }
}
