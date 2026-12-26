import type { z } from "zod";
import type { methodSchemas } from "../core/protocol.js";
import { recordedInput } from "./input.js";
import { checkExport, stageExport } from "./output.js";
import { assertDistinctFiles } from "../core/file-identity.js";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { PNG } from "pngjs";
import { DEFAULT_TERMINAL_THEME } from "../engine/theme.js";
import { createBrowserEngine, selectVisualRenderer } from "../engine/browser-engine.js";
import { readBoundedFile } from "../core/bounded-file.js";
import { TuiLensError } from "../core/errors.js";
import { sliceUtf16 } from "../core/graphemes.js";
import type { BrowserEngineOptions, EngineFactory, InputAction, TerminalEngine } from "../core/types.js";
import { parseRecordingJsonl, type ParsedRecordingEvent, type ParsedRecordingHeader } from "./parser.js";

const require = createRequire(import.meta.url);
const MAX_CAST_DATA_CHARS = 1024 * 1024;
/** 默认帧数上限，防止磁盘打满。 */
export const MAX_EXPORT_FRAMES = 300;
/** GIF 字节预算最大值；与协议层校验保持一致。 */
export const MAX_GIF_BYTES = 16 * 1024 * 1024;
/** 与录制/回放时间轴一致，避免超大 toMs 让固定间隔采样退化为死循环。 */
const MAX_EXPORT_RANGE_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_GIF_EVERY_MS = 50;
const MAX_GIF_EVERY_MS = 3_600_000;
const MIN_GIF_FRAME_MS = 20;
const MAX_GIF_FRAME_MS = 5000;
const MIN_GIF_IDLE_MS = 50;
const MAX_GIF_IDLE_MS = 30_000;
const MIN_GIF_END_HOLD_MS = 0;
const MAX_GIF_END_HOLD_MS = 30_000;
const DEFAULT_GIF_MIN_FRAME_MS = 80;
const DEFAULT_GIF_MAX_IDLE_MS = 1500;
const DEFAULT_GIF_END_HOLD_MS = 1000;
const DEFAULT_GIF_MAX_FRAMES = 200;
const MIN_GIF_MAX_BYTES = 4096;
const MAX_GIF_LOOP = 65_535;

export interface ExportRangeOptions {
  /** 起始时间（毫秒，含，0–604800000）；与 fromMarker 互斥。 */
  fromMs?: number;
  /** 结束时间（毫秒，含，0–604800000）；与 toMarker 互斥。 */
  toMs?: number;
  /** 按 marker 的 name 或 label 定位起点（含）。 */
  fromMarker?: string;
  /** 按 marker 的 name 或 label 定位终点（含），只接受不早于起点的 marker。 */
  toMarker?: string;
}

export interface CastExportOptions {
  /** 默认 true；将 input 事件映射为 "m" 标记。 */
  includeInputMarkers?: boolean;
  /** 默认 false；显式开启后才输出 text/paste/raw 的单行预览。 */
  includeInputText?: boolean;
  /** 自定义标题；默认使用录制文件名。 */
  title?: string;
  signal?: AbortSignal;
}

export interface FramesExportOptions extends ExportRangeOptions {
  /** 固定间隔截帧，最小 100 ms。 */
  everyMs?: number;
  /** 按 marker 时间点截帧。 */
  atMarkers?: boolean;
  /** 默认 300。 */
  maxFrames?: number;
  /** 可选引擎工厂；测试或自定义渲染使用，缺省启动内置浏览器引擎。 */
  engineFactory?: EngineFactory;
  signal?: AbortSignal;
  onProgress?: (current: number, total: number) => void;
}

export interface GifExportOptions extends ExportRangeOptions {
  /** 固定间隔采帧，最小 50 ms；缺省时按画面变化采样。 */
  everyMs?: number;
  /** 仅在 marker 时刻采帧；与 everyMs 可组合。 */
  atMarkers?: boolean;
  /** 变化驱动模式下合并密集事件的窗口，默认 80 ms，范围 20–5000。 */
  minFrameMs?: number;
  /** 相邻帧真实间隔的上限，默认 1500 ms，范围 50–30000；超出部分被压缩。 */
  maxIdleMs?: number;
  /** 最后一帧停留时长，默认 1000 ms，范围 0–30000；低于 20 ms 时按 GIF 最小延迟 20 ms 输出。 */
  endHoldMs?: number;
  /** 默认 200，硬上限 300。 */
  maxFrames?: number;
  /** 默认 16 MiB，范围 4096 字节–16 MiB。 */
  maxBytes?: number;
  /** 默认保留超预算的首帧并标记 truncated。开启后直接报错，不写出超限文件。 */
  strictMaxBytes?: boolean;
  /** 0 无限循环（默认）；-1 不写入循环扩展；正整数表示重复次数。 */
  loop?: number;
  /** 默认 false；开启后在每次点击时刻的帧上叠加点击落点标记。 */
  showClicks?: boolean;
  /** 可选引擎工厂；测试或自定义渲染使用，缺省启动内置浏览器引擎。 */
  engineFactory?: EngineFactory;
  signal?: AbortSignal;
  onProgress?: (current: number, total: number) => void;
}

export interface CastExportResult {
  path: string;
  events: number;
  markers: number;
  redacted: number;
}

