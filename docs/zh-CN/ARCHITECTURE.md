# TuiLens 架构与首版契约

[English](../ARCHITECTURE.md) · [简体中文](ARCHITECTURE.md)

TuiLens 提供面向 Agent 的终端运行环境。内置引擎为每个会话在 Node.js 中创建
`HeadlessTerminalCore`，通过 `#ghostty-vt` 从安装包的 `vendor/ghostty-vt/` 目录加载官方
libghostty-vt 1.1.0 WASM。`GhosttyVt` 适配器实现内部 `VtCore` 接口，首次使用时编译模块，
每个终端使用独立的 WASM 实例，独占该终端的 VT 状态。无头核心按序处理输出，为观察、
文本探测与输入守卫提供屏幕、回滚区、光标和模式。Node.js 侧的 `VtProtocol` 跟踪协议扩展，
把 OSC 序列交给无头核心，并按解析后的终端 profile 处理标准应答。

`VisualRenderer` 在 Chromium 中运行 xterm.js（`@xterm/xterm`）与图片插件。launch 显式请求
`dom`/`webgl` 或启用图片协议时立即创建视觉层，否则在首次截图、需要截图的视觉比较、paint
或字形测量时按需创建。浏览器还可提供 Kitty 图形应答和依赖实际绘制的尺寸报告。

首次创建视觉层时，Node 从随包 libghostty-vt 导出每个码位的一个字节：格宽、字素断行类别，以及其后
能否接变体选择符。控制字符与代理项的格宽固定为 1，它们不会进入页面的 PRINT 路径。类别取自
libghostty-vt 自身的字素函数，断行表复现 libghostty-vt 在同一格的码位
之间使用的规则（UAX #29 及其 emoji 定制）。Node 把结果按码位区间缓存后连同断行表传给每个页面。
DOM 和 WebGL 在实时输出与回放时使用同一个 xterm.js Unicode 提供器，页面不再查 xterm 自带的
宽度表。页面在 VT 解析后处理正文，孤立的零宽码位不会推动光标，也不会让补满空格的行多折一行。
能与前一格组合的标记会保留在原格内，跨块写入时同样有效。页面还会保留 xterm.js 解码时丢弃的
U+FEFF，并自行应答 REP（CSI b）：xterm.js 在控制序列之后不重复，且会重复整个字素簇，而 Ghostty
重复的是最后一个开启新格的码位。xterm.js 区分不了 `CSI 1; b` 与 `CSI 1;0 b`，因此末位参数为空的
REP 都会被忽略，而 Ghostty 会重复一次。这段 hook 还会把 xterm.js 与 Ghostty 在光标附近的差异拉齐：
EL1/EL2/ED1/ED2 会取消待换行，RI 只有在滚动区顶行向下滚动时保留它。末行上的 ED1 不再因为 xterm.js
读取光标行之后那一行而失败。DECRC 恢复 Ghostty 保存的视口行，缩行时该行跟随所在的行走。在宽字续格上
执行 ICH 留下的空格只带擦除属性，不带画笔。缩窄后 xterm.js 可能留在末列的半个宽字会被清成默认样式，
主屏与备用屏都处理。缩行时先丢掉光标行下面的空行，再把顶行移进回滚区，与 Ghostty 一致，而不是只要
光标不在最后一行就丢掉末行。页面自己跟踪模式 2027：关闭后只有零宽码位会并入前一格，变体选择符只跟在
扩展象形文字之后。字符串解码器保证待配对的高代理项不会写出 xterm.js 按本次写入定长的解析缓冲区。
插入模式下逐个码位写入，因为宽字在末列折行时 xterm.js
会把新行整体右移，而 Ghostty 不会。Ghostty 在一格内最多保留 65 个码位，xterm.js 不设上限：合并标记
超过这个数量的格在截图页里文本更长，被 Ghostty 因此丢弃的标记还可能让下一个字符在那里另起一格。
一格内不足 65 个码位的输出不受影响。DOM renderer 按字形自身宽度加 letter-spacing 给每格定位，而 Chrome
对复杂文种忽略 letter-spacing，一格内含多个字素簇时又会按簇重复应用，后续各格因此整体错位；hook 改为
把每个 span 固定成它所占格的总宽，字素之后的下一格因此画在 Ghostty 的列上。一格内含多个码位时按整格裁剪
（与 Ghostty 对字素的裁剪一致），超宽字素越出格边的笔画会被截掉。
这段逻辑依赖 xterm.js 6 的内部打印
接口，升级 xterm.js 或 libghostty-vt 时需重跑 `tests/vt-visual-width.test.ts`，该测试会在 hook 可达的
每种字素状态下用真实的 libghostty-vt 终端核对全部可打印码位，并在两种后端下从像素读回实际绘制列。

