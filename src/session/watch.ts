import { setTimeout as sleep } from "node:timers/promises";
import { redactInput } from "../core/redaction.js";
import { TuiLensError } from "../core/errors.js";
import type { Observation, WatchEvent, WatchEventsOptions } from "../core/types.js";
import type { ManagedSession, OperationControl } from "./session.js";

/** watch 推送的事件名；events 模式会复用同名通道传输原始事件。 */
export type WatchEventName = "frame" | "exit" | "output" | "input" | "resize" | "marker" | "dropped";

export interface WatchResult {
  frames: number;
  timedOut: boolean;
}

/** 单个订阅者的有界事件队列上限。 */
export const MAX_WATCH_QUEUE_EVENTS = 256;
export const MAX_WATCH_QUEUE_BYTES = 2 * 1024 * 1024;

function watchCancelledError(closeSignal: AbortSignal): TuiLensError {
  return new TuiLensError(closeSignal.aborted ? "SESSION_CLOSED" : "ABORTED", "watch 已取消");
}

type WatchObserveOutcome =
  { kind: "observed"; observation: Observation } | { kind: "timedOut" } | { kind: "retry" } | { kind: "exited" };

/**
 * compact 与 events(includeFrames) 共用的一次观察尝试。
 * - 本地 timeoutMs 到期会中止 signal，必须先于外部取消归类为正常结束；
 * - 外部 signal 取消 / 会话关闭分别抛出 ABORTED / SESSION_CLOSED；
 * - FRAME_PENDING 后重设并短暂等待再重试，等待期间超时仍返回 timedOut；
 * - PROCESS_EXITED 返回 exited，由调用方按进程结束处理，不再等待通知或超时；
 * - SESSION_CLOSED 与其余错误原样抛出，由 watch 以对应错误结束。
 */
async function observeWatchFrame(
  session: Pick<ManagedSession, "observe">,
  signal: AbortSignal,
  closeSignal: AbortSignal,
  timedOut: () => boolean
): Promise<WatchObserveOutcome> {
  try {
    const observation = await session.observe({ view: "compact", screenshot: false }, { signal });
    return { kind: "observed", observation };
  } catch (error) {
    if (timedOut()) return { kind: "timedOut" };
    if (signal.aborted) throw watchCancelledError(closeSignal);
    if (!(error instanceof TuiLensError)) throw error;
    if (error.code === "PROCESS_EXITED") return { kind: "exited" };
    if (error.code !== "FRAME_PENDING") throw error;
    // The pending synchronized frame may end without another output batch.
    // Re-arm and retry instead of waiting for a publish.
    try {
      await sleep(8, undefined, { signal });
    } catch {
      if (timedOut()) return { kind: "timedOut" };
      if (signal.aborted) throw watchCancelledError(closeSignal);
    }
    return { kind: "retry" };
  }
}

interface WatchStreamState {
  events: { event: WatchEvent; bytes: number }[];
  bytes: number;
  droppedEvents: number;
  droppedBytes: number;
  wake: (() => void) | undefined;
  options: Required<Omit<WatchEventsOptions, "mode">>;
}

