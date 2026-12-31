/**
 * What a pull request has to pass besides the types and the tests:
 *
 *   pnpm check [--branch staging|main] [--other-blocked <file>]
 *   athena-plugin check --static       of the community: without any code of a plugin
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
import { pluginBinding, pluginKind } from "@phi-ai/athena-plugin-sdk/athena-plugin";
import { checkPackage } from "@phi-ai/athena-plugin-sdk/package-format";
import { checkCommit, checkFiles, type Problem } from "./check-files.mts";
import { committedTree } from "./git-files.mts";
import { download, githubReleases, type Releases } from "./github.mts";
import {
  blockedOffers,
  blockedOn,
  goneButNotBlocked,
  isBlocked,
  keptVersions,
  mayNotBeSigned,
  neverPublished,
  notSigned,
  parseBlocked,
  readOtherBlocked,
  readPackage,
  type BlockedEntry,
  type PublishedPackage,
} from "./index.mts";
import {
  branchOf,
  downloadUrl,
  isOwnId,
  readPublisher,
  readRepository,
  tagOf,
  type Origin,
  type Repository,
} from "./names.mts";
import { refuseLongList } from "./next-list.mts";
import { NoKeysYet, offersOf, onlineList, readApproved, readKeys } from "./online.mts";
import { packFor } from "./pack.mts";
import {
  communityId,
  folderName,
  idProblems,
  pluginFolders,
  readManifest,
  withoutAuthor,
} from "./plugins.mts";
import { readPublished, type Published, type PublishedPlugin } from "./published.mts";
import { identityHere, treeHere } from "./source.mts";
import {
  committedProblems,
  shownProblems,
  versionNameProblems,
  versionProblems,
} from "./static-check.mts";
import { harmless } from "./words.mts";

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

/** What stops the first release. After it nothing is compared without the keys. */
async function checkKeys(root: string, repository: Repository): Promise<Problem[]> {
  if (repository.publisher === "phi") return [];
  try {
    await readKeys(root, repository);
  } catch (error) {
    if (!(error instanceof NoKeysYet))
      return [{ plugin: "keys.json", problem: withoutName("keys.json", error as Error) }];
  }
  return [];
}

const withoutName = (file: string, { message }: Error) =>
  message.startsWith(`${file}: `) ? message.slice(file.length + 2) : message;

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

export async function checkPlugins(
  root: string,
  origin: { publisher: "phi" } | Repository,
  published: Published,
  options: {
    cache?: string;
    /** Whether to pack what is new, and of the community to start it. */
    pack?: boolean;
  } = {},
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
            ...(await shownProblems(folder, manifest!)),
            ...(publisher === "community"
              ? [
                  ...versionNameProblems(version),
                  ...(await committedProblems(root, folder, origin.packagesFrom)),
                ]
              : []),
          );
        report(wrong);
        // It would be refused for the same reasons.
        if (wrong.length) continue;
        let now = old;
        if (!now) {
          const tree = publisher === "community" ? await treeHere(root, folder) : undefined;
          now = {
            id,
            version,
            manifest: manifest!,
            sha256: "",
            ...(tree && { source: { tree, kind: pluginKind(manifest!) } }),
          };
          if (options.pack !== false) {
            const made = await packFor(origin, folder, out, { cache, tree }).catch(
              (error: Error) => {
                throw new Error(`it cannot be packed: ${error.message}`, { cause: error });
              },
            );
            now.sha256 = made.sha256;
            if (publisher === "community")
              packed.push({
                url: downloadUrl(origin, id, version),
                bytes: await readFile(made.file),
              });
          }
        }
        report(versionProblems(now, published));
      } catch (error) {
        report([(error as Error).message]);
      }
    }
    if (publisher === "community" && options.pack !== false)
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

/** All that `check` looks at. `cache` is a folder for what is downloaded. */
export async function checkAll(options: {
  root: string;
  repository: Repository;
  otherBlocked?: readonly BlockedEntry[];
  releases: Releases;
  cache: string;
  /** Whether to pack what is new, and of the community to start it. */
  pack?: boolean;
  fetch?: typeof fetch;
}): Promise<Problem[]> {
  const { root, repository, otherBlocked = [], releases, cache, pack } = options;
  const isOurs = repository.publisher === "phi";
  const published = await readPublished(root, repository, releases, path.join(cache, "releases"));
  const { versions } = published;
  return [
    ...(await (isOurs ? checkFiles(root) : checkCommit(root, "HEAD"))),
    ...(await checkKeys(root, repository)),
    ...(await checkLists(root, repository, versions, otherBlocked)),
    ...(await checkApproved(root, repository, releases)),
    ...(await checkOffers({
      root,
      repository,
      versions,
      otherBlocked,
      releases,
      cache: path.join(cache, "releases"),
      fetch: options.fetch,
    })),
    ...(await checkPlugins(root, repository, published, {
      cache: path.join(cache, "assets"),
      pack,
    })),
  ];
}

export async function main(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      root: { type: "string", default: "." },
      branch: { type: "string" },
      "other-blocked": { type: "string" },
      static: { type: "boolean" },
    },
  });
  const root = path.resolve(values.root);
  const publisher = await readPublisher(root);
  const other = values["other-blocked"];
  // Ours are compared by what packing them gives.
  if (publisher === "community" ? other !== undefined : values.static) {
    console.error(
      publisher === "community"
        ? "Usage: check [--static] [--branch main]"
        : "Usage: check [--branch staging|main] [--other-blocked <file>]",
    );
    process.exit(2);
  }
  const repository = await readRepository(root, branchOf(publisher, values.branch));
  const otherBlocked = other === undefined ? [] : await readOtherBlocked(other);
  const problems = await checkAll({
    root,
    repository,
    otherBlocked,
    releases: githubReleases(repository),
    cache: path.join(root, ".cache"),
    pack: !values.static,
  });
  for (const { plugin, problem } of problems) console.error(harmless(`${plugin}: ${problem}`));
  if (problems.length) process.exit(1);
  console.log("Every plugin can be published.");
}
