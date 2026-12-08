import { mkdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { readBoundedFile } from "../core/bounded-file.js";
import { TuiLensError } from "../core/errors.js";
import { parseRecordingJsonl } from "../recording/parser.js";
import type { PerfMatrixResult, PerfResult } from "../perf/runner.js";
import type { ScenarioMatrixResult, ScenarioResult, ScenarioRunResult } from "../scenario/runner.js";

export const EVIDENCE_BUNDLE_VERSION = 1 as const;
export const MAX_RECORDING_REPORT_BYTES = 64 * 1024 * 1024;
export const MAX_RECORDING_REPORT_EVENTS = 100_000;

export type EvidenceKind = "scenario" | "scenario-matrix" | "perf" | "perf-matrix" | "recording";

export type EvidenceArtifactRole =
  | "report"
  | "screenshot"
  | "failure-screenshot"
  | "interaction-before"
  | "interaction-after"
  | "interaction-annotated"
  | "compare-baseline"
  | "compare-actual"
  | "compare-diff"
  | "baseline"
  | "recording";

export interface EvidenceArtifact {
  role: EvidenceArtifactRole;
  path: string;
  mimeType: string;
  bytes?: number;
  label?: string;
  stepIndex?: number;
  profile?: string;
}

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const JSON_EXTENSIONS = new Set([".json"]);
const RECORDING_EXTENSIONS = new Set([".jsonl", ".ndjson"]);

/** 每种证据角色只接受对应的文件类型；角色与扩展名不符的路径不得进入清单或被复制。 */
function allowedExtensionsForRole(role: EvidenceArtifactRole): ReadonlySet<string> {
  switch (role) {
    case "report":
    case "baseline":
      return JSON_EXTENSIONS;
    case "recording":
      return RECORDING_EXTENSIONS;
    case "screenshot":
    case "failure-screenshot":
    case "interaction-before":
    case "interaction-after":
    case "interaction-annotated":
    case "compare-baseline":
    case "compare-actual":
    case "compare-diff":
      return IMAGE_EXTENSIONS;
  }
}

function roleAcceptsPath(role: EvidenceArtifactRole, path: string): boolean {
  return allowedExtensionsForRole(role).has(extname(path).toLowerCase());
}

/** 单个证据文件与整包复制的字节上限；防止异常大文件把 bundle 目录撑爆。 */
const MAX_BUNDLE_ARTIFACT_BYTES = 64 * 1024 * 1024;
const MAX_BUNDLE_TOTAL_BYTES = 256 * 1024 * 1024;

export interface EvidenceEnvironment {
  platform: string;
  node: string;
  arch: string;
  cols?: number;
  rows?: number;
  terminalProfile?: string;
  renderer?: string;
}

export interface EvidenceSummary {
  pass: boolean;
  runs?: number;
  profiles?: string[];
  steps?: number;
  failures?: number;
  metrics?: number;
  regressions?: number;
  errors?: number;
  events?: number;
  durationMs?: number;
  truncated?: boolean;
}

export interface EvidenceManifest {
  version: typeof EVIDENCE_BUNDLE_VERSION;
  kind: EvidenceKind;
  generatedAt: string;
  environment: EvidenceEnvironment;
  summary: EvidenceSummary;
  payloadPath: string;
  artifacts: EvidenceArtifact[];
}

export interface EvidenceBuildOptions {
  generatedAt?: string;
}

export interface RecordingHeaderReport {
  version: 2;
  cols: number;
  rows: number;
  renderer: string;
  terminalProfile?: string;
  startedAt?: string;
}

export type RecordingReportEvent =
  | { type: "output"; atMs: number; data: string }
  | { type: "input"; atMs: number; action: unknown }
  | { type: "resize"; atMs: number; cols: number; rows: number }
  | { type: "marker"; atMs: number; name: string; label?: string; data?: unknown }
  | { type: "exit"; atMs: number; code: number };

export interface RecordingReport {
  path: string;
  header: RecordingHeaderReport;
  events: RecordingReportEvent[];
  complete: boolean;
  truncated: boolean;
  durationMs: number;
  exitCode?: number;
}

export async function buildScenarioEvidence(
  result: ScenarioRunResult,
  options: EvidenceBuildOptions = {}
): Promise<EvidenceManifest> {
  const matrix = isScenarioMatrixResult(result);
  const runs = matrix ? result.runs : [result];
  const artifacts: EvidenceArtifact[] = [];
  for (const run of runs) await addScenarioArtifacts(artifacts, run);
  const first = runs[0];
  const failures = runs.filter((run) => !run.pass).length;
  const steps = runs.reduce((count, run) => count + run.steps.length, 0);
  return {
    version: EVIDENCE_BUNDLE_VERSION,
    kind: matrix ? "scenario-matrix" : "scenario",
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    environment: {
      platform: process.platform,
      node: process.version,
      arch: process.arch,
      ...(first?.cols === undefined ? {} : { cols: first.cols }),
      ...(first?.rows === undefined ? {} : { rows: first.rows }),
      ...(first?.terminalProfile ? { terminalProfile: first.terminalProfile } : {}),
      ...(first?.renderer ? { renderer: first.renderer } : {}),
    },
    summary: {
      pass: result.pass,
      runs: runs.length,
      ...(matrix ? { profiles: [...result.profiles] } : {}),
      steps,
      failures,
    },
    payloadPath: resolve(result.reportPath),
    artifacts: dedupeArtifacts(artifacts),
  };
}

export async function buildPerfEvidence(
  result: PerfMatrixResult | PerfResult,
  options: EvidenceBuildOptions = {}
): Promise<EvidenceManifest> {
  const matrix = isPerfMatrixResult(result);
  const runs = matrix ? result.runs : [result];
  const artifacts: EvidenceArtifact[] = [];
  for (const run of runs) {
    if (run.reportPath === null) continue;
    await addArtifact(artifacts, run.reportPath, "report", {
      ...(run.environment.terminalProfile ? { profile: run.environment.terminalProfile } : {}),
      label: "Performance report JSON",
    });
    if ("baselinePath" in run && run.baselinePath) {
      await addArtifact(artifacts, run.baselinePath, "baseline", {
        ...(run.environment.terminalProfile ? { profile: run.environment.terminalProfile } : {}),
        label: "Performance baseline",
      });
    }
    if (run.writtenBaselinePath) {
      await addArtifact(artifacts, run.writtenBaselinePath, "baseline", {
        ...(run.environment.terminalProfile ? { profile: run.environment.terminalProfile } : {}),
        label: "Updated performance baseline",
      });
    }
  }
  const first = runs.find((run): run is PerfResult => run.reportPath !== null);
  const metrics = runs.reduce((count, run) => count + (run.reportPath === null ? 0 : run.metrics.length), 0);
  const errors = runs.reduce((count, run) => count + (run.reportPath === null ? 1 : run.errors.length), 0);
  const regressions = runs.reduce((count, run) => count + (run.reportPath === null ? 0 : run.regressions.length), 0);
  return {
    version: EVIDENCE_BUNDLE_VERSION,
    kind: matrix ? "perf-matrix" : "perf",
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    environment: first?.environment ?? {
      platform: process.platform,
      node: process.version,
      arch: process.arch,
    },
    summary: {
      pass: result.pass,
      runs: matrix ? result.runs.length : 1,
      ...(matrix ? { profiles: [...result.profiles] } : {}),
      metrics,
      errors,
      ...(first ? { regressions } : {}),
    },
    payloadPath: resolve(result.reportPath),
    artifacts: dedupeArtifacts(artifacts),
  };
}

export function isScenarioMatrixResult(value: ScenarioRunResult): value is ScenarioMatrixResult {
  return "matrix" in value && value.matrix === true;
}

export function isPerfMatrixResult(value: PerfResult | PerfMatrixResult): value is PerfMatrixResult {
  return "matrix" in value && value.matrix === true;
}

export function buildRecordingEvidence(
  recording: RecordingReport,
  options: EvidenceBuildOptions = {}
): EvidenceManifest {
  return {
    version: EVIDENCE_BUNDLE_VERSION,
    kind: "recording",
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    environment: {
      platform: process.platform,
      node: process.version,
      arch: process.arch,
      cols: recording.header.cols,
      rows: recording.header.rows,
      ...(recording.header.terminalProfile ? { terminalProfile: recording.header.terminalProfile } : {}),
      renderer: recording.header.renderer,
    },
    summary: {
      pass: !recording.truncated,
      runs: 1,
      events: recording.events.length,
      durationMs: recording.durationMs,
      truncated: recording.truncated,
    },
    payloadPath: resolve(recording.path),
    artifacts: [
      {
        role: "recording",
        path: resolve(recording.path),
        mimeType: "application/x-ndjson",
        label: "Terminal recording",
      },
    ],
  };
}

export async function writeEvidenceManifest(path: string, manifest: EvidenceManifest): Promise<void> {
  const target = resolve(path);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await writeFile(target, JSON.stringify(manifest, null, 2), { mode: 0o600 });
}

export async function writeEvidenceBundle(
  manifest: EvidenceManifest,
  payload: unknown,
  directory: string
): Promise<{ manifestPath: string; payloadPath: string; manifest: EvidenceManifest }> {
  const target = resolve(directory);
  await mkdir(target, { recursive: true, mode: 0o700 });
  const payloadPath = join(target, "payload.json");
  await writeFile(payloadPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
  const sourcePayload = resolve(manifest.payloadPath);
  const artifacts: EvidenceArtifact[] = [];
  let totalBytes = 0;
  for (const [index, artifact] of manifest.artifacts.entries()) {
    const source = resolve(artifact.path);
    if (artifact.role === "report" && source === sourcePayload) {
      artifacts.push({ ...artifact, path: "payload.json" });
      continue;
    }
    // 入口复验：清单可能来自外部 JSON，角色/扩展名不符的条目直接跳过，不复制。
    if (!roleAcceptsPath(artifact.role, source)) continue;
    const artifactDir = join(target, "artifacts");
    await mkdir(artifactDir, { recursive: true, mode: 0o700 });
    const name = bundleFileName(artifact.role, artifact.path, index);
    const destination = join(artifactDir, name);
    const data = await readBoundedFile(source, MAX_BUNDLE_ARTIFACT_BYTES);
    totalBytes += data.length;
    if (totalBytes > MAX_BUNDLE_TOTAL_BYTES) {
      throw new TuiLensError("EVIDENCE_TOO_LARGE", "证据包总大小超过上限", { limit: MAX_BUNDLE_TOTAL_BYTES });
    }
    await writeFile(destination, data, { mode: 0o600 });
    artifacts.push({ ...artifact, path: join("artifacts", name) });
  }
  const next = { ...manifest, payloadPath: "payload.json", artifacts };
  const manifestPath = join(target, "evidence.json");
  await writeEvidenceManifest(manifestPath, next);
  return { manifestPath, payloadPath, manifest: next };
}

function bundleFileName(role: EvidenceArtifactRole, path: string, index: number): string {
  const raw = basename(path)
    .replace(/[^A-Za-z0-9._-]/gu, "_")
    .replace(/^\.+/u, "")
    .slice(-120);
  return `${String(index + 1).padStart(3, "0")}-${role}-${raw || "artifact"}`;
}

export async function readRecordingReport(path: string): Promise<RecordingReport> {
  const source = resolve(path);
  const text = (await readBoundedFile(source, MAX_RECORDING_REPORT_BYTES)).toString("utf8");
  const parsed = parseRecordingJsonl(text, {
    maxEvents: MAX_RECORDING_REPORT_EVENTS,
    allowMissingEnd: true,
    allowLegacyExitCode: true,
  });
  return {
    path: source,
    header: {
      version: parsed.header.version,
      cols: parsed.header.cols,
      rows: parsed.header.rows,
      renderer: parsed.header.renderer,
      ...(parsed.header.terminalProfile !== undefined ? { terminalProfile: parsed.header.terminalProfile } : {}),
      ...(parsed.header.startedAt !== undefined ? { startedAt: parsed.header.startedAt } : {}),
    },
    events: parsed.events as RecordingReportEvent[],
    complete: parsed.complete,
    truncated: parsed.truncated,
    durationMs: parsed.durationMs,
    ...(parsed.exitCode === undefined ? {} : { exitCode: parsed.exitCode }),
  };
}

async function addScenarioArtifacts(artifacts: EvidenceArtifact[], run: ScenarioResult): Promise<void> {
  const profile = run.terminalProfile;
  await addArtifact(artifacts, run.reportPath, "report", {
    ...(profile ? { profile } : {}),
    label: "Scenario report JSON",
  });
  for (const step of run.steps) {
    const evidence = asRecord(step.evidence);
    if (evidence) {
      for (const [key, role] of [
        ["beforeScreenshot", "interaction-before"],
        ["afterScreenshot", "interaction-after"],
        ["annotatedScreenshot", "interaction-annotated"],
      ] as const) {
        const shot = asRecord(evidence[key]);
        if (typeof shot?.path === "string") {
          await addArtifact(artifacts, shot.path, role, {
            stepIndex: step.index,
            ...(profile ? { profile } : {}),
            label: `Step ${step.index + 1} ${key.replace("Screenshot", "")} evidence`,
          });
        }
      }
    }
    const result = asRecord(step.result);
    if (!result) continue;
    if (typeof result.path === "string" && typeof result.width === "number" && typeof result.height === "number") {
      await addArtifact(artifacts, result.path, "screenshot", {
        stepIndex: step.index,
        ...(profile ? { profile } : {}),
        label: `Step ${step.index + 1} screenshot`,
      });
      continue;
    }
    for (const [key, role] of [
      ["baseline", "compare-baseline"],
      ["actual", "compare-actual"],
      ["diff", "compare-diff"],
    ] as const) {
      if (typeof result[key] === "string") {
        await addArtifact(artifacts, result[key], role, {
          stepIndex: step.index,
          ...(profile ? { profile } : {}),
          label: `Step ${step.index + 1} ${key}`,
        });
      }
    }
  }
  if (run.failureScreenshot) {
    await addArtifact(artifacts, run.failureScreenshot, "failure-screenshot", {
      ...(profile ? { profile } : {}),
      label: "Failure screenshot",
    });
  }
}

async function addArtifact(
  artifacts: EvidenceArtifact[],
  path: string,
  role: EvidenceArtifactRole,
  extra: Omit<EvidenceArtifact, "path" | "role" | "mimeType" | "bytes"> = {}
): Promise<void> {
  const target = resolve(path);
  const mimeType = mimeTypeForPath(target);
  // 证据产物只接受已知类型；未知扩展名（如 .env、密钥文件）不得进入清单并被复制进 bundle。
  if (mimeType === "application/octet-stream" || !roleAcceptsPath(role, target)) return;
  const info = await stat(target).catch(() => null);
  artifacts.push({
    role,
    path: target,
    mimeType,
    ...(info?.isFile() ? { bytes: info.size } : {}),
    ...extra,
  });
}

function dedupeArtifacts(artifacts: EvidenceArtifact[]): EvidenceArtifact[] {
  const seen = new Set<string>();
  return artifacts.filter((artifact) => {
    const key = `${artifact.role}\0${artifact.path}\0${artifact.stepIndex ?? ""}\0${artifact.profile ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function mimeTypeForPath(path: string): string {
  const extension = extname(path).toLowerCase();
  if (extension === ".png") return "image/png";
  if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
  if (extension === ".webp") return "image/webp";
  if (extension === ".json") return "application/json";
  if (extension === ".jsonl" || extension === ".ndjson") return "application/x-ndjson";
  if (extension === ".html" || extension === ".htm") return "text/html";
  if (extension === ".md" || extension === ".markdown") return "text/markdown";
  return "application/octet-stream";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
