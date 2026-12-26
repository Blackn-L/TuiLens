import { TuiLensError } from "../core/errors.js";
import { pick } from "../core/i18n.js";
import { EVIDENCE_SCREENSHOT_TIMEOUT_MS } from "../core/limits.js";
import type {
  ClipboardState,
  CursorState,
  InputAction,
  MatchStyle,
  Observation,
  Region,
  SessionInfo,
  TerminalLink,
  WaitCondition,
} from "../core/types.js";
import type { SessionManager } from "../session/manager.js";

/** 断言失败携带期望、实际与证据路径，便于在测试框架里直接展示。 */
export class TuiLensAssertionError extends TuiLensError {
  constructor(
    code: string,
    message: string,
    public readonly assertion: {
      expected: string;
      actual: string;
      /** 失败时刻的截图路径；拿不到时为 undefined。 */
      artifact?: string;
      /** 失败时刻的画面文本，截断到便于阅读的长度。 */
      screen?: string;
      /** withTerminal 失败时自动生成的单文件 HTML 证据报告路径。 */
      htmlReport?: string;
    },
    options?: ErrorOptions
  ) {
    super(code, message, assertion, undefined, options);
    this.name = "TuiLensAssertionError";
  }
}

export interface ExpectOptions {
  /** 等待上限，默认 5000 ms。 */
  timeoutMs?: number;
  region?: Region;
  style?: MatchStyle;
}

/** expectLink 的匹配选项。 */
export interface ExpectLinkOptions extends Omit<ExpectOptions, "region" | "style"> {
  /** 同时要求链接 id 等于该值；Windows ConPTY 会改写 id，跨平台请改用 idIncludes。 */
  id?: string;
  /** 同时要求链接 id 包含该子串；兼容 ConPTY 的 `u-<id>%<n>` 改写格式。 */
  idIncludes?: string;
  /** 限定链接所在区域（与链接 region 相交即算）。 */
  region?: Region;
}

/** expectClipboard 的匹配选项。 */
export interface ExpectClipboardOptions extends Omit<ExpectOptions, "region" | "style"> {
  /** 剪贴板槽位，默认 "c"。 */
  selection?: string;
}

function matchesExpected(actual: string, expected: string | RegExp): boolean {
  if (!(expected instanceof RegExp)) return actual === expected;
  // 带 g/y 标志的正则会跨调用推进 lastIndex，轮询断言时必须每次重置。
  expected.lastIndex = 0;
  return expected.test(actual);
}

function describeExpected(expected: string | RegExp): string {
  return expected instanceof RegExp ? expected.toString() : JSON.stringify(expected);
}

function intersects(inner: Region, outer: Region): boolean {
  return (
    inner.x < outer.x + outer.width &&
    inner.x + inner.width > outer.x &&
    inner.y < outer.y + outer.height &&
    inner.y + inner.height > outer.y
  );
}

export interface ScreenSnapshot {
  text: string;
  lines: string[];
  cols: number;
  rows: number;
  cursor: CursorState;
  frameId: number;
}

const SCREEN_EXCERPT_LINES = 24;
const SCREEN_EXCERPT_CHARS = 4000;

function excerpt(observation: Observation): string {
  const lines = observation.snapshot.lines.slice(0, SCREEN_EXCERPT_LINES);
  const text = lines.join("\n");
  return text.length > SCREEN_EXCERPT_CHARS ? `${text.slice(0, SCREEN_EXCERPT_CHARS)}…` : text;
}

/** 把毫秒渲染成人类可读的等待说明。 */
function waitedText(timeoutMs: number): string {
  return pick(`not satisfied within ${timeoutMs} ms`, `${timeoutMs} ms 内未满足`);
}

/**
 * 面向测试代码的会话句柄。
 *
 * 与 `SessionManager` 的低层接口相比，这里只暴露「断言 → 失败即抛出」的写法，
 * 让 TUI 测试读起来接近 playwright：
 *
 * ```ts
 * const tui = await terminal(manager, { command: "my-tui" });
 * await tui.expectText("Ready");
 * await tui.type("hello");
 * await tui.expectNoText("Error", { timeoutMs: 500 });
 * ```
 */
export class Terminal {
  constructor(
    private readonly manager: SessionManager,
    readonly session: SessionInfo
  ) {}

