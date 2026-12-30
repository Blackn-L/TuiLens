import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join } from "node:path";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { TuiLensError } from "../core/errors.js";
import { readBoundedFile } from "../core/bounded-file.js";
import type {
  BrowserEngineOptions,
  EngineFactory,
  Region,
  RenderMetadata,
  RendererKind,
  TerminalEngine,
  TerminalSnapshot,
  TerminalState,
  VisualRendererKind,
} from "../core/types.js";
import { BrowserHost } from "./browser-host.js";
import { initializeBrowserRuntime } from "./browser-runtime.js";
import { installVisualWidths, visualWidths } from "./visual-widths.js";
import { assertDimensions } from "./vt-core.js";
import { DEFAULT_TERMINAL_THEME } from "./theme.js";
import { unpackGrid } from "./snapshot-codec.js";
import { Osc1337Normalizer } from "./osc1337.js";
import { installKittyRuntime } from "./kitty-runtime.js";
import { KITTY_DIACRITICS } from "./kitty-diacritics.js";
import { applyTerminalProfileOverrides, defaultTerminalProfile } from "../profiles/index.js";

const require = createRequire(import.meta.url);
// Windows Terminal 的 Cascadia Mono 来自私有字体集合，且不能假定它覆盖全部圈码；
// 使用只覆盖圈码的本地 FontFace，避免符号字体影响 ASCII/CJK 的主字体和格宽。
const DEFAULT_FONT =
  "'Cascadia Mono','DejaVu Sans Mono','Noto Sans Mono CJK SC','Noto Sans CJK SC','Microsoft YaHei','Segoe UI Emoji','Noto Color Emoji',monospace";
const SYMBOL_FONT_FAMILY = "'TuiLensSymbolNoto','TuiLensSymbolPGothic','TuiLensSymbolSegoe','TuiLensSymbolApple'";
const SYMBOL_UNICODE_RANGE = "U+24EA,U+2460-2473";
const SYMBOL_FONT_CSS = [
  `@font-face{font-family:'TuiLensSymbolNoto';src:local('Noto Sans CJK SC'),local('Noto Sans SC');` +
    `unicode-range:${SYMBOL_UNICODE_RANGE};font-display:block}`,
  `@font-face{font-family:'TuiLensSymbolPGothic';src:local('MS PGothic');` +
    `unicode-range:${SYMBOL_UNICODE_RANGE};font-display:block}`,
  `@font-face{font-family:'TuiLensSymbolSegoe';src:local('Segoe UI Symbol');` +
    `unicode-range:${SYMBOL_UNICODE_RANGE};font-display:block}`,
  `@font-face{font-family:'TuiLensSymbolApple';src:local('Apple Symbols');` +
    `unicode-range:${SYMBOL_UNICODE_RANGE};font-display:block}`,
].join("");
const EMBEDDED_FONT_FAMILY = "TuiLensEmbeddedFont";
const MAX_FONT_BYTES = 32 * 1024 * 1024;
const FONT_FORMATS: Record<string, { mime: string; format: string }> = {
  ".ttf": { mime: "font/ttf", format: "truetype" },
  ".otf": { mime: "font/otf", format: "opentype" },
  ".woff": { mime: "font/woff", format: "woff" },
  ".woff2": { mime: "font/woff2", format: "woff2" },
};

interface EmbeddedFont {
  family: string;
  css: string;
  hash: string;
}

/**
 * 读取本地字体并编码为内联 FontFace。Chromium 看不到终端私有的字体集合，
 * 例如 Windows Terminal AppX 包内的 Cascadia Mono；显式字体文件是唯一可靠的固定方式。
 */
