import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { unzipSync } from "fflate";
import {
  PLUGIN_API_VERSION,
  pluginActions,
  pluginBinding,
  pluginKind,
  providersOf,
  secretsGivenToPlugin,
  type PluginManifest,
} from "@phi-ai/athena-plugin-sdk/athena-plugin";
import {
  parseStoreIndex,
  type BlockedVersion,
  type StoreIndex,
  type StorePlugin,
  type StoreVersion,
} from "@phi-ai/athena-plugin-sdk/store-index";
import { compareVersions, compatibleApi, isVersion } from "@phi-ai/athena-plugin-sdk/version";
import {
  authorOf,
  isBranch,
  isOwnId,
  otherBranch,
  type Branch,
  type Publisher,
  type Repository,
} from "./names.mts";
import { readManifest } from "./plugins.mts";

/** Every minor version of the interface there has been, one of each. */
export const API_VERSIONS = ["1.1.0", "1.2.0", "1.3.0", PLUGIN_API_VERSION] as const;
/** So many of the newest versions stay in the list whatever they need. */
const NEWEST = 3;

export interface PublishedPackage {
  /** Where it can be downloaded. */
  url: string;
  /** With its signature. */
  bytes: Uint8Array;
  /** It was published, but Athena would refuse it: it is not listed. */
  unusable?: boolean;
}

/**
 * The list, and the files that are shown before installing by their path beside
 * it. Made from the packages alone, so it never depends on the list before.
 */
export function buildIndex(input: {
  packages: readonly PublishedPackage[];
  /** What has a release, with all that the list leaves out: it can be blocked as well. */
  released?: readonly { id: string; version: string }[];
  repository: Repository;
  /** Those of the branch: `blockedOn`. */
  blocked: readonly BlockedEntry[];
  /** Ids in the order they are shown; the others follow by id. */
  order: readonly string[];
  serial: number;
  publishedAt: string;
}): { index: StoreIndex; files: Map<string, Uint8Array> } {
  const { repository, released = [] } = input;
  const files = new Map<string, Uint8Array>();
  const plugins = new Map<string, (ReadPackage & { unusable?: boolean })[]>();
  for (const item of input.packages) {
    const read = { ...readPackage(item), unusable: item.unusable };
    if (!isOwnId(repository.publisher, read.id))
      throw new Error(`${read.id} belongs to nobody who may publish here`);
    const versions = plugins.get(read.id) ?? [];
    if (versions.some(({ entry }) => entry.version === read.entry.version))
      throw new Error(`${read.id} ${read.entry.version} is there twice`);
    plugins.set(read.id, [...versions, read]);
  }
  const [problem] = neverPublished(
    input.blocked,
    repository,
    (id, version) =>
      Boolean(plugins.get(id)?.some(({ entry }) => entry.version === version)) ||
      released.some((one) => one.id === id && one.version === version),
  );
  if (problem) throw new Error(`blocked.json: ${problem}`);
  for (const id of input.order)
    if (!plugins.has(id)) throw new Error(`order.json: there is no ${id}`);

  const place = (id: string) =>
    input.order.includes(id) ? input.order.indexOf(id) : input.order.length;
  const listed = [...plugins]
    .sort(([a], [b]) => place(a) - place(b) || (a < b ? -1 : 1))
    .map(([id, all]): StorePlugin => {
      const usable = all.filter(
        ({ entry, unusable }) => !unusable && !isBlocked(input.blocked, id, entry.version),
      );
      const kept = keptVersions(usable.map(({ entry }) => entry));
      for (const { entry, shown } of usable)
        if (kept.includes(entry))
          for (const [name, bytes] of shown)
            files.set(`plugins/${id}/${entry.version}/${name}`, bytes);
      const { stands } = all[0]!;
      if (all.some((one) => !isDeepStrictEqual(one.stands, stands)))
        throw new Error(`${id} is not for the same thing in every version`);
      const author = authorOf(repository, id);
      return {
        id,
        publisher: repository.publisher,
        ...(author && { author }),
        ...stands,
        versions: kept,
      };
    });
  const index: StoreIndex = {
    schemaVersion: 1,
    serial: input.serial,
    publishedAt: input.publishedAt,
    plugins: listed,
    blocked: input.blocked.map(({ id, versions, reason }) => ({
      id,
      versions: [...versions],
      reason,
    })),
  };
  // Athena leaves out what it does not understand. Nothing here may be that.
  if (JSON.stringify(parseStoreIndex(index)) !== JSON.stringify(index))
    throw new Error("Athena would not read the whole list");
  return { index, files };
}

/**
 * What a list has of the versions of a plugin, the newest first: the newest
 * ones, and the newest for every version of the interface.
 */
export function keptVersions<T extends Pick<StoreVersion, "version" | "athenaPluginApi">>(
  versions: readonly T[],
): T[] {
  const newestFirst = [...versions].sort((a, b) => compareVersions(b.version, a.version));
  const kept = new Set(newestFirst.slice(0, NEWEST));
  for (const api of API_VERSIONS) {
    const best = newestFirst.find(({ athenaPluginApi }) => compatibleApi(athenaPluginApi, api));
    if (best) kept.add(best);
  }
  return newestFirst.filter((version) => kept.has(version));
}

