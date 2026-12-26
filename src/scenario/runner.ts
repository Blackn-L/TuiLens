import { redactInput } from "../core/redaction.js";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { errorRecord, TuiLensError } from "../core/errors.js";
import { sliceUtf16 } from "../core/graphemes.js";
import { EVIDENCE_SCREENSHOT_TIMEOUT_MS } from "../core/limits.js";
import type {
  ClickTextOptions,
  ClickTextTarget,
  InteractionEvidence,
  InputAction,
  LaunchOptions,
  ProgressReporter,
  Region,
  RendererKind,
  SnapshotLineChange,
  WaitCondition,
} from "../core/types.js";
import type { SessionManager } from "../session/manager.js";
import { scenarioSchema, type ScenarioSpec } from "./schema.js";
import type { VisualOptions } from "../visual/artifacts.js";

/** 单步最多保留的文本变更行数；超出时记录 truncated，避免刷屏撑爆报告 JSON。 */
export const MAX_STEP_DIFF_LINES = 32;
/** 单行 before/after 各自的字符上限。 */
export const MAX_STEP_DIFF_LINE_CHARS = 240;

/** 步骤执行后相对上一步的轻量文本变更摘要；仅输出，不属于场景输入 schema。 */
export interface StepDiff {
  baseFrameId: number;
  targetFrameId: number;
  changedLines: SnapshotLineChange[];
  changedRegion?: Region;
  truncated?: boolean;
}

export interface ScenarioResult {
  pass: boolean;
  reportPath: string;
  cols?: number;
  rows?: number;
  terminalProfile?: string;
  renderer?: RendererKind;
  steps: {
    index: number;
    type: string;
    name?: string;
    detail?: string;
    elapsedMs: number;
    result?: unknown;
    error?: unknown;
    /** 相对上一条成功步骤的文本变更；无法取得基线帧时省略。 */
    diff?: StepDiff;
    /** evidenceOnFailure 产生的交互证据；成功场景会在收尾时删除对应文件。 */
    evidence?: InteractionEvidence;
  }[];
  failureScreenshot?: string;
  cleanupError?: unknown;
}

export interface ScenarioMatrixResult {
  pass: boolean;
  matrix: true;
  reportPath: string;
  profiles: string[];
  runs: ScenarioResult[];
}

export type ScenarioRunResult = ScenarioResult | ScenarioMatrixResult;

/** 声明式步骤只调用公开会话接口。每次失败保存证据，始终回收本次启动的进程。 */
export async function runScenario(
  manager: SessionManager,
  specification: unknown,
  directory: string,
  signal?: AbortSignal,
  onProgress?: ProgressReporter
): Promise<ScenarioRunResult> {
  const parsed = scenarioSchema.safeParse(specification);
  if (!parsed.success) throw new TuiLensError("INVALID_SCENARIO", "场景格式不合法", parsed.error.issues);
  const spec = parsed.data;
  if (spec.profiles) return runScenarioMatrix(manager, spec, directory, signal, onProgress);
  return runScenarioSingle(manager, spec, directory, signal, onProgress);
}

async function runScenarioMatrix(
  manager: SessionManager,
  spec: ScenarioSpec,
  directory: string,
  signal?: AbortSignal,
  onProgress?: ProgressReporter
): Promise<ScenarioMatrixResult> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const profiles = spec.profiles!;
  const { profiles: _profiles, ...base } = spec;
  const runs: ScenarioResult[] = [];
  for (const profile of profiles) {
    if (signal?.aborted) break;
    const report = onProgress
      ? (progress: Parameters<ProgressReporter>[0]) => onProgress({ ...progress, profile })
      : undefined;
    runs.push(
      await runScenarioSingle(
        manager,
        {
          ...base,
          launch: { ...base.launch, terminalProfile: profile } as LaunchOptions,
        },
        directory,
        signal,
        report
      )
    );
  }
  const result: ScenarioMatrixResult = {
    pass: runs.length === profiles.length && runs.every((run) => run.pass),
    matrix: true,
    reportPath: join(directory, `scenario-matrix-${randomUUID()}.json`),
    profiles: [...profiles],
    runs,
  };
  await writeFile(result.reportPath, JSON.stringify(result, null, 2), { mode: 0o600 });
  return result;
}