export interface FramesExportResult {
  outputDir: string;
  frames: { index: number; atMs: number; file: string; marker?: string; markers?: string[] }[];
  manifestPath: string;
  /** 实际使用的可视化渲染器（取关闭引擎前的 engine.renderer；自定义引擎未回报时省略）。 */
  renderer?: "dom" | "webgl";
  /** 实际导出的区间起点（毫秒，含）。 */
  startMs: number;
  /** 实际导出的区间终点（毫秒，含）。 */
  endMs: number;
  /** 是否因 maxFrames 上限而少导出了帧；与源录制是否截断无关。 */
  truncated: boolean;
  /** 源录制文件自身是否被标记为 truncated。 */
  sourceTruncated: boolean;
}

export interface GifExportResult {
  path: string;
  width: number;
  height: number;
  /** 去重和截断后实际写入 GIF 的帧数。 */
  frames: number;
  /** GIF 实际播放时长，含停顿压缩和尾帧停留。 */
  durationMs: number;
  bytes: number;
  /** 实际使用的可视化渲染器（取关闭引擎前的 engine.renderer；自定义引擎未回报时省略）。 */
  renderer?: "dom" | "webgl";
  startMs: number;
  endMs: number;
  /** 是否因 maxFrames 采样上限或 maxBytes 字节上限触发（含最终帧编码后）。 */
  truncated: boolean;
  /** 源录制文件自身是否被标记为 truncated。 */
  sourceTruncated: boolean;
}

/** 仅回报真实的内置渲染后端；旧自定义引擎可能缺省或返回其它值，此时字段省略。 */
function actualExportRenderer(engine: TerminalEngine): "dom" | "webgl" | undefined {
  return engine.renderer === "dom" || engine.renderer === "webgl" ? engine.renderer : undefined;
}

type ParsedEvent = ParsedRecordingEvent;

function parseRecordingFile(text: string) {
  // 崩溃或强杀可能让录制停在缺少 end 的位置；导出仍需尽量产出可用证据，并标记 sourceTruncated。
  // end 之后若还有记录仍按损坏输入拒绝（与 replay/report 一致）；只有头部、既无事件又无 end 的
  // 文件无法产出任何证据，保持与旧行为一致按不完整录制拒绝。
  const parsed = parseRecordingJsonl(text, { allowMissingEnd: true, allowLegacyExitCode: true });
  if (!parsed.complete && parsed.events.length === 0) {
    throw new TuiLensError("INCOMPLETE_RECORDING", "录制未包含结尾");
  }
  return parsed;
}
type MarkerEvent = Extract<ParsedEvent, { type: "marker" }>;

function markerEvents(events: ParsedEvent[]): MarkerEvent[] {
  return events.filter((event): event is MarkerEvent => event.type === "marker");
}

function isRenderEvent(event: ParsedEvent): boolean {
  return event.type === "output" || event.type === "resize" || event.type === "marker";
}

// "mouseUp" 只为让 Extract 选中 mouseDown | mouseUp 这个联合成员；是否叠画由 isClickEvent 决定。
type ClickAction = Extract<InputAction, { type: "click" }> | Extract<InputAction, { type: "mouseDown" | "mouseUp" }>;
type ClickEvent = { type: "input"; action: ClickAction; atMs: number };

/** 点击落点：click（按下并松开）与 mouseDown（独立按下）；坐标必须是非负字符格整数。 */
function isClickEvent(event: ParsedEvent): event is ClickEvent {
  if (event.type !== "input") return false;
  const action = event.action as { type?: unknown; x?: unknown; y?: unknown } | null | undefined;
  if (!action || (action.type !== "click" && action.type !== "mouseDown")) return false;
  const { x, y } = action;
  return (
    typeof x === "number" && typeof y === "number" && Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0
  );
}

function assertRangeMs(value: number | undefined, field: "fromMs" | "toMs"): void {
  if (value === undefined) return;
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_EXPORT_RANGE_MS) {
    throw new TuiLensError(
      "INVALID_ARGUMENT",
      `${field} 须为 0–${MAX_EXPORT_RANGE_MS} 的整数毫秒`,
      undefined,
      `${field} must be an integer between 0 and ${MAX_EXPORT_RANGE_MS} milliseconds.`
    );
  }
}

function assertMarkerQuery(value: string | undefined, field: "fromMarker" | "toMarker"): void {
  if (value !== undefined && value.length === 0) {
    throw new TuiLensError("INVALID_ARGUMENT", `${field} 不能为空`, undefined, `${field} must not be empty.`);
  }
}

/**
 * 解析导出区间。fromMs/toMs 与 marker 查找互斥；起点必须能从 0 预热重放，
 * 因此这里只返回时间窗口，不裁剪事件数组。
 */
