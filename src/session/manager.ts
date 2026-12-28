import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { waitForConditions } from "./wait.js";
import * as nodePty from "node-pty";
import { PNG } from "pngjs";
import { TuiLensError } from "../core/errors.js";
import { EVIDENCE_SCREENSHOT_TIMEOUT_MS } from "../core/limits.js";
import { findText, regionFingerprint } from "../core/locator.js";
import { clickTarget } from "../core/click-target.js";
import { resolveExecutable } from "../core/executable.js";
import type {
  ClickTextDeliveryDetails,
  ClickTextResult,
  ClickTextTarget,
  ClipboardState,
  ClickTextOptions,
  EngineFactory,
  InteractionEvidence,
  InteractionEvidenceOptions,
  InputAction,
  InputAndWaitResult,
  InputGuard,
  InputWaitOptions,
  LaunchOptions,
  ManagerOptions,
  MatchOptions,
  Observation,
  ObserveOptions,
  ProgressReporter,
  Region,
  SessionInfo,
  TextMatch,
  WatchEventsOptions,
  WaitOptions,
  WaitResult,
} from "../core/types.js";
import { clickTextOptions, integer, launchOptions, waitOptions } from "../core/validation.js";
import { createBrowserEngine, createBrowserEngineFactory } from "../engine/browser-engine.js";
import { ManagedSession, type OperationControl, type SessionMetrics, type WatchEventName } from "./session.js";
import { directPty, installWindowsConptyCleanup, type PtyHandle } from "./pty-runtime.js";
import { spawnIsolatedPty } from "./pty-worker-client.js";
import { RecordingWriter } from "../recording/writer.js";
import { replayRecording, type ReplayOptions } from "../recording/replay.js";
import { compareArtifact, type VisualOptions } from "../visual/artifacts.js";
import { runScenario } from "../scenario/runner.js";
import { runPerf, type PerfRunOptions } from "../perf/runner.js";
import { applyTerminalProfileOverrides, resolveTerminalProfile } from "../profiles/index.js";

const HOST_TERMINAL_ENV = new Set([
  "TERM",
  "COLORTERM",
  "FORCE_COLOR",
  "NO_COLOR",
  "TERM_PROGRAM",
  "TERM_PROGRAM_VERSION",
  "TERM_SESSION_ID",
  "KITTY_WINDOW_ID",
  "KITTY_PID",
  "KITTY_LISTEN_ON",
  "WEZTERM_PANE",
  "WEZTERM_EXECUTABLE",
  "ITERM_SESSION_ID",
  "LC_TERMINAL",
  "LC_TERMINAL_VERSION",
  "WT_SESSION",
  "WT_PROFILE_ID",
  "ALACRITTY_WINDOW_ID",
  "ALACRITTY_SOCKET",
  "VSCODE_IPC_HOOK_CLI",
  "TMUX",
  "TMUX_PANE",
  "VTE_VERSION",
]);

function removeEnv(env: Record<string, string>, key: string): void {
  for (const existing of Object.keys(env)) {
    if (existing.toLowerCase() === key.toLowerCase()) delete env[existing];
  }
}

function setEnv(env: Record<string, string>, key: string, value: string): void {
  removeEnv(env, key);
  env[key] = value;
}

function getEnv(env: Record<string, string>, key: string): string | undefined {
  const existing = Object.keys(env).find((candidate) => candidate.toLowerCase() === key.toLowerCase());
  return existing === undefined ? undefined : env[existing];
}

// undefined is the shared CLI scope. A workflow session stays private until its runner closes it.
const WORKFLOW_OWNER = Symbol("workflow");
type Owner = string | typeof WORKFLOW_OWNER | undefined;
interface SessionEntry {
  session: ManagedSession;
  owner: Owner;
  acquisitionId: string | undefined;
  token: Buffer | undefined;
  operations: number;
  closing: boolean;
}

interface LaunchScope {
  owner: Owner;
  acquisitionId?: string | undefined;
  released: boolean;
  cleanup?: Promise<void>;
}

function notOwned(): TuiLensError {
  return new TuiLensError("SESSION_NOT_OWNED", "当前调用方未获授权操作此会话");
}

function evidenceEnabled(options: InteractionEvidenceOptions | undefined): boolean {
  return options?.before === true || options?.after === true || options?.annotateTarget === true;
}

/** 把 observe 的截图元数据转换为统一的 evidence 结构。 */
function screenshotInfo(
  screenshot: NonNullable<Observation["screenshot"]> | null | undefined
):
  | { path: string; width: number; height: number; frameId: number; region?: Region; cursor?: "hidden" | "shown" }
  | undefined {
  if (!screenshot) return undefined;
  return {
    path: screenshot.path,
    width: screenshot.width,
    height: screenshot.height,
    frameId: screenshot.frameId,
    ...(screenshot.region ? { region: screenshot.region } : {}),
    ...(screenshot.cursor ? { cursor: screenshot.cursor } : {}),
  };
}

function errorReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 点击已送达后证据采集失败：保留原始失败的 code/双语消息及 details，
 * 并附加 accepted、target 与失败前已完整取得的 evidence。
 * 非 TuiLensError 与 errorRecord 的语义一致：INTERNAL、messageZh 为原始原因、
 * messageEn 为固定英文内部错误；details.reason 保留原始原因供报告记录。
 * annotationError 只记录主失败之后补做标注又失败的次要原因，不覆盖主错误。
 */
function clickTextDeliveryFailure(
  error: unknown,
  target: ClickTextTarget,
  evidence: InteractionEvidence,
  annotationError?: string
): TuiLensError {
  const delivery: ClickTextDeliveryDetails = {
    accepted: true,
    target,
    evidence,
    ...(annotationError === undefined ? {} : { annotationError }),
  };
  if (error instanceof TuiLensError) {
    const originalDetails =
      error.details !== null && typeof error.details === "object" && !Array.isArray(error.details)
        ? (error.details as Record<string, unknown>)
        : undefined;
    return new TuiLensError(
      error.code,
      error.messageZh,
      {
        ...originalDetails,
        ...(originalDetails === undefined && error.details !== undefined ? { causeDetails: error.details } : {}),
        ...delivery,
      },
      error.messageEn,
      { cause: error }
    );
  }
  const reason = errorReason(error);
  return new TuiLensError("INTERNAL", reason, { reason, ...delivery }, "An unexpected internal error occurred.", {
    cause: error,
  });
}

/**
 * 在点击前截图上叠加目标框与落点十字，写入独立文件；不覆盖原始截图。
 * 高亮色为半透明琥珀色，测试会断言该区域存在预期颜色。
 */
async function annotateTargetArtifact(
  screenshot: NonNullable<InteractionEvidence["beforeScreenshot"]>,
  target: ClickTextResult["target"],
  cols: number,
  rows: number,
  artifactDir: string
): Promise<NonNullable<InteractionEvidence["annotatedScreenshot"]>> {
  const source = await readFile(screenshot.path);
  const image = PNG.sync.read(source, { checkCRC: true });
  const cellWidth = image.width / cols;
  const cellHeight = image.height / rows;
  const highlight = { r: 37, g: 99, b: 235 };
  const cross = { r: 255, g: 193, b: 7 };
  const blend = (offset: number, color: { r: number; g: number; b: number }, alpha: number): void => {
    image.data[offset] = Math.round(image.data[offset]! * (1 - alpha) + color.r * alpha);
    image.data[offset + 1] = Math.round(image.data[offset + 1]! * (1 - alpha) + color.g * alpha);
    image.data[offset + 2] = Math.round(image.data[offset + 2]! * (1 - alpha) + color.b * alpha);
  };
  // 目标文本区域：细边框。
  const border = 2;
  const frame = (region: Region): void => {
    const left = Math.max(0, Math.floor(region.x * cellWidth));
    const top = Math.max(0, Math.floor(region.y * cellHeight));
    const right = Math.min(image.width, Math.ceil((region.x + region.width) * cellWidth));
    const bottom = Math.min(image.height, Math.ceil((region.y + region.height) * cellHeight));
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) {
        const edge = x - left < border || right - x <= border || y - top < border || bottom - y <= border;
        if (edge) blend((y * image.width + x) * 4, highlight, 0.85);
      }
    }
  };
  frame(target.region);
  frame(target.hitbox);
  // 落点十字：覆盖一个字符格大小的横竖线。
  const px = Math.floor(target.point.x * cellWidth + cellWidth / 2);
  const py = Math.floor(target.point.y * cellHeight + cellHeight / 2);
  const arm = Math.max(4, Math.floor(Math.min(cellWidth, cellHeight)));
  for (let x = px - arm; x <= px + arm; x += 1) {
    if (x >= 0 && x < image.width) blend((py * image.width + x) * 4, cross, 0.95);
  }
  for (let y = py - arm; y <= py + arm; y += 1) {
    if (y >= 0 && y < image.height) blend((y * image.width + px) * 4, cross, 0.95);
  }
  await mkdir(artifactDir, { recursive: true, mode: 0o700 });
  const path = join(artifactDir, `${randomUUID()}-annotated.png`);
  await writeFile(path, PNG.sync.write(image), { mode: 0o600 });
  return {
    path,
    width: image.width,
    height: image.height,
    frameId: screenshot.frameId,
    ...(screenshot.region ? { region: screenshot.region } : {}),
    ...(screenshot.cursor ? { cursor: screenshot.cursor } : {}),
  };
}

