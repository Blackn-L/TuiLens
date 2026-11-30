import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveLocale, type Locale } from "../core/i18n.js";
import { TuiLensError } from "../core/errors.js";
import { MIN_NODE_MAJOR } from "../core/node-version.js";
import { MCP_TOOL_NAMES, type McpMethod } from "./mcp-tools.js";

export const MCP_CONFIG_CLIENTS = ["json", "codex", "claude-code", "cursor", "gemini"] as const;
export const MCP_CONFIG_MODES = ["global", "npx", "absolute"] as const;

export type McpConfigClient = (typeof MCP_CONFIG_CLIENTS)[number];
export type McpConfigMode = (typeof MCP_CONFIG_MODES)[number];
export type McpConfigFormat = "json" | "toml" | "command";

export interface McpConfigOptions {
  client?: string;
  mode?: string;
  execPath?: string;
  cliPath?: string;
}

export interface McpConfigResult {
  client: McpConfigClient;
  mode: McpConfigMode;
  format: McpConfigFormat;
  content: string;
}

interface ServerCommand {
  command: string;
  args: string[];
}

export function buildMcpConfig(options: McpConfigOptions = {}): McpConfigResult {
  const typedClient = parseClient(options.client ?? "json");
  const typedMode = parseMode(options.mode ?? "global");
  const command = serverCommand(typedMode, options);
  if (typedClient === "codex") {
    return {
      client: typedClient,
      mode: typedMode,
      format: "toml",
      content: codexToml(command),
    };
  }
  if (typedClient === "claude-code") {
    return {
      client: typedClient,
      mode: typedMode,
      format: "command",
      content: `claude mcp add --scope user tuilens -- ${[command.command, ...command.args].map(shellArg).join(" ")}`,
    };
  }
  return {
    client: typedClient,
    mode: typedMode,
    format: "json",
    content: JSON.stringify({ mcpServers: { tuilens: command } }, null, 2),
  };
}

function serverCommand(mode: McpConfigMode, options: McpConfigOptions): ServerCommand {
  if (mode === "global") return { command: "tuilens", args: ["mcp"] };
  if (mode === "npx") return { command: "npx", args: ["-y", "tuilens", "mcp"] };
  for (const value of [options.execPath, options.cliPath]) {
    if (value !== undefined && /[\r\n]/u.test(value)) {
      throw new TuiLensError(
        "INVALID_ARGUMENT",
        "--mode absolute 的路径不能包含换行符",
        undefined,
        "Paths for --mode absolute must not contain line breaks."
      );
    }
  }
  return {
    command: options.execPath ?? process.execPath,
    args: [resolve(options.cliPath ?? fileURLToPath(new URL("./cli.js", import.meta.url))), "mcp"],
  };
}

function codexToml(command: ServerCommand): string {
  return [
    "[mcp_servers.tuilens]",
    `command = ${JSON.stringify(command.command)}`,
    `args = [${command.args.map((arg) => JSON.stringify(arg)).join(", ")}]`,
  ].join("\n");
}

function shellArg(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/u.test(value)) return value;
  if (process.platform === "win32") return `"${value.replace(/"/gu, '\\"')}"`;
  return `'${value.replace(/'/gu, "'\\''")}'`;
}

/** Where each known client persists stdio MCP server definitions. */
const CLIENT_TARGETS: Record<
  Exclude<McpConfigClient, "json">,
  { user: string; project?: string; format: "toml" | "json" | "command" }
> = {
  codex: { user: "~/.codex/config.toml", format: "toml" },
  "claude-code": { user: "claude mcp add --scope user", format: "command" },
  cursor: { user: "~/.cursor/mcp.json", project: ".cursor/mcp.json", format: "json" },
  gemini: { user: "~/.gemini/settings.json", project: ".gemini/settings.json", format: "json" },
};

const CLIENT_DISPLAY_NAMES: Record<McpConfigClient, string> = {
  json: "a generic mcpServers client",
  codex: "Codex",
  "claude-code": "Claude Code",
  cursor: "Cursor",
  gemini: "Gemini CLI",
};

