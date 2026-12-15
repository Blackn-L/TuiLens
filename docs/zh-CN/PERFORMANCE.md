# 性能测量

[English](../PERFORMANCE.md) · [简体中文](PERFORMANCE.md)

浏览器终端用于功能和视觉验收。关闭截图仍有终端解析、浏览器通信和绘制开销。
测量结果应注明被测程序、终端引擎、平台与采集方式。

## 应用性能（`perf`）

`perf` 回答的是「我的 TUI 在长会话后是否变慢」，不是「TuiLens 本身有多快」。
基线是可选的：省略 `--baseline` 只产出报告；需要时用 `--write-baseline` 为自己的应用和环境生成。
同时传入两个选项时，CLI 会写出本次测量值，发现回归时退出码为 1。报告的 `baselinePath`
指向比较所用的数据，`writtenBaselinePath` 指向新写出的文件。原地更新基线时，报告会保留更新前的测量值。

```sh
node dist/src/interfaces/cli.js perf --file examples/perf.json --write-baseline artifacts/perf-baseline.json
node dist/src/interfaces/cli.js perf --file examples/perf.json --baseline artifacts/perf-baseline.json
```

| 字段 | 含义 |
| --- | --- |
| `elapsedMs.p50/p95/p99` | 输入发出 → 目标条件成立；测量期间不截图 |
| `stability` | `max ÷ p50`；小于 1.25 稳定，小于 2 有抖动，否则不稳定 |
| `processTree.peakRssBytes` | **被测程序**进程树的 RSS 峰值，每秒采样一次 |
| `processTree.peakRootRssBytes` | 仅根进程的 RSS 峰值 |
| `processTree.errors` / `lastError` | 采样失败次数与最近一次失败原因 |
| `startupMs` | 启动到声明的 `ready` 条件成立 |
| `session` | 每轮的接收/应用字节与写入批次 |
| `comparisons` | 每个指标相对基线的变化；没有基线时为空 |

运行器强制执行的测量纪律：

- 每个轮次重新启动被测程序，进程内缓存与历史不会跨轮次泄漏。
- `setup` 在每个轮次重建状态，因此「长历史」是真的重新构造，而不是累积出来的。
- `{{seq}}` 会替换为本次运行内的输入序号。固定证据文本会在第二次采样时立刻命中，
  把测量退化成接近 0 的假样本；每次采样必须等待**自己这一次**产生的新证据。
- 单一文本条件先在引擎内探测，再用同帧的紧凑快照确认。组合文本条件和 `stable` 会读取字符格。
- 样本的 `region` 为 `text`、`stable` 条件指定默认区域。条件自带的 `region` 优先。未指定条件时等待新帧。
- 设置 `measure.startup: false` 后，每轮省略 `startupMs`，`warmupStartupMs` 为 `null`，HTML 显示 `n/a`。运行器仍会等待 `ready`。
- 实践中必须声明 `ready`：程序进入 raw mode 之前发送的输入会被吞掉，产生假超时。
- 采样超时会让整轮失败，绝不会被记录成一个偏大但「通过」的数字。

`processTree.peakRssBytes` 是**下界**：Windows 上单次采样约需数百毫秒，
因此默认间隔为 1 秒，报告始终标注 `approximate:true`。

### 基线校验

`--write-baseline` 会在采样前创建缺失的父目录。建议显式为样本指定稳定的名称。
未命名样本使用动作类型和阶段内从 1 开始的序号，例如 `text-2`。旧基线若使用输入正文命名，请重新生成。

版本 1 基线必须包含与当前负载完全一致、非空且无重复的 `(phase, name)` 组合。
每项的分位数都必须是有限正数，满足 `p50 <= p95 <= p99`。缺项或多项会返回 `INVALID_BASELINE`，并列出 `missing` 和 `extra`。
回归判断使用 p50 的相对增幅，`--max-regression` 默认值为 0.15。

平台和网格尺寸（`cols`、`rows`）必须一致。基线中若记录了 CPU 架构、Node.js 主版本、终端 profile 和 renderer，也会逐项检查。
旧基线可以缺少这四个字段。`--allow-env-mismatch`（`allowEnvironmentMismatch`）只跳过环境检查。
仓库 CI 在无基线模式下运行示例。

## 工具开销对照

```sh
npm run benchmark:overhead -- --frames 120 --repeats 3 --pace-ms 1 `
  --renderers headless,dom,webgl --out artifacts/overhead.json
