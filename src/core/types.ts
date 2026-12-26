/** 公共协议使用从 0 起算的字符格坐标；CSS 像素只用于截图尺寸。 */
export interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * 终端会话实际使用的能力层。headless 是默认的纯 Node 解析核心；
 * 只有需要像素级视觉产物时才升级到 DOM 或 WebGL。
 */
export type RendererKind = "headless" | "dom" | "webgl";

/** 浏览器可视化层可用后端；headless 不属于 VizualRenderer。 */
export type VisualRendererKind = Exclude<RendererKind, "headless">;

export interface TerminalCell {
  x: number;
  y: number;
  text: string;
  width: number;
  fg: string;
  bg: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  inverse: boolean;
}

/** 视口内由 OSC 8 声明的超链接；按行内连续同链接区间合并。 */
export interface TerminalLink {
  uri: string;
  id?: string;
  text: string;
  region: Region;
}

export interface TerminalModes {
  alternateScreen: boolean;
  bracketedPaste: boolean;
  applicationCursorKeys: boolean;
  mouseTracking: string;
  /** 鼠标跟踪模式与编码独立；首版输入仅支持字符格 SGR 编码。 */
  mouseEncoding?: "legacy" | "sgr" | "sgr-pixels";
  /** 同步输出期间，字符缓冲区可能已更新但可见画面尚未提交。 */
  synchronizedOutput?: boolean;
  /**
   * 应用已协商的键盘协议。`kitty` 为 Kitty keyboard protocol 的当前标志位，
   * `modifyOtherKeys` 为 xterm XTMODKEYS 级别（0–2）。未协商时两者都缺省，
   * 输入按传统 xterm 序列编码。
   */
  keyboard?: KeyboardProtocol;
}

export interface KeyboardProtocol {
  kitty?: number;
  modifyOtherKeys?: number;
}

export type CursorStyle = "block" | "underline" | "bar";

export interface CursorState {
  x: number;
  y: number;
  visible: boolean;
  style: CursorStyle;
  blink: boolean;
}

export interface TerminalState {
  cols: number;
  rows: number;
  modes: TerminalModes;
  cursor: CursorState;
}

/** 终端当前默认前景色/背景色；OSC 10/11 修改后反映修改值。 */
export interface StyleTheme {
  foreground: string;
  background: string;
}

/** 只含偏离主题默认值的字段；颜色为实际显示色（反显已折算）。 */
export interface StyleDescriptor {
  fg?: string;
  bg?: string;
  bold?: true;
  italic?: true;
  underline?: true;
  inverse?: true;
}

/** 一段同有效样式的可读文本；width 为显示列数（宽字符占 2 列）。 */
export interface StyleRun extends StyleDescriptor {
  y: number;
  x: number;
  width: number;
  text: string;
}

/** 单格的有效显示样式；fg/bg 已折算反显，inverse 保留语义。 */
export interface CellVisualStyle {
  fg: string;
  bg: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  inverse: boolean;
}

/**
 * 用于样式摘要与样式 diff 的每格有效样式表。外观按数字打包存于固定宽度的 Float64Array，
 * 没有每格字符串或调色板对象；行优先、长度 cols*rows。
 */
export interface StyleGrid {
  cols: number;
  rows: number;
  /**
   * 每格打包的有效显示外观，行优先长度 cols*rows：`((fg24 * 0x1000000 + bg24) * 16 + flags)`。
   * fg24/bg24 为反显折算后的 0xRRGGBB 整数；flags：bold=1、italic=2、underline=4、inverse=8。
   * 最坏值 2^52-1，Number 精确。用 packVisualStyle/unpackVisualStyle 转换。
   */
  packed: Float64Array;
  /** 终端当前默认前景/背景色（含 OSC 10/11 修改），不是 app 自绘的主背景。 */
  theme: StyleTheme;
  /**
   * 视口有效主背景基线（小写 hex）：只对非反显格投票——有可见非空白字形的格计其有效 bg，
   * 空白格仅在有效 bg 距 theme.background 的通道差 < MIN_FILL_CONTRAST 时计入；平票优先主题背景。
   * 摘要描述符以此为背景参照。
   */
  baselineBackground: string;
}

/**
 * 一段有效显示外观发生变化的字符列（按目标字素的 lead/续格对齐）。
 * before/after 都相对基线帧的终端主题；主题变化时 after 给出相对旧主题的实际新有效色。
 * 文字与样式同时变化时可能同时出现在 changedLines 与 styleChanges。
 */
