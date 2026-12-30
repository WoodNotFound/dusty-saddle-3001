import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { refuseOutside } from "./inside.mts";

/** Licenses of packages that say which one they have but do not bring it. */
const SUPPLIED = path.join(import.meta.dirname, "licenses");

const supplied = (name: string) => readFile(path.join(SUPPLIED, `${name}.txt`), "utf8");

/**
 * The folder of a community plugin, which brings the licenses that its dependencies
 * lack, and has all that is read here.
 */
type Alone = string | undefined;

/**
 * The licenses of every npm package that is in the code, from the files the
 * bundler really took. A package without a license file stops the packing.
 */
export async function packageLicenses(
  inputs: readonly string[],
  alone?: Alone,
): Promise<{ title: string; text: string }[]> {
  const packages = new Map<string, string>();
  const checked = new Set<string>();
  const folder = alone === undefined ? SUPPLIED : path.join(alone, "licenses");
  for (const file of inputs) {
    const found = packageRoot(file);
    if (!found || checked.has(found.root)) continue;
    // By its folder: what a package says of itself may be a path to anywhere.
    const { root, name } = found;
    checked.add(root);
    const manifest = path.join(root, "package.json");
    if (alone !== undefined) await refuseOutside(alone, [manifest]);
    const { version, license } = JSON.parse(await readFile(manifest, "utf8")) as {
      version: string;
      license?: string;
    };
    const title = `${name} ${version}`;
    if (packages.has(title)) continue;
    const files = await licenseFiles(root, path.join(folder, `${name}.txt`));
    if (!files.length)
      throw new Error(
        `${title} has no license file. Put its license in ` +
          `${alone === undefined ? "tools/" : ""}licenses/${name}.txt`,
      );
    if (alone !== undefined) await refuseOutside(alone, files);
    const texts = await Promise.all(files.map((one) => readFile(one, "utf8")));
    packages.set(
      title,
      [
        `License: ${license ?? "see below"}`,
        ...texts.map((text) => text.replaceAll("\r\n", "\n").trim()),
      ].join("\n\n"),
    );
  }
  return [...packages]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([title, text]) => ({ title, text }));
}

/** The text of a package's LICENSES.txt. */
export async function licensesOf(inputs: readonly string[], alone?: Alone): Promise<string> {
  const packages = await packageLicenses(inputs, alone);
  const line = "-".repeat(72);
  const part = (title: string, text: string) => ["", line, title, line, "", text.trim()];
  if (alone !== undefined)
    return [
      "This plugin's own code is licensed under the Apache License 2.0, whose text",
      "is at the end of this file. That does not cover the names, logos and icons of",
      "others, which belong to their owners.",
      ...(packages.length ? ["", "The code contains the packages named here."] : []),
      ...packages.flatMap(({ title, text }) => part(title, text)),
      ...part("Apache License 2.0", await supplied("Apache-2.0")),
      "",
    ].join("\n");
  return [
    "This plugin's own code is licensed under the Apache License 2.0, whose text",
    "is at the end of this file.",
    "",
    "That does not cover the names, logos and icons of others, which belong to",
    "their owners. The file NOTICE beside the source of Athena's plugins says where",
    "each icon comes from. Most are from Lobe Icons, whose license",
    `follows.${packages.length ? " The code contains the packages named after it." : ""}`,
    ...part("Lobe Icons", await supplied("lobe-icons")),
    ...packages.flatMap(({ title, text }) => part(title, text)),
    ...part("Apache License 2.0", await supplied("Apache-2.0")),
    "",
  ].join("\n");
}

/** The package a file is from and its folder; none for the plugin's own code. */
function packageRoot(file: string): { root: string; name: string } | undefined {
  const parts = file.split(path.sep);
  const at = parts.lastIndexOf("node_modules");
  if (at < 0) return undefined;
  const depth = parts[at + 1]!.startsWith("@") ? 3 : 2;
  return {
    root: parts.slice(0, at + depth).join(path.sep),
    name: parts.slice(at + 1, at + depth).join("/"),
  };
}

/** The license in a package's folder, or else the one in `instead`; then its notices. */
async function licenseFiles(root: string, instead: string): Promise<string[]> {
  const files = (await readdir(root)).map((file) => path.join(root, file)).sort();
  const named = (pattern: RegExp) => files.filter((file) => pattern.test(path.basename(file)));
  const licenses = named(/^(licen[cs]e|copying)([.-].*)?$/i);
  if (!licenses.length && existsSync(instead)) licenses.push(instead);
  if (!licenses.length) return [];
  return [...licenses, ...named(/^(notice|third_party_notices)([.-].*)?$/i)];
}
