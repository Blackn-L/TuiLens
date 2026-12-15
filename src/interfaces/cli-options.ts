import { parseArgs } from "node:util";
import { methodSchemas } from "./schemas.js";
import { TuiLensError } from "../core/errors.js";

export const options = {
  json: { type: "string" },
  file: { type: "string" },
  stdin: { type: "boolean" },
  cwd: { type: "string" },
  cols: { type: "string" },
  rows: { type: "string" },
  env: { type: "string", multiple: true },
  "color-mode": { type: "string" },
  "terminal-profile": { type: "string" },
  view: { type: "string" },
  "from-frame": { type: "string" },
  text: { type: "string" },
  region: { type: "string" },
  stable: { type: "string" },
  timeout: { type: "string" },
  interval: { type: "string" },
  control: { type: "boolean" },
  all: { type: "boolean" },
  absent: { type: "boolean" },
  exited: { type: "boolean" },
  renderer: { type: "string" },
  record: { type: "boolean" },
  baseline: { type: "string" },
  threshold: { type: "string" },
  "max-diff": { type: "string" },
  speed: { type: "string" },
  "allow-truncated": { type: "boolean" },
  "at-ms": { type: "string" },
  "at-event": { type: "string" },
  "no-screenshot": { type: "boolean" },
  nth: { type: "string" },
  unique: { type: "boolean" },
  shift: { type: "boolean" },
  ctrl: { type: "boolean" },
  alt: { type: "boolean" },
  page: { type: "boolean" },
  top: { type: "boolean" },
  bottom: { type: "boolean" },
  frame: { type: "string" },
  "after-frame": { type: "string" },
  "protocol-replies": { type: "string" },
  "protocol-reply-latency": { type: "string" },
  clipboard: { type: "string" },
  "show-cursor": { type: "boolean" },
  screenshot: { type: "boolean" },
  "write-baseline": { type: "string" },
  "max-regression": { type: "string" },
  junit: { type: "string" },
  "allow-env-mismatch": { type: "boolean" },
  html: { type: "string" },
  mode: { type: "string" },
  "no-output": { type: "boolean" },
  "no-input": { type: "boolean" },
  "include-input-text": { type: "boolean" },
  label: { type: "string" },
  data: { type: "string" },
  format: { type: "string" },
  out: { type: "string" },
  "every-ms": { type: "string" },
  "at-markers": { type: "boolean" },
  "no-input-markers": { type: "boolean" },
  "from-ms": { type: "string" },
  "to-ms": { type: "string" },
  "from-marker": { type: "string" },
  "to-marker": { type: "string" },
  "min-frame-ms": { type: "string" },
  "max-idle-ms": { type: "string" },
  "end-hold-ms": { type: "string" },
  "max-frames": { type: "string" },
  "max-bytes": { type: "string" },
  loop: { type: "string" },
  "strict-max-bytes": { type: "boolean" },
  "show-clicks": { type: "boolean" },
  "delay-ms": { type: "string" },
} as const;
type Flag = keyof typeof options;
const mouse = ["shift", "ctrl", "alt", "frame"] as const;
const matches = ["region", "nth", "unique"] as const;
const reports = ["html", "junit", "cwd"] as const;
const perf = [...reports, "baseline", "write-baseline", "max-regression", "allow-env-mismatch"] as const;
const launch = [
  "cwd",
  "cols",
  "rows",
  "env",
  "color-mode",
  "terminal-profile",
  "renderer",
  "clipboard",
  "record",
  "protocol-replies",
  "protocol-reply-latency",
] as const;
export const commandFlags: Record<string, readonly Flag[]> = {
  launch,
  scenario: reports,
  perf,
  list: ["all"],
  observe: ["view", "from-frame", "screenshot", "region", "show-cursor"],
  type: ["delay-ms", "frame"],
  paste: ["frame"],
  key: ["frame"],
  click: mouse,
  "mouse-down": mouse,
  "mouse-up": mouse,
  drag: mouse,
  scroll: [...mouse, "top", "bottom", "page"],
  find: matches,
  "click-text": matches,
  compare: ["baseline", "region", "threshold", "max-diff", "show-cursor"],
  "input-wait": ["delay-ms", "frame", "text", "region", "timeout", "screenshot"],
  wait: ["text", "absent", "region", "stable", "exited", "timeout", "after-frame"],
  mark: ["label", "data"],
  replay: ["speed", "allow-truncated", "at-ms", "at-event", "no-screenshot"],
  watch: ["mode", "interval", "timeout", "control", "no-output", "no-input", "include-input-text"],
  export: [
    "format",
    "out",
    "every-ms",
    "at-markers",
    "no-input-markers",
    "include-input-text",
    "from-ms",
    "to-ms",
    "from-marker",
    "to-marker",
    "min-frame-ms",
    "max-idle-ms",
    "end-hold-ms",
    "max-frames",
    "max-bytes",
    "strict-max-bytes",
    "loop",
    "show-clicks",
  ],
};

