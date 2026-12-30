import { SessionWatch, type WatchResult, type WatchEventName } from "./watch.js";
export { MAX_WATCH_QUEUE_BYTES, MAX_WATCH_QUEUE_EVENTS, type WatchResult, type WatchEventName } from "./watch.js";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { IDisposable } from "node-pty";
import { TuiLensError } from "../core/errors.js";
import { compactSnapshot } from "../core/compact.js";
import { diffSnapshots, snapshotLineCells } from "../core/diff.js";
import { snapshotStyleGrid } from "../core/styles.js";
import { encodeInput, encodeScrollBatches } from "../core/input.js";
import { sliceUtf16, splitGraphemes } from "../core/graphemes.js";
import { MAX_INPUT_BYTES } from "../core/limits.js";
import type {
  ClipboardState,
  CursorState,
  InputAction,
  InputGuard,
  Observation,
  ObserveOptions,
  ObserveView,
  SessionInfo,
  SnapshotDiff,
  SnapshotFrame,
  StyleGrid,
  TerminalEngine,
  TerminalSnapshot,
  TerminalState,
  FrameAccessOptions,
  MatchStyle,
  Region,
  ResolvedTerminalProfile,
  TextProbe,
  WatchEventsOptions,
} from "../core/types.js";
import {
  dimensions,
  inputGuard,
  MAX_TEXT_DELAY_MS,
  MAX_TOTAL_TYPING_MS,
  regionWithin,
  textDelayMs,
} from "../core/validation.js";
import { regionFingerprint } from "../core/locator.js";
import { validateMarker, type RecordingWriter } from "../recording/writer.js";
import { ProtocolReplyGuard, rewriteTerminalProfileReplies, type ProtocolRepliesOptions } from "./protocol-replies.js";
import type { PtyHandle } from "./pty-runtime.js";

const MAX_PENDING_BYTES = 16 * 1024 * 1024;
const MAX_BATCH_CHARS = 32 * 1024;
const BURST_WINDOW_MS = 2;
const OUTPUT_SLICE_MS = 4;
const outputGraphemes = new Intl.Segmenter("en", { granularity: "grapheme" });
const MAX_SESSION_SUBSCRIBERS = 16;
const MAX_SUBSCRIBER_COALESCE_MS = 60_000;
export const MAX_FRAME_HISTORY = 16;

export interface SessionFrameEvent {
  type: "frame";
  frameId: number;
  session: SessionInfo;
}

export interface SessionExitEvent {
  type: "exit";
  session: SessionInfo;
  exitCode?: number;
}

export type SessionEvent = SessionFrameEvent | SessionExitEvent;
export type SessionEventSubscriber = (event: SessionEvent) => void;

export interface SessionSubscription {
  dispose(): void;
}

interface SubscriberState {
  listener: SessionEventSubscriber;
  coalesceMs: number;
  timer: NodeJS.Timeout | null;
  latestFrame: SessionFrameEvent | null;
}

export interface SessionMetrics {
  receivedBytes: number;
  appliedBytes: number;
  pendingBytes: number;
  peakPendingBytes: number;
  pauseCount: number;
  pauseDurationMs: number;
  writeBatches: number;
  protocolQueries: number;
  protocolRepliesForwarded: number;
  protocolRepliesDropped: number;
  lastProtocolReplyLatencyMs: number;
}

export interface OperationControl {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** 取消只取消调用者的等待；已经进入引擎的写入不能回滚，队列仍保持顺序。 */
export function controlled<T>(promise: Promise<T>, control: OperationControl, code = "OPERATION_TIMEOUT"): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    let finished = false;
    const cleanup = () => {
      clearTimeout(timer);
      control.signal?.removeEventListener("abort", abort);
    };
    const fail = (error: unknown) => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(error);
    };
    const abort = () => fail(new TuiLensError("ABORTED", "操作已取消"));
    if (control.signal?.aborted) {
      fail(new TuiLensError("ABORTED", "操作已取消"));
      void promise.catch(() => undefined);
      return;
    }
    control.signal?.addEventListener("abort", abort, { once: true });
    if (control.timeoutMs !== undefined) {
      timer = setTimeout(() => fail(new TuiLensError(code, "操作未在期限内完成")), control.timeoutMs);
    }
    promise.then((value) => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve(value);
    }, fail);
  });
}

interface TypingPlan {
  /** 上界在上限内时已分词；否则推迟到队列内校验通过后再分词，避免会被拒绝的大文本分词两次。 */
  graphemes: string[] | undefined;
  delayMs: number;
  estimatedMs: number;
}

/**
 * 逐字输入计划；只在 text、delayMs 为合法正整数且文本长度合法时存在。
 * 非法值一律返回 undefined，由排队后的 textDelayMs()/encodeInput() 抛 INVALID_ARGUMENT，
 * 避免在排队前做无界分词或把超时预算算到 setTimeout 的 32 位上限之外。
 */
function typingPlan(action: InputAction): TypingPlan | undefined {
  if (!action || action.type !== "text" || typeof action.text !== "string") return undefined;
  const delayMs = action.delayMs;
  if (typeof delayMs !== "number" || !Number.isInteger(delayMs) || delayMs <= 0 || delayMs > MAX_TEXT_DELAY_MS) {
    return undefined;
  }
  if (Buffer.byteLength(action.text) > MAX_INPUT_BYTES) return undefined;
  // 字素数不超过 UTF-16 长度：上界在上限内时必然合法，可以直接分词；
  // 上界超限时是否合法取决于真实字素数，留给队列内的 textDelayMs() 判定，不在这里先分一次。
  const upperBoundMs = action.text.length * delayMs;
  const graphemes = upperBoundMs <= MAX_TOTAL_TYPING_MS ? splitGraphemes(action.text) : undefined;
  return { graphemes, delayMs, estimatedMs: Math.min(upperBoundMs, MAX_TOTAL_TYPING_MS) };
}

