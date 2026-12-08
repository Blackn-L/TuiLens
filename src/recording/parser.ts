import { TuiLensError } from "../core/errors.js";
import type { InputAction, RendererKind } from "../core/types.js";
import type { RecordingTerminalProfile } from "./replay.js";

export const MAX_RECORDING_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_RECORDING_EVENTS = 100_000;
const MAX_OUTPUT_DATA_CHARS = 1024 * 1024;
const MAX_MARKER_NAME = 128;
const MAX_MARKER_LABEL = 256;
const MAX_MARKER_DATA_BYTES = 4 * 1024;

export interface ParsedRecordingHeader {
  type: "header";
  version: 2;
  cols: number;
  rows: number;
  renderer: RendererKind | string;
  profile?: RecordingTerminalProfile;
  terminalProfile?: string;
  startedAt?: string;
}

export type ParsedRecordingEvent =
  | { type: "output"; data: string; atMs: number }
  | { type: "input"; action: InputAction; atMs: number }
  | { type: "resize"; cols: number; rows: number; atMs: number }
  | { type: "marker"; name: string; label?: string; data?: unknown; atMs: number }
  | { type: "exit"; code: number; atMs: number }
  | { type: "end"; truncated: boolean; atMs: number };

export interface ParsedRecordingStream {
  header: ParsedRecordingHeader;
  events: ParsedRecordingEvent[];
  complete: boolean;
  truncated: boolean;
  durationMs: number;
  exitCode?: number;
}

export interface ParseRecordingOptions {
  maxEvents?: number;
  /** 允许没有 end 行（用于离线报告与崩溃后的证据导出）；默认 false 时缺少 end 会抛出 INCOMPLETE_RECORDING。 */
  allowMissingEnd?: boolean;
  /** 允许遗留录制中 exit 省略 code（归一化为 -1）；默认 true。 */
  allowLegacyExitCode?: boolean;
  /** 严格回放模式：校验未知字段、output 1 MiB 与 marker 4 KiB 字节上限，替代逐行 Zod 解析。 */
  strict?: boolean;
  /** 将 end 事件一并保留在返回数组末尾（replay.ts 用于统计含 end 的 totalEvents）。 */
  includeEnd?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function validColumns(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 2 && value <= 500;
}

function validRows(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 2 && value <= 250;
}

function validTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_RECORDING_MS;
}

function assertOnlyKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw new TuiLensError("INVALID_RECORDING", "录制文件格式或版本不受支持");
  }
}

const HEADER_KEYS = new Set(["type", "version", "cols", "rows", "renderer", "profile", "startedAt"]);
const OUTPUT_KEYS = new Set(["type", "data", "atMs"]);
const RESIZE_KEYS = new Set(["type", "cols", "rows", "atMs"]);
const INPUT_KEYS = new Set(["type", "action", "atMs"]);
const MARKER_KEYS = new Set(["type", "name", "label", "data", "atMs"]);
const EXIT_KEYS = new Set(["type", "code", "atMs"]);
const END_KEYS = new Set(["type", "truncated", "atMs"]);
const RENDERERS = new Set(["headless", "dom", "webgl"]);

function parseJson(line: string, invalidMessage: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    throw new TuiLensError("INVALID_RECORDING", invalidMessage);
  }
}

/**
 * 统一的 .recording.jsonl 流式游标解析器：不一次性 split 整文件、不逐行跑 Zod，
 * 校验头部、事件上限、单调时间戳与提前结束标记，供 replay、export 与 reporting 复用。
 */
