import assert from "node:assert/strict";
import test from "node:test";
import { BrowserHost } from "../src/engine/browser-host.js";

interface FakeBrowser {
  close(): Promise<void>;
  isConnected(): boolean;
}

test("共享浏览器从最后一个引用释放起保留两分钟，复用会重新计时", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = new BrowserHost(undefined, true);
  let closed = 0;
  const browser: FakeBrowser = {
    close: async () => {
      closed++;
    },
    isConnected: () => true,
  };
  const handles = host as unknown as { browser?: FakeBrowser };
  handles.browser = browser;
  await host.acquire();
  await host.acquire();
  host.release();
  t.mock.timers.tick(120_000);
  assert.equal(closed, 0);
  host.release();
  t.mock.timers.tick(119_999);
  assert.equal(await host.acquire(), browser);
  t.mock.timers.tick(120_000);
  await Promise.resolve();
  assert.equal(closed, 0);
  host.release();
  t.mock.timers.tick(119_999);
  await Promise.resolve();
  assert.equal(closed, 0);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.equal(closed, 1);
  assert.equal(handles.browser, undefined);
  await host.shutdown();
  assert.equal(closed, 1);
});

test("shutdown 等待已经开始的空闲回收完成", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = new BrowserHost(undefined, true);
  let finishClose!: () => void;
  const closing = new Promise<void>((resolve) => {
    finishClose = resolve;
  });
  let closed = 0;
  (host as unknown as { browser: FakeBrowser }).browser = {
    close: () => {
      closed++;
      return closing;
    },
    isConnected: () => true,
  };
  await host.acquire();
  host.release();
  t.mock.timers.tick(120_000);
  await Promise.resolve();
  assert.equal(closed, 1);
  let stopped = false;
  const shutdown = host.shutdown().then(() => {
    stopped = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(stopped, false);
  finishClose();
  await shutdown;
  assert.equal(closed, 1);
  await assert.rejects(host.acquire(), { code: "ENGINE_CLOSED" });
});

test("启动完成前引用归零时，宿主会关闭新浏览器而不是遗留进程", async () => {
  const host = new BrowserHost();
  let closed = 0;
  const browser: FakeBrowser = {
    close: async () => {
      closed += 1;
    },
    isConnected: () => true,
  };
  let resolvePending!: (value: FakeBrowser) => void;
  const pending = new Promise<FakeBrowser>((resolve) => {
    resolvePending = resolve;
  });
  (host as unknown as { pending: Promise<FakeBrowser> }).pending = pending;

  const disposal = (host as unknown as { dispose(): Promise<void> }).dispose();
  (host as unknown as { browser?: FakeBrowser }).browser = browser;
  resolvePending(browser);
  await disposal;

  assert.equal(closed, 1);
  assert.equal((host as unknown as { browser?: FakeBrowser }).browser, undefined);
});