/** 应用服务同时供 CLI 与 MCP 使用，不依赖具体传输协议。 */
export class SessionManager {
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly scopedLaunches = new Map<LaunchScope, Promise<SessionInfo>>();
  private readonly pendingLaunches = new Set<Promise<{ info: SessionInfo; session: ManagedSession }>>();
  private readonly closedIds = new Map<string, Owner>();
  private readonly launchCleanupErrors: unknown[] = [];
  private readonly offline = new Map<Promise<unknown>, AbortController>();
  private disposed = false;
  private closing: Promise<void> | undefined;
  private launchAdmission: Promise<void> = Promise.resolve();

  private readonly maxSessions: number;
  private readonly ptyWorker: boolean;
  private readonly engineFactory: EngineFactory;
  private readonly shutdownEngine: (() => Promise<void>) | undefined;

  constructor(private readonly options: ManagerOptions) {
    this.maxSessions = options.maxSessions ?? 8;
    if (!Number.isInteger(this.maxSessions) || this.maxSessions < 1 || this.maxSessions > 128) {
      throw new TuiLensError("INVALID_ARGUMENT", "maxSessions 必须是 1～128 的整数");
    }
    this.ptyWorker = options.ptyWorker === true;
    // 默认在管理器内部共享一个按需 BrowserHost；纯文本会话不会拉起浏览器。
    if (options.engineFactory) {
      this.engineFactory = options.engineFactory;
    } else {
      const factory = createBrowserEngineFactory(options.executablePath);
      this.engineFactory = factory;
      this.shutdownEngine = () => factory.shutdown();
    }
  }

  async launch(options: LaunchOptions, ownerId?: string, acquisitionId?: string): Promise<SessionInfo> {
    const scope = { owner: ownerId, acquisitionId, released: false };
    const task = this.launchSession(options, scope);
    if (ownerId === undefined) return task;
    // Include launches queued for admission when their MCP connection disconnects.
    this.scopedLaunches.set(scope, task);
    try {
      return await task;
    } finally {
      this.scopedLaunches.delete(scope);
    }
  }

  launchWorkflow(options: LaunchOptions): Promise<SessionInfo> {
    return this.launchSession(options, { owner: WORKFLOW_OWNER, released: false });
  }

  private async launchSession(options: LaunchOptions, scope: LaunchScope): Promise<SessionInfo> {
    launchOptions(options);
    if (this.disposed) throw new TuiLensError("MANAGER_CLOSED", "会话管理器已关闭");
    const release = await this.reserveSlot(`最多同时保留 ${this.maxSessions} 个会话，请先关闭不再使用的会话`);
    if (scope.released) {
      release();
      throw new TuiLensError("ABORTED", "会话启动已取消");
    }
    const pending = this.launchProcess(options, scope);
    this.pendingLaunches.add(pending);
    // 槽位已由 pendingLaunches 占用；释放准入锁，让其他启动可以并行准备引擎。
    release();
    try {
      const launched = await pending;
      this.pendingLaunches.delete(pending);
      this.sessions.set(launched.info.id, {
        session: launched.session,
        owner: scope.owner,
        acquisitionId: scope.acquisitionId,
        token: undefined,
        operations: 0,
        closing: false,
      });
      if (scope.released) {
        scope.cleanup = this.close(launched.info.id);
        await scope.cleanup;
        throw new TuiLensError("ABORTED", "会话启动已取消");
      }
      return launched.info;
    } catch (error) {
      this.pendingLaunches.delete(pending);
      throw error;
    }
  }

  /**
   * 启动槽位先按顺序分配，再创建引擎。满载时优先回收最旧的已退出会话；
   * 已退出会话在真正需要槽位前仍保留最后画面，运行中的会话不会被自动关闭。
   */
  private async reserveSlot(limitMessage: string): Promise<() => void> {
    const prior = this.launchAdmission;
    let releaseAdmission: () => void = () => {};
    const current = new Promise<void>((resolve) => {
      releaseAdmission = resolve;
    });
    this.launchAdmission = prior.then(() => current);
    await prior;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      releaseAdmission();
    };
    try {
      if (this.disposed) throw new TuiLensError("MANAGER_CLOSED", "会话管理器已关闭");
      await this.reclaimExitedSessions();
      if (this.disposed) throw new TuiLensError("MANAGER_CLOSED", "会话管理器已关闭");
      if (this.slotsUsed() >= this.maxSessions) {
        throw new TuiLensError("SESSION_LIMIT", limitMessage, {
          maxSessions: this.maxSessions,
        });
      }
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }

  private slotsUsed(): number {
    return this.sessions.size + this.pendingLaunches.size + this.offline.size;
  }

