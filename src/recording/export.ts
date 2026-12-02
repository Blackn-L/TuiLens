import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_TERMINAL_THEME } from "../engine/theme.js";
import { createBrowserEngine } from "../engine/browser-engine.js";
import { readBoundedFile } from "../core/bounded-file.js";
import { TuiLensError } from "../core/errors.js";
import type { InputAction, ManagerOptions, TerminalEngine } from "../core/types.js";
import type { RecordingTerminalProfile } from "./replay.js";

const MAX_CAST_DATA_CHARS = 1024 * 1024;
/** 默认帧数上限，防止磁盘打满。 */
export const MAX_EXPORT_FRAMES = 300;
/** 单帧截图的 PNG 字节上限，与截图路径一致。 */
const MAX_FRAME_PNG_BYTES = 32 * 1024 * 1024;

export interface CastExportOptions {
  /** 默认 true；将 input 事件映射为 "m" 标记。 */
  includeInputMarkers?: boolean;
  /** 默认 false；显式开启后才输出 text/paste 的单行预览。 */
  includeInputText?: boolean;
  /** 自定义标题；默认使用录制文件名。 */
  title?: string;
}

export interface FramesExportOptions {
  /** 固定间隔截帧，最小 100 ms。 */
  everyMs?: number;
  /** 按 marker 时间点截帧。 */
  atMarkers?: boolean;
  /** 默认 300。 */
  maxFrames?: number;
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
  /** 是否因 maxFrames 上限而少导出了帧；与源录制是否截断无关。 */
  truncated: boolean;
  /** 源录制文件自身是否被标记为 truncated。 */
  sourceTruncated: boolean;
}

interface ParsedRecording {
  header: {
    type: "header";
    version: 2;
    cols: number;
    rows: number;
    renderer: string;
    profile?: RecordingTerminalProfile;
    startedAt?: string;
  };
  events: (
    | { type: "output"; data: string; atMs: number }
    | { type: "input"; action: InputAction; atMs: number }
    | { type: "resize"; cols: number; rows: number; atMs: number }
    | { type: "marker"; name: string; label?: string; data?: Record<string, unknown>; atMs: number }
    | { type: "exit"; code: number; atMs: number }
  )[];
  truncated: boolean;
}

function parseRecordingFile(text: string): ParsedRecording {
  const content = text.trim();
  const first = content.indexOf("\n");
  if (first < 0) throw new TuiLensError("INCOMPLETE_RECORDING", "录制未包含结尾");
  let header: ParsedRecording["header"];
  try {
    header = JSON.parse(content.slice(0, first)) as ParsedRecording["header"];
  } catch {
    throw new TuiLensError("INVALID_RECORDING", "录制头部不是有效 JSON");
  }
  if (
    !header ||
    header.type !== "header" ||
    header.version !== 2 ||
    !Number.isInteger(header.cols) ||
    !Number.isInteger(header.rows)
  ) {
    throw new TuiLensError("INVALID_RECORDING", "录制头部格式或版本不受支持");
  }
  const events: ParsedRecording["events"] = [];
  let previous = 0;
  let truncated = false;
  let cursor = first + 1;
  while (cursor < content.length) {
    const next = content.indexOf("\n", cursor);
    const end = next < 0 ? content.length : next;
    const line = content.slice(cursor, end);
    cursor = end + 1;
    if (!line.trim()) continue;
    let item: Record<string, unknown>;
    try {
      item = JSON.parse(line) as Record<string, unknown>;
    } catch {
      throw new TuiLensError("INVALID_RECORDING", "录制文件不是有效 JSONL");
    }
    if (typeof item.type !== "string") throw new TuiLensError("INVALID_RECORDING", "录制事件格式不合法");
    const atMs = item.atMs;
    if (typeof atMs !== "number" || !Number.isFinite(atMs) || atMs < previous) {
      throw new TuiLensError("INVALID_RECORDING", "录制时间戳未按序排列");
    }
    previous = atMs;
    if (item.type === "end") {
      truncated = item.truncated === true;
      break;
    }
    if (item.type === "output" && typeof item.data === "string") {
      events.push({ type: "output", data: item.data, atMs });
    } else if (item.type === "input") {
      events.push({ type: "input", action: item.action as InputAction, atMs });
    } else if (item.type === "resize" && typeof item.cols === "number" && typeof item.rows === "number") {
      events.push({ type: "resize", cols: item.cols, rows: item.rows, atMs });
    } else if (item.type === "marker" && typeof item.name === "string") {
      events.push({
        type: "marker",
        name: item.name,
        ...(typeof item.label === "string" ? { label: item.label } : {}),
        ...(item.data && typeof item.data === "object" && !Array.isArray(item.data)
          ? { data: item.data as Record<string, unknown> }
          : {}),
        atMs,
      });
    } else if (item.type === "exit" && typeof item.code === "number") {
      events.push({ type: "exit", code: item.code, atMs });
    } else {
      throw new TuiLensError("INVALID_RECORDING", "录制事件格式不合法");
    }
  }
  return { header, events, truncated };
}