懒加载视觉层激活时，`selectVisualRenderer` 对缺省、`headless`
与 `webgl` 请求一律优先 WebGL，只有显式 `dom` 强制 DOM。WebGL 对块字符与线框使用整格几何绘制，
避免 DOM renderer 逐字形抗锯齿产生的格间暗缝；WebGL addon 缺失或上下文创建失败时自动回退 DOM。
上下文丢失时，页面运行时监听真实 xterm WebGL 画布上的 `webglcontextlost` 并立即幂等释放 addon
（`addon.onContextLoss` 只作兜底），不会留下“画布已损坏却仍报告 webgl”的数秒窗口；随后通过
exposeFunction 回调通知 Node，引擎的 `renderer` 是实时 getter，Node 按 DOM 字符格几何重新设置
viewport 并等待几何稳定，`screenshot()` 截图前会同步页面实际 renderer 并等待该恢复任务完成。
DOM 同时保留为显式逃生口与回退后端。中途激活时会重放保留的输出和 resize 事件（默认上限 4 MiB，
最多 8192 个事件），等待两帧绘制后按序接收后续输出和尺寸变化。历史截断时浏览器可能缺失早期绘制
状态，引擎会设置 `visualSyncDegraded`。实际 renderer 会随会话、观察和视觉元数据
回传。截图隐藏光标与 Kitty 图片在两种后端下都可用：WebGL 通过临时失焦 `none` 光标样式隐藏光标，
在字形栅格化前抑制 Kitty 占位符缺字框，并把负 z 的 Kitty 放置合成到 WebGL 画布内容之下。
WebGL 占位符抑制依赖已验证的 `@xterm/xterm 6.0.0` / `@xterm/addon-webgl 0.19.0` 私有
`GlyphRenderer.updateCell` 路径，升级任一依赖必须重跑 `tests/images.test.ts` 的虚拟占位符与负 z 回归
（路径失效时补丁会静默跳过）。Kitty 绘制按脏标记逐帧合并，一次状态变化只合成一次；应用已用
`DECSET ?25l` 隐藏光标的稳态截图既不改失焦光标样式/焦点，也不强制 xterm 重绘。光标可见时截图会临时
隐藏并恢复光标（WebGL 通过失焦 `none` 样式），这会为隐藏光标触发必要重绘。公开 `screenshot()` 按引擎
互斥串行，并发 hide/show/region 截图各自遵循自身光标选项。

## 分层

- `src/core/`：公开类型、协议、校验、定位、输入编码和有界文件读取。
- `src/engine/`：无浏览器的 libghostty-vt WASM 核心、按需加载的 xterm.js 视觉层、共享宿主、图片解码与截图。
- `src/profiles/`：内置终端 preset、JSON profile 继承、能力与应答解析。
- `src/session/`：PTY、可选 PTY worker、输出顺序、观察屏障、等待、进程退出和证据。
- `src/recording/`、`src/visual/`、`src/scenario/`：有界录制回放、视觉比较和声明式场景。
- `src/reporting/`：Evidence Manifest、有界 artifact 读取与零依赖单文件 HTML 报告。
- `src/transport/`：持久化本机 IPC v2 与守护进程；一次鉴权、多路复用请求，并由服务端推送 watch/scenario/perf 事件。
- `src/interfaces/`：JSON CLI 与 MCP stdio，调用相同应用服务。
- `src/doctor.ts`：本地诊断运行时、浏览器、PTY、存储和 daemon 状态，不启动 daemon。
- `src/probe.ts`：固定字形渲染探针，输出字体/网格指纹。
- `tests/`：协议、生命周期、原生 PTY 与浏览器验收。
- `scripts/`：基准与维护工具，运行参数显式传入。

## 引擎边界

会话先合并相邻的 PTY 输出块，再按序写入引擎。空闲后收到输出时用 `setImmediate` 调度提交。
连续小块输出时，合批计时器（当前为 2 ms）从本批首块起算，
后续数据不重置计时器。队列繁忙时，到期后仍可继续合并，直到轮到该批执行、达到大小上限或遇到屏障。
输入、resize、文本探测、观察、录制标记和进程退出事件入队前，先将此前收到的输出封批。
每成功处理一批输出，`frameId` 递增一次。
PTY 回调、写入批次与屏幕绘制的边界可能不同。持续积压时，会话定期让出事件循环。

