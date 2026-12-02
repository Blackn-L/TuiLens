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

`tuilens export <录制文件> --format cast|frames --out <路径>` 把录制转换为外部工具可用的格式。
这是本地文件操作；`.cast` 导出不启动 daemon 或浏览器。

### asciicast v2（`.cast`）

```sh
tuilens export artifacts/session.recording.jsonl --format cast --out session.cast
tuilens export artifacts/session.recording.jsonl --format cast --out session.cast --include-input-text
```

头部包含 `width`、`height`、由 `startedAt` 推导的可选 `timestamp`，以及共享 16 色的 `theme`
（`fg`、`bg` 与冒号分隔的 `palette`）。事件映射为 `[t, "o", data]`、`[t, "r", "<cols>x<rows>"]`
与 `[t, "m", label ?? name]`；时间单位为秒，保留 6 位小数。
输入映射为 `"m"` 标记，例如 `key Enter` 或 `click (42,18)`。`text` 与 `paste` 默认脱敏为长度摘要；
`--include-input-text` 显式开启后输出剥离控制字符、最多 80 字符的单行预览。`--no-input-markers` 完全省略输入标记。

SDK：`exportRecordingToCast(recordingPath, outputPath, { includeInputMarkers, includeInputText, title })`。

### PNG 序列帧

```sh
tuilens export artifacts/session.recording.jsonl --format frames --out frames/ --every-ms 500
tuilens export artifacts/session.recording.jsonl --format frames --out frames/ --at-markers
```

`--every-ms` 按固定间隔采样（最小 100 ms）；`--at-markers` 在每个 marker 时间点截帧，两者可组合。
录制只顺序重放一次，不会每帧从头重放。输出 `frame-0001.png` 与 `frames.json` 清单（含 `atMs` 和可选 marker 标签）。
同一毫秒的多条 marker 会聚合到同一帧：`marker` 保留第一条标签以向后兼容，`markers` 列出全部。
默认上限 300 帧；`maxFrames` 可调低。只有达到该上限时 `frames.json` 才标记 `truncated`；
源录制本身被标记截断时则通过 `sourceTruncated` 区分。

SDK：`exportRecordingFrames(recordingPath, outputDir, { everyMs, atMarkers, maxFrames, signal, onProgress })`。

## 场景

场景包含 version:1、launch 和最多 500 个 steps。
支持 input、wait、resize、observe、clickText、compare，见[可运行示例](https://github.com/Blackn-L/TuiLens/blob/main/examples/scenario.json)。
设置 `evidenceOnFailure: true` 后，场景失败时会为 `clickText` 步骤保留前后截图与目标框高亮图。
默认关闭，通过的场景不会启动 Chromium。
执行器启动一个真实程序，各步骤复用会话接口。失败时尝试有界截图并生成报告；
成功、失败、取消都会关闭本次会话，清理异常单列记录。

CLI `scenario --file scenario.json` 直接读取规格；MCP terminal_scenario 接收 `{ "specification": { ... } }`。
场景会执行其配置命令，只运行你明确打算执行的规格。
