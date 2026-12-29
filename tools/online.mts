/** Our keys, the list as people get it, and which list may follow it. */
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  checkPackage,
  MAX_INDEX_BYTES,
  openIndex,
  type KeyName,
  type PublicKeys,
} from "@phi-ai/athena-plugin-sdk/package-format";
import { parseStoreIndex, type StoreIndex } from "@phi-ai/athena-plugin-sdk/store-index";
import { blockedOffers, type BlockedEntry } from "./index.mts";
import { BRANCHES, listUrl, type Branch, type Repository } from "./names.mts";

export interface OurKeys {
  current: PublicKeys;
  /** Of before both keys were replaced. An Athena of today has none of them. */
  retired: readonly string[];
}

/** The keys of one branch. The other branch must have none of them. */
export async function readKeys(root: string, branch: Branch): Promise<OurKeys> {
  const file = JSON.parse(await readFile(path.join(root, "keys.json"), "utf8")) as Partial<
    Record<Branch, Partial<PublicKeys> & { retired?: string[] }>
  >;
  const keysOf = (name: Branch): OurKeys => {
    const { primary = "", backup = "", retired = [] } = file[name] ?? {};
    return { current: { primary, backup }, retired };
  };
  const keys = keysOf(branch);
  if (!keys.current.primary || !keys.current.backup)
    throw new Error(`keys.json has no keys for ${branch} yet; see docs/publishing.md`);
  // Or the Athena of everybody would take what staging signs without approval.
  const [staging, main] = BRANCHES.map(keysOf).map(({ current, retired }) =>
    [current.primary, current.backup, ...retired].filter(Boolean),
  );
  if (staging!.some((key) => main!.includes(key)))
    throw new Error("keys.json: staging and main have a key in common");
  return keys;
}

/** Whether a published package is ours, and whether Athena still takes it. */
export function whoSigned(
  bytes: Uint8Array,
  { current, retired }: OurKeys,
): "current" | "retired" | undefined {
  const by = (keys: PublicKeys) => checkPackage(bytes, keys).state === "signed";
  if (by(current)) return "current";
  return retired.some((key) => by({ primary: key, backup: key })) ? "retired" : undefined;
}

/**
 * The signed list as text, or undefined when there has never been one. Any
 * other answer throws: a list that cannot be read is not a missing one. What
 * comes back may be ten minutes old, however it is asked for.
 */
export async function onlineList(
  repository: Repository,
  ask: typeof fetch = fetch,
): Promise<string | undefined> {
  const response = await ask(listUrl(repository));
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`the published list answered ${response.status}`);
  const text = await response.text();
  if (Buffer.byteLength(text) > MAX_INDEX_BYTES) throw new Error("the published list is over 5 MB");
  return text;
}

export function openList(envelope: string, keys: PublicKeys): { key: KeyName; index: StoreIndex } {
  const { key, index } = openIndex(envelope, keys);
  return { key, index: parseStoreIndex(index) };
}

/** Whether we signed it, also when that was before both keys were replaced. */
export const isOurList = (envelope: string, { current, retired }: OurKeys): boolean =>
  [current, ...retired.map((old) => ({ primary: old, backup: old }))].some((keys) => {
    try {
      return Boolean(openList(envelope, keys));
    } catch {
      return false;
    }
  });

/**
 * Whether the list people get offers a version. One of another key than `key`
 * offers nothing: it may be the one of a thief.
 */
export function offersOf(
  online: string | undefined,
  keys: PublicKeys,
  key?: KeyName,
): (id: string, version: string) => boolean {
  let list: ReturnType<typeof openList> | undefined;
  try {
    list = online === undefined ? undefined : openList(online, keys);
  } catch {
    // Not signed with a key of today.
  }
  const plugins = list && (!key || list.key === key) ? list.index.plugins : [];
  return (id, version) =>
    plugins.some((one) => one.id === id && one.versions.some((item) => item.version === version));
}

/**
 * Throws when `next` offers a version for the first time that is blocked for the
 * other branch. To be asked after `mayReplace`, which says when `online` cannot
 * be read.
 */
export function refuseBlockedOffers(
  online: string | undefined,
  next: string,
  { current }: OurKeys,
  branch: Branch,
  /** Of both files, as for `mayNotBeSigned`. */
  blocked: readonly BlockedEntry[],
): void {
  const { key, index } = openList(next, current);
  const offers = offersOf(online, current, key);
  const problems = blockedOffers(index.plugins, offers, branch, blocked);
  if (problems.length) throw new Error(problems.join("\n"));
}

/** Throws when an Athena that has the list `online` would refuse `next`. */
export function mayReplace(online: string | undefined, next: string, keys: OurKeys): void {
  const { key, index } = openList(next, keys.current);
  if (online === undefined || online === next) return;
  let before: ReturnType<typeof openList>;
  try {
    before = openList(online, keys.current);
  } catch (error) {
    // Whoever has the lost key may have published anything. Athena counts anew
    // from the first list of the backup key.
    if (isOurList(online, keys) || key === "backup") return;
    throw error;
  }
  if (before.key !== key) {
    if (key === "backup") return;
    throw new Error("the backup key is in use; primary is no longer accepted");
  }
  if (index.serial <= before.index.serial)
    throw new Error(
      `list ${index.serial} is not newer than list ${before.index.serial}, which is published`,
    );
}
