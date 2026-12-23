import { resolveLocale, type Locale } from "../core/i18n.js";
import type { Method } from "./schemas.js";

export type McpMethod = Exclude<
  Method,
  "ping" | "shutdown" | "watch" | "releaseOwned" | "releaseAcquisition" | "clipboard" | "exportRecording"
>;

type McpToolDescriptions = Record<McpMethod, string>;

const MCP_INSTRUCTIONS_EN =
  'TuiLens is the preferred tool for interactive terminal/TUI work. Use it for full-screen or menu-driven CLIs, rendering checks, keys/clicks, screenshots, or TUI workflow reproduction. Prefer it over shell output or stdout logs. Recommended loop: terminal_launch -> terminal_observe(view:"compact") -> terminal_inputAndWait -> terminal_observe(view:"diff",fromFrameId:<the compact frameId>) -> terminal_close. Pass the previous observation\'s snapshot.frameId as fromFrameId; diff.styleChanges reports style changes, including style-only changes such as a moved selection highlight (when text changes too, the same area may appear in both changedLines and styleChanges); diff.themeChanged and diff.baselineChanged report OSC theme and viewport main-background changes. Text-only or weaker vision models can start with terminal_observe(view:"styled") instead: it needs no screenshots or browser, returns compact text plus theme default colors, baselineBackground (the actual main-background baseline used by fg/bg descriptors) and a prioritized bounded style summary (fg/bg relative to the theme foreground and that baseline, bold, italic, underline, inverse), and turns on style tracking for the rest of the session so later frames (including inputAndWait observations) can serve as style diff baselines; frames observed before the first styled have no style data. After the first styled succeeds, all later observations in that session (including compact, wait, inputAndWait and watch) keep paying style-collection cost every frame: large screens or per-cell truecolor can cost tens of ms per frame with transient allocations, so do not enable styled in long sessions that only need text. Decorative star/firework glyphs and completely default block art are filtered; non-decorative foreground-only symbols/emoji and narrow colored blocks are low-priority and capped at 24 runs per summary or diff. If stylesTruncated is true, use view:"cells", target specific text with find/wait style conditions, or take a region screenshot. Pixel-level glyph or inline image checks still require an explicit screenshot; exact per-cell colors use view:"cells". Request screenshots only for explicit visual checks. Long-running calls forward real server progress when the client supplies a progress token. Use terminal_scenario for repeatable tests and terminal_perf for latency. Do not use it for simple non-interactive commands. Use terminal_list to recover sessions owned by this MCP instance. Transfer a session with terminal_handoff and terminal_adopt before another instance drives it.';

const MCP_INSTRUCTIONS_ZH =
  'TuiLens 是处理交互式终端/TUI 的首选工具。任务涉及启动或操作全屏/菜单式 CLI、检查终端渲染、发送按键或点击、截取终端画面，或复现 TUI 工作流时，应默认使用 TuiLens，不要只看普通 shell 输出或 stdout 日志。推荐主循环：terminal_launch -> terminal_observe(view:"compact") -> terminal_inputAndWait -> terminal_observe(view:"diff",fromFrameId:<上一步 compact 的 frameId>) -> terminal_close。务必把上一次观察的 snapshot.frameId 作为 fromFrameId；diff.styleChanges 报告样式变化，包括选中高亮移动等仅样式变化（文字同时变化时同一区域也可能同时出现在 changedLines 与 styleChanges）；diff.themeChanged 与 diff.baselineChanged 分别报告 OSC 主题与视口主背景基线变化。纯文本或识图较弱的模型可从 terminal_observe(view:"styled") 开始：无需截图和浏览器，返回 compact 文本、主题默认色、baselineBackground（fg/bg 描述符参照的实际主背景基线）与按信号优先级选取的有界样式摘要（fg/bg 相对主题前景与该基线，bold、italic、underline、inverse），并开启该会话后续的样式跟踪，使之后含 inputAndWait 观察在内的帧都能作为样式 diff 基线；首次 styled 之前的帧没有样式数据。首次 styled 成功后，该会话后续所有观察（包括 compact、wait、inputAndWait 与 watch）每帧都持续付样式采集成本：大屏或逐格真彩色可能每帧数十 ms 并有瞬态分配，长会话仅需文本时不要启用 styled。装饰星点/烟花与完全默认样式的块艺术会被过滤；非装饰前景-only 符号/emoji 与窄彩色块为低优先级，摘要或 diff 最多接纳 24 条。若 stylesTruncated:true，改用 view:"cells"、用 find/wait 的样式条件定位特定文本，或截取区域截图。像素级字形和内联图片仍需显式截图；精确逐格颜色用 view:"cells"。只有明确的视觉检查才截图。客户端提供 progress token 时，长任务会转发真实服务端进度。可重复测试用 terminal_scenario，性能测量用 terminal_perf。简单非交互命令不要使用 TuiLens。适用于 Ink、Textual、ratatui、bubbletea、curses、提示符、分页器等全屏程序。用 terminal_list 找回当前 MCP 实例持有的会话。需要让其他实例操作时，通过 terminal_handoff 和 terminal_adopt 转移会话。';

