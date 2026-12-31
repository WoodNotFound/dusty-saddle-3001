import { realpath } from "node:fs/promises";
import path from "node:path";
import { shown } from "./words.mts";

/** Throws for a file that is really outside of a plugin's folder, whatever leads there. */
export async function refuseOutside(folder: string, files: readonly string[]): Promise<void> {
  const root = await realpath(folder);
  for (const file of files)
    if (!(await realpath(file)).startsWith(`${root}${path.sep}`))
      throw new Error(`${shown(path.relative(folder, file))} is not in the folder of the plugin`);
}