async function loadEmbeddedFont(fontFile: string): Promise<EmbeddedFont> {
  const extension = extname(fontFile).toLowerCase();
  const format = FONT_FORMATS[extension];
  if (!format) {
    throw new TuiLensError(
      "INVALID_FONT_FILE",
      "字体文件格式必须是 .ttf、.otf、.woff 或 .woff2",
      {
        path: fontFile,
        extension,
      },
      "The font file must use .ttf, .otf, .woff or .woff2."
    );
  }
  let bytes: Buffer;
  try {
    bytes = await readBoundedFile(fontFile, MAX_FONT_BYTES);
  } catch (error) {
    throw new TuiLensError(
      "INVALID_FONT_FILE",
      "无法读取字体文件",
      {
        path: fontFile,
        reason: error instanceof Error ? error.message : String(error),
      },
      "The font file could not be read."
    );
  }
  if (bytes.length === 0) {
    throw new TuiLensError("INVALID_FONT_FILE", "字体文件为空", { path: fontFile }, "The font file is empty.");
  }
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  const css =
    `@font-face{font-family:'${EMBEDDED_FONT_FAMILY}';` +
    `src:url("data:${format.mime};base64,${bytes.toString("base64")}") format('${format.format}');` +
    "font-display:block}";
  return { family: EMBEDDED_FONT_FAMILY, css, hash };
}

/** 优先显式配置，其次复用系统 Chrome；均不可用时使用 Playwright 已安装的 Chromium。 */
export function resolveBrowserExecutable(explicit?: string): string | undefined {
  const configured = explicit ?? process.env.TUILENS_BROWSER_PATH;
  if (configured) {
    if (!existsSync(configured)) {
      throw new TuiLensError("BROWSER_NOT_FOUND", "指定的浏览器文件不存在", { path: configured });
    }
    return configured;
  }
  const windowsRoots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA];
  const candidates =
    process.platform === "win32"
      ? windowsRoots
          .filter((path): path is string => Boolean(path))
          .flatMap((path) => [
            join(path, "Google/Chrome/Application/chrome.exe"),
            join(path, "Microsoft/Edge/Application/msedge.exe"),
          ])
      : process.platform === "darwin"
        ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
        : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  return candidates.find((path) => existsSync(path));
}

/**
 * 视觉层渲染器选择策略：显式 `dom` 是强制 DOM / 复现旧 DOM 基准的逃生口；
 * 其余请求（缺省、`headless`、`webgl`）一律优先尝试 WebGL。
 * WebGL addon 缺失、上下文创建失败或上下文丢失时由页面运行时回退 DOM；
 * 实际 renderer 始终以 `engine.renderer` / `snapshot.render.renderer` 为准。
 */
export function selectVisualRenderer(requested?: RendererKind): VisualRendererKind {
  if (requested !== undefined && requested !== "headless" && requested !== "dom" && requested !== "webgl") {
    throw new TuiLensError("INVALID_ARGUMENT", "renderer 必须是 headless、dom 或 webgl");
  }
  return requested === "dom" ? "dom" : "webgl";
}

/**
 * 仅内部测试/诊断使用：记录引擎对象对应的浏览器页面，供 `forceWebglContextLossForTests`
 * 在真实画布上触发 `WEBGL_lose_context`。不加入公共 index API。
 */
const visualPages = new WeakMap<object, Page>();

/** 把外层组合引擎（createBrowserEngine 返回对象）关联到实际可视化引擎的页面。 */
export function aliasVisualEngineForTests(alias: object, visualEngine: TerminalEngine): void {
  const page = visualPages.get(visualEngine);
  if (page) visualPages.set(alias, page);
}

/**
 * 测试辅助：对真实 WebGL 画布调用 `WEBGL_lose_context.loseContext()`，模拟 GPU 上下文丢失。
 * 取的是画布上已存在的 webgl2 上下文（不会新建），不经过任何 stub。
 */
export async function forceWebglContextLossForTests(engine: TerminalEngine): Promise<void> {
  const page = visualPages.get(engine);
  if (!page) throw new Error("forceWebglContextLossForTests 需要由真实浏览器引擎创建的引擎对象");
  const result = await page.evaluate(() => {
    const canvases = [...document.querySelectorAll<HTMLCanvasElement>("#terminal .xterm-screen canvas")];
    const canvas = canvases.find((candidate) => {
      try {
        return candidate.getContext("webgl2") !== null;
      } catch {
        return false;
      }
    });
    if (!canvas) return "missing-canvas";
    const gl = canvas.getContext("webgl2");
    const extension = gl?.getExtension("WEBGL_lose_context");
    if (!extension) return "missing-extension";
    extension.loseContext();
    return "ok";
  });
  if (result !== "ok") throw new Error(`无法触发 WebGL 上下文丢失: ${result}`);
}