async function runScenarioSingle(
  manager: SessionManager,
  spec: ScenarioSpec,
  directory: string,
  signal?: AbortSignal,
  onProgress?: ProgressReporter
): Promise<ScenarioResult> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const result: ScenarioResult = {
    pass: true,
    reportPath: join(directory, `scenario-${randomUUID()}.json`),
    steps: [],
  };
  let id: string | undefined;
  const scenarioStarted = performance.now();
  try {
    if (signal?.aborted) throw new TuiLensError("ABORTED", "场景已取消");
    const launched = await manager.launchWorkflow(spec.launch as LaunchOptions);
    id = launched.id;
    result.cols = launched.cols;
    result.rows = launched.rows;
    if (launched.terminalProfile) result.terminalProfile = launched.terminalProfile;
    if (launched.renderer) result.renderer = launched.renderer;
    // 第一步的 diff 基线取启动后的首帧；失败时留空，由后续步骤重新建立基线。
    let baselineFrameId = await initialFrameId(manager, id);
    for (const [index, step] of spec.steps.entries()) {
      const started = performance.now();
      if (launched.recordingPath) {
        await manager.mark(id, `step:${index + 1}:start`, `${step.type}${step.name ? ` ${step.name}` : ""}`);
      }
      const record: ScenarioResult["steps"][number] = {
        index,
        type: step.type,
        elapsedMs: 0,
        detail: describeStep(step),
        ...(step.name ? { name: step.name } : {}),
      };
      result.steps.push(record);
      try {
        if (signal?.aborted) throw new TuiLensError("ABORTED", "场景已取消");
        let stepFrameId: number | undefined;
        switch (step.type) {
          case "input": {
            const evidenceOn = spec.evidenceOnFailure === true;
            // input 步骤保持“只送达、不等待”的语义；证据用前后各一次截图，不引入额外等待条件。
            const before = evidenceOn ? await captureEvidenceScreenshot(manager, id, signal) : undefined;
            if (before) record.evidence = { beforeScreenshot: before };
            await manager.input(id, step.action as InputAction, undefined, signal ? { signal } : {});
            const after = evidenceOn ? await captureEvidenceScreenshot(manager, id, signal) : undefined;
            if (after) record.evidence = { ...record.evidence, afterScreenshot: after };
            break;
          }
          case "resize":
            await manager.resize(id, step.cols, step.rows, signal ? { signal } : {});
            break;
          case "wait": {
            const waited = await manager.wait(id, {
              conditions: step.conditions as WaitCondition[],
              ...(step.timeoutMs === undefined ? {} : { timeoutMs: step.timeoutMs }),
              ...(signal ? { signal } : {}),
            });
            stepFrameId = waited.observation.snapshot.frameId;
            record.result = { frameId: stepFrameId };
            break;
          }
          case "observe": {
            const observation = await manager.observe(
              id,
              {
                view: "compact",
                screenshot: true,
                ...(step.region ? { region: step.region } : {}),
                ...(step.cursor ? { cursor: step.cursor } : {}),
              },
              signal ? { signal } : {}
            );
            stepFrameId = observation.snapshot.frameId;
            record.result = observation.screenshot;
            break;
          }
          case "clickText": {
            try {
              const clicked = await manager.clickText(
                id,
                step.text,
                step.region,
                {
                  ...(step.options as ClickTextOptions | undefined),
                  ...(spec.evidenceOnFailure ? { evidence: { before: true, after: true, annotateTarget: true } } : {}),
                },
                signal ? { signal } : {}
              );
              if (clicked.evidence) {
                record.evidence = clicked.evidence;
                record.result = { target: clicked.target };
              }
            } catch (error) {
              // clickText 已送达但后置证据失败：错误携带了部分证据与送达状态，失败报告必须保留它们。
              const delivered = deliveredClick(error);
              if (delivered) {
                if (Object.keys(delivered.evidence).length) record.evidence = delivered.evidence;
                record.result = { target: delivered.target, accepted: true };
              }
              throw error;
            }
            break;
          }
          case "compare": {
            const comparison = await manager.compare(id, step.options as VisualOptions, signal ? { signal } : {});
            record.result = comparison;
            if (!comparison.pass) throw new TuiLensError("VISUAL_MISMATCH", "视觉比较超过允许差异", comparison);
          }
        }
        let captured: Awaited<ReturnType<typeof captureStepDiff>>;
        if (baselineFrameId !== undefined) {
          captured = await captureStepDiff(manager, id, baselineFrameId, signal);
          if (captured?.diff) record.diff = captured.diff;
        }
        // 以本步结束后的帧作为下一步基线。observe 成功即回传当前帧，无论是否有文本变化，
        // 否则基线会停留在已被淘汰的旧帧上，后续步骤永久丢失 Diff。
        // 优先用 diff 的 targetFrameId（与 observe 严格同一帧），其次步骤自身帧。
        baselineFrameId = captured?.frameId ?? stepFrameId ?? baselineFrameId;
        if (launched.recordingPath) {
          await manager.mark(id, `step:${index + 1}:pass`, `${step.type}${step.name ? ` ${step.name}` : ""}`);
        }
      } catch (error) {
        record.error = errorRecord(error);
        if (launched.recordingPath) {
          await manager
            .mark(id, `step:${index + 1}:fail`, `${step.type}${step.name ? ` ${step.name}` : ""}`)
            .catch(() => undefined);
        }
        throw error;
      } finally {
        record.elapsedMs = performance.now() - started;
        onProgress?.({
          kind: "scenario",
          ...(result.terminalProfile ? { profile: result.terminalProfile } : {}),
          current: index + 1,
          total: spec.steps.length,
          elapsedMs: Math.round(performance.now() - scenarioStarted),
        });
      }
    }
  } catch (error) {
    result.pass = false;
    if (!result.steps.length) result.steps.push({ index: -1, type: "launch", elapsedMs: 0, error: errorRecord(error) });
    if (id && !signal?.aborted) {
      try {
        const capture = await manager.observe(
          id,
          { view: "compact", screenshot: true },
          { timeoutMs: EVIDENCE_SCREENSHOT_TIMEOUT_MS, ...(signal ? { signal } : {}) }
        );
        if (capture.screenshot) result.failureScreenshot = capture.screenshot.path;
      } catch (captureError) {
        result.steps.push({ index: -1, type: "failureEvidence", elapsedMs: 0, error: errorRecord(captureError) });
      }
    }
  } finally {
    if (id) {
      const current = manager.list().find((session) => session.id === id);
      if (current?.renderer) result.renderer = current.renderer;
      try {
        await manager.close(id);
      } catch (error) {
        result.pass = false;
        result.cleanupError = errorRecord(error);
      }
    }
    // 成功场景不留孤儿截图；失败场景保留 evidence 供报告与排障使用。
    if (result.pass && spec.evidenceOnFailure) {
      try {
        await discardScenarioEvidence(result.steps, spec);
      } catch (error) {
        result.pass = false;
        result.cleanupError = errorRecord(error);
      }
    }
    await writeFile(result.reportPath, JSON.stringify(result, null, 2), { mode: 0o600 });
  }
  return result;
}