export const isBlocked = (blocked: readonly BlockedVersion[], id: string, version: string) =>
  blocked.some((item) => item.id === id && item.versions.includes(version));

export interface ReadPackage {
  id: string;
  manifest: PluginManifest;
  manifestText: string;
  entry: StoreVersion;
  /** What no version of the plugin may change. */
  stands: Pick<StorePlugin, "kind" | "service" | "channel">;
  shown: Map<string, Uint8Array>;
}

/** The files of a package that a list shows before it is installed. */
export const SHOWN = /^(?:README(?:\.[A-Za-z_]+)?\.md|icon\.(?:svg|png))$/;

/** The id and the version alone, which can be told of a package of any time. */
export const identityOf = ({ url, bytes }: PublishedPackage): { id: string; version: string } =>
  identityIn(url, manifestIn(url, unzipSync(bytes, { filter: ({ name }) => name === MANIFEST })));

/** The same of the text of a manifest. */
export function identityIn(url: string, text: string): { id: string; version: string } {
  let manifest: { id?: unknown; version?: unknown } | null;
  try {
    manifest = JSON.parse(text);
  } catch {
    throw new Error(`${url}: ${MANIFEST} is not JSON`);
  }
  const { id, version } = manifest ?? {};
  if (typeof id !== "string" || !isVersion(version))
    throw new Error(`${url}: ${MANIFEST} has no id or no version`);
  return { id, version };
}

const MANIFEST = "athena-plugin.json";

function manifestIn(url: string, files: Record<string, Uint8Array>): string {
  const file = Object.hasOwn(files, MANIFEST) ? files[MANIFEST] : undefined;
  if (!file) throw new Error(`${url} has no ${MANIFEST} at its root`);
  return new TextDecoder().decode(file);
}