export interface StyleChange {
  y: number;
  x: number;
  width: number;
  text?: string;
  before: StyleDescriptor;
  after: StyleDescriptor;
}

export interface TerminalSnapshot {
  frameId: number;
  capturedAt: string;
  cols: number;
  rows: number;
  text: string;
  lines: string[];
  cells: TerminalCell[][];
  cursor: CursorState;
  modes: TerminalModes;
  /** 仅当引擎采集了有效样式时出现：当前默认前景色/背景色。 */
  theme?: StyleTheme;
  /**
   * 仅当引擎采集了有效样式时出现：视口主背景基线（小写 hex）。摘要的 bg 描述符相对它而不是相对主题背景；
   * 仅 `observe.view:"styled"` 对外返回，compact/full/cells/diff 均剥离。
   */
  baselineBackground?: string;
  /** 有界的可读样式摘要；仅 `observe.view:"styled"` 对外返回。 */
  styles?: StyleRun[];
  stylesTruncated?: boolean;
  /**
   * 视口上方、仍保留在终端回滚区中的行（从旧到新）。
   * 仅在请求了 `scrollback` 时出现；不含字符格。
   */
  scrollback?: string[];
  /** 请求的回滚行多于实际可用时，说明被截断的起始位置。 */
  scrollbackTruncated?: boolean;
  /** 当前绘制环境的可比较元数据；旧引擎可以缺省。 */
  render?: RenderMetadata;
  /** 仅当视口内存在有效 OSC 8 超链接时出现，避免增加普通快照体积。 */
  links?: TerminalLink[];
}

/** 用于诊断字体、网格和绘制后端差异的渲染指纹。 */
export interface RenderMetadata {
  renderer: RendererKind;
  fontFamily: string;
  /** 内嵌字体文件的 SHA-256 前缀；使用系统字体时缺省。 */
  fontHash?: string;
  fontSize: number;
  cols: number;
  rows: number;
  cellWidth: number;
  cellHeight: number;
  deviceScaleFactor: number;
  fingerprint: string;
  /** 最近一次写入到浏览器完成两帧绘制的耗时；无写入时缺省。 */
  paintMs?: number;
}

/** Canvas 级字体度量；同一终端字体应保持一致的圈码字阶。 */
export interface GlyphMetric {
  text: string;
  advance: number;
  ascent: number;
  descent: number;
}

/** 引擎内文本探测结果；matches 可截断，count 始终是区域内真实匹配数。 */
export interface TextProbe {
  count: number;
  matches: TextMatch[];
}

export interface TextMatch {
  text: string;
  region: Region;
  frameId?: number;
  fingerprint?: string;
}

export interface MatchStyle {
  fg?: string;
  bg?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
}

export interface MatchOptions {
  style?: MatchStyle;
  /** unique 拒绝重名匹配；nth 从 0 起算。 */
  selection?: "all" | "unique" | "first" | "last";
  nth?: number;
}

export interface ClickHitbox {
  left?: number;
  right?: number;
  top?: number;
  bottom?: number;
}

export interface ClickTextOptions extends MatchOptions {
  /** 显式读取同步输出尚未提交的字符格；区域指纹保护仍然有效。 */
  allowPendingFrame?: boolean;
  hitbox?: ClickHitbox;
  point?: "center" | "left" | "right" | "top" | "bottom";
  offset?: { x?: number; y?: number };
  button?: "left" | "middle" | "right";
  modifiers?: Modifiers;
  /** 严格 opt-in 的视觉证据；默认全部关闭，不触发浏览器渲染。 */
  evidence?: InteractionEvidenceOptions;
}

/** 交互前后视觉证据开关；默认全部关闭。 */
export interface InteractionEvidenceOptions {
  /** 操作前截图。 */
  before?: boolean;
  /** 操作后截图。 */
  after?: boolean;
  /** 基于操作前画面绘制目标框与落点十字。 */
  annotateTarget?: boolean;
}

/** `clickText` 的点击目标元数据；坐标为 0 起算的字符格。 */
export interface ClickTextTarget {
  text: string;
  /** 文本匹配本身的字符范围。 */
  region: Region;
  /** 实际命中区（含 hitbox 扩展），点击前会用它的区域指纹做保护。 */
  hitbox: Region;
  /** 最终点击的字符格坐标。 */
  point: { x: number; y: number };
}