export class SessionWatch {
  private readonly watchStreams = new Set<WatchStreamState>();
  constructor(
    private readonly session: Pick<ManagedSession, "info" | "subscribe" | "observe">,
    private readonly closeSignal: AbortSignal,
    private readonly currentAtMs: () => number
  ) {}
  /**
   * 向事件流订阅者推送；每个订阅者独立有界队列。队列满时丢弃最旧的 output 块，
   * resize/exit 优先保留，绝不阻塞 PTY 读写或主事件循环。
   */
  push(event: WatchEvent): void {
    if (!this.watchStreams.size) return;
    for (const stream of this.watchStreams) {
      if (event.type === "output" && !stream.options.includeOutput) continue;
      if (event.type === "input" && !stream.options.includeInput) continue;
      if (event.type === "resize" && !stream.options.includeResize) continue;
      if (event.type === "marker" && !stream.options.includeMarkers) continue;
      // 脱敏只能作用于本订阅者的局部副本，不能覆写外层 event 污染其他订阅者。
      const payload: WatchEvent =
        event.type === "input" && !stream.options.includeInputText
          ? { ...event, action: redactInput(event.action) }
          : event;
      const encoded = JSON.stringify(payload);
      const bytes = Buffer.byteLength(encoded);
      // 队列满时丢弃最旧的 output 块；非 output 事件优先保留。
      while (stream.events.length >= MAX_WATCH_QUEUE_EVENTS || stream.bytes + bytes > MAX_WATCH_QUEUE_BYTES) {
        const index = stream.events.findIndex((item) => item.event.type === "output");
        const victim = index >= 0 ? index : 0;
        const removed = stream.events.splice(victim, 1)[0];
        if (!removed) break;
        stream.bytes -= removed.bytes;
        stream.droppedEvents += 1;
        stream.droppedBytes += removed.bytes;
      }
      stream.events.push({ event: payload, bytes });
      stream.bytes += bytes;
      const wake = stream.wake;
      stream.wake = undefined;
      wake?.();
    }
  }