/** 测试辅助：读取页面运行时镜像的当前有效前景/背景/调色板（不经过公共 index API）。 */
export async function runtimeThemeColorsForTests(
  engine: TerminalEngine
): Promise<{ foreground: string; background: string; palette: string[] }> {
  const page = visualPages.get(engine);
  if (!page) throw new Error("runtimeThemeColorsForTests 需要由真实浏览器引擎创建的引擎对象");
  return page.evaluate(() => window.__tuilens.themeColors());
}

/** 测试辅助：读取页面 xterm 已完成的 onRender 次数，用于断言稳态截图不触发额外重绘。 */
export async function runtimeRenderCountForTests(engine: TerminalEngine): Promise<number> {
  const page = visualPages.get(engine);
  if (!page) throw new Error("runtimeRenderCountForTests 需要由真实浏览器引擎创建的引擎对象");
  return page.evaluate(() => window.__tuilens.renderCount());
}

function renderMetadata(render: Omit<RenderMetadata, "fingerprint">): RenderMetadata {
  const { paintMs, ...stable } = render;
  const fingerprint = createHash("sha256").update(JSON.stringify(stable)).digest("hex").slice(0, 16);
  return { ...render, fingerprint };
}

export async function createVisualPageEngine(options: BrowserEngineOptions): Promise<TerminalEngine> {
  return createEngine(options);
}

/**
 * 绑定一个共享浏览器的引擎工厂：多个会话复用同一 Chromium 进程，
 * 各自使用独立上下文与页面。返回的 `shutdown` 必须在管理器关闭时调用。
 */
export function createVisualEngineFactory(executablePath?: string) {
  // 固定工厂创建时的配置。空字符串表示自动探测，避免首次截图时重新读取环境变量。
  const configured = executablePath ?? process.env.TUILENS_BROWSER_PATH ?? "";
  let host: BrowserHost | undefined;
  let stopped = false;
  const factory = (async (options: BrowserEngineOptions) => {
    if (stopped) throw new TuiLensError("ENGINE_CLOSED", "终端引擎已关闭");
    // 首次视觉请求才检查浏览器路径；并发请求在第一个 await 前就共享同一宿主。
    host ??= new BrowserHost(resolveBrowserExecutable(configured), true);
    return createEngine(options, host);
  }) as EngineFactory & {
    shutdown(): Promise<void>;
  };
  factory.shutdown = async () => {
    stopped = true;
    await host?.shutdown();
  };
  return factory;
}

