# 录制与场景

[English](../RECORDING.md) · [简体中文](RECORDING.md)

## 录制

通过 `launch.recording = { maxBytes: 16777216 }` 或 CLI `--record` 显式启用。
结果包含 recordingPath。NDJSON 使用版本 2 头记录录制开始时的 renderer，随后是输出、输入、resize、
退出与结束事件。版本头内嵌最终解析的渲染 profile（能力和应答），不包含环境变量或源文件路径，
回放可保留图片协议与回滚区配置；不再包含旧 `images` 字段或隐式图片模式映射。
文件头不复制命令、工作目录或环境变量；终端正文和输入本身仍可能包含敏感数据。

容量为 4 KiB–64 MiB。超限或关闭/失败时丢弃已接收输出，会标记 truncated。
缺少结束标记属于不完整录制；关闭录制时没有日志文件 I/O。
当 PTY 未提供数字退出码时，exit 事件记为 `code: -1`（未知）；旧版本缺少 `code` 的录制会被回放、
导出与报告按 `-1` 读取。
录制头还会写入 `startedAt`（创建录制时的 ISO-8601 UTC 时间戳）。
没有 `startedAt` 或 marker 的旧版 version 2 录制仍可读取。

## Marker

`mark()` 向正在进行的录制写入有界业务 marker。未开启录制时安全 no-op，返回当前相对时间。

```ts
const atMs = await manager.mark(session.id, "login", "用户已登录", { user: "dev" });
```

CLI：`tuilens mark <id> <名称> [--label <文本>] [--data <JSON>]`。MCP：`terminal_mark`。
`name` 为 1–128 字符，`label` 最长 256 字符，`data` 序列化后最多 4 KiB；不合法时返回 `INVALID_ARGUMENT`。

会话开启录制时，场景会自动写入 `step:<n>:start`、`step:<n>:pass` 与 `step:<n>:fail` marker。
离线报告把 marker 渲染为可点击锚点，点击后时间轴跳到对应 `atMs`。

## 回放

回放先验证整个有界文件，再创建引擎；只应用输出和 resize，不执行输入。
speed=0 立即应用；正数按比例保留间隔，单步延迟超过 30 秒会拒绝。
缺少或提前结束、时间戳错误、版本不支持都明确失败。
截断回放须 allowTruncated:true，结果仍保留截断标记。
最多接受 100000 个事件；取消会关闭引擎并删除未完成的结果文件。
回放与实际会话共享最多八项任务的限制，并受管理器关闭约束。

回放检验终端渲染；应用行为测试需要实际程序和受控负载。

### 跳转到时间轴中间点

CLI：`replay <录制文件> [--speed 0] [--at-ms <毫秒>] [--at-event <序号>] [--no-screenshot]`。
`--at-ms` 与 `--at-event` 让回放停在中间帧；`--no-screenshot` 跳过 PNG 输出且不启动 Chromium。

```sh
tuilens replay artifacts/session.recording.jsonl --at-ms 1500
tuilens replay artifacts/session.recording.jsonl --at-event 40
tuilens replay artifacts/session.recording.jsonl --at-event 40 --no-screenshot
```

SDK：在 `SessionManager` 上调用 `await manager.replay(path, { untilMs, untilEvent, screenshot })`，
或使用独立函数 `replayRecording(path, managerOptions, { untilMs, untilEvent, screenshot })`。

| 选项         | 行为                                                                     |
| ------------ | ------------------------------------------------------------------------ |
| `untilMs`    | 仅应用 `atMs <= untilMs` 的事件，其后事件跳过。整数 `0..604800000`。     |
| `untilEvent` | 仅应用前 N 条事件。1 起算的整数 `1..100000`。                            |
| `screenshot` | 默认 `true`。设为 `false` 时走纯无头核心，不启动浏览器，只写 JSON 结果。 |

`ReplayResult` 新增 `stoppedAtMs`（最后一条已应用事件的时间戳，未应用任何事件时为 `0`）、
`totalEvents` 与 `totalDurationMs`（end 事件时间戳）。`stoppedAtMs` 受 `untilMs`/`untilEvent` 影响；
后两者描述整份录制，不受影响。
`screenshot: false` 时 `screenshot` 为 `null`，JSON 结果仍包含最终 snapshot。
`untilMs` 与 `untilEvent` 可同时指定，回放在先到达的边界停止。非法值在创建引擎前即被拒绝。