/** 单张证据截图的元数据。 */
export interface ScreenshotInfo {
  path: string;
  width: number;
  height: number;
  frameId: number;
  region?: Region;
  cursor?: "hidden" | "shown";
}

/** clickText / inputAndWait 返回值中可选的视觉证据。 */
export interface InteractionEvidence {
  beforeScreenshot?: ScreenshotInfo;
  afterScreenshot?: ScreenshotInfo;
  /** 仅 clickText：基于点击前画面叠加目标框与落点十字。 */
  annotatedScreenshot?: ScreenshotInfo;
}

/** `clickText` 的返回值；保留全部 `SessionInfo` 字段，并附带目标框。 */
export interface ClickTextResult extends SessionInfo {
  target: ClickTextTarget;
  evidence?: InteractionEvidence;
}

/**
 * `clickText` 点击已送达、但之后的证据采集（标注或点击后截图）失败时，
 * `TuiLensError.details` 携带的结构。错误本身保留原始失败的 code 与双语消息；
 * 普通非 TuiLensError 失败按 INTERNAL 包装，并在 details.reason 保留原始原因。
 */
export interface ClickTextDeliveryDetails {
  /** 点击已写入 PTY；失败发生在送达之后的证据采集阶段。 */
  accepted: true;
  /** 与成功结果相同的点击目标元数据。 */
  target: ClickTextTarget;
  /** 失败前已完整取得的证据；只请求 after 且尚未取得任何截图时为空对象。 */
  evidence: InteractionEvidence;
  /** 非 TuiLensError 失败包装为 INTERNAL 时保留的原始消息。 */
  reason?: string;
  /** 原始 TuiLensError.details 为数组或标量时保留在此，避免丢失非对象形式的原始详情。 */
  causeDetails?: unknown;
  /**
   * 点击后截图失败后尽力补做标注也失败时的次要原因。
   * 此时错误仍保留点击后截图这一主失败的 code/消息，不会被次要标注错误替换。
   */
  annotationError?: string;
}

export interface InputGuard {
  frameId?: number;
  region?: { bounds: Region; fingerprint: string };
}

export interface TerminalGraphicsCapabilities {
  sixel?: boolean;
  kitty?: boolean;
  iterm?: boolean;
}

export interface TerminalKeyboardCapabilities {
  /** Kitty keyboard protocol 的支持标志位；缺省表示不支持查询。 */
  kitty?: number;
  /** xterm modifyOtherKeys 级别；当前仅作能力声明。 */
  modifyOtherKeys?: number;
}

export interface TerminalCapabilities {
  color?: "none" | "ansi16" | "ansi256" | "truecolor";
  keyboard?: TerminalKeyboardCapabilities;
  mouse?: string[];
  graphics?: TerminalGraphicsCapabilities;
  underlineStyles?: ("single" | "double" | "curly" | "dotted" | "dashed")[];
  synchronizedOutput?: boolean;
  focusEvents?: boolean;
  hyperlink?: boolean;
  unicodeVersion?: string;
  /** 模拟终端保留的回滚行数，同时决定观察时可读取的上限。 */
  scrollback?: number;
}

export interface TerminalReplies {
  da1?: string;
  da2?: string;
  xtversion?: string;
}

/** OSC 52 虚拟剪贴板策略；剪贴板只存在于会话内存，绝不触碰宿主机。 */
export type ClipboardPolicy = "off" | "write-only" | "read-write";

/** 会话级内存剪贴板槽；`truncated` 表示写入被截断，`content`/`selection` 为空表示尚未写入。 */
export interface ClipboardState {
  content: string;
  selection: string;
  updatedAt: string;
  truncated?: boolean;
}

export interface TerminalProfileSource {
  kind: "preset" | "file";
  reference: string;
  path?: string;
}

/** 完全解析后的终端画像；矩阵、引擎和会话信息共享同一份数据。 */
export interface ResolvedTerminalProfile {
  name: string;
  versionRange?: string;
  env: Record<string, string>;
  replies: TerminalReplies;
  capabilities: TerminalCapabilities;
  source: TerminalProfileSource;
}

export interface Modifiers {
  shift?: boolean;
  ctrl?: boolean;
  alt?: boolean;
}