export function resolveExportWindow(
  events: ParsedEvent[],
  options: ExportRangeOptions = {},
  durationMs = events.at(-1)?.atMs ?? 0
): { startMs: number; endMs: number } {
  assertRangeMs(options.fromMs, "fromMs");
  assertRangeMs(options.toMs, "toMs");
  assertMarkerQuery(options.fromMarker, "fromMarker");
  assertMarkerQuery(options.toMarker, "toMarker");
  if (options.fromMs !== undefined && options.fromMarker !== undefined) {
    throw new TuiLensError(
      "INVALID_ARGUMENT",
      "fromMs 与 fromMarker 不能同时指定",
      undefined,
      "fromMs and fromMarker are mutually exclusive."
    );
  }
  if (options.toMs !== undefined && options.toMarker !== undefined) {
    throw new TuiLensError(
      "INVALID_ARGUMENT",
      "toMs 与 toMarker 不能同时指定",
      undefined,
      "toMs and toMarker are mutually exclusive."
    );
  }
  const markers = markerEvents(events);
  const resolveMarker = (query: string, anchorMs?: number): number => {
    const match = markers.find(
      (event) => (event.name === query || event.label === query) && (anchorMs === undefined || event.atMs >= anchorMs)
    );
    if (match) return match.atMs;
    const available = [...new Set(markers.map((event) => event.name))].slice(0, 10);
    const suffixZh = available.length ? `可用 marker：${available.join("、")}` : "录制中没有 marker";
    const suffixEn = available.length ? `available markers: ${available.join(", ")}` : "the recording has no markers";
    throw new TuiLensError(
      "INVALID_ARGUMENT",
      `未找到 marker "${query}"（${suffixZh}）`,
      { query, available },
      `Marker "${query}" was not found; ${suffixEn}.`
    );
  };
  const startMs = options.fromMarker !== undefined ? resolveMarker(options.fromMarker) : (options.fromMs ?? 0);
  // 解析器默认不把 end 放入事件数组，最后一次输出之后仍可能有一段静止画面。
  const endMs =
    options.toMarker !== undefined ? resolveMarker(options.toMarker, startMs) : (options.toMs ?? durationMs);
  if (startMs > endMs) {
    throw new TuiLensError(
      "INVALID_ARGUMENT",
      "起始时间不能晚于结束时间",
      { startMs, endMs },
      "The start time must not be later than the end time."
    );
  }
  return { startMs, endMs };
}

async function createExportEngine(
  header: ParsedRecordingHeader,
  engineFactory?: EngineFactory
): Promise<TerminalEngine> {
  // 录制时的 headless 无法截图，导出帧需要可视化层：显式 dom 的录制保持 DOM，
  // headless/webgl 或缺失时优先 WebGL；WebGL 不可用由引擎回退 DOM。
  const recorded =
    header.renderer === "dom" || header.renderer === "webgl" || header.renderer === "headless"
      ? header.renderer
      : undefined;
  const options: BrowserEngineOptions = {
    cols: header.cols,
    rows: header.rows,
    onData: () => {},
    ...(header.profile ? { profile: header.profile as never } : {}),
    renderer: selectVisualRenderer(recorded),
  };
  return engineFactory ? engineFactory(options) : createBrowserEngine(options);
}

/** 剥离 ANSI 控制序列并折叠为单行；用于 --include-input-text 的受控预览。 */
export function previewText(text: string, max = 80): string {
  const stripped = text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/gu, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/gu, "");
  const single = stripped.replace(/[\r\n\t]+/gu, " ").trim();
  return single.length <= max ? single : `${sliceUtf16(single, 0, max - 1)}…`;
}

function inputMarkerLabel(value: InputAction, includeInputText: boolean): string {
  const action = recordedInput(value, includeInputText);
  if (!action) return "input";
  switch (action.type) {
    case "text":
    case "paste":
    case "raw": {
      const content = action.type === "raw" ? action.data : action.text;
      return action.type + " " + (includeInputText ? JSON.stringify(previewText(content)) : content);
    }
    case "key":
      return `key ${action.key}`;
    case "click":
      return `click (${action.x},${action.y})`;
    case "move":
      return `move (${action.x},${action.y})`;
    case "mouseDown":
    case "mouseUp":
      return `${action.type} (${action.x},${action.y})`;
    case "drag":
      return `drag (${action.from.x},${action.from.y})->(${action.to.x},${action.to.y})`;
    case "scroll":
      return "to" in action
        ? `scroll (${action.x},${action.y}) to ${action.to}`
        : `scroll (${action.x},${action.y}) ${action.direction} ${action.amount ?? 1}`;
  }
}

/**
 * 导出 asciicast v2 (.cast)。默认对 text/paste/raw 只输出长度摘要；
 * 仅在 includeInputText 显式开启时输出剥离控制字符、截断至 80 字符的单行预览。
 */
export async function exportRecordingToCast(
  recordingPath: string,
  outputPath: string,
  options: CastExportOptions = {}
): Promise<CastExportResult> {
  const source = resolve(recordingPath);
  const target = resolve(outputPath);
  checkExport(options.signal);
  await assertDistinctFiles(source, target);
  const text = (await readBoundedFile(source, 64 * 1024 * 1024)).toString("utf8");
  const { header, events, truncated } = parseRecordingFile(text);
  const includeInputMarkers = options.includeInputMarkers ?? true;
  const includeInputText = options.includeInputText === true;
  const startedAt = header.startedAt;
  const timestamp = startedAt ? Math.floor(Date.parse(startedAt) / 1000) : undefined;
  const headerLine = {
    version: 2,
    width: header.cols,
    height: header.rows,
    ...(Number.isFinite(timestamp) ? { timestamp } : {}),
    ...(options.title ? { title: options.title } : {}),
    theme: {
      fg: DEFAULT_TERMINAL_THEME.foreground,
      bg: DEFAULT_TERMINAL_THEME.background,
      palette: DEFAULT_TERMINAL_THEME.palette.join(":"),
    },
  };
  const lines: string[] = [JSON.stringify(headerLine)];
  let markers = 0;
  let redacted = 0;
  for (const event of events) {
    if (event.type === "output") {
      // 单条 output 事件过大时按 1 MiB 分块，避免外部播放器一次性分配过大的字符串。
      let offset = 0;
      do {
        const chunk = sliceUtf16(event.data, offset, offset + MAX_CAST_DATA_CHARS);
        lines.push(JSON.stringify([Number((event.atMs / 1000).toFixed(6)), "o", chunk]));
        offset += chunk.length;
      } while (offset < event.data.length);
    } else if (event.type === "resize") {
      lines.push(JSON.stringify([Number((event.atMs / 1000).toFixed(6)), "r", `${event.cols}x${event.rows}`]));
    } else if (event.type === "marker") {
      markers += 1;
      lines.push(JSON.stringify([Number((event.atMs / 1000).toFixed(6)), "m", event.label ?? event.name]));
    } else if (event.type === "input" && includeInputMarkers) {
      const action = event.action;
      if (!includeInputText && (action.type === "text" || action.type === "paste" || action.type === "raw")) {
        redacted += 1;
      }
      lines.push(
        JSON.stringify([Number((event.atMs / 1000).toFixed(6)), "m", inputMarkerLabel(action, includeInputText)])
      );
    }
  }
  await stageExport(dirname(target), options.signal, (save) => save(basename(target), lines.join("\n") + "\n"));
  return { path: target, events: lines.length - 1, markers, redacted };
}