/** 逐字延时的唤醒信号：调用方取消、会话关闭、进程退出或外层超时都会立即中断等待。 */
function typingSignal(
  control: OperationControl,
  close: AbortSignal,
  exit: AbortSignal,
  local: AbortController
): AbortSignal {
  const signals = [close, exit, local.signal];
  if (control.signal) signals.push(control.signal);
  return AbortSignal.any(signals);
}

/** 单会话串行屏障：浏览器状态读取和截图之间不接纳新的终端写入。 */
export class ManagedSession {
  private tail: Promise<void> = Promise.resolve();
  private fault: Error | undefined;
  private frameId = 0;
  private observationId = 0;
  private batch: string[] = [];
  private batchChars = 0;
  private batchBytes = 0;
  private cancelBatchTimer: (() => void) | undefined;
  private lastOutputAt = -Infinity;
  private outputSliceStarted = 0;
  private pausedAt: number | undefined;
  private closing = false;
  private closePromise: Promise<void> | undefined;
  private disposables: IDisposable[] = [];
  private readonly exitPromise: Promise<void>;
  private resolveExit: () => void = () => {};
  private readonly exitWaiters = new Set<() => void>();
  private readonly subscribers = new Set<SubscriberState>();
  private readonly frameHistory = new Map<number, SnapshotFrame>();
  private exitPublished = false;
  /**
   * 会话级样式跟踪开关：默认关闭，observe 不采集任何样式，旧路径零额外开销。
   * 只有 view:"styled" 会开启；开启后本会话后续所有 observe（compact/full/cells/diff、wait/
   * inputAndWait 内部观察）都采集并随帧历史保留样式表，使 diff.styleChanges 可用。
   */
  private styleTracking = false;
  private readonly closeController = new AbortController();
  private readonly watchers = new SessionWatch(this, this.closeController.signal, () => this.currentAtMs());
  private readonly exitController = new AbortController();
  private exited = false;
  /** 输入互斥链：保证 input() 之间保序；逐字等待不占用 this.tail。 */
  private inputTail: Promise<void> = Promise.resolve();
  /** 尚未结束的逐字输入数量；大于 0 时后续输入必须排在输入互斥链上。 */
  private typingInFlight = 0;
  private readonly protocolGuard: ProtocolReplyGuard;
  private readonly startedAt = performance.now();

  /** 统一的会话相对时间；录制开启时与录制时间轴对齐，否则回退到会话起点。 */
  private currentAtMs(): number {
    return this.recorder ? this.recorder.currentAtMs() : Math.round(performance.now() - this.startedAt);
  }
  private readonly counters: SessionMetrics = {
    receivedBytes: 0,
    appliedBytes: 0,
    pendingBytes: 0,
    peakPendingBytes: 0,
    pauseCount: 0,
    pauseDurationMs: 0,
    writeBatches: 0,
    protocolQueries: 0,
    protocolRepliesForwarded: 0,
    protocolRepliesDropped: 0,
    lastProtocolReplyLatencyMs: 0,
  };

  constructor(
    private readonly details: SessionInfo,
    private readonly engine: TerminalEngine,
    private readonly pty: PtyHandle,
    private readonly artifactDir: string,
    private readonly recorder?: RecordingWriter,
    protocolReplies?: ProtocolRepliesOptions,
    private readonly profile?: ResolvedTerminalProfile,
    private readonly finishRecordingOnClose = false
  ) {
    this.protocolGuard = new ProtocolReplyGuard(protocolReplies);
    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
    this.disposables.push(pty.onData((data) => this.receive(data)));
    this.disposables.push(
      pty.onExit(({ exitCode }) => {
        // Windows 终止路径上 node-pty 可能不给退出码；录制与事件统一记为 -1，
        // 避免写出自身 replay/export 解析器拒绝的 exit 事件。
        const code = Number.isInteger(exitCode) ? exitCode : -1;
        this.exited = true;
        // 进程退出立即唤醒逐字输入的等待，不必睡满当前字素间隔。
        this.exitController.abort();
        this.resolveExit();
        // 最后一批输出先入队；已退出状态只能在它完成后对外可见。
        this.sealBatch();
        void this.enqueue(async () => {
          this.details.status = "exited";
          this.details.exitCode = code;
          try {
            await this.recorder?.append({ type: "exit", code });
            this.watchers.push({ type: "exit", code, atMs: this.currentAtMs() });
            // Workflows may still append pass/fail markers after waiting for exit.
            if (!this.finishRecordingOnClose) await this.recorder?.close();
          } finally {
            this.publishExit();
            for (const wake of [...this.exitWaiters]) wake();
          }
        }).catch((error: unknown) => this.setFault(error));
      })
    );
  }

  info(): SessionInfo {
    return {
      ...this.details,
      ...(this.engine.renderer ? { renderer: this.engine.renderer } : {}),
      ...(this.engine.visualSyncDegraded ? { visualSyncDegraded: true } : {}),
    };
  }

  metrics(): SessionMetrics {
    return {
      ...this.counters,
      ...this.protocolGuard.metrics(),
      pauseDurationMs:
        this.counters.pauseDurationMs + (this.pausedAt === undefined ? 0 : performance.now() - this.pausedAt),
    };
  }

  /** 读取会话级内存虚拟剪贴板；不访问宿主机剪贴板，也不等待绘制。 */
  async clipboard(selection?: string): Promise<ClipboardState> {
    this.assertUsable();
    if (!this.engine.clipboardState) {
      return { content: "", selection: selection?.trim().slice(0, 8) || "c", updatedAt: new Date(0).toISOString() };
    }
    return this.engine.clipboardState(selection);
  }

