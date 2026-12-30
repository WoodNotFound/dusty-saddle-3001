/**
 * The checks that need no code of a plugin: they read its files, and nothing of it is
 * installed, packed or loaded. `check` asks them before it does that. `check --static`
 * and the rules for a pull request ask nothing else.
 */
import { providersOf, type PluginManifest } from "@phi-ai/athena-plugin-sdk/athena-plugin";
import { compareVersions, isMajorChange } from "@phi-ai/athena-plugin-sdk/version";
import { breakingChanges } from "./compatibility.mts";
import { fileProblems, gitFiles } from "./git-files.mts";
import { iconProblems } from "./icon.mts";
import { sourceProblems } from "./install.mts";
import { mixesScripts } from "./names-alike.mts";
import { folderName, readmeProblems } from "./plugins.mts";
import type { Published, PublishedPlugin } from "./published.mts";
import { treeHere } from "./source.mts";
import { shown } from "./words.mts";

/** Of what a plugin says of itself, and shows before it is installed. */
export async function shownProblems(folder: string, manifest: PluginManifest): Promise<string[]> {
  return [
    ...textProblems(manifest),
    ...(await readmeProblems(folder)),
    ...iconProblems(folder, manifest.meta.icon),
  ];
}

function textProblems(manifest: PluginManifest): string[] {
  const { meta } = manifest;
  const problems: string[] = [];
  if (!meta.name.en?.trim()) problems.push("meta.name has no English text");
  if (!meta.summary?.en?.trim()) problems.push("meta.summary has no English text");
  for (const name of new Set(Object.values(meta.name)))
    if (mixesScripts(name))
      problems.push(
        `meta.name ${shown(name)} has letters of scripts that look alike in one word: ` +
          "put a space or a hyphen between them",
      );
  for (const { id, name } of providersOf(manifest))
    if (!name.en?.trim()) problems.push(`the name of provider ${id} has no English text`);
  return problems;
}

/**
 * What is against a version of the community as the name of a release, a tag and a file.
 * GitHub would refuse one that Git takes no tag of, once the package is signed.
 */
export const versionNameProblems = (version: string): string[] =>
  version.length <= 32 &&
  /^\d+\.\d+\.\d+(-[a-z0-9]+(\.[a-z0-9]+)*)?$/.test(version) &&
  !version.endsWith(".lock")
    ? []
    : [
        `${shown(version)} is no version for a plugin of the community: it must be like 1.2.3 ` +
          "or 1.2.3-beta.1, with small letters and digits, and at most 32 characters",
      ];

/**
 * What is against the files of a community plugin, as the commit has them. Runs
 * nothing and installs nothing.
 */
export async function committedProblems(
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

export function versionProblems(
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
