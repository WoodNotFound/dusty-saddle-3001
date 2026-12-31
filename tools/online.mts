/** Our keys, what they signed, the list as people get it, and which list may follow it. */
import { createPublicKey } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  checkPackage,
  MAX_INDEX_BYTES,
  openIndex,
  publicKeyText,
  type KeyName,
  type PublicKeys,
} from "@phi-ai/athena-plugin-sdk/package-format";
import { parseStoreIndex, type StoreIndex } from "@phi-ai/athena-plugin-sdk/store-index";
import { isVersion } from "@phi-ai/athena-plugin-sdk/version";
import {
  blockedOffers,
  readPackage,
  sha256,
  type BlockedEntry,
  type PublishedPackage,
  type ReadPackage,
} from "./index.mts";
import {
  BRANCHES,
  branchesOf,
  isOwnId,
  listUrl,
  tagOf,
  type Branch,
  type OfficialList,
  type Publisher,
  type Repository,
} from "./names.mts";
import { harmless } from "./words.mts";

export interface OurKeys {
  /** The community's `primary` is empty from the day it was lost until both are replaced. */
  current: PublicKeys;
  /** Of before both keys were replaced. An Athena of today has none of them. */
  retired: readonly string[];
}

/** The keys are made shortly before the first release. */
export class NoKeysYet extends Error {}

/** The keys of one branch. The other branch must have none of them, and the community none of ours. */
export async function readKeys(
  root: string,
  repository: Pick<Repository, "publisher" | "branch"> & { official?: readonly OfficialList[] },
): Promise<OurKeys> {
  const { publisher, branch, official = [] } = repository;
  const file = JSON.parse(await readFile(path.join(root, "keys.json"), "utf8")) as Partial<
    Record<Branch, Partial<PublicKeys> & { retired?: string[] }>
  >;
  const keysOf = (name: Branch): OurKeys => {
    const { primary = "", backup = "", retired = [] } = file[name] ?? {};
    return { current: { primary, backup }, retired };
  };
  const known: readonly string[] = branchesOf(publisher);
  const unknown = Object.keys(file).find((name) => !known.includes(name));
  if (unknown)
    throw new Error(
      `keys.json has keys for ${unknown}, and only ${known.join(" and ")} is published`,
    );
  const keys = keysOf(branch);
  const { current, retired } = keys;
  if (publisher === "community" && !(Array.isArray(retired) && retired.every(isPublicKey)))
    throw new Error(`keys.json: retired of ${branch} must be a list of public keys`);
  // Once it is retired, nothing the lost key signed counts, and `backup` can publish.
  const isLost = publisher === "community" && retired.length > 0;
  if (!current.backup || !(current.primary || isLost))
    throw new NoKeysYet(`keys.json has no keys for ${branch} yet; see docs/publishing.md`);
  if (publisher === "community" && retired.some((key) => Object.values(current).includes(key)))
    throw new Error(`keys.json: a key of ${branch} is in use and retired`);
  // Or whoever has one could sign for both.
  const ours = new Set(official.flatMap(({ keys: { primary, backup } }) => [primary, backup]));
  if ([current.primary, current.backup, ...retired].some((key) => ours.has(key)))
    throw new Error(`keys.json: a key of ${branch} is one of our own lists`);
  // Or the Athena of everybody would take what staging signs without approval.
  const [staging, main] = BRANCHES.map(keysOf).map(({ current, retired }) =>
    [current.primary, current.backup, ...retired].filter(Boolean),
  );
  if (staging!.some((key) => main!.includes(key)))
    throw new Error("keys.json: staging and main have a key in common");
  return keys;
}

/** Written as `publicKeyText` writes it, so that two of them can be compared. */
function isPublicKey(text: unknown): boolean {
  if (typeof text !== "string") return false;
  try {
    const der = Buffer.from(text, "base64");
    const key = createPublicKey({ key: der, type: "spki", format: "der" });
    return key.asymmetricKeyType === "ed25519" && publicKeyText(key) === text;
  } catch {
    return false;
  }
}

/** A package of the community that was signed before the keys were replaced. */
export interface ApprovedPackage {
  id: string;
  version: string;
  /** Of the whole file, with its signature. */
  sha256: string;
}

/**
 * `approved-packages.json`, which only the community has: the old packages
 * somebody compared with what was published. They are listed as they are, since
 * Athena takes a package from the list by its checksum. Nearly always empty.
 */
export async function readApproved(
  root: string,
  publisher: Publisher,
): Promise<readonly ApprovedPackage[]> {
  if (publisher === "phi") return [];
  const name = "approved-packages.json";
  const value: unknown = JSON.parse(await readFile(path.join(root, name), "utf8"));
  if (!Array.isArray(value)) throw new Error(`${name} must be a list`);
  const seen = new Set<string>();
  return value.map((item: Partial<ApprovedPackage> | null) => {
    const { id, version, sha256: hash } = item ?? {};
    if (typeof id !== "string" || !isOwnId(publisher, id))
      throw new Error(`${name}: ${String(id)} is no plugin of this repository`);
    if (!isVersion(version)) throw new Error(`${name}: ${id} needs a version`);
    if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash))
      throw new Error(`${name}: ${id} ${version} needs a sha256 of 64 hex digits`);
    if (seen.has(`${id} ${version}`)) throw new Error(`${name}: ${id} ${version} is there twice`);
    seen.add(`${id} ${version}`);
    return { id, version, sha256: hash };
  });
}

/** Whether a published package is ours, and whether Athena still takes it. */
export function whoSigned(
  { id, version, bytes }: { id: string; version: string; bytes: Uint8Array },
  { current, retired }: OurKeys,
  approved: readonly ApprovedPackage[],
): "current" | "retired" | undefined {
  const by = (keys: PublicKeys) => checkPackage(bytes, keys).state === "signed";
  if (by(current)) return "current";
  if (
    approved.some((one) => one.id === id && one.version === version && one.sha256 === sha256(bytes))
  )
    return "current";
  return retired.some((key) => by({ primary: key, backup: key })) ? "retired" : undefined;
}

/**
 * Reads a published package whole. One of ours has to be right. In the community's
 * repository nobody packs an old one again, so what the tools of today cannot read
 * is left out and said, and so is what a lost key signed: undefined.
 */
export function readPublishedPackage(
  repository: Repository,
  item: PublishedPackage & { id: string; version: string },
  signer: "current" | "retired",
  say: (line: string) => void = (line) => console.warn(line),
): ReadPackage | undefined {
  if (repository.publisher === "phi") return readPackage(item);
  const leaveOut = (why: string) =>
    say(harmless(`${tagOf(repository, item.id, item.version)} is not listed: ${why}`));
  if (signer === "retired") {
    leaveOut("it is signed with a key that was replaced, and not in approved-packages.json");
    return undefined;
  }
  try {
    return readPackage(item);
  } catch (error) {
    leaveOut((error as Error).message);
    return undefined;
  }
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
 * be read. The community has no other branch: its list leaves out what it blocks.
 */
export function refuseBlockedOffers(
  online: string | undefined,
  next: string,
  { current }: OurKeys,
  repository: Repository,
  /** Of both files, as for `mayNotBeSigned`. */
  blocked: readonly BlockedEntry[],
): void {
  if (repository.publisher === "community") return;
  const { key, index } = openList(next, current);
  const offers = offersOf(online, current, key);
  const problems = blockedOffers(index.plugins, offers, repository, blocked);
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