/**
 * 仅从 TuiLensError.details 中读取 clickText 已送达的结构化失败信息；
 * 不推断或补造任何未声明的证据。
 */
function deliveredClick(error: unknown): { target: ClickTextTarget; evidence: InteractionEvidence } | undefined {
  if (!(error instanceof TuiLensError) || typeof error.details !== "object" || error.details === null) return undefined;
  const details = error.details as Record<string, unknown>;
  if (details.accepted !== true) return undefined;
  if (typeof details.target !== "object" || details.target === null || Array.isArray(details.target)) return undefined;
  if (typeof details.evidence !== "object" || details.evidence === null || Array.isArray(details.evidence)) {
    return undefined;
  }
  return { target: details.target as ClickTextTarget, evidence: details.evidence as InteractionEvidence };
}

/** 证据截图是有界的尽力而为；失败不改变步骤结果，只省略对应字段。 */
async function captureEvidenceScreenshot(
  manager: SessionManager,
  id: string,
  signal?: AbortSignal
): Promise<InteractionEvidence["beforeScreenshot"]> {
  try {
    const observation = await manager.observe(
      id,
      { view: "compact", screenshot: true },
      { timeoutMs: EVIDENCE_SCREENSHOT_TIMEOUT_MS, ...(signal ? { signal } : {}) }
    );
    const shot = observation.screenshot;
    return shot
      ? {
          path: shot.path,
          width: shot.width,
          height: shot.height,
          frameId: shot.frameId,
          ...(shot.cursor ? { cursor: shot.cursor } : {}),
        }
      : undefined;
  } catch {
    return undefined;
  }
}

async function discardScenarioEvidence(steps: ScenarioResult["steps"], spec: ScenarioSpec): Promise<void> {
  for (const step of steps) {
    const evidence = step.evidence;
    if (!evidence) continue;
    const original = spec.steps[step.index];
    const requested = original?.type === "clickText" ? original.options?.evidence : undefined;
    // Keep exactly what a direct clickText call with the step's own options would return.
    const keep = {
      beforeScreenshot: requested?.before || requested?.annotateTarget,
      afterScreenshot: requested?.after,
      annotatedScreenshot: requested?.annotateTarget,
    };
    for (const key of ["beforeScreenshot", "afterScreenshot", "annotatedScreenshot"] as const) {
      const shot = evidence[key];
      if (!shot || keep[key]) continue;
      await rm(shot.path, { force: true });
      if (key !== "annotatedScreenshot" && shot.path.endsWith(".png")) {
        await rm(shot.path.slice(0, -4) + ".json", { force: true });
      }
      delete evidence[key];
    }
    if (!Object.keys(evidence).length) delete step.evidence;
  }
}

