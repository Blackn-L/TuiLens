#!/usr/bin/env node
import { parseArgs } from "node:util";
import { assertDistinctFiles } from "../core/file-identity.js";
import { helpText } from "./cli-help.js";
import { writeJunit, writeHtml, runReport } from "./cli-reports.js";
import { parseCommandOptions, readOptionalInteger, runExport, normalizeMethod } from "./cli-options.js";
import { errorRecord, TuiLensError } from "../core/errors.js";
import { isDaemonUnavailable, request } from "../transport/client.js";
import { methodSchemas, type Method } from "./schemas.js";
import { readBoundedFile } from "../core/bounded-file.js";
import { VERSION } from "../version.js";
import { isSupportedNode, unsupportedNodeMessage } from "../core/node-version.js";
import { buildMcpConfig, buildMcpSetupPrompt } from "./mcp-config.js";
import { anchorRequestPaths } from "./request-paths.js";
async function main(): Promise<void> {
  if (!isSupportedNode()) {
    process.stderr.write(`${unsupportedNodeMessage()}\n`);
    process.exitCode = 1;
    return;
  }
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "--help" || command === "help") {
    process.stdout.write(helpText());
    return;
  }
  if (command === "--version") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (command === "_serve") {
    await (await import("../transport/server.js")).serve();
    return;
  }
  if (command === "mcp") {
    await (await import("./mcp.js")).startMcp();
    return;
  }
  if (command === "mcp-config") {
    const { values } = parseArgs({
      args: rest,
      options: {
        client: { type: "string", default: "json" },
        mode: { type: "string", default: "global" },
        prompt: { type: "boolean", default: false },
      },
    });
    const content = values.prompt
      ? buildMcpSetupPrompt({ client: values.client, mode: values.mode })
      : buildMcpConfig({ client: values.client, mode: values.mode }).content;
    process.stdout.write(`${content}\n`);
    return;
  }
  if (command === "report") {
    await runReport(rest);
    return;
  }
  if (command === "doctor") {
    parseArgs({ args: rest, options: {} });
    const { runDoctor } = await import("../doctor.js");
    const data = await runDoctor();
    process.stdout.write(JSON.stringify({ ok: true, data }) + "\n");
    if (!data.ok) process.exitCode = 1;
    return;
  }
  if (command === "probe") {
    const { runProbe } = await import("../probe.js");
    const { values } = parseArgs({
      args: rest,
      options: {
        "font-file": { type: "string" },
        "font-family": { type: "string" },
        "font-size": { type: "string" },
        renderer: { type: "string" },
        "strict-font": { type: "boolean" },
      },
    });
    if (values.renderer !== undefined && values.renderer !== "dom" && values.renderer !== "webgl") {
      throw new TuiLensError("INVALID_ARGUMENT", "renderer 必须是 dom 或 webgl");
    }
    const fontFile = values["font-file"] ?? (process.env.TUILENS_FONT_FILE?.trim() || undefined);
    const fontFamily = values["font-family"] ?? (process.env.TUILENS_FONT_FAMILY?.trim() || undefined);
    const data = await runProbe({
      ...(fontFile ? { fontFile } : {}),
      ...(fontFamily ? { fontFamily } : {}),
      ...(values["font-size"] === undefined ? {} : { fontSize: Number(values["font-size"]) }),
      ...(values.renderer === undefined ? {} : { renderer: values.renderer }),
      ...(values["strict-font"] ? { strictFont: true } : {}),
    });
    process.stdout.write(JSON.stringify({ ok: true, data }) + "\n");
    if (!data.ok) process.exitCode = 1;
    return;
  }
  const separator = rest.indexOf("--");
  const program = separator >= 0 ? rest.slice(separator + 1) : [];
  const { values, positionals } = parseCommandOptions(command, separator >= 0 ? rest.slice(0, separator) : rest);
  const delayMs = readOptionalInteger(values, "delay-ms", "--delay-ms");
  const outputs = [values.html, values.junit, values["write-baseline"]].filter((v) => v !== undefined);
  for (const [index, out] of outputs.entries()) {
    if (!out.trim()) throw new TuiLensError("INVALID_ARGUMENT", "输出路径不能为空");
    if (values.file) await assertDistinctFiles(values.file, out);
    if (values.baseline && out !== values["write-baseline"]) await assertDistinctFiles(values.baseline, out);
    for (const previous of outputs.slice(0, index)) await assertDistinctFiles(previous, out);
  }
  if (command === "export") {
    await runExport(positionals[0], values);
    return;
  }
  if (command === "watch") {
    await runWatch(
      positionals[0],
      values.interval,
      values.timeout,
      values.control ?? false,
      values.mode,
      values["no-output"] ?? false,
      values["no-input"] ?? false,
      values["include-input-text"] ?? false
    );
    return;
  }
  let method = command;
  let params: unknown;
  const payloadSources = [values.json !== undefined, values.file !== undefined, values.stdin === true].filter(
    Boolean
  ).length;
  if (payloadSources > 1) {
    throw new TuiLensError(
      "INVALID_ARGUMENT",
      "--json、--file 和 --stdin 只能选择一个",
      undefined,
      "Use only one of --json, --file, or --stdin."
    );
  }
  if (payloadSources) {
    method = normalizeMethod(command);
    let content = values.json;
    if (values.file) content = (await readBoundedFile(values.file, 1024 * 1024)).toString("utf8");
    if (values.stdin) {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of process.stdin) {
        const data = Buffer.from(chunk);
        bytes += data.length;
        if (bytes > 1024 * 1024) {
          throw new TuiLensError("REQUEST_LIMIT", "输入超过 1 MiB", undefined, "Input exceeds 1 MiB.");
        }
        chunks.push(data);
      }
      content = Buffer.concat(chunks).toString("utf8");
    }
    params = JSON.parse(content ?? "{}");
    if (method === "launch" && values.clipboard !== undefined) {
      const launch = methodSchemas.launch.safeParse(params);
      if (!launch.success) throw new TuiLensError("INVALID_ARGUMENT", "启动参数不合法", launch.error.issues);
      if (launch.data.clipboard !== undefined && launch.data.clipboard !== values.clipboard) {
        throw new TuiLensError(
          "INVALID_ARGUMENT",
          "--clipboard 与 JSON 策略冲突",
          undefined,
          "--clipboard conflicts with the JSON policy."
        );
      }
      params = { ...launch.data, clipboard: values.clipboard };
    }
    if (method === "scenario") params = { specification: params };
    if (method === "perf") {
      params = {
        specification: params,
        ...(values.baseline ? { baseline: values.baseline } : {}),
        ...(values["write-baseline"] ? { writeBaseline: values["write-baseline"] } : {}),
        ...(values["max-regression"] === undefined ? {} : { maxRegression: Number(values["max-regression"]) }),
        ...(values["allow-env-mismatch"] ? { allowEnvironmentMismatch: true } : {}),
      };
    }
  } else {
    const [id, first, second, third, fourth] = positionals;
    const region = values.region ? parseRegion(values.region) : undefined;
    const modifiers = { shift: values.shift ?? false, ctrl: values.ctrl ?? false, alt: values.alt ?? false };
    const matchOptions = {
      ...(values.unique ? { selection: "unique" } : {}),
      ...(values.nth === undefined ? {} : { nth: Number(values.nth) }),
    };
    switch (command) {
      case "launch": {
        if (!program[0]) {
          throw new TuiLensError(
            "INVALID_ARGUMENT",
            "请在 -- 后指定程序，或使用 --json",
            undefined,
            "Specify a program after --, or use --json."
          );
        }
        const env: Record<string, string> = {};
        for (const pair of values.env ?? []) {
          const index = pair.indexOf("=");
          if (index <= 0) {
            throw new TuiLensError(
              "INVALID_ARGUMENT",
              "--env 格式为 NAME=VALUE",
              undefined,
              "--env values must use NAME=VALUE."
            );
          }
          env[pair.slice(0, index)] = pair.slice(index + 1);
        }
        const protocolReplies: { mode?: string; maxLatencyMs?: number } = {};
        if (values["protocol-replies"]) protocolReplies.mode = values["protocol-replies"];
        if (values["protocol-reply-latency"] !== undefined) {
          protocolReplies.maxLatencyMs = Number(values["protocol-reply-latency"]);
        }
        params = {
          command: program[0],
          args: program.slice(1),
          cwd: values.cwd ?? process.cwd(),
          env,
          cols: Number(values.cols ?? 160),
          rows: Number(values.rows ?? 50),
          ...(values["color-mode"] ? { colorMode: values["color-mode"] } : {}),
          ...(values.renderer ? { renderer: values.renderer } : {}),
          ...(values.clipboard ? { clipboard: values.clipboard } : {}),
          ...(values["terminal-profile"] ? { terminalProfile: values["terminal-profile"] } : {}),
          ...(values.record ? { recording: {} } : {}),
          ...(Object.keys(protocolReplies).length ? { protocolReplies } : {}),
        };
        break;
      }
      case "observe":
        params = {
          id,
          view: values.view ?? "compact",
          ...(values["from-frame"] === undefined ? {} : { fromFrameId: Number(values["from-frame"]) }),
          ...(values.screenshot ? { screenshot: true } : {}),
          ...(region ? { region } : {}),
          ...(values["show-cursor"] ? { cursor: "show" } : {}),
        };
        break;
      case "type":
        method = "input";
        params = { id, action: { type: "text", text: first, ...(delayMs === undefined ? {} : { delayMs }) } };
        break;
      case "paste":
        method = "input";
        params = { id, action: { type: "paste", text: first } };
        break;
      case "key":
        method = "input";
        params = { id, action: { type: "key", key: first } };
        break;
      case "click":
        method = "input";
        params = { id, action: { type: "click", x: Number(first), y: Number(second), modifiers } };
        break;
      case "mouse-down":
      case "mouse-up":
        method = "input";
        params = {
          id,
          action: {
            type: command === "mouse-down" ? "mouseDown" : "mouseUp",
            x: Number(first),
            y: Number(second),
            modifiers,
          },
        };
        break;
      case "drag":
        method = "input";
        params = {
          id,
          action: {
            type: "drag",
            from: { x: Number(first), y: Number(second) },
            to: { x: Number(third), y: Number(fourth) },
            modifiers,
          },
        };
        break;
      case "scroll": {
        if (values.top && values.bottom) {
          throw new TuiLensError(
            "INVALID_ARGUMENT",
            "--top 与 --bottom 不能同时使用",
            undefined,
            "--top and --bottom cannot be used together."
          );
        }
        if ((values.top || values.bottom) && values.page) {
          throw new TuiLensError(
            "INVALID_ARGUMENT",
            "--page 不能与滚动终点同时使用",
            undefined,
            "--page cannot be combined with a scroll endpoint."
          );
        }
        if ((values.top || values.bottom) && (third !== undefined || fourth !== undefined)) {
          throw new TuiLensError(
            "INVALID_ARGUMENT",
            "--top/--bottom 不能与方向或数量同时使用",
            undefined,
            "--top/--bottom cannot be combined with a direction or count."
          );
        }
        method = "input";
        params = {
          id,
          action:
            values.top || values.bottom
              ? { type: "scroll", x: Number(first), y: Number(second), to: values.top ? "top" : "bottom", modifiers }
              : {
                  type: "scroll",
                  x: Number(first),
                  y: Number(second),
                  direction: third,
                  amount: Number(fourth ?? 3),
                  ...(values.page ? { unit: "page" } : {}),
                  modifiers,
                },
        };
        break;
      }
      case "resize":
        params = { id, cols: Number(first), rows: Number(second) };
        break;
      case "find":
        params = { id, text: first, ...(region ? { region } : {}), options: matchOptions };
        break;
      case "click-text":
        method = "clickText";
        params = { id, text: first, ...(region ? { region } : {}), options: matchOptions };
        break;
      case "compare":
        params = {
          id,
          options: {
            baseline: values.baseline,
            ...(region ? { region } : {}),
            ...(values.threshold === undefined ? {} : { pixelThreshold: Number(values.threshold) }),
            ...(values["max-diff"] === undefined ? {} : { maxDiffRatio: Number(values["max-diff"]) }),
            ...(values["show-cursor"] ? { cursor: "show" } : {}),
          },
        };
        break;
      case "input-wait": {
        method = "inputAndWait";
        const conditions: unknown[] = [];
        if (values.text) conditions.push({ kind: "text", text: values.text, ...(region ? { region } : {}) });
        params = {
          id,
          action: { type: "text", text: first, ...(delayMs === undefined ? {} : { delayMs }) },
          wait: {
            ...(conditions.length ? { conditions } : {}),
            timeoutMs: Number(values.timeout ?? 10000),
          },
          ...(values.screenshot ? { screenshot: true } : {}),
        };
        break;
      }
      case "replay":
        params = {
          path: id,
          speed: Number(values.speed ?? 0),
          allowTruncated: values["allow-truncated"] ?? false,
          ...(values["at-ms"] === undefined ? {} : { untilMs: Number(values["at-ms"]) }),
          ...(values["at-event"] === undefined ? {} : { untilEvent: Number(values["at-event"]) }),
          ...(values["no-screenshot"] ? { screenshot: false } : {}),
        };
        break;
      case "metrics":
      case "handoff":
      case "close":
        params = { id };
        break;
      case "mark": {
        method = "mark";
        let data: Record<string, unknown> | undefined;
        if (values.data !== undefined) {
          try {
            const parsed: unknown = JSON.parse(values.data);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              throw new Error("not an object");
            }
            data = parsed as Record<string, unknown>;
          } catch {
            throw new TuiLensError(
              "INVALID_ARGUMENT",
              "--data 必须是 JSON 对象",
              undefined,
              "--data must be a JSON object."
            );
          }
        }
        params = {
          id,
          name: first,
          ...(values.label === undefined ? {} : { label: values.label }),
          ...(data ? { data } : {}),
        };
        break;
      }
      case "wait": {
        const conditions: unknown[] = [];
        if (values.text)
          conditions.push({
            kind: "text",
            text: values.text,
            ...(region ? { region } : {}),
            ...(values.absent ? { absent: true } : {}),
          });
        if (values.stable)
          conditions.push({ kind: "stable", durationMs: Number(values.stable), ...(region ? { region } : {}) });
        if (values.exited) conditions.push({ kind: "exited" });
        params = {
          id,
          conditions,
          timeoutMs: Number(values.timeout ?? 10000),
          ...(values["after-frame"] === undefined ? {} : { afterFrameId: Number(values["after-frame"]) }),
        };
        break;
      }
      case "perf": {
        throw new TuiLensError(
          "INVALID_ARGUMENT",
          "perf 需要 --file 或 --json 提供性能场景",
          undefined,
          "perf requires a performance scenario via --file or --json."
        );
      }
      case "adopt":
        throw new TuiLensError(
          "INVALID_ARGUMENT",
          "请通过 --stdin、--file 或 --json 提供会话 ID 和令牌",
          undefined,
          "Supply the session ID and token via --stdin, --file or --json."
        );
      case "list":
        params = values.all ? { includeAll: true } : {};
        break;
      case "ping":
      case "shutdown":
        params = {};
        break;
      default:
        throw new TuiLensError(
          "UNKNOWN_METHOD",
          "未知命令；使用 --help 查看帮助",
          undefined,
          "Unknown command; use --help for usage."
        );
    }
  }
  if ((method === "input" || method === "inputAndWait") && values.frame !== undefined) {
    const parsed = methodSchemas[method].safeParse(params);
    if (!parsed.success) throw new TuiLensError("INVALID_ARGUMENT", "输入参数不合法", parsed.error.issues);
    const frameId = readOptionalInteger(values, "frame", "--frame");
    const { guard } = parsed.data;
    if (guard?.frameId !== undefined && guard.frameId !== frameId)
      throw new TuiLensError(
        "INVALID_ARGUMENT",
        "--frame 与 guard.frameId 冲突",
        undefined,
        "--frame conflicts with guard.frameId."
      );
    params = { ...parsed.data, guard: { ...guard, frameId } };
  }
  params = anchorRequestPaths(method, params, values.cwd);
  if (method === "releaseOwned" || method === "releaseAcquisition" || !Object.hasOwn(methodSchemas, method)) {
    throw new TuiLensError("UNKNOWN_METHOD", "未知命令", undefined, "Unknown command.");
  }
  const validated = methodSchemas[method as Method].safeParse(params);
  if (!validated.success) {
    throw new TuiLensError("INVALID_ARGUMENT", "参数不合法", validated.error.issues, "Invalid arguments.");
  }
  const abort = new AbortController();
  process.once("SIGINT", () => abort.abort());
  let data: unknown;
  try {
    data = await request(method as Method, validated.data, {
      signal: abort.signal,
      autoStart: method !== "shutdown",
    });
  } catch (error) {
    if (method !== "shutdown" || !isDaemonUnavailable(error)) throw error;
    data = { stopped: true, alreadyStopped: true };
  }
  if (method === "scenario" || method === "perf") {
    if (values.html !== undefined) await writeHtml(values.html, method, data);
    if (values.junit !== undefined) await writeJunit(values.junit, method, data);
  }
  process.stdout.write(JSON.stringify({ ok: true, data }) + "\n");
  if (data && typeof data === "object" && "pass" in data && data.pass === false) process.exitCode = 1;
}