const payloadOverrides: Record<string, readonly Flag[]> = {
  launch: ["cwd", "clipboard"],
  scenario: reports,
  perf,
  input: ["frame"],
  inputAndWait: ["frame"],
};

export function parseCommandOptions(command: string, args: string[]) {
  const parsed = parseArgs({ args, options, allowPositionals: true });
  const { values } = parsed;
  const payload = values.json !== undefined || values.file !== undefined || values.stdin === true;
  const method = normalizeMethod(command);
  const allowed = new Set<string>();
  if (payload && command !== "export" && command !== "watch") {
    for (const flag of ["json", "file", "stdin"]) allowed.add(flag);
    if (Object.hasOwn(payloadOverrides, method)) for (const flag of payloadOverrides[method]!) allowed.add(flag);
  } else if (Object.hasOwn(commandFlags, command)) {
    for (const flag of commandFlags[command]!) allowed.add(flag);
  }
  if (command === "watch" && values.mode !== "events")
    for (const flag of ["no-input", "no-output", "include-input-text"]) allowed.delete(flag);
  for (const key of Object.keys(values)) {
    if (!allowed.has(key))
      throw new TuiLensError(
        "INVALID_ARGUMENT",
        "该命令不支持 --" + key,
        { command },
        "Unsupported flag --" + key + " for " + command + "."
      );
  }
  return parsed;
}

export function readOptionalInteger(
  values: Record<string, string | boolean | string[] | undefined>,
  key: string,
  label: string
): number | undefined {
  const raw = values[key];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new TuiLensError("INVALID_ARGUMENT", `${label} 需要一个整数`, undefined, `${label} requires an integer.`);
  }
  if (raw.trim().length === 0) {
    throw new TuiLensError("INVALID_ARGUMENT", `${label} 必须是整数`, undefined, `${label} must be an integer.`);
  }
  const value = Number(raw);
  if (!Number.isInteger(value)) {
    throw new TuiLensError("INVALID_ARGUMENT", `${label} 必须是整数`, undefined, `${label} must be an integer.`);
  }
  return value;
}

export function normalizeMethod(command: string): string {
  if (Object.hasOwn(methodSchemas, command)) return command;
  if (command === "input-wait") return "inputAndWait";
  const camel = command.replace(/-([a-z])/gu, (_match, character: string) => character.toUpperCase());
  return Object.hasOwn(methodSchemas, camel) ? camel : command;
}

const exportIntegers = new Set([
  "every-ms",
  "from-ms",
  "to-ms",
  "min-frame-ms",
  "max-idle-ms",
  "end-hold-ms",
  "max-frames",
  "max-bytes",
  "loop",
]);

export async function runExport(
  path: string | undefined,
  values: Record<string, string | boolean | string[] | undefined>
): Promise<void> {
  const args: Record<string, unknown> = { path };
  for (const [key, value] of Object.entries(values)) {
    const field = key.replace(/-([a-z])/gu, (_, letter: string) => letter.toUpperCase());
    args[field] = exportIntegers.has(key) ? readOptionalInteger(values, key, "--" + key) : value;
  }
  const parsed = methodSchemas.exportRecording.safeParse(args);
  if (!parsed.success) {
    const flags = parsed.error.issues
      .map(
        (issue) => "--" + String(issue.path[0] ?? "format").replace(/[A-Z]/gu, (letter) => "-" + letter.toLowerCase())
      )
      .join(", ");
    throw new TuiLensError(
      "INVALID_ARGUMENT",
      "导出参数不合法 " + flags,
      parsed.error.issues,
      "Invalid export arguments " + flags
    );
  }
  const { exportRecording } = await import("../recording/export.js");
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  const result = await exportRecording(parsed.data, controller.signal);
  const data = result.format === "frames" ? { ...result, frames: result.frames.length } : result;
  process.stdout.write(JSON.stringify({ ok: true, data }) + "\n");
}