/** 启动后首帧作为第一步的 diff 基线；会话立即退出等情况返回 undefined，不阻断场景。 */
async function initialFrameId(manager: SessionManager, id: string): Promise<number | undefined> {
  try {
    const observation = await manager.observe(id, { view: "compact", screenshot: false });
    return observation.snapshot.frameId;
  } catch {
    return undefined;
  }
}

/**
 * 相对基线帧捕获轻量文本变更。基线帧已被会话帧历史淘汰（fallbackFull）或观察失败时返回 undefined；
 * diff 采集是报告增强，不得把一个成功的步骤变成失败。
 */
async function captureStepDiff(
  manager: SessionManager,
  id: string,
  fromFrameId: number,
  signal?: AbortSignal
): Promise<{ diff?: StepDiff; frameId?: number } | undefined> {
  try {
    const observation = await manager.observe(
      id,
      { view: "diff", screenshot: false, fromFrameId },
      signal ? { signal } : {}
    );
    const frameId = observation.snapshot.frameId;
    const diff = observation.diff;
    if (!diff || diff.fallbackFull) return { frameId };
    const changedLines: SnapshotLineChange[] = [];
    let truncated = false;
    for (const line of diff.changedLines) {
      if (changedLines.length >= MAX_STEP_DIFF_LINES) {
        truncated = true;
        break;
      }
      const before = line.before;
      const after = line.after;
      if (before.length > MAX_STEP_DIFF_LINE_CHARS || after.length > MAX_STEP_DIFF_LINE_CHARS) truncated = true;
      changedLines.push({
        y: line.y,
        before: sliceUtf16(before, 0, MAX_STEP_DIFF_LINE_CHARS),
        after: sliceUtf16(after, 0, MAX_STEP_DIFF_LINE_CHARS),
      });
    }
    if (!changedLines.length) return { frameId };
    // 区域只覆盖实际保留的行，并夹紧在 diff.changedRegion 原本已合法裁剪的范围内：
    // 缩窗 resize 后旧帧的 y 可能超出新视口，直接采用会产出越界区域。
    const rows = changedLines.map((line) => line.y);
    let changedRegion = diff.changedRegion;
    if (changedRegion) {
      const limit = changedRegion.y + changedRegion.height;
      const top = Math.max(Math.min(...rows), changedRegion.y);
      const bottom = Math.min(Math.max(...rows) + 1, limit);
      // 所有变化行都落在新视口之外时交集为空；输出 height:0 的退化区域会越界，直接省略。
      changedRegion = bottom > top ? { ...changedRegion, y: top, height: bottom - top } : undefined;
    }
    return {
      frameId,
      diff: {
        baseFrameId: diff.baseFrameId,
        targetFrameId: diff.targetFrameId,
        changedLines,
        ...(changedRegion ? { changedRegion } : {}),
        ...(truncated ? { truncated: true } : {}),
      },
    };
  } catch {
    return undefined;
  }
}

function describeStep(step: ScenarioSpec["steps"][number]): string {
  const value = (() => {
    switch (step.type) {
      case "input": {
        const action = redactInput(step.action as InputAction);
        const summary =
          action.type === "key"
            ? JSON.stringify(sliceUtf16(action.key, 0, 80))
            : "text" in action
              ? action.text
              : action.type === "raw"
                ? action.data
                : undefined;
        return ["input", action.type, summary].filter(Boolean).join(" ");
      }
      case "resize":
        return `resize ${step.cols}x${step.rows}`;
      case "wait":
        return `wait ${step.conditions.map(describeCondition).join(" AND ")}`;
      case "observe":
        return `observe ${step.region ? `region ${step.region.x},${step.region.y},${step.region.width},${step.region.height}` : "full view"}${step.cursor ? ` cursor=${step.cursor}` : ""}`;
      case "clickText":
        return `clickText ${JSON.stringify(sliceUtf16(step.text, 0, 80))}`;
      case "compare":
        return `compare ${step.options.baseline}`;
    }
  })();
  return value.length <= 1000 ? value : `${sliceUtf16(value, 0, 997)}...`;
}

type ScenarioCondition = Extract<ScenarioSpec["steps"][number], { type: "wait" }>["conditions"][number];

function describeCondition(condition: ScenarioCondition): string {
  if (condition.kind === "text") {
    return `text ${JSON.stringify(sliceUtf16(condition.text, 0, 80))}${condition.absent ? " absent" : ""}`;
  }
  if (condition.kind === "size") return `size ${condition.cols}x${condition.rows}`;
  if (condition.kind === "stable") return `stable ${condition.durationMs ?? 250}ms`;
  if (condition.kind === "cursor") return "cursor";
  return "exited";
}
