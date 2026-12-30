import path from "node:path";
import { committedTree } from "./git-files.mts";
import { download, type Releases } from "./github.mts";
import { tagOf, type Repository } from "./names.mts";
import { pluginFolders } from "./plugins.mts";
import { identityHere, sourceOf } from "./source.mts";

/**
 * The plugins of the community without those that are published as they are here. The
 * tools may have changed since they were, and nobody makes them again.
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
      if (sourceOf({ url: tag!, bytes }).tree === (await committedTree(root, folder))) continue;
    }
    found.push(folder);
  }
  return found;
}
