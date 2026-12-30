/**
 * Collects what is published and packs what is new, the first step of a release
 * (docs/publishing.md):
 *
 *   release build <work> [--branch staging|main]
 *
 * It has no key and may write nothing. No code of a plugin runs here: that code
 * could change the package of another one.
 */
import { generateKeyPairSync } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { sealIndex, withoutSignature } from "@phi-ai/athena-plugin-sdk/package-format";
import { githubReleases, type Releases } from "./github.mts";
import {
  buildIndex,
  identityOf,
  packagesIn,
  parseBlocked,
  readPackage,
  sha256,
  type PublishedPackage,
} from "./index.mts";
import {
  branchOf,
  downloadUrl,
  fileOf,
  isOwnId,
  readPublisher,
  readRepository,
  readTag,
  tagOf,
  type Repository,
} from "./names.mts";
import { readApproved, readKeys, whoSigned } from "./online.mts";
import { packFor, packPlugin } from "./pack.mts";
import { pluginFolders } from "./plugins.mts";
import { identityHere, sourceOf, treeHere } from "./source.mts";

/** Fills `published/` with every package of the branch and `unsigned/` with new ones. */
export async function buildRelease(options: {
  work: string;
  root: string;
  repository: Repository;
  releases: Releases;
  /** Where downloads are kept, by their SHA-256. */
  cache: string;
}): Promise<string[]> {
  const { work, root, repository, releases, cache } = options;
  const published = path.join(work, "published");
  const unsigned = path.join(work, "unsigned");
  for (const folder of [published, unsigned]) {
    await rm(folder, { recursive: true, force: true });
    await mkdir(folder, { recursive: true });
  }
  const tags = new Set<string>();
  for (const tag of await releases.tags()) {
    if (!readTag(repository, tag)) continue;
    const release = await releases.read(tag);
    if (!release) continue;
    const bytes = await download(release, tag, cache);
    const { id, version } = identityOf({ url: tag, bytes });
    if (tagOf(repository, id, version) !== tag)
      throw new Error(`release ${tag} holds ${id} ${version}`);
    // One of the community may be too old to be read, which sign.mts sees to.
    if (repository.publisher === "phi") readPackage({ url: tag, bytes });
    tags.add(tag);
    await writeFile(path.join(published, fileOf(id, version)), bytes);
  }
  if (repository.publisher === "community")
    return buildCommunity({ work, root, repository, tags, cache });
  const added: string[] = [];
  // Also one that did not change: packing it again is what tells.
  for (const folder of pluginFolders(root, repository.publisher)) {
    const {
      file,
      id,
      version,
      sha256: packed,
    } = await packPlugin(folder, unsigned, {
      cache: path.join(cache, "assets"),
      load: false,
    });
    const tag = tagOf(repository, id, version);
    if (!tags.has(tag)) {
      added.push(tag);
      continue;
    }
    await rm(file);
    const there = await readFile(path.join(published, fileOf(id, version)));
    if (sha256(withoutSignature(there)) !== packed)
      throw new Error(`${id} changed, but ${version} is published: raise its version`);
  }
  return added;
}

const ABOUT = `The packages of a release, handed from one step to the next.
published/ has those that have a release already, unsigned/ the new ones.
Either may be empty.
`;

/**
 * The new packages of the community. One that is published is not looked into: the
 * tools may have changed since, and its source is told by the tree it was made from.
 */
