import type { Browser } from "playwright-core";
import { TuiLensError } from "../core/errors.js";

const BROWSER_IDLE_MS = 2 * 60_000;

/**
 * 跨会话共享的 Chromium 宿主。
 *
 * 每个会话只应拥有自己的浏览器上下文和页面；为每个会话启动独立浏览器进程
 * 会让启动耗时和内存成倍增长，并污染性能测量。这里按引用计数复用同一个
 * 浏览器进程，最后一个使用者释放时才真正关闭。
 */
export class BrowserHost {
  private browser: Browser | undefined;
  private pending: Promise<Browser> | undefined;
  private closing: Promise<void> | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private references = 0;
  private stopped = false;

  /**
   * @param executablePath 显式浏览器路径
   * @param keepAlive 为 true 时最后一个引用释放后保留浏览器两分钟，供后续会话复用。
   */
  constructor(
    private readonly executablePath?: string,
    private readonly keepAlive = false
  ) {}

  /** 取得共享浏览器并占用一个引用；调用方必须在引擎关闭时调用 release。 */
  async acquire(): Promise<Browser> {
    if (this.stopped) throw new TuiLensError("ENGINE_CLOSED", "终端引擎已关闭");
    this.cancelIdle();
    this.references += 1;
    try {
      return await this.handle();
    } catch (error) {
      this.release();
      throw error;
    }
  }

  /** 释放最后一个引用后按宿主策略回收，之后仍可再次 acquire。 */
  release(): void {
    if (this.references === 0) return;
    this.references -= 1;
    if (this.references > 0 || (!this.browser && !this.pending)) return;
    if (!this.keepAlive) {
      void this.dispose();
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      void this.dispose();
    }, BROWSER_IDLE_MS);
    this.idleTimer.unref();
  }

  /** 永久停止：拒绝后续 acquire，并释放当前浏览器。 */
  async shutdown(): Promise<void> {
    this.stopped = true;
    this.cancelIdle();
    this.references = 0;
    await this.dispose();
  }

  private cancelIdle(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private handle(): Promise<Browser> {
    if (this.browser?.isConnected()) return Promise.resolve(this.browser);
    this.pending ??= this.launch().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async launch(): Promise<Browser> {
    await this.closing;
    if (this.stopped) throw new TuiLensError("ENGINE_CLOSED", "终端引擎已关闭");
    const { chromium } = await import("playwright-core");
    const browser = await chromium.launch({
      headless: true,
      ...(this.executablePath ? { executablePath: this.executablePath } : {}),
      args: ["--disable-background-timer-throttling", "--disable-renderer-backgrounding"],
    });
    if (this.stopped) {
      await browser.close().catch(() => undefined);
      throw new TuiLensError("ENGINE_CLOSED", "终端引擎已关闭");
    }
    this.browser = browser;
    // 崩溃后不保留失效句柄，下一次 acquire 会重新启动。
    browser.on("disconnected", () => {
      if (this.browser === browser) this.browser = undefined;
    });
    return browser;
  }

  private async dispose(): Promise<void> {
    // 等待正在进行的启动，避免关闭与新实例竞争。
    await this.pending?.catch(() => undefined);
    // 等待期间可能有新引用，或新一轮空闲计时已经开始。
    if (this.references > 0 || this.idleTimer) return;
    const browser = this.browser;
    this.browser = undefined;
    if (browser) this.closing = browser.close().catch(() => undefined);
    await this.closing;
  }
}
