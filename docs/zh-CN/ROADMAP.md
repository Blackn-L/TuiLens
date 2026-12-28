# 后续迭代

[English](../ROADMAP.md) · [简体中文](ROADMAP.md)

当前软件包版本为 **<!-- package-version -->0.7.9**。

首版优先完成可用协议与真实验收。每项迭代应保留现有行为测试和终端真实样本。

## 0.2 已实现

SIXEL/Kitty 内联图片子集、区域截图与视觉比较、拖拽和修饰键、有界录制回放、
声明式场景、样式/唯一/nth 定位，以及帧/区域保护。

0.3 新增 iTerm2 OSC 1337 内联图片和分段传输。

0.4 新增终端应答时延护栏、inputAndWait、点击命中区、光标元数据、截图光标隐藏、
渲染稳定校验和 Windows 裸命令解析。

0.5 新增本地 `doctor` 诊断、daemon 计数与幂等关闭，并继续收口观察和测试接口。

0.7.4 共享有界录制解析器、快照/定位/网格/像素快速路径、GIF 超限回滚，以及
`npm run check` 中的导入边界门禁。

## 0.7.9

后台服务默认空闲 10 分钟后退出，可通过 `TUILENS_DAEMON_IDLE_MS` 调整。运行中的会话和未完成的任务会重置空闲计时。最后一个可视化页面关闭后，Chromium 保留 2 分钟供后续任务复用。删除或替换运行目录会停止后台服务并回收子进程。客户端也可以通过指向同一目录的其他路径关闭服务。

## 0.7.8

WebGL 在奇数格高下绘制 `▄` 时能精确保留前景色和背景色。首次截图时并发提交的输出和尺寸变化会按顺序生效，截图元数据记录生成 PNG 的实际渲染器。观察失败时保留此前的 diff 基线。录制标记与输出保持顺序，长录制回放截图保留早期输出，PNG 和 GIF 导出可以从末尾的静止时段开始。文本导出和报告在截断时保留完整的 Unicode 码点。

## 0.7.7

0.7.7 修复文本原生观察与视觉捕获中的正确性问题。Headless 的 OSC 颜色跟踪与主题快照现在与浏览器运行时一致；样式 diff 在 resize 后仍按完整宽字素报告、并按完整基线行判断填充与块游程；点击后的证据采集失败时保留送达状态与已取得的部分证据；有界 `watch` 正常到期时返回 `timedOut`。WebGL 在背景矩形达到容量上限时也保留全屏逐格背景。

## 0.7.6

`observe.view:"styled"` 在不截图、不启动浏览器的情况下，以有界、按优先级选取的文本摘要呈现颜色、强调、高亮与反显选中态。`diff.styleChanges` 报告可读的样式变化，包括选中高亮移动、仅颜色状态切换与进度条小步更新；全局主题或主背景变化由 `themeChanged`、`baselineChanged` 报告。样式采集按会话 opt-in：只有首次完整成功的 `styled` 观察才为后续帧开启，默认 compact/full/cells/diff 保持旧输出与轻量路径。

截图与视觉层现在在 WebGL 可用时优先使用 WebGL，不可用时回退 DOM；显式 `renderer:"dom"` 保留旧 DOM 渲染，便于复现基准或在无硬件 GPU 的环境中追求吞吐。WebGL 用整格 custom glyphs 绘制块字符与线框，消除 DOM 下 `▄` 进度条的逐格抗锯齿暗缝；同时支持隐藏画布光标的截图、并发截图串行化、上下文丢失后立即回退 DOM 并恢复元数据与视口、与 xterm 对齐的 OSC 颜色解析，以及 Kitty 虚拟占位符与负 `z` 图层。旧的 DOM 视觉/性能基准需要重录或显式使用 `renderer:"dom"`；旧默认 `headless` 录制的回放与导出改为 WebGL 优先。依赖在声明范围内升级，并修复了低危 `hono` 安全公告。

## 0.7.5

文本等待会核实已提交的帧。报告默认隐藏输入正文。导出会保护源录制，取消后清理临时产物。性能比较要求基线中的指标完整且有效。

## 0.7.4

0.7.4 是内部性能优化：回放、导出与报告共用一套有界录制解析器，快照 Diff、`findText`、区域指纹、
压缩网格解码与像素比较增加无分配快速路径。GIF 保留首帧，后续帧超过 `maxBytes` 时回滚到上一完整帧。
`npm run check` 新增分层边界、Playwright 隔离与双语文档配对检查。对外 API 与文件格式不变。

