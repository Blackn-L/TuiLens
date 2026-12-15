import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TuiLensError } from "../core/errors.js";

export function checkExport(signal?: AbortSignal): void {
  if (signal?.aborted) throw new TuiLensError("ABORTED", "导出已取消", undefined, "Export cancelled.");
}

/** Stage beside the final files. A frame set publishes its manifest last. */
export async function stageExport<T>(
  directory: string,
  signal: AbortSignal | undefined,
  render: (save: (name: string, content: string | Uint8Array) => Promise<void>) => Promise<T>
): Promise<T> {
  checkExport(signal);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temp = await mkdtemp(join(directory, ".tuilens-"));
  const files: string[] = [];
  const published: { path: string; backup?: string }[] = [];
  let clean = true;
  try {
    const result = await render(async (name, content) => {
      checkExport(signal);
      await writeFile(join(temp, String(files.length)), content, { mode: 0o600 });
      files.push(name);
      checkExport(signal);
    });
    checkExport(signal);
    for (const [i, name] of files.entries()) {
      const path = join(directory, name);
      const existing = await lstat(path).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err;
        return undefined;
      });
      checkExport(signal);
      if (existing && !existing.isFile() && !existing.isSymbolicLink())
        throw new TuiLensError("INVALID_ARGUMENT", "导出目标不是普通文件", { path });
      if (existing) {
        const backup = join(temp, "old-" + i);
        await rename(path, backup);
        published.push({ path, backup });
      }
      await rename(join(temp, String(i)), path);
      if (!existing) published.push({ path });
      checkExport(signal);
    }
    return result;
  } catch (error) {
    // Never delete a backup if the filesystem itself prevents rollback.
    clean = false;
    for (const item of published.reverse()) {
      if (item.backup) await rename(item.backup, item.path);
      else await rm(item.path, { force: true });
    }
    clean = true;
    throw error;
  } finally {
    if (clean) await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}