## 导出

`tuilens export <录制文件> --format cast|frames|gif --out <路径>` 把录制转换为外部工具可用的格式。
CLI 在本地导出文件。导出 `.cast` 不启动 daemon 或浏览器。
每个输出文件（包括各帧 PNG 和 `frames.json`）都必须与源录制不同，检查会识别符号链接和硬链接。
导出器先在目标文件系统暂存文件，完成前取消会清理临时产物并保留原有输出。
录制头为 `headless` 或 `webgl` 时，PNG 帧与 GIF 导出优先用 WebGL 渲染视觉层，WebGL 不可用时回退 DOM；
录制头为 `dom` 时保持 DOM 渲染器。`.cast` 导出不启动浏览器。
`FramesExportResult.renderer`、`GifExportResult.renderer` 以及 `frames.json` 的 `renderer` 字段记录**导出结束时**
观测到的实际后端（`"dom"` 或 `"webgl"`），在关闭引擎前读取 `engine.renderer` 得到。若导出中途 WebGL
上下文丢失并回退 DOM，该字段会报告 `"dom"`，但此前已截取的帧仍可能是 WebGL 几何（格宽/尺寸可能不同），
GIF 画布也保持为首帧尺寸。需要所有帧使用同一后端时，请在稳定环境重新导出，或显式使用
`renderer: "dom"`。旧自定义引擎未回报 renderer 时省略该字段。

**迁移提醒：** 旧版本默认录制的 `header.renderer` 为 `"headless"`。升级后回放与 PNG/GIF 导出会把
`headless`（以及 `webgl`）按 WebGL-first 处理，可能得到与旧版本不同的截图尺寸、像素和渲染指纹。
要复现旧 DOM 输出，请用显式 `renderer: "dom"` 重新录制，或固定使用旧版本 TuiLens；已有 DOM 基准
应重新生成，或用固定版本回放。

### 区间裁剪

`--from-ms`、`--to-ms`、`--from-marker` 与 `--to-marker` 为 `frames` 和 `gif` 选择包含端点的裁剪窗口。
`--from-ms` 与 `--from-marker`、`--to-ms` 与 `--to-marker` 分别互斥。marker 按 `name` 或 `label` 精确匹配；
`--to-marker` 取起点及之后的首次命中。未命中时返回 `INVALID_ARGUMENT`，并列出录制中最多 10 个可用 marker 名称。
时间边界为 `0..604800000` 毫秒的整数，起点不能晚于终点。

即使窗口从 0 之后开始，导出也会先从 t=0 顺序重放所有 `output` 与 `resize` 事件再采样，
以还原文字、alternate screen、调色板以及此前放置的 Kitty/SIXEL/iTerm2 图片；
裁剪后的导出从真实画面开始，而不是空白终端。`FramesExportResult` 与 `frames.json` 会带有 `startMs`、`endMs`。

### asciicast v2（`.cast`）

```sh
tuilens export artifacts/session.recording.jsonl --format cast --out session.cast
tuilens export artifacts/session.recording.jsonl --format cast --out session.cast --include-input-text
```

头部包含 `width`、`height`、由 `startedAt` 推导的可选 `timestamp`，以及共享 16 色的 `theme`
（`fg`、`bg` 与冒号分隔的 `palette`）。事件映射为 `[t, "o", data]`、`[t, "r", "<cols>x<rows>"]`
与 `[t, "m", label ?? name]`；时间单位为秒，保留 6 位小数。
输入映射为 `"m"` 标记，例如 `key Enter` 或 `click (42,18)`。`text`、`paste`、`raw` 默认脱敏为长度摘要；
`--include-input-text` 显式开启后输出剥离控制字符、最多 80 字符的单行预览。`--no-input-markers` 完全省略输入标记。

SDK：`exportRecordingToCast(recordingPath, outputPath, { includeInputMarkers, includeInputText, title })`。

### PNG 序列帧

```sh
tuilens export artifacts/session.recording.jsonl --format frames --out frames/ --every-ms 500
tuilens export artifacts/session.recording.jsonl --format frames --out frames/ --at-markers
```

