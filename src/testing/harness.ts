import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { TuiLensError } from "../core/errors.js";
import { EVIDENCE_SCREENSHOT_TIMEOUT_MS } from "../core/limits.js";
import type { EngineFactory, LaunchOptions, ManagerOptions, RendererKind, SessionInfo } from "../core/types.js";
import { renderScenarioHtmlReport, writeHtmlReport } from "../reporting/html-report.js";
import type { ScenarioResult } from "../scenario/runner.js";
import { SessionManager } from "../session/manager.js";
import { runtimePaths } from "../transport/paths.js";
import { Terminal, TuiLensAssertionError } from "./assertions.js";

export interface TestHarnessOptions {
  /** 证据产物目录；缺省沿用 SessionManager 的默认 artifact 目录。 */
  artifactDir?: string;
  renderer?: RendererKind;
  /** 内置 preset 键/名称，或 JSON profile 路径。 */
  terminalProfile?: string;
  /** 回调失败时是否自动产出单文件 HTML 证据报告；默认 true。 */
  htmlOnFailure?: boolean;
  /** 自定义引擎工厂，便于在单测里注入假引擎。 */
  engineFactory?: EngineFactory;
}

/** 单个测试用例的夹具：管理会话、记录交互步骤、失败时产出 HTML 证据。 */
export interface TestHarness {
  readonly manager: SessionManager;
  readonly artifactDir: string;
  /** 以 workflow 归属启动，避免被其他 owner 的 releaseOwned 误释放。 */
  launch(options: LaunchOptions): Promise<SessionInfo>;
  /** launch + Terminal 断言句柄。 */
  terminal(options: LaunchOptions): Promise<Terminal>;
  /**
   * 启动会话、执行回调；回调抛出且 htmlOnFailure 未关闭时，
   * 自动抓取失败时刻截图与快照并写出单文件 HTML 报告，
   * 报告路径挂载到 `TuiLensAssertionError.assertion.htmlReport`，原异常栈保留。
   */
  withTerminal<Return>(
    launchOptions: LaunchOptions,
    fn: (app: Terminal, manager: SessionManager) => Promise<Return> | Return
  ): Promise<Return>;
  /** 释放本夹具持有的全部会话与浏览器资源。 */
  dispose(): Promise<void>;
}

/** 失败证据报告路径；挂在 `TuiLensAssertionError.assertion` 上。 */
export interface HtmlReportAttachment {
  htmlReport?: string;
}

/**
 * 一步到位的辅助函数：创建夹具、执行回调、始终释放资源。
 *
 * ```ts
 * await withTerminal({ command: "my-tui" }, async (app) => {
 *   await app.expectText("Ready");
 * });
 * ```
 */
export async function withTerminal<Return>(
  launchOptions: LaunchOptions,
  fn: (app: Terminal, manager: SessionManager) => Promise<Return> | Return,
  harnessOptions: TestHarnessOptions = {}
): Promise<Return> {
  const harness = createTestHarness(harnessOptions);
  try {
    return await harness.withTerminal(launchOptions, fn);
  } finally {
    await harness.dispose();
  }
}

const SCREEN_EXCERPT_LINES = 24;
const SCREEN_EXCERPT_CHARS = 4000;

function excerpt(lines: string[]): string {
  const text = lines.slice(0, SCREEN_EXCERPT_LINES).join("\n");
  return text.length > SCREEN_EXCERPT_CHARS ? `${text.slice(0, SCREEN_EXCERPT_CHARS)}…` : text;
}

/** 创建测试夹具；夹具内部独占一个 SessionManager。 */
export function createTestHarness(options: TestHarnessOptions = {}): TestHarness {
  const artifactDir = options.artifactDir ?? runtimePaths().artifactDir;
  const managerOptions: ManagerOptions = { artifactDir: artifactDir ?? runtimePaths().artifactDir };
  if (options.engineFactory) managerOptions.engineFactory = options.engineFactory;
  const manager = new SessionManager(managerOptions);
  let htmlOnFailure = options.htmlOnFailure ?? true;
  const profile = options.terminalProfile === undefined ? {} : { terminalProfile: options.terminalProfile };
  const renderer = options.renderer === undefined ? {} : { renderer: options.renderer };
  const launch = (launchOptions: LaunchOptions): Promise<SessionInfo> => {
    launchOptionsSchema(launchOptions);
    return manager.launchWorkflow({
      ...renderer,
      ...profile,
      ...launchOptions,
    });
  };
  const terminal = async (launchOptions: LaunchOptions): Promise<Terminal> =>
    new Terminal(manager, await launch(launchOptions));
  const withTerminal = async <Return>(
    launchOptions: LaunchOptions,
    fn: (app: Terminal, manager: SessionManager) => Promise<Return> | Return
  ): Promise<Return> => {
    const app = await terminal(launchOptions);
    try {
      return await fn(app, manager);
    } catch (error) {
      throw await failureEvidence(app, manager, htmlOnFailure, artifactDir, error);
    } finally {
      await app.close().catch(() => undefined);
    }
  };
  return {
    manager,
    artifactDir,
    launch,
    terminal,
    withTerminal,
    async dispose() {
      await manager.closeAll();
    },
  };
}

