import { mkdir, open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import type { InputAction, RendererKind } from "../core/types.js";
import type { RecordingTerminalProfile } from "./replay.js";
import { TuiLensError } from "../core/errors.js";

export interface RecordingHeader {
  type: "header";
  version: 2;
  cols: number;
  rows: number;
  renderer: RendererKind;
  profile?: RecordingTerminalProfile;
  /** ISO-8601 UTC 字符串；旧版录制文件可能没有该字段。 */
  startedAt?: string;
}

/** marker 的有界校验：name 1–128、label ≤256、data 序列化后 ≤4 KiB。 */
export const MARKER_NAME_MAX = 128;
export const MARKER_LABEL_MAX = 256;
export const MARKER_DATA_MAX_BYTES = 4 * 1024;
const markerName = z.string().min(1).max(MARKER_NAME_MAX);
const markerLabel = z.string().max(MARKER_LABEL_MAX);
const markerData = z.record(z.string(), z.unknown());

/** 校验并规范化 marker 负载；返回可直接写入 JSONL 的对象。 */
export function validateMarker(
  name: string,
  label?: string,
  data?: Record<string, unknown>
): { name: string; label?: string; data?: Record<string, unknown> } {
  const parsedName = markerName.safeParse(name);
  if (!parsedName.success) {
    throw new TuiLensError(
      "INVALID_ARGUMENT",
      `marker name 长度必须为 1–${MARKER_NAME_MAX} 字符`,
      undefined,
      `marker name must be 1–${MARKER_NAME_MAX} characters.`
    );
  }
  let parsedLabel: string | undefined;
  if (label !== undefined) {
    const result = markerLabel.safeParse(label);
    if (!result.success) {
      throw new TuiLensError(
        "INVALID_ARGUMENT",
        `marker label 最长 ${MARKER_LABEL_MAX} 字符`,
        undefined,
        `marker label must be at most ${MARKER_LABEL_MAX} characters.`
      );
    }
    parsedLabel = result.data;
  }
  let parsedData: Record<string, unknown> | undefined;
  if (data !== undefined) {
    const result = markerData.safeParse(data);
    if (!result.success) {
      throw new TuiLensError("INVALID_ARGUMENT", "marker data 必须是对象", undefined, "marker data must be an object.");
    }
    let encoded: string;
    try {
      encoded = JSON.stringify(result.data);
    } catch {
      throw new TuiLensError(
        "INVALID_ARGUMENT",
        "marker data 无法序列化",
        undefined,
        "marker data must be JSON-serializable."
      );
    }
    if (Buffer.byteLength(encoded) > MARKER_DATA_MAX_BYTES) {
      throw new TuiLensError(
        "INVALID_ARGUMENT",
        `marker data 序列化后不能超过 ${MARKER_DATA_MAX_BYTES} 字节`,
        undefined,
        `marker data must not exceed ${MARKER_DATA_MAX_BYTES} bytes when serialized.`
      );
    }
    parsedData = result.data;
  }
  return {
    name: parsedName.data,
    ...(parsedLabel === undefined ? {} : { label: parsedLabel }),
    ...(parsedData === undefined ? {} : { data: parsedData }),
  };
}

function sanitizeRecordingHeader(header: RecordingHeader): RecordingHeader {
  if (!header.profile) return header;
  const {
    env: _env,
    source: _source,
    ...profile
  } = header.profile as RecordingTerminalProfile & {
    env?: Record<string, string>;
    source?: unknown;
  };
  return { ...header, profile };
}
export type RecordedEvent =
  | { type: "output"; data: string }
  | { type: "input"; action: InputAction }
  | { type: "resize"; cols: number; rows: number }
  | { type: "marker"; name: string; label?: string; data?: Record<string, unknown> }
  | { type: "exit"; code: number };

/** 录制是显式选择的正文持久化，容量达到上限后停止记录并标注截断。 */
export class RecordingWriter {
  private bytes = 0;
  private truncated = false;
  private closed = false;
  private events = 0;
  private pending: Promise<void> = Promise.resolve();
  private closePromise: Promise<void> | undefined;
  private failure: unknown;
  private readonly started = performance.now();
  private constructor(
    readonly path: string,
    private readonly file: FileHandle,
    private readonly maxBytes: number
  ) {}

  static async create(directory: string, id: string, header: RecordingHeader, maxBytes = 16 * 1024 * 1024) {
    if (!Number.isInteger(maxBytes) || maxBytes < 4096 || maxBytes > 64 * 1024 * 1024) {
      throw new TuiLensError("INVALID_RECORDING_LIMIT", "录制容量须为 4 KiB–64 MiB");
    }
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, `${id}.recording.jsonl`);
    const file = await open(path, "wx", 0o600);
    const writer = new RecordingWriter(path, file, maxBytes);
    try {
      await writer.line(
        sanitizeRecordingHeader({ ...header, startedAt: header.startedAt ?? new Date().toISOString() })
      );
    } catch (error) {
      await file.close();
      throw error;
    }
    return writer;
  }

  private async line(value: unknown): Promise<void> {
    const line = JSON.stringify(value) + "\n";
    await this.file.writeFile(line);
    this.bytes += Buffer.byteLength(line);
  }

  /** 已接收输出被丢弃、引擎故障或强制关闭时，调用方必须标记录制不完整。 */
  markTruncated(): void {
    this.truncated = true;
  }

  append(event: RecordedEvent): Promise<void> {
    if (this.closed || this.truncated) return Promise.resolve();
    // 录制文件必须能被自身解析器完整读回；PTY 未给出退出码时统一写 -1。
    if (event.type === "exit" && !Number.isInteger(event.code)) event = { ...event, code: -1 };
    if (event.type === "marker") {
      try {
        const marker = validateMarker(event.name, event.label, event.data);
        event = { type: "marker", ...marker };
      } catch (error) {
        return Promise.reject(error);
      }
    }
    const record = { ...event, atMs: Math.round(performance.now() - this.started) };
    const operation = this.pending.then(async () => {
      if (this.failure) throw this.failure;
      if (this.truncated) return;
      // 结尾保留空间和一个事件名额；不能生成自身无法完整回放的超限文件。
      if (this.events >= 99999 || this.bytes + Buffer.byteLength(JSON.stringify(record)) + 512 > this.maxBytes) {
        this.truncated = true;
        return;
      }
      await this.line(record);
      this.events += 1;
    });
    this.pending = operation.catch((error: unknown) => {
      this.failure ??= error;
      this.truncated = true;
    });
    return operation;
  }

  /** 当前相对录制起点的时间戳；用于 mark() 在未实际写入时也能返回一致的时间。 */
  currentAtMs(): number {
    return Math.round(performance.now() - this.started);
  }

  close(): Promise<void> {
    this.closePromise ??= this.finish();
    return this.closePromise;
  }

  private async finish(): Promise<void> {
    this.closed = true;
    // 等待已开始的文件写入，防止关闭与最后一批输出交错生成损坏的 JSON 行。
    await this.pending;
    try {
      await this.line({ type: "end", truncated: this.truncated, atMs: Math.round(performance.now() - this.started) });
    } finally {
      await this.file.close();
    }
    if (this.failure) throw this.failure;
  }
}
