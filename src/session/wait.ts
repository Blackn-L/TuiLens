import { setTimeout as sleep } from "node:timers/promises";
import { TuiLensError } from "../core/errors.js";
import { findText, regionFingerprint } from "../core/locator.js";
import { progressEmitter } from "../core/progress.js";
import type { Observation, WaitOptions, WaitResult } from "../core/types.js";
import type { ManagedSession } from "./session.js";

const MIN_SCREENSHOT_TIMEOUT_MS = 5_000;

export async function waitForConditions(session: ManagedSession, options: WaitOptions): Promise<WaitResult> {
  const started = performance.now();
  const timeout = options.timeoutMs ?? 10_000;
  const report = progressEmitter("wait", timeout, options.onProgress);
  report(0, 0, true);
  const stable = new Map<number, { fingerprint: string; since: number }>();
  // 文本与稳定条件需要字符网格；尺寸、光标和退出条件只看轻量状态。
  const needsCells = options.conditions.some((condition) => condition.kind === "text" || condition.kind === "stable");
  const remainingControl = () => ({
    timeoutMs: Math.max(1, timeout - (performance.now() - started)),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  // 生命周期等待不应轮询字符格；退出事件排在最后一批输出之后。
  if (options.conditions.length > 0 && options.conditions.every((condition) => condition.kind === "exited")) {
    try {
      await session.waitForExit(remainingControl());
      report(performance.now() - started, performance.now() - started, true);
      const observation = await session.observe({ view: "compact", screenshot: false }, remainingControl());
      if (options.afterFrameId !== undefined && observation.snapshot.frameId <= options.afterFrameId) {
        return timeoutEvidence(session, timeout, options.signal);
      }
      return { observation, elapsedMs: performance.now() - started };
    } catch (error) {
      if (
        !(error instanceof TuiLensError) ||
        !["WAIT_TIMEOUT", "OPERATION_TIMEOUT", "FRAME_PENDING"].includes(error.code)
      )
        throw error;
      return timeoutEvidence(session, timeout, options.signal);
    }
  }
  // 首次轮询不回退：单次观察在紧凑快照下只需数毫秒，
  // 固定 50 ms 间隔会成为等待精度和性能测量的主要误差来源。
  // 条件迟迟不成立时逐步放宽，避免长时间未命中时反复整屏读取。
  let pollDelay = 0;
  let firstPoll = true;
  while (true) {
    if (options.signal?.aborted) throw new TuiLensError("ABORTED", "等待已取消");
    const remaining = timeout - (performance.now() - started);
    if (remaining <= 0) break;
    report(performance.now() - started, performance.now() - started);
    if (!firstPoll && pollDelay > 0) {
      try {
        // 最后一次等待按剩余时间截断，截断后仍执行一次检查。
        await sleep(Math.min(pollDelay, remaining), undefined, options.signal ? { signal: options.signal } : {});
      } catch {
        throw new TuiLensError("ABORTED", "等待已取消");
      }
    }
    firstPoll = false;
    const only = options.conditions.length === 1 ? options.conditions[0] : undefined;
    if (only?.kind === "text") {
      try {
        const probe = await session.probeText(only.text, only.region, only.style, remainingControl());
        if (probe) {
          const satisfied =
            only.count !== undefined ? probe.count === only.count : only.absent ? probe.count === 0 : probe.count > 0;
          const fresh = options.afterFrameId === undefined || probe.frameId > options.afterFrameId;
          if (satisfied && fresh) {
            const observation = await session.observe({ view: "compact", screenshot: false }, remainingControl());
            // Output or a resize may have committed while observe was queued.
            if (observation.snapshot.frameId === probe.frameId) {
              return { observation, elapsedMs: performance.now() - started };
            }
          }
          // 条件未满足或还没有新帧：继续退避，不传输整屏字符格。
          pollDelay = Math.min(50, Math.max(2, pollDelay * 2));
          continue;
        }
        // 兼容没有 probeText 的自定义引擎：仅对最简单的全文条件保留轻量查询。
        if (!only.region && !only.style && only.count === undefined) {
          const found = await session.hasText(only.text, remainingControl());
          if (found !== undefined && (only.absent ? found : !found)) {
            pollDelay = Math.min(50, Math.max(2, pollDelay * 2));
            continue;
          }
        }
      } catch (error) {
        if (options.signal?.aborted) throw new TuiLensError("ABORTED", "等待已取消");
        if (error instanceof TuiLensError && error.code === "FRAME_PENDING") {
          pollDelay = 8;
          continue;
        }
        if (error instanceof TuiLensError && error.code === "OPERATION_TIMEOUT") break;
        throw error;
      }
    }
    let observation: Observation;
    try {
      // 只等待尺寸、光标或退出时不需要整屏字符网格。
      observation = await session.observe(
        { view: needsCells ? "cells" : "compact", screenshot: false },
        remainingControl()
      );
    } catch (error) {
      if (options.signal?.aborted) throw new TuiLensError("ABORTED", "等待已取消");
      if (error instanceof TuiLensError && error.code === "FRAME_PENDING") {
        pollDelay = 8;
        continue;
      }
      if (error instanceof TuiLensError && error.code === "OPERATION_TIMEOUT") break;
      throw error;
    }
    const now = performance.now();
    const matches = options.conditions.map((condition, index) => {
      switch (condition.kind) {
        case "text": {
          const count = findText(
            observation.snapshot,
            condition.text,
            condition.region,
            condition.style ? { style: condition.style } : undefined
          ).length;
          if (condition.count !== undefined) return count === condition.count;
          return condition.absent ? count === 0 : count > 0;
        }
        case "size":
          return observation.snapshot.cols === condition.cols && observation.snapshot.rows === condition.rows;
        case "cursor": {
          const cursor = observation.snapshot.cursor;
          return (
            (condition.x === undefined || cursor.x === condition.x) &&
            (condition.y === undefined || cursor.y === condition.y) &&
            (condition.visible === undefined || cursor.visible === condition.visible) &&
            (condition.style === undefined || cursor.style === condition.style) &&
            (condition.blink === undefined || cursor.blink === condition.blink)
          );
        }
        case "exited":
          return observation.session.status === "exited";
        case "stable": {
          const fingerprint = regionFingerprint(observation.snapshot, condition.region);
          const previous = stable.get(index);
          if (!previous || previous.fingerprint !== fingerprint) {
            stable.set(index, { fingerprint, since: now });
            return false;
          }
          return now - previous.since >= (condition.durationMs ?? 250);
        }
      }
      return false;
    });
    if (
      matches.every(Boolean) &&
      (options.afterFrameId === undefined || observation.snapshot.frameId > options.afterFrameId)
    ) {
      return { observation, elapsedMs: now - started };
    }
    // 未命中时从 2 ms 起步指数退避到 50 ms：短等待保持毫秒级精度，
    // 长等待也不会退化成高频整屏读取；每轮只在此更新一次退避值。
    pollDelay = Math.min(50, Math.max(2, pollDelay * 2));
  }
  return timeoutEvidence(session, timeout, options.signal);
}

async function timeoutEvidence(session: ManagedSession, timeout: number, signal?: AbortSignal): Promise<never> {
  if (signal?.aborted) throw new TuiLensError("ABORTED", "等待已取消");
  // A text timeout must never activate the visual renderer or pay its cold-start cost.
  const renderer = session.info().renderer;
  if (renderer !== "dom" && renderer !== "webgl") {
    throw new TuiLensError("WAIT_TIMEOUT", "等待条件未在期限内满足", { timeoutMs: timeout });
  }
  // 超时证据也是有界操作；截图失败原因单列，不能把失败冒充为成功图片。
  let artifact: string | undefined;
  let artifactError: string | undefined;
  try {
    artifact = (
      await session.observe(
        { view: "compact", screenshot: true },
        {
          timeoutMs: MIN_SCREENSHOT_TIMEOUT_MS,
          ...(signal ? { signal } : {}),
        }
      )
    ).screenshot?.path;
  } catch (error) {
    if (signal?.aborted) throw new TuiLensError("ABORTED", "等待已取消");
    artifactError = error instanceof Error ? error.message : String(error);
  }
  throw new TuiLensError("WAIT_TIMEOUT", "等待条件未在期限内满足", {
    timeoutMs: timeout,
    ...(artifact ? { artifact } : {}),
    ...(artifactError ? { artifactError } : {}),
  });
}