/** Tools the smoke test depends on; the prompt must never reference a tool that does not exist. */
const SMOKE_TEST_TOOLS = ["launch", "wait", "inputAndWait", "observe", "close"] as const satisfies readonly McpMethod[];

export interface McpSetupPromptOptions {
  client?: string;
  mode?: string;
  execPath?: string;
  cliPath?: string;
  locale?: Locale;
}

/**
 * Builds the prompt a user pastes into an agent so the agent installs TuiLens into its own
 * MCP client. The reader has no TuiLens tools yet, so the prompt is self-contained and tells
 * the agent to stop after writing config: stdio servers only load on the next client start.
 */
export function buildMcpSetupPrompt(options: McpSetupPromptOptions = {}): string {
  const client = options.client ?? "json";
  const mode = options.mode ?? "global";
  const locale = options.locale ?? resolveLocale();
  const english = locale !== "zh-CN";
  const typedClient = parseClient(client);
  const typedMode = parseMode(mode);
  const command = serverCommand(typedMode, options);
  const platform = process.platform;
  const lines: string[] = [];
  const push = (...values: string[]): void => {
    lines.push(...values);
  };
  const configCommand = (target: McpConfigClient): string =>
    `tuilens mcp-config --client ${target}${typedMode === "global" ? "" : ` --mode ${typedMode}`}`;
  const doctorCommand = typedMode === "npx" ? "npx -y tuilens doctor" : "tuilens doctor";
  const configCommandForMode =
    typedMode === "npx" ? `npx -y ${configCommand(typedClient)}` : configCommand(typedClient);
  const target = typedClient === "json" ? undefined : CLIENT_TARGETS[typedClient];
  const codexPath = platform === "win32" ? "%USERPROFILE%\\.codex\\config.toml" : "~/.codex/config.toml";
  const replaceToml = english
    ? "If a [mcp_servers.tuilens] table already exists, replace only that table. Otherwise append it. Never add a second table with the same name."
    : "如果已存在 [mcp_servers.tuilens] 段，只替换该段；否则追加。绝不要再加一个同名段。";
  const mergeJson = english
    ? "Merge the tuilens key into the existing mcpServers object. Keep every other server and every other top-level key intact."
    : "把 tuilens 键合并进现有 mcpServers 对象，保留所有其他 server 和其他顶层键。";

  push(
    english
      ? `Please set up the TuiLens MCP server for ${CLIENT_DISPLAY_NAMES[typedClient]}. TuiLens gives you tools to launch, observe and drive interactive terminal UIs. Work through the steps in order and stop where told.`
      : `请为 ${CLIENT_DISPLAY_NAMES[typedClient]} 接入 TuiLens MCP server。TuiLens 提供启动、观察和操作交互式终端 UI 的工具。请按顺序执行以下步骤，并在要求的地方停下来。`
  );
  push("");
  push(english ? "Before you start:" : "开始之前：");
  push(
    english
      ? `- TuiLens needs Node.js ${MIN_NODE_MAJOR} or newer. Check \`node --version\` first; if it is older, stop and tell the user instead of installing anything.`
      : `- TuiLens 需要 Node.js ${MIN_NODE_MAJOR} 或更高版本。先检查 \`node --version\`；如果更旧，停下来告诉用户，不要自行安装。`
  );
  push(
    english
      ? `- The MCP server is a stdio child process, not a URL. The client loads it only when it starts. Nothing you do in this session makes the terminal_* tools appear here, so do not call them, do not try to verify them with shell commands, and do not keep retrying.`
      : `- MCP server 是 stdio 子进程，不是 URL。客户端只在启动时加载它。你在当前会话里做的任何事都不会让 terminal_* 工具出现在这里，所以不要调用它们，不要用 shell 命令模拟验证，也不要反复重试。`
  );
  push(
    english
      ? `- You will edit the user's client configuration. Show the exact change first and wait for confirmation before writing. Back up the file first. Only add or replace the single tuilens entry; never touch other servers or unrelated keys. If you cannot write files here, show the configuration to the user and ask them to paste it. Do not escalate privileges.`
      : `- 你将要修改用户的客户端配置。写入前先展示具体改动并等待确认。先备份文件。只新增或替换 tuilens 这一个条目，绝不碰其他 server 或无关的键。如果这里无法写文件，把配置展示给用户请对方手工粘贴。不要提权。`
  );
  push(
    english
      ? `- Only install packages with the user's consent. Never expose the TuiLens daemon over HTTP/SSE or to another machine.`
      : `- 只有在用户同意时才安装软件包。绝不把 TuiLens daemon 暴露为 HTTP/SSE 或开放给其他机器。`
  );
  push("");
  push(
    english
      ? "Step 1 - Check the runtime with the same command the client will use:"
      : "第 1 步 - 用客户端将来实际使用的同一条命令检查运行环境："
  );
  push(`- \`${doctorCommand}\``);
  push(
    english
      ? `- If the command is not found, ask the user before running \`npm install -g tuilens\` (global mode) or \`npx -y tuilens@latest doctor\` (npx mode), then rerun. If it reports an error-level failure, stop and report the output; do not continue to write configuration.`
      : `- 如果命令找不到，先征得用户同意再运行 \`npm install -g tuilens\`（global 模式）或 \`npx -y tuilens@latest doctor\`（npx 模式），然后重跑。如果报告错误级失败，停下来并汇报输出，不要继续写配置。`
  );
  push(
    english
      ? `- Text-only sessions need no browser. Screenshots need Chrome, Edge or Chromium; a missing browser is not a setup failure.`
      : `- 纯文本会话不需要浏览器。截图需要 Chrome、Edge 或 Chromium；缺浏览器不算接入失败。`
  );
  push("");
  push(
    english
      ? "Step 2 - Generate the configuration; do not write it from memory:"
      : "第 2 步 - 生成配置，不要凭记忆手写："
  );
  push(`- \`${configCommandForMode}\``);
  if (target?.format === "toml") {
    push(
      english
        ? `Step 3 - Write the generated TOML table to \`${codexPath}\`.`
        : `第 3 步 - 把生成的 TOML 段写入 \`${codexPath}\`。`
    );
    push(`- ${replaceToml}`);
  } else if (target?.format === "command") {
    const claudeCommand = buildMcpConfig({ ...options, client: "claude-code", mode: typedMode }).content;
    push(english ? "Step 3 - Register the server at user scope:" : "第 3 步 - 以用户级作用域注册 server：");
    push(`- \`${claudeCommand}\``);
    push(
      english
        ? `- If it says the server already exists, run \`claude mcp remove tuilens\` first only with the user's consent, then add again. If the claude command is unavailable, fall back to showing the generated configuration to the user.`
        : `- 如果提示 server 已存在，只在用户同意时先运行 \`claude mcp remove tuilens\`，再重新添加。如果 claude 命令不可用，回退为把生成的配置展示给用户。`
    );
  } else {
    const targetFile = target?.user ?? "the client's mcpServers configuration";
    push(
      english
        ? `Step 3 - Merge the generated JSON into \`${targetFile}\` (user scope by default). Use a project-level file only if the user asks for it.`
        : `第 3 步 - 把生成的 JSON 合并进 \`${targetFile}\`（默认用户级）。只有用户明确要求时才使用项目级文件。`
    );
    push(`- ${mergeJson}`);
  }
  push(
    english
      ? "Step 4 - Tell the user the configuration is written and that they must restart the client or start a new session. Then stop and wait. Do not run the smoke test in this session."
      : "第 4 步 - 告诉用户配置已写入，必须重启客户端或新开会话。然后停下来等待。不要在当前会话里跑冒烟测试。"
  );
  push("");
  push(english ? "After the restart, in the new session:" : "重启之后，在新会话里：");
  push(
    english
      ? `- Confirm the tool list includes ${SMOKE_TEST_TOOLS.map((tool) => `\`terminal_${tool}\``).join(", ")}. If they are missing, the client did not load the configuration: check that the file was saved in the right place and that the server is enabled. Do not rewrite other settings.`
      : `- 确认工具列表包含 ${SMOKE_TEST_TOOLS.map((tool) => `\`terminal_${tool}\``).join(", ")}。如果缺失，说明客户端没有加载配置：检查文件是否保存在正确位置、server 是否已启用。不要改写其他设置。`
  );
  push(
    english
      ? `- Run this smoke test with exactly one session and always close it:`
      : `- 用恰好一个会话跑下面的冒烟测试，并且一定要关闭它：`
  );
  push(
    `  1. \`terminal_launch\` ${english ? "with" : "参数为"} \`{"command":"node","args":["-i"],"cols":80,"rows":16}\``
  );
  push(
    `  2. \`terminal_wait\` ${english ? "with the returned id, waiting for" : "传入返回的 id，等待"} \`{"kind":"text","text":"Welcome to Node.js"}\``
  );
  push(
    `  3. \`terminal_inputAndWait\` ${english ? "sending" : "发送"} \`6 * 7\` ${english ? "then" : "然后按"} Enter${english ? "." : "。"}`
  );
  push(
    `  4. \`terminal_observe\` ${english ? "and read the line that shows" : "读出显示"} \`42\` ${english ? "from" : "的那一行，来源"} \`snapshot.lines\`${english ? "." : "。"}`
  );
  push(`  5. \`terminal_close\` ${english ? "with the same id." : "传入同一个 id。"}`);
  push(
    english
      ? `- If the client reports \`spawn tuilens ENOENT\`, it is a GUI or sandboxed process that does not inherit the shell PATH. Regenerate with \`--mode absolute\` and rewrite only the tuilens entry. If it reports \`Cannot find module .../cli.js\`, the install was removed: reinstall and regenerate.`
      : `- 如果客户端报 \`spawn tuilens ENOENT\`，说明它是没有继承 shell PATH 的 GUI 或沙箱进程。用 \`--mode absolute\` 重新生成并只重写 tuilens 条目。如果报 \`Cannot find module .../cli.js\`，说明安装已被删除：重装后重新生成。`
  );
  push(
    english
      ? `- Report: doctor result, the file you changed, whether the restart happened, the smoke test result, and anything the user still has to do.`
      : `- 汇报：doctor 结果、修改的文件、是否已重启、冒烟测试结果，以及用户仍需完成的事项。`
  );
  assertPromptToolsExist(lines.join("\n"));
  return lines.join("\n");
}