/** 只读实时观察：每个变化帧输出一行 JSONL，不发送输入，也不会自动关闭会话。 */
async function runWatch(
  id: string | undefined,
  intervalValue: string | undefined,
  timeoutValue: string | undefined,
  control: boolean,
  modeValue?: string,
  noOutput = false,
  noInput = false,
  includeInputText = false
): Promise<void> {
  if (!id) {
    throw new TuiLensError("INVALID_ARGUMENT", "watch 需要会话 ID", undefined, "watch requires a session ID.");
  }
  const interval = Number(intervalValue ?? 250);
  const timeout = Number(timeoutValue ?? 0);
  if (!Number.isFinite(interval) || interval < 50 || interval > 60_000) {
    throw new TuiLensError(
      "INVALID_ARGUMENT",
      "watch interval 必须在 50～60000 ms 之间",
      undefined,
      "watch interval must be between 50 and 60000 ms."
    );
  }
  if (!Number.isFinite(timeout) || timeout < 0 || timeout > 86_400_000) {
    throw new TuiLensError(
      "INVALID_ARGUMENT",
      "watch timeout 必须在 0～86400000 ms 之间",
      undefined,
      "watch timeout must be between 0 and 86400000 ms."
    );
  }
  if (control && !process.stdin.isTTY) {
    throw new TuiLensError(
      "INVALID_ARGUMENT",
      "watch --control 需要交互式 TTY",
      undefined,
      "watch --control requires an interactive TTY."
    );
  }
  const mode = modeValue ?? "compact";
  if (mode !== "compact" && mode !== "events") {
    throw new TuiLensError(
      "INVALID_ARGUMENT",
      "--mode 必须是 compact 或 events",
      undefined,
      "--mode must be compact or events."
    );
  }
  const abort = new AbortController();
  const stop = (): void => abort.abort();
  process.once("SIGINT", stop);
  let detachInput: (() => void) | undefined;
  let forwarding: Promise<void> = Promise.resolve();
  if (control) {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    const forward = (chunk: Buffer | string): void => {
      const data = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
      const controlAt = data.indexOf("\u0003");
      const payload = controlAt < 0 ? data : data.slice(0, controlAt);
      if (payload) {
        forwarding = forwarding
          .then(() => request("input", { id, action: { type: "raw", data: payload } }, { signal: abort.signal }))
          .then(
            () => {},
            () => undefined
          );
      }
      // Ctrl+C 在这个模式里用于脱离，而不是送给被测程序。
      if (controlAt >= 0) abort.abort();
    };
    process.stdin.on("data", forward);
    detachInput = () => {
      process.stdin.off("data", forward);
      process.stdin.setRawMode(false);
      process.stdin.pause();
    };
  }
  let lastFrame = -1;
  let frames = 0;
  let stoppedPrinted = false;
  const stopped = (): void => {
    if (stoppedPrinted) return;
    stoppedPrinted = true;
    process.stdout.write(JSON.stringify({ ok: true, data: { stopped: true, frames } }) + "\n");
  };
  try {
    await request(
      "watch",
      {
        id,
        intervalMs: interval,
        ...(timeout > 0 ? { timeoutMs: timeout } : {}),
        ...(mode === "compact" ? {} : { mode }),
        ...(noOutput ? { includeOutput: false } : {}),
        ...(noInput ? { includeInput: false } : {}),
        ...(includeInputText ? { includeInputText: true } : {}),
      },
      {
        signal: abort.signal,
        onEvent: (event, data) => {
          if (mode === "events") {
            // 服务端已按事件真实类型分发：output/input/resize/marker/dropped/exit/frame。
            process.stdout.write(JSON.stringify({ ok: true, data: { event, ...(data as object) } }) + "\n");
            return;
          }
          if (event !== "frame") return;
          const observation = data as {
            snapshot: { frameId: number };
            session: { status?: "running" | "exited" | "closed" };
          };
          if (observation.snapshot.frameId === lastFrame) return;
          lastFrame = observation.snapshot.frameId;
          frames += 1;
          process.stdout.write(JSON.stringify({ ok: true, data }) + "\n");
        },
      }
    );
    stopped();
  } catch (error) {
    if (abort.signal.aborted) {
      stopped();
      return;
    }
    throw error;
  } finally {
    process.removeListener("SIGINT", stop);
    detachInput?.();
    await forwarding;
  }
}

function parseRegion(value: string) {
  const parts = value.split(",").map(Number);
  if (parts.length !== 4) {
    throw new TuiLensError(
      "INVALID_ARGUMENT",
      "区域格式为 x,y,width,height",
      undefined,
      "Region format is x,y,width,height."
    );
  }
  return { x: parts[0], y: parts[1], width: parts[2], height: parts[3] };
}

main().catch((error: unknown) => {
  if (error instanceof Error && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS_")) {
    error = new TuiLensError("INVALID_ARGUMENT", error.message, undefined, error.message);
  }
  process.stdout.write(JSON.stringify({ ok: false, error: errorRecord(error) }) + "\n");
  process.exitCode = 1;
});
