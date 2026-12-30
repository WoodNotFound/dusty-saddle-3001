/** What is published of the plugins, as a change of them has to be compared with it. */
import type { PluginManifest } from "@phi-ai/athena-plugin-sdk/athena-plugin";
import { withoutSignature } from "@phi-ai/athena-plugin-sdk/package-format";
import { compareVersions } from "@phi-ai/athena-plugin-sdk/version";
import { download, type Releases } from "./github.mts";
import { identityOf, sha256 } from "./index.mts";
import { readTag, tagOf, type Repository } from "./names.mts";
import { readApproved, readKeys, readPublishedPackage, whoSigned } from "./online.mts";
import { pluginFolders } from "./plugins.mts";
import { identityHere, sourceOf, type PackageSource } from "./source.mts";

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
  /** The plugins to compare, by themselves those of the folder. */
  sources?: readonly { id: string; version: string }[],
  /** What is left out, in words. */
  say?: (line: string) => void,
): Promise<Published> {
  const versions = new Map<string, string[]>();
  for (const tag of await releases.tags()) {
    const name = readTag(repository, tag);
    if (name) versions.set(name.id, [...(versions.get(name.id) ?? []), name.version]);
  }
  // Before the first release there are no keys either.
  if (!versions.size || sources?.length === 0) return { versions, plugins: [] };
  const keys = await readKeys(root, repository);
  const approved = await readApproved(root, repository.publisher);
  const plugins: PublishedPlugin[] = [];
  const unapproved: { id: string; version: string }[] = [];
  const asked = sources ?? (await sourcesHere(root, repository));
  for (const id of new Set(asked.map((source) => source.id))) {
    const all = [...(versions.get(id) ?? [])].sort((a, b) => compareVersions(b, a));
    for (const version of all)
      if (
        version === all[0] ||
        asked.some((source) => source.id === id && source.version === version)
      ) {
        const tag = tagOf(repository, id, version);
        const release = await releases.read(tag);
        if (!release) throw new Error(`release ${tag} has no package`);
        const bytes = await download(release, tag, cache);
        const item = { url: tag, bytes, ...identityOf({ url: tag, bytes }) };
        if (tagOf(repository, item.id, item.version) !== tag)
          throw new Error(`release ${tag} holds ${item.id} ${item.version}`);
        const signer = whoSigned(item, keys, approved);
        if (!signer) throw new Error(`release ${tag} is not signed by us`);
        const read = readPublishedPackage(repository, item, signer, say);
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

/** A manifest that cannot be read is reported by `checkPlugins`. */
async function sourcesHere(root: string, { publisher }: Repository) {
  const all = pluginFolders(root, publisher).map((folder) =>
    identityHere(folder).catch(() => undefined),
  );
  return (await Promise.all(all)).filter((source) => source !== undefined);
}