  /**
   * 服务端 watch：订阅会话变化并按 intervalMs 合并，主动推送 compact 画面。
   * timeoutMs 到期属于正常结束；客户端取消或会话关闭仍返回对应错误。
   */
  async watch(
    intervalMs: number,
    control: OperationControl,
    emit: (event: WatchEventName, data: unknown) => void,
    timeoutMs?: number,
    options: WatchEventsOptions = {}
  ): Promise<WatchResult> {
    if (!Number.isInteger(intervalMs) || intervalMs < 50 || intervalMs > 60_000) {
      throw new TuiLensError("INVALID_ARGUMENT", "watch interval 必须是 50～60000 ms 的整数");
    }
    if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 86_400_000)) {
      throw new TuiLensError("INVALID_ARGUMENT", "watch timeout 必须是 0～86400000 ms 的整数");
    }
    if (options.mode === "events") return this.watchEvents(intervalMs, control, emit, timeoutMs, options);

    const localStop = new AbortController();
    const signal = control.signal
      ? AbortSignal.any([control.signal, localStop.signal, this.closeSignal])
      : AbortSignal.any([localStop.signal, this.closeSignal]);
    let timedOut = false;
    let dirty = true;
    let exited = false;
    let frames = 0;
    let lastFrame = -1;
    let wake: (() => void) | undefined;
    const subscription = this.session.subscribe(
      (event) => {
        dirty = true;
        if (event.type === "exit") exited = true;
        const resolve = wake;
        wake = undefined;
        resolve?.();
      },
      { coalesceMs: intervalMs }
    );
    const timer =
      timeoutMs !== undefined && timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            localStop.abort();
            const resolve = wake;
            wake = undefined;
            resolve?.();
          }, timeoutMs)
        : undefined;
    const abort = (): void => {
      const resolve = wake;
      wake = undefined;
      resolve?.();
    };
    signal.addEventListener("abort", abort, { once: true });

    const waitForChange = (): Promise<void> =>
      new Promise<void>((resolve) => {
        if (dirty || exited || timedOut || signal.aborted) {
          resolve();
          return;
        }
        wake = resolve;
      });

    try {
      while (true) {
        if (timedOut) return { frames, timedOut: true };
        if (signal.aborted) throw watchCancelledError(this.closeSignal);
        if (dirty) {
          dirty = false;
          const outcome = await observeWatchFrame(this.session, signal, this.closeSignal, () => timedOut);
          // exited intentionally falls through to the status check below, matching the previous ignored path.
          if (outcome.kind === "timedOut") return { frames, timedOut: true };
          if (outcome.kind === "retry") dirty = true;
          if (outcome.kind === "observed") {
            const observation = outcome.observation;
            if (observation.snapshot.frameId !== lastFrame) {
              lastFrame = observation.snapshot.frameId;
              frames += 1;
              emit("frame", observation);
            }
          }
        }
        if (exited || this.session.info().status !== "running") {
          emit("exit", this.session.info());
          return { frames, timedOut: false };
        }
        await waitForChange();
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      subscription.dispose();
    }
  }

  /**
   * 事件流模式：每个订阅者独立有界队列，PTY 写入路径只做入队，绝不等待消费端。
   * output 推送原始 ANSI 块；input 默认对 text/paste/raw 脱敏。
   */
  private async watchEvents(
    intervalMs: number,
    control: OperationControl,
    emit: (event: WatchEventName, data: unknown) => void,
    timeoutMs: number | undefined,
    options: WatchEventsOptions
  ): Promise<WatchResult> {
    const stream: WatchStreamState = {
      events: [],
      bytes: 0,
      droppedEvents: 0,
      droppedBytes: 0,
      wake: undefined,
      options: {
        includeOutput: options.includeOutput ?? true,
        includeInput: options.includeInput ?? true,
        includeResize: options.includeResize ?? true,
        includeMarkers: options.includeMarkers ?? true,
        includeFrames: options.includeFrames ?? false,
        includeInputText: options.includeInputText ?? false,
      },
    };
    const localStop = new AbortController();
    const signal = control.signal
      ? AbortSignal.any([control.signal, localStop.signal, this.closeSignal])
      : AbortSignal.any([localStop.signal, this.closeSignal]);
    let timedOut = false;
    let exited = false;
    let frames = 0;
    let lastFrame = -1;
    let wake: (() => void) | undefined;
    const subscription = this.session.subscribe(
      (event) => {
        if (event.type === "exit") exited = true;
        const resolve = wake;
        wake = undefined;
        resolve?.();
      },
      { coalesceMs: intervalMs }
    );
    this.watchStreams.add(stream);
    const timer =
      timeoutMs !== undefined && timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            localStop.abort();
            const resolve = wake;
            wake = undefined;
            resolve?.();
          }, timeoutMs)
        : undefined;
    const abort = (): void => {
      const resolve = wake;
      wake = undefined;
      resolve?.();
    };
    signal.addEventListener("abort", abort, { once: true });
    const waitForEvent = (): Promise<void> =>
      new Promise<void>((resolve) => {
        if (stream.events.length || stream.droppedEvents || exited || timedOut || signal.aborted) {
          resolve();
          return;
        }
        wake = resolve;
        stream.wake = resolve;
      });
    const flush = (): void => {
      if (stream.droppedEvents) {
        emit("dropped", {
          type: "dropped",
          droppedEvents: stream.droppedEvents,
          droppedBytes: stream.droppedBytes,
          atMs: this.currentAtMs(),
        });
        stream.droppedEvents = 0;
        stream.droppedBytes = 0;
      }
      for (const { event, bytes } of stream.events.splice(0)) {
        stream.bytes = Math.max(0, stream.bytes - bytes);
        emit(event.type, event);
      }
    };
    try {
      while (true) {
        flush();
        if (timedOut) return { frames, timedOut: true };
        if (signal.aborted) throw watchCancelledError(this.closeSignal);
        if (exited || this.session.info().status !== "running") {
          flush();
          return { frames, timedOut: false };
        }
        if (stream.options.includeFrames) {
          const outcome = await observeWatchFrame(this.session, signal, this.closeSignal, () => timedOut);
          // PROCESS_EXITED is terminal even if session.info() has not flipped yet: flush raw events
          // queued during the observation, then end normally without waiting for another wake or timeout.
          // No synthetic exit event is added; exit events are delivered only when the session queued one.
          if (outcome.kind === "exited") {
            flush();
            return { frames, timedOut: false };
          }
          // Loop back to the head so queued raw events are flushed in order before a timeout return,
          // and FRAME_PENDING is re-armed without waiting for another publish.
          if (outcome.kind === "timedOut" || outcome.kind === "retry") continue;
          if (outcome.kind === "observed") {
            const observation = outcome.observation;
            if (observation.snapshot.frameId !== lastFrame) {
              lastFrame = observation.snapshot.frameId;
              frames += 1;
              emit("frame", observation);
            }
          }
        }
        await waitForEvent();
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      this.watchStreams.delete(stream);
      subscription.dispose();
    }
  }
}
