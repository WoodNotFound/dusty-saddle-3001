/**
 * What a pull request has to pass besides the types and the tests:
 *
 *   pnpm check [--branch staging|main] [--other-blocked <file>]
 *
 * It is compared with the releases of the branch it is for. The file is the
 * `blocked.json` the other branch has now: sign.mts. The community's repository
 * has no other branch.
 *
 * Every plugin is packed and compared with what is published, so a change of
 * `shared/` or `sdk/` names every plugin that needs a new version.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  pluginBinding,
  pluginKind,
  providersOf,
  type PluginManifest,
} from "@phi-ai/athena-plugin-sdk/athena-plugin";
import { checkPackage, withoutSignature } from "@phi-ai/athena-plugin-sdk/package-format";
import { compareVersions, isMajorChange } from "@phi-ai/athena-plugin-sdk/version";
import { checkFiles, type Problem } from "./check-files.mts";
import { breakingChanges } from "./compatibility.mts";
import { iconProblems } from "./icon.mts";
import { download, githubReleases, type Releases } from "./github.mts";
import {
  blockedOffers,
  blockedOn,
  goneButNotBlocked,
  identityOf,
  isBlocked,
  keptVersions,
  mayNotBeSigned,
  neverPublished,
  notSigned,
  parseBlocked,
  readOtherBlocked,
  readPackage,
  sha256,
  type BlockedEntry,
  type PublishedPackage,
} from "./index.mts";
import {
  branchOf,
  downloadUrl,
  isOwnId,
  readPublisher,
  readRepository,
  readTag,
  tagOf,
  type Origin,
  type Repository,
} from "./names.mts";
import { refuseLongList } from "./next-list.mts";
import {
  offersOf,
  onlineList,
  readApproved,
  readKeys,
  readPublishedPackage,
  whoSigned,
} from "./online.mts";
import { committedTree, fileProblems, gitFiles } from "./git-files.mts";
import { sourceProblems } from "./install.mts";
import { packFor } from "./pack.mts";
import { identityHere, sourceOf, treeHere, type PackageSource } from "./source.mts";
import { harmless } from "./words.mts";
import {
  communityId,
  folderName,
  idProblems,
  pluginFolders,
  readManifest,
  readmeProblems,
  withoutAuthor,
} from "./plugins.mts";

export interface PublishedPlugin {
  id: string;
  version: string;
  /** None of the community that the tools of today cannot read. */
  manifest?: PluginManifest;
  /** Of the package without its signature: what packing the sources gives. */
  sha256: string;
  /** Of the community, which is not packed again. */
  source?: PackageSource;
  /** Of the community, to see how long the next list would be. */
  bytes?: Uint8Array;
  /** One of ours, signed with a key that Athena no longer has. */
  retired?: boolean;
}

/**
 * What a pull request is compared with, from the releases of its branch and not
 * the list.
 */
export interface Published {
  /**
   * Every version with a release, by the id of the plugin. All of them can be
   * blocked, and a new one has to be above them.
   */
  versions: ReadonlyMap<string, readonly string[]>;
  /**
   * Of every plugin here: the newest one, and the one with its version. In the
   * community's repository only what a key in use signed.
   */
  plugins: PublishedPlugin[];
  /** Of the community: what is not in `plugins` since its key was replaced. */
  unapproved?: readonly { id: string; version: string }[];
}

/**
 * The list leaves out old, blocked and unusable versions, and may be the one of
 * a thief. A version that is only there would pass here and fail once merged.
 */