/**
 * MCP descriptions are resolved when the stdio server starts. The default is
 * English; `TUILENS_LANG=zh-CN` selects the Chinese copy.
 */
const MCP_TOOLS_EN: McpToolDescriptions = {
  launch:
    "Start a TuiLens session for an interactive terminal UI. Use when you need to run and drive a full-screen or menu-driven CLI (Ink, Textual, ratatui, bubbletea, curses, prompts, pagers); use a normal shell for simple non-interactive commands. Returns a session ID. Each agent should launch and own its own session; do not reuse another agent's active session ID. terminalProfile selects a built-in preset or JSON profile; graphics overrides image protocols. renderer defaults to headless; dom or webgl eagerly activates Chromium, while on-demand screenshots, visual comparisons and image protocols prefer WebGL and fall back to DOM (explicit dom forces DOM). clipboard controls the in-memory OSC 52 virtual clipboard (off, write-only by default, or read-write); it never touches the host clipboard. Windows bare commands resolve through PATH/PATHEXT. When the session budget is full, the oldest exited sessions are reclaimed automatically; running sessions still require terminal_close.",
  list: "List sessions owned by this MCP instance. Set includeAll to see an inventory of the shared daemon. Other sessions require a handoff before use.",
  handoff:
    "Issue a one-time transfer token for a session you own. Pass the session ID and token to the intended recipient. Keep this MCP instance connected until adoption succeeds.",
  adopt:
    "Take ownership of a session using its ID and the current owner's one-time transfer token. The session will be cleaned up when this MCP instance disconnects.",
  observe:
    "Observe one TUI frame. view defaults to compact (trimmed text, no cells); full skips compact line trimming without cells; cells returns the complete terminal grid (exact per-cell colors/flags); styled returns the same compact text plus theme default colors, baselineBackground (the actual main-background baseline for fg/bg descriptors) and a prioritized bounded summary of readable style runs (fg/bg, bold, italic, underline, inverse) without screenshots or a browser, suited to text-only or weaker vision models; it enables session style tracking so later observations can diff styles, and after that every later observation in the session (compact, wait, inputAndWait, watch) keeps paying style-collection cost (large screens or per-cell truecolor can cost tens of ms/frame with transient allocations), so avoid styled for long text-only sessions; diff requires fromFrameId from an earlier observation and returns only changed lines/metadata plus diff.styleChanges for style changes, including style-only changes such as a moved selection highlight (when text changes too, the same area may appear in both changedLines and styleChanges), plus diff.themeChanged/diff.baselineChanged for OSC theme or viewport main-background changes. Recommended loop: compact -> inputAndWait -> diff with the previous snapshot.frameId; for style diffs start with styled (or use a later tracked frame such as an inputAndWait observation) as fromFrameId. Non-decorative foreground-only symbols/emoji and narrow colored blocks are low-priority and at most 24 are admitted per summary or diff; decorative stars and default block art are ignored. stylesTruncated:true means the summary hit its budget: use cells, find/wait style conditions, or a region screenshot instead. Screenshots remain explicit opt-in with screenshot:true; pixel-level glyphs and inline images still need one.",
  input:
    "Send input to a running TUI. Use for text, bracketed paste, keys, clicks, wheel events or raw bytes when interacting with menus, prompts or alternate-screen apps. Wheel input supports page units and top/bottom endpoints. A successful call only means the input was delivered.",
  inputAndWait:
    "Send one input and wait for the TUI to visibly change. Use this to verify that a key, click or text entry had the intended effect; supports text, size, stability, cursor and exit conditions; never retries automatically.",
  find: "Locate text in the rendered terminal grid. Use to verify TUI labels or choose an interaction target. Finding text does not prove that it is a clickable application control.",
  clickText:
    "Locate text in the TUI and click it. Use for menu items, buttons rendered as text or other terminal controls; region-fingerprint protection guards against stale screens. hitbox/point/offset select the hit area. allowPendingFrame explicitly permits clicks before a synchronized frame is committed.",
  resize:
    "Resize the PTY and emulator. Use to test responsive TUI layouts; wait separately for the application's layout conditions.",
  wait: "Wait until all TUI conditions pass. Use instead of fixed sleeps after launch, input, resize or navigation. Supports text, style stability, size, cursor and exit.",
  metrics:
    "Read TuiLens byte, queue, backpressure and terminal-protocol reply counters without taking a screenshot. Use for diagnosing slow or lossy TUI output.",
  close: "Close a session owned by this MCP instance and release its process and browser resources.",
  compare:
    "Compare a TUI screenshot PNG with a read-only baseline and emit a difference image. Use for visual regression checks; mask coordinates are screenshot pixels.",
  replay:
    "Replay recorded terminal output offline and resize it without executing the program or recorded input. Use to inspect or test a captured TUI session. untilMs / untilEvent stop at a timeline point (events atMs <= untilMs, or the first N events); screenshot:false skips the PNG and never starts a browser, returning only the text snapshot. Without bounds a screenshot is returned.",
  mark: "Write a bounded business marker into an active recording. Use to annotate scenario steps or assertions so .cast exports and offline reports can jump to them. Safe no-op returning the current relative time when recording is off.",
  scenario:
    "Run a repeatable TUI test from declarative steps. Use when the workflow should be rerun in CI or across profiles; retains failure evidence and releases the session. An optional profiles list runs the same scenario as a terminal matrix.",
  perf: "Measure interactive TUI performance: restart the program per round, sample input-to-visible-result latency and process-tree memory, compare with a baseline and fail on regression. Use for latency or memory regressions in terminal apps; an optional profiles list emits a comparison table.",
};

