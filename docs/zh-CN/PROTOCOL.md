# 协议示例

[English](../PROTOCOL.md) · [简体中文](PROTOCOL.md)

CLI 使用 `--json`、`--file` 或 `--stdin`；MCP 接收相同对象。
会话 ID 来自 launch。除明确标注像素的字段外，坐标均为从 0 起算的字符格。

## 本机 IPC v2

守护进程只接受持久 NDJSON 连接。首帧用于连接级鉴权：

```json
{"type":"auth","version":2,"token":"<hex>"}
```

MCP 实例在鉴权帧的 `ownerId` 字段中附带私有 UUID，并要求 `auth_ok` 响应包含 `scoped: true`。在同一个 MCP 实例的生命周期内，
每次 IPC 重连都沿用该身份。CLI 连接省略该字段，共用独立的 CLI 会话范围。[会话归属与交接](MCP-SETUP.md#多-agent-协作)

成功返回 `auth_ok`（含 pid 与版本），失败返回 `auth_error` 后断开。默认握手超时为 15 秒。
鉴权后同一连接多路复用请求：

```json
{"type":"req","id":"<uuid>","method":"observe","params":{},"stream":true}
{"type":"cancel","id":"<uuid>"}
{"type":"event","id":"<uuid>","event":"frame","data":{}}
{"type":"res","id":"<uuid>","ok":true,"data":{}}
```

单行请求上限 1 MiB，单连接在途请求上限 64。取消按 id 精确生效，不影响其他请求。复用仍在途的
请求 ID 属于连接级协议错误，服务端会关闭连接且不会再发送第二个终态响应。`watch` 由服务端主动
推送 `frame`/`exit` 事件，CLI 不再轮询 `observe`；`wait`、`inputAndWait`、`scenario`、`perf`
和 `replay` 通过 `progress` 事件推送 `{kind,profile?,current,total,elapsedMs}`。进度经过节流，
且只来源于真实操作进度。`wait`、`inputAndWait` 和 `replay` 的 daemon 事件最多 100 条；
`scenario`/`perf` 按 step/round 上报，MCP 转发层会把单个工具调用的通知合并到最多 100 条。

`watch` 默认 `mode: "compact"`，推送的 `frame`/`exit` 与之前完全一致。`mode: "events"` 把同一条流
切换为原始事件：

```json
{
  "id": "SESSION_UUID",
  "intervalMs": 50,
  "mode": "events",
  "includeOutput": true,
  "includeInput": true,
  "includeResize": true,
  "includeMarkers": true,
  "includeInputText": false
}
```

原始事件按 `type` 在同名通道分发。CLI 在 `data.event` 标明通道，每行输出一个 JSON 对象。
以下三行采自 `watch <id> --mode events`，应用没有回显输入的四个字符。

```jsonl
{"ok":true,"data":{"event":"output","type":"output","data":"\u001b[32mREADY\u001b[0m","atMs":724}}
{"ok":true,"data":{"event":"input","type":"input","action":{"type":"text","text":"(4 chars)"},"atMs":806}}
{"ok":true,"data":{"event":"exit","type":"exit","code":0,"atMs":808}}
```

`resize` 携带 `cols` 和 `rows`，`marker` 携带 `name` 及可选的 `label`、`data`，`dropped` 报告 `droppedEvents` 和 `droppedBytes`。
退出码未知时为 `-1`。设置 `includeFrames: true` 还会收到 compact `frame`。
`text`、`paste`、`raw` 输入默认只显示长度，显式启用 `includeInputText: true` 才发送明文。
每个订阅者维护独立有界队列（256 条或 2 MiB）；队列满时丢弃最旧的
`output` 块并发出 `dropped` 事件。resize 与 exit 优先保留，PTY 写入路径绝不等待消费端。

`timeoutMs` 到期在两种模式下都属于正常结束：调用解析为 `{ frames, timedOut: true }`。在
`mode: "events"` 且 `includeFrames: true` 时，即使超时发生在 compact 帧观察仍在等待，或正在等待
`FRAME_PENDING` 重试期间，也同样正常返回；返回前已入队的原始事件仍按顺序刷新。

本地超时已触发时优先按上述正常超时处理；watch 的 signal 已中止时仍先映射为 `ABORTED` / `SESSION_CLOSED`。
其余情况下，compact 观察（`compact` 模式以及 `mode: "events"` + `includeFrames: true`）的失败分类如下：

- `FRAME_PENDING`：等待 8ms 后重试；等待期间超时或取消按上述规则归类。
- 观察以 `PROCESS_EXITED` 拒绝：视为进程正常结束。compact 模式落到状态检查，会话不再运行时发出 compact
  `exit` 事件并正常返回，否则继续等待变化或超时。events + `includeFrames` 立即按顺序刷新观察期间已入队的
  原始事件，然后以 `{ frames, timedOut: false }` 正常返回，不再等待下一次退出通知或超时；它不会合成
  `exit` 事件，只有会话确实入队了原始 `exit` 才会收到。
- 若 watch 尚未超时且 signal 未中止，而观察本身以 `SESSION_CLOSED` 拒绝（例如 stub 或自定义 `observe`），
  watch 会立即以该原始错误拒绝，保留其消息与 details。真实会话关闭则先中止 watch 的 signal：在途观察与
  等待被取消，watch 由取消路径以 `SESSION_CLOSED` 拒绝，其 `messageZh` 为 `watch 已取消`，而不是底层观察
  错误的 `会话已关闭`。调用方中止 signal（未关闭会话）同样由该取消路径以 `ABORTED` 拒绝。
- 其它观察错误（例如 `ENGINE_FAILED` 或非 `TuiLensError` 异常）原样传播。

`mark` 是基于 ID 的方法：`{ id, name, label?, data? }` 返回 `{ atMs }`。它向正在进行的录制写入有界
marker。即使未开启录制，实时事件订阅者也会收到 marker。

### CLI watch 断线恢复与人工接管

`launch` 在进程启动后返回会话 ID。自动化输入前应按应用的实际提示使用 `wait <id> --text READY`
确认就绪。`watch --control` 收到运行中快照表示已挂载到会话，此时应用可能仍在初始化。

IPC 断开后，CLI 以原身份重新订阅同一会话，核对原端点、令牌和 daemon PID，绝不启动 daemon 或重建 PTY。
三次重试分别等待 75、150 和 300 ms。恢复后从首张快照起稳定连接 10 秒才重置重试次数。
每次恢复从握手到收到快照最多 5 秒。正数 `--timeout` 覆盖整个 watch，包含退避和握手，
每次订阅只使用剩余时间。`--timeout 0` 仍受重试上限约束。会话退出后结束观察。
鉴权失败、daemon 更换、服务端报错或重试耗尽时返回错误。超时或 Ctrl+C 以一条
`{ "stopped": true, "frames": … }` 结果结束。

如果 daemon 启动时的 `TUILENS_IPC_TIMEOUT_MS` 设得很短，会话仍在运行时空闲连接就可能被关闭。
反复断开会耗尽重试次数，导致 `watch` 在收到退出事件前报 `IPC_CLOSED`。
对长时间没有输出的会话，建议保留该变量的默认值（不设置），用 `watch --timeout` 限制总等待时间。

compact 模式输出完整快照，跳过帧号相同的画面。events 模式下，CLI 每次中断输出一行缺口提示，
在收到快照前连续重试失败也只提示一次：

```jsonl
{"ok":true,"data":{"event":"gap","type":"gap","reason":"ipc_disconnect"}}
```

缺口期间的原始事件无法计数或重放。daemon 原有的 `dropped` 事件仍统计队列溢出。
恢复后的首张完整 compact 快照以 `data.event: "frame"` 输出，包含 `data.session`、
`data.snapshot` 和 `data.screenshot: null`，即使帧号与上次画面相同也会输出。
`--no-output` 同时隐藏这张快照。重新订阅时沿用输入脱敏和事件过滤设置。

重新订阅后，即使同步输出帧尚未结束，CLI 也会持续推送原始事件。
`gap` 与 `frame` 之间可能出现其他事件，进程也可能在完整快照就绪前退出。
消费端应以恢复快照替换本地画面，随后只应用该快照之后的 `output` 和 `resize`。
快照已包含此前的画面变化，包括订阅开始时仍在合批的 PTY 输出。

`--control` 需要交互式 TTY。首次收到运行中快照前最多缓存 512 块或 64 KiB UTF-8 输入，
先到者为准，随后按顺序逐条发送。粘贴模式未知时丢弃括号粘贴和含 CR 或 LF 的多字符输入块，
单个回车仍作为按键处理。模式已知后，实时输入按 `raw` 透传（待发队列上限为 512 块或 1 MiB，
单次请求仍受常规限制）。队列溢出会结束观察并清空队列。断线、取消或失败会丢弃待发输入，
包括未结束的粘贴。恢复期间忽略按键，直至收到新的运行中快照。即使确认响应丢失也绝不重发输入。
Ctrl+C 在本地脱离，会话继续运行。

## 录制导出

`exportRecording` 是本地文件方法：

```json
{
  "path": "artifacts/session.recording.jsonl",
  "out": "session.gif",
  "format": "gif",
  "fromMarker": "login",
  "toMarker": "done",
  "everyMs": 100,
  "maxFrames": 120,
  "loop": 0
}
```

`format` 为 `cast`、`frames` 或 `gif`。`fromMs`/`toMs` 与 `fromMarker`/`toMarker` 为 `frames` 和 `gif`
选择包含端点的窗口；每一对内部互斥。`cast` 会拒绝区间字段，非 `gif` 格式会拒绝 GIF 专用字段。
marker 按 `name` 或 `label` 匹配，`toMarker` 取起点及之后的首次命中。
GIF 专用字段为 `minFrameMs`（20–5000）、`maxIdleMs`（50–30000）、`endHoldMs`（0–30000）、
`maxBytes`（4096–16777216）、`loop`（-1 或 0–65535）与 `showClicks`（布尔值，默认 false；在点击时刻的帧上叠加点击落点标记）。
`everyMs` 在 GIF 下最小 50，在 frames 下最小 100。
起点不能晚于终点，否则返回 `INVALID_ARGUMENT`。

`noInputMarkers` 和 `includeInputText` 仅用于 `cast`。`everyMs`、`atMarkers` 和 `maxFrames` 仅用于 `frames` 和 `gif`。
导出 `frames` 至少要指定采样间隔或 `atMarkers: true`。GIF 首帧超出预算时，默认保留该帧并设置 `truncated`，启用 `strictMaxBytes: true` 后改为返回 `EXPORT_FAILED`。

响应与 SDK 结果一致并附带 `format`。`frames` 与 `gif` 结果（以及 `frames.json`）在引擎回报时还包含
`renderer`（`"dom"` 或 `"webgl"`）：它是**导出结束时**观测到的实际后端，在关闭引擎前读取。若导出中途
WebGL 上下文丢失并回退 DOM，该字段会显示 `"dom"`，但此前已截取的帧仍可能是 WebGL 几何（GIF 画布保持
首帧尺寸）；需要所有帧使用同一后端时，请在稳定环境重新导出或显式使用 `renderer: "dom"`。`truncated`
反映帧数/字节限制，`sourceTruncated` 独立反映源录制截断。
窗口起点大于 0 时，GIF 导出会在内部从 t=0 预热重放，保留之前的文字与内联图片状态。
详见[录制](RECORDING.md#gif)。

## 精确定位

```json
{
  "id": "SESSION_UUID",
  "text": "Run",
  "region": { "x": 0, "y": 0, "width": 40, "height": 10 },
  "options": { "style": { "bold": true }, "selection": "unique" }
}
```

适用于 find / clickText。selection 支持 all、unique、first、last。
nth 从 0 起算，不能与非 all 选择同时使用。
匹配覆盖的每个字符格都须符合前景、背景、字重、斜体和下划线条件。
find 会为结果返回 frameId 与区域指纹。

clickText 还支持真实命中区：

```json
{
  "id": "SESSION_UUID",
  "text": "Collapse",
  "options": {
    "hitbox": { "right": 3 },
    "point": "right",
    "offset": { "x": 0, "y": 0 },
    "button": "left",
    "modifiers": { "shift": false }
  }
}
```

hitbox 以文字区域为基准向四周扩展；point 支持 center、left、right、top、bottom。
扩展区域或最终点击点越界时返回 INVALID_HITBOX，区域指纹覆盖完整命中区。
`clickText` 返回会话信息加 `target` 对象：`{ text, region, hitbox, point }`。`region` 是匹配文本范围，
`hitbox` 是扩展后的命中区，`point` 是最终点击的字符格。默认调用不截图，也不启动 Chromium。

`options.evidence` 显式开启视觉证据，默认全部关闭：

```json
{ "evidence": { "before": true, "after": true, "annotateTarget": true } }
```

`before` 在点击前截图，`after` 在点击后截图，`annotateTarget` 在点击前画面上绘制 `target.region`/
`target.hitbox` 高亮框与 `target.point` 落点十字，并写出独立的 `annotatedScreenshot`。
返回值携带 `evidence: { beforeScreenshot, afterScreenshot, annotatedScreenshot }`，每张截图包含
`path`、`width`、`height` 与 `frameId`。

证据分阶段采集：先取得点击前截图，再送达点击；成功路径在送达后立即采集点击后截图，最后才用点击前
画面生成请求的标注，因此标注耗时不会推迟瞬态点击后画面的截图。每一步完整取得后立即保留。若点击已经
送达，而后续证据步骤（点击后截图或标注）失败，`clickText` 会 reject 而不会把部分成功当作正常返回；
`TuiLensError.details` 携带 `ClickTextDeliveryDetails` 对象 `{ accepted: true, target, evidence }`。
`target` 与成功结果的对象相同；`evidence` 只包含失败前已完整取得的截图：

- 点击后截图失败时保留 `beforeScreenshot`。若请求过 `annotateTarget`，`clickText` 会在该失败路径上
  基于点击前画面尽力补做标注；补做成功则把 `annotatedScreenshot` 并入部分证据，仍抛出原始的点击后
  截图主错误。若补做标注也失败，主错误的 `code` 与双语消息保持不变，次要原因记录在
  `details.annotationError`。
- 点击后截图成功后标注失败时，保留 `beforeScreenshot` 与 `afterScreenshot`。
- 只请求 `after` 时 `evidence` 可能为 `{}`。

错误保留原始失败的 `code`、`messageZh` 与 `messageEn`；非 `TuiLensError` 的普通失败包装为 `INTERNAL`，
`messageZh` 与 `details.reason` 保留原始原因，`messageEn` 为通用英文内部错误，与 `errorRecord` 一致；
原始对象形式的 `details` 与上述字段合并保留，非对象形式的原始详情保存在 `causeDetails`。CLI 与 MCP
错误暴露同样的 `details`；场景报告按下文[录制](RECORDING.md#场景)的说明保留已恢复的证据和送达状态。
送达之前的失败（目标匹配、点击前截图或点击保护）不携带这些送达详情。

同步输出始终不提交时，`clickText` 还支持 `options.allowPendingFrame:true`。
这是显式读取未提交字符缓冲的逃生口，不保证 PNG 稳定；点击前仍重新校验目标区域指纹。
帧保护、普通观察和截图行为不变。

## 滚动导航

```json
{ "type": "scroll", "x": 20, "y": 10, "direction": "down", "unit": "page", "amount": 5 }
{ "type": "scroll", "x": 20, "y": 10, "to": "top" }
```

`unit:"page"` 将每页展开为当前终端行数。展开前的 `amount` 范围为 1～100。
`to:"top"`/`"bottom"` 在指定位置发送有界向上/向下滚轮事件序列，不能与 direction、unit、amount 同用。
这是应用级导航请求，不是历史绝对行号寻址。应用须启用字符格 SGR 鼠标上报；
应用的回滚容量和每次事件滚动行数仍生效。需要拖滚动条时用 drag，应用支持按键时也可用 Home、End、PageUp、PageDown。

`to:"top"`/`"bottom"` 会拆成 20 批、每批 100 个事件写入 PTY，批次之间让出事件循环。
事件总数不变，但不再是一次 20 KB 的突发写入，并且操作可以中途取消。
普通滚轮滚动仍是单次写入。

## 回滚区

```json
{ "id": "SESSION_UUID", "screenshot": false, "scrollback": 200 }
```

在 `snapshot.scrollback` 中返回视口上方的行，从旧到新，只包含文本（不含字符格）。
行数范围 1～5000；实际可用行数少于请求时 `scrollbackTruncated` 为 `true`。
适用于把历史交给终端回滚区、而不是在备用屏幕中重绘的应用。

## 终端能力画像

```json
{
  "command": "node",
  "args": ["app.mjs"],
  "renderer": "webgl",
  "terminalProfile": "kitty",
  "graphics": { "sixel": false, "kitty": true, "iterm": false }
}
```

CLI 相对路径以调用 shell 的工作目录为起点，MCP 相对路径以 stdio 服务进程的工作目录为起点。
此约定适用于启动参数 `cwd`、回放文件、视觉基线（含场景 compare 步骤）和性能基线文件。
省略 `cwd` 时，程序在该目录启动。终端 profile 的相对路径以启动目录为起点，程序参数原样传入。
CLI 的 `--cwd` 可覆盖规格文件中的 `launch.cwd`。

`terminalProfile` 接受内置 preset 键/名称或 JSON profile 路径。返回的会话通过 `terminalProfile`
给出解析后的名称。`graphics` 按单项覆盖图片协议。详见[终端能力画像](PROFILES.md)。

`renderer` 接受 `headless`（默认）、`dom` 或 `webgl`。`headless` 不加载 Chromium；显式
`dom`/`webgl`、启用图片协议，或首次截图/视觉比较会激活可视化层。返回会话始终反映实时状态，
因此可能从 `headless` 开始，之后变为 `dom`/`webgl`；`visualSyncDegraded: true` 表示懒加载时
有界回放窗口被截断。

按需激活视觉层时（首次截图、视觉比较、paint、字形探针或图片协议），若会话 renderer 为缺省、
`headless` 或 `webgl`，一律优先请求 WebGL。显式 `dom` 强制使用 DOM，保留为复现旧 DOM 基准的逃生口；
显式 `webgl` 立即尝试 WebGL。WebGL addon 缺失、上下文创建失败或上下文丢失时由运行时自动回退 DOM。
实际后端始终以返回会话与 `snapshot.render.renderer` 为准（回退后为 `dom`）。上下文丢失时页面运行时
立即释放 WebGL addon（不等待 xterm 的延迟通知）并通知 Node，使 `engine.renderer`、会话信息与截图几何
一起切换到 DOM。WebGL 使用整数格宽，
截图尺寸与渲染指纹可能与 DOM 不同；旧版本用默认 DOM 渲染器录制的视觉基准需要重录，或设置
`renderer: "dom"` 保持旧渲染。

## 键盘协议

`modes.keyboard` 反映应用协商到的键盘协议：

```json
{ "kitty": 1, "modifyOtherKeys": 2 }
```

- `kitty` 为 Kitty keyboard protocol 标志位（`CSI > flags u` 压栈、`CSI < n u` 弹栈、`CSI = flags ; mode u` 更新）。
  非零时带修饰的按键编码为 `CSI code ; modifier u`，例如 `Shift+Enter` 为 `\x1b[13;2u`。
- `modifyOtherKeys` 为 xterm XTMODKEYS 级别。级别 2 时，传统编码无法表达的
  `Shift+Enter`、`Ctrl+Space` 使用 `CSI 27 ; modifier ; code ~`。
- `Ctrl+字母` 即使在 `modifyOtherKeys` 下也保留传统 C0 字节（`Ctrl+a` → `\x01`），因为应用依赖这些字节。
- 未协商任何协议时，`Shift+Enter`、`Ctrl+Space` 会返回 `UNSUPPORTED_KEY`，而不是静默发送一个 `\r`。

## 保护操作与拖拽

```json
{
  "id": "SESSION_UUID",
  "action": { "type": "click", "x": 7, "y": 2 },
  "guard": { "frameId": 12 }
}
```

过期帧返回 STALE_FRAME。也可把 find 返回的区域与指纹传给
`guard.region = { bounds: match.region, fingerprint: match.fingerprint }`。
仅目标区域改变时返回 STALE_REGION，其他区域动画可继续。
`input` 和 `input-wait` 的 `--frame` 会与 JSON 中的 `guard.region` 同时生效。
如果与已有 `guard.frameId` 冲突，CLI 在发送输入前返回 `INVALID_ARGUMENT`。

```json
{
  "id": "SESSION_UUID",
  "action": {
    "type": "drag", "from": { "x": 2, "y": 3 }, "to": { "x": 20, "y": 3 },
    "steps": 10, "modifiers": { "shift": true }
  }
}
```

mouseDown/mouseUp 使用 x、y、button、modifiers。鼠标要求协商字符格 SGR，拖拽还需移动上报。

## 逐字输入

```json
{ "id": "SESSION_UUID", "action": { "type": "text", "text": "hello", "delayMs": 40 } }
```

`delayMs` 为可选字段，仅 `text` 动作接受：0–1000 的整数，默认 `0`。
为 `0` 或缺省时仍是一次性写入，与既有行为完全一致；大于 0 时按完整字素逐个写入，字素之间等待该时长，
中文、Emoji 与组合字素都不会被拆断。等待可在字素之间取消，进程退出或会话关闭时会立即结束。
等待在会话串行队列之外进行：字素间隔内输出消费、录制、`observe` 与退出处理照常运行，
回显按真实时间被消费并落盘，而不是等最后一个字素写完才集中冲刷；其他 `input()` 仍排在慢速输入之后，不会与之交错。
未显式传入 `timeoutMs` 时，排在后面的输入从轮到自己时才开始计时（排队等待本身以 40 秒为上限，会话关闭或进程退出时立即结束），
因此慢速逐字输入之后的普通按键或点击仍会被送达。`frameId` 与区域 guard 只在第一个字素写入前校验一次，打字过程中不再复核。
默认操作超时预算会扩大到预计打字时长加 10 秒；调用方显式传入 `timeoutMs` 时以调用方为准。
`字素数 × delayMs` 不能超过 30000 ms，否则在任何字素写入前就返回 `INVALID_ARGUMENT`。
录制与 `watch` 仍只记录一条 `input` 事件，在最后一个字素写完后写入；终端回显按真实时间间隔作为普通 `output` 事件到达。

CLI：`tuilens type <id> <文本> [--delay-ms <毫秒>]`，`input-wait` 同样透传该参数，且等待预算从输入被接受后才开始计时；
其他命令传入 `--delay-ms` 会返回 `INVALID_ARGUMENT`。场景的 `input` 步骤在 `text` 动作上接受 `delayMs`。

## 等待与比较

wait 可组合 text、stable、size、exited，全部条件同时成立才成功。
text 支持 region、style、count；afterFrameId 要求已应用状态比指定帧更新。
resize 后仅 size 条件不够，应加入新位置的可见内容条件。
stable 比较字符和样式，不比较图片像素。

在 Windows 上，ConPTY 可能在调整尺寸后重绘自己的视口。先缩小窗口再增加行数时，
已滚出视口的内容可能不会自动回到屏幕。如需保留这些行，请在缩小窗口前获取快照。

## 输入确认

```json
{
  "id": "SESSION_UUID",
  "action": { "type": "text", "text": "PING" },
  "wait": {
    "conditions": [{ "kind": "text", "text": "INPUT_RECEIVED" }],
    "timeoutMs": 10000
  },
  "screenshot": false
}
```

inputAndWait 只发送一次输入，不自动重发。空条件时等待至少一个新 frameId；
成功后返回 session、inputFrameId、cursorBefore、observation 和 elapsedMs。
显式等待 `exited` 时，进程收到输入后即使没有继续输出，也可以用退出事件确认输入。
超时返回 WAIT_TIMEOUT，并标明 accepted:true 与 inputFrameId。
启用截图时使用独立的有界采集预算，等待成功不会因截图超时而变成无法判断输入是否送达的失败。

cursor 条件可组合 x、y、visible、style、blink，全部字段按 AND 匹配。
observe/compare 的 cursor 可设为 hide（默认）或 show；快照始终返回光标元数据。
`observe.view` 可取 `compact`、`full`、`cells`、`styled` 或 `diff`，默认 `compact`。`compact` 裁剪行尾且省略
字符格，`full` 跳过 compact 行尾裁剪但不含字符格，`cells` 返回完整字符格。`diff` 必须提供 `fromFrameId`，
返回 `diff.changedLines`、`diff.changedRegion`、`diff.themeChanged`、`diff.styleChanges` 以及 resize/光标/模式
差异，不重复整屏文本；超出 16 帧环缓存时降级为 compact 全文并设 `diff.fallbackFull:true`。所有视图都必须显式传
`screenshot:true` 才会截图。行内插入或删除导致显示宽度变化时，`changedRegion` 会覆盖被右移的
共同后缀直至较宽行的行尾。命中 diff 时仍保留调用方显式请求的 `scrollback`，否则快照省略
视口文本与字符格。区域文本/样式等待先在引擎侧判断，命中后才返回轻量观察。
内置引擎按终端实际字符格宽度定位 Unicode 差异。仅提供文本的自定义引擎遇到不确定字宽时，差异区域覆盖整条变化行。
空 `cells` 字段在线上传输时省略：CLI/MCP 传输层对除 `cells` 外的所有视图去掉 `cells` 字段（SDK 直调 `observe`
时 `compact`、`full`、`styled`、`diff` 的 `cells` 为 `[]`）。

### 样式跟踪与 `view:"styled"`

样式跟踪按会话按需开启，并且只有 `view:"styled"` 观察完整成功（snapshot、region 校验、可选截图/落盘与取消检查全部
通过）时才提交。调用方的 Promise 可能在排队的观察仍在写文件时超时或被取消；每次 observe 尝试有自己的中止域，
controlled 等待失败或超时时立即 abort，pending 在提交 `styleTracking` 前再次检查该信号。失败的 styled 调用（引擎
snapshot 抛错、非法 region、截图抛错、截图 await 期间取消、PNG/JSON `writeFile` 期间取消或超时、`FRAME_PENDING`
超时/重试）不得为后续观察开启跟踪；只有调用方确实收到成功的 styled observation 才开启。首次成功 `styled` 之前，`compact`、`full`、`cells`、`diff` 不向引擎请求样式数据，保持旧输出且
不付出样式采集开销。一旦开启，该会话后续所有观察——直接 `compact`/`full`/`cells`/`diff`、`wait`/`inputAndWait` 内部
作为 diff 基线的观察、`watch` 帧——都会采集并随帧保留有效样式表，且此后每帧都持续付样式采集成本。常规界面通常远低于
1 ms，但大屏或逐格/逐 run 真彩色（高基数渐变或块噪声）最坏可达数十 ms/帧并有瞬态分配，因此长会话仅需文本时不要启用
`styled`。保留的样式表内存固定为每格一个打包 8 字节值（500×250 单帧约 0.95 MiB，16 帧历史约 15.3 MiB）。要用
`diff.styleChanges`，请先做一次 `styled` 观察（或使用其后的已跟踪帧作基线）。首次成功 `styled` 之前观察的帧从未跟踪、
没有样式表：以它为基线的 diff 退化为旧的纯文本比较，不输出 `styleChanges`、`themeChanged` 或 `baselineChanged`。
未开启跟踪的 `diff` 也保持旧的轻量路径：向引擎传 `cells:false`，文本 diff 仅靠进程内 `lineCells` 旁路；只有已开启
样式跟踪后的 `diff` 才请求目标字符格，用于目标字素对齐与 `text` 标签。

`observe.view:"styled"` 返回与 compact 相同的裁剪文本（`lines`/`text`；SDK 直调 `cells: []`，线上传输省略空
`cells` 字段）、`snapshot.theme`（`{foreground, background}`，当前终端默认前景/背景色，含 OSC 10/11 修改）、
`snapshot.baselineBackground`（投票选出的主背景基线，小写 hex，摘要 `fg`/`bg` 描述符相对它比较）以及
`snapshot.styles`：由无头核心采集的有界、按优先级选取的可读样式摘要，不启动浏览器。`theme`、`baselineBackground`、
`styles`、`stylesTruncated` 只由 `styled` 暴露；`compact`、`full`、`cells`、`diff` 全部剥离。每段
`{y, x, width, text, ...描述符}`；`width` 为显示列数（CJK/emoji 宽字符占 2 列），`text` 只裁剪 ASCII 空格
（U+0020）。与可见文本混合并被保留的段中，U+3000、NBSP 等非 ASCII 空白保留在 `text` 中且其列仍计入 `x`/`width`，
文本与几何自洽；被保留的纯空白段（反显、下划线或强调填充）`text` 恒为 `""`。输出按 row-major 排列。

主背景基线 `baselineBackground` 采用投票：反显格不投票。非反显格中，有可见非空白字形（`chars.trim() !== ""`）的格
计入其有效 bg 票；空白格仅在有效 bg 与 `theme.background` 的 RGB 最大通道差 `< MIN_FILL_CONTRAST`（24）时计入，
因此高对比空白填充不会篡位。票数最多的颜色胜出，但若 `theme.background` 的票数等于最大值则优先主题背景；否则取
最先达到最大值的颜色（Map 插入序），无票回退 `theme.background`。因此 12 列蓝填充 + 8 默认空白、6/6 平票、3 行反显
空白 + 1 行默认、整屏纯红空白填充、白底 app + 默认文字都能得到正确主背景而非强调色；app 自绘的 `#0f0f17` 同时在
文字格与贴近主题的空白格出现时仍能成为基线。

描述符相对有效基线：主题前景 + `baselineBackground`。`fg`/`bg` 为小写十六进制实际显示色（反显已折算）；
`bold`、`italic`、`underline`、`inverse: true` 为布尔标志。app 自绘统一底色因此不会在每个文本段重复 `bg`，只有与
基线不同的背景才报告 `bg`。真实终端主题默认色上的纯反显（有效 fg = 主题背景、有效 bg = 主题前景）只输出标志
（如 `{inverse:true}`），即使视口基线与 `snapshot.theme.background` 不同。

过滤使用统一的共享分类，先于评分，装饰动画不会挤占信号。反显/下划线段永远首先保留（包括空白、标点、线框、实心块）。
其余段：

- 线框/盲文（制表符绘制 U+2500–U+257F、盲文 U+2800–U+28FF 及空白）无论颜色一律丢弃。
- 实心块装饰（`fg === bg` 且只含空白、线框、块元素 U+2580–U+259F 或盲文）丢弃。
- 仅块元素（`BLOCK_ONLY`：块元素 U+2580–U+259F 与空白）的段：仅当是**显式着色或强调的非实心块**才保留：
  `fg !== bg`、`width >= MIN_BLOCK_WIDTH`（4 列）且满足 `fg !== themeFg || bg !== baseline || bold || italic` 之一，
  归为 `block` 段。4–5 列是低优先级装饰/小块（30）；`>= MIN_FILL_WIDTH`（6 列）是宽彩色块/进度条（85）；窄于 4 列
  （如单格真彩 `█` 噪声）丢弃；完全默认样式（fg=themeFg、bg=baseline、无 bold/italic）的 `████████` 宽块艺术即使
  够宽也丢弃。块固定 85/30，不是“取适用项最高”。
- 只有纯装饰 ASCII（`. - + * = # ~ _ | / \`，可夹杂空白，如 `. + #`）是噪声并丢弃；其余可打印 ASCII 标点
  （`! ? $ > % : , ; @ & ( ) [ ] { } < " '`）属于 text。
- `WORDLIKE` 只匹配字母/数字（`/[\p{L}\p{N}]/u`），emoji-only 不再算 text。非 ASCII 符号-only
  （`!WORDLIKE && !SEMANTIC_ASCII`：`● ○ ◉ ◆ ▲ ★ ☆ ✓ ✗ ✘ ❯ →`、全角 `！。`、`✔ ✖ ⚠`、emoji-only `🚀 ✅` 等）
  先检查显式装饰星点/烟花 denylist `DECORATIVE_SYMBOLS`
  （`✦✧✩✪✫✬✭✮✯✰✶✷✸✹✺✻✼✽✾✿❀❁❂❃❇✳✴✨⭐🌟💫💥`）：非反显/下划线的匹配段无论前景、背景或 bold 一律作为噪声丢弃
  （反显/下划线由调用方更高优先级规则保留）。其余非装饰 symbol-only 仅前景色/默认样式时保留为 `symbol` 段，优先级
  **35**（包括单字形 `● ✓ ✗ 🚀`）；非基线背景高亮 90、bold 80、italic 60；完全无样式 priority 0（摘要不取，diff 仍可
  分类）。`✅ PASS`、`ERROR` 等含字母数字的混合文本仍为 `text`。
- 其余含字母/数字或非装饰 ASCII 标点的段为 `text`，仅当至少满足 bold、italic、前景 != 主题前景、背景 != 基线之一时
  保留。
- 无反显/下划线的纯空白段仅作为强调填充保留，且必须是**非实心**背景（`fg !== bg`）：背景不同于视口主背景基线、
  `width >= MIN_FILL_WIDTH`（6 列）且与基线的 RGB 最大通道差 >= `MIN_FILL_CONTRAST`（24，范围 0–255）。因此
  `#0000ee` 上的 10 空格、`#005f87` 上的 12 空格、宽 `#0077ff` 色块保留，贴近基线的暗 padding/渐变、窄色块以及
  `fg === bg` 的实心亮色渐变空格全部丢弃。低于阈值的小色块/渐变与 denylist 星点属于图形，精确形状需截图；精确逐格
  颜色用 `view:"cells"`。

带背景、反显或下划线的段保留含空格的原始完整列范围；其余段裁掉首尾 ASCII 空格列。非 blank 段的 `text` 为裁掉首尾
ASCII 空格后的文本；被保留的纯空白段 `text` 为 `""`。

选择采用有界优先级 Top-K，分数按类别固定（不是跨类别“取适用项最高”）：反显 100、下划线 95、text/symbol 相对主背景
的背景高亮（`bgDiff`）90、强调填充或宽彩色块（`>= MIN_FILL_WIDTH`）85、加粗 80（含 symbol）、斜体 60（含 symbol）、
仅前景色的 `text` vivid 55 / muted 45、低信号前景-only `symbol` 35 / 窄彩色块（4–5 列）30。仅前景色文本用有效 fg 的
RGB 色度 `max(r,g,b)-min(r,g,b)`：`chroma >= 64` 为 vivid(55)，否则 muted(45)，所以红/绿状态字排在灰色 gutter/行号
之前。容量 `MAX_STYLE_RUNS`（128）的最小堆保留得分最高者，同分保留更早的 row-major 段。堆满后每个新的合格候选都会置
`snapshot.stylesTruncated:true`，且只有分数严格更高才替换当前最差者，因此后出现的高亮、蓝底填充、宽进度块、徽章或
加粗标题能替换早先低价值前景段。`finish` 时按优先级从高到低（同分先到先得）在 `MAX_STYLE_TEXT_CHARS`（4096 个 UTF-16
单元，按输出 `text` 计）预算内依次接纳：放不下的段被跳过并记为截断，但不阻塞后面仍能放下的更短段。低信号段
（`kind === "symbol"` 或 `kind === "block"` 且 `priority <= 35`）每帧额外最多接纳 `MAX_LOW_SIGNAL_RUNS`（24）条，超出者
跳过并置 `stylesTruncated:true`；bold/italic/bgDiff 的 symbol（80/60/90）与宽块（85）不受此上限约束。因此 denylist
之外的 emoji 刷屏最多占 24 条低价值摘要，永不会挤出 STATUS/选中段。最后把接纳的段恢复原始 row-major 顺序输出。恰好
用满（128 段、4096 字符）不算截断。`stylesTruncated:true` 时摘要是有损的：用 `view:"cells"` 获取精确逐格颜色/标志，
用 `find` 或带 `style` 的 `wait` 文本条件定位特定文本（CLI 用 `--json` 传原始 JSON 样式条件），或做区域截图
（`region` + `screenshot:true`）。像素级字形、内联图片以及低于填充/块阈值的小图形仍需显式截图。即使已开启跟踪，
`compact`、`full`、`cells`、`diff` 的输出也绝不包含 `theme`、`baselineBackground`、`styles`、`stylesTruncated`。

### 样式 diff

仅当基线与目标帧都带有保留的有效样式表时才比较样式。每项 `{y, x, width, before, after, text?}` 表示目标字素单位
中有效显示外观（fg、bg、bold、italic、underline；反显已折算进 fg/bg，单独的 inverse 标志不算变化）发生变化的段。
目标该行有字符格时，以 `width > 0` 的目标单元格为 lead 起点，单位覆盖 `[x, x+width)`：宽字符与其 `width=0`
续格是不可分割的一个单位，只输出 lead 字形。单位内任一列外观变化即视为变化：`before` 取基线该单位第一个不同列的
样式，`after` 取目标 lead 的样式。相邻变化单位若 before/after 外观相同则合并为一个原始 span
（`width = end - start`，累加 lead 字形而不重复续格）。缺少目标字符格或该行时回退为逐列精确比较、glyph 未知。

标签与 styled 一致只裁 ASCII 空格：`asciiTrimmed = glyphs.replace(/^ +| +$/gu, "")`，
`blankLike = /^\s*$/u.test(asciiTrimmed)`。非 blank span 输出 `text = asciiTrimmed`（因此可见文本前后包裹的
`\u3000`/NBSP 被保留，例如 `"　中　"`），blank-like span 不输出 `text`。diff 的 `text` 同样只裁 ASCII 空格。

glyph 已知的原始 span 先过共享 `classifyRun` 的可读性/分类过滤，才计入 changes、region、截断或 `unchanged`；
glyph 未知时保守保留为 high。`before` 或 `after` 含反显/下划线永远为 high。其余 `before`/`after` 属性分别相对各自帧
主题前景与基线分类，两侧都不可读才丢弃。线框/盲文与装饰 ASCII（忽略空白）丢弃；装饰星点/烟花 denylist
`DECORATIVE_SYMBOLS`（`✦ ✧ ✨ ⭐ 🌟 💫 💥` 等）命中即令该侧不可读，无论前景、背景或 bold；只有两侧都不可读时整段静默，反显/下划线仍优先保留。
非装饰 symbol-only 的前景变化（如 `●` 绿→红）为可读 `symbol`、属于 low（35）；非基线背景高亮（`bgDiff`，如 DevKit
`❯`）为 high，仅 bold/italic 的符号仍为 low。`ERROR`、`✅ PASS` 等含字母数字文本为 `text` 且 high。仅块元素的 span
沿用摘要规则：该侧字形须为块元素、`fg !== bg`、完整块游程 >= `MIN_BLOCK_WIDTH`，且显式着色/强调（`fg !== themeFg`、
`bg !== baseline`、bold 或 italic）；实心 `fg === bg` 与完全默认样式的块艺术不可读。非 blank span 在以下情况为
`high`：`kind=text`；反显/下划线；完整游程 `>= MIN_FILL_WIDTH` 的 `block`；或带 `bgDiff` 的 `symbol`。4–5 列窄彩色块与
非强调符号为 `low`。

块元素 span 按**完整连续块游程**而非本次变化增量宽度分档。可选第四参
`baseGlyphs?: readonly (readonly string[] | undefined)[]` 提供基线帧逐列字形（续格 `""`，未知行 `undefined`）。
`diffSnapshots` 从基线 `SnapshotFrame` 构造它：优先 `frame.lineCells?.get(y)`（复制并补空格到 `cols`）；否则
`lines[y]` 含非 ASCII 时该行保持 `undefined`，纯 ASCII 行按字符拆分并补空格。目标字形行来自 `targetCells[y]`
（`width === 0` → `""`，否则 `text`）。对每个块侧，extent helper 向左右扩展，统计单字符为块元素 U+2580–U+259F 且在该帧
packed 行中有效外观与边界列相同的连续列数（同色亮/暗进度段按完整游程计；每格不同真彩的 `█` 噪声每列只有宽 1）。
字形行或 `baseGlyphs` 未知时返回 `undefined`，回退 span 宽度（before 侧并回退目标字形）。真实引擎同字形亮蓝 8/暗灰 12
的 20 格进度更新到 8→9 只报告边界列 `x=8,width:1` 的前后前景色，反向同样；空格未填充进度 8→9、9→10 报告新填充列，
12→8 收缩报告让出的 4 列，8→0 消失报告移除的 8 列（before 侧需基线字形识别块游程才可读）。默认样式块艺术静默。

纯空白 span 仅在非实心背景时使用相对各自帧基线的强调填充：`before.fg !== before.bg` 且 `before.bg !== baseBaseline`
（或 after 对 `targetBaseline` 同理），RGB 最大通道差 `>= MIN_FILL_CONTRAST`。实心 `fg === bg` 渐变空格即使宽且高对比
也忽略。否则若 `before` 或 `after` 是非实心强调填充，就在该帧所在行向左右扩展，统计与对应背景相同的完整连续范围
（基线的 `fullWidthBefore`、目标的 `fullWidthAfter`，均包含本 span）。仅当 `max(fullWidthBefore, fullWidthAfter) >=
MIN_FILL_WIDTH` 时该空白 span 可读且为 `high`。随后仍只报告实际发生变化的列：8→12 增长报告新增的 `x=8..11` 四列
`before:{} → after:{bg}`；12→8 收缩报告这四列 `{bg} → {}`；右移 1 列报告左右各 1 列；整段换色报告全宽。低于完整宽度
阈值的填充、暗渐变、实心渐变空格与非强调背景变化保持静默。

准入分两档，防止低价值噪声抢占 128 段预算：所有可读 raw span 先分成 `high` 与 `low`；`high` 按 row-major 优先接纳至
`MAX_STYLE_CHANGES`（128），剩余名额再按 row-major 接纳 `low`，且 low 上限为
`min(remaining, MAX_LOW_SIGNAL_RUNS)`（最多 24 条）。任何可读候选未被接纳都置 `diff.styleChangesTruncated:true`。最终
`changes` 仍按原始 row-major 输出。`diff.changedRegion` 覆盖全部 `high`（即使 high 自身超出预算被截断）以及被接纳的
`low`；因预算或 24 条 low 上限未接纳的 low 不计入 `region`。未溢出时与旧行为等价。每格不同真彩的 `█` 渐变、`. + #`
星点、denylist `✦/✨/⭐`（即使 bold/bg）、实心块、线框与暗渐变不可读且完全静默；非装饰 symbol-only 前景变化
（`●` 绿→红）保持可读 low，在无 high 占用时可被接纳最多 24 条；宽彩色进度条为 high，窄 4–5 列彩色块或非强调符号仅为
low，不会挤掉后到的选中高亮/状态信号。

`before` 与 `after` 都相对基线帧主题 `base.theme`，始终存在（`{}` 表示默认）。当终端主题（OSC 10/11）变化使两帧
前景或背景不同时，diff 增加 `themeChanged: {before: {foreground, background}, after: {...}}`；即使没有任何可读单元格
变化，仅此一项也使 `unchanged:false`。此时 `after` 相对旧主题给出实际的新有效色，例如变亮背景上的默认文字为
`{}` → `{bg:"#fdf6e3"}`，反显主题变化也能与其 `{inverse:true}` 的 before 区分。当两帧都有样式表且
`baselineBackground`（小写比较）不同时，diff 增加 `baselineChanged: {before, after}`，即使没有任何 `styleChanges`
也使 `unchanged:false`——整屏/app 统一自绘底色切换（`#0f0f17` → `#202020`）因此始终可见。`styleChanges` 报告样式
变化，包括选中高亮移动、仅颜色状态切换等仅样式变化；文字与样式同时变化时同一区域可能同时出现在 `changedLines` 与
`styleChanges`。仅文字变化而外观不变（如默认样式文字）不产生 `styleChanges`。只扫描两帧重叠区域，resize 不会越界。
`styleChanges` 仅在非空时出现，`styleChangesTruncated` 仅在截断时出现。未向进程内旁路 `snapshotStyleGrid` 填入打包
样式表的自定义引擎没有样式 diff 数据：不输出 `styleChanges`、`themeChanged` 或 `baselineChanged`，`diff` 退化为旧的
纯文本比较。对于 `styled`，这类引擎仅在自身返回 `theme`、`baselineBackground`、`styles`、`stylesTruncated` 时原样
透传（旧 summary 引擎保持原有透传行为），否则 `styled` 退化为无样式字段的纯 compact 文本。

## MCP 资源与 Prompt

MCP 客户端可发现以下只读资源：

| URI | MIME | 内容 |
| --- | --- | --- |
| `tuilens://sessions` | `application/json` | 当前 MCP 实例持有的会话元数据。 |
| `tuilens://sessions/{id}/screen` | `text/plain` | 无浏览器内核读取的 compact 画面。 |
| `tuilens://sessions/{id}/screenshot` | `image/png` | 按需截图，读取上限 32 MiB。 |
| `tuilens://sessions/{id}/metrics` | `application/json` | 背压与协议计数。 |
| `tuilens://artifacts/{name}` | 按后缀 | artifact 读取，上限 16 MiB，严格路径限制。 |

artifact 名称相对于 `TUILENS_HOME/artifacts`。绝对路径、`..`、NUL 字节和符号链接逃逸会在
`resolve` 与 `realpath` 检查后被拒绝。Prompt 为 `tui_reproduce_bug` 与
`tui_visual_regression`，其描述和正文跟随 `TUILENS_LANG`。

## 自动终端应答

`protocolReplies.mode:"auto"` 只放行在 `maxLatencyMs`（默认 250）内匹配查询的已知应答。
`"forward"` 不过滤；`"suppress"` 丢弃完整 DA1/DA2、CPR/DSR 等已知应答。
suppress 保留无关输入，不再吞掉所有 PTY 输入。过滤针对渲染器应答分片；
应用在 cooked/echo 模式查询时，仍应优先修正应用 TTY 模式，或使用应用探测开关及启动时的 suppress。
可通过 metrics 查看转发/丢弃计数。suppress 不能替代应用正确的 TTY 模式处理。

```json
{
  "id": "SESSION_UUID",
  "options": {
    "baseline": "baseline.png",
    "region": { "x": 0, "y": 0, "width": 40, "height": 10 },
    "cursor": "hide",
    "pixelThreshold": 8, "maxDiffRatio": 0.001,
    "masks": [{ "x": 0, "y": 0, "width": 20, "height": 10 }]
  }
}
```

compare 的 region 为字符格，masks 为裁剪后 PNG 的像素。差异超限返回 pass:false、证据路径及非零 CLI 退出码。