  /**
   * 写入业务 marker。未开启录制时仍推送给实时订阅者并返回相对时间戳。
   * 校验失败会拒绝，确保调用方能发现超限的 name/label/data。
   */
  mark(name: string, label?: string, data?: Record<string, unknown>): Promise<number> {
    this.assertUsable();
    validateMarker(name, label, data);
    // 先提交已经收到的 PTY 输出，避免 marker 前后的内容被合并到同一个后续批次。
    this.sealBatch();
    const pending = this.enqueue(async () => {
      this.assertUsable();
      const marker = validateMarker(name, label, data);
      await this.recorder?.append({ type: "marker", ...marker });
      const atMs = this.currentAtMs();
      // 实时事件流与落盘录制解耦：未开启录制时也要把 marker 推给 watch 订阅者。
      this.watchers.push({ type: "marker", ...marker, atMs });
      return atMs;
    });
    return pending;
  }

  /** 直接写入会话级内存虚拟剪贴板。 */
  async setClipboard(text: string, selection?: string): Promise<ClipboardState> {
    this.assertUsable();
    if (!this.engine.setClipboardState) {
      throw new TuiLensError("ENGINE_CLOSED", "当前终端引擎不支持虚拟剪贴板");
    }
    return this.engine.setClipboardState(text, selection);
  }

  /** 剥离仅属于 styled 视图的样式摘要，保持旧视图输出与之前完全一致。 */
  private withoutStyleSummary(snapshot: TerminalSnapshot): TerminalSnapshot {
    const {
      theme: _theme,
      baselineBackground: _baselineBackground,
      styles: _styles,
      stylesTruncated: _stylesTruncated,
      ...rest
    } = snapshot;
    return rest;
  }

  /** styled 视图：保留 compact 裁剪后的文本，透传引擎采集的主题、主背景基线与有界样式摘要。 */
  private styledSnapshot(snapshot: TerminalSnapshot): TerminalSnapshot {
    const compact = compactSnapshot(snapshot);
    return {
      ...compact,
      ...(snapshot.theme === undefined ? {} : { theme: snapshot.theme }),
      ...(snapshot.baselineBackground === undefined ? {} : { baselineBackground: snapshot.baselineBackground }),
      ...(snapshot.styles === undefined ? {} : { styles: snapshot.styles }),
      ...(snapshot.stylesTruncated === true ? { stylesTruncated: true as const } : {}),
    };
  }

  private prepareFrame(
    snapshot: TerminalSnapshot,
    lineCells: Map<number, readonly string[]>,
    styleGrid?: StyleGrid
  ): SnapshotFrame {
    const lines = snapshot.lines.map((line) => line.replace(/[ \t]+$/u, ""));
    // Custom engines may already supply a grid; retain only the text columns required for Unicode diffs.
    for (const [y, row] of snapshot.cells.entries()) {
      if (!row.length || lineCells.has(y) || !/[^\x00-\x7f]/u.test(lines[y] ?? "")) continue;
      const columns = row.map((cell) => (cell.width === 0 ? "" : cell.text || " "));
      while (columns.at(-1) === " ") columns.pop();
      lineCells.set(y, columns);
    }
    return {
      frameId: snapshot.frameId,
      cols: snapshot.cols,
      rows: snapshot.rows,
      lines,
      ...(lineCells.size ? { lineCells } : {}),
      ...(styleGrid ? { styleGrid } : {}),
      cursor: { ...snapshot.cursor },
      modes: {
        ...snapshot.modes,
        ...(snapshot.modes.keyboard ? { keyboard: { ...snapshot.modes.keyboard } } : {}),
      },
    };
  }

  private rememberFrame(frame: SnapshotFrame): void {
    this.frameHistory.delete(frame.frameId);
    this.frameHistory.set(frame.frameId, frame);
    while (this.frameHistory.size > MAX_FRAME_HISTORY) {
      const oldest = this.frameHistory.keys().next().value;
      if (oldest === undefined) break;
      this.frameHistory.delete(oldest);
    }
  }

  /**
   * 订阅器只保留最新帧通知，不排队历史输出；高频写入在 coalesceMs 内合并，
   * 退出事件立即发送。调用方必须在不再观察时 dispose。
   */
  subscribe(listener: SessionEventSubscriber, options: { coalesceMs?: number } = {}): SessionSubscription {
    if (this.subscribers.size >= MAX_SESSION_SUBSCRIBERS) {
      throw new TuiLensError("SESSION_SUBSCRIBER_LIMIT", "会话事件订阅者已达到上限");
    }
    const coalesceMs = options.coalesceMs ?? 16;
    if (!Number.isInteger(coalesceMs) || coalesceMs < 0 || coalesceMs > MAX_SUBSCRIBER_COALESCE_MS) {
      throw new TuiLensError("INVALID_ARGUMENT", `订阅合并窗口必须是 0～${MAX_SUBSCRIBER_COALESCE_MS} ms 的整数`);
    }
    const state: SubscriberState = { listener, coalesceMs, timer: null, latestFrame: null };
    this.subscribers.add(state);
    return {
      dispose: () => {
        if (state.timer) clearTimeout(state.timer);
        state.timer = null;
        state.latestFrame = null;
        this.subscribers.delete(state);
      },
    };
  }

  private publishFrame(): void {
    if (!this.subscribers.size) return;
    const event: SessionFrameEvent = {
      type: "frame",
      frameId: this.frameId,
      session: this.info(),
    };
    for (const subscriber of this.subscribers) {
      subscriber.latestFrame = event;
      if (subscriber.timer) continue;
      subscriber.timer = setTimeout(
        () => {
          subscriber.timer = null;
          const frame = subscriber.latestFrame;
          subscriber.latestFrame = null;
          if (frame && this.subscribers.has(subscriber)) {
            try {
              subscriber.listener(frame);
            } catch {
              // 订阅器异常不能破坏会话写入或服务端连接。
            }
          }
        },
        Math.max(1, subscriber.coalesceMs)
      );
    }
  }