## 0.7.3

0.7.3 新增两项默认关闭的可选能力：`text` 输入接受 `delayMs`（0–1000）按完整字素逐字输入，回显按真实时间落盘；
`tuilens export --format gif --show-clicks` 在每次 `click`/`mouseDown` 时刻的帧上叠加点击落点标记。
详见[协议](PROTOCOL.md#逐字输入)与[录制](RECORDING.md#点击落点标记)。

## 0.7.2

0.7.2 修复录制往返的边界情况：会话退出时若 PTY 未提供数字退出码，`exit` 事件可能缺少 `code`，
导致回放与导出被判为 `INVALID_RECORDING`。录制器现在写入 `-1`，回放、导出与录制报告也会把缺少
`code` 的旧录制按 `-1` 读取。

## 0.7.1

0.7.1 为含图片录制增加区间裁剪与原生 GIF 导出。从 0 之后开始的窗口会先在内部从 t=0 预热重放，
因此之前的文字与 Kitty/SIXEL/iTerm2 图片得以保留。`--format gif` 不依赖 ffmpeg 或 `agg`，
支持变化驱动采样、逐帧调色板、相同帧合并、resize 安全画布，以及 `maxFrames`/`maxBytes` 有界输出。
详见[录制](RECORDING.md#gif)与[图片](IMAGES.md)。

## 0.7.0

0.7.0 新增 OSC 8 超链接追踪、OSC 52 会话级虚拟剪贴板、Kitty `o=z` 压缩传输 / `z` 图层 / 源矩形裁剪 /
相对放置，回放定位 `--at-ms` / `--at-event` / `--no-screenshot`，场景报告的步骤间文本 Diff，
带 `expectLink` / `expectClipboard` 的 `tuilens/testing` 测试夹具，录制 `startedAt` 与有界业务 marker、
asciicast v2 与有界 PNG 序列帧导出，以及带可选交互证据的 `watch` 事件流。
详见[测试夹具](TESTING.md)、[图片](IMAGES.md)、[录制](RECORDING.md)与[证据报告](REPORTING.md)。

## 0.5.x 计划

0.5.1–0.5.5 已落地，0.6.0 完成了架构重设计和证据报告工作，0.6.1 新增 MCP 会话归属和显式交接。0.7.3 新增可选的逐字输入与 GIF 点击落点标记。

### 0.5.0 交付基础（已落地）

- 新增 `doctor`，检查运行时、浏览器、`node-pty`、存储和 daemon。
- `ping` 返回 daemon 运行时长，以及活动会话、启动中和回放计数。
- `shutdown` 支持幂等成功；Windows 处理 `SIGBREAK`，POSIX 处理 `SIGHUP`。
- 陈旧 daemon 元数据只报告，不自动删除。
- CI 覆盖 Windows/Linux 上的 Node.js 22 与 24。

退出条件：Windows 和 Linux 的诊断与生命周期检查通过，不依赖发布链路。

### 0.5.1 Agent 紧凑观察（已落地）

- 增加面向 Agent 的紧凑屏幕视图，包含文本、光标、帧和区域摘要。
- 把区域文本、样式和稳定判断下移到引擎侧。
- 不需要完整字符格时，只返回匹配证据和区域指纹。

退出条件：代表性 read/wait 循环减少传输量，同时保持现有语义。

### 0.5.2 MCP 长任务与 PTY 隔离（已落地）

- 为 wait、scenario 和 perf 增加 MCP 进度与取消覆盖。
- 隔离 PTY worker，缩小原生模块异常和清理问题的影响范围。
- 增加崩溃与恢复测试，验证会话归属和资源回收。

退出条件：长等待可取消；单个 PTY 故障不影响无关会话。

### 0.5.3 跨平台与渲染保真（已落地）

- macOS 以实验性平台进入 CI。
- 增加字体指纹、歧义宽度和缺字探测。
- 用固定样本比较 DOM、WebGL 和终端 profile 的差异。

退出条件：受支持平台有 CI 证据，视觉差异可以解释。

### 0.5.4 性能与实时观察（已落地）

- 在条件满足耗时之外增加帧级 paint 时间。
- 为长时会话增加有界 soak 测试。
- 新增只读 `watch` JSONL 观察；`--control` 提供显式 TTY 接管。

退出条件：在考虑原生引擎重写前，先形成可测量的性能预算。

### 0.5.5 发布工程与质量门禁（已落地）

- 将 `playwright` 替换为 `playwright-core`；稳定依赖使用 SemVer 范围，预发布 `node-pty` 继续精确锁定。
- 从 `package.json` 生成 SDK 版本；发布、GitHub Release 和干净安装烟测由 tag 驱动。
- 增加 Biome lint/格式门禁、覆盖率阈值、定时 soak、依赖漂移归档和 Dependabot。
- 明确浏览器渲染器边界，以及替换为原生/无浏览器引擎前必须满足的证据。

退出条件：tag 构建可复现发布、能从打包 tarball 安装，并通过与 CI 相同的检查。

### 0.6.0 PR-1 零浏览器 TerminalCore（已落地）

- 文本观察、等待、探测与快照默认改用 `@xterm/headless`。
- Chromium/xterm.js 视觉层按需加载，用于显式 DOM/WebGL、图片协议、截图与视觉比较；
  懒加载时重放最多 4 MiB 历史并暴露 `visualSyncDegraded`。
- 移除 `launch.images`、CLI `--images`、旧图片简写映射与过时文档。
- `benchmark:overhead` 对照 `headless`、`dom` 与 `webgl` 的启动和 RSS。

退出条件：纯文本会话不启动 Chromium，懒加载截图与后续更新一致，全部质量门禁通过。

### 0.6.0 PR-2 持久化 IPC v2（已落地）

- 用单一鉴权、多路复用的 NDJSON 长连接替换每次请求短连接。
- 支持按请求 ID 取消、单连接最多 64 个在途请求，并移除客户端 watch 轮询。
- 由服务端有界订阅推送 `frame`、`exit` 与真实的 `scenario`/`perf` 进度事件。
- 短命 CLI 调用复用连接，空闲时 `unref()`，确保进程及时退出。

退出条件：v2 是唯一 IPC 协议，watch 与长任务全部使用服务端事件流，取消或关闭后无残留请求与句柄。

### 0.6.0 PR-3 声明式观察与增量 Diff（已落地）

- 用 `view: compact | full | cells | diff` 替换重叠的观察布尔开关。
- 保留 16 帧轻量快照，仅返回变化行和按宽字符显示列计算的包围盒。
- `fromFrameId` 已淘汰时降级为 compact 全文，截图统一改为显式开启。
- 精确样式分析只在 `view:"cells"` 时读取完整字符格。

退出条件：同一观察契约覆盖 Agent 主循环、显式字符格检查和有界增量 Diff，不再每轮返回整屏。

### 0.6.0 PR-4 Agent 原生 MCP v2（已落地）

- wait、inputAndWait、replay、scenario 和 perf 转发真实 daemon 进度，移除假心跳，并写清
  compact -> inputAndWait -> diff 主循环。
- 新增 `tuilens://` 会话、画面、截图、metrics 和 artifact 资源，读取有界并严格限制 artifact
  路径与符号链接。
- 新增中英文缺陷复现/视觉回归 Prompt，以及面向 Codex、Claude Code、Cursor、Gemini CLI
  和通用 JSON 客户端的 `tuilens mcp-config`。
- 把 npm 安装改为首屏接入路径，补充 pnpm 批准 node-pty 的说明，并把浏览器要求限定在视觉功能。

退出条件：长任务上报真实进度，资源和 Prompt 可被发现，路径穿越被拒绝，客户端无需手写绝对路径。

### 0.6.0 PR-5 Evidence Bundle 与 HTML 报告（已落地）

- 为 scenario、perf 与 recording 增加版本化证据 manifest，并显式登记 artifact role。
- 生成零外部依赖单文件 HTML：时间轴、对比滑块、SVG 图表与矩阵标签页；所有动态内容转义，
  内嵌 JSON 不会闭合 `<script>`。
- 单图内联上限 8 MiB、总计 24 MiB；录制回放文本上限 2 MiB，RSS 时间线最多 512 点。
- 新增 `scenario --html`、`perf --html`、`tuilens report`、SDK 导出与 CI artifact。
- npm 优先文档定稿，包版本升级到 0.6.0。

退出条件：三类证据均可离线渲染，XSS 与预算越界安全降级，CI 归档自包含性能报告。

## 后续

- 扩展有测试覆盖的图片协议语义，不宣称未实现能力。
- 图片解码与像素截图继续使用浏览器路径，同时验证解析/状态等价性。
- 完全无浏览器的视觉后端仍需可复现的像素、字体和图片协议等价证据。
  边界见[架构](ARCHITECTURE.md)。
