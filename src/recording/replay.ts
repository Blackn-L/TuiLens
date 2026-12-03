import { randomUUID } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { TuiLensError } from "../core/errors.js";
import { readBoundedFile } from "../core/bounded-file.js";
import { progressEmitter } from "../core/progress.js";
import type {
  ManagerOptions,
  ProgressReporter,
  RendererKind,
  ResolvedTerminalProfile,
  TerminalEngine,
  TerminalSnapshot,
} from "../core/types.js";
import { createBrowserEngine } from "../engine/browser-engine.js";
import { createHeadlessEngine } from "../engine/headless-core.js";
import { profileFileSchema } from "../profiles/resolver.js";

const columns = z.number().int().min(2).max(500);
const rows = z.number().int().min(2).max(250);
const MAX_RECORDING_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RECORDING_EVENTS = 100000;
const time = z.number().finite().min(0).max(MAX_RECORDING_MS);
export type RecordingTerminalProfile = Omit<ResolvedTerminalProfile, "env" | "source"> & {
  env?: Record<string, never>;
};

const recordingProfile = profileFileSchema
  .omit({ extends: true })
  .extend({
    name: z.string().trim().min(1).max(160),
    env: z.record(z.string(), z.never()).optional(),
  })
  .strict();
const header = z
  .object({
    type: z.literal("header"),
    version: z.literal(2),
    cols: columns,
    rows,
    renderer: z.enum(["headless", "dom", "webgl"]),
    profile: recordingProfile.optional(),
    startedAt: z.string().max(64).optional(),
  })
  .strict();
const event = z.discriminatedUnion("type", [
  z.object({ type: z.literal("output"), data: z.string().max(1024 * 1024), atMs: time }).strict(),
  z.object({ type: z.literal("resize"), cols: columns, rows, atMs: time }).strict(),
  z.object({ type: z.literal("input"), action: z.unknown(), atMs: time }).strict(),
  z
    .object({
      type: z.literal("marker"),
      name: z.string().min(1).max(128),
      label: z.string().max(256).optional(),
      data: z
        .record(z.string(), z.unknown())
        .refine((value) => Buffer.byteLength(JSON.stringify(value)) <= 4 * 1024, {
          message: "marker data exceeds 4 KiB",
        })
        .optional(),
      atMs: time,
    })
    .strict(),
  // 旧版录制在 PTY 未给出退出码时可能缺少 code；按未知退出码 -1 兼容读取。
  z.object({ type: z.literal("exit"), code: z.number().int().default(-1), atMs: time }).strict(),
  z.object({ type: z.literal("end"), truncated: z.boolean(), atMs: time }).strict(),
]);
export interface ReplayResult {
  snapshot: TerminalSnapshot;
  /** `screenshot:false` 时为 null；此时不生成 PNG，也不启动浏览器。 */
  screenshot: { path: string; width: number; height: number; frameId: number } | null;
  renderer?: RendererKind;
  /** 实际应用到引擎的事件数；受 untilMs/untilEvent 截断影响。 */
  events: number;
  truncated: boolean;
  /** 实际应用的最后一条事件的时间戳；没有任何可应用事件时为 0。 */
  stoppedAtMs: number;
  /** 录制文件中的事件总数（含 end），不受 untilMs/untilEvent 影响。 */
  totalEvents: number;
  /** 录制文件 end 事件的时间戳；不受 untilMs/untilEvent 影响。 */
  totalDurationMs: number;
}
export interface ReplayOptions {
  speed?: number;
  allowTruncated?: boolean;
  signal?: AbortSignal;
  /** 服务端进度回调；由 IPC/MCP 适配层设置。 */
  onProgress?: ProgressReporter;
  /** 仅回放 atMs <= untilMs 的事件；录制中超出部分不应用。 */
  untilMs?: number;
  /** 仅回放前 N 条事件（1-based，含 end 之外的 input/exit 等事件）；超出部分不应用。 */
  untilEvent?: number;
  /** 默认 true 保持兼容；false 时使用纯无头引擎，不截图、不启动 Chromium。 */
  screenshot?: boolean;
}

function aborted(): TuiLensError {
  return new TuiLensError("ABORTED", "回放已取消");
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw aborted();
}

/** 不修改引擎处理顺序；取消仅终止等待，并由外层主动关闭引擎打断后台操作。 */
function cancellable<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal?.removeEventListener("abort", abort);
      reject(aborted());
    };
    signal?.addEventListener("abort", abort, { once: true });
    operation.then(
      (value) => {
        signal?.removeEventListener("abort", abort);
        if (signal?.aborted) reject(aborted());
        else resolve(value);
      },
      (error: unknown) => {
        signal?.removeEventListener("abort", abort);
        reject(signal?.aborted ? aborted() : error);
      }
    );
    if (signal?.aborted) abort();
  });
}