export interface LaunchOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  cols?: number;
  rows?: number;
  colorMode?: "truecolor" | "ansi256" | "none";
  /**
   * 绘制后端；缺省 headless。显式 dom 强制 DOM 并立即激活 VisualRenderer；
   * 显式 webgl 立即尝试 WebGL，不可用时回退 dom。缺省/headless 的按需视觉层
   * 同样优先 WebGL 并自动回退 dom；实际值以 TerminalEngine.renderer 为准。
   */
  renderer?: RendererKind;
  /** 正交的图片协议覆盖。 */
  graphics?: TerminalGraphicsCapabilities;
  /** 内置 preset 键/名称，或 JSON profile 路径。 */
  terminalProfile?: string;
  recording?: { maxBytes?: number };
  protocolReplies?: {
    mode?: "auto" | "forward" | "suppress";
    maxLatencyMs?: number;
  };
  /** OSC 52 虚拟剪贴板策略；缺省 write-only，只在内存中维护，不访问宿主机剪贴板。 */
  clipboard?: ClipboardPolicy;
}

export interface SessionInfo {
  id: string;
  pid: number;
  cols: number;
  rows: number;
  status: "running" | "exited" | "closed";
  exitCode: number | null;
  createdAt: string;
  recordingPath?: string;
  resolvedCommand?: string;
  terminalProfile?: string;
  /** 实际使用的绘制后端；由内置引擎回传，自定义旧引擎可缺省。 */
  renderer?: RendererKind;
  /** 懒加载可视化层时历史输出已超出回放窗口，截图可能与纯文本状态不一致。 */
  visualSyncDegraded?: boolean;
}

export interface Observation {
  session: SessionInfo;
  snapshot: TerminalSnapshot;
  diff?: SnapshotDiff;
  screenshot: null | {
    path: string;
    width: number;
    height: number;
    frameId: number;
    region?: Region;
    cursor?: "hidden" | "shown";
  };
}

export type ObserveView = "compact" | "diff" | "full" | "cells" | "styled";

export interface SnapshotFrame {
  frameId: number;
  cols: number;
  rows: number;
  lines: string[];
  /** Exact column layout for non-ASCII rows when supplied by the engine. */
  lineCells?: ReadonlyMap<number, readonly string[]>;
  /** 引擎采集的有效显示样式表；仅保留在进程内帧历史，不进入输出。 */
  styleGrid?: StyleGrid;
  cursor: CursorState;
  modes: TerminalModes;
}

export interface SnapshotLineChange {
  y: number;
  before: string;
  after: string;
}

export interface SnapshotDiff {
  baseFrameId: number;
  targetFrameId: number;
  unchanged: boolean;
  resized?: boolean;
  cursorChanged?: boolean;
  modesChanged?: boolean;
  changedLines: SnapshotLineChange[];
  changedRegion?: Region;
  /** 仅当基线与目标都带样式表且终端主题变化时出现；即使没有任何可读单元格变化也使 unchanged=false。 */
  themeChanged?: { before: StyleTheme; after: StyleTheme };
  /**
   * 仅当基线与目标都带样式表且视口主背景基线（小写比较）不同时出现。
   * 整屏/app 统一自绘底色的切换即使没有 styleChanges 也会报告，并使 unchanged=false。
   */
  baselineChanged?: { before: string; after: string };
  /**
   * 可读样式变化段：含选中高亮移动等仅样式变化，文字同时变化时也可能与 changedLines 重叠。
   * 过滤装饰动画并按目标字素对齐后，先按 row-major 准入 high（反显/下划线、文本、强调填充、宽彩色块、
   * 带背景高亮的符号），再用剩余名额准入 low（4–5 列彩色块、非强调符号）；最终按 row-major 输出，最多 128 段。
   */
  styleChanges?: StyleChange[];
  /** 有可读变化段（high 或 low）因 128 段预算未被接纳时为 true。 */
  styleChangesTruncated?: true;
  fallbackFull?: boolean;
  omittedSnapshotText?: boolean;
}

export interface ObserveOptions {
  /** Observation payload shape; defaults to compact. */
  view?: ObserveView;
  /** Required when view is "diff"; must reference a retained frame. */
  fromFrameId?: number;
  /** Explicitly capture a PNG. Defaults to false for every view. */
  screenshot?: boolean;
  /** 字符格裁剪，仅影响 PNG；状态仍返回完整 viewport。 */
  region?: Region;
  /** 默认隐藏截图光标，避免块状光标遮挡字符。 */
  cursor?: "hide" | "show";
  /**
   * 同时返回视口上方的回滚行数（1–5000，从旧到新）。
   * 回滚内容只有文本；用于断言已滚出屏幕的历史消息。
   */
  scrollback?: number;
}

