/**
 * The files at the top of the community's repository that say how pnpm installs the tools
 * there. What is installed runs beside the key, so nothing may say it but the manifest and
 * the lockfile, which `toolsProblems` compares with what we released.
 */
import { isDeepStrictEqual } from "node:util";
import type { Changes } from "./changes.mts";
import { gitFiles } from "./git-files.mts";
import { documentsOf } from "./lockfile.mts";
import { textIn } from "./text-in.mts";
import { shown } from "./words.mts";

export const WORKSPACE = "pnpm-workspace.yaml";

/**
 * Settings of pnpm and corepack, code that pnpm runs, another manifest or lockfile, and
 * packages that are there already, which pnpm would leave as they are.
 */
const OBEYED = /^(?:\.?pnpm|\.npmrc$|\.corepack|package\.|node_modules$)/i;
const NEEDED = ["package.json", "pnpm-lock.yaml", WORKSPACE];

/** Without this pnpm ends the installation, since esbuild wants to run a script. */
const SETTINGS = { allowBuilds: { esbuild: false } };

export async function topProblems(
  repository: string,
  commit: string,
  { others }: Changes,
): Promise<string[]> {
  const tops = new Set(others.map((file) => file.split("/")[0]!));
  const there = new Set(
    (await gitFiles(repository, commit)).map(({ path }) => path.split("/")[0]!),
  );
  const problems = [...tops]
    .filter((name) => OBEYED.test(name) && !NEEDED.includes(name) && there.has(name))
    .map((name) => `${shown(name)} may not be at the top: pnpm would go by it`);
  if (NEEDED.some((name) => tops.has(name)) && !(await isRight(repository, commit)))
    problems.push(
      `${WORKSPACE} must have \`allowBuilds: { esbuild: false }\` and nothing else, ` +
        "or the tools cannot be installed",
    );
  return problems;
}

async function isRight(repository: string, commit: string): Promise<boolean> {
  try {
    const documents = documentsOf((await textIn(repository, commit, WORKSPACE)) ?? "");
    return isDeepStrictEqual(documents, [SETTINGS]);
  } catch {
    return false;
  }
}