```

同一个原生 PTY 夹具分别经过：

- `drain-only`：消费输出，不解析 ANSI、不绘制。
- `tuilens-headless`：使用零浏览器 `TerminalCore`，测量期间不截图、不轮询完整字符格。
- `tuilens-dom`：夹具启动前激活 DOM 渲染器。
- `tuilens-webgl`：夹具启动前激活 WebGL；上下文不可用时回退 DOM。

每轮使用独立进程，交替执行顺序；最后读取一次画面检查完成标记，
这次读取不计入主测量窗口。

| 字段 | 范围 |
| --- | --- |
| engineStartupMs | 仅引擎工厂；`headless` 不启动 Chromium，DOM/WebGL 含浏览器启动 |
| startupMs | 模块、PTY、renderer 与夹具就绪；DOM/WebGL 含 Chromium 冷启动 |
| workload.elapsedMs | 夹具自身产出耗时 |
| controlToOutputAppliedMs | 发出控制动作到最后输出消费/解析完成 |
| rootCpuMs | 工具根进程 CPU 时间 |
| rootRssPeakBytes | 工具根进程采样 RSS 峰值 |
| treeRssPeakBytes | 工具 worker 及全部后代的采样 RSS 峰值，含同一夹具、PTY 宿主与已激活 Chromium |
| sessionMetrics | 接收/应用字节、积压、背压与批次 |

根进程 CPU/RSS 不包含浏览器、PTY 宿主和被测程序；`treeRssPeakBytes` 包含这些子进程，
但各对照模式运行的是同一夹具工作负载。
`engineStartupMs` 从模块导入和 PTY 夹具启动中单独隔离引擎构造耗时。
解析完成不代表像素已经绘制。输出通道可能改写字节；
夹具产出字节与终端接收字节应分别记录。

## 快照传输

字符网格以两个压缩字符串跨浏览器边界传递（`snapshot-codec.ts`），而不是嵌套对象数组。
在桌面 Windows 主机、160×50 网格下实测：

| 操作 | 修复前 | 修复后 |
| --- | --- | --- |
| `observe`（不含网格） | ~770 ms | ~2.7 ms |
| `observe`（含网格） | ~770 ms | ~4.1 ms |
| `find` | ~940 ms | ~5 ms |
| `wait`（条件已满足） | ~940 ms | ~4 ms |
| `wait` 超时（1 秒） | ~2000 ms | ~1.1 秒 |

原先的开销来自 Playwright 序列化 8000 个嵌套字符格对象：同样内容约 660 ms，
改成扁平字符串后约 7 ms。打包在页面内完成，解包与校验在 Node 侧完成。

等待轮询现在从 2 ms 退避到 50 ms。原先固定 50 ms 的轮询既让短等待被量化，
也让 `perf` 结果偏大——4 ms 的观察只能每 50 ms 采样一次。

## 帧级绘制与 soak

`snapshot.render.paintMs` 记录最近一次写入到两次动画帧完成的间隔。renderer 指纹不包含该计时值，
因此字体/网格身份不会随每次绘制变化。引擎支持时，`perf` 会等待绘制边界并输出 `paintMs`。
默认情况下，每个正式轮次都会在执行阶段准备动作和首次计时输入前就绪视觉渲染器。将
`launch.renderer` 设为 `headless` 可测量纯文本模式，此时省略 `paintMs`。启用图形协议的
profile 使用已激活的视觉渲染器。报告与基线记录采样期间的实际渲染器。早期 0.6.0 的运行可能将
headless 与 DOM 的混合样本记为 `headless`。请重新生成这类基线，或在确需跨渲染器比较时使用
`--allow-env-mismatch`。

可运行有界 soak：

```powershell
$env:TUILENS_SOAK_FRAMES = "500"
npm run soak
```

结果 JSON 包含耗时、根进程 RSS/heap 和最后一次 paint；这是工具自身的有界检查，不是数小时应用 soak。
`watch` 输出紧凑 JSONL 观察；`--control` 是显式人工接管，不改善测量质量。

## 长任务

- 固定工作负载、字体、网格、引擎和浏览器版本。
- 分别采样被测程序与工具进程树资源。
- 记录采样成本、队列峰值及暂停时间，避免把背压归因于被测程序。
- 区分输入发送、应用输出、解析完成和画面可见时点。
- 使用持续负载检查资源增长；短时合成输出不能外推到数小时运行。
- 原生引擎或 Rust 处理层仍需开销校准，不承诺零干扰。
- 当前浏览器引擎的接受成本与替换条件见[架构](ARCHITECTURE.md)。

浏览器路径是观察环境，不是零开销性能探针。`perf` 通过该环境测量被测程序，
因此工具自身开销是固定偏移，而不是报告出来的指标。