公共边界仍是 `TerminalEngine`；调用方不应依赖 Playwright 内部对象。
参见[性能](PERFORMANCE.md)、[图片](IMAGES.md)和[路线](ROADMAP.md)。

## 关键契约

1. 对外坐标从 0 起算，以字符格计量。宽字符续格保留 width=0，定位不能按 JS 字符串长度计算列。
2. 默认 renderer 是 `headless`；普通 observe/find/wait 不加载 Playwright、不启动 Chromium。
   按需激活视觉层时优先 WebGL（不可用回退 DOM），只有显式 `renderer:"dom"` 强制 DOM。
   `recording export` 遵循同一策略：显式 DOM 录制保持 DOM，`headless`/`webgl` 录制头导出 PNG 帧或 GIF 时请求 WebGL。
3. `HeadlessTerminalCore` 将 WASM 屏幕映射为 `TerminalCell[][]`。视觉层激活后，文字、样式与区域指纹
   仍从同一核心的字符格计算，页面快照只补充绘制后端与字体元数据。
4. 视觉层按序重放有界历史，截断时通过 `visualSyncDegraded` 标记。
5. PTY 输出与用户操作按会话串行处理。观察在队列屏障内读取状态并截图，期间新输出排队。
6. 截图与状态具有相同 frameId；截图前等待终端解析和浏览器绘制完成。不能以“收到字节”代表界面就绪。
7. resize 只表示尺寸已送达；调用方用文本区域、底栏位置或局部稳定条件等待应用完成重排。
8. 输入按实际终端模式编码，滚轮必须携带位置；未启用鼠标时明确报错。
9. 图片默认关闭，按需启用 SIXEL 与文档列出的 Kitty 子集，仅声明已启用能力。
   终端身份由 profile 统一驱动环境、图片、回滚缓冲和 DA1/DA2/XTVERSION/Kitty 应答；
   Windows 使用随包 ConPTY DLL，并在应答进入 PTY 前按 profile 做最终改写。
10. 等待支持组合条件、超时和取消；稳定等待可限定区域，避开持续动画。
11. 默认保存当前观察和操作元数据；原始正文可能包含用户内容，不自动上传或将启动环境写入日志。
12. 会话关闭释放 PTY、监听器、页面与浏览器。正常容量下退出的会话仍允许观察最后画面；
   新启动遇到容量上限时优先回收最旧的已退出会话，运行中的会话不会被自动关闭；显式 close 会立即释放。
13. 运行时文件位于用户数据目录或指定 artifactDir，应用路径通过调用参数传入。
14. 输入仅读取轻量模式。每批输出最多 32K 个 UTF-16 码元。按大小切分时优先选择缓冲数据中的字素边界，
    即使单个字素超限也保留完整代理对。排队超过 8 MiB 时暂停读取 PTY，低于 4 MiB 恢复，超过 16 MiB
    明确失败。metrics 不访问浏览器。
15. 同步输出尚未提交时，引擎返回 FRAME_PENDING；会话在队列外重试，
    确保后续结束序列能被消费，超时与取消有界。
    clickText 可显式读取未提交字符缓冲，仍保留目标区域指纹；截图不放宽此约束。
16. Windows 命名管道、Linux abstract Unix socket 与 macOS 文件 socket 共用私有令牌认证。
    启动失败回收监听端点；macOS 绑定失败后探测并清理崩溃残留，客户端用原子启动锁串行拉起守护进程。
17. CLI/MCP 默认只回传文字与截图信息，完整字符格按需请求；SDK 保留完整数据模型。
18. 回放和会话共享最多八项任务与管理器生命周期；会话满载启动时先回收已退出会话，回放计入同一预算；
    录制截断和不完整状态明确标记。
19. 视觉比较基准只读；场景失败保存有界证据并回收本次进程。
20. 单一文本条件只探测已提交的缓冲区，命中后以紧凑快照核对帧号，帧号改变则重新探测。组合文本条件和 `stable` 读取字符格。
    纯文本等待超时直接返回 `WAIT_TIMEOUT`，不启动 Chromium。已经使用 DOM 或 WebGL 的会话可附带有时限的超时截图。