export function parseRecordingJsonl(text: string, options: ParseRecordingOptions = {}): ParsedRecordingStream {
  const maxEvents = options.maxEvents ?? MAX_RECORDING_EVENTS;
  const allowMissingEnd = options.allowMissingEnd === true;
  const allowLegacyExitCode = options.allowLegacyExitCode ?? true;
  const strict = options.strict === true;
  const includeEnd = options.includeEnd === true;

  const source = strict ? text.trim() : text;
  let cursor = 0;
  const nextLine = (): string | undefined => {
    if (strict) {
      if (cursor >= source.length) return undefined;
      const end = source.indexOf("\n", cursor);
      const line = end < 0 ? source.slice(cursor) : source.slice(cursor, end);
      cursor = end < 0 ? source.length : end + 1;
      return line;
    }
    while (cursor < source.length) {
      const end = source.indexOf("\n", cursor);
      const line = (end < 0 ? source.slice(cursor) : source.slice(cursor, end)).trim();
      cursor = end < 0 ? source.length : end + 1;
      if (line) return line;
    }
    return undefined;
  };

  const first = nextLine();
  if (!first) {
    throw new TuiLensError("INCOMPLETE_RECORDING", allowMissingEnd ? "录制文件为空" : "录制未包含结尾");
  }
  if (strict && cursor >= source.length) {
    throw new TuiLensError("INCOMPLETE_RECORDING", "录制未包含结尾");
  }
  const headerObj = asRecord(parseJson(first, "录制头部不是有效 JSON"));
  if (
    !headerObj ||
    headerObj.type !== "header" ||
    headerObj.version !== 2 ||
    !validColumns(headerObj.cols) ||
    !validRows(headerObj.rows) ||
    typeof headerObj.renderer !== "string"
  ) {
    throw new TuiLensError("INVALID_RECORDING", "录制头部格式或版本不受支持");
  }
  if (strict) {
    assertOnlyKeys(headerObj, HEADER_KEYS);
    if (!RENDERERS.has(headerObj.renderer)) {
      throw new TuiLensError("INVALID_RECORDING", "录制头部格式或版本不受支持");
    }
    if (
      headerObj.startedAt !== undefined &&
      (typeof headerObj.startedAt !== "string" || headerObj.startedAt.length > 64)
    ) {
      throw new TuiLensError("INVALID_RECORDING", "录制头部格式或版本不受支持");
    }
    if (headerObj.profile !== undefined && !asRecord(headerObj.profile)) {
      throw new TuiLensError("INVALID_RECORDING", "录制头部格式或版本不受支持");
    }
  }
  const profileObj = asRecord(headerObj.profile);
  const header: ParsedRecordingHeader = {
    type: "header",
    version: 2,
    cols: headerObj.cols,
    rows: headerObj.rows,
    renderer: headerObj.renderer,
    ...(profileObj ? { profile: profileObj as unknown as RecordingTerminalProfile } : {}),
    ...(typeof profileObj?.name === "string" ? { terminalProfile: profileObj.name } : {}),
    ...(typeof headerObj.startedAt === "string" ? { startedAt: headerObj.startedAt } : {}),
  };

  const events: ParsedRecordingEvent[] = [];
  let previous = 0;
  let complete = false;
  let truncated = false;
  let exitCode: number | undefined;

  for (;;) {
    const line = nextLine();
    if (line === undefined) break;
    if (includeEnd && events.length >= maxEvents) {
      throw new TuiLensError("RECORDING_EVENT_LIMIT", `录制事件超过 ${maxEvents} 条`, { maxEvents });
    }
    const item = asRecord(parseJson(line, "录制文件不是有效 JSONL"));
    if (!item || typeof item.type !== "string" || !validTime(item.atMs)) {
      throw new TuiLensError("INVALID_RECORDING", "录制事件格式不合法");
    }
    const atMs = item.atMs;
    if (atMs < previous) {
      throw new TuiLensError("INVALID_RECORDING", "录制时间戳未按序排列");
    }
    previous = atMs;
    if (item.type === "end") {
      if (strict) assertOnlyKeys(item, END_KEYS);
      if (typeof item.truncated !== "boolean") {
        throw new TuiLensError("INVALID_RECORDING", "录制事件格式不合法");
      }
      complete = true;
      truncated = item.truncated;
      if (source.slice(cursor).trim()) {
        throw new TuiLensError("INVALID_RECORDING", "录制中存在提前结束标记");
      }
      if (includeEnd) {
        events.push({ type: "end", truncated: item.truncated, atMs });
      }
      break;
    }
    if (!includeEnd && events.length >= maxEvents) {
      throw new TuiLensError("RECORDING_EVENT_LIMIT", `录制事件超过 ${maxEvents} 条`, { maxEvents });
    }
    switch (item.type) {
      case "output":
        if (strict) assertOnlyKeys(item, OUTPUT_KEYS);
        if (typeof item.data !== "string" || (strict && item.data.length > MAX_OUTPUT_DATA_CHARS)) {
          throw new TuiLensError("INVALID_RECORDING", "录制事件格式不合法");
        }
        events.push({ type: "output", data: item.data, atMs });
        break;
      case "input": {
        if (strict) {
          assertOnlyKeys(item, INPUT_KEYS);
          // 旧 Zod schema 的 z.unknown() 是必填字段；缺失 action 属于损坏录制，不能静默接受。
          if (item.action === undefined) {
            throw new TuiLensError("INVALID_RECORDING", "录制事件格式不合法");
          }
          events.push({ type: "input", action: item.action as InputAction, atMs });
          break;
        }
        const actionObj = asRecord(item.action);
        if (!actionObj || typeof actionObj.type !== "string") {
          throw new TuiLensError("INVALID_RECORDING", "录制事件格式不合法");
        }
        events.push({ type: "input", action: actionObj as unknown as InputAction, atMs });
        break;
      }
      case "resize":
        if (strict) assertOnlyKeys(item, RESIZE_KEYS);
        if (!validColumns(item.cols) || !validRows(item.rows)) {
          throw new TuiLensError("INVALID_RECORDING", "录制事件格式不合法");
        }
        events.push({ type: "resize", cols: item.cols, rows: item.rows, atMs });
        break;
      case "marker": {
        if (strict) assertOnlyKeys(item, MARKER_KEYS);
        if (typeof item.name !== "string" || !item.name || (strict && item.name.length > MAX_MARKER_NAME)) {
          throw new TuiLensError("INVALID_RECORDING", "录制事件格式不合法");
        }
        if (strict) {
          if (item.label !== undefined && (typeof item.label !== "string" || item.label.length > MAX_MARKER_LABEL)) {
            throw new TuiLensError("INVALID_RECORDING", "录制事件格式不合法");
          }
          if (item.data !== undefined) {
            const dataObj = asRecord(item.data);
            // 深层嵌套会让 JSON.stringify 栈溢出；统一归一为 INVALID_RECORDING 而不是 RangeError。
            let bytes = 0;
            try {
              bytes = dataObj ? Buffer.byteLength(JSON.stringify(dataObj)) : Number.POSITIVE_INFINITY;
            } catch {
              throw new TuiLensError("INVALID_RECORDING", "录制事件格式不合法");
            }
            if (!dataObj || bytes > MAX_MARKER_DATA_BYTES) {
              throw new TuiLensError("INVALID_RECORDING", "录制事件格式不合法");
            }
          }
        }
        events.push({
          type: "marker",
          name: item.name,
          ...(typeof item.label === "string" ? { label: item.label } : {}),
          ...(item.data === undefined ? {} : { data: item.data }),
          atMs,
        });
        break;
      }
      case "exit": {
        if (strict) assertOnlyKeys(item, EXIT_KEYS);
        if (allowLegacyExitCode && item.code === undefined) {
          exitCode = -1;
          events.push({ type: "exit", code: -1, atMs });
          break;
        }
        if (typeof item.code !== "number" || !Number.isInteger(item.code)) {
          throw new TuiLensError("INVALID_RECORDING", "录制事件格式不合法");
        }
        exitCode = item.code;
        events.push({ type: "exit", code: item.code, atMs });
        break;
      }
      default:
        throw new TuiLensError("INVALID_RECORDING", "录制事件格式不合法");
    }
  }

  if (!complete) {
    if (!allowMissingEnd) {
      throw new TuiLensError("INCOMPLETE_RECORDING", "录制未包含结尾");
    }
    truncated = true;
  }

  return {
    header,
    events,
    complete,
    truncated,
    durationMs: previous,
    ...(exitCode === undefined ? {} : { exitCode }),
  };
}
