import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { TuiLensError } from "./errors.js";

/** stat follows symbolic links. Comparing dev/ino also catches hard links. */
export async function sameFile(source: string, destination: string): Promise<boolean> {
  if (resolve(source) === resolve(destination)) return true;
  try {
    const [left, right] = await Promise.all([stat(source, { bigint: true }), stat(destination, { bigint: true })]);
    return left.dev === right.dev && left.ino === right.ino;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function assertDistinctFiles(source: string, destination: string): Promise<void> {
  if (await sameFile(source, destination))
    throw new TuiLensError(
      "INVALID_ARGUMENT",
      "输出不能覆盖输入文件",
      { source, destination },
      "Output must not overwrite the input file."
    );
}
