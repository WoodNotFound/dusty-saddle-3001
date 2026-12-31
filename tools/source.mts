/**
 * What a package of the community was made from. A release writes it into the
 * package, and the signature covers it: so nobody has to pack an old one again to
 * see whether its source is still the same, or read its manifest to know its kind.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { unzipSync } from "fflate";
import { committedTree } from "./git-files.mts";
import { identityIn, type PublishedPackage } from "./index.mts";
import { folderName } from "./plugins.mts";

export interface PackageSource {
  /** Of the plugin's folder in git: `treeOf`. */
  tree: string;
  /** Of the plugin, which no version may change. */
  kind: string;
}

export const SOURCE_FILE = "SOURCE.json";

export const sourceText = ({ tree, kind }: PackageSource): string =>
  `${JSON.stringify({ tree, kind }, null, 2)}\n`;

/** Throws when the package does not say it: then nobody can tell what is new. */
export function sourceOf({ url, bytes }: PublishedPackage): PackageSource {
  const file = unzipSync(bytes, { filter: ({ name }) => name === SOURCE_FILE })[SOURCE_FILE];
  if (!file) throw new Error(`${url} has no ${SOURCE_FILE}`);
  let value: Partial<Record<keyof PackageSource, unknown>> | null;
  try {
    value = JSON.parse(new TextDecoder().decode(file));
  } catch {
    throw new Error(`${url}: ${SOURCE_FILE} is not JSON`);
  }
  const { tree, kind } = value ?? {};
  if (typeof tree !== "string" || !/^[0-9a-f]{40,64}$/.test(tree) || typeof kind !== "string")
    throw new Error(`${url}: ${SOURCE_FILE} has no tree or no kind`);
  return { tree, kind };
}

/** The tree of a plugin here. Throws when its files are not those of the commit. */
export async function treeHere(root: string, folder: string): Promise<string> {
  const tree = await committedTree(root, folder);
  if (!tree) throw new Error(`${folderName(root, folder)} has changes that are not committed`);
  return tree;
}

/** The id and the version of a plugin here, also of one that cannot be read whole. */
export const identityHere = async (folder: string): Promise<{ id: string; version: string }> =>
  identityIn(folder, await readFile(path.join(folder, "athena-plugin.json"), "utf8"));