async function createEngine(options: BrowserEngineOptions, shared?: BrowserHost): Promise<TerminalEngine> {
  assertDimensions(options.cols, options.rows);
  const fontSize = options.fontSize ?? 16;
  if (
    options.renderer !== undefined &&
    options.renderer !== "headless" &&
    options.renderer !== "dom" &&
    options.renderer !== "webgl"
  ) {
    throw new TuiLensError("INVALID_ARGUMENT", "renderer 必须是 headless、dom 或 webgl");
  }
  const renderer = selectVisualRenderer(options.renderer);
  const profile = applyTerminalProfileOverrides(options.profile ?? defaultTerminalProfile(), {
    ...(options.graphics === undefined ? {} : { graphics: options.graphics }),
    ...(options.scrollback === undefined ? {} : { scrollback: options.scrollback }),
  });
  const graphics = {
    sixel: profile.capabilities.graphics?.sixel === true,
    kitty: profile.capabilities.graphics?.kitty === true,
    iterm: profile.capabilities.graphics?.iterm === true,
  };
  const scrollback = profile.capabilities.scrollback ?? 2000;
  if (!Number.isInteger(scrollback) || scrollback < 0 || scrollback > 5000) {
    throw new TuiLensError("INVALID_PROFILE", "profile scrollback 必须是 0～5000 的整数");
  }
  const iip = graphics.iterm ? new Osc1337Normalizer() : undefined;
  if (!Number.isFinite(fontSize) || fontSize < 8 || fontSize > 48) {
    throw new TuiLensError("INVALID_FONT_SIZE", "字体大小必须在 8–48 像素范围内");
  }
  const embeddedFont = options.fontFile === undefined ? undefined : await loadEmbeddedFont(options.fontFile);
  const requestedFontFamily = options.fontFamily ?? DEFAULT_FONT;
  const fontFamily = [embeddedFont ? `'${embeddedFont.family}'` : "", SYMBOL_FONT_FAMILY, requestedFontFamily]
    .filter(Boolean)
    .join(",");
  const host = shared ?? new BrowserHost(resolveBrowserExecutable(options.executablePath));
  const ownsHost = shared === undefined;
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let page: Page;
  let closed = false;
  let crashed = false;
  let actualRenderer: VisualRendererKind = "dom";
  let currentCols = options.cols;
  let currentRows = options.rows;
  /** 后端切换后的 viewport/几何恢复任务；截图开始前必须等待它完成。 */
  let rendererRecovery: Promise<void> = Promise.resolve();
  try {
    browser = await host.acquire();
    context = await browser.newContext({
      deviceScaleFactor: 1,
      viewport: { width: 1600, height: 1200 },
      colorScheme: "dark",
    });
    // 会话只渲染本地终端字节，拒绝页面产生外部网络请求。
    await context.route("**/*", (route) => route.abort());
    page = await context.newPage();
    page.on("crash", () => {
      crashed = true;
    });
    page.setDefaultTimeout(10_000);
    await page.exposeFunction("__tuilensData", (data: unknown) => {
      if (!closed && typeof data === "string") options.onData(data);
    });
    // 页面运行时在 WebGL 上下文丢失并回退 DOM 时立即回调；Node 侧据此更新实际后端并重设 viewport。
    await page.exposeFunction("__tuilensRendererChange", (kind: unknown) => {
      if (!closed && !crashed) handleRendererChange(kind);
    });
    await page.setContent(
      "<!doctype html><html><head><meta charset='utf-8'></head><body><div id='terminal'></div></body></html>"
    );
    const terminalModule = require.resolve("@xterm/xterm");
    const addonModule = require.resolve("@xterm/addon-unicode-graphemes");
    await page.addStyleTag({ path: join(dirname(terminalModule), "../css/xterm.css") });
    await page.addStyleTag({
      content:
        "html,body{margin:0;padding:0;overflow:hidden;background:#101114}#terminal{display:inline-block}.xterm{padding:0}.xterm-viewport{scrollbar-width:none!important}.xterm-viewport::-webkit-scrollbar{display:none}.xterm-scrollable-element>.scrollbar{display:none!important}",
    });
    await page.addStyleTag({ content: SYMBOL_FONT_CSS });
    if (embeddedFont) {
      await page.addStyleTag({ content: embeddedFont.css });
      try {
        const loaded = await page.evaluate(
          async ({ family, size }) => {
            const faces = await document.fonts.load(`${size}px "${family}"`);
            await document.fonts.ready;
            return faces.length > 0 && faces.every((face) => face.status === "loaded");
          },
          { family: embeddedFont.family, size: fontSize }
        );
        if (!loaded) throw new Error("FontFace was not loaded");
      } catch (error) {
        throw new TuiLensError(
          "INVALID_FONT_FILE",
          "字体文件无法在浏览器中加载",
          {
            path: options.fontFile,
            reason: error instanceof Error ? error.message : String(error),
          },
          "The font file could not be loaded in the browser."
        );
      }
    }
    await page.addScriptTag({ path: terminalModule });
    await page.addScriptTag({ path: addonModule });
    await page.evaluate(installVisualWidths, visualWidths());
    if (graphics.sixel || graphics.iterm) {
      await page.addScriptTag({ path: require.resolve("@xterm/addon-image") });
    }
    if (renderer === "webgl") {
      try {
        await page.addScriptTag({ path: require.resolve("@xterm/addon-webgl") });
      } catch {
        // 依赖缺失或脚本加载失败时由页面运行时回退 DOM，并回传实际 renderer。
      }
    }
    if (graphics.kitty) await page.evaluate(installKittyRuntime, KITTY_DIACRITICS);
    const initializedRenderer = await page.evaluate(initializeBrowserRuntime, {
      cols: options.cols,
      rows: options.rows,
      fontFamily,
      fontSize,
      ...(embeddedFont ? { fontHash: embeddedFont.hash } : {}),
      renderer,
      scrollback,
      graphics,
      ...(options.profile ? { replies: profile.replies } : {}),
      ...(options.profile && profile.capabilities.keyboard?.kitty !== undefined
        ? { keyboard: profile.capabilities.keyboard }
        : {}),
      theme: DEFAULT_TERMINAL_THEME,
    });
    actualRenderer = initializedRenderer === "webgl" ? "webgl" : "dom";
    await resizeViewport();
  } catch (error) {
    // 字体解码等启动中途失败时，不能把已创建的页面留在共享浏览器里。
    try {
      await context?.close();
    } catch {
      /* 浏览器或页面可能已崩溃。 */
    }
    // 启动失败只归还本次引用；共享浏览器可能仍有其他会话在用。
    if (ownsHost) await host.shutdown();
    else if (browser) host.release();
    if (error instanceof TuiLensError) throw error;
    throw new TuiLensError(
      "BROWSER_START_FAILED",
      "无法启动终端浏览器。可设置 TUILENS_BROWSER_PATH 或执行 npx playwright-core install chromium。",
      {
        cause: error instanceof Error ? error.message : String(error),
      }
    );
  }

  function assertOpen(): void {
    if (closed) throw new TuiLensError("ENGINE_CLOSED", "终端引擎已关闭");
    if (crashed || page.isClosed() || !browser?.isConnected()) {
      throw new TuiLensError("ENGINE_FAILED", "终端浏览器已退出或崩溃");
    }
  }

  async function state(): Promise<TerminalState> {
    assertOpen();
    return page.evaluate(() => window.__tuilens.state());
  }

  async function assertFrameReady(): Promise<void> {
    if ((await state()).modes.synchronizedOutput) {
      // 不在队列屏障内等待结束序列，否则会阻塞后续 PTY 数据造成死锁。
      throw new TuiLensError("FRAME_PENDING", "应用的同步输出帧尚未结束");
    }
  }

  async function settle(): Promise<void> {
    await page.evaluate(() => window.__tuilens.settle());
  }

  async function nextPaint(): Promise<void> {
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        })
    );
  }

  async function screenRect(): Promise<{ x: number; y: number; width: number; height: number }> {
    const rectangle = await page.locator(".xterm-screen").boundingBox();
    if (!rectangle) throw new TuiLensError("ENGINE_FAILED", "终端画布不可见");
    return {
      x: Math.floor(rectangle.x),
      y: Math.floor(rectangle.y),
      width: Math.max(1, Math.ceil(rectangle.width)),
      height: Math.max(1, Math.ceil(rectangle.height)),
    };
  }

  async function waitForGeometry(expected?: { cols: number; rows: number }) {
    await settle();
    let previous: { width: number; height: number } | undefined;
    const deadline = Date.now() + 5000;
    do {
      const current = await state();
      const rectangle = await screenRect();
      const stable =
        previous !== undefined &&
        Math.abs(previous.width - rectangle.width) <= 1 &&
        Math.abs(previous.height - rectangle.height) <= 1;
      if (stable && (!expected || (current.cols === expected.cols && current.rows === expected.rows))) {
        return { rectangle, current };
      }
      previous = rectangle;
      await nextPaint();
    } while (Date.now() < deadline);
    throw new TuiLensError("ENGINE_FAILED", "终端画布尺寸未能稳定");
  }

  async function resizeViewport(expected?: { cols: number; rows: number }): Promise<void> {
    await settle();
    const size = await page.evaluate(() => window.__tuilens.size());
    await page.setViewportSize(size);
    const { rectangle, current } = await waitForGeometry(expected);
    iip?.setGeometry({ cols: current.cols, rows: current.rows, ...rectangle });
  }

  /**
   * 实际后端变化（目前为 WebGL 上下文丢失回退 DOM）：立即更新 Node 侧真值，并串行安排
   * viewport/几何恢复。WebGL 的整数格宽（如 180px）与 DOM 的小数格宽（如 188px）不同，
   * 不重设 viewport 时截图 clip 会被旧 viewport 裁切并连续报尺寸不一致。
   */
  function handleRendererChange(next: unknown): void {
    if (next !== "dom" && next !== "webgl") return;
    if (next === actualRenderer) return;
    actualRenderer = next;
    if (closed || crashed) return;
    rendererRecovery = rendererRecovery
      .catch(() => undefined)
      .then(async () => {
        if (closed || crashed) return;
        try {
          await resizeViewport({ cols: currentCols, rows: currentRows });
        } catch {
          /* 恢复失败由后续截图同步/几何校验暴露；这里不产生未处理的拒绝。 */
        }
      });
  }

  /** 截图前与页面同步实际 renderer（避免 exposeFunction 回调尚未到达 Node 的竞态），并等待恢复完成。 */
  async function syncRenderer(): Promise<void> {
    assertOpen();
    const reported = await page.evaluate(() => window.__tuilens.renderer());
    if (reported === "dom" || reported === "webgl") handleRendererChange(reported);
    await rendererRecovery;
  }

  async function captureScreenshot(region: Region | undefined, options: { cursor?: "hide" | "show" } = {}) {
    assertOpen();
    await assertFrameReady();
    const hideCursor = options.cursor !== "show";
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await syncRenderer();
        await settle();
        // settle 期间也可能发生上下文丢失：再次同步实际后端并等待 viewport 恢复后再量几何。
        await syncRenderer();
        const { rectangle, current } = await waitForGeometry();
        let clip = rectangle;
        if (region) {
          if (
            !Object.values(region).every(Number.isInteger) ||
            region.x < 0 ||
            region.y < 0 ||
            region.width < 1 ||
            region.height < 1 ||
            region.x + region.width > current.cols ||
            region.y + region.height > current.rows
          ) {
            throw new TuiLensError("INVALID_REGION", "截图区域必须位于终端字符网格内");
          }
          const x = Math.floor(rectangle.x + (rectangle.width * region.x) / current.cols);
          const y = Math.floor(rectangle.y + (rectangle.height * region.y) / current.rows);
          const right = Math.ceil(rectangle.x + (rectangle.width * (region.x + region.width)) / current.cols);
          const bottom = Math.ceil(rectangle.y + (rectangle.height * (region.y + region.height)) / current.rows);
          clip = { x, y, width: Math.max(1, right - x), height: Math.max(1, bottom - y) };
        }
        // 放在 settle 之后，避免重绘重新生成带光标类的节点。
        await setScreenshotCursorHidden(hideCursor);
        const beforeCapture = await page.evaluate(() => window.__tuilens.renderer());
        if (beforeCapture !== actualRenderer) {
          // 光标隐藏期间后端切换：按新后端重新 settle、量几何并重新隐藏光标。
          handleRendererChange(beforeCapture);
          await rendererRecovery;
          continue;
        }
        const png = await page.screenshot({ type: "png", animations: "disabled", caret: "initial", clip });
        const afterCapture = await page.evaluate(() => window.__tuilens.renderMetadata());
        if (afterCapture.renderer !== beforeCapture) {
          // 截到一半页面后端发生变化：丢弃损坏/旧后端帧，等恢复后按新后端重截。
          handleRendererChange(afterCapture.renderer);
          await rendererRecovery;
          continue;
        }
        if (actualRenderer !== beforeCapture) {
          // Node 已收到回退回调（实际后端已改变），但刚截到的是旧后端帧：等恢复后重截。
          await rendererRecovery;
          continue;
        }
        const width = png.readUInt32BE(16);
        const height = png.readUInt32BE(20);
        if (width === clip.width && height === clip.height) {
          return { png, width, height, render: renderMetadata(afterCapture) };
        }
      }
      throw new TuiLensError("ENGINE_FAILED", "截图尺寸与终端画布不一致");
    } finally {
      await setScreenshotCursorHidden(false).catch(() => undefined);
    }
  }

  // 每引擎互斥队列：公开引擎可能被 Promise.all 并发调用，hide/show/region 必须依次执行，
  // 每张遵循自己的 cursor 选项；单次失败只拒绝该调用，不阻塞后续截图。
  let screenshotQueue: Promise<void> = Promise.resolve();
  function screenshot(
    region: Region | undefined,
    options: { cursor?: "hide" | "show" } = {}
  ): ReturnType<TerminalEngine["screenshot"]> {
    const result = screenshotQueue.then(() => captureScreenshot(region, options));
    screenshotQueue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  /** 截图默认隐藏光标：DOM renderer 把光标格字符画在 `.xterm-cursor` span 上，只隐藏该元素
   *  会连字符一起隐藏、露出终端底色，因此摘掉光标类、保留 span 自身的字符与配色，截完恢复；
   *  WebGL renderer 把光标画在 canvas 上，交给运行时临时切换失焦光标样式并在截完恢复。 */
  async function setScreenshotCursorHidden(hidden: boolean): Promise<void> {
    await page.evaluate(async (hide) => {
      if (hide) {
        for (const element of document.querySelectorAll<HTMLElement>(".xterm-cursor")) {
          if (element.dataset.tuilensCursorClass === undefined) {
            element.dataset.tuilensCursorClass = element.className;
          }
          element.classList.remove("xterm-cursor");
        }
      } else {
        for (const element of document.querySelectorAll<HTMLElement>("[data-tuilens-cursor-class]")) {
          element.className = element.dataset.tuilensCursorClass ?? "";
          delete element.dataset.tuilensCursorClass;
        }
      }
      await window.__tuilens.setCaptureCursorHidden(hide);
    }, hidden);
  }

  const engine: TerminalEngine = {
    /** 动态反映实际后端：WebGL 上下文丢失回退 DOM 后立即返回 dom，而非启动时的快照。 */
    get renderer() {
      return actualRenderer;
    },
    async write(data): Promise<void> {
      assertOpen();
      const normalized = iip ? iip.write(data) : data;
      if (normalized) await page.evaluate((chunk) => window.__tuilens.write(chunk), normalized);
    },
    async resize(cols, rows): Promise<void> {
      assertOpen();
      assertDimensions(cols, rows);
      currentCols = cols;
      currentRows = rows;
      await page.evaluate(({ cols: width, rows: height }) => window.__tuilens.resize(width, height), { cols, rows });
      await resizeViewport({ cols, rows });
    },
    state,
    async hasText(text): Promise<boolean> {
      assertOpen();
      await assertFrameReady();
      return page.evaluate((value) => window.__tuilens.hasText(value), text);
    },
    async probeText(text, region, style) {
      assertOpen();
      await assertFrameReady();
      return page.evaluate((args) => window.__tuilens.probeText(args.text, args.region, args.style), {
        text,
        region,
        style,
      });
    },
    async glyphMetrics(texts) {
      assertOpen();
      if (
        !Array.isArray(texts) ||
        texts.length === 0 ||
        texts.length > 64 ||
        texts.some((text) => typeof text !== "string" || text.length === 0 || text.length > 16)
      ) {
        throw new TuiLensError("INVALID_ARGUMENT", "glyphMetrics 需要 1～64 个非空短字符串");
      }
      await settle();
      return page.evaluate((samples) => window.__tuilens.glyphMetrics(samples), texts);
    },
    async paint() {
      assertOpen();
      return page.evaluate(() => window.__tuilens.paint());
    },
    async snapshot(frameId, options): Promise<TerminalSnapshot> {
      assertOpen();
      if (!options?.allowPendingFrame) await assertFrameReady();
      // write 已保证解析完成。纯状态读取不等待绘制，避免轮询挡住后续协议查询；
      // PNG 仍在同一会话屏障内等待绘制，保持状态与图像对应。
      const includeGrid = options?.cells !== false;
      const packed = await page.evaluate(
        ({ id, grid, scrollback }) => window.__tuilens.snapshot(id, grid, scrollback),
        { id: frameId, grid: includeGrid, scrollback: options?.scrollback ?? 0 }
      );
      // 页面快照里的 renderer 是实际后端；若回退回调尚未到达 Node，这里顺手同步真值并触发恢复。
      if (packed.render?.renderer === "dom" || packed.render?.renderer === "webgl") {
        handleRendererChange(packed.render.renderer);
      }
      return {
        frameId: packed.frameId,
        capturedAt: packed.capturedAt,
        cols: packed.cols,
        rows: packed.rows,
        text: packed.text,
        lines: packed.lines,
        cells: packed.grid ? unpackGrid(packed.grid, packed.cols, packed.rows) : [],
        cursor: packed.cursor,
        modes: packed.modes,
        ...(packed.render ? { render: renderMetadata(packed.render) } : {}),
        ...(packed.scrollback ? { scrollback: packed.scrollback } : {}),
        ...(packed.scrollbackTruncated ? { scrollbackTruncated: true } : {}),
      };
    },
    screenshot,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      try {
        // 只释放本会话的页面与上下文；共享浏览器由宿主按引用计数管理。
        await page.evaluate(() => window.__tuilens.dispose());
      } finally {
        try {
          await page.context().close();
        } catch {
          /* 页面或浏览器可能已崩溃。 */
        }
        if (ownsHost) await host.shutdown();
        else host.release();
      }
    },
  };
  visualPages.set(engine, page);
  return engine;
}

