import { globSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import {
  ManifestError,
  parseManifest,
  type PluginManifest,
} from "@phi-ai/athena-plugin-sdk/athena-plugin";
import { PLUGIN_LANGUAGES } from "@phi-ai/athena-plugin-sdk/store-index";
import { isOwnId, type Publisher } from "./names.mts";
import { shown } from "./words.mts";

/** Every plugin of the repository. One of the community is in the folder of its author. */
export function pluginFolders(root: string, publisher: Publisher): string[] {
  const folders = publisher === "phi" ? "plugins/*" : "plugins/*/*";
  return globSync(`${folders}/athena-plugin.json`, { cwd: root })
    .map((file) => path.join(root, path.dirname(file)))
    .sort();
}

/** Folders with a plugin that `pluginFolders` leaves out, since no author has them. */
export const withoutAuthor = (root: string, publisher: Publisher): string[] =>
  publisher === "community" ? pluginFolders(root, "phi") : [];

/** A plugin's folder as it is shown, from the top of the repository. */
export const folderName = (root: string, folder: string): string =>
  path.relative(root, folder).split(path.sep).join("/");

/** The one id a community plugin may have: its folder says it. */
export const communityId = (root: string, folder: string): string =>
  `community.${folderName(root, folder).split("/").slice(1).join(".")}`;

/** What is wrong with the names of its folders alone, as `folderName` has it. */
export const folderProblems = (folder: string): string[] =>
  folder
    .split("/")
    .slice(1)
    .filter((name) => !/^[a-z0-9][a-z0-9-]*$/.test(name))
    .map((name) => `the folder ${shown(name)} may have only a-z, 0-9 and -`);

/**
 * What is wrong with the id of a plugin and the names of its folders. Both the
 * check and the signing ask: a key is for the plugins of its repository alone.
 */
export function idProblems(
  root: string,
  folder: string,
  publisher: Publisher,
  id: string,
): string[] {
  const problems = folderProblems(folderName(root, folder));
  if (publisher === "community") {
    const expected = communityId(root, folder);
    if (id !== expected) problems.push(`its id must be ${expected}`);
  } else if (!isOwnId(publisher, id)) problems.push("its id must start with ai.phi.");
  return problems;
}

/** Athena shows no more of one, and downloads none that is longer. */
const MAX_README_BYTES = 256 * 1024;

/** README.md in English, and any of the other languages Athena has. */
export async function readmeProblems(folder: string): Promise<string[]> {
  const names = (await readdir(folder)).filter((name) => /^readme/i.test(name));
  const known = PLUGIN_LANGUAGES.filter((language) => language !== "en");
  const problems = names
    .filter(
      (name) => name !== "README.md" && !known.some((language) => name === `README.${language}.md`),
    )
    .map(
      (name) =>
        `${name} is not read: a translation is README.<language>.md, with one of ${known.join(", ")}`,
    );
  for (const name of names)
    if ((await stat(path.join(folder, name))).size > MAX_README_BYTES)
      problems.push(`${name} is over 256 KB, which is all that is shown`);
  if (!names.includes("README.md")) problems.unshift("README.md is missing");
  return problems;
}

/** The one file a package's code is in. */
export const ENTRY = "index.mjs";

/** What a package has as its athena-plugin.json, from the source's. */
export function packedManifest(text: string): string {
  const manifest = JSON.parse(text);
  return `${JSON.stringify(
    manifest.main === undefined ? manifest : { ...manifest, main: ENTRY },
    null,
    2,
  )}\n`;
}

/** Held to all that an installing Athena would ask of it. */
export function readManifest(text: string): PluginManifest {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("athena-plugin.json is not JSON");
  }
  const parsed = parseManifest(json, { mode: "install", trusted: true });
  if (parsed instanceof ManifestError) throw new Error(`athena-plugin.json: ${parsed.message}`);
  if (parsed.warnings.length) throw new Error(`athena-plugin.json: ${parsed.warnings.join("; ")}`);
  return parsed.manifest;
}