export type InputAction =
  /**
   * `delayMs` 为可选逐字延时（0–1000 毫秒整数）；缺省或 0 仍是一次性写入，
   * 大于 0 时按完整字素逐个写入，字素之间等待该时长。
   */
  | { type: "text"; text: string; delayMs?: number }
  | { type: "paste"; text: string }
  | { type: "key"; key: string }
  | { type: "click"; x: number; y: number; button?: "left" | "middle" | "right"; modifiers?: Modifiers }
  | { type: "move"; x: number; y: number; modifiers?: Modifiers }
  | { type: "mouseDown" | "mouseUp"; x: number; y: number; button?: "left" | "middle" | "right"; modifiers?: Modifiers }
  | {
      type: "drag";
      from: { x: number; y: number };
      to: { x: number; y: number };
      steps?: number;
      button?: "left" | "middle" | "right";
      modifiers?: Modifiers;
    }
  | {
      type: "scroll";
      x: number;
      y: number;
      direction: "up" | "down";
      unit?: "line" | "page";
      amount?: number;
      modifiers?: Modifiers;
    }
  | { type: "scroll"; x: number; y: number; to: "top" | "bottom"; modifiers?: Modifiers }
  | { type: "raw"; data: string };

export interface FrameAccessOptions {
  allowPendingFrame?: boolean;
  /**
   * 默认为 true。为 false 时引擎不构造也不传输字符网格，
   * 只返回 text、lines、cursor 与 modes；此类快照不能用于 find 或区域指纹。
   */
  cells?: boolean;
  /**
   * 为 true 时引擎采集视口每个字符格的有效显示样式（含反显折算），写成打包 Float64Array
   * 存入进程内旁路 `snapshotStyleGrid` 并在快照返回 `theme`/`styles` 摘要。
   * 默认 false：不遍历样式、不分配样式表、不产生额外字段。只有 `view:"styled"` 开启的会话级
   * 样式跟踪才会让后续 observe 传入 true。
   */
  styles?: boolean;
  /**
   * 同时返回视口上方的回滚行（1–5000 行，从旧到新）。
   * 只包含文本，不包含字符格；用于断言已经滚出屏幕的历史内容。
   */
  scrollback?: number;
}

export type WaitCondition =
  | { kind: "text"; text: string; region?: Region; absent?: boolean; style?: MatchStyle; count?: number }
  | { kind: "size"; cols: number; rows: number }
  | { kind: "stable"; region?: Region; durationMs?: number }
  | { kind: "exited" }
  | { kind: "cursor"; x?: number; y?: number; visible?: boolean; style?: CursorStyle; blink?: boolean };

export interface WaitOptions {
  conditions: WaitCondition[];
  timeoutMs?: number;
  signal?: AbortSignal;
  afterFrameId?: number;
  /** 服务端进度回调；由 IPC/MCP 适配层设置，SDK 调用方通常不需要。 */
  onProgress?: ProgressReporter;
}

export interface BrowserEngineOptions {
  cols: number;
  rows: number;
  onData: (data: string) => void;
  executablePath?: string;
  fontFamily?: string;
  /** 显式字体文件；会被嵌入页面并优先于 fontFamily。 */
  fontFile?: string;
  fontSize?: number;
  /**
   * 请求的绘制后端；缺省 headless，显式 dom/webgl 表示启动时即激活可视化层
   * （dom 强制 DOM；webgl 不可用回退 dom）。按需视觉层优先 WebGL。
   */
  renderer?: RendererKind;
  graphics?: TerminalGraphicsCapabilities;
  profile?: ResolvedTerminalProfile;
  scrollback?: number;
  /** 可视化层挂载时允许重放的历史输出上限；默认 4 MiB。 */
  maxVisualReplayBytes?: number;
  /** OSC 52 虚拟剪贴板策略；只在内存中维护。 */
  clipboard?: ClipboardPolicy;
}

