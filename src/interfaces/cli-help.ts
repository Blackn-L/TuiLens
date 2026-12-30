import { VERSION } from "../version.js";
import { resolveLocale } from "../core/i18n.js";
const HELP_EN = `TuiLens ${VERSION} - terminal observation and control for agents

Usage: tuilens <command> [session-id] [options]
All results are JSON; coordinates are zero-based character cells.

launch --cwd <path> [--terminal-profile kitty|wezterm|...|<JSON>]
       [--renderer headless|dom|webgl] [--record]
       [--clipboard off|write-only|read-write]
       [--protocol-replies auto|forward|suppress] [--protocol-reply-latency 250] -- <program> [args...]
                                     headless is the default; screenshots prefer WebGL, falling back to DOM;
                                     explicit dom/webgl activate Chromium immediately (dom forces DOM)
launch --json <JSON>                 also accepts --file <path> or --stdin
                                     launch starts a process. Use wait for an application prompt before automated input.
list [--all]                         list CLI sessions or inventory the shared daemon
handoff <id>                         issue a one-time token for a CLI-owned session
adopt --stdin                         read a JSON object with id and token to transfer a session to the CLI
observe <id> [--view compact|diff|full|cells|styled] [--from-frame <id>] [--screenshot] [--show-cursor] [--region x,y,w,h]
                                     styled returns compact text plus theme, baselineBackground and prioritized readable style runs (colors, bold/italic/underline, inverse) without a browser;
                                     it enables style tracking for later diff.styleChanges (later observations in this session keep paying style-collection cost; avoid for long text-only sessions);
                                     if stylesTruncated:true use view:"cells", a raw JSON find/wait style condition (--json), or a region screenshot; exact per-cell colors use view:"cells"
type <id> <text> [--delay-ms 0]      send text without submitting; --delay-ms types one grapheme at a time
paste <id> <text>                    use negotiated bracketed paste
key <id> Enter                       send a key or chord such as Ctrl+a
click <id> <x> <y>                   click a character cell
click-text <id> <text> [--nth 0]     require a unique match by default; JSON supports hitbox/point/offset
drag <id> <x1> <y1> <x2> <y2>        drag between cells; supports --shift/--ctrl/--alt
mouse-down / mouse-up <id> <x> <y>   press or release a mouse button
scroll <id> <x> <y> <up|down> [count] [--page]  scroll by line or page at a cell
scroll <id> <x> <y> --top / --bottom            jump to the start/end of scrollback
resize <id> <cols> <rows>            resize; wait separately for application layout
find <id> <text> [--region x,y,w,h]  locate wide-character text
wait <id> --text <text> [--region x,y,w,h] [--timeout 10000]
wait <id> --stable 250               wait for text and style stability
wait --json '{"id":"…","conditions":[…]}'  combine conditions with AND
input --json '{"id":"…","action":{…}}' [--frame <id>]   full low-level input interface
input-wait <id> <text> [--text expected] [--timeout 10000] [--screenshot] [--delay-ms 0]
                                        send one input and wait for a visible result; no automatic retry
metrics <id>                         counters without screenshots or full-screen reads
compare <id> --baseline <PNG> [--region x,y,w,h] [--show-cursor]  generate a visual diff and report
replay <recording> [--speed 0] [--at-ms <ms>] [--at-event <n>] [--no-screenshot]
                                      replay output offline; does not execute input or programs
                                      --at-ms/--at-event stop at a timeline point; --no-screenshot skips Chromium
doctor                               diagnose runtime, browser, PTY, storage and daemon state
probe [--font-file <path>] [--font-family <css>] [--strict-font]
                                     render fixed glyph samples and report font/grid fingerprints
watch <id> [--interval 250] [--timeout 0] [--control]  daemon-pushed JSONL screen stream; --control forwards terminal input
watch <id> --mode events [--no-output] [--no-input] [--include-input-text]
                                      stream raw ANSI output, redacted input, resize, marker and exit events
                                      short disconnects retry within the timeout. Events report gap then frame unless --no-output.
                                      --control buffers keys until first attach (512 chunks / 64 KiB), drops keys during recovery. Ctrl+C detaches.
mark <id> <name> [--label <text>] [--data <JSON>]  add a bounded marker to an active recording
export <recording> --format cast|frames|gif --out <path> [--every-ms <ms>] [--at-markers]
                                      [--from-ms <ms>|--from-marker <name>] [--to-ms <ms>|--to-marker <name>]
                                      [--min-frame-ms 80] [--max-idle-ms 1500] [--end-hold-ms 1000]
                                      [--max-frames 200] [--max-bytes <bytes>] [--strict-max-bytes] [--loop 0] [--show-clicks]
                                      [--no-input-markers] [--include-input-text]
                                      export asciicast v2 (.cast), bounded PNG frames or an animated GIF
                                      range flags apply to frames and gif; --loop=-1 disables looping
                                      --show-clicks marks click landing points; gif only
scenario --file <JSON> [--html <path>] [--junit <path>]
                                     run a declarative scenario, retain failure evidence and release the session
                                     the spec may include profiles:[...] to run a terminal matrix
perf --file <JSON> [--baseline <JSON>] [--write-baseline <JSON>] [--html <path>]
       [--junit <path>] [--max-regression 0.15] [--allow-env-mismatch]
                                     performance scenario: multi-round sampling, process-tree memory,
                                     baseline comparison and regression gating
                                     the spec may include profiles:[...] for a comparison table
close <id>                           release one session
shutdown                             close all sessions and stop the local service (run before a Windows global upgrade)
mcp                                  start the MCP stdio interface
mcp-config [--client json|codex|claude-code|cursor|gemini] [--mode global|npx|absolute]
               [--prompt]
                                     print copy-paste MCP client configuration;
                                     --prompt prints a setup prompt to paste into an agent
report <result.json|recording.jsonl> --out <report.html>
                                     render a zero-dependency offline evidence report

Environment: TUILENS_HOME sets runtime data; TUILENS_BROWSER_PATH selects Chrome/Chromium;
TUILENS_FONT_FILE pins a screenshot font file; TUILENS_FONT_FAMILY overrides the fallback stack;
TUILENS_LANG selects en or zh-CN (default: en); TUILENS_PTY_WORKER=1 isolates node-pty;
TUILENS_IPC_TIMEOUT_MS optionally bounds IPC waits (default: no fixed cap).
The local IPC service starts on demand and exits after 10 idle minutes (TUILENS_DAEMON_IDLE_MS).
Observation has overhead and is not a zero-cost performance probe.
`;