/** 单引擎、单遍顺序重放并按时间点截帧；完成全部截图后再发布帧与清单。 */
export async function exportRecordingFrames(
  recordingPath: string,
  outputDir: string,
  options: FramesExportOptions = {}
): Promise<FramesExportResult> {
  const source = resolve(recordingPath);
  const target = resolve(outputDir);
  checkExport(options.signal);
  await assertDistinctFiles(source, target);
  const text = (await readBoundedFile(source, 64 * 1024 * 1024)).toString("utf8");
  const { header, events, truncated, durationMs } = parseRecordingFile(text);
  const maxFrames = options.maxFrames ?? MAX_EXPORT_FRAMES;
  if (!Number.isInteger(maxFrames) || maxFrames < 1 || maxFrames > MAX_EXPORT_FRAMES) {
    throw new TuiLensError("INVALID_ARGUMENT", `maxFrames 须为 1–${MAX_EXPORT_FRAMES} 的整数`);
  }
  const everyMs = options.everyMs;
  if (everyMs !== undefined && (!Number.isInteger(everyMs) || everyMs < 100)) {
    throw new TuiLensError("INVALID_ARGUMENT", "everyMs 须为不小于 100 的整数");
  }
  if (!everyMs && !options.atMarkers) {
    throw new TuiLensError("INVALID_ARGUMENT", "frames 导出需要 everyMs 或 atMarkers");
  }
  const { startMs, endMs } = resolveExportWindow(events, options, durationMs);
  const markerTimes = markerEvents(events)
    .filter((event) => event.atMs >= startMs && event.atMs <= endMs)
    .map((event) => ({ atMs: event.atMs, name: event.label ?? event.name }));
  const times = new Map<number, string[]>();
  if (options.atMarkers) {
    for (const marker of markerTimes) {
      const list = times.get(marker.atMs) ?? [];
      list.push(marker.name);
      times.set(marker.atMs, list);
    }
  }
  if (everyMs) {
    // 只需比上限多生成一个采样点即可判定 truncated，避免超大区间的固定间隔采样耗尽内存。
    let generated = 0;
    for (let atMs = startMs; atMs <= endMs; atMs += everyMs) {
      if (generated >= maxFrames + 1) break;
      if (!times.has(atMs)) times.set(atMs, []);
      generated += 1;
    }
  }
  const selected = [...times.entries()].sort((left, right) => left[0] - right[0]).slice(0, maxFrames);
  const fileName = (index: number) => "frame-" + String(index + 1).padStart(4, "0") + ".png";
  const manifestPath = join(target, "frames.json");
  await assertDistinctFiles(source, manifestPath);
  for (const index of selected.keys()) {
    checkExport(options.signal);
    await assertDistinctFiles(source, join(target, fileName(index)));
  }
  return stageExport(target, options.signal, async (save) => {
    const frames: FramesExportResult["frames"] = [];
    let renderer: "dom" | "webgl" | undefined;
    const engine = await createExportEngine(header, options.engineFactory);
    try {
      let cursor = 0;
      for (const [index, [atMs, markers]] of selected.entries()) {
        checkExport(options.signal);
        // 先把 atMs 之前的全部事件顺序喂入引擎，再截当前帧；事件只被消费一次。
        while (cursor < events.length && events[cursor]!.atMs <= atMs) {
          const event = events[cursor]!;
          if (event.type === "output") await engine.write(event.data);
          else if (event.type === "resize") await engine.resize(event.cols, event.rows);
          checkExport(options.signal);
          cursor += 1;
        }
        const capture = await engine.screenshot();
        checkExport(options.signal);
        const file = fileName(index);
        await save(file, capture.png);
        frames.push({
          index,
          atMs,
          file,
          ...(markers.length ? { marker: markers[0], markers } : {}),
        });
        options.onProgress?.(index + 1, selected.length);
        checkExport(options.signal);
      }
    } finally {
      // 在 close 之前读取实际后端：WebGL 上下文丢失回退后这里得到的是 dom。
      renderer = actualExportRenderer(engine);
      await engine.close();
    }
    const truncatedByLimit = selected.length < times.size;
    await save(
      "frames.json",
      JSON.stringify(
        {
          version: 1,
          source: source,
          cols: header.cols,
          rows: header.rows,
          startedAt: header.startedAt,
          everyMs: everyMs ?? null,
          atMarkers: options.atMarkers === true,
          ...(renderer ? { renderer } : {}),
          startMs,
          endMs,
          truncated: truncatedByLimit,
          sourceTruncated: truncated,
          frames,
        },
        null,
        2
      )
    );
    return {
      outputDir: target,
      frames,
      manifestPath,
      ...(renderer ? { renderer } : {}),
      startMs,
      endMs,
      truncated: truncatedByLimit,
      sourceTruncated: truncated,
    };
  });
}