/** 终端适配器不持有进程；替换引擎无需修改 CLI/MCP 或等待规则。 */
export interface TerminalEngine {
  write(data: string): Promise<void>;
  resize(cols: number, rows: number): Promise<void>;
  /** 内置引擎回传实际绘制后端；自定义引擎可缺省。 */
  renderer?: RendererKind;
  /** 懒加载时发生历史回放截断时为 true。 */
  visualSyncDegraded?: boolean;
  /** 只读取尺寸与模式，不等待绘制，也不遍历或传输字符网格。 */
  state(): Promise<TerminalState>;
  /** 可选快速文本条件：避免等待普通标记时跨进程传输整屏字符格。 */
  hasText?(text: string): Promise<boolean>;
  /** 可选区域文本探测：在引擎内计算文本/样式匹配，避免传输区域外字符格。 */
  probeText?(text: string, region?: Region, style?: MatchStyle): Promise<TextProbe>;
  /** 可选字体度量：用于诊断逐字 fallback 和圈码字阶差异。 */
  glyphMetrics?(texts: string[]): Promise<GlyphMetric[]>;
  /** 等待最近一次写入完成两帧绘制；用于帧级性能采样。 */
  paint?(): Promise<{ paintMs: number }>;
  /** 读取会话级内存虚拟剪贴板；自定义引擎可缺省。 */
  clipboardState?(selection?: string): Promise<ClipboardState>;
  /** 直接写入内存虚拟剪贴板（测试辅助）；自定义引擎可缺省。 */
  setClipboardState?(text: string, selection?: string): Promise<ClipboardState>;
  snapshot(frameId: number, options?: FrameAccessOptions): Promise<TerminalSnapshot>;
  screenshot(
    region?: Region,
    options?: { cursor?: "hide" | "show" }
  ): Promise<{ png: Buffer; width: number; height: number; render?: RenderMetadata }>;
  close(): Promise<void>;
}

export type EngineFactory = (options: BrowserEngineOptions) => Promise<TerminalEngine>;

export interface ManagerOptions {
  artifactDir: string;
  executablePath?: string;
  fontFamily?: string;
  /** 显式字体文件；同一管理器下的会话和回放共享。 */
  fontFile?: string;
  engineFactory?: EngineFactory;
  /** 同时保留的会话（含回放任务）上限，默认 8；满载时优先回收已退出会话。 */
  maxSessions?: number;
  /** 在子进程中加载 node-pty；默认保持进程内 PTY。 */
  ptyWorker?: boolean;
}

export interface WaitResult {
  observation: Observation;
  elapsedMs: number;
}

export interface OperationProgress {
  kind: "scenario" | "perf" | "wait" | "inputAndWait" | "replay";
  profile?: string;
  current: number;
  total: number;
  elapsedMs: number;
}

export type ProgressReporter = (progress: OperationProgress) => void;

export interface InputWaitOptions {
  /** 为空时只等待输入后至少一个新 frameId。 */
  conditions?: WaitCondition[];
  /** 仅限制等待；截图启用时另有独立的最小采集预算。 */
  timeoutMs?: number;
  /** 服务端进度回调；由 IPC/MCP 适配层设置。 */
  onProgress?: ProgressReporter;
  /** 严格 opt-in 的视觉证据；`screenshot: true` 等价于 `evidence.after: true`。 */
  evidence?: InteractionEvidenceOptions;
}

/** `watch` 的事件流模式；默认 `compact` 保持现有 frame/exit 推送。 */
export type WatchMode = "compact" | "events";

export interface WatchEventsOptions {
  /** 默认 compact；events 推送原始输出、输入、resize、marker、exit。 */
  mode?: WatchMode;
  /** events 模式默认 true。 */
  includeOutput?: boolean;
  /** 默认 true；text/paste 默认脱敏。 */
  includeInput?: boolean;
  /** 默认 true。 */
  includeResize?: boolean;
  /** 默认 true。 */
  includeMarkers?: boolean;
  /** 默认 false；开启后每个变化帧额外推送 frame 事件。 */
  includeFrames?: boolean;
  /** 默认 false；显式开启后才在 input 事件中携带 text/paste 明文。 */
  includeInputText?: boolean;
}

export type WatchEvent =
  | { type: "output"; data: string; atMs: number }
  | { type: "input"; action: InputAction; atMs: number }
  | { type: "resize"; cols: number; rows: number; atMs: number }
  | { type: "marker"; name: string; label?: string; data?: Record<string, unknown>; atMs: number }
  | { type: "dropped"; droppedEvents: number; droppedBytes: number; atMs: number }
  | { type: "exit"; code: number; atMs: number };

export interface InputAndWaitResult {
  session: SessionInfo;
  inputFrameId: number;
  cursorBefore: CursorState;
  observation: Observation;
  elapsedMs: number;
  evidence?: InteractionEvidence;
}
