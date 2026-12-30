/**
 * Collects what is published and packs what is new, the first step of a release
 * (docs/publishing.md):
 *
 *   release build <work> [--branch staging|main]
 *
 * It has no key and may write nothing. No code of a plugin runs here: that code
 * could change the package of another one.
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { withoutSignature } from "@phi-ai/athena-plugin-sdk/package-format";
import { githubReleases, type Releases } from "./github.mts";
import { identityOf, readPackage, sha256 } from "./index.mts";
import {
  branchOf,
  fileOf,
  readPublisher,
  readRepository,
  readTag,
  tagOf,
  type Repository,
} from "./names.mts";
import { packPlugin } from "./pack.mts";
import { pluginFolders } from "./plugins.mts";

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