type GifencModule = typeof import("gifenc");

function loadGifenc(): GifencModule {
  return require("gifenc") as GifencModule;
}

function integerOption(value: number | undefined, fallback: number, min: number, max: number, field: string): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < min || resolved > max) {
    throw new TuiLensError(
      "INVALID_ARGUMENT",
      `${field} 须为 ${min}–${max} 的整数`,
      { field, min, max },
      `${field} must be an integer between ${min} and ${max}.`
    );
  }
  return resolved;
}

function themeBackgroundRgb(): [number, number, number] {
  const hex = DEFAULT_TERMINAL_THEME.background;
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ];
}

function samePixels(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  // Buffer.from(arrayBuffer, ...) is a zero-copy view; compare runs natively.
  return (
    Buffer.compare(
      Buffer.from(left.buffer, left.byteOffset, left.byteLength),
      Buffer.from(right.buffer, right.byteOffset, right.byteLength)
    ) === 0
  );
}

interface Rgb {
  r: number;
  g: number;
  b: number;
}

/** 与 clickText 的 annotateTargetArtifact 同一套高亮色：蓝色目标框与琥珀色落点。 */
const CLICK_RING: Rgb = { r: 37, g: 99, b: 235 };
const CLICK_CROSS: Rgb = { r: 255, g: 193, b: 7 };

function blendPixel(
  pixels: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
  color: Rgb,
  alpha: number
): boolean {
  if (x < 0 || y < 0 || x >= width || y >= height) return false;
  const offset = (y * width + x) * 4;
  pixels[offset] = Math.round(pixels[offset]! * (1 - alpha) + color.r * alpha);
  pixels[offset + 1] = Math.round(pixels[offset + 1]! * (1 - alpha) + color.g * alpha);
  pixels[offset + 2] = Math.round(pixels[offset + 2]! * (1 - alpha) + color.b * alpha);
  return true;
}

/**
 * 在点击落点绘制双层圆环（外环蓝色、内环琥珀色）与中心十字；
 * 按本帧截图尺寸与实时终端尺寸换算字符格中心，resize 后仍与字符格对齐。
 * 落点不在当前终端网格内（负坐标、x === cols、点击后同毫秒缩小 resize）时不绘制，
 * 避免圆环从画面边缘渗入残缺弧线。返回这一帧是否真的带有可见标记：
 * 逐像素判断是否至少有一个标记像素落在固定画布内，包围盒相交但圆环与十字都落在裁剪区时不算，
 * 否则会留下一个看不出标记的重复帧。
 */
function drawClickMarker(
  pixels: Uint8Array,
  width: number,
  height: number,
  cols: number,
  rows: number,
  cellX: number,
  cellY: number,
  canvasWidth: number,
  canvasHeight: number
): boolean {
  if (cols <= 0 || rows <= 0 || cellX < 0 || cellY < 0 || cellX >= cols || cellY >= rows) return false;
  const cellWidth = width / cols;
  const cellHeight = height / rows;
  const cx = (cellX + 0.5) * cellWidth;
  const cy = (cellY + 0.5) * cellHeight;
  const unit = Math.min(cellWidth, cellHeight);
  const outer = Math.max(6, unit * 0.9);
  const band = Math.max(2, Math.round(outer * 0.22));
  const inner = outer - band * 2;
  const left = Math.max(0, Math.floor(cx - outer));
  const right = Math.min(width - 1, Math.ceil(cx + outer));
  const top = Math.max(0, Math.floor(cy - outer));
  const bottom = Math.min(height - 1, Math.ceil(cy + outer));
  let visible = false;
  for (let y = top; y <= bottom; y += 1) {
    for (let x = left; x <= right; x += 1) {
      const distance = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      if (distance > outer) continue;
      const ring = distance > inner + band;
      if (!ring && distance <= inner) continue;
      if (blendPixel(pixels, width, height, x, y, ring ? CLICK_RING : CLICK_CROSS, ring ? 0.85 : 0.95)) {
        if (x < canvasWidth && y < canvasHeight) visible = true;
      }
    }
  }
  // 中心十字：覆盖落点周围，绘制在圆环之上。
  const px = Math.floor(cx);
  const py = Math.floor(cy);
  const arm = Math.max(3, Math.round(unit * 0.6));
  for (let x = px - arm; x <= px + arm; x += 1) {
    if (blendPixel(pixels, width, height, x, py, CLICK_CROSS, 0.95) && x < canvasWidth && py < canvasHeight) {
      visible = true;
    }
  }
  for (let y = py - arm; y <= py + arm; y += 1) {
    if (blendPixel(pixels, width, height, px, y, CLICK_CROSS, 0.95) && px < canvasWidth && y < canvasHeight) {
      visible = true;
    }
  }
  return visible;
}