21. 终端自动应答可按时延策略转发或丢弃；suppress 仅过滤已知应答而非全部输入。
    滚轮支持按页及有界首尾导航，但不虚构跨应用的绝对滚动偏移。
    截图默认隐藏光标，但快照保留可见性、样式和闪烁元数据。
22. 截图前强制刷新并校验字符网格与 PNG 尺寸；resize 后等待画布几何连续稳定。
23. inputAndWait 发送一次输入后等待可观测条件，不自动重发；超时保留已接收证据。
24. `doctor` 只做本地诊断，不启动 daemon；`ping` 返回运行时长和活动会话计数；
    没有 daemon 时 `shutdown` 幂等成功。daemon 每 2 秒检查运行目录，目录被删除或替换时关闭所有会话并退出。
    运行中的会话、在途请求、启动任务和离线任务都会重置空闲计时。空闲连接和已退出会话不会延长
    默认 10 分钟的空闲期（`TUILENS_DAEMON_IDLE_MS`）。每个可视化会话持有独立页面，最后一个页面释放后
    共享的 Chromium 保留 2 分钟。期间新页面会取消回收，回收完成后新页面会按需启动 Chromium。
25. `observe` 默认 `view:"compact"`；`full` 不裁剪文本但不含字符格，`cells` 返回完整字符格。
    样式跟踪按会话按需开启，且只有调用方确实收到完整成功的 `view:"styled"` observation（snapshot、region 校验、可选
    截图/落盘与取消检查全部通过）才提交。每次 observe 尝试有独立 `AbortController` 与调用方/关闭信号合并；controlled
    等待失败、超时或调用方取消时立即 abort，pending 在截图/`writeFile` 等 await 后及提交 `styleTracking` 前再次检查，
    因此引擎报错、非法 region、截图抛错、落盘窗口取消/超时与 `FRAME_PENDING` 重试都不会提前开启。首次成功 `styled` 之前
    `compact`/`full`/`cells`/`diff` 不向引擎请求样式摘要。成功后该会话所有后续观察（含
    `compact`、`wait`/`inputAndWait` 内部观察与 `watch` 帧）每帧都采集并保留样式表，开销取决于屏幕大小和样式复杂度。
    `styled` 由 headless 核心返回 compact 文本、当前终端主题默认色（含 OSC 10/11 修改）、`baselineBackground` 与按
    信号优先级选取的有界可读样式摘要，无需截图，零浏览器。主背景基线投票只计非反显格：可见非空白字形格计其有效 bg，
    空白格仅在距 `theme.background` 通道差 < `MIN_FILL_CONTRAST`(24) 时计票；主题背景平票优先，否则取最先达到最大
    票数的颜色，无票回退主题背景。无头核心解析 RGB、调色板和默认色，将反显计入有效前景与背景，
    用 `Float64Array` 保存每格的外观编码。摘要逐行合并相邻同编码的格子，结合格宽和文本识别可读游程。
    每格一个打包整数 `((fg24*0x1000000+bg24)*16+flags)`（8 字节/格，500×250 单帧约 0.95 MiB，16 帧约
    15.3 MiB）。共享分类过滤彩色线框/盲文、实心块、单格彩色非实心 `█`、装饰 ASCII 与显式星点/烟花 denylist
    `DECORATIVE_SYMBOLS`（`✦ ✧ ✩ ✪ … ✨ ⭐ 🌟 💫 💥` 等，非反显/下划线时无论着色/bold/bg 均静默）。`WORDLIKE` 只匹配
    字母/数字，emoji-only 走 symbol；完全默认样式的块艺术（fg=themeFg、bg=baseline、无 bold/italic）丢弃，显式着色或
    强调的非实心块 width>=4 才保留（块固定 4–5 列 30、>=6 列 85）；非装饰 symbol-only（`● ○ ✓ ✗ ❯ → 🚀 ✅` 等）
    仅前景色保留为 symbol 35，bgDiff/bold/italic 分别 90/80/60，无样式 priority0。强调填充必须非实心 `fg!==bg`。
    评分：反显100、下划线95、bgDiff90、强调填充/宽彩色块85、加粗80（含 symbol）、斜体60（含 symbol）、仅前景
    text 按色度 vivid55/muted45、低信号 symbol35/窄块30；每帧 `finish` 对低信号（kind=symbol 或 block 且 priority<=35）
    最多接纳 `MAX_LOW_SIGNAL_RUNS`=24 条，超出跳过并截断；高优先级 text/选中/bold/italic/bg 符号与宽块不受限。`diff` 与
    16 帧有界轻量缓存之一比较：可读 span 按目标字素对齐，`text` 同样只裁 ASCII 空格；纯空白非实心强调填充按所在帧完整
    连续填充宽度判定（增长/收缩/平移仍报告实际变化列），`fg===bg` 实心渐变空格静默。块元素按完整连续块字形游程（同该侧
    有效外观）分档：第四参 `baseGlyphs` 由 `diffSnapshots` 从基线帧 `lineCells`（复制补空格到 cols）、纯 ASCII 行回退或
    非 ASCII 未知行 undefined 构造，目标行来自 targetCells；同字形亮/暗进度 8→9 与空格未填充进度增长/收缩/消失只报告
    实际变化列，而每格不同真彩 `█` 每列宽 1 仍静默。准入分两档：先 row-major 接纳 high（反显/下划线、text、强调填充、
    完整游程>=6 的宽彩色块、带背景高亮符号）至 128，再补 low（窄块、非强调符号）且最多
    `min(剩余名额, MAX_LOW_SIGNAL_RUNS)`=24 条，未接纳即可读候选置 `styleChangesTruncated:true`，`changedRegion` 覆盖
    全部 high 与被接纳 low；非装饰 symbol-only 前景变化（`●` 绿→红）可读为 low，星点 denylist/实心块/线框/暗渐变/
    单格彩色 `█` 静默，宽进度条等保留类别按规则报告或降级。`diff.themeChanged:{before,after}` 报告 OSC 10/11 主题变化，
    `diff.baselineChanged:{before,after}` 报告主背景基线变化，即使无 `styleChanges` 也使 `unchanged:false`；
    `before`/`after` 均相对基线主题，`after` 为实际新有效色。未开启跟踪的旧帧或未填样式旁路的自定义引擎没有
    styleChanges/themeChanged/baselineChanged；`styled` 仅在引擎自身返回 theme/baselineBackground/styles 时透传，否则
    退化为无样式字段的 compact 文本。`compact`/`full`/`cells`/`diff` 剥离所有样式摘要字段。所有视图默认不截图；精确
    逐格颜色用 `cells`，区域文本/样式等待走引擎侧 `probeText`，不在未命中时传输整屏网格。