`--every-ms` 从窗口起点按固定间隔采样（最小 100 ms）；`--at-markers` 截取窗口内每个 marker 时间点，
两者可组合。录制只顺序重放一次，不会每帧从头重放。输出 `frame-0001.png` 与 `frames.json` 清单
（含 `atMs`、窗口 `startMs`/`endMs` 和可选 marker 标签）。同一毫秒的多条 marker 会聚合到同一帧：
`marker` 保留第一条标签以向后兼容，`markers` 列出全部。默认上限 300 帧；`maxFrames` 可调低。
只有达到该上限时 `frames.json` 才标记 `truncated`；源录制本身被标记截断时则通过 `sourceTruncated` 区分。

SDK：`exportRecordingFrames(recordingPath, outputDir, { everyMs, atMarkers, maxFrames, fromMs, toMs, fromMarker, toMarker, signal, onProgress })`。

### GIF

```sh
tuilens export artifacts/session.recording.jsonl --format gif --out session.gif
tuilens export artifacts/session.recording.jsonl --format gif --out session.gif --from-marker login --to-marker done
tuilens export artifacts/session.recording.jsonl --format gif --out session.gif --every-ms 100 --max-frames 120
tuilens export artifacts/session.recording.jsonl --format gif --out session.gif --show-clicks
```

GIF 导出在单个浏览器引擎中顺序重放一次，并使用内置的纯 JS `gifenc` 编码，无需安装 ffmpeg 或 `agg`。
截图包含 Kitty、SIXEL 与 iTerm2 图片。每帧独立生成 256 色 `rgb565` 调色板，彩色图片不会被首帧全局调色板压暗。
连续相同像素帧会合并到上一帧的停留时间；超过 `maxIdleMs` 的停顿会被压缩。
若只使用 `atMarkers` 采样且窗口内既没有 marker、也没有点击时刻（开启 `showClicks` 时），导出会返回 `INVALID_ARGUMENT`。

| 选项          | 默认值              | 行为                                                                 |
| ------------- | ------------------- | -------------------------------------------------------------------- |
| `everyMs`     | 变化驱动            | 固定采样间隔毫秒；最小 50。与 `atMarkers` 均未指定时按画面变化采样。 |
| `atMarkers`   | `false`             | 仅在窗口内 marker 时刻采帧，可与 `everyMs` 组合。                    |
| `minFrameMs`  | `80`                | 同一窗口（20–5000 ms）内的密集刷屏只保留窗口末尾状态。               |
| `maxIdleMs`   | `1500`              | 相邻帧间隔上限（50–30000 ms），超出部分被压缩。                      |
| `endHoldMs`   | `1000`              | 最后一帧停留时长（0–30000 ms）；低于 20 ms 时按 GIF 最小延迟 20 ms 输出。 |
| `maxFrames`   | `200`               | 硬上限 300；超过时 `truncated` 为 true。                             |
| `maxBytes`    | `16777216`（16 MiB） | 4096 字节–16 MiB；超过时停止追加后续帧并设置 `truncated`。          |
| `strictMaxBytes` | `false` | 启用 `--strict-max-bytes` 后，首帧超限返回 `EXPORT_FAILED`，保留原有目标文件。 |
| `loop`        | `0`                 | `0` 无限循环，`-1` 不写循环扩展，正整数表示重复次数。               |
| `showClicks`  | `false`             | 在 `click`/`mouseDown` 时刻的帧上叠加点击落点标记，仅适用于 gif。   |

### 点击落点标记

`--show-clicks`（SDK `showClicks: true`）会在每次点击时刻的帧上叠加点击落点标记，默认关闭。
开启后，窗口内每个 `click` 与 `mouseDown` 输入事件都会独立成为采样时刻，变化驱动、`--every-ms` 与
`--at-markers` 采样都适用，保证每次点击都有一帧落在点击时刻。
标记为双层圆环（外环蓝色、内环琥珀色）加字符格中心的琥珀色十字，颜色与 alpha 混合方式与 `clickText`
的 `evidence.annotateTarget` 标注一致。字符格坐标按本帧截图尺寸与当时的实时终端尺寸换算，因此 `resize` 后仍与字符格对齐。
与 `resize` 同毫秒记录的点击，按该帧生效的网格尺寸（resize 之后）绘制。
落点不在该网格内的点击，以及标记没有任何像素落在固定画布内的点击（例如放大 `resize` 之后），都不叠画。
带可见标记的帧不参与相同帧合并：同坐标的连续点击也各占一帧，不会被合并掉；同一毫秒内记录的多次点击共用一帧。
下一帧恢复为无标记的原画面；若点击是窗口内的最后一个事件，标记会留在最后一帧上直到其停留结束。
`--show-clicks` 仅适用于 `--format gif`；`cast` 与 `frames` 会返回 `INVALID_ARGUMENT`。

