import path from "node:path";
import { committedTree } from "./git-files.mts";
import { download, type Releases } from "./github.mts";
import { identityOf } from "./index.mts";
import { tagOf, type Repository } from "./names.mts";
import { readApproved, readKeys, whoSigned } from "./online.mts";
import { pluginFolders } from "./plugins.mts";
import { identityHere, sourceOf } from "./source.mts";

/**
 * The plugins of the community without those that are published as they are here. The
 * tools may have changed since they were, and nobody makes them again. A release that
 * is not signed by us says nothing, or it could keep a plugin from being tested.
 */
export async function notPublished(
  root: string,
  repository: Repository,
  releases: Releases,
): Promise<string[]> {
  const folders = pluginFolders(root, repository.publisher);
  // Nothing is asked for before there is one.
  const tags = new Set(folders.length ? await releases.tags() : []);
  const found: string[] = [];
  for (const folder of folders) {
    // What is wrong with one that cannot be read says whoever packs it.
    const here = await identityHere(folder).catch(() => undefined);
    const tag = here && tagOf(repository, here.id, here.version);
    const release = tag !== undefined && tags.has(tag) ? await releases.read(tag) : undefined;
    if (release) {
      const bytes = await download(release, tag!, path.join(root, ".cache", "releases"));
      const tree = await treeOfOurs(root, repository, { ...here!, tag: tag!, bytes });
      if (tree && tree === (await committedTree(root, folder))) continue;
    }
    found.push(folder);
  }
  return found;
}

/** The tree a release was made from, or undefined when it is not one of ours of that version. */
async function treeOfOurs(
  root: string,
  repository: Repository,
  release: { id: string; version: string; tag: string; bytes: Uint8Array },
): Promise<string | undefined> {
  const keys = await readKeys(root, repository);
  const approved = await readApproved(root, repository.publisher);
  // Before anything in it is read.
  if (whoSigned(release, keys, approved) !== "current") return undefined;
  const item = { url: release.tag, bytes: release.bytes };
  const { id, version } = identityOf(item);
  return id === release.id && version === release.version ? sourceOf(item).tree : undefined;
}
