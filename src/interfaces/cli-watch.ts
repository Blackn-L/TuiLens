import { randomUUID } from "node:crypto";
import { TuiLensError } from "../core/errors.js";
import type { Observation, WatchEventsOptions } from "../core/types.js";
import { IpcClient, isWatchDisconnect, sleepWithSignal } from "../transport/client.js";
import { WatchControl } from "./watch-control.js";

const RETRY_DELAYS = [75, 150, 300];
const RESYNC_TIMEOUT_MS = 5000;
const STABLE_MS = 10_000;

function print(data: unknown): void {
  process.stdout.write(JSON.stringify({ ok: true, data }) + "\n");
}

export async function watchCli(
  params: WatchEventsOptions & { id: string; intervalMs: number },
  timeout: number,
  control: boolean
): Promise<void> {
  const events = params.mode === "events";
  const client = IpcClient.forWatch();
  const stop = new AbortController();
  const cancel = (): void => stop.abort();
  const fail = (error?: TuiLensError): void => stop.abort(error);
  const deadline = timeout ? performance.now() + timeout : Infinity;
  const timer = timeout ? setTimeout(cancel, timeout) : undefined;
  const input = control ? new WatchControl(fail) : undefined;
  const wasRaw = process.stdin.isRaw;
  let frames = 0;
  let lastFrame = -1;
  let exited = false;
  let gap = false;
  let retries = 0;

  process.once("SIGINT", cancel);
  try {
    if (input) {
      process.stdin.setRawMode(true);
      process.stdin.on("data", input.read);
      process.stdin.resume();
    }
    while (!stop.signal.aborted) {
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) break;
      const watchId = randomUUID();
      const subscription = new AbortController();
      const signal = AbortSignal.any([stop.signal, subscription.signal]);
      const send = (data: string) =>
        client.call("input", { id: params.id, action: { type: "raw", data } }, { signal, watchId });
      let attachedAt: number | undefined;
      const recovering = retries > 0;
      const recovery = recovering
        ? setTimeout(() => fail(new TuiLensError("IPC_TIMEOUT", "watch 恢复超时")), RESYNC_TIMEOUT_MS)
        : undefined;
      try {
        await client.call(
          "watch",
          {
            ...params,
            ...(timeout ? { timeoutMs: remaining } : {}),
            // Subscribe before observing. A separate observe + watch would lose intervening events.
            ...(events && (control || recovering) ? { includeFrames: true } : {}),
          },
          {
            watchId,
            signal,
            onEvent(event, data) {
              if (signal.aborted || exited) return;
              if (event === "exit") {
                exited = true;
                input?.disconnect();
              }
              if (event !== "frame") {
                if (events) print({ event, ...(data as object) });
                return;
              }
              const { session, snapshot } = data as Observation;
              if (session.id !== params.id || !Number.isSafeInteger(snapshot.frameId) || snapshot.frameId < lastFrame) {
                throw new TuiLensError("PROTOCOL_ERROR", "watch 快照与当前会话不符");
              }
              clearTimeout(recovery);
              const resync = attachedAt === undefined && recovering;
              attachedAt ??= performance.now();
              gap = false;
              if (session.status === "running") input?.attach(send, snapshot.modes?.bracketedPaste);
              else input?.disconnect();
              if (snapshot.frameId === lastFrame && !events) return;
              lastFrame = snapshot.frameId;
              if (events && (!resync || params.includeOutput === false)) return;
              frames++;
              print(events ? { event, ...(data as object) } : data);
            },
          }
        );
        break;
      } catch (error) {
        if (stop.signal.aborted || exited) break;
        if (!isWatchDisconnect(error)) throw error;
        if (!recovering && error instanceof TuiLensError && error.code === "DAEMON_UNAVAILABLE") throw error;
        if (events && !gap) {
          gap = true;
          print({ event: "gap", type: "gap", reason: "ipc_disconnect" });
        }
        // A snapshot followed by an immediate disconnect must not reset the retry budget.
        if (attachedAt !== undefined && performance.now() - attachedAt >= STABLE_MS) retries = 0;
        if (retries >= RETRY_DELAYS.length) throw error;
      } finally {
        clearTimeout(recovery);
        input?.disconnect();
        subscription.abort();
      }
      await sleepWithSignal(RETRY_DELAYS[retries++]!, stop.signal);
    }
  } catch (error) {
    if (!stop.signal.aborted) throw error;
  } finally {
    clearTimeout(timer);
    process.removeListener("SIGINT", cancel);
    if (input) {
      input.disconnect();
      process.stdin.off("data", input.read);
      process.stdin.setRawMode(wasRaw);
      process.stdin.pause();
    }
  }
  if (stop.signal.reason instanceof TuiLensError) throw stop.signal.reason;
  print({ stopped: true, frames });
}