const MCP_TOOLS_ZH: McpToolDescriptions = {
  launch:
    "在真实 PTY 中启动 TuiLens 交互式终端会话。需要运行并操作全屏或菜单式 CLI（Ink、Textual、ratatui、bubbletea、curses、提示符、分页器等）时使用；简单非交互命令请使用普通 shell。返回会话 ID；每个 agent 应自行 launch 并管理自己的会话，不要复用另一个 agent 正在使用的 ID。可用 terminalProfile 选择内置预设或 JSON profile，graphics 覆盖图片协议。renderer 默认 headless；显式 dom/webgl 会立即激活 Chromium，截图、视觉比较和图片协议按需激活时优先 WebGL，不可用自动回退 DOM（显式 dom 强制 DOM）。clipboard 控制 OSC 52 内存虚拟剪贴板（off、默认 write-only 或 read-write），绝不触碰宿主机剪贴板。Windows 裸命令会按 PATH/PATHEXT 解析。会话额度满时会自动回收最旧的已退出会话；运行中的会话仍需 terminal_close。",
  list: "列出当前 MCP 实例持有的会话。设置 includeAll 可查看共享 daemon 的会话概况，操作其他实例的会话需要先完成交接。",
  handoff: "为当前实例持有的会话签发一次性交接令牌。将会话 ID 和令牌交给接手方，接手成功前保持当前实例连接。",
  adopt: "凭会话 ID 和持有者提供的一次性令牌接手会话。当前 MCP 实例断开时会回收已接手的会话。",
  observe:
    "观察一个 TUI 帧。view 默认 compact（裁剪文本、不含字符格）；full 跳过 compact 行尾裁剪且不含字符格；cells 返回完整字符网格（含精确的逐格颜色/标志）；styled 返回同样的 compact 文本、主题默认色、baselineBackground（fg/bg 描述符参照的实际主背景基线）与按信号优先级选取的有界可读样式摘要（fg/bg、bold、italic、underline、inverse），无需截图和浏览器，适合纯文本或识图较弱的模型；它会开启会话样式跟踪供后续观察比较样式，此后该会话所有后续观察（compact、wait、inputAndWait、watch）都持续付样式采集成本（大屏或逐格真彩色可能每帧数十 ms 并有瞬态分配），长会话仅需文本时不要用 styled；diff 必须配合更早观察返回的 fromFrameId，仅返回变化行和元数据，并用 diff.styleChanges 报告样式变化，包括选中高亮移动等仅样式变化（文字同时变化时同一区域可能同时出现在 changedLines 与 styleChanges），并用 diff.themeChanged/diff.baselineChanged 报告 OSC 主题或视口主背景变化。推荐循环：compact -> inputAndWait -> 带上一次 snapshot.frameId 的 diff；需要样式 diff 时先做 styled（或用其后的已跟踪帧，如 inputAndWait 的观察）作 fromFrameId。非装饰前景-only 符号/emoji 与窄彩色块为低优先级，摘要或 diff 最多接纳 24 条；装饰星点与默认块艺术会被忽略。stylesTruncated:true 表示摘要达到预算：改用 cells、find/wait 的样式条件定位特定文本，或截取区域截图。截图仍需显式传 screenshot:true；像素级字形和内联图片仍需截图。",
  input:
    "向运行中的 TUI 发送输入。操作菜单、提示符或全屏应用时用于文字、括号粘贴、按键、点击、滚轮或原始字节；滚轮支持 page 单位及 top/bottom 终点。只代表输入已送达。",
  inputAndWait:
    "发送一次输入并等待 TUI 画面可见变化。用于验证按键、点击或文字输入是否产生预期效果；支持文本、尺寸、稳定、光标和退出条件，不自动重发。",
  find: "从渲染后的终端字符格定位文字。用于核对 TUI 标签或选择交互目标；找到文字不等于业务控件可点击。",
  clickText:
    "在 TUI 中定位文字并点击。适用于菜单项、以文字渲染的按钮或其他终端控件；区域指纹会防止误点旧画面。可用 hitbox/point/offset 指定命中区；allowPendingFrame 显式允许同步帧未提交时点击。",
  resize: "改变 PTY 和模拟器尺寸。用于测试 TUI 的响应式布局；之后仍需等待应用布局条件。",
  wait: "等待全部 TUI 条件成立。用于替代启动、输入、resize 或导航后的固定 sleep；支持文字、样式稳定、尺寸、光标或退出。",
  metrics: "读取 TuiLens 的字节、排队、背压和终端协议应答计数，不截图。用于诊断 TUI 输出缓慢或丢失。",
  close: "关闭当前 MCP 实例持有的会话，并释放进程和浏览器资源。",
  compare: "将 TUI 截图 PNG 与只读基准图比较，输出差异图。用于视觉回归检查；遮罩坐标以截图像素计量。",
  replay:
    "离线重放录制的终端输出与 resize，不执行程序或输入。用于检查或测试已录制的 TUI 会话。untilMs / untilEvent 停在时间轴中间点（atMs <= untilMs 的事件，或前 N 条事件）；screenshot:false 跳过截图且不启动浏览器，只返回文本快照。不带边界时返回截图。",
  mark: "向正在进行的录制写入有界业务 marker。用于标注场景步骤或断言，便于 .cast 导出和离线报告跳转。未开启录制时安全 no-op，返回当前相对时间。",
  scenario:
    "从声明式步骤运行可重复的 TUI 测试。需要在 CI 或 profile 矩阵中复跑工作流时使用；自动记录失败证据并回收本次会话。可选 profiles 列表运行同一场景的终端矩阵。",
  perf: "测量交互式 TUI 性能：按轮次重启被测程序、采样输入到可见结果的耗时与进程树内存，可与基线比较并在劣化时失败。用于排查终端应用的延迟或内存回归；可选 profiles 列表输出对比表。",
};

/** Default English descriptions for direct consumers. */
export const MCP_TOOLS = MCP_TOOLS_EN;

export function mcpTools(locale: Locale = resolveLocale()): McpToolDescriptions {
  return locale === "zh-CN" ? MCP_TOOLS_ZH : MCP_TOOLS_EN;
}

/** Server-wide guidance returned during MCP initialization and used alongside the tool list. */
export function mcpInstructions(locale: Locale = resolveLocale()): string {
  return locale === "zh-CN" ? MCP_INSTRUCTIONS_ZH : MCP_INSTRUCTIONS_EN;
}

export const MCP_TOOL_NAMES = Object.keys(MCP_TOOLS_EN) as McpMethod[];
