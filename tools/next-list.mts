/** The list as the next release would make it, to see before that it can be signed. */
import { generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { IndexError, sealIndex } from "@phi-ai/athena-plugin-sdk/package-format";
import type { StoreIndex } from "@phi-ai/athena-plugin-sdk/store-index";
import { buildIndex, parseBlocked, type PublishedPackage } from "./index.mts";
import type { Repository } from "./names.mts";

/**
 * Throws when the list with these packages would be too long to be signed. A single
 * plugin can do that to everybody, with a package that is right by itself.
 */
export async function refuseLongList(
  root: string,
  repository: Repository,
  contents: {
    packages: readonly PublishedPackage[];
    released: readonly { id: string; version: string }[];
  },
): Promise<void> {
  let index: StoreIndex;
  try {
    const blocked = JSON.parse(await readFile(path.join(root, "blocked.json"), "utf8"));
    const now = new Date();
    ({ index } = buildIndex({
      ...contents,
      repository,
      blocked: parseBlocked(blocked, repository.publisher),
      order: [],
      serial: Math.floor(now.getTime() / 1000),
      publishedAt: now.toISOString(),
    }));
  } catch {
    // Whatever else is wrong is said by the rest of the check, and stops sign.mts.
    return;
  }
  const { privateKey } = generateKeyPairSync("ed25519");
  try {
    // As long as with the real key.
    sealIndex(JSON.stringify(index), "primary", privateKey);
  } catch (error) {
    if (!(error instanceof IndexError && error.code === "too_large")) throw error;
    throw new Error("the list would be over 5 MB, which is all that Athena reads", {
      cause: error,
    });
  }
}