function launchOptionsSchema(launchOptions: LaunchOptions): void {
  if (typeof launchOptions?.command !== "string" || !launchOptions.command.trim()) {
    throw new TuiLensError("INVALID_ARGUMENT", "launch.command 不能为空");
  }
}

async function failureEvidence(
  app: Terminal,
  manager: SessionManager,
  htmlOnFailure: boolean,
  artifactDir: string,
  error: unknown
): Promise<unknown> {
  // 非 TuiLensAssertionError 的异常也统一提升为携带证据的断言错误，
  // 但保留原始 code/message，并始终把原始 error 挂在 cause 上。
  const source = error instanceof Error ? error : new Error(String(error));
  const code = error instanceof TuiLensError ? error.code : "TEST_FAILED";
  const message = source.message;
  const previous = error instanceof TuiLensAssertionError ? error.assertion : undefined;
  const expected = previous?.expected ?? "callback succeeded";
  const actual = previous?.actual ?? message;
  if (!htmlOnFailure) {
    return error instanceof TuiLensAssertionError
      ? error
      : new TuiLensAssertionError(code, message, { expected, actual }, { cause: source });
  }
  let screenshot = previous?.artifact;
  let session = app.session;
  let screen: string | undefined;
  let snapshotJson: unknown;
  try {
    // 已有断言错误自带失败截图时直接复用，不重复截图；只补一份文本快照供报告展示。
    const observation = await manager.observe(
      app.id,
      { view: "compact", screenshot: !screenshot },
      { timeoutMs: screenshot ? 5_000 : EVIDENCE_SCREENSHOT_TIMEOUT_MS }
    );
    screenshot ??= observation.screenshot?.path;
    session = observation.session;
    screen = excerpt(observation.snapshot.lines);
    snapshotJson = {
      cols: observation.snapshot.cols,
      rows: observation.snapshot.rows,
      cursor: observation.snapshot.cursor,
      text: excerpt(observation.snapshot.lines),
    };
  } catch {
    // 证据采集失败不能掩盖原始失败。
  }
  // 报告生成与落盘是尽力而为：任何失败都不能掩盖测试本身抛出的原始异常。
  let htmlReport: string | undefined;
  try {
    // 报告路径指向实际写出的单文件 HTML；不留下从未落盘的悬空 JSON 路径。
    const target = join(artifactDir, `harness-${randomUUID()}.html`);
    const result: ScenarioResult = {
      pass: false,
      reportPath: target,
      ...(session.renderer ? { renderer: session.renderer } : {}),
      ...(session.terminalProfile ? { terminalProfile: session.terminalProfile } : {}),
      cols: session.cols,
      rows: session.rows,
      steps: [
        {
          index: 0,
          type: "callback",
          elapsedMs: 0,
          detail: excerpt(screen === undefined ? [] : [screen]),
          error: {
            code,
            message,
            ...(previous ? { expected: previous.expected, actual: previous.actual } : {}),
            ...(screenshot ? { artifact: screenshot } : {}),
            ...(snapshotJson === undefined ? {} : { snapshot: snapshotJson }),
          },
        },
      ],
      ...(screenshot ? { failureScreenshot: screenshot } : {}),
    };
    await mkdir(artifactDir, { recursive: true, mode: 0o700 });
    const report = await renderScenarioHtmlReport(result);
    await writeHtmlReport(target, report);
    htmlReport = target;
  } catch {
    // 证据报告失败不改变测试结论；下方仍抛出携带原始信息的错误。
  }
  return new TuiLensAssertionError(
    code,
    message,
    {
      expected,
      actual,
      // 已有断言证据优先；新采集的截图/画面只在原来没有时补充。
      ...(screenshot ? { artifact: screenshot } : {}),
      ...(previous?.screen === undefined ? (screen === undefined ? {} : { screen }) : { screen: previous.screen }),
      ...(htmlReport ? { htmlReport } : {}),
    },
    { cause: source }
  );
}