async function buildCommunity(options: {
  work: string;
  root: string;
  repository: Repository & { publisher: "community" };
  /** Of what is in `published/`. */
  tags: ReadonlySet<string>;
  cache: string;
}): Promise<string[]> {
  const { work, root, repository, tags, cache } = options;
  // A step that has no file to hand on is taken for one that failed.
  await writeFile(path.join(work, "README.txt"), ABOUT);
  const added: string[] = [];
  for (const folder of pluginFolders(root, "community")) {
    const { id, version } = await identityHere(folder);
    const tree = await treeHere(root, folder);
    const tag = tagOf(repository, id, version);
    if (!tags.has(tag)) {
      await packFor(repository, folder, path.join(work, "unsigned"), {
        cache: path.join(cache, "assets"),
        tree,
      });
      added.push(tag);
      continue;
    }
    const bytes = await readFile(path.join(work, "published", fileOf(id, version)));
    if (sourceOf({ url: tag, bytes }).tree !== tree)
      throw new Error(`${id} changed, but ${version} is published: raise its version`);
  }
  await refuseLongList(work, root, repository);
  return added;
}

/**
 * Throws when the list with the new packages would be too long to be signed. A
 * single plugin can do that to everybody, with a package that is right by itself.
 */
async function refuseLongList(work: string, root: string, repository: Repository): Promise<void> {
  let index: object;
  try {
    index = await nextList(work, root, repository);
  } catch {
    // Whatever else is wrong stops sign.mts, which says it and knows the keys.
    return;
  }
  const { privateKey } = generateKeyPairSync("ed25519");
  try {
    // As long as with the real key.
    sealIndex(JSON.stringify(index), "primary", privateKey);
  } catch (error) {
    throw new Error("the list would be over 5 MB, which is all that Athena reads", {
      cause: error,
    });
  }
}

async function nextList(work: string, root: string, repository: Repository): Promise<object> {
  const packages: PublishedPackage[] = [];
  const released: { id: string; version: string }[] = [];
  const old = await packagesIn(work, "published");
  if (old.length) {
    const keys = await readKeys(root, repository);
    const approved = await readApproved(root, repository.publisher);
    for (const { file, bytes } of old) {
      const { id, version } = identityOf({ url: file, bytes });
      if (isOwnId(repository.publisher, id)) released.push({ id, version });
      const item = { url: downloadUrl(repository, id, version), bytes };
      if (whoSigned({ id, version, bytes }, keys, approved) === "current" && canBeRead(item))
        packages.push(item);
    }
  }
  for (const { file, bytes } of await packagesIn(work, "unsigned")) {
    const { id, version } = identityOf({ url: file, bytes });
    packages.push({ url: downloadUrl(repository, id, version), bytes });
  }
  const now = new Date();
  return buildIndex({
    packages,
    released,
    repository,
    blocked: parseBlocked(
      JSON.parse(await readFile(path.join(root, "blocked.json"), "utf8")),
      repository.publisher,
    ),
    order: [],
    serial: Math.floor(now.getTime() / 1000),
    publishedAt: now.toISOString(),
  }).index;
}

function canBeRead(item: PublishedPackage): boolean {
  try {
    return Boolean(readPackage(item));
  } catch {
    return false;
  }
}

export async function download(
  release: { sha256: string; bytes(): Promise<Uint8Array> },
  tag: string,
  cache: string,
): Promise<Uint8Array> {
  const kept = path.join(cache, release.sha256);
  const before = await readFile(kept).catch(() => undefined);
  if (before && sha256(before) === release.sha256) return before;
  const bytes = await release.bytes();
  if (sha256(bytes) !== release.sha256) throw new Error(`the download of ${tag} is damaged`);
  await mkdir(cache, { recursive: true });
  await writeFile(kept, bytes);
  return bytes;
}

export async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { root: { type: "string", default: "." }, branch: { type: "string" } },
  });
  const [command, work] = positionals;
  const root = path.resolve(values.root);
  if (!work || command !== "build") {
    console.error("Usage: release build <work folder> [--branch staging|main]");
    process.exit(2);
  }
  const repository = await readRepository(root, branchOf(await readPublisher(root), values.branch));
  const added = await buildRelease({
    work,
    root,
    repository,
    releases: githubReleases(repository),
    cache: path.join(root, ".cache", "releases"),
  });
  console.log(added.length ? added.join("\n") : "No new version.");
}