function parseRecording(text: string, allowTruncated: boolean) {
  const content = text.trim();
  const first = content.indexOf("\n");
  if (first < 0) throw new TuiLensError("INCOMPLETE_RECORDING", "录制未包含结尾");
  let start: z.infer<typeof header>;
  const events: z.infer<typeof event>[] = [];
  let previous = 0;
  let cursor = first + 1;
  try {
    start = header.parse(JSON.parse(content.slice(0, first)));
    // 不先 split 整个文件；百万空行等输入不能越过事件数量上限分配对象。
    while (cursor < content.length) {
      if (events.length >= MAX_RECORDING_EVENTS)
        throw new TuiLensError("RECORDING_EVENT_LIMIT", `录制事件超过 ${MAX_RECORDING_EVENTS} 条`);
      const next = content.indexOf("\n", cursor);
      const end = next < 0 ? content.length : next;
      const item = event.parse(JSON.parse(content.slice(cursor, end)));
      if (item.atMs < previous) throw new TuiLensError("INVALID_RECORDING", "录制时间戳未按序排列");
      if (item.type === "end" && end !== content.length)
        throw new TuiLensError("INVALID_RECORDING", "录制中存在提前结束标记");
      previous = item.atMs;
      events.push(item);
      cursor = end + 1;
    }
  } catch (error) {
    if (error instanceof TuiLensError) throw error;
    throw new TuiLensError("INVALID_RECORDING", "录制文件格式或版本不受支持");
  }
  const ending = events.at(-1);
  if (ending?.type !== "end") throw new TuiLensError("INCOMPLETE_RECORDING", "录制未结束，不能作为完整回放");
  if (ending.truncated && !allowTruncated) {
    throw new TuiLensError("TRUNCATED_RECORDING", "录制已截断，需显式允许部分回放");
  }
  return { start, events, truncated: ending.truncated };
}

const ABORT_CLEANUP_TIMEOUT_MS = 5_000;
const COMPLETE_CLEANUP_TIMEOUT_MS = 20_000;

async function closeBounded(engine: TerminalEngine, timeoutMs: number): Promise<void> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      engine.close(),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new TuiLensError("REPLAY_CLEANUP_TIMEOUT", `回放引擎未在 ${timeoutMs / 1000} 秒内关闭`)),
          timeoutMs
        );
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

function replayProfile(profile: z.infer<typeof recordingProfile>): ResolvedTerminalProfile {
  const resolved = withoutUndefined({
    ...profile,
    replies: profile.replies ?? {},
    env: {},
    source: { kind: "preset", reference: profile.name },
  });
  return resolved as ResolvedTerminalProfile;
}

function withoutUndefined<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => withoutUndefined(item)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, withoutUndefined(item)])
    ) as T;
  }
  return value;
}