export async function readPublished(
  root: string,
  repository: Repository,
  releases: Releases,
  cache: string,
): Promise<Published> {
  const versions = new Map<string, string[]>();
  for (const tag of await releases.tags()) {
    const name = readTag(repository, tag);
    if (name) versions.set(name.id, [...(versions.get(name.id) ?? []), name.version]);
  }
  // Before the first release there are no keys either.
  if (!versions.size) return { versions, plugins: [] };
  const keys = await readKeys(root, repository);
  const approved = await readApproved(root, repository.publisher);
  const plugins: PublishedPlugin[] = [];
  const unapproved: { id: string; version: string }[] = [];
  for (const folder of pluginFolders(root, repository.publisher)) {
    // A manifest that cannot be read is reported by `checkPlugins`.
    const source = await identityHere(folder).catch(() => undefined);
    const all = [...(source ? (versions.get(source.id) ?? []) : [])].sort((a, b) =>
      compareVersions(b, a),
    );
    for (const version of all)
      if (version === all[0] || version === source!.version) {
        const tag = tagOf(repository, source!.id, version);
        const release = await releases.read(tag);
        if (!release) throw new Error(`release ${tag} has no package`);
        const bytes = await download(release, tag, cache);
        const item = { url: tag, bytes, ...identityOf({ url: tag, bytes }) };
        if (tagOf(repository, item.id, item.version) !== tag)
          throw new Error(`release ${tag} holds ${item.id} ${item.version}`);
        const signer = whoSigned(item, keys, approved);
        if (!signer) throw new Error(`release ${tag} is not signed by us`);
        const read = readPublishedPackage(repository, item, signer);
        if (!read && signer === "retired") {
          unapproved.push({ id: item.id, version });
          continue;
        }
        plugins.push({
          id: item.id,
          version,
          ...(read && { manifest: read.manifest }),
          ...(repository.publisher === "community" && { source: sourceOf(item), bytes }),
          sha256: sha256(withoutSignature(bytes)),
          ...(signer === "retired" && { retired: true }),
        });
      }
  }
  return { versions, plugins, unapproved };
}

const manifestIn = async (folder: string) =>
  readManifest(await readFile(path.join(folder, "athena-plugin.json"), "utf8"));

/**
 * blocked.json and order.json, which stop the release when they are wrong, and
 * the plugins whose version may not be signed any more. The community has no
 * order.json.
 */
export async function checkLists(
  root: string,
  repository: Repository,
  versions: Published["versions"],
  /** What the other branch has in its blocked.json. */
  otherBlocked: readonly BlockedEntry[] = [],
): Promise<Problem[]> {
  const { publisher, branch } = repository;
  const folders = pluginFolders(root, publisher);
  const problems: Problem[] = [];
  const isPublished = (id: string, version: string) => Boolean(versions.get(id)?.includes(version));
  let blocked = otherBlocked;
  const read = async (file: string, look: (value: unknown) => string[]) => {
    try {
      const value = JSON.parse(await readFile(path.join(root, file), "utf8"));
      for (const problem of look(value)) problems.push({ plugin: file, problem });
    } catch (error) {
      problems.push({ plugin: file, problem: (error as Error).message });
    }
  };
  await read("blocked.json", (value) => {
    const own = parseBlocked(value, publisher);
    blocked = [...own, ...otherBlocked];
    const never = neverPublished(blockedOn(own, branch), repository, isPublished);
    if (publisher === "phi") return never;
    const ids = folders.map((folder) => communityId(root, folder));
    // sign.mts knows who signed one with another id. It can be blocked by nobody here.
    const released = [...versions]
      .filter(([id]) => isOwnId(publisher, id))
      .flatMap(([id, all]) => all.map((version) => ({ id, version })));
    return [...never, ...goneButNotBlocked(released, (id) => ids.includes(id), own)];
  });
  const here = new Set(versions.keys());
  for (const folder of folders) {
    // A manifest that cannot be read is reported by `checkPlugins`.
    const source = await identityHere(folder).catch(() => undefined);
    if (!source) continue;
    const { id, version } = source;
    here.add(id);
    // One this branch already published is not signed again: `checkOffers`.
    if (!isPublished(id, version) && mayNotBeSigned(blocked, id, version))
      problems.push({
        plugin: folderName(root, folder),
        problem: `${version} ${notSigned(publisher)}`,
      });
  }
  if (publisher === "phi")
    await read("order.json", (value) =>
      Array.isArray(value)
        ? value.filter((id) => !here.has(id)).map((id) => `there is no ${String(id)}`)
        : ["it must be a list of ids"],
    );
  return problems;
}