const HELP_ZH = `TuiLens ${VERSION} — 面向 Agent 的终端观察与操作

用法：tuilens <命令> [会话 ID] [参数]
所有结果为 JSON；坐标从 0 起算、以字符格计量。

launch --cwd <路径> [--terminal-profile kitty|wezterm|...|<JSON>]
       [--renderer headless|dom|webgl] [--record]
       [--clipboard off|write-only|read-write]
       [--protocol-replies auto|forward|suppress] [--protocol-reply-latency 250] -- <程序> [参数...]
                                     默认 headless；截图视觉层优先 WebGL，不可用回退 DOM；
                                     显式 dom/webgl 立即激活 Chromium（dom 强制 DOM）
launch --json <JSON>                 也可使用 --file <文件> 或 --stdin
                                     launch 启动进程。自动化输入前请用 wait 确认应用提示已出现。
list [--all]                        列出 CLI 会话，或查看共享 daemon 的会话概况
handoff <id>                        为 CLI 持有的会话签发一次性交接令牌
adopt --stdin                       从标准输入读取含 id 和 token 的 JSON 对象，将会话交给 CLI
observe <id> [--view compact|diff|full|cells|styled] [--from-frame <id>] [--screenshot] [--show-cursor] [--region x,y,w,h]
                                     styled 以文本返回 compact 画面、主题默认色、baselineBackground 与按信号优先级选取的可读样式摘要（颜色/强调/反显），无需浏览器；
                                     会开启会话样式跟踪供后续 diff.styleChanges 使用（该会话后续观察持续付样式采集成本；长会话仅需文本时不要启用）；
                                     若 stylesTruncated:true，改用 view:"cells"、用 --json 传样式条件的 find/wait，或区域截图；精确逐格颜色用 view:"cells"
type <id> <文本> [--delay-ms 0]      输入文本，不自动提交；--delay-ms 按完整字素逐字输入
paste <id> <文本>                    使用已协商的括号粘贴
key <id> Enter                      按键或 Ctrl+a 等组合键
click <id> <x> <y>                   点击字符格
click-text <id> <文本> [--nth 0]      默认要求唯一匹配，防止重名误点；JSON 支持 hitbox/point/offset
drag <id> <x1> <y1> <x2> <y2>        带坐标拖拽；支持 --shift/--ctrl/--alt
mouse-down / mouse-up <id> <x> <y>   独立按住/松开
scroll <id> <x> <y> <up|down> [数量] [--page]  在指定位置按行或按页滚动
scroll <id> <x> <y> --top / --bottom         一次定位到回滚区首/尾
resize <id> <列数> <行数>            变更尺寸，应用重排另行等待
find <id> <文本> [--region x,y,w,h]   定位宽字符文本
wait <id> --text <文本> [--region x,y,w,h] [--timeout 10000]
wait <id> --stable 250               等待区域文字与样式稳定
wait --json '{"id":"…","conditions":[…]}'  组合 AND 条件
input --json '{"id":"…","action":{…}}' [--frame <编号>]   完整低层操作接口
input-wait <id> <文本> [--text 确认文本] [--timeout 10000] [--screenshot] [--delay-ms 0]
                                        发送一次输入并等待可见结果，不自动重发
metrics <id>                        无截图、无全屏读取的计数
compare <id> --baseline <PNG> [--region x,y,w,h] [--show-cursor]  生成视觉差异和报告
replay <录制文件> [--speed 0] [--at-ms <毫秒>] [--at-event <序号>] [--no-screenshot]
                                      离线回放输出，不执行输入或程序
                                      --at-ms/--at-event 停在时间轴中间点；--no-screenshot 不启动 Chromium
doctor                               诊断运行时、浏览器、PTY、存储和 daemon 状态
probe [--font-file <路径>] [--font-family <CSS>] [--strict-font]
                                     渲染固定字形样本并报告字体/网格指纹
watch <id> [--interval 250] [--timeout 0] [--control]  服务端推送的 JSONL 实时画面流；--control 转发终端输入
watch <id> --mode events [--no-output] [--no-input] [--include-input-text]
                                      推送原始 ANSI 输出、脱敏输入、resize、marker 与 exit 事件
                                      短暂断线在剩余超时内重试。events 输出 gap，恢复时输出 frame（--no-output 隐藏画面）。
                                      --control 首次挂载前缓存按键（512 块 / 64 KiB），恢复期间丢弃按键，Ctrl+C 脱离。
mark <id> <名称> [--label <文本>] [--data <JSON>]  向正在进行的录制写入有界业务标记
export <录制文件> --format cast|frames|gif --out <路径> [--every-ms <毫秒>] [--at-markers]
                                      [--from-ms <毫秒>|--from-marker <名称>] [--to-ms <毫秒>|--to-marker <名称>]
                                      [--min-frame-ms 80] [--max-idle-ms 1500] [--end-hold-ms 1000]
                                      [--max-frames 200] [--max-bytes <字节>] [--strict-max-bytes] [--loop 0] [--show-clicks]
                                      [--no-input-markers] [--include-input-text]
                                      导出 asciicast v2（.cast）、有上限的 PNG 序列帧或动图 GIF
                                      区间参数适用于 frames 与 gif；--loop=-1 表示不循环
                                      --show-clicks 叠加点击落点标记，仅适用于 gif
scenario --file <JSON> [--html <路径>] [--junit <路径>]
                                     执行声明式场景，失败留证并释放会话
                                    规格可含 profiles:[...]，按终端 profile 运行矩阵
perf --file <JSON> [--baseline <JSON>] [--write-baseline <JSON>] [--html <路径>]
       [--junit <路径>] [--max-regression 0.15] [--allow-env-mismatch]
                                     性能场景：多轮采样、进程树内存、基线比较与劣化判定
                                    规格可含 profiles:[...]，输出按 profile 的对比表
close <id>                          释放一个会话
shutdown                            关闭所有会话并停止本机服务（Windows 全局升级前运行）
mcp                                 启动 MCP stdio 接口
mcp-config [--client json|codex|claude-code|cursor|gemini] [--mode global|npx|absolute]
               [--prompt]
                                     输出可直接复制的 MCP 客户端配置；
                                     --prompt 输出一段可粘贴给 Agent 的接入提示词
report <结果.json|录制.jsonl> --out <报告.html>
                                     离线生成零外部依赖的证据报告

环境：TUILENS_HOME 指定运行数据；TUILENS_BROWSER_PATH 指定 Chrome/Chromium；
TUILENS_FONT_FILE 固定截图字体文件；TUILENS_FONT_FAMILY 覆盖回退字体栈；
TUILENS_LANG 选择 en 或 zh-CN（默认 en）；TUILENS_PTY_WORKER=1 隔离 node-pty；
TUILENS_IPC_TIMEOUT_MS 可限制 IPC 等待（默认不设固定上限）。
本机 IPC 服务按需启动，空闲 10 分钟后退出（TUILENS_DAEMON_IDLE_MS）。
功能观察有开销，不能当作零开销性能探针。
`;

export function helpText(): string {
  return resolveLocale() === "zh-CN" ? HELP_ZH : HELP_EN;
}
