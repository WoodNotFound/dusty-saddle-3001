/**
 * Tests plugins of the community, each with its own dependencies and nothing else:
 *
 *   test plugins/ada/notes     these
 *   test --all                 those that are not published as they are here
 */
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { build } from "esbuild";
import { aloneIn, BANNER } from "./bundle.mts";
import { inChild } from "./child.mts";
import { filesOnDisk } from "./git-files.mts";
import { githubReleases } from "./github.mts";
import { installPlugin } from "./install.mts";
import { readRepository } from "./names.mts";
import { notPublished } from "./new-plugins.mts";
import { packPlugin } from "./pack.mts";
import { folderName } from "./plugins.mts";
import { startPackage } from "./start.mts";
import { harmless, shown } from "./words.mts";

const TIMEOUT = 5 * 60_000;
const IS_TEST = /\.test\.[cm]?[jt]sx?$/;

/** Throws unless the package starts and every file with tests passes. Says what passed. */
export async function testPlugin(
  packagesFrom: readonly string[],
  folder: string,
  options: { cache: string; timeout?: number },
): Promise<string[]> {
  const { cache, timeout } = options;
  const files = (await filesOnDisk(folder))
    .map((file) => file.path)
    .filter((name) => IS_TEST.test(name));
  if (!files.length) throw new Error("it has no test: add a file such as src/index.test.ts");
  const work = await mkdtemp(path.join(await realpath(tmpdir()), "athena-test-"));
  try {
    const copy = await installPlugin(folder, path.join(work, "plugin"), packagesFrom);
    // Before its tests, which could change the copy.
    const packed = await packPlugin(copy, path.join(work, "package"), { cache, alone: true });
    await startPackage(packed.file, { timeout });
    const passed: string[] = [];
    for (const name of files) {
      const count = await passedIn(copy, name, timeout).catch((error: Error) => {
        throw new Error(`${shown(name)}: ${error.message}`, { cause: error });
      });
      passed.push(`${shown(name)}: ${count} passed`);
    }
    return passed;
  } finally {
    await rm(work, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** Runs one file, as JavaScript beside it, so that it finds what it looks for there. */
async function passedIn(copy: string, name: string, timeout = TIMEOUT): Promise<number> {
  const file = path.join(copy, `${name}.mjs`);
  await build({
    entryPoints: [path.join(copy, name)],
    absWorkingDir: copy,
    outfile: file,
    bundle: true,
    // Those the plugin has installed.
    packages: "external",
    format: "esm",
    platform: "node",
    target: "node24",
    banner: BANNER,
    sourcemap: "inline",
    logLevel: "silent",
    ...aloneIn(copy),
  });
  const { passed } = await inChild({ kind: "test", file }, { cwd: copy, timeout });
  return passed;
}

export async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { all: { type: "boolean" }, root: { type: "string", default: "." } },
  });
  const root = path.resolve(values.root);
  if (!values.all && !positionals.length) {
    console.error("Usage: test <plugin folder>... | --all");
    process.exit(2);
  }
  const repository = await readRepository(root, "main");
  if (repository.publisher === "phi")
    throw new Error("only plugins of the community are tested one by one: run the tests here");
  const folders = values.all
    ? await notPublished(root, repository, githubReleases(repository))
    : positionals.map((folder) => path.resolve(folder));
  const cache = path.join(root, ".cache", "assets");
  for (const folder of folders) {
    // Nobody has looked at its name yet.
    const plugin = shown(folderName(root, folder));
    try {
      for (const line of await testPlugin(repository.packagesFrom, folder, { cache }))
        console.log(harmless(`${plugin}: ${line}`));
    } catch (error) {
      // The others are tested all the same.
      console.error(harmless(`${plugin}: ${(error as Error).message}`));
      process.exitCode = 1;
    }
  }
}