/** resize 后把新帧左上角对齐到首帧画布，超出部分裁剪，空白填默认终端背景。 */
function fitToCanvas(
  source: Uint8Array,
  sourceWidth: number,
  sourceHeight: number,
  canvasWidth: number,
  canvasHeight: number,
  background: readonly [number, number, number]
): Uint8Array {
  const output = new Uint8Array(canvasWidth * canvasHeight * 4);
  // 用 Uint32Array.fill 一次性填充背景色（通过小缓冲区读取宿主字节序，跨端安全且比逐字节快约 10x）。
  const bgPixel = new Uint8Array([background[0], background[1], background[2], 255]);
  new Uint32Array(output.buffer).fill(new Uint32Array(bgPixel.buffer)[0]!);
  const copyWidth = Math.min(sourceWidth, canvasWidth) * 4;
  const copyHeight = Math.min(sourceHeight, canvasHeight);
  const sourceStride = sourceWidth * 4;
  const targetStride = canvasWidth * 4;
  for (let row = 0; row < copyHeight; row += 1) {
    const start = row * sourceStride;
    output.set(source.subarray(start, start + copyWidth), row * targetStride);
  }
  return output;
}

/**
 * 变化驱动采样：起点与区间内所有 output/resize/marker 时间戳都参与，
 * 连续落在一个 minFrameMs 窗口内的事件只保留窗口末尾，避免半帧刷屏。
 * showClicks 开启时，区间内每个点击时刻都固定成帧，不会被窗口合并掉。
 */
function collectGifSampleTimes(
  events: ParsedEvent[],
  startMs: number,
  endMs: number,
  everyMs: number | undefined,
  atMarkers: boolean,
  minFrameMs: number,
  maxFrames: number,
  showClicks: boolean
): number[] {
  const clickTimes = showClicks
    ? events
        .filter(isClickEvent)
        .filter((event) => event.atMs >= startMs && event.atMs <= endMs)
        .map((event) => event.atMs)
    : [];
  if (everyMs !== undefined || atMarkers) {
    const times = new Set<number>();
    if (everyMs !== undefined) {
      // 上限之外多生成一个即可让调用方判定截断，防止超长区间生成过量采样点。
      let generated = 0;
      for (let atMs = startMs; atMs <= endMs; atMs += everyMs) {
        if (generated >= maxFrames + 1) break;
        times.add(atMs);
        generated += 1;
      }
    }
    if (atMarkers) {
      for (const marker of markerEvents(events)) {
        if (marker.atMs >= startMs && marker.atMs <= endMs) times.add(marker.atMs);
      }
    }
    for (const atMs of clickTimes) times.add(atMs);
    return [...times].sort((left, right) => left - right);
  }
  const forced = new Set(clickTimes);
  const candidates = new Set<number>([startMs]);
  for (const event of events) {
    if (isRenderEvent(event) && event.atMs >= startMs && event.atMs <= endMs) candidates.add(event.atMs);
  }
  // 点击不是渲染事件，必须显式加入候选，否则永远进不了强制成帧的分支。
  for (const atMs of clickTimes) candidates.add(atMs);
  const sorted = [...candidates].sort((left, right) => left - right);
  const times: number[] = [];
  let windowStart: number | undefined;
  let windowEnd = 0;
  for (const atMs of sorted) {
    if (forced.has(atMs)) {
      // 点击时刻独立成帧：先冲掉此前的窗口，再固定采样，保证每次点击都有一帧落在点击时刻。
      if (windowStart !== undefined) times.push(windowEnd);
      times.push(atMs);
      windowStart = undefined;
      continue;
    }
    if (windowStart === undefined) {
      windowStart = atMs;
      windowEnd = atMs;
      continue;
    }
    if (atMs - windowStart < minFrameMs) {
      windowEnd = atMs;
      continue;
    }
    times.push(windowEnd);
    windowStart = atMs;
    windowEnd = atMs;
  }
  if (windowStart !== undefined) times.push(windowEnd);
  const last = times.at(-1);
  if (last !== undefined && last < endMs) {
    const hasTail = events.some((event) => isRenderEvent(event) && event.atMs > last && event.atMs <= endMs);
    if (hasTail) times.push(endMs);
  }
  return times;
}

/**
 * 单引擎、单遍顺序导出 GIF。起点大于 0 时仍从 t=0 预热全部事件，
 * 以还原文字、alternate screen、调色板和已放置的 Kitty/SIXEL/iTerm2 图片。
 */
