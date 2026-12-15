import { access, constants, mkdir, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { readBoundedFile } from "../core/bounded-file.js";
import { TuiLensError } from "../core/errors.js";
import { pick } from "../core/i18n.js";
import type { Environment, MetricSummary } from "./runner.js";

const name = z.string().min(1);
const latency = z.number().finite().positive();
const schema = z
  .object({
    version: z.literal(1),
    createdAt: name.optional(),
    environment: z
      .object({
        platform: name,
        cols: z.number().int().positive(),
        rows: z.number().int().positive(),
        node: z
          .string()
          .regex(/^v?\d+(?:\.\d+){0,2}(?:-[\w.-]+)?$/u)
          .optional(),
        arch: name.optional(),
        terminalProfile: name.optional(),
        renderer: z.enum(["dom", "webgl", "headless"]).optional(),
      })
      .passthrough(),
    metrics: z.array(
      z
        .object({ phase: name, name, p50: latency, p95: latency, p99: latency })
        .passthrough()
        .refine((m) => m.p50 <= m.p95 && m.p95 <= m.p99, "Expected p50 <= p95 <= p99")
    ),
  })
  .passthrough();

type Baseline = z.infer<typeof schema>;
type Identity = Pick<MetricSummary, "phase" | "name">;
export function metricKey(metric: Identity): string {
  return JSON.stringify([metric.phase, metric.name]);
}

export async function readBaseline(path: string): Promise<Baseline> {
  const file = await readBoundedFile(path, 4 * 1024 * 1024);
  let value: unknown;
  try {
    value = JSON.parse(file.toString("utf8"));
  } catch {
    throw new TuiLensError("INVALID_BASELINE", "性能基线文件不是有效 JSON");
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new TuiLensError("INVALID_BASELINE", "性能基线格式无效", parsed.error.issues);
  return parsed.data;
}

function nodeMajor(version: string): string {
  return version.replace(/^v/u, "").split(".")[0]!;
}

export function matchBaseline(
  baseline: Baseline,
  environment: Environment,
  metrics: MetricSummary[],
  allowMismatch = false
) {
  const previous = baseline.environment;
  const matches =
    (["platform", "cols", "rows", "terminalProfile", "renderer", "arch"] as const).every(
      (field) => previous[field] === undefined || previous[field] === environment[field]
    ) &&
    (previous.node === undefined || nodeMajor(previous.node) === nodeMajor(environment.node));
  if (!matches && !allowMismatch) {
    throw new TuiLensError("PERF_ENVIRONMENT_MISMATCH", "基线环境与当前运行不一致，不能直接比较", {
      baseline: previous,
      current: environment,
      hint: pick(
        "Use a matching environment or explicitly allow cross-environment comparison.",
        "确认环境一致，或显式允许跨环境比较"
      ),
    });
  }
  const index = new Map(baseline.metrics.map((m) => [metricKey(m), m]));
  if (index.size !== baseline.metrics.length) throw new TuiLensError("INVALID_BASELINE", "基线指标重复");
  const current = new Set(metrics.map(metricKey));
  const missing = metrics.filter((m) => !index.has(metricKey(m))).map(({ phase, name }) => ({ phase, name }));
  const extra = baseline.metrics.filter((m) => !current.has(metricKey(m))).map(({ phase, name }) => ({ phase, name }));
  if (!index.size || missing.length || extra.length)
    throw new TuiLensError("INVALID_BASELINE", "基线指标与当前测量不一致", { missing, extra });
  return index;
}

export async function prepareBaselineOutput(path: string): Promise<void> {
  const destination = resolve(path);
  const parent = dirname(destination);
  try {
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const existing = await stat(destination).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (existing && !existing.isFile()) throw new Error("Expected a regular file.");
    await access(existing ? destination : parent, constants.W_OK);
  } catch (error) {
    throw new TuiLensError(
      "INVALID_ARGUMENT",
      "性能基线输出路径不可用",
      { path, reason: error instanceof Error ? error.message : String(error) },
      "Cannot write the performance baseline at this path."
    );
  }
}