/** The entries of approved-packages.json that would list nothing. */
export async function checkApproved(
  root: string,
  repository: Repository,
  releases: Releases,
): Promise<Problem[]> {
  const report = (problem: string) => ({ plugin: "approved-packages.json", problem });
  const problems: Problem[] = [];
  for (const { id, version, sha256: approved } of await readApproved(root, repository.publisher)) {
    const release = await releases.read(tagOf(repository, id, version));
    if (!release) problems.push(report(`${id} ${version} was never published`));
    else if (release.sha256 !== approved)
      problems.push(report(`${id} ${version} has another checksum in its release`));
  }
  return problems;
}

/**
 * What sign.mts stops at although it has a release: a version that the next list
 * would be the first to offer, and that is blocked for the other branch, in either
 * file. It says nothing when the list people get cannot be fetched; sign.mts does
 * then.
 */
export async function checkOffers(options: {
  root: string;
  repository: Repository;
  versions: Published["versions"];
  /** What the other branch has in its blocked.json. */
  otherBlocked: readonly BlockedEntry[];
  releases: Releases;
  cache: string;
  fetch?: typeof fetch;
}): Promise<Problem[]> {
  const { root, repository, versions, otherBlocked, releases, cache } = options;
  const { publisher, branch } = repository;
  // The community has no other branch.
  if (publisher === "community") return [];
  let own: BlockedEntry[];
  try {
    own = parseBlocked(
      JSON.parse(await readFile(path.join(root, "blocked.json"), "utf8")),
      publisher,
    );
  } catch {
    // Reported by `checkLists`.
    return [];
  }
  const blocked = blockedOn(own, branch);
  const onAnyBranch = [...own, ...otherBlocked];
  const blockedThereAlone = (id: string, version: string) =>
    mayNotBeSigned(onAnyBranch, id, version) && !isBlocked(blocked, id, version);
  // Hardly ever any, so the list and the packages are hardly ever read.
  const concerned = [...versions].filter(([id, all]) =>
    all.some((version) => blockedThereAlone(id, version)),
  );
  if (!concerned.length) return [];
  const { current } = await readKeys(root, repository);
  let online: string | undefined;
  try {
    online = await onlineList(repository, options.fetch);
  } catch {
    return [];
  }
  const isOffered = offersOf(online, current);
  const sources = await Promise.all(
    pluginFolders(root, publisher).map((folder) => manifestIn(folder).catch(() => undefined)),
  );
  const problems: string[] = [];
  for (const [id, all] of concerned) {
    if (!all.some((version) => blockedThereAlone(id, version) && !isOffered(id, version))) continue;
    const usable: { version: string; athenaPluginApi: string }[] = [];
    for (const version of all) {
      const tag = tagOf(repository, id, version);
      const release = await releases.read(tag);
      if (!release || isBlocked(blocked, id, version)) continue;
      const bytes = await download(release, tag, cache);
      // Athena takes no package of a retired key, so it is not listed.
      if (checkPackage(bytes, current).state !== "signed") continue;
      const { entry } = readPackage({ url: tag, bytes });
      usable.push(entry);
    }
    const source = sources.find((one) => one?.id === id);
    if (source && !all.includes(source.version))
      usable.push({ version: source.version, athenaPluginApi: source.engines.athenaPluginApi });
    problems.push(
      ...blockedOffers(
        [{ id, versions: keptVersions(usable) }],
        // One without a release is not signed: `checkLists`.
        (_, version) => !all.includes(version) || isOffered(id, version),
        repository,
        onAnyBranch,
      ),
    );
  }
  return problems.map((problem) => ({ plugin: "blocked.json", problem }));
}

/**
 * What is against the files of a community plugin, as the commit has them. Runs
 * nothing and installs nothing.
 */
export async function communityProblems(
  root: string,
  folder: string,
  packagesFrom: readonly string[],
): Promise<string[]> {
  const files = await gitFiles(root, "HEAD", folderName(root, folder));
  // A link may be a file here, so the commit is asked before the folder is.
  const problems = files.length ? fileProblems(files) : [];
  if (problems.length) return problems;
  try {
    await treeHere(root, folder);
  } catch (error) {
    return [(error as Error).message];
  }
  return sourceProblems(folder, files, packagesFrom);
}