export async function exportRecordingToGif(
  recordingPath: string,
  outputPath: string,
  options: GifExportOptions = {}
): Promise<GifExportResult> {
  const source = resolve(recordingPath);
  const target = resolve(outputPath);
  checkExport(options.signal);
  await assertDistinctFiles(source, target);
  const everyMs = options.everyMs;
  if (
    everyMs !== undefined &&
    (!Number.isInteger(everyMs) || everyMs < MIN_GIF_EVERY_MS || everyMs > MAX_GIF_EVERY_MS)
  ) {
    throw new TuiLensError(
      "INVALID_ARGUMENT",
      `everyMs 须为 ${MIN_GIF_EVERY_MS}–${MAX_GIF_EVERY_MS} 的整数`,
      { field: "everyMs", min: MIN_GIF_EVERY_MS, max: MAX_GIF_EVERY_MS },
      `everyMs must be an integer between ${MIN_GIF_EVERY_MS} and ${MAX_GIF_EVERY_MS}.`
    );
  }
  const minFrameMs = integerOption(
    options.minFrameMs,
    DEFAULT_GIF_MIN_FRAME_MS,
    MIN_GIF_FRAME_MS,
    MAX_GIF_FRAME_MS,
    "minFrameMs"
  );
  const maxIdleMs = integerOption(
    options.maxIdleMs,
    DEFAULT_GIF_MAX_IDLE_MS,
    MIN_GIF_IDLE_MS,
    MAX_GIF_IDLE_MS,
    "maxIdleMs"
  );
  const endHoldMs = integerOption(
    options.endHoldMs,
    DEFAULT_GIF_END_HOLD_MS,
    MIN_GIF_END_HOLD_MS,
    MAX_GIF_END_HOLD_MS,
    "endHoldMs"
  );
  const maxFrames = integerOption(options.maxFrames, DEFAULT_GIF_MAX_FRAMES, 1, MAX_EXPORT_FRAMES, "maxFrames");
  const maxBytes = integerOption(options.maxBytes, MAX_GIF_BYTES, MIN_GIF_MAX_BYTES, MAX_GIF_BYTES, "maxBytes");
  const loop = integerOption(options.loop, 0, -1, MAX_GIF_LOOP, "loop");
  const text = (await readBoundedFile(source, 64 * 1024 * 1024)).toString("utf8");
  const { header, events, truncated, durationMs: sourceDurationMs } = parseRecordingFile(text);
  const { startMs, endMs } = resolveExportWindow(events, options, sourceDurationMs);
  const showClicks = options.showClicks === true;
  // 只叠画窗口内的点击；窗口之前的点击发生在导出区间之外，不属于任何一帧。
  const clicks = showClicks
    ? events.filter(isClickEvent).filter((event) => event.atMs >= startMs && event.atMs <= endMs)
    : [];
  const sampleTimes = collectGifSampleTimes(
    events,
    startMs,
    endMs,
    everyMs,
    options.atMarkers === true,
    minFrameMs,
    maxFrames,
    showClicks
  );
  if (sampleTimes.length === 0) {
    throw new TuiLensError(
      "INVALID_ARGUMENT",
      "导出区间内没有可用于 GIF 的帧",
      { startMs, endMs },
      "The export window contains no frames for GIF output."
    );
  }
  const truncatedByFrames = sampleTimes.length > maxFrames;
  const selected = sampleTimes.slice(0, maxFrames);
  return stageExport(dirname(target), options.signal, async (save) => {
    const { GIFEncoder, quantize, applyPalette } = loadGifenc();
    const gif = GIFEncoder();
    const engine = await createExportEngine(header, options.engineFactory);
    let renderer: "dom" | "webgl" | undefined;
    const background = themeBackgroundRgb();
    let cursor = 0;
    let clickCursor = 0;
    let currentCols = header.cols;
    let currentRows = header.rows;
    let canvasWidth = 0;
    let canvasHeight = 0;
    let pending: { pixels: Uint8Array; atMs: number } | undefined;
    let framesWritten = 0;
    let durationMs = 0;
    let truncatedByBytes = false;
    /** 若某帧写完后加上 1 字节 GIF 尾标会超出 maxBytes（且已至少写出 1 帧），回滚到上一帧边界以严格保证 bytes <= maxBytes。 */
    let rolledBackBytes: Uint8Array | undefined;
    try {
      const writeFrame = (frame: { pixels: Uint8Array; atMs: number }, delayMs: number): boolean => {
        const beforeLen = gif.bytesView().byteLength;
        const beforeDuration = durationMs;
        const palette = quantize(frame.pixels, 256, { format: "rgb565" });
        const index = applyPalette(frame.pixels, palette, "rgb565");
        const delay = Math.max(20, Math.round(delayMs));
        gif.writeFrame(index, canvasWidth, canvasHeight, {
          palette,
          delay,
          ...(framesWritten === 0 ? { repeat: loop } : {}),
        });
        // GIF89a 尾标占 1 字节 (0x3B)；非首帧若超出 maxBytes 则回滚到写前边界。
        if (framesWritten >= 1 && gif.bytesView().byteLength + 1 > maxBytes) {
          const snapshot = new Uint8Array(beforeLen + 1);
          snapshot.set(gif.bytesView().subarray(0, beforeLen), 0);
          snapshot[beforeLen] = 0x3b;
          rolledBackBytes = snapshot;
          durationMs = beforeDuration;
          truncatedByBytes = true;
          return false;
        }
        framesWritten += 1;
        // gifenc stores centiseconds; report the duration actually written.
        durationMs += Math.round(delay / 10) * 10;
        if (gif.bytesView().byteLength + 1 > maxBytes) {
          truncatedByBytes = true;
          return false;
        }
        return true;
      };
      for (const [index, atMs] of selected.entries()) {
        checkExport(options.signal);
        // 无论起点在哪，都从 0 顺序消费事件；事件只被喂入一次，保证图片与屏幕状态连续。
        while (cursor < events.length && events[cursor]!.atMs <= atMs) {
          const event = events[cursor]!;
          if (event.type === "output") await engine.write(event.data);
          else if (event.type === "resize") {
            await engine.resize(event.cols, event.rows);
            currentCols = event.cols;
            currentRows = event.rows;
          }
          checkExport(options.signal);
          cursor += 1;
        }
        const capture = await engine.screenshot();
        checkExport(options.signal);
        const png = PNG.sync.read(capture.png);
        const raw = new Uint8Array(png.data.buffer, png.data.byteOffset, png.data.byteLength);
        if (canvasWidth === 0 || canvasHeight === 0) {
          canvasWidth = png.width;
          canvasHeight = png.height;
        }
        // 叠画在 fitToCanvas 之前完成：按本帧截图与实时终端尺寸换算落点，resize 后仍精准对齐。
        // 带标记的帧不参与 samePixels 去重：每次点击都独立成帧，同坐标的连续点击也不会被合并掉。
        let marked = false;
        while (clickCursor < clicks.length && clicks[clickCursor]!.atMs <= atMs) {
          const action = clicks[clickCursor]!.action;
          const visible = drawClickMarker(
            raw,
            png.width,
            png.height,
            currentCols,
            currentRows,
            action.x,
            action.y,
            canvasWidth,
            canvasHeight
          );
          if (visible) marked = true;
          clickCursor += 1;
        }
        const pixels =
          png.width === canvasWidth && png.height === canvasHeight
            ? raw
            : fitToCanvas(raw, png.width, png.height, canvasWidth, canvasHeight, background);
        if (pending && !marked && samePixels(pending.pixels, pixels)) {
          options.onProgress?.(index + 1, selected.length);
          checkExport(options.signal);
          continue;
        }
        if (pending) {
          // 与上一保留帧的间隔就是它的显示时长；maxIdleMs 压缩发呆区间。
          if (!writeFrame(pending, Math.min(atMs - pending.atMs, maxIdleMs))) {
            pending = undefined;
            options.onProgress?.(index + 1, selected.length);
            checkExport(options.signal);
            break;
          }
        }
        pending = { pixels, atMs };
        options.onProgress?.(index + 1, selected.length);
        checkExport(options.signal);
      }
      if (pending) writeFrame(pending, endHoldMs);
      if (framesWritten === 0) {
        throw new TuiLensError("EXPORT_FAILED", "没有生成任何 GIF 帧", undefined, "No GIF frame was generated.");
      }
      let bytes: Uint8Array;
      if (rolledBackBytes) {
        bytes = rolledBackBytes;
      } else {
        gif.finish();
        bytes = gif.bytesView();
        if (bytes.byteLength > maxBytes) truncatedByBytes = true;
      }
      if (options.strictMaxBytes && bytes.byteLength > maxBytes) {
        throw new TuiLensError(
          "EXPORT_FAILED",
          "首帧超出 GIF 字节预算",
          { bytes: bytes.byteLength, maxBytes },
          "First frame exceeds the GIF byte budget."
        );
      }
      // 在 close 之前读取实际后端：WebGL 上下文丢失回退后这里得到的是 dom。
      renderer = actualExportRenderer(engine);
      await save(basename(target), bytes);
      return {
        path: target,
        width: canvasWidth,
        height: canvasHeight,
        frames: framesWritten,
        durationMs,
        bytes: bytes.byteLength,
        ...(renderer ? { renderer } : {}),
        startMs,
        endMs,
        truncated: truncatedByFrames || truncatedByBytes,
        sourceTruncated: truncated,
      };
    } finally {
      // 在 close 之前读取实际后端：WebGL 上下文丢失回退后这里得到的是 dom。
      renderer = actualExportRenderer(engine);
      await engine.close();
    }
  });
}

