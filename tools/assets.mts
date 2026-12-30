/**
 * `assets.json`, the files that are downloaded into a package, and which ones have to be.
 * Nothing is fetched here.
 */
import { stat } from "node:fs/promises";
import path from "node:path";
import { MAX_PACKAGE_BYTES } from "@phi-ai/athena-plugin-sdk/package-format";
import { SHOWN } from "./index.mts";
import { shown } from "./words.mts";

export const ASSETS = "assets.json";

/** Git keeps every version of a file for ever, so a large one is downloaded. */
const MAX_SOURCE_FILE_BYTES = 5 * 1024 * 1024;

export interface Asset {
  path: string;
  url: string;
  size: number;
  sha256: string;
  executable: boolean;
}

/** Throws for the first that is not right. */
export function parseAssets(text: string): Asset[] {
  const refuse = (problem: string) => new Error(`${ASSETS}: ${problem}`);
  let value: { files?: unknown } | null;
  try {
    value = JSON.parse(text);
  } catch {
    throw refuse("it is not JSON");
  }
  const files = value?.files;
  if (!Array.isArray(files)) throw refuse("files must be a list");
  return files.map((file) => {
    const { path: name, url, size, sha256, executable = false } = file ?? {};
    if (
      typeof name !== "string" ||
      !/^[^\\:\0]+$/.test(name) ||
      name.split("/").some((part) => !part || part === "." || part === "..")
    )
      throw refuse(`${shown(String(name))} is not a path in the package`);
    // Signing compares what the list shows with the source, and would stop there.
    if (SHOWN.test(name)) throw refuse(`${name} is shown, so it has to be in the folder itself`);
    const of = shown(name);
    if (typeof url !== "string" || !isHttps(url)) throw refuse(`the url of ${of} must be https`);
    if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_PACKAGE_BYTES)
      throw refuse(`the size of ${of} must be its bytes, at most 64 MB`);
    if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256))
      throw refuse(`the sha256 of ${of} must be 64 hex digits`);
    if (typeof executable !== "boolean") throw refuse(`executable of ${of} must be true or false`);
    return { path: name, url, size, sha256, executable };
  });
}

export const isHttps = (url: string) => URL.canParse(url) && new URL(url).protocol === "https:";

/** A problem for each file that is too large for git. */
export async function largeFiles(folder: string, files: readonly string[]): Promise<string[]> {
  const problems: string[] = [];
  for (const file of files)
    if ((await stat(path.join(folder, file))).size > MAX_SOURCE_FILE_BYTES)
      problems.push(`${shown(file)} is over 5 MB: put it on a server and list it in ${ASSETS}`);
  return problems;
}