export async function checkPlugins(
  root: string,
  origin: { publisher: "phi" } | Repository,
  published: Published,
  options: { cache?: string } = {},
): Promise<Problem[]> {
  const { publisher } = origin;
  const problems: Problem[] = withoutAuthor(root, publisher).map((folder) => ({
    plugin: folderName(root, folder),
    problem: "a plugin has its place at plugins/<author>/<name>",
  }));
  const owners = new Map<string, string>();
  /** The plugin that has it already, which is the second one's problem. */
  const taken = (what: string, plugin: string) => {
    const other = owners.get(what);
    owners.set(what, plugin);
    return other;
  };
  const out = await mkdtemp(path.join(tmpdir(), "check-plugins-"));
  const cache = options.cache ?? path.join(out, "cache");
  const packed: PublishedPackage[] = [];
  try {
    for (const folder of pluginFolders(root, publisher)) {
      const plugin = folderName(root, folder);
      const report = (found: readonly string[]) =>
        problems.push(...found.map((problem) => ({ plugin, problem })));
      try {
        const old = await unchanged(root, folder, origin, published);
        const manifest = old ? old.manifest : await manifestIn(folder);
        const { id, version } = old ?? manifest!;
        const other = taken(id, plugin);
        if (other) report([`${other} has the id ${id} too`]);
        const binding = manifest && pluginBinding(manifest);
        const same = binding && taken(binding, plugin);
        if (same) report([`${same} is for ${binding} too`]);
        const wrong = idProblems(root, folder, publisher, id);
        // The tools may have changed since, and what is published has to go on.
        if (!old)
          wrong.push(
            ...textProblems(manifest!),
            ...(await readmeProblems(folder)),
            ...iconProblems(folder),
            ...(publisher === "community"
              ? await communityProblems(root, folder, origin.packagesFrom)
              : []),
          );
        report(wrong);
        // It would be refused for the same reasons.
        if (wrong.length) continue;
        let now = old;
        if (!now) {
          const tree = publisher === "community" ? await treeHere(root, folder) : undefined;
          const made = await packFor(origin, folder, out, { cache, tree }).catch((error: Error) => {
            throw new Error(`it cannot be packed: ${error.message}`, { cause: error });
          });
          now = {
            id,
            version,
            manifest: manifest!,
            sha256: made.sha256,
            ...(tree && { source: { tree, kind: pluginKind(manifest!) } }),
          };
          if (publisher === "community")
            packed.push({
              url: downloadUrl(origin, id, version),
              bytes: await readFile(made.file),
            });
        }
        report(versionProblems(now, published));
      } catch (error) {
        report([(error as Error).message]);
      }
    }
    if (publisher === "community")
      await refuseLongList(root, origin, nextContents(origin, published, packed)).catch(
        (error: Error) => problems.push({ plugin: "index.json", problem: error.message }),
      );
  } finally {
    await rm(out, { recursive: true, force: true });
  }
  return problems;
}

/** What the next list would be made from, as far as it was read: the newest of each plugin. */
function nextContents(
  repository: Repository,
  { versions, plugins }: Published,
  packed: readonly PublishedPackage[],
) {
  const old = plugins.flatMap(({ id, version, manifest, bytes }) =>
    // One that cannot be read is not listed.
    manifest && bytes ? [{ url: downloadUrl(repository, id, version), bytes }] : [],
  );
  const released = [...versions]
    .filter(([id]) => isOwnId(repository.publisher, id))
    .flatMap(([id, all]) => all.map((version) => ({ id, version })));
  return { packages: [...old, ...packed], released };
}

/** A community plugin as it was published, when its folder is still what that was made from. */
async function unchanged(
  root: string,
  folder: string,
  { publisher }: Origin,
  { plugins }: Published,
): Promise<PublishedPlugin | undefined> {
  if (publisher === "phi") return undefined;
  // What cannot be read here is reported by whoever reads all of it.
  const here = await identityHere(folder).catch(() => undefined);
  const same = plugins.find((item) => item.id === here?.id && item.version === here.version);
  return same && same.source?.tree === (await committedTree(root, folder)) ? same : undefined;
}