  get id(): string {
    return this.session.id;
  }

  /** 断言画面包含文本；支持区域与样式限定。 */
  async expectText(text: string, options: ExpectOptions = {}): Promise<void> {
    const timeoutMs = options.timeoutMs ?? 5000;
    try {
      await this.manager.wait(this.id, {
        conditions: [
          {
            kind: "text",
            text,
            ...(options.region ? { region: options.region } : {}),
            ...(options.style ? { style: options.style } : {}),
          },
        ],
        timeoutMs,
      });
    } catch (error) {
      const wanted = JSON.stringify(text);
      throw await this.fail(
        "EXPECT_TEXT_FAILED",
        pick(
          `Expected screen to contain ${wanted}; ${waitedText(timeoutMs)}`,
          `期望画面包含 ${wanted}，${waitedText(timeoutMs)}`
        ),
        pick(`contain ${wanted}`, `包含 ${wanted}`),
        pick("not found", "未找到"),
        error
      );
    }
  }

  /**
   * 断言画面**不**包含文本。
   *
   * 这是否定断言：文本不存在随时成立，因此必须等待满整个窗口而不是立刻返回，
   * 否则「还没渲染出来」会被误判为通过。默认窗口为 1000 ms。
   */
  async expectNoText(text: string, options: ExpectOptions = {}): Promise<void> {
    const timeoutMs = options.timeoutMs ?? 1000;
    const deadline = performance.now() + timeoutMs;
    let observed = false;
    let lastError: unknown;
    while (performance.now() < deadline) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      try {
        const matches = await this.manager.find(
          this.id,
          text,
          options.region,
          { timeoutMs: Math.max(1, remaining) },
          { selection: "all", ...(options.style ? { style: options.style } : {}) }
        );
        observed = true;
        if (matches.length > 0) {
          const wanted = JSON.stringify(text);
          throw await this.fail(
            "EXPECT_NO_TEXT_FAILED",
            pick(`Expected screen not to contain ${wanted}, but it appeared`, `期望画面不包含 ${wanted}，但已出现`),
            pick(`not contain ${wanted}`, `不包含 ${wanted}`),
            pick(`contains ${wanted}`, `包含 ${wanted}`)
          );
        }
      } catch (error) {
        if (!(error instanceof TuiLensError) || !["FRAME_PENDING", "OPERATION_TIMEOUT"].includes(error.code))
          throw error;
        lastError = error;
      }
      // 仅在剩余时间内继续观察；不为了凑满窗口而空转。
      const nextRemaining = deadline - performance.now();
      if (nextRemaining > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(50, nextRemaining)));
      }
    }
    if (!observed) {
      const wanted = JSON.stringify(text);
      throw await this.fail(
        "EXPECT_NO_TEXT_FAILED",
        pick(`Could not observe the screen to assert absence of ${wanted}`, `无法读取画面以断言不包含 ${wanted}`),
        pick(`not contain ${wanted}`, `不包含 ${wanted}`),
        pick("could not observe the screen", "无法读取画面"),
        lastError
      );
    }
  }

  /** 断言光标位置或可见性。 */
  async expectCursor(
    expected: { x?: number; y?: number; visible?: boolean },
    options: ExpectOptions = {}
  ): Promise<void> {
    const timeoutMs = options.timeoutMs ?? 5000;
    try {
      await this.manager.wait(this.id, {
        conditions: [
          {
            kind: "cursor",
            ...(expected.x === undefined ? {} : { x: expected.x }),
            ...(expected.y === undefined ? {} : { y: expected.y }),
            ...(expected.visible === undefined ? {} : { visible: expected.visible }),
          },
        ],
        timeoutMs,
      });
    } catch (error) {
      const observation = await this.manager
        .observe(this.id, { view: "compact", screenshot: false })
        .catch(() => undefined);
      throw await this.fail(
        "EXPECT_CURSOR_FAILED",
        pick(
          `Expected cursor to satisfy ${JSON.stringify(expected)}; ${waitedText(timeoutMs)}`,
          `期望光标满足 ${JSON.stringify(expected)}，${waitedText(timeoutMs)}`
        ),
        JSON.stringify(expected),
        observation ? JSON.stringify(observation.snapshot.cursor) : pick("unavailable", "不可用"),
        error
      );
    }
  }

  /** 断言终端网格尺寸。resize 之后应用重排仍需单独等待可见条件。 */
  async expectSize(cols: number, rows: number, options: ExpectOptions = {}): Promise<void> {
    const timeoutMs = options.timeoutMs ?? 5000;
    try {
      await this.manager.wait(this.id, {
        conditions: [{ kind: "size", cols, rows }],
        timeoutMs,
      });
    } catch (error) {
      const observation = await this.manager
        .observe(this.id, { view: "compact", screenshot: false })
        .catch(() => undefined);
      throw await this.fail(
        "EXPECT_SIZE_FAILED",
        pick(
          `Expected terminal size ${cols}×${rows}; ${waitedText(timeoutMs)}`,
          `期望终端尺寸为 ${cols}×${rows}，${waitedText(timeoutMs)}`
        ),
        `${cols}×${rows}`,
        observation ? `${observation.snapshot.cols}×${observation.snapshot.rows}` : pick("unavailable", "不可用"),
        error
      );
    }
  }

  /**
   * 等待并断言视口内存在匹配的 OSC 8 超链接。
   * `uriOrText` 可以是完整 URI、链接文本，或匹配两者的正则。
   */
  async expectLink(uriOrText: string | RegExp, options: ExpectLinkOptions = {}): Promise<TerminalLink> {
    const timeoutMs = options.timeoutMs ?? 5000;
    const deadline = performance.now() + timeoutMs;
    let observed: TerminalLink[] = [];
    let unavailable: unknown;
    // timeoutMs 为 0 时也至少观察一次，避免"零超时等于不检查"。
    do {
      try {
        const observation = await this.manager.observe(
          this.id,
          { view: "compact", screenshot: false },
          // timeoutMs 为 0 时 deadline - now 可能为 0；单次 observe 需要保底超时才能等到帧。
          { timeoutMs: Math.max(500, deadline - performance.now()) }
        );
        observed = observation.snapshot.links ?? [];
        const match = observed.find(
          (link) =>
            (matchesExpected(link.uri, uriOrText) || matchesExpected(link.text, uriOrText)) &&
            (options.id === undefined || link.id === options.id) &&
            (options.idIncludes === undefined || (link.id ?? "").includes(options.idIncludes)) &&
            (options.region === undefined || intersects(link.region, options.region))
        );
        if (match) return match;
      } catch (error) {
        if (
          !(error instanceof TuiLensError) ||
          !["FRAME_PENDING", "OPERATION_TIMEOUT", "SESSION_NOT_FOUND"].includes(error.code)
        )
          throw error;
        unavailable = error;
        if (error.code === "SESSION_NOT_FOUND") break;
      }
      const remaining = deadline - performance.now();
      if (remaining > 0) await new Promise<void>((resolve) => setTimeout(resolve, Math.min(50, remaining)));
    } while (performance.now() < deadline);
    const wanted = describeExpected(uriOrText);
    const listing = observed.map((link) => link.uri).join(", ");
    throw await this.fail(
      "EXPECT_LINK_FAILED",
      pick(
        `Expected a hyperlink matching ${wanted}; ${waitedText(timeoutMs)}`,
        `期望存在匹配 ${wanted} 的超链接，${waitedText(timeoutMs)}`
      ),
      pick(`link ${wanted}`, `链接 ${wanted}`),
      listing
        ? pick(`links: ${listing}`, `链接：${listing}`)
        : pick(
            unavailable ? "could not observe the screen" : "no hyperlinks on screen",
            unavailable ? "无法读取画面" : "画面无超链接"
          ),
      unavailable
    );
  }

  /**
   * 等待并断言会话虚拟剪贴板内容匹配预期（字符串或正则）。
   * 只读取 TuiLens 的内存剪贴板，不触碰宿主机系统剪贴板。
   */
  async expectClipboard(expected: string | RegExp, options: ExpectClipboardOptions = {}): Promise<ClipboardState> {
    const timeoutMs = options.timeoutMs ?? 5000;
    const deadline = performance.now() + timeoutMs;
    let state: ClipboardState | undefined;
    let unavailable: unknown;
    do {
      try {
        state = await this.manager.clipboard(this.id, options.selection);
        if (matchesExpected(state.content, expected)) return state;
      } catch (error) {
        if (!(error instanceof TuiLensError) || error.code !== "SESSION_NOT_FOUND") throw error;
        unavailable = error;
        break;
      }
      const remaining = deadline - performance.now();
      if (remaining > 0) await new Promise<void>((resolve) => setTimeout(resolve, Math.min(50, remaining)));
    } while (performance.now() < deadline);
    const wanted = describeExpected(expected);
    throw await this.fail(
      "EXPECT_CLIPBOARD_FAILED",
      pick(
        `Expected clipboard ${options.selection ?? "c"} to match ${wanted}; ${waitedText(timeoutMs)}`,
        `期望剪贴板 ${options.selection ?? "c"} 匹配 ${wanted}，${waitedText(timeoutMs)}`
      ),
      wanted,
      state ? JSON.stringify(state.content) : pick("clipboard unavailable", "剪贴板不可用"),
      unavailable
    );
  }

  /** 截图并返回路径，供测试框架归档。 */
  async screenshot(options: { region?: Region } = {}): Promise<string | undefined> {
    const observation = await this.manager.observe(this.id, {
      view: "compact",
      screenshot: true,
      ...(options.region ? { region: options.region } : {}),
    });
    return observation.screenshot?.path;
  }

  /** 当前画面（文本、行、光标），不截图也不返回字符网格。 */
  async screen(): Promise<ScreenSnapshot> {
    const observation = await this.manager.observe(this.id, { view: "compact", screenshot: false });
    return {
      text: observation.snapshot.text,
      lines: observation.snapshot.lines,
      cols: observation.snapshot.cols,
      rows: observation.snapshot.rows,
      cursor: observation.snapshot.cursor,
      frameId: observation.snapshot.frameId,
    };
  }

  input(action: InputAction, guard?: Parameters<SessionManager["input"]>[2]) {
    return this.manager.input(this.id, action, guard);
  }

  type(text: string) {
    return this.input({ type: "text", text });
  }

  typeAndWait(text: string, conditions: WaitCondition[], timeoutMs = 10_000) {
    return this.manager.inputAndWait(this.id, { type: "text", text }, undefined, { conditions, timeoutMs });
  }

  key(key: string) {
    return this.input({ type: "key", key });
  }

  click(x: number, y: number) {
    return this.input({ type: "click", x, y });
  }

  clickText(text: string, options?: Parameters<SessionManager["clickText"]>[3]) {
    return this.manager.clickText(this.id, text, undefined, options);
  }

  resize(cols: number, rows: number) {
    return this.manager.resize(this.id, cols, rows);
  }

  close() {
    return this.manager.close(this.id);
  }

  /**
   * 组装断言失败。尽量附带失败时刻的截图，
   * 但证据采集本身失败时不能掩盖原始断言结果。
   */
  private async fail(
    code: string,
    message: string,
    expected: string,
    actual: string,
    cause?: unknown
  ): Promise<TuiLensAssertionError> {
    let artifact: string | undefined;
    let screen: string | undefined;
    try {
      const observation = await this.manager.observe(
        this.id,
        { view: "compact", screenshot: true },
        { timeoutMs: EVIDENCE_SCREENSHOT_TIMEOUT_MS }
      );
      artifact = observation.screenshot?.path;
      screen = excerpt(observation);
    } catch {
      if (cause instanceof TuiLensError && cause.code === "SESSION_NOT_FOUND") {
        return new TuiLensAssertionError(code, message, { expected, actual }, { cause });
      }
    }
    return new TuiLensAssertionError(
      code,
      message,
      {
        expected,
        actual,
        ...(artifact ? { artifact } : {}),
        ...(screen === undefined ? {} : { screen }),
      },
      { cause }
    );
  }
}

/** 启动被测程序并返回断言句柄；调用方负责 close 或 closeAll。 */
export async function terminal(
  manager: SessionManager,
  options: Parameters<SessionManager["launch"]>[0]
): Promise<Terminal> {
  return new Terminal(manager, await manager.launch(options));
}

/** 用已有会话包装成断言句柄，便于与既有 ID 流程混用。 */
export function attach(manager: SessionManager, session: SessionInfo): Terminal {
  return new Terminal(manager, session);
}