/** 回放只应用输出和 resize，从不执行录制的命令、输入或其他文件中的代码。 */
export async function replayRecording(
  path: string,
  manager: ManagerOptions,
  options: ReplayOptions = {}
): Promise<ReplayResult> {
  checkAbort(options.signal);
  const speed = options.speed ?? 0;
  if (!Number.isFinite(speed) || speed < 0 || speed > 100)
    throw new TuiLensError("INVALID_ARGUMENT", "回放速度须为 0–100，0 表示立即应用");
  const untilMs = options.untilMs;
  if (untilMs !== undefined && (!Number.isInteger(untilMs) || untilMs < 0 || untilMs > MAX_RECORDING_MS))
    throw new TuiLensError("INVALID_ARGUMENT", "untilMs 须为 0–604800000 毫秒");
  const untilEvent = options.untilEvent;
  if (
    untilEvent !== undefined &&
    (!Number.isInteger(untilEvent) || untilEvent < 1 || untilEvent > MAX_RECORDING_EVENTS)
  )
    throw new TuiLensError("INVALID_ARGUMENT", `untilEvent 须为 1–${MAX_RECORDING_EVENTS} 的整数`);
  if (options.screenshot !== undefined && typeof options.screenshot !== "boolean")
    throw new TuiLensError("INVALID_ARGUMENT", "screenshot 须为布尔值");
  const captureScreenshot = options.screenshot ?? true;
  const data = await readBoundedFile(path, 64 * 1024 * 1024);
  checkAbort(options.signal);
  const { start, events, truncated } = parseRecording(data.toString("utf8"), options.allowTruncated ?? false);
  checkAbort(options.signal);
  // 先按时间/条数截断再创建引擎，保证未应用的尾部不会影响引擎状态。
  const applied = events.filter((item, index) => {
    if (untilMs !== undefined && item.atMs > untilMs) return false;
    if (untilEvent !== undefined && index + 1 > untilEvent) return false;
    return true;
  });
  const ending = events.at(-1)!;
  const replayStarted = performance.now();
  const report = progressEmitter("replay", applied.length, options.onProgress);
  report(0, 0, true);
  const coreOptions = {
    cols: start.cols,
    rows: start.rows,
    ...(start.profile ? { profile: replayProfile(start.profile) } : {}),
    onData: () => {},
  };
  const engineOptions = {
    ...coreOptions,
    ...(manager.executablePath ? { executablePath: manager.executablePath } : {}),
    ...(manager.fontFamily ? { fontFamily: manager.fontFamily } : {}),
    ...(manager.fontFile ? { fontFile: manager.fontFile } : {}),
  };
  // screenshot:false 走纯无头核心：不启动 Chromium，也不允许后续截图兜底。
  const engine = captureScreenshot
    ? await (manager.engineFactory ?? createBrowserEngine)({ ...engineOptions, renderer: start.renderer })
    : await createHeadlessEngine(coreOptions);
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= closeBounded(
      engine,
      options.signal?.aborted ? ABORT_CLEANUP_TIMEOUT_MS : COMPLETE_CLEANUP_TIMEOUT_MS
    ));
  const onAbort = () => {
    void close().catch(() => undefined);
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  let frameId = 0;
  let previous = 0;
  let stoppedAtMs = 0;
  let result: ReplayResult | undefined;
  let failure: unknown;
  const artifacts: string[] = [];
  try {
    checkAbort(options.signal);
    let processed = 0;
    for (const item of applied) {
      checkAbort(options.signal);
      const delay = speed ? (item.atMs - previous) / speed : 0;
      if (delay > 30000)
        throw new TuiLensError("REPLAY_DELAY_LIMIT", "单步回放延迟超过 30 秒；可提高速度或使用 speed=0");
      if (delay)
        await cancellable(sleep(delay, undefined, options.signal ? { signal: options.signal } : {}), options.signal);
      checkAbort(options.signal);
      previous = item.atMs;
      stoppedAtMs = item.atMs;
      if (item.type === "output") {
        await cancellable(engine.write(item.data), options.signal);
        frameId += 1;
      }
      if (item.type === "resize") {
        await cancellable(engine.resize(item.cols, item.rows), options.signal);
        frameId += 1;
      }
      processed += 1;
      report(processed, performance.now() - replayStarted);
      checkAbort(options.signal);
    }
    report(applied.length, performance.now() - replayStarted, true);
    checkAbort(options.signal);
    const snapshot = await cancellable(engine.snapshot(frameId), options.signal);
    checkAbort(options.signal);
    let screenshot: ReplayResult["screenshot"] = null;
    let metadata: string;
    if (captureScreenshot) {
      const capture = await cancellable(engine.screenshot(), options.signal);
      checkAbort(options.signal);
      await mkdir(manager.artifactDir, { recursive: true, mode: 0o700 });
      checkAbort(options.signal);
      const target = join(manager.artifactDir, `replay-${randomUUID()}.png`);
      artifacts.push(target);
      await writeFile(target, capture.png, { mode: 0o600 });
      checkAbort(options.signal);
      screenshot = { path: target, width: capture.width, height: capture.height, frameId };
      metadata = target.replace(/\.png$/, ".json");
    } else {
      await mkdir(manager.artifactDir, { recursive: true, mode: 0o700 });
      checkAbort(options.signal);
      metadata = join(manager.artifactDir, `replay-${randomUUID()}.json`);
    }
    result = {
      snapshot,
      screenshot,
      ...(engine.renderer ? { renderer: engine.renderer } : {}),
      events: applied.length,
      truncated,
      stoppedAtMs,
      totalEvents: events.length,
      totalDurationMs: ending.atMs,
    };
    artifacts.push(metadata);
    await writeFile(metadata, JSON.stringify(result, null, 2), { mode: 0o600 });
    checkAbort(options.signal);
  } catch (error) {
    failure = options.signal?.aborted ? aborted() : error;
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    try {
      await close();
    } catch (error) {
      failure = failure
        ? new TuiLensError(options.signal?.aborted ? "ABORTED" : "REPLAY_CLEANUP_FAILED", "回放未完成且引擎清理失败", {
            cause: failure instanceof Error ? failure.message : String(failure),
            cleanup: error instanceof Error ? error.message : String(error),
          })
        : error;
    }
  }
  if (options.signal?.aborted && !failure) failure = aborted();
  if (failure) {
    for (const artifact of artifacts) await unlink(artifact).catch(() => undefined);
    throw failure;
  }
  if (!result) throw new TuiLensError("REPLAY_FAILED", "回放未生成结果");
  return result;
}