/** CLI and daemon share the same validated options and defaults. */
export async function exportRecording(args: z.infer<typeof methodSchemas.exportRecording>, signal?: AbortSignal) {
  if (args.format === "cast") {
    const cast = await exportRecordingToCast(args.path, args.out, {
      ...(signal ? { signal } : {}),
      includeInputMarkers: !args.noInputMarkers,
      includeInputText: args.includeInputText === true,
    });
    return { format: "cast" as const, ...cast };
  }
  const range = {
    ...(args.fromMs === undefined ? {} : { fromMs: args.fromMs }),
    ...(args.toMs === undefined ? {} : { toMs: args.toMs }),
    ...(args.fromMarker === undefined ? {} : { fromMarker: args.fromMarker }),
    ...(args.toMarker === undefined ? {} : { toMarker: args.toMarker }),
  };
  if (args.format === "gif") {
    const gif = await exportRecordingToGif(args.path, args.out, {
      ...range,
      ...(signal ? { signal } : {}),
      ...(args.everyMs === undefined ? {} : { everyMs: args.everyMs }),
      atMarkers: args.atMarkers === true,
      ...(args.minFrameMs === undefined ? {} : { minFrameMs: args.minFrameMs }),
      ...(args.maxIdleMs === undefined ? {} : { maxIdleMs: args.maxIdleMs }),
      ...(args.endHoldMs === undefined ? {} : { endHoldMs: args.endHoldMs }),
      ...(args.maxFrames === undefined ? {} : { maxFrames: args.maxFrames }),
      ...(args.maxBytes === undefined ? {} : { maxBytes: args.maxBytes }),
      ...(args.loop === undefined ? {} : { loop: args.loop }),
      strictMaxBytes: args.strictMaxBytes === true,
      showClicks: args.showClicks === true,
    });
    return { format: "gif" as const, ...gif };
  }
  const frames = await exportRecordingFrames(args.path, args.out, {
    ...range,
    ...(signal ? { signal } : {}),
    ...(args.everyMs === undefined ? {} : { everyMs: args.everyMs }),
    atMarkers: args.atMarkers === true,
    ...(args.maxFrames === undefined ? {} : { maxFrames: args.maxFrames }),
  });
  return { format: "frames" as const, ...frames };
}