function textProblems(manifest: PluginManifest): string[] {
  const { meta } = manifest;
  const problems: string[] = [];
  if (!meta.name.en?.trim()) problems.push("meta.name has no English text");
  if (!meta.summary?.en?.trim()) problems.push("meta.summary has no English text");
  // Another file would be shown without the checks of the icon.
  if (meta.icon && !/^icon\.(?:svg|png)$/.test(meta.icon))
    problems.push("meta.icon must be icon.svg or icon.png");
  for (const { id, name } of providersOf(manifest))
    if (!name.en?.trim()) problems.push(`the name of provider ${id} has no English text`);
  return problems;
}

function versionProblems(
  now: PublishedPlugin,
  { versions, plugins, unapproved = [] }: Published,
): string[] {
  const { id, version, manifest } = now;
  const [latest] = [...(versions.get(id) ?? [])].sort((a, b) => compareVersions(b, a));
  if (latest === undefined) return [];
  const read = (which: string) => plugins.find((item) => item.id === id && item.version === which);
  const same = read(version);
  if (same && (same.source ? same.source.tree !== now.source?.tree : same.sha256 !== now.sha256))
    return [`it changed, but ${version} is published: raise the version above ${latest}`];
  if (same?.retired)
    return [`${version} is signed with a key that was replaced: raise the version above ${latest}`];
  const before = read(latest);
  // It did not change, and nobody is offered the higher version.
  if (same && !before?.manifest) return [];
  const orApprove = (which: string) =>
    unapproved.some((item) => item.id === id && item.version === which)
      ? `, or name ${which} in approved-packages.json if it is ours`
      : "";
  // Two that differ in what follows a + are the same one to Athena.
  if (version !== latest && compareVersions(version, latest) <= 0)
    return [
      `${version} is not above ${latest}, which is published` +
        // With a higher one in the list it would need a new version all the same.
        (!before?.manifest && orApprove(version) ? `: raise the version${orApprove(version)}` : ""),
    ];
  if (before?.source && before.source.kind !== now.source?.kind)
    return [`${latest} is of the kind ${before.source.kind}, which no version may change`];
  if (!before?.manifest)
    return isMajorChange(latest, version)
      ? []
      : [
          `${latest} is published and cannot be compared with: raise the major version` +
            orApprove(latest),
        ];
  let changes: string[];
  try {
    changes = breakingChanges(before.manifest, manifest!);
  } catch (error) {
    // No version may do that.
    return [(error as Error).message];
  }
  if (isMajorChange(latest, version)) return [];
  return changes.map((change) => `${change}: this needs a new major version`);
}

export async function main(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      root: { type: "string", default: "." },
      branch: { type: "string" },
      "other-blocked": { type: "string" },
    },
  });
  const root = path.resolve(values.root);
  const publisher = await readPublisher(root);
  const other = values["other-blocked"];
  if (publisher === "community" && other !== undefined) {
    console.error("Usage: check [--branch main]");
    process.exit(2);
  }
  const repository = await readRepository(root, branchOf(publisher, values.branch));
  const otherBlocked = other === undefined ? [] : await readOtherBlocked(other);
  const releases = githubReleases(repository);
  const cache = path.join(root, ".cache", "releases");
  const published = await readPublished(root, repository, releases, cache);
  const { versions } = published;
  const problems = [
    ...(await checkFiles(root)),
    ...(await checkLists(root, repository, versions, otherBlocked)),
    ...(await checkApproved(root, repository, releases)),
    ...(await checkOffers({ root, repository, versions, otherBlocked, releases, cache })),
    ...(await checkPlugins(root, repository, published, {
      cache: path.join(root, ".cache", "assets"),
    })),
  ];
  for (const { plugin, problem } of problems) console.error(harmless(`${plugin}: ${problem}`));
  if (problems.length) process.exit(1);
  console.log("Every plugin can be published.");
}