function parseClient(client: string): McpConfigClient {
  if (!MCP_CONFIG_CLIENTS.includes(client as McpConfigClient)) {
    throw new TuiLensError(
      "INVALID_ARGUMENT",
      `--client 必须是 ${MCP_CONFIG_CLIENTS.join("、")}`,
      undefined,
      `--client must be one of ${MCP_CONFIG_CLIENTS.join(", ")}.`
    );
  }
  return client as McpConfigClient;
}

function parseMode(mode: string): McpConfigMode {
  if (!MCP_CONFIG_MODES.includes(mode as McpConfigMode)) {
    throw new TuiLensError(
      "INVALID_ARGUMENT",
      `--mode 必须是 ${MCP_CONFIG_MODES.join("、")}`,
      undefined,
      `--mode must be one of ${MCP_CONFIG_MODES.join(", ")}.`
    );
  }
  return mode as McpConfigMode;
}

/** Guards against a prompt that names a tool the MCP server does not register. */
function assertPromptToolsExist(prompt: string): void {
  const known = new Set<string>(MCP_TOOL_NAMES.map((method) => `terminal_${method}`));
  for (const match of prompt.matchAll(/terminal_([A-Za-z]+)/gu)) {
    if (!known.has(match[0])) {
      throw new TuiLensError(
        "INTERNAL",
        `提示词引用了不存在的工具 ${match[0]}`,
        undefined,
        `Prompt references missing tool ${match[0]}.`
      );
    }
  }
}
