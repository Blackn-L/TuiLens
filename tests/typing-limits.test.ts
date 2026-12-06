import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import test from "node:test";
import type { IPty } from "node-pty";
import type { TerminalEngine, TerminalSnapshot } from "../src/core/types.js";

/**
 * 验证哪些路径会做字素分词。splitGraphemes 在模块求值时创建 Intl.Segmenter 实例，
 * 因此必须先替换全局构造器，再动态 import 被测模块；计数只发生在这个测试进程内。
 */
test("会被拒绝的大文本只分词一次，上界在上限内时校验不分词", async () => {
  const original = Intl.Segmenter;
  let segmentCalls = 0;
  const counting = class extends original {
    override segment(input: string) {
      segmentCalls += 1;
      return super.segment(input);
    }
  };
  (Intl as unknown as { Segmenter: unknown }).Segmenter = counting;
  let session: { input(action: unknown): Promise<unknown>; close(): Promise<void> } | undefined;
  try {
    const { textDelayMs } = await import("../src/core/validation.js");
    const { methodSchemas } = await import("../src/core/protocol.js");
    const { ManagedSession } = await import("../src/session/session.js");
    const id = "00000000-0000-4000-8000-000000000000";

    // 1 MiB × 30 ms 必然超过 30 s 上限：SDK 校验分词一次后拒绝。
    segmentCalls = 0;
    assert.throws(() => textDelayMs({ type: "text", text: "a".repeat(1024 * 1024), delayMs: 30 }), {
      code: "INVALID_ARGUMENT",
    });
    assert.equal(segmentCalls, 1);

    // 上界在上限内：必然合法，校验不需要分词。
    segmentCalls = 0;
    assert.equal(textDelayMs({ type: "text", text: "a".repeat(1000), delayMs: 10 }), 10);
    assert.equal(segmentCalls, 0);

    // 组合字素让上界超限但实际合法：必须分词才能判定，不能只凭上界拒绝。
    segmentCalls = 0;
    assert.equal(textDelayMs({ type: "text", text: "é".repeat(30), delayMs: 1000 }), 1000);
    assert.equal(segmentCalls, 1);
    assert.throws(() => textDelayMs({ type: "text", text: "é".repeat(31), delayMs: 1000 }), {
      code: "INVALID_ARGUMENT",
    });

    // 协议层同样只在上界超限时分词。
    segmentCalls = 0;
    assert.equal(
      methodSchemas.input.safeParse({ id, action: { type: "text", text: "a".repeat(1000), delayMs: 10 } }).success,
      true
    );
    assert.equal(segmentCalls, 0);
    assert.equal(
      methodSchemas.input.safeParse({ id, action: { type: "text", text: "a".repeat(40_000), delayMs: 1 } }).success,
      false
    );
    assert.equal(segmentCalls, 1);

    // 会话层：会被拒绝的大文本在排队前不分词，队列内校验分词一次后拒绝。
    const exit = new Set<(event: { exitCode: number }) => void>();
    const pty = {
      pid: 1,
      cols: 10,
      rows: 2,
      onData: () => ({ dispose: () => {} }),
      onExit: (listener: (event: { exitCode: number }) => void) => {
        exit.add(listener);
        return { dispose: () => exit.delete(listener) };
      },
      write: () => {},
      resize: () => {},
      // 关闭会话时 kill 必须触发退出事件，否则 close() 会等不到进程退出。
      kill: () => {
        for (const listener of exit) listener({ exitCode: 0 });
      },
      pause: () => {},
      resume: () => {},
    } as unknown as IPty;
    const snapshot: TerminalSnapshot = {
      frameId: 0,
      capturedAt: "now",
      cols: 10,
      rows: 2,
      text: "",
      lines: [],
      cells: [],
      cursor: { x: 0, y: 0, visible: true, style: "block", blink: false },
      modes: { alternateScreen: false, bracketedPaste: false, applicationCursorKeys: false, mouseTracking: "none" },
    };
    const engine: TerminalEngine = {
      write: async () => {},
      resize: async () => {},
      state: async () => ({ cols: 10, rows: 2, modes: snapshot.modes, cursor: snapshot.cursor }),
      snapshot: async (frameId) => ({ ...snapshot, frameId }),
      screenshot: async () => ({ png: Buffer.alloc(0), width: 1, height: 1 }),
      close: async () => {},
    };
    session = new ManagedSession(
      { id: "limits", pid: 1, cols: 10, rows: 2, status: "running", exitCode: null, createdAt: "now" },
      engine,
      pty,
      tmpdir()
    );
    segmentCalls = 0;
    await assert.rejects(session.input({ type: "text", text: "a".repeat(1024 * 1024), delayMs: 30 }), {
      code: "INVALID_ARGUMENT",
    });
    assert.equal(segmentCalls, 1);
  } finally {
    await session?.close().catch(() => undefined);
    (Intl as unknown as { Segmenter: unknown }).Segmenter = original;
  }
});
