/**
 * New tools for the community's repository. Its `release/` and its lockfile decide what
 * runs with the signing key, so nobody writes them: they are what our own released
 * package has. The package is only read here, as data.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { compareVersions } from "@phi-ai/athena-plugin-sdk/version";
import type { Changes } from "./changes.mts";
import { filesOnDisk, gitFiles, type GitFile } from "./git-files.mts";
import { readLockedTools } from "./lockfile.mts";
import type { Download } from "./rules.mts";
import { textIn } from "./text-in.mts";
import { WORKSPACE } from "./top-files.mts";
import { shown } from "./words.mts";

/** In the package's `release/`, beside the scripts, and not in the community's. */
export const LOCKED = "locked.json";

/** What `release/locked.json` has: the checksum of each package, by its name and version. */
export interface Locked {
  /** All that the tools bring with them, for every computer. */
  packages: Record<string, string>;
  /** What pnpm notes of itself. */
  pnpm: Record<string, string>;
}

export const touchesTools = (file: string): boolean =>
  ["package.json", "pnpm-lock.yaml", WORKSPACE].includes(file) || file.startsWith("release/");

export async function toolsProblems(options: {
  repository: string;
  commit: string;
  changes: Changes;
  /** Of main: the repositories that our packages are from. */
  packagesFrom: readonly string[];
  download?: Download;
}): Promise<string[]> {
  const { repository, commit, changes, packagesFrom, download = fetched } = options;
  const more = [
    ...changes.others.filter((file) => !touchesTools(file)),
    ...changes.plugins,
    ...changes.owners.map((author) => `plugins/${author}/owners.json`),
  ];
  if (more.length)
    return [`new tools come in a pull request of their own, without ${more.map(shown).join(", ")}`];
  const [manifest, lockfile] = await Promise.all(
    ["package.json", "pnpm-lock.yaml"].map((name) => textIn(repository, commit, name)),
  );
  if (manifest === undefined) return ["package.json is missing"];
  if (lockfile === undefined) return ["pnpm-lock.yaml is missing"];
  const { problems, tools, packages, pnpm } = readLockedTools(manifest, lockfile, packagesFrom);
  if (problems.length) return problems;
  if (!tools) return ["pnpm-lock.yaml does not have the tools"];

  const bytes = await download(tools.url);
  const checksum = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  if (checksum !== tools.integrity)
    return [`pnpm-lock.yaml: ${tools.url} has another checksum than the released package`];
  const work = await mkdtemp(path.join(tmpdir(), "tools-package-"));
  try {
    const folder = await unpackRelease(bytes, work);
    const files = await filesOnDisk(folder);
    const locked = JSON.parse(await readFile(path.join(folder, LOCKED), "utf8")) as Locked;
    return [
      ...lockedProblems(packages, locked.packages),
      // It is not there when package.json does not name a pnpm.
      ...(Object.keys(pnpm).length ? lockedProblems(pnpm, locked.pnpm) : []),
      ...releaseProblems(
        await gitFiles(repository, commit, "release"),
        files.filter((file) => file.path !== LOCKED),
      ),
    ];
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function fetched(url: string): Promise<Uint8Array> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

/** Going back can be right, when the new ones do not work. */
export async function olderTools(
  repository: string,
  base: string,
  commit: string,
): Promise<string[]> {
  const [before, now] = await Promise.all(
    [base, commit].map(async (one) => {
      const text = await textIn(repository, one, "package.json").catch(() => undefined);
      return /\/tools-v(\d+\.\d+\.\d+)\//.exec(text ?? "")?.[1];
    }),
  );
  return before && now && compareVersions(now, before) < 0
    ? [`the tools ${now} are older than those on main, ${before}`]
    : [];
}

/** The folder `release` of the package. Nothing else of it is written. */
async function unpackRelease(bytes: Uint8Array, work: string): Promise<string> {
  const file = path.join(work, "tools.tgz");
  const into = path.join(work, "files");
  await mkdir(into);
  await writeFile(file, bytes);
  try {
    await promisify(execFile)("tar", ["-xzf", file, "-C", into, "package/release"]);
  } catch (error) {
    throw new Error("the package of the tools has no folder release", { cause: error });
  }
  return path.join(into, "package", "release");
}

function lockedProblems(here: Record<string, string>, ours: Record<string, string>): string[] {
  const ids = [...new Set([...Object.keys(here), ...Object.keys(ours ?? {})])].sort();
  return ids
    .filter((id) => here[id] !== ours?.[id])
    .map((id) => `pnpm-lock.yaml: ${id} is not the one that the tools were released with`);
}

function releaseProblems(here: readonly GitFile[], ours: readonly GitFile[]): string[] {
  const find = (files: readonly GitFile[], name: string) => {
    const file = files.find((one) => one.path === name);
    // Of a package nobody sees whether a file can be run.
    return file && { sha: file.sha, isFile: file.mode.startsWith("100") };
  };
  const names = [...new Set([...here, ...ours].map((file) => file.path))].sort();
  return names
    .filter((name) => {
      const [mine, theirs] = [find(here, name), find(ours, name)];
      return !mine?.isFile || !isDeepStrictEqual(mine, theirs);
    })
    .map((name) => `release/${shown(name)} is not the one of the released tools`);
}
