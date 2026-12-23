# TuiLens MCP 接入指南

[English](../MCP-SETUP.md) · [简体中文](MCP-SETUP.md)

TuiLens 通过 MCP stdio 服务提供终端自动化能力。MCP 客户端会把 `tuilens mcp` 作为子进程启动，
不存在可连接的 URL 或端口。请在终端会话实际运行的机器上安装 TuiLens。

## 环境要求

- Node.js 22 或更高版本。
- Windows、Linux 或 macOS（实验性）。
- **纯文本会话不需要浏览器。**
- 截图、图片协议和视觉比较需要 Chrome、Edge 或 Chromium。没有系统浏览器时再安装 Playwright
  Chromium：

  ```sh
  npx playwright-core install chromium
  ```

- `node-pty` 没有可用预编译包时，需要对应平台的 C++ 构建工具。

## 安装

在 Windows 上升级已有的全局安装时，请[先停止 daemon，再更新](GETTING-STARTED.md#windows-全局升级)。首次全局安装可运行以下命令。

```sh
npm install -g tuilens
tuilens doctor
```

免全局安装：

```sh
npx -y tuilens doctor
npx -y tuilens mcp
```

pnpm 10+ 默认阻止依赖运行构建脚本。安装后批准 `node-pty`：

```sh
pnpm add -g tuilens
pnpm approve-builds -g
```

在提示中选择 `node-pty`。如果 TuiLens 是项目依赖，在项目目录运行 `pnpm approve-builds`。

`tuilens doctor` 会检查 Node.js、平台支持、浏览器发现、`node-pty`、存储权限和 daemon 状态，
但不会启动 daemon。退出码 1 表示存在错误级检查失败。

## 生成客户端配置

优先让 `mcp-config` 生成命令和路径：

```sh
tuilens mcp-config --client codex
tuilens mcp-config --client claude-code
tuilens mcp-config --client cursor
tuilens mcp-config --client gemini
tuilens mcp-config --client json
```

启动模式：

- `--mode global`（默认）：命令 `tuilens`，参数 `["mcp"]`。适用于全局安装。
- `--mode npx`：命令 `npx`，参数 `["-y", "tuilens", "mcp"]`。不需要全局安装。
- `--mode absolute`：输出 `process.execPath` 和已安装 `cli.js` 的绝对路径。适用于 Cursor、
  Claude Desktop 等不继承 shell `PATH` 的 GUI 客户端。

示例：

```sh
tuilens mcp-config --client codex --mode global
tuilens mcp-config --client json --mode absolute
```

## 让 Agent 自行接入

`--prompt` 输出一段自包含的提示词，直接粘贴给 Agent 即可。Agent 会检查运行环境、用 `mcp-config`
生成配置、在向你展示改动后只写入 `tuilens` 这一个条目，并提醒你重启客户端。重启后它会用
一个 `node -i` 会话跑冒烟测试并汇报结果。

```sh
npx -y tuilens mcp-config --client codex --mode npx --prompt
```

提示词文案与其他部分一样跟随 `TUILENS_LANG`。不传 `--client` 时输出通用提示词，让 Agent 自行
判断自己运行在哪个客户端；如果是上面列出的客户端之一，它会提示你用对应的 `--client` 重新生成。
`--mode` 会透传到提示词里：不传时提示词假定全局安装，对只通过 npx 使用 TuiLens 的用户来说是错的。

提示词无法让工具出现在当前会话里。TuiLens 是 stdio server，所有客户端都只在启动时加载 MCP
配置，所以 Agent 会在写完文件后停下来，在下一个会话里再验证。提示词还会要求 Agent 先备份文件、
保留其他 server 和键、只在用户同意时安装软件包、绝不把 daemon 暴露到网络。如果 Agent 没有写
文件的权限，它会把配置展示出来让你手工粘贴。

## 客户端配置

### Codex

```sh
tuilens mcp-config --client codex
```

把输出的 TOML 写入 Windows 的 `%USERPROFILE%\.codex\config.toml`，或 Linux/macOS 的
`~/.codex/config.toml`：

```toml
[mcp_servers.tuilens]
command = "tuilens"
args = ["mcp"]
```

如果 GUI 或沙箱化的 Codex 进程找不到 `tuilens`，改用：

```sh
tuilens mcp-config --client codex --mode absolute
```

修改后重启 Codex。

### Claude Code

```sh
tuilens mcp-config --client claude-code
```

生成的命令形式：

```sh
claude mcp add --scope user tuilens -- tuilens mcp
```

需要免全局安装或修复 GUI `PATH` 时，分别使用 `--mode npx` 或 `--mode absolute`。
添加后重启 Claude Code 或新开会话。

### Cursor

```sh
tuilens mcp-config --client cursor
```

把 JSON 粘贴到 `~/.cursor/mcp.json`，或项目级 `.cursor/mcp.json`：

```json
{
  "mcpServers": {
    "tuilens": {
      "command": "tuilens",
      "args": ["mcp"]
    }
  }
}
```

Cursor 是 GUI 客户端。如果报 `spawn tuilens ENOENT`，重新用 `--mode absolute` 生成配置。

### Gemini CLI

```sh
tuilens mcp-config --client gemini
```

把 `mcpServers` JSON 粘贴到 `~/.gemini/settings.json`（用户级）或
`.gemini/settings.json`（项目级）。接受标准 `mcpServers` 配置的其他客户端也可使用同样结构。

### 其他客户端

```sh
tuilens mcp-config --client json
```

保持 `command` 与 `args` 不变，只替换配置文件位置即可。

## 推荐 Agent 主循环

MCP 初始化 instructions 和工具描述会提示 Agent 使用：

```text
terminal_launch
  -> terminal_observe(view:"compact")       # 保存 snapshot.frameId
  -> terminal_inputAndWait                  # 只发送一次输入并等待证据
  -> terminal_observe(view:"diff",
       fromFrameId:<上一次 frameId>)        # 只返回变化和元数据
  -> terminal_close
```

只有明确的视觉检查才传 `screenshot:true`。纯文本或识图较弱的模型建议走无浏览器的样式分支：先用
`terminal_observe(view:"styled")` 起始，并把这次 styled 的 `snapshot.frameId` 作为样式 diff 基线保存（首次 styled 之前
观察的 compact 帧没有样式数据）。它返回
compact 文本、`theme` 主题默认色、`baselineBackground`（投票得到的实际主背景基线，摘要 `fg`/`bg` 相对它描述）与
按优先级选取的有界样式摘要。只有完整成功的 styled 调用才提交跟踪；失败、被取消或超时（包括 pending 截图/落盘写入
期间取消或超时）都不会提交。装饰星点/烟花（`✦ ✨ ⭐ …`）与完全默认样式的块艺术被排除，`fg===bg` 实心渐变空格不算
强调填充；非装饰前景-only 符号/emoji（`● ✓ ✗ 🚀`）或窄彩色块属低信号段，摘要/diff 最多接纳 24 条，不会挤占状态或
选中高亮。随后用同一个 `frameId` 或之后任意已跟踪帧（例如 `terminal_inputAndWait` 返回的
compact 观察）来观察样式变化：

```text
terminal_observe(view:"styled")              # 成功后开启样式跟踪；保存这次 styled 的 snapshot.frameId
  -> terminal_inputAndWait                   # observation.snapshot.frameId 也是已跟踪帧
  -> terminal_observe(view:"diff",
       fromFrameId:<styled 的 frameId 或之后的已跟踪帧>)
```

`diff.styleChanges` 报告样式变化，包括选中高亮移动、仅颜色状态切换等仅样式变化；文字同时变化时同一区域可能同时
出现在 `changedLines` 与 `styleChanges`。`diff.themeChanged` 报告 OSC 10/11 主题变化，`diff.baselineChanged` 报告
主背景基线变化（例如整屏 app 自绘底色切换），即使没有 styleChanges 也会报告。首次成功 `styled` 之前观察的帧没有
样式表，以它为基线只会得到纯文本 diff；需要样式 diff 时始终从 `styled` 或其后的帧开始。**成本披露**：首次 styled
成功后，该会话后续所有观察——compact、`wait`、`inputAndWait` 与 `watch`——每帧都持续付样式采集成本。常规屏远低于
1 ms，但大屏或逐格/逐 run 真彩色最坏可达数十 ms/帧并有瞬态分配；长会话仅需文本时不要启用 styled。保留内存仍是
打包的每格 8 字节（500×250×16 帧约 15.3 MiB）。若 `snapshot.stylesTruncated` 为 `true`，说明摘要达到段数/字符
预算：降级为 `view:"cells"` 读取精确逐格颜色/标志、用 `terminal_find` 或带 `style` 的 `terminal_wait` 文本条件定位
特定文本，或截取 `region` 区域截图。像素级字形、内联图片以及低于阈值的彩色小块/符号仍需显式截图；精确逐格颜色与
标志用 `view:"cells"`。`diff.styleChanges` 对进度块 span 按完整连续块游程分档（同字形亮/暗进度或空格未填充进度的
小步更新只报告实际变化列），并在高优先级 text、强调填充、宽块与选中高亮之后，最多接纳 24 条低信号符号/窄块变化。
可重复流程用 `terminal_scenario`，延迟或内存测量用 `terminal_perf`。简单非交互命令仍应使用普通 shell。

## Resources 与 Prompts

MCP 服务提供只读资源：

| URI                                  | 内容                                               |
| ------------------------------------ | -------------------------------------------------- |
| `tuilens://sessions`                 | 当前 MCP 实例持有的会话元数据。                    |
| `tuilens://sessions/{id}/screen`     | 无浏览器的 compact 文本画面。                      |
| `tuilens://sessions/{id}/screenshot` | 当前 PNG，32 MiB 上限。                            |
| `tuilens://sessions/{id}/metrics`    | 背压、队列与协议应答计数。                         |
| `tuilens://sessions/{id}/clipboard`  | 只读 OSC 52 内存虚拟剪贴板，绝不触碰宿主机剪贴板。 |
| `tuilens://artifacts/{name}`         | 报告、差异图、截图或录制，16 MiB 上限。            |

artifact 名称必须相对于 `TUILENS_HOME/artifacts`。绝对路径、`..`、NUL 字节和符号链接逃逸会在
`resolve` 与 `realpath` 两层包含检查后被拒绝。

Prompts：

- `tui_reproduce_bug`
- `tui_visual_regression`

Prompt 文案和描述跟随 `TUILENS_LANG`（默认英文，`zh-CN` 为中文）。

## 进度与取消

客户端提供 `_meta.progressToken` 时，`wait`、`inputAndWait`、`replay`、`scenario` 和 `perf`
会转发真实服务端进度。通知包含 `progress` 与 `total`，不使用固定心跳。
取消 MCP 请求会中止对应的 daemon 操作。

## 验证接入

重启客户端后：

1. 确认工具列表包含 `terminal_launch`、`terminal_observe`、`terminal_inputAndWait`、
   `terminal_wait`、`terminal_compare`、`terminal_scenario`、`terminal_perf` 和
   `terminal_close`。
2. 用以下参数调用 `terminal_launch`，启动一个小型 Node.js 程序：

   ```json
   {
     "command": "node",
     "args": ["-e", "process.stdout.write('READY\\n');setInterval(()=>{},1000)"],
     "cols": 80,
     "rows": 16
   }
   ```

3. 复制启动结果中的 `id`，填入 `terminal_wait` 的参数，等待程序绘制画面。

   ```json
   { "id": "<会话 ID>", "conditions": [{ "kind": "text", "text": "READY" }] }
   ```

4. 用 `{"id":"<会话 ID>"}` 调用 `terminal_observe`。接入成功时，返回的
   `snapshot.lines[0]` 为 `READY`。用同一 ID 调用 `terminal_close` 结束会话。

纯文本观察不需要浏览器。截图请求会激活 Chromium 并返回实际 `renderer`；按需视觉层优先使用 WebGL，
WebGL 不可用时自动回退 DOM（显式 `renderer:"dom"` 强制 DOM）。没有浏览器时截图失败，
但文本观察仍然可用。

## 多 Agent 协作

每个 MCP stdio 实例持有自己启动或接手的会话，底层 IPC 空闲重连后仍保留归属。多个 Agent
共用同一个 MCP 实例时也共享该实例的会话。`terminal_list` 和 `tuilens://sessions`
默认只列出当前实例持有的会话。用 `terminal_list` 传入 `{"includeAll":true}` 可查看整个 daemon
的会话概况。操作其他实例持有的会话会返回 `SESSION_NOT_OWNED`。

交接前先结束会话上正在执行的操作，然后按以下顺序移交。

1. 当前持有者用会话 ID 调用 `terminal_handoff`，将 ID 和返回的令牌交给接手方。重新签发会使前一枚令牌失效。
2. 接手方用 `{"id":"<会话 ID>","token":"<令牌>"}` 调用 `terminal_adopt`。成功后令牌失效，操作权和断开时的清理责任同时转移。收到 `SESSION_BUSY` 时，等待在途操作完成后可用同一枚令牌重试。
3. 接手成功前请保持原 MCP 实例连接。MCP 正常断开时会释放它仍持有的会话。强制终止 MCP 进程可能留下运行中的会话。可用 `tuilens list --all` 查看状态，待同一 daemon 上的其他工作结束后，再用 `tuilens shutdown` 释放剩余会话。

多次 CLI 调用共用独立的 CLI 身份，脚本可以跨命令继续操作 CLI 会话。旧版 MCP 适配器也使用这个 CLI 身份，每个适配器升级后才会拥有独立身份。
从 CLI 移交时用 `tuilens handoff <id>`，接手时用 `tuilens adopt --stdin` 传入上述 JSON。
会话归属校验覆盖实时终端操作。共享产物目录中的录制、截图等文件仍遵循本机用户的文件权限。

默认会话额度为 8，可用 `TUILENS_MAX_SESSIONS` 调整。额度满时只回收最旧的已退出会话，
不会抢占运行中的会话。

## 常见问题

| 现象                                                 | 可能原因                                 | 处理方式                                                                                                                          |
| ---------------------------------------------------- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `spawn tuilens ENOENT`                               | GUI 客户端没有继承 shell `PATH`          | 使用 `tuilens mcp-config --client <客户端> --mode absolute`                                                                       |
| `Cannot find module .../cli.js`                      | 绝对配置指向已删除的安装                 | 重新安装 TuiLens 并用 `--mode absolute` 重新生成                                                                                  |
| Windows 上 npm 重命名全局 `tuilens` 目录时报 `EBUSY` | 正在运行的 daemon 可能仍占用 ConPTY 文件 | 等活动任务结束，运行 `tuilens shutdown`，待 daemon 退出后重试安装。[Windows 升级步骤](GETTING-STARTED.md#windows-全局升级)        |
| 升级后会话归属鉴权失败                               | 旧版 daemon 仍在运行                     | 完成现有工作后运行 `tuilens shutdown`，用新版程序重启 MCP 客户端。并行使用两个版本时，请分别使用独立的安装目录和 `TUILENS_HOME`。 |
| 重启后没有工具                                       | 客户端没有重新加载 MCP 配置              | 重启客户端或新开会话                                                                                                              |
| `node-pty` 安装失败                                  | pnpm/npm 阻止了构建脚本，或缺少 C++ 工具 | 用 `pnpm approve-builds -g` 批准 `node-pty`，或安装构建工具                                                                       |
| 浏览器启动失败                                       | 没有检测到 Chrome/Edge/Chromium          | 安装浏览器或运行 `npx playwright-core install chromium`                                                                           |
| 相对命令找不到                                       | 客户端工作目录与 shell 不同              | 在工具参数中使用绝对 `cwd` 和程序路径                                                                                             |
| `mcp` 看起来一直挂起                                 | stdio 服务正在等待 JSON-RPC 输入         | 通过 MCP 客户端测试，不要当成交互式命令                                                                                           |
| 不确定环境是否就绪                                   | 运行时、PTY、存储或 daemon 状态异常      | 运行 `tuilens doctor`                                                                                                             |

## 安全

MCP 服务可以用当前用户权限启动任意本地程序。只安装可信包，并在运行场景前检查其内容。

传输只在本机进行：Windows 使用命名管道，Linux 使用 abstract Unix socket，macOS 使用带本地
令牌的私有 Unix socket。没有公开的 HTTP/SSE 控制端点，不要把 daemon socket 暴露给其他机器。

CLI 与 MCP 参数格式见[协议示例](PROTOCOL.md)。
