/**
 * Installs what a community plugin depends on, in a copy of its folder. No code of
 * the plugin or of a package runs, and pnpm sees nothing of the repository.
 */
import { execFile } from "node:child_process";
import { copyFile, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { ASSETS, largeFiles, parseAssets } from "./assets.mts";
import { fileProblems, filesOnDisk, type GitFile } from "./git-files.mts";
import { installedProblems } from "./installed.mts";
import { dependencyProblems, lockfileToInstall, PNPM } from "./lockfile.mts";
import { quoted } from "./words.mts";

const [MANIFEST, LOCKFILE] = ["package.json", "pnpm-lock.yaml"] as const;
const MAX_MANIFEST_BYTES = 64 * 1024;

/** All that pnpm is told of this process: where things are, and how to reach npm. */
const NEEDED = [
  "PATH HOME TMPDIR COREPACK_HOME".split(" "),
  "HTTPS_PROXY HTTP_PROXY NO_PROXY https_proxy http_proxy no_proxy".split(" "),
].flat();

const OPTIONS = [
  "--frozen-lockfile",
  "--ignore-scripts",
  "--ignore-workspace",
  "--ignore-pnpmfile",
  // What follows is so by itself, unless whoever runs this has other settings.
  // A package that is new on npm may be a stolen one, until somebody has noticed.
  "--config.minimum-release-age=1440",
  // The files are the plugin's alone, so its tests cannot change them for others.
  "--config.enable-global-virtual-store=false",
  "--config.package-import-method=clone-or-copy",
  // Where installed.mts looks for what each package gets.
  "--config.node-linker=isolated",
  "--config.virtual-store-dir=node_modules/.pnpm",
  // Or a package that only tries whether it has another one would find it anywhere.
  "--config.hoist=false",
  "--config.update-notifier=false",
];

/**
 * What is against a plugin before anything is installed, of its files as a commit
 * or a folder has them. Runs nothing and fetches nothing.
 */
export async function sourceProblems(
  folder: string,
  files: readonly GitFile[],
  packagesFrom: readonly string[],
): Promise<string[]> {
  const problems = fileProblems(files);
  for (const name of [MANIFEST, LOCKFILE])
    if (!files.some((file) => file.path === name)) problems.push(`${name} is missing`);
  // A few with huge names would make the list too long for everybody.
  const about = await stat(path.join(folder, "athena-plugin.json")).catch(() => undefined);
  if (about && about.size > MAX_MANIFEST_BYTES)
    problems.push("athena-plugin.json is over 64 KB, which is all that it may have");
  if (problems.length) return problems;
  const read = (name: string) => readFile(path.join(folder, name), "utf8");
  const names = files.map((file) => file.path);
  problems.push(...(await largeFiles(folder, names)));
  if (names.includes(ASSETS))
    try {
      parseAssets(await read(ASSETS));
    } catch (error) {
      problems.push((error as Error).message);
    }
  problems.push(...dependencyProblems(await read(MANIFEST), await read(LOCKFILE), packagesFrom));
  return problems;
}

/**
 * Copies the folder to `into`, which must not be there yet, and installs there, once
 * neither its files nor `dependencyProblems` say anything against it. Stops when a package
 * got what it does not ask for. Returns the copy.
 */
export async function installPlugin(
  folder: string,
  into: string,
  packagesFrom: readonly string[],
  signal?: AbortSignal,
): Promise<string> {
  const files = await filesOnDisk(folder);
  const problems = await sourceProblems(folder, files, packagesFrom);
  if (problems.length) throw new Error(problems.join("; "));

  await mkdir(into);
  const copy = await realpath(into);
  for (const { path: name } of files) {
    await mkdir(path.dirname(path.join(copy, name)), { recursive: true });
    await copyFile(path.join(folder, name), path.join(copy, name));
  }
  const read = (name: string) => readFile(path.join(copy, name), "utf8");
  const [manifest, lockfile] = [await read(MANIFEST), await read(LOCKFILE)];
  // Both as they were read here, so that pnpm does not read them in another way.
  await writeFile(
    path.join(copy, MANIFEST),
    JSON.stringify({ ...JSON.parse(manifest), packageManager: `pnpm@${PNPM}` }),
  );
  await writeFile(path.join(copy, LOCKFILE), lockfileToInstall(lockfile));
  const version = (await pnpm(copy, ["--version"], signal)).trim();
  if (version !== PNPM)
    throw new Error(`pnpm ${PNPM} is needed to install a plugin, and here it is ${version}`);
  await pnpm(copy, ["install", ...OPTIONS], signal);
  const wrong = await installedProblems(copy, lockfile);
  if (wrong.length) throw new Error(wrong.map((one) => `pnpm-lock.yaml: ${one}`).join("; "));
  return copy;
}

async function pnpm(cwd: string, args: readonly string[], signal?: AbortSignal): Promise<string> {
  const env = Object.fromEntries(
    NEEDED.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])),
  );
  // Or it would want to add itself to the lockfile, which may not change.
  env.pnpm_config_pm_on_fail = "ignore";
  try {
    const { stdout } = await promisify(execFile)("pnpm", args, {
      cwd,
      env,
      signal,
      timeout: 10 * 60_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    const { code, stdout = "", stderr = "" } = error as { [name: string]: string | undefined };
    if (code === "ENOENT") throw new Error(`pnpm ${PNPM} is needed to install a plugin`);
    throw new Error(`pnpm could not install it:\n${quoted(`${stdout}\n${stderr}`)}`);
  }
}
