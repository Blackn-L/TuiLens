import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { pick } from "../core/i18n.js";
import { TuiLensError } from "../core/errors.js";
import type { PerfRunResult } from "../perf/runner.js";
import type { ScenarioRunResult } from "../scenario/runner.js";

/**
 * 把场景或性能结果写成 JUnit XML，方便 CI 直接展示每一步。
 * 报告写出失败不应改变命令本身的判定结果，但要报错退出。
 */
export async function writeJunit(path: string, method: string, data: unknown): Promise<void> {
  const { renderJunit, failureOf } = await import("../testing/junit.js");
  const { mkdir, writeFile } = await import("node:fs/promises");
  const { dirname, resolve } = await import("node:path");
  const suites: Parameters<typeof renderJunit>[0] = [];
  if (method === "scenario") {
    const result = data as {
      pass: boolean;
      matrix?: boolean;
      runs?: unknown[];
      terminalProfile?: string;
      steps: { index: number; type: string; name?: string; elapsedMs: number; error?: unknown }[];
    };
    const appendScenario = (run: typeof result, suffix = ""): void => {
      suites.push({
        name: `tuilens-scenario${suffix}`,
        cases: run.steps.map((step) => ({
          name: `${step.index + 1}. ${step.type}${step.name ? ` (${step.name})` : ""}`,
          className: "scenario",
          timeMs: step.elapsedMs,
          ...(step.error ? { failure: failureOf(step.error) } : {}),
        })),
      });
    };
    if (result.matrix === true && Array.isArray(result.runs)) {
      for (const [index, item] of result.runs.entries()) {
        const run = item as typeof result;
        appendScenario(run, `:${run.terminalProfile ?? index + 1}`);
      }
    } else appendScenario(result);
  } else if (method === "perf") {
    const result = data as {
      pass: boolean;
      matrix?: boolean;
      runs?: unknown[];
      profile?: string;
      error?: unknown;
      metrics: { phase: string; name: string; elapsedMs: { p50: number; p95: number; count: number } }[];
      regressions: string[];
      errors: { round: number; error: unknown }[];
    };
    const appendPerf = (run: typeof result, suffix = ""): void => {
      suites.push({
        name: `tuilens-perf${suffix}`,
        cases:
          run.error !== undefined
            ? [
                {
                  name: `profile ${run.profile ?? suffix}`,
                  className: "perf",
                  timeMs: 0,
                  failure: failureOf(run.error),
                },
              ]
            : [
                ...run.metrics.map((metric) => ({
                  name: `${metric.phase}/${metric.name} p50=${metric.elapsedMs.p50}ms`,
                  className: "perf",
                  timeMs: metric.elapsedMs.p50,
                  output: `samples=${metric.elapsedMs.count} p50=${metric.elapsedMs.p50}ms p95=${metric.elapsedMs.p95}ms`,
                })),
                ...run.errors.map((item) => ({
                  name: `round ${item.round}`,
                  className: "perf",
                  timeMs: 0,
                  failure: failureOf(item.error),
                })),
                ...run.regressions.map((text) => ({
                  name: `regression: ${text}`,
                  className: "perf",
                  timeMs: 0,
                  failure: { message: text, type: "PerfRegression" },
                })),
              ],
      });
    };
    if (result.matrix === true && Array.isArray(result.runs)) {
      for (const [index, item] of result.runs.entries()) {
        const run = item as typeof result & { environment?: { terminalProfile?: string } };
        appendPerf(run, `:${run.profile ?? run.environment?.terminalProfile ?? index + 1}`);
      }
    } else appendPerf(result);
  } else {
    return;
  }
  const target = resolve(path);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await writeFile(target, renderJunit(suites), { mode: 0o644 });
  process.stderr.write(`${pick("JUnit report written to", "JUnit 报告已写入")} ${target}\n`);
}

export async function writeHtml(path: string, method: "scenario" | "perf", data: unknown): Promise<void> {
  const { renderPerfHtmlReport, renderScenarioHtmlReport, writeHtmlReport } = await import(
    "../reporting/html-report.js"
  );
  const report =
    method === "scenario"
      ? await renderScenarioHtmlReport(data as ScenarioRunResult)
      : await renderPerfHtmlReport(data as PerfRunResult);
  await writeHtmlReport(path, report);
  process.stderr.write(`${pick("HTML report written to", "HTML 报告已写入")} ${resolve(path)}\n`);
}

export async function runReport(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      out: { type: "string" },
    },
  });
  const input = positionals[0];
  const output = values.out;
  if (!input) {
    throw new TuiLensError(
      "INVALID_ARGUMENT",
      "report 需要输入 JSON 或录制 JSONL",
      undefined,
      "report requires a JSON result or JSONL recording."
    );
  }
  if (!output) {
    throw new TuiLensError(
      "INVALID_ARGUMENT",
      "report 需要 --out <report.html>",
      undefined,
      "report requires --out <report.html>."
    );
  }
  const { renderEvidenceFileHtmlReport, writeHtmlReport } = await import("../reporting/html-report.js");
  const { assertDistinctFiles } = await import("../core/file-identity.js");
  await assertDistinctFiles(input, output);
  const report = await renderEvidenceFileHtmlReport(input);
  await writeHtmlReport(output, report);
  process.stdout.write(
    JSON.stringify({
      ok: true,
      data: {
        path: resolve(output),
        kind: report.manifest.kind,
        inlineImages: report.inlineImages,
        inlineImageBytes: report.inlineImageBytes,
      },
    }) + "\n"
  );
}