26. `snapshot.render` 记录绘制后端、字体/网格度量、与时间无关的指纹和最近一次 `paintMs`；
    `probe` 用固定字形样本比较实际落格宽度和圈码字阶。字体文件有大小上限，在 xterm 启动前
    以内联 `FontFace` 加载，并以 SHA-256 前缀进入渲染元数据；带 `unicode-range` 的符号字面只接管圈码，
    不改变主字体选择。
27. `TUILENS_PTY_WORKER=1` 把 `node-pty` 放进每会话子进程；默认仍在进程内运行。两种模式都不是安全沙箱。
28. `watch` 默认只输出只读 JSONL；`--control` 需要 TTY，并显式进入人工输入接管。

## 首版边界

Node.js 22+，Windows ConPTY 与 Linux PTY；真实验收分别记录。
CLI 返回结构化 JSON，MCP 使用 stdio。没有远程公开 HTTP 控制服务。每个 MCP 实例使用独立的私有身份，IPC 重连沿用该身份。
daemon 校验实时终端操作和会话资源读取的归属。MCP 正常断开时取消未完成的请求，并释放它仍持有的会话。
交接会一并转移操作权和清理责任。CLI 调用跨进程共用独立身份。[会话交接](MCP-SETUP.md#多-agent-协作)
纯文本路径使用随包提供的 libghostty-vt WASM，截图与图片协议通过 Playwright 使用已安装的 Chrome/Chromium。
新增命令复用 core/session 接口，避免在 CLI 与 MCP 内复制业务逻辑。
MCP 资源读取和工具图片内容对截图设 32 MiB、artifact 设 16 MiB 上限；artifact 列表最多扫描
1024 个目录项并返回 256 项。`wait`、`inputAndWait` 和 `replay` 的 daemon 进度最多 100 条；
`scenario`/`perf` 按 step/round 上报，MCP 转发层会把单个工具调用的通知合并到最多 100 条。
证据 HTML 单图最多内联 8 MiB、总计 24 MiB，录制回放文本最多 2 MiB，事件清单最多 200 行，
RSS 时间线最多 512 点。

浏览器视觉模式不作为低干扰性能宿主；纯文本路径已与浏览器解耦。性能设计与后续边界见
[性能边界](PERFORMANCE.md) 和 [后续迭代](ROADMAP.md)。