/**
 * 可视化层按需挂载。浏览器在第一次 activate 前不存在；
 * 激活时先按调用方提供的回放器恢复历史，再与 TerminalCore 双写。
 */
export class LazyVisualRenderer {
  private engine: TerminalEngine | undefined;
  private pending: Promise<TerminalEngine> | undefined;
  private degraded = false;
  private closed = false;

  constructor(
    private readonly options: BrowserEngineOptions,
    private readonly replay: (engine: TerminalEngine) => Promise<boolean>,
    private readonly createVisual: (options: BrowserEngineOptions) => Promise<TerminalEngine> = createVisualPageEngine
  ) {}

  get renderer(): VisualRendererKind | undefined {
    const renderer = this.engine?.renderer;
    return renderer === "dom" || renderer === "webgl" ? renderer : undefined;
  }

  get visualSyncDegraded(): boolean {
    return this.degraded;
  }

  get active(): TerminalEngine | undefined {
    return this.engine;
  }

  activate(cols: number, rows: number): Promise<TerminalEngine> {
    if (this.closed) return Promise.reject(new TuiLensError("ENGINE_CLOSED", "终端引擎已关闭"));
    if (this.engine) return Promise.resolve(this.engine);
    this.pending ??= this.start(cols, rows).finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async start(cols: number, rows: number): Promise<TerminalEngine> {
    // 缺省 / headless 会话首次需要视觉层时优先 WebGL；显式 dom 保持 DOM。
    // WebGL 不可用时由 createEngine 内的页面运行时回退 DOM，实际值见 visual.renderer。
    const renderer = selectVisualRenderer(this.options.renderer);
    const visual = await this.createVisual({
      ...this.options,
      cols,
      rows,
      renderer,
    });
    try {
      this.degraded = await this.replay(visual);
      await visual.paint?.();
      this.engine = visual;
      return visual;
    } catch (error) {
      this.degraded = true;
      await visual.close().catch(() => undefined);
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.pending?.catch(() => undefined);
    const engine = this.engine;
    this.engine = undefined;
    await engine?.close();
  }
}