/** 剥离 ANSI 控制序列并折叠为单行；用于 --include-input-text 的受控预览。 */
export function previewText(text: string, max = 80): string {
  const stripped = text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/gu, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/gu, "");
  const single = stripped.replace(/[\r\n\t]+/gu, " ").trim();
  return single.length <= max ? single : `${single.slice(0, max - 1)}…`;
}

function inputMarkerLabel(action: InputAction, includeInputText: boolean): string {
  switch (action.type) {
    case "text":
      return includeInputText
        ? `text ${JSON.stringify(previewText(action.text))}`
        : `text (${action.text.length} chars)`;
    case "paste":
      return includeInputText
        ? `paste ${JSON.stringify(previewText(action.text))}`
        : `paste (${action.text.length} chars)`;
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
    case "raw":
      return includeInputText ? `raw ${JSON.stringify(previewText(action.data))}` : `raw (${action.data.length} chars)`;
  }
}

/**
 * 导出 asciicast v2 (.cast)。默认对 text/paste 只输出长度摘要；
 * 仅在 includeInputText 显式开启时输出剥离控制字符、截断至 80 字符的单行预览。
 */
export async function exportRecordingToCast(
  recordingPath: string,
  outputPath: string,
  options: CastExportOptions = {}
): Promise<CastExportResult> {
  const source = resolve(recordingPath);
  const target = resolve(outputPath);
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
        const chunk = event.data.slice(offset, offset + MAX_CAST_DATA_CHARS);
        lines.push(JSON.stringify([Number((event.atMs / 1000).toFixed(6)), "o", chunk]));
        offset += MAX_CAST_DATA_CHARS;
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
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await writeFile(target, `${lines.join("\n")}\n`, { mode: 0o600 });
  return { path: target, events: lines.length - 1, markers, redacted };
}

/** 单引擎、单遍顺序重放并按时间点截帧；截图直接写入目标文件，不产生临时副本。 */
export async function exportRecordingFrames(
  recordingPath: string,
  outputDir: string,
  options: FramesExportOptions = {}
): Promise<FramesExportResult> {
  const source = resolve(recordingPath);
  const target = resolve(outputDir);
  const text = (await readBoundedFile(source, 64 * 1024 * 1024)).toString("utf8");
  const { header, events, truncated } = parseRecordingFile(text);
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
  const markerTimes = events
    .filter((event): event is Extract<(typeof events)[number], { type: "marker" }> => event.type === "marker")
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
    const end = events.at(-1)?.atMs ?? 0;
    for (let atMs = 0; atMs <= end; atMs += everyMs) {
      if (!times.has(atMs)) times.set(atMs, []);
    }
  }
  const selected = [...times.entries()].sort((left, right) => left[0] - right[0]).slice(0, maxFrames);
  await mkdir(target, { recursive: true, mode: 0o700 });
  const frames: FramesExportResult["frames"] = [];
  const manager: ManagerOptions = { artifactDir: target };
  const engine: TerminalEngine = await (manager.engineFactory ?? createBrowserEngine)({
    cols: header.cols,
    rows: header.rows,
    onData: () => {},
    ...(header.profile ? { profile: header.profile as never } : {}),
    // 录制时的 headless 无法截图；导出帧需要可视化层，统一升级为 dom。
    renderer: header.renderer === "webgl" ? "webgl" : "dom",
  });
  try {
    let cursor = 0;
    for (const [index, [atMs, markers]] of selected.entries()) {
      if (options.signal?.aborted) throw new TuiLensError("ABORTED", "导出已取消");
      // 先把 atMs 之前的全部事件顺序喂入引擎，再截当前帧；事件只被消费一次。
      while (cursor < events.length && events[cursor]!.atMs <= atMs) {
        const event = events[cursor]!;
        if (event.type === "output") await engine.write(event.data);
        else if (event.type === "resize") await engine.resize(event.cols, event.rows);
        cursor += 1;
      }
      const capture = await engine.screenshot();
      const file = `frame-${String(index + 1).padStart(4, "0")}.png`;
      await writeFile(join(target, file), capture.png, { mode: 0o600 });
      frames.push({
        index,
        atMs,
        file,
        ...(markers.length ? { marker: markers[0], markers } : {}),
      });
      options.onProgress?.(index + 1, selected.length);
    }
  } finally {
    await engine.close();
  }
  const manifestPath = join(target, "frames.json");
  const truncatedByLimit = selected.length < times.size;
  await writeFile(
    manifestPath,
    JSON.stringify(
      {
        version: 1,
        source: source,
        cols: header.cols,
        rows: header.rows,
        startedAt: header.startedAt,
        everyMs: everyMs ?? null,
        atMarkers: options.atMarkers === true,
        truncated: truncatedByLimit,
        sourceTruncated: truncated,
        frames,
      },
      null,
      2
    ),
    { mode: 0o600 }
  );
  return {
    outputDir: target,
    frames,
    manifestPath,
    truncated: truncatedByLimit,
    sourceTruncated: truncated,
  };
}