首帧尺寸固定为 GIF 逻辑画布。后续 `resize` 改变尺寸时，新帧左上角对齐、超出部分安全裁剪，
其余区域用默认终端背景填充。`truncated` 反映 `maxFrames` 采样上限或 `maxBytes` 字节上限，
`sourceTruncated` 独立反映源录制是否截断。
编码后超出预算的帧会回滚。首帧单独超限时，默认保留首帧并设置 `truncated: true`。
如需严格遵守上传限制，使用 `--max-bytes <字节> --strict-max-bytes`。
`durationMs` 为按厘秒取整、合并与停顿压缩后的实际编码播放时长。

SDK：`exportRecordingToGif(recordingPath, outputPath, { fromMs, toMs, fromMarker, toMarker, everyMs, atMarkers, minFrameMs, maxIdleMs, endHoldMs, maxFrames, maxBytes, loop, showClicks, signal, onProgress })`
返回 `{ path, width, height, frames, durationMs, bytes, startMs, endMs, truncated, sourceTruncated }`。
CLI 成功输出为 `{ "ok": true, "data": { "format": "gif", ... } }`。
区间参数与 `exportRecordingFrames` 共享 `ExportRangeOptions`。两个 SDK 导出函数都接受可选的
`engineFactory`，供测试或自定义渲染使用；缺省启动内置浏览器引擎。

## 场景

场景包含 version:1、launch 和最多 500 个 steps。
支持 input、wait、resize、observe、clickText、compare，见[可运行示例](https://github.com/Blackn-L/TuiLens/blob/main/examples/scenario.json)。
使用默认渲染器、没有图片协议和视觉取证的纯文本场景，通过时无需启动 Chromium。
`observe` 步骤会保存截图。即使场景通过，`compare`、图片协议和证据采集也可能启动 Chromium。

`evidenceOnFailure` 默认关闭。开启后，执行器会在 `input` 和 `clickText` 步骤前后截图，并标注点击目标。
对 `clickText`，证据围绕点击送达分阶段采集：内置管理器先取得点击前截图，再送达点击，随后立即采集点击后截图，最后才用点击前画面生成目标标注；标注耗时不会推迟成功路径上的点击后截图。若点击已送达，而后续证据步骤失败，场景仍然判定失败并记录该错误。失败的 `clickText` 步骤会保留失败前已取得的部分证据：请求过 `beforeScreenshot` 时它始终保留；若点击后截图失败且请求过标注，管理器会在该失败路径上尽力补做标注，成功则保留 `annotatedScreenshot`，同时仍抛出点击后截图的主错误；若点击后截图成功而标注失败，则保留 `beforeScreenshot` 与 `afterScreenshot`，但不包含 `annotatedScreenshot`。若点击后截图本身失败，则不包含 `afterScreenshot`。若补做标注也失败，主错误的 code 与消息保持不变，次要原因记录在 `error.details.annotationError`。该步骤的 `result` 为 `{ target, accepted: true }`（`target` 与成功点击相同），让报告能区分“点击已送达但证据采集失败”。步骤的 `error.details` 携带相同的 `accepted`、`target` 与部分 `evidence`，返回结果与落盘的报告 JSON 中均包含这些字段。若随后用于失败报告的补拍截图也失败，它会作为单独的 `failureEvidence` 条目记录，不会丢弃已恢复的点击证据。
失败时报告保留已采集的证据。通过时删除临时截图及配套 JSON，保留 `observe` 步骤及 `clickText.options.evidence` 显式请求的截图。
启用录制且未达到容量上限时，每个已开始的步骤都会写入 `step:N:start` 以及 `step:N:pass` 或 `step:N:fail`，包括最后等待进程退出的步骤。`end` 位于文件末尾。

执行器启动一个真实程序，各步骤复用会话接口。失败时尝试有界截图并生成报告；
成功、失败、取消都会关闭本次会话，清理异常单列记录。

CLI `scenario --file scenario.json` 直接读取规格；MCP terminal_scenario 接收 `{ "specification": { ... } }`。
场景会执行其配置命令，只运行你明确打算执行的规格。