  private async reclaimExitedSessions(): Promise<void> {
    while (this.slotsUsed() >= this.maxSessions) {
      const oldestExited = [...this.sessions.values()]
        .filter((entry) => entry.operations === 0 && entry.owner !== WORKFLOW_OWNER)
        .map((entry) => entry.session.info())
        .filter((session) => session.status === "exited")
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt))[0];
      if (!oldestExited) return;
      await this.close(oldestExited.id);
    }
  }

  private async launchProcess(
    options: LaunchOptions,
    scope: LaunchScope
  ): Promise<{ info: SessionInfo; session: ManagedSession }> {
    const cwd = resolve(options.cwd ?? process.cwd());
    try {
      if (!(await stat(cwd)).isDirectory()) throw new Error("不是目录");
    } catch {
      throw new TuiLensError("INVALID_CWD", "cwd 不存在或不是可读取目录");
    }
    const cols = options.cols ?? 160;
    const rows = options.rows ?? 50;
    const profile = applyTerminalProfileOverrides(await resolveTerminalProfile(options.terminalProfile, { cwd }), {
      ...(options.graphics === undefined ? {} : { graphics: options.graphics }),
      ...(options.colorMode === undefined ? {} : { colorMode: options.colorMode }),
    });
    let pty: PtyHandle | undefined;
    let session: ManagedSession | undefined;
    let recorder: RecordingWriter | undefined;
    const engine = await this.engineFactory({
      cols,
      rows,
      profile,
      onData: (data) => {
        session?.protocolResponse(data);
      },
      ...(this.options.executablePath ? { executablePath: this.options.executablePath } : {}),
      ...(this.options.fontFamily ? { fontFamily: this.options.fontFamily } : {}),
      ...(this.options.fontFile ? { fontFile: this.options.fontFile } : {}),
      ...(options.renderer === undefined ? {} : { renderer: options.renderer }),
      ...(options.clipboard === undefined ? {} : { clipboard: options.clipboard }),
    });
    try {
      if (this.disposed) throw new TuiLensError("MANAGER_CLOSED", "管理器在启动期间已关闭");
      if (scope.released) throw new TuiLensError("ABORTED", "会话启动已取消");
      const sessionId = randomUUID();
      if (options.recording) {
        const { env: _env, source: _source, ...renderProfile } = profile;
        recorder = await RecordingWriter.create(
          resolve(this.options.artifactDir),
          sessionId,
          {
            type: "header",
            version: 2,
            cols,
            rows,
            renderer: engine.renderer ?? "headless",
            profile: renderProfile,
          },
          options.recording.maxBytes
        );
      }
      if (this.disposed) throw new TuiLensError("MANAGER_CLOSED", "管理器在启动期间已关闭");
      const env = Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
      );
      // 模拟终端不能继承宿主终端身份，否则应用会看到两套互相矛盾的 TERM 声明。
      for (const key of Object.keys(env)) {
        if (HOST_TERMINAL_ENV.has(key.toUpperCase())) delete env[key];
      }
      for (const [key, value] of Object.entries(profile.env)) setEnv(env, key, value);
      for (const [key, value] of Object.entries(options.env ?? {})) setEnv(env, key, value);
      if (options.colorMode === "ansi256") {
        removeEnv(env, "COLORTERM");
        removeEnv(env, "NO_COLOR");
        setEnv(env, "FORCE_COLOR", "2");
      } else if (options.colorMode === "none") {
        removeEnv(env, "COLORTERM");
        setEnv(env, "NO_COLOR", "1");
        setEnv(env, "FORCE_COLOR", "0");
      } else if (options.colorMode === "truecolor") {
        removeEnv(env, "NO_COLOR");
        setEnv(env, "COLORTERM", "truecolor");
        setEnv(env, "FORCE_COLOR", "3");
      }
      const requested =
        process.platform === "win32" && ["node", "nodejs", "node.exe"].includes(options.command.toLowerCase())
          ? process.execPath
          : options.command;
      const resolved = await resolveExecutable(requested, { cwd, env });
      if (scope.released) throw new TuiLensError("ABORTED", "会话启动已取消");
      const name = getEnv(env, "TERM") ?? "xterm-256color";
      const useConptyDll =
        process.platform === "win32" && (options.terminalProfile !== undefined || options.graphics !== undefined);
      if (this.ptyWorker) {
        pty = await spawnIsolatedPty({
          command: resolved.file,
          args: options.args ?? [],
          name,
          cols,
          rows,
          cwd,
          env,
          ...(useConptyDll ? { useConptyDll: true } : {}),
        });
      } else {
        const spawned = nodePty.spawn(resolved.file, options.args ?? [], {
          name,
          cols,
          rows,
          cwd,
          env,
          ...(useConptyDll ? { useConptyDll: true } : {}),
        });
        installWindowsConptyCleanup(spawned);
        pty = directPty(spawned);
      }
      const info: SessionInfo = {
        id: sessionId,
        pid: pty.pid,
        cols,
        rows,
        status: "running",
        exitCode: null,
        createdAt: new Date().toISOString(),
        terminalProfile: profile.name,
        ...(engine.renderer ? { renderer: engine.renderer } : {}),
        ...(recorder ? { recordingPath: recorder.path } : {}),
        ...(resolved.resolved ? { resolvedCommand: resolved.resolved } : {}),
      };
      session = new ManagedSession(
        info,
        engine,
        pty,
        resolve(this.options.artifactDir),
        recorder,
        options.protocolReplies,
        profile,
        scope.owner === WORKFLOW_OWNER
      );
      return { info: session.info(), session };
    } catch (error) {
      const cleanupErrors: unknown[] = [];
      try {
        pty?.kill();
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
      try {
        pty?.dispose?.();
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
      try {
        await engine.close();
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
      try {
        await recorder?.close();
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
      if (cleanupErrors.length) {
        this.launchCleanupErrors.push(...cleanupErrors);
        throw new AggregateError([error, ...cleanupErrors], "启动失败且部分资源清理失败");
      }
      if (error instanceof TuiLensError) throw error;
      throw new TuiLensError("PROCESS_START_FAILED", "无法启动终端进程", {
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private entry(id: string): SessionEntry {
    const entry = this.sessions.get(id);
    if (!entry) throw new TuiLensError("SESSION_NOT_FOUND", "未找到指定会话", { id });
    return entry;
  }

  private session(id: string): ManagedSession {
    return this.entry(id).session;
  }

  private ownedEntry(id: string, ownerId: string | undefined): SessionEntry {
    const entry = this.entry(id);
    if (entry.owner !== ownerId) throw notOwned();
    return entry;
  }

  async withOwnedSession<T>(id: string, ownerId: string | undefined, operation: () => Promise<T>): Promise<T> {
    const entry = this.ownedEntry(id, ownerId);
    if (entry.closing) throw new TuiLensError("SESSION_CLOSED", "会话已关闭");
    entry.operations++;
    try {
      const result = await operation();
      entry.operations--;
      return result;
    } catch (error) {
      // Deliver cancellation immediately. A resize already inside the engine must still
      // commit its PTY geometry before a recipient can take ownership.
      void entry.session.whenQueuedOperationsSettle().then(() => {
        entry.operations--;
      });
      throw error;
    }
  }

  handoff(id: string, ownerId: string | undefined): { token: string } {
    const entry = this.ownedEntry(id, ownerId);
    if (entry.closing) throw new TuiLensError("SESSION_CLOSED", "会话已关闭");
    entry.token = randomBytes(32);
    return { token: entry.token.toString("hex") };
  }

  adopt(id: string, token: string, ownerId: string | undefined, acquisitionId?: string): SessionInfo {
    const entry = this.entry(id);
    if (!entry.token || !/^[a-f0-9]{64}$/u.test(token) || !timingSafeEqual(Buffer.from(token, "hex"), entry.token)) {
      throw notOwned();
    }
    if (entry.operations > 0 || entry.closing) {
      throw new TuiLensError("SESSION_BUSY", "会话操作或关闭正在进行，暂时无法交接");
    }
    entry.owner = ownerId;
    entry.acquisitionId = acquisitionId;
    entry.token = undefined;
    return entry.session.info();
  }

  list(): SessionInfo[] {
    return [...this.sessions.values()].map((entry) => entry.session.info());
  }

  /** 已退出会话仍能读取末帧，但不应永久阻止 daemon 空闲退出。 */
  hasActiveWork(): boolean {
    if (this.pendingLaunches.size > 0 || this.offline.size > 0) return true;
    for (const entry of this.sessions.values()) {
      if (entry.operations > 0 || entry.session.info().status === "running") return true;
    }
    return false;
  }

  listOwned(ownerId: string | undefined, includeAll = false): SessionInfo[] {
    const sessions: SessionInfo[] = [];
    for (const entry of this.sessions.values()) {
      if (entry.owner === ownerId) {
        sessions.push(entry.session.info());
      } else if (includeAll) {
        const { id, pid, cols, rows, status, exitCode, createdAt } = entry.session.info();
        sessions.push({ id, pid, cols, rows, status, exitCode, createdAt });
      }
    }
    return sessions;
  }

  /** 供 daemon 健康检查使用的轻量状态，不读取引擎或字符格。 */
  runtimeStats(): {
    sessions: number;
    pendingLaunches: number;
    offline: number;
    disposed: boolean;
  } {
    return {
      sessions: this.sessions.size,
      pendingLaunches: this.pendingLaunches.size,
      offline: this.offline.size,
      disposed: this.disposed,
    };
  }

  /** 无浏览器调用的计数快照，性能采样不能复用完整 observe。 */
  metrics(id: string): SessionMetrics {
    return this.session(id).metrics();
  }

  /** 读取会话级内存虚拟剪贴板；off 策略下始终为空。 */
  clipboard(id: string, selection?: string): Promise<ClipboardState> {
    return this.session(id).clipboard(selection);
  }

  /** 直接写入会话级内存虚拟剪贴板，供测试粘贴/读取场景使用。 */
  setClipboard(id: string, text: string, selection?: string): Promise<ClipboardState> {
    return this.session(id).setClipboard(text, selection);
  }

  async replay(path: string, options: ReplayOptions = {}) {
    if (this.disposed) throw new TuiLensError("MANAGER_CLOSED", "会话管理器已关闭");
    const release = await this.reserveSlot(`会话和回放任务总数不能超过 ${this.maxSessions}`);
    try {
      const controller = new AbortController();
      const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
      // 回放与实时会话共享同一浏览器宿主，避免额外进程干扰性能测量。
      const task = replayRecording(
        path,
        { ...this.options, engineFactory: this.engineFactory },
        { ...options, signal }
      );
      this.offline.set(task, controller);
      release();
      try {
        return await task;
      } finally {
        this.offline.delete(task);
      }
    } finally {
      release();
    }
  }
  scenario(specification: unknown, signal?: AbortSignal, onProgress?: ProgressReporter) {
    return runScenario(this, specification, this.options.artifactDir, signal, onProgress);
  }
  perf(options: Omit<PerfRunOptions, "directory"> & { directory?: string }) {
    return runPerf(this, { ...options, directory: options.directory ?? this.options.artifactDir });
  }
  async compare(id: string, options: VisualOptions, control?: OperationControl) {
    // 视觉比较只需要 PNG；不为一次图像比对传输整屏字符格。
    const observation = await this.observe(
      id,
      {
        view: "compact",
        screenshot: true,
        ...(options.region ? { region: options.region } : {}),
        ...(options.cursor ? { cursor: options.cursor } : {}),
      },
      control
    );
    return compareArtifact(
      observation.screenshot!.path,
      options,
      this.options.artifactDir,
      observation.session.renderer
    );
  }

  observe(id: string, options?: ObserveOptions, control?: OperationControl): Promise<Observation> {
    return this.session(id).observe(options, control);
  }

  watch(
    id: string,
    intervalMs: number,
    control: OperationControl,
    emit: (event: WatchEventName, data: unknown) => void,
    timeoutMs?: number,
    options: WatchEventsOptions = {}
  ) {
    return this.session(id).watch(intervalMs, control, emit, timeoutMs, options);
  }

  paint(id: string, control?: OperationControl): Promise<{ paintMs: number } | undefined> {
    return this.session(id).paint(control);
  }

  /** 写入业务 marker；未开启录制时安全 no-op 并返回当前相对时间。 */
  mark(id: string, name: string, label?: string, data?: Record<string, unknown>): Promise<number> {
    return this.session(id).mark(name, label, data);
  }

  input(id: string, action: InputAction, guard?: InputGuard, control?: OperationControl): Promise<SessionInfo> {
    return this.session(id).input(action, guard, control);
  }

  async inputAndWait(
    id: string,
    action: InputAction,
    guard?: InputGuard,
    options: InputWaitOptions = {},
    control?: OperationControl,
    screenshot = false
  ): Promise<InputAndWaitResult> {
    const session = this.session(id);
    if (options.timeoutMs !== undefined) integer(options.timeoutMs, "wait.timeoutMs", 1, 300_000);
    if (options.conditions?.length) {
      waitOptions({
        conditions: options.conditions,
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      });
    }
    const evidenceOptions = evidenceEnabled(options.evidence) ? options.evidence : undefined;
    const wantsAfter = screenshot || evidenceOptions?.after === true;
    let beforeScreenshot: InteractionEvidence["beforeScreenshot"];
    if (evidenceOptions?.before === true) {
      beforeScreenshot = screenshotInfo(
        (
          await session.observe(
            { view: "compact", screenshot: true },
            { timeoutMs: EVIDENCE_SCREENSHOT_TIMEOUT_MS, ...(control?.signal ? { signal: control.signal } : {}) }
          )
        ).screenshot
      );
    }
    // evidence 采集（可能触发 Chromium 冷启动）不计入 wait 预算，否则 before 截图会耗尽超时。
    const started = performance.now();
    const accepted = await session.inputWithFrame(action, guard, control);
    // wait 预算只约束输入被接受之后的等待；逐字输入等慢速输入不占用它。
    const waitStarted = performance.now();
    const timeout = options.timeoutMs ?? 10_000;
    const remaining = () => Math.max(1, timeout - (performance.now() - waitStarted));
    try {
      const waited = await this.wait(
        id,
        {
          conditions: options.conditions ?? [],
          timeoutMs: remaining(),
          // Input is only accepted by a running process. Its subsequent exit is fresh evidence even without output.
          ...(options.conditions?.some((condition) => condition.kind === "exited")
            ? {}
            : { afterFrameId: accepted.frameId }),
          ...(options.onProgress
            ? { onProgress: (progress) => options.onProgress!({ ...progress, kind: "inputAndWait" }) }
            : {}),
          ...(control?.signal ? { signal: control.signal } : {}),
        },
        true
      );
      const observation = wantsAfter
        ? await session.observe(
            { view: "compact", screenshot: true },
            {
              timeoutMs: Math.max(EVIDENCE_SCREENSHOT_TIMEOUT_MS, remaining()),
              ...(control?.signal ? { signal: control.signal } : {}),
            }
          )
        : waited.observation;
      const afterScreenshot =
        evidenceOptions?.after === true ? screenshotInfo(observation.screenshot ?? undefined) : undefined;
      const evidence: InteractionEvidence | undefined =
        beforeScreenshot || afterScreenshot
          ? {
              ...(beforeScreenshot ? { beforeScreenshot } : {}),
              ...(afterScreenshot ? { afterScreenshot } : {}),
            }
          : undefined;
      return {
        session: observation.session,
        inputFrameId: accepted.frameId,
        cursorBefore: accepted.cursor,
        observation,
        elapsedMs: performance.now() - started,
        ...(evidence ? { evidence } : {}),
      };
    } catch (error) {
      if (error instanceof TuiLensError) {
        const details =
          error.details && typeof error.details === "object" && !Array.isArray(error.details)
            ? (error.details as Record<string, unknown>)
            : {};
        throw new TuiLensError(error.code, error.message, {
          ...details,
          accepted: true,
          inputFrameId: accepted.frameId,
        });
      }
      throw error;
    }
  }

  resize(id: string, cols: number, rows: number, control?: OperationControl): Promise<SessionInfo> {
    return this.session(id).resize(cols, rows, control);
  }

  async find(
    id: string,
    text: string,
    region?: Region,
    control?: OperationControl,
    options?: MatchOptions
  ): Promise<TextMatch[]> {
    const observation = await this.observe(id, { view: "cells", screenshot: false }, control);
    return findText(observation.snapshot, text, region, options).map((match) => ({
      ...match,
      frameId: observation.snapshot.frameId,
      fingerprint: regionFingerprint(observation.snapshot, match.region),
    }));
  }

  /** 原子点击使用已观察目标区域的指纹，动画改变其他区域不使它失效。 */
  async clickText(
    id: string,
    text: string,
    region?: Region,
    options: ClickTextOptions = {},
    control?: OperationControl
  ): Promise<ClickTextResult> {
    clickTextOptions(options);
    const observation = await this.session(id).observe({ view: "cells", screenshot: false }, control, {
      allowPendingFrame: options.allowPendingFrame ?? false,
    });
    const session = this.session(id);
    const {
      allowPendingFrame,
      hitbox: _hitbox,
      point: _point,
      offset: _offset,
      button,
      modifiers,
      evidence: _evidence,
      ...matching
    } = options;
    const matches = findText(
      observation.snapshot,
      text,
      region,
      matching.nth === undefined ? { selection: "unique", ...matching } : matching
    );
    if (matches.length !== 1) throw new TuiLensError("AMBIGUOUS_MATCH", "点击需要唯一匹配，或显式指定 nth");
    const match = matches[0]!;
    const target = clickTarget(match.region, observation.snapshot.cols, observation.snapshot.rows, options);
    const clickTargetInfo: ClickTextTarget = { text, region: match.region, hitbox: target.hitbox, point: target.point };
    const evidenceOptions = evidenceEnabled(options.evidence) ? options.evidence : undefined;
    // 证据按步骤暂存：只有完整取得的截图才写入 evidence，失败时随错误一起带回。
    const evidence: InteractionEvidence = {};
    let beforeScreenshot: InteractionEvidence["beforeScreenshot"];
    if (evidenceOptions?.before === true || evidenceOptions?.annotateTarget === true) {
      beforeScreenshot = screenshotInfo(
        (
          await session.observe(
            { view: "compact", screenshot: true },
            { timeoutMs: EVIDENCE_SCREENSHOT_TIMEOUT_MS, ...(control?.signal ? { signal: control.signal } : {}) }
          )
        ).screenshot
      );
      if (beforeScreenshot) evidence.beforeScreenshot = beforeScreenshot;
    }
    const clicked = await session.inputWithFrameOptions(
      {
        type: "click",
        x: target.point.x,
        y: target.point.y,
        ...(button === undefined ? {} : { button }),
        ...(modifiers === undefined ? {} : { modifiers }),
      },
      { region: { bounds: target.hitbox, fingerprint: regionFingerprint(observation.snapshot, target.hitbox) } },
      control,
      { allowPendingFrame: allowPendingFrame ?? false }
    );
    // 点击已经送达：保持成功路径的原始顺序，点击后立即采集 after，再生成标注，
    // 避免标注的 PNG 解码/编码/写入耗时推迟瞬态点击后画面的截图。证据按步骤暂存。
    if (evidenceOptions?.after === true) {
      try {
        const afterScreenshot = screenshotInfo(
          (
            await session.observe(
              { view: "compact", screenshot: true },
              { timeoutMs: EVIDENCE_SCREENSHOT_TIMEOUT_MS, ...(control?.signal ? { signal: control.signal } : {}) }
            )
          ).screenshot
        );
        if (afterScreenshot) evidence.afterScreenshot = afterScreenshot;
      } catch (error) {
        // after 失败是主错误。标注只依赖点击前截图与目标，若请求过则在失败路径尽力补做，
        // 成功则并入部分证据；补做也失败只记录次要原因，绝不覆盖主错误的 code/消息。
        let annotationError: string | undefined;
        if (evidenceOptions.annotateTarget === true && beforeScreenshot) {
          try {
            evidence.annotatedScreenshot = await annotateTargetArtifact(
              beforeScreenshot,
              clickTargetInfo,
              observation.snapshot.cols,
              observation.snapshot.rows,
              this.options.artifactDir
            );
          } catch (secondary) {
            annotationError = errorReason(secondary);
          }
        }
        throw clickTextDeliveryFailure(error, clickTargetInfo, { ...evidence }, annotationError);
      }
    }
    if (evidenceOptions?.annotateTarget === true && beforeScreenshot) {
      try {
        evidence.annotatedScreenshot = await annotateTargetArtifact(
          beforeScreenshot,
          clickTargetInfo,
          observation.snapshot.cols,
          observation.snapshot.rows,
          this.options.artifactDir
        );
      } catch (error) {
        // after 已完整取得；标注失败同样发生在点击送达之后，保留 before + after 与 accepted。
        throw clickTextDeliveryFailure(error, clickTargetInfo, { ...evidence });
      }
    }
    return {
      ...clicked.session,
      target: clickTargetInfo,
      ...(Object.keys(evidence).length ? { evidence } : {}),
    };
  }

  async wait(id: string, options: WaitOptions, internal = false): Promise<WaitResult> {
    if (!internal) waitOptions(options);
    const session = this.session(id);
    return waitForConditions(session, options);
  }

  async close(id: string): Promise<void> {
    if (this.closedIds.has(id)) return;
    const entry = this.entry(id);
    entry.closing = true;
    await entry.session.close();
    this.sessions.delete(id);
    this.closedIds.set(id, entry.owner);
    // 幂等窗口有界，避免长驻服务持续关闭会话时积累无限标识。
    if (this.closedIds.size > 64) this.closedIds.delete(this.closedIds.keys().next().value!);
  }

  async closeOwned(id: string, ownerId: string | undefined): Promise<void> {
    if (this.closedIds.has(id)) {
      if (this.closedIds.get(id) !== ownerId) throw notOwned();
      return;
    }
    this.ownedEntry(id, ownerId);
    await this.close(id);
  }

  async releaseAcquisition(
    id: string | undefined,
    acquisitionId: string,
    ownerId: string | undefined
  ): Promise<boolean> {
    for (const [sessionId, entry] of this.sessions) {
      if (id !== undefined && id !== sessionId) continue;
      // The original owner may have handed this session away and acquired it again.
      if (entry.owner === ownerId && entry.acquisitionId === acquisitionId) {
        await this.close(sessionId);
        return true;
      }
    }
    if (id === undefined) {
      for (const [scope, task] of this.scopedLaunches) {
        if (scope.owner === ownerId && scope.acquisitionId === acquisitionId) {
          await this.cancelLaunch(scope, task);
          return true;
        }
      }
    }
    return false;
  }

  private async cancelLaunch(scope: LaunchScope, task: Promise<SessionInfo>): Promise<void> {
    scope.released = true;
    try {
      await task;
    } catch (error) {
      // Startup cancellation is expected. Surface errors cleaning up any acquired resources.
      if (error instanceof AggregateError) throw error;
      await scope.cleanup;
    }
  }

  async releaseOwned(ownerId: string): Promise<number> {
    const pending: Promise<void>[] = [];
    for (const [scope, task] of this.scopedLaunches) {
      if (scope.owner !== ownerId) continue;
      pending.push(this.cancelLaunch(scope, task));
    }
    // Start every close synchronously so adoption cannot interleave with the owner check.
    const closing: Promise<void>[] = [];
    for (const [id, entry] of this.sessions) {
      if (entry.owner === ownerId) closing.push(this.close(id));
    }
    const results = await Promise.allSettled([...closing, ...pending]);
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
    return closing.length;
  }

  closeAll(): Promise<void> {
    this.disposed = true;
    this.closing ??= this.closeResources();
    return this.closing;
  }

  private async closeResources(): Promise<void> {
    for (const controller of this.offline.values()) controller.abort();
    await Promise.allSettled([...this.offline.keys()]);
    // 启动中的引擎也属于本管理器；closeAll 不能在它们完成清理前返回。
    await Promise.allSettled([...this.pendingLaunches]);
    const results = await Promise.allSettled([...this.sessions.keys()].map((id) => this.close(id)));
    // 会话全部关闭后再释放共享浏览器；顺序反过来会让仍在关闭的页面失去宿主。
    try {
      await this.shutdownEngine?.();
    } catch (error) {
      this.launchCleanupErrors.push(error);
    }
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
    if (this.launchCleanupErrors.length) {
      throw new AggregateError(this.launchCleanupErrors, "启动中的资源未能全部释放");
    }
  }
}