export function readPackage({ url, bytes }: PublishedPackage): ReadPackage {
  const unzipped = unzipSync(bytes);
  const files = new Map(Object.entries(unzipped));
  const manifestText = manifestIn(url, unzipped);
  const manifest = readManifest(manifestText);
  const { id, version, engines, meta, contributes } = manifest;
  const shown = new Map(
    [...files].filter(([name]) => SHOWN.test(name)).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  const icon = meta.icon && files.get(meta.icon);
  if (icon) {
    shown.delete("icon.svg");
    shown.delete("icon.png");
    shown.set(meta.icon!.endsWith(".svg") ? "icon.svg" : "icon.png", icon);
  }
  const offers = [...new Set(providersOf(manifest).flatMap((item) => item.offers ?? []))];
  const [source] = contributes.sources ?? [];
  const channel = contributes.imChannels && pluginBinding(manifest)!.slice("im:".length);
  const actions = pluginActions(manifest);
  const givenToPlugin = secretsGivenToPlugin(manifest).map(({ name }) => name);
  return {
    id,
    manifest,
    manifestText,
    shown,
    stands: {
      kind: pluginKind(manifest),
      ...(source && "service" in source && { service: source.service }),
      ...(channel && { channel }),
    },
    entry: {
      version,
      athenaPluginApi: engines.athenaPluginApi,
      meta: {
        name: meta.name,
        ...(meta.summary && { summary: meta.summary }),
        ...(meta.category && { category: meta.category }),
      },
      ...(source?.watches && { watches: true as const }),
      ...(actions.length && { actions }),
      ...(offers.length && { offers }),
      ...(givenToPlugin.length && { givenToPlugin }),
      package: { url, size: bytes.length, sha256: sha256(bytes) },
      files: Object.fromEntries([...shown].map(([name, content]) => [name, sha256(content)])),
    },
  };
}

export interface BlockedEntry extends BlockedVersion {
  /** The lists that have it. Without it, those of every branch. */
  branches?: Branch[];
  /**
   * There is no release of these: they were signed with a stolen key. Without
   * it a version that is not there is taken for a typing error.
   */
  unpublished?: true;
}

/**
 * `blocked.json`, held to more than Athena asks of the list. Ours has the entries
 * of every branch, and may block a plugin of the community. The community has one
 * list and its own plugins.
 */
export function parseBlocked(value: unknown, publisher: Publisher): BlockedEntry[] {
  if (!Array.isArray(value)) throw new Error("blocked.json must be a list");
  return value.map((item: Partial<BlockedEntry> | null) => {
    const { id, versions, reason, branches, unpublished } = item ?? {};
    if (typeof id !== "string") throw new Error("blocked.json: an id is missing");
    if (!Array.isArray(versions) || !versions.length || !versions.every(isVersion))
      throw new Error(`blocked.json: ${id} needs a list of versions`);
    if (!reason?.en?.trim() || !Object.values(reason).every((text) => typeof text === "string"))
      throw new Error(`blocked.json: ${id} needs a reason in English`);
    if (publisher === "community") {
      if (!isOwnId(publisher, id))
        throw new Error(`blocked.json: ${id} is no plugin of this repository`);
      if (branches !== undefined)
        throw new Error(
          `blocked.json: ${id} has "branches", but there is only one list here: take it out`,
        );
    }
    if (
      branches !== undefined &&
      !(Array.isArray(branches) && branches.length && branches.every(isBranch))
    )
      throw new Error(`blocked.json: "branches" of ${id} must name staging, main or both`);
    return {
      id,
      versions,
      reason,
      ...(branches && { branches }),
      ...(unpublished === true && { unpublished }),
    };
  });
}

/** What the list of one branch has of them. */
export const blockedOn = (entries: readonly BlockedEntry[], branch: Branch): BlockedEntry[] =>
  entries.filter(({ branches }) => !branches || branches.includes(branch));

/** The versions of `blockedOn` that have no release, each with what to do. */
export function neverPublished(
  blocked: readonly BlockedEntry[],
  { publisher, branch }: Repository,
  isPublished: (id: string, version: string) => boolean,
): string[] {
  const other = otherBranch(branch);
  return blocked.flatMap(({ id, versions, branches, unpublished }) => {
    let where = "";
    // Ours may block one of the community, which no branch here publishes.
    if (publisher === "phi" && !isOwnId(publisher, id)) where = ' here: add "unpublished": true';
    else if (publisher === "phi")
      where =
        ` on ${branch}` +
        (branches ? "" : `; if only ${other} has it, add "branches": ["${other}"]`);
    return versions
      .filter((version) => !unpublished && !isPublished(id, version))
      .map((version) => `${id} ${version} was never published${where}`);
  });
}

/**
 * Whether a version may not be signed any more. This takes the entries of every
 * branch, or main would give everybody what staging found to be bad.
 */
export const mayNotBeSigned = (
  entries: readonly BlockedEntry[],
  id: string,
  version: string,
): boolean =>
  entries.some(
    // Two that differ in what follows a + are the same one to Athena.
    (item) => item.id === id && item.versions.some((one) => compareVersions(one, version) === 0),
  );
const isBlockedOn = (publisher: Publisher) =>
  `is blocked${publisher === "phi" ? " on staging or main" : ""}`;
export const notSigned = (publisher: Publisher): string =>
  `${isBlockedOn(publisher)}: raise its version`;

/**
 * The same of one that has a release already, so that a run does not sign it but
 * list it. Only an entry for the branch keeps it out then. `raise` is false when
 * the plugin has a higher version.
 */
export const releasedButBlocked = (
  id: string,
  version: string,
  { publisher, branch }: Repository,
  raise = true,
): string =>
  `${id} ${version} ${raise ? `${notSigned(publisher)}, and` : `${isBlockedOn(publisher)}:`} ` +
  `block ${version} for ${branch} ` +
  `in blocked.json too, since ${branch} has released it`;

/**
 * The versions a list would be the first to offer although they are blocked for
 * the other branch, each with what to do. A run that ends between the upload and
 * the site leaves a release that nobody was offered. What people have already is
 * not the other branch's to take away.
 */
export const blockedOffers = (
  /** The versions as the list has them, the newest first. */
  plugins: readonly { id: string; versions: readonly { version: string }[] }[],
  isOffered: (id: string, version: string) => boolean,
  repository: Repository,
  /** Of both files, as for `mayNotBeSigned`. */
  blocked: readonly BlockedEntry[],
): string[] =>
  plugins.flatMap(({ id, versions }) =>
    versions.flatMap(({ version }, place) =>
      mayNotBeSigned(blocked, id, version) && !isOffered(id, version)
        ? [releasedButBlocked(id, version, repository, place === 0)]
        : [],
    ),
  );

/** The `blocked.json` the other branch has now, which a workflow got as a file. */
export async function readOtherBlocked(file: string): Promise<BlockedEntry[]> {
  try {
    return parseBlocked(JSON.parse(await readFile(file, "utf8")), "phi");
  } catch (error) {
    throw new Error(
      `the blocked.json of the other branch cannot be used: ${(error as Error).message}`,
      { cause: error },
    );
  }
}

/**
 * What still has to be blocked of the plugins without a source: nobody could
 * repair one of these, and only a blocked version is taken off a computer.
 */
export const goneButNotBlocked = (
  released: readonly { id: string; version: string }[],
  hasSource: (id: string) => boolean,
  blocked: readonly BlockedVersion[],
): string[] =>
  released
    .filter(({ id, version }) => !hasSource(id) && !isBlocked(blocked, id, version))
    .map(({ id, version }) => `${id} ${version} has to be blocked, since its source is gone`);

/** The packages in one of the folders the steps of a release hand on. */
export async function packagesIn(
  work: string,
  folder: "published" | "unsigned" | "signed",
): Promise<{ file: string; bytes: Uint8Array }[]> {
  const names = (await readdir(path.join(work, folder))).sort();
  return Promise.all(
    names.map(async (file) => ({
      file,
      bytes: await readFile(path.join(work, folder, file)),
    })),
  );
}

export const sha256 = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");