  private publishExit(): void {
    if (this.exitPublished) return;
    this.exitPublished = true;
    const event: SessionExitEvent = {
      type: "exit",
      session: this.info(),
      ...(typeof this.details.exitCode === "number" ? { exitCode: this.details.exitCode } : {}),
    };
    for (const subscriber of this.subscribers) {
      if (subscriber.timer) clearTimeout(subscriber.timer);
      subscriber.timer = null;
      subscriber.latestFrame = null;
      try {
        subscriber.listener(event);
      } catch {
        // 退出通知是尽力而为；关闭流程不能被单个订阅器阻塞。
      }
    }
  }

  protocolResponse(data: string): void {
    if (this.closing || this.exited || this.fault) return;
    const rewritten = this.profile ? rewriteTerminalProfileReplies(data, this.profile) : data;
    if (!rewritten || !this.protocolGuard.shouldForward(rewritten)) return;
    try {
      this.pty.write(rewritten);
    } catch (error) {
      this.setFault(error);
    }
  }

  private setFault(error: unknown): void {
    this.fault ??= error instanceof Error ? error : new Error(String(error));
    this.recorder?.markTruncated();
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation);
    this.tail = result.then(
      () => {},
      () => {}
    );
    return result;
  }

  /** Operations already queued may still be committing after their caller was cancelled. */
  whenQueuedOperationsSettle(): Promise<void> {
    this.sealBatch();
    // 逐字循环不在 this.tail 上：取消后它可能还在写最后一个字素，必须连同输入互斥链一起等待。
    return Promise.all([this.tail, this.inputTail]).then(() => {});
  }

  private assertUsable(requireRunning = false): void {
    if (this.closing || this.details.status === "closed") {
      throw new TuiLensError("SESSION_CLOSED", "会话已关闭");
    }
    if (this.fault) throw new TuiLensError("ENGINE_FAILED", "终端引擎处理失败", { reason: this.fault.message });
    if (requireRunning && (this.exited || this.details.status !== "running")) {
      throw new TuiLensError("PROCESS_EXITED", "终端进程已经退出");
    }
  }

  private receive(data: string): void {
    if (!data.length || this.closing || this.fault) return;
    this.protocolGuard.observeOutput(data);
    const bytes = Buffer.byteLength(data);
    this.counters.receivedBytes += bytes;
    // 暂停时仍可能有数据在途；硬上限防止失控进程耗尽守护进程内存。
    if (this.counters.pendingBytes + bytes > MAX_PENDING_BYTES) {
      this.setFault(new Error("终端待处理输出超过 16 MiB"));
      try {
        this.pty.kill();
      } catch (error) {
        this.setFault(error);
      }
      return;
    }
    this.counters.pendingBytes += bytes;
    this.counters.peakPendingBytes = Math.max(this.counters.peakPendingBytes, this.counters.pendingBytes);
    if (this.pausedAt === undefined && this.counters.pendingBytes > MAX_PENDING_BYTES / 2) {
      try {
        this.pty.pause();
        this.pausedAt = performance.now();
        this.counters.pauseCount += 1;
      } catch (error) {
        this.setFault(error);
      }
    }
    if (this.counters.pendingBytes === bytes) this.outputSliceStarted = performance.now();
    this.batch.push(data);
    this.batchChars += data.length;
    this.batchBytes += bytes;
    if (this.batchChars > MAX_BATCH_CHARS) this.flushFullBatches();
    if (!this.cancelBatchTimer) this.scheduleBatch();
  }

  private scheduleBatch(): void {
    // 到期只请求消费。队列忙时继续合并到真正轮到这一批；显式屏障或满批会先换掉 batch。
    const batch = this.batch;
    const ready = () => {
      void this.tail.then(() => {
        if (this.batch === batch) this.sealBatch();
      });
    };
    if (performance.now() - this.lastOutputAt < BURST_WINDOW_MS) {
      // 连续小块跨多个 poll 轮次到达。窗口从首块起算，后续数据不延长等待。
      const timer = setTimeout(ready, BURST_WINDOW_MS);
      this.cancelBatchTimer = () => clearTimeout(timer);
    } else {
      const immediate = setImmediate(ready);
      this.cancelBatchTimer = () => clearImmediate(immediate);
    }
  }

  private resetBatch(): void {
    this.cancelBatchTimer?.();
    this.cancelBatchTimer = undefined;
    this.batch = [];
    this.batchChars = 0;
    this.batchBytes = 0;
  }

  private flushFullBatches(): void {
    const data = this.batch.join("");
    let remainingBytes = this.batchBytes;
    this.resetBatch();
    // 先合并再切，连跨 PTY 回调的字素也能看到。常见 ASCII 边界无需分词。
    let segments: Intl.Segments | undefined;
    let start = 0;
    while (data.length - start > MAX_BATCH_CHARS) {
      let end = start + MAX_BATCH_CHARS;
      if (data.charCodeAt(end) > 127 || data.charCodeAt(end - 1) > 127) {
        segments ??= outputGraphemes.segment(data);
        const boundary = segments.containing(end)!.index;
        // 单个字素本身超过硬上限时仍需前进，至少不切断代理对。
        end = boundary > start ? boundary : start + sliceUtf16(data, start, end).length;
      } else if (data[end - 1] === "\r" && data[end] === "\n") {
        end -= 1;
      }
      const part = data.slice(start, end);
      const bytes = Buffer.byteLength(part);
      this.enqueueOutput(part, bytes);
      remainingBytes -= bytes;
      start = end;
    }
    this.batch.push(data.slice(start));
    this.batchChars = data.length - start;
    this.batchBytes = remainingBytes;
  }

  private sealBatch(): void {
    if (!this.batch.length) return;
    const data = this.batch.length === 1 ? this.batch[0]! : this.batch.join("");
    const bytes = this.batchBytes;
    this.resetBatch();
    this.enqueueOutput(data, bytes);
  }

  private enqueueOutput(data: string, bytes: number): void {
    void this.enqueue(async () => {
      try {
        if (!this.closing && !this.fault) {
          await this.engine.write(data);
          if (this.recorder) await this.recorder.append({ type: "output", data });
          this.lastOutputAt = performance.now();
          this.counters.appliedBytes += bytes;
          this.counters.writeBatches += 1;
          this.frameId += 1;
          this.watchers.push({ type: "output", data, atMs: this.currentAtMs() }, this.frameId);
          this.publishFrame();
        }
      } finally {
        this.counters.pendingBytes -= bytes;
        if (this.pausedAt !== undefined && this.counters.pendingBytes < MAX_PENDING_BYTES / 4) {
          this.counters.pauseDurationMs += performance.now() - this.pausedAt;
          this.pausedAt = undefined;
          if (!this.closing && !this.exited) this.pty.resume();
        }
      }
      // 同步解析时连续的 Promise 微任务可能饿死 PTY、超时和取消回调。
      if (
        this.counters.pendingBytes &&
        !this.closing &&
        !this.fault &&
        this.lastOutputAt - this.outputSliceStarted >= OUTPUT_SLICE_MS
      ) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        this.outputSliceStarted = performance.now();
      }
    }).catch((error: unknown) => this.setFault(error));
  }

  observe(
    options: ObserveOptions = {},
    control: OperationControl = {},
    frame: FrameAccessOptions = {}
  ): Promise<Observation> {
    this.assertUsable();
    return this.observeReady(options, control, frame);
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
    this.assertUsable();
    return this.watchers.watch(intervalMs, control, emit, timeoutMs, options);
  }

  async hasText(text: string, control: OperationControl): Promise<boolean | undefined> {
    if (!this.engine.hasText) return undefined;
    this.assertUsable();
    this.sealBatch();
    const pending = this.enqueue(async () => {
      this.assertUsable();
      if (control.signal?.aborted) throw new TuiLensError("ABORTED", "等待已取消");
      return this.engine.hasText!(text);
    });
    return controlled(pending, control);
  }

  async probeText(
    text: string,
    region: Region | undefined,
    style: MatchStyle | undefined,
    control: OperationControl
  ): Promise<(TextProbe & { frameId: number }) | undefined> {
    if (!this.engine.probeText) return undefined;
    this.assertUsable();
    this.sealBatch();
    const pending = this.enqueue(async () => {
      this.assertUsable();
      if (control.signal?.aborted) throw new TuiLensError("ABORTED", "等待已取消");
      if (region) regionWithin(region, this.details.cols, this.details.rows);
      const result = await this.engine.probeText!(text, region, style);
      return { ...result, frameId: this.frameId };
    });
    return controlled(pending, control);
  }

  async paint(control: OperationControl = {}): Promise<{ paintMs: number } | undefined> {
    if (!this.engine.paint) return undefined;
    this.assertUsable();
    this.sealBatch();
    const pending = this.enqueue(async () => {
      this.assertUsable();
      return this.engine.paint!();
    });
    return controlled(pending, control);
  }

  private async observeReady(
    options: ObserveOptions,
    control: OperationControl,
    frame: FrameAccessOptions = {}
  ): Promise<Observation> {
    const view: ObserveView = options.view ?? "compact";
    if (!["compact", "diff", "full", "cells", "styled"].includes(view)) {
      throw new TuiLensError("INVALID_ARGUMENT", "observe.view 必须是 compact、diff、full、cells 或 styled");
    }
    if (view === "diff" && options.fromFrameId === undefined) {
      throw new TuiLensError("INVALID_ARGUMENT", "observe view=diff 需要 fromFrameId");
    }
    if (options.fromFrameId !== undefined && (!Number.isInteger(options.fromFrameId) || options.fromFrameId < 0)) {
      throw new TuiLensError("INVALID_ARGUMENT", "observe.fromFrameId 必须是非负整数");
    }
    const deadline = performance.now() + (control.timeoutMs ?? 10_000);
    let lastError: unknown;
    const signal = control.signal
      ? AbortSignal.any([control.signal, this.closeController.signal])
      : this.closeController.signal;
    do {
      this.assertUsable();
      if (signal.aborted) throw new TuiLensError("ABORTED", "操作已取消");
      this.sealBatch();
      let cancelled = false;
      // 单次尝试的取消域：controlled 超时/取消只拒绝对调用方的等待，pending 仍可能继续执行；
      // catch 中立即 attempt.abort()，pending 在截图/落盘等 await 之后的检查点识别并停止提交（含 styled 跟踪开关）。
      const attempt = new AbortController();
      const attemptSignal = AbortSignal.any([signal, attempt.signal]);
      const pending = this.enqueue(async () => {
        this.assertUsable();
        if (cancelled || attemptSignal.aborted) throw new TuiLensError("ABORTED", "观察已取消");
        const lineCells = new Map<number, readonly string[]>();
        // 按需开启样式跟踪：默认路径不请求 styles，引擎零样式开销；首次 styled 成功后整个会话持续跟踪。
        // 这里只计算本次是否请求样式；提交 this.styleTracking 必须等本次观察完整成功（见返回 observation 前）。
        const trackStyles = this.styleTracking || view === "styled";
        const frameOptions: FrameAccessOptions = {
          ...frame,
          // 只有 cells 视图、以及已开启样式跟踪后的 diff 才采集字符格：后者用于把样式变化对齐到目标字素并附带
          // 目标文本。从未 styled 的默认 diff 保持旧轻量路径（cells:false，仅靠 lineCells 旁路做文本 diff）。
          cells: view === "cells" || (view === "diff" && trackStyles),
          styles: trackStyles,
          ...(options.scrollback === undefined ? {} : { scrollback: options.scrollback }),
        };
        snapshotLineCells.set(frameOptions, lineCells);
        let snapshot: TerminalSnapshot;
        let styleGrid: StyleGrid | undefined;
        try {
          snapshot = await this.engine.snapshot(this.frameId, frameOptions);
          // 只有引擎实际写了旁路（内置引擎且请求了 styles）才保留样式表；旧 compact 帧没有 styleGrid。
          styleGrid = trackStyles ? snapshotStyleGrid.get(frameOptions) : undefined;
        } finally {
          snapshotLineCells.delete(frameOptions);
          snapshotStyleGrid.delete(frameOptions);
        }
        if (options.region) regionWithin(options.region, snapshot.cols, snapshot.rows);
        const base = view === "diff" ? this.frameHistory.get(options.fromFrameId!) : undefined;
        const target = this.prepareFrame(snapshot, lineCells, styleGrid);
        let visible: TerminalSnapshot;
        let diff: SnapshotDiff | undefined;
        if (view === "compact") {
          visible = compactSnapshot(snapshot);
        } else if (view === "styled") {
          visible = this.styledSnapshot(snapshot);
        } else if (view === "full") {
          visible = { ...this.withoutStyleSummary(snapshot), cells: [] };
        } else if (view === "cells") {
          visible = this.withoutStyleSummary(snapshot);
        } else {
          // diff
          if (base) {
            diff = {
              ...diffSnapshots(base, target, snapshot.cells),
              omittedSnapshotText: true,
            };
            visible = { ...this.withoutStyleSummary(snapshot), text: "", lines: [], cells: [] };
          } else {
            diff = {
              baseFrameId: options.fromFrameId!,
              targetFrameId: snapshot.frameId,
              unchanged: false,
              changedLines: [],
              fallbackFull: true,
            };
            visible = compactSnapshot(snapshot);
          }
        }
        const observation: Observation = {
          session: this.info(),
          snapshot: visible,
          screenshot: null,
          ...(diff ? { diff } : {}),
        };
        if (cancelled || attemptSignal.aborted) throw new TuiLensError("ABORTED", "观察已取消");
        if (options.screenshot === true) {
          const capture = await this.engine.screenshot(options.region, { cursor: options.cursor ?? "hide" });
          if (cancelled || attemptSignal.aborted) throw new TuiLensError("ABORTED", "观察已取消");
          const prefix = join(this.artifactDir, `${this.details.id}-${this.frameId}-${++this.observationId}`);
          await mkdir(this.artifactDir, { recursive: true, mode: 0o700 });
          const path = `${prefix}.png`;
          await writeFile(path, capture.png, { mode: 0o600 });
          observation.screenshot = {
            path,
            width: capture.width,
            height: capture.height,
            frameId: snapshot.frameId,
            ...(options.region ? { region: options.region } : {}),
            cursor: options.cursor === "show" ? "shown" : "hidden",
          };
          // 文本快照之后可能首次挂载视觉层或回退到 DOM，以这张 PNG 实际使用的绘制环境为准。
          observation.session = this.info();
          if (capture.render) {
            observation.snapshot.render = capture.render;
            observation.session.renderer = capture.render.renderer;
          }
          await writeFile(`${prefix}.json`, JSON.stringify(observation, null, 2), { mode: 0o600 });
        }
        // 只有完整成功的观察才提交 diff 基线与样式跟踪，避免失败或取消的截图淘汰可用历史。
        if (cancelled || attemptSignal.aborted) throw new TuiLensError("ABORTED", "观察已取消");
        this.rememberFrame(target);
        if (view === "styled") this.styleTracking = true;
        return observation;
      });
      try {
        return await controlled(pending, {
          signal: attemptSignal,
          timeoutMs: Math.max(1, deadline - performance.now()),
        });
      } catch (error) {
        cancelled = true;
        // 调用方超时/取消或本次尝试失败：立即中止本次尝试，pending 后续检查点不再提交任何状态。
        attempt.abort();
        if (this.closing) throw new TuiLensError("SESSION_CLOSED", "会话已关闭");
        if (!(error instanceof TuiLensError) || error.code !== "FRAME_PENDING") throw error;
        if (frame.allowPendingFrame !== true) lastError = error;
        // 同步输出的结束序列仍需消费；必须释放队列后再等待，不能持锁等下一帧。
        await controlled(sleep(8), {
          signal,
          timeoutMs: Math.max(1, deadline - performance.now()),
        }).catch((timeoutError: unknown) => {
          if (
            lastError instanceof TuiLensError &&
            timeoutError instanceof TuiLensError &&
            timeoutError.code === "OPERATION_TIMEOUT"
          )
            throw lastError;
          throw timeoutError;
        });
      }
    } while (performance.now() < deadline);
    throw new TuiLensError("FRAME_PENDING", "应用的同步输出帧未在期限内结束");
  }

  input(action: InputAction, guard?: InputGuard, control: OperationControl = {}): Promise<SessionInfo> {
    return this.inputWithFrame(action, guard, control).then((result) => result.session);
  }

  inputWithFrame(
    action: InputAction,
    guard?: InputGuard,
    control: OperationControl = {}
  ): Promise<{
    session: SessionInfo;
    frameId: number;
    cursor: CursorState;
  }> {
    return this.inputWithFrameOptions(action, guard, control);
  }

  inputWithFrameOptions(
    action: InputAction,
    guard: InputGuard | undefined,
    control: OperationControl = {},
    frame: FrameAccessOptions = {}
  ): Promise<{
    session: SessionInfo;
    frameId: number;
    cursor: CursorState;
  }> {
    this.assertUsable(true);
    this.sealBatch();
    let cancelled = false;
    const check = () => {
      if (cancelled || control.signal?.aborted) throw new TuiLensError("ABORTED", "输入已取消");
    };
    // 逐字输入的超时预算必须在排队前确定；非法 delayMs 仍在排队后的校验中拒绝。
    const typing = typingPlan(action);
    const typingController = new AbortController();
    const perform = (alreadyQueued: boolean) =>
      this.performInput(action, guard, control, frame, check, typing, typingController, alreadyQueued);
    let pending: Promise<{ session: SessionInfo; frameId: number; cursor: CursorState }>;
    let acquired: Promise<void> | undefined;
    let released = false;
    // 调用方的守卫先于操作结束而拒绝（取消、超时、信号已中止）时也立即释放：
    // 逐字循环随后必然在下一个检查点停下，不应再让同一事件循环内的后续输入绕到互斥链上。
    const release = (): void => {
      if (released) return;
      released = true;
      if (typing) this.typingInFlight -= 1;
    };
    if (typing || this.typingInFlight > 0) {
      // 逐字输入在 this.tail 之外等待；所有输入都要先拿到输入互斥锁，保证 input() 之间保序。
      let signalAcquired = (): void => {};
      acquired = new Promise<void>((resolve) => {
        signalAcquired = resolve;
      });
      const operation = this.inputTail.then(() => {
        signalAcquired();
        // 等待逐字输入锁时，新的 PTY 输出可能仍在合批。守卫和按键编码必须看到这些变化。
        this.sealBatch();
        return perform(false);
      });
      if (typing) this.typingInFlight += 1;
      this.inputTail = operation.then(release, release);
      pending = operation;
    } else {
      // 没有逐字输入在途：与旧实现完全一致，提交时同步入队，保持与 mark()/resize() 的相对顺序。
      pending = this.enqueue(() => perform(true));
      this.inputTail = pending.then(
        () => {},
        () => {}
      );
    }
    const timeoutMs = control.timeoutMs ?? Math.max(10_000, (typing?.estimatedMs ?? 0) + 10_000);
    // 缺省预算从拿到输入互斥锁后才开始计时，排队等待另有上限，
    // 避免排在慢速逐字输入之后的输入被超时丢弃；调用方显式传入 timeoutMs 时仍从提交起算。
    // 等待期间会话关闭或进程退出同样立即结束，并报告对应错误而不是等满上限。
    const guarded =
      acquired && control.timeoutMs === undefined
        ? controlled(acquired, {
            signal: AbortSignal.any(
              control.signal
                ? [control.signal, this.closeController.signal, this.exitController.signal]
                : [this.closeController.signal, this.exitController.signal]
            ),
            timeoutMs: MAX_TOTAL_TYPING_MS + 10_000,
          })
            .catch((error: unknown) => {
              if (this.closing) throw new TuiLensError("SESSION_CLOSED", "会话已关闭");
              if (this.exited) throw new TuiLensError("PROCESS_EXITED", "终端进程已经退出");
              throw error;
            })
            .then(() => controlled(pending, { ...control, timeoutMs }))
        : controlled(pending, { ...control, timeoutMs });
    return guarded.catch((error) => {
      cancelled = true;
      typingController.abort();
      release();
      throw error;
    });
  }

  private async performInput(
    action: InputAction,
    guard: InputGuard | undefined,
    control: OperationControl,
    frame: FrameAccessOptions,
    check: () => void,
    typing: TypingPlan | undefined,
    typingController: AbortController,
    alreadyQueued: boolean
  ): Promise<{
    session: SessionInfo;
    frameId: number;
    cursor: CursorState;
  }> {
    // 校验、guard 与状态读取仍在 this.tail 内原子完成；逐字写入随后在链外进行。
    // 调用方已经同步入队时直接执行，不能再入队一次，否则会与自己互相等待。
    const prepare = async () => {
      this.assertUsable(true);
      check();
      textDelayMs(action);
      inputGuard(guard, this.details.cols, this.details.rows);
      if (guard?.frameId !== undefined && guard.frameId !== this.frameId) {
        throw new TuiLensError("STALE_FRAME", "操作引用的画面已过期，请重新观察");
      }
      if (guard?.region) {
        const snapshot = await this.engine.snapshot(this.frameId, frame);
        if (regionFingerprint(snapshot, guard.region.bounds) !== guard.region.fingerprint) {
          throw new TuiLensError("STALE_REGION", "操作目标区域已变化，请重新定位");
        }
      }
      // 输入只需模式和尺寸，不读整屏字符格，也不等待绘制。
      const state = await this.engine.state();
      check();
      const inputFrameId = this.frameId;
      if (typing) {
        // 先整体校验（控制字符与长度），避免逐字写到一半才失败。
        encodeInput(action, state);
        return { typing: true as const, inputFrameId, cursor: state.cursor };
      }
      // 到达首/尾的滚动分批发往 PTY：单次写入 2000 个事件会形成突发输入，
      // 且无法在中间取消。普通输入仍是一次写入。
      const batches = encodeScrollBatches(action, state);
      if (batches) {
        for (const batch of batches) {
          check();
          if (this.closing || this.exited) throw new TuiLensError("PROCESS_EXITED", "终端进程已经退出");
          this.pty.write(batch);
          // 让出事件循环，使取消、背压与退出事件能在这批之间生效。
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      } else {
        this.pty.write(encodeInput(action, state));
      }
      await this.recorder?.append({ type: "input", action });
      this.watchers.push({ type: "input", action, atMs: this.currentAtMs() });
      return { typing: false as const, result: { session: this.info(), frameId: inputFrameId, cursor: state.cursor } };
    };
    const prepared = await (alreadyQueued ? prepare() : this.enqueue(prepare));
    if (!prepared.typing) return prepared.result;
    if (!typing) throw new TuiLensError("INVALID_ARGUMENT", "逐字输入计划丢失");
    return this.typeGraphemes(action, typing, prepared, control, typingController, check);
  }

  /**
   * 逐字写入在 this.tail 之外进行：字素之间的等待不阻塞回显消费、录制、观察与退出处理。
   * 输入互斥链保证其他 input() 不会与这里的写入交错。
   */
  private async typeGraphemes(
    action: InputAction,
    typing: TypingPlan,
    prepared: { inputFrameId: number; cursor: CursorState },
    control: OperationControl,
    typingController: AbortController,
    check: () => void
  ): Promise<{
    session: SessionInfo;
    frameId: number;
    cursor: CursorState;
  }> {
    const signal = typingSignal(control, this.closeController.signal, this.exitController.signal, typingController);
    // 队列内校验已通过；上界超限的文本在这里才分词（只分一次）。
    const graphemes = typing.graphemes ?? splitGraphemes(action.type === "text" ? action.text : "");
    const last = graphemes.length - 1;
    for (const [index, grapheme] of graphemes.entries()) {
      check();
      // 会话关闭、引擎故障与进程退出都立即终止逐字写入；引擎故障不能等到写完才被发现。
      this.assertUsable(true);
      this.pty.write(grapheme);
      if (index < last) {
        // 可取消延时：取消、超时、进程退出或会话关闭都会立即唤醒，随后由循环顶部的检查统一报错。
        await sleep(typing.delayMs, undefined, { signal }).catch(() => undefined);
      }
    }
    // 录制与 watch 仍只记录一条 input 事件；回显由 sealBatch 按真实时间写入 output 事件。
    await this.recorder?.append({ type: "input", action });
    this.watchers.push({ type: "input", action, atMs: this.currentAtMs() });
    return { session: this.info(), frameId: prepared.inputFrameId, cursor: prepared.cursor };
  }

  resize(cols: number, rows: number, control: OperationControl = {}): Promise<SessionInfo> {
    dimensions(cols, rows);
    this.assertUsable(true);
    this.sealBatch();
    let cancelled = false;
    const pending = this.enqueue(async () => {
      this.assertUsable(true);
      if (cancelled || control.signal?.aborted) throw new TuiLensError("ABORTED", "尺寸变更已取消");
      // 一旦开始变更引擎尺寸，必须同步更新 PTY，不能在中间取消形成两套尺寸。
      await this.engine.resize(cols, rows);
      this.pty.resize(cols, rows);
      this.details.cols = cols;
      this.details.rows = rows;
      await this.recorder?.append({ type: "resize", cols, rows });
      this.frameId += 1;
      this.watchers.push({ type: "resize", cols, rows, atMs: this.currentAtMs() }, this.frameId);
      this.publishFrame();
      return this.info();
    });
    return controlled(pending, { timeoutMs: 10000, ...control }).catch((error) => {
      cancelled = true;
      throw error;
    });
  }

  async waitForExit(control: OperationControl): Promise<void> {
    this.assertUsable();
    if (this.details.status === "exited") return;
    const signal = control.signal
      ? AbortSignal.any([control.signal, this.closeController.signal])
      : this.closeController.signal;
    // 不向一个永久 Promise 持续追加 then；超时/取消后移除订阅，长期运行不会积累等待者。
    await new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const cleanup = () => {
        clearTimeout(timer);
        this.exitWaiters.delete(done);
        signal.removeEventListener("abort", abort);
      };
      const done = () => {
        cleanup();
        resolve();
      };
      const abort = () => {
        cleanup();
        reject(new TuiLensError(this.closing ? "SESSION_CLOSED" : "ABORTED", "等待已取消"));
      };
      if (signal.aborted) {
        abort();
        return;
      }
      this.exitWaiters.add(done);
      signal.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => {
        cleanup();
        reject(new TuiLensError("WAIT_TIMEOUT", "进程未在期限内退出"));
      }, control.timeoutMs ?? 10_000);
    });
    this.assertUsable();
  }

  close(): Promise<void> {
    this.closePromise ??= this.closeResources();
    return this.closePromise;
  }

  private async closeResources(): Promise<void> {
    // 显式关闭会丢弃仍在排队的数据，不能把这份录制标记为完整。
    if (this.counters.receivedBytes !== this.counters.appliedBytes || this.fault) this.recorder?.markTruncated();
    this.closing = true;
    this.closeController.abort();
    this.sealBatch();
    let closeError: unknown;
    try {
      if (!this.exited) {
        this.pty.kill();
        try {
          await controlled(this.exitPromise, { timeoutMs: 1500 }, "PROCESS_STOP_TIMEOUT");
        } catch {
          if (process.platform === "win32") this.pty.kill();
          else this.pty.kill("SIGKILL");
          await controlled(this.exitPromise, { timeoutMs: 1500 }, "PROCESS_STOP_TIMEOUT");
        }
      } else if (process.platform === "win32") {
        // node-pty 的自然退出仅关闭输出管道；显式 kill 还会释放 ConPTY worker 与输入句柄。
        this.pty.kill();
      }
    } catch (error) {
      closeError = error;
    }
    this.pty.dispose?.();
    for (const disposable of this.disposables.splice(0)) disposable.dispose();
    // 先关闭浏览器可打断卡住的 evaluate；再等待队列收敛，不能让 close 无限悬挂。
    try {
      await this.engine.close();
    } catch (error) {
      closeError ??= error;
    }
    try {
      await controlled(this.tail, { timeoutMs: 2000 });
    } catch (error) {
      closeError ??= error;
    }
    try {
      await this.recorder?.close();
    } catch (error) {
      closeError ??= error;
    }
    this.details.status = "closed";
    this.publishExit();
    this.frameHistory.clear();
    for (const subscriber of this.subscribers) {
      if (subscriber.timer) clearTimeout(subscriber.timer);
    }
    this.subscribers.clear();
    if (closeError) throw closeError;
  }
}
