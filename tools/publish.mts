/**
 * The steps that may write to the repository and its site. Like sign.mts they
 * run from one committed file, `tools/dist/publish.mjs`, with nothing installed:
 *
 *   publish upload <work>         uploads the packages in `signed/`
 *   publish ready <work>          stops unless `site/` may replace what is online
 *   publish place <work> <site>   puts `site/` into a checkout of the branch `site`
 *                                 … which then becomes the site …
 *   publish confirm <work>        waits until people get the new list
 *
 * Each can be run again. Until the site changes, people have the list from
 * before.
 */
import { cp, lstat, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { githubReleases, type Releases } from "./github.mts";
import { packagesIn, readPackage, sha256 } from "./index.mts";
import { folderOf, publishingBranch, readRepository, tagOf, type Repository } from "./names.mts";
import { mayReplace, onlineList, readKeys, type OurKeys } from "./online.mts";

/** Uploads `signed/`. What is there from a run that broke off is used again. */
export async function uploadPackages(options: {
  work: string;
  repository: Repository;
  releases: Releases;
}): Promise<string[]> {
  const { work, repository, releases } = options;
  const uploaded: string[] = [];
  for (const { file, bytes } of await packagesIn(work, "signed")) {
    const { id, manifest } = readPackage({ url: file, bytes });
    const tag = tagOf(repository, id, manifest.version);
    const expected = sha256(bytes);
    const isThere = async () => {
      const release = await releases.read(tag);
      if (!release) return false;
      if (release.name !== file || release.sha256 !== expected)
        throw new Error(`release ${tag} is there with another package`);
      return true;
    };
    if (await isThere()) continue;
    await releases.create(tag, file, bytes);
    if (!(await isThere())) throw new Error(`release ${tag} did not appear`);
    uploaded.push(tag);
  }
  return uploaded;
}

const newList = (work: string) => readFile(path.join(work, "site", "v1", "index.json"), "utf8");

/**
 * An old run that is started again has an old list, which would free the
 * versions that were blocked since.
 */
export async function readyToDeploy(options: {
  work: string;
  repository: Repository;
  keys: OurKeys;
  fetch?: typeof fetch;
}): Promise<void> {
  const { work, repository, keys } = options;
  mayReplace(await onlineList(repository, options.fetch), await newList(work), keys);
}

/**
 * Puts the new list in the place of the old one in `site`, a checkout of the
 * branch that has the whole site. The other branch's part stays as it is.
 */
export async function placeSite(options: {
  work: string;
  site: string;
  repository: Repository;
  keys: OurKeys;
}): Promise<void> {
  const { work, site, repository, keys } = options;
  const list = `${folderOf(repository.branch)}v1`;
  const there = path.join(site, list);
  // A link would lead to the other branch's part, or out of the site.
  for (const name of new Set([list.split("/")[0]!, list])) {
    const file = await lstat(path.join(site, name)).catch(orMissing);
    if (file?.isSymbolicLink()) throw new Error(`${name} in the site is a link`);
  }
  const before = await readFile(path.join(there, "index.json"), "utf8").catch(orMissing);
  // Not only `readyToDeploy`: the site may have a list that is not online yet.
  mayReplace(before, await newList(work), keys);
  await rm(there, { recursive: true, force: true });
  await cp(path.join(work, "site", "v1"), there, { recursive: true });
  // The files are served as they are.
  const plain = path.join(site, ".nojekyll");
  await rm(plain, { recursive: true, force: true });
  await writeFile(plain, "");
}

/** What cannot be read is not missing. */
function orMissing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== "ENOENT") throw error;
}

/**
 * A release is done when people get its list, or one that replaced it: an old
 * run that is started again puts the newest site online, not its own list.
 */
export async function confirmRelease(options: {
  work: string;
  repository: Repository;
  keys: OurKeys;
  fetch?: typeof fetch;
  tries?: number;
  pause?: number;
}): Promise<void> {
  const { work, repository, keys, tries = 60, pause = 15_000 } = options;
  const expected = await newList(work);
  const follows = (online: string) => {
    try {
      mayReplace(expected, online, keys);
      return true;
    } catch {
      return false;
    }
  };
  for (let left = tries; left > 0; left--) {
    const online = await onlineList(repository, options.fetch).catch(() => undefined);
    if (online !== undefined && follows(online)) return;
    if (left > 1) await sleep(pause);
  }
  throw new Error("the new list is not online yet");
}

export async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { root: { type: "string", default: "." }, branch: { type: "string" } },
  });
  const [command = "", work, site] = positionals;
  if (
    !work ||
    !["upload", "ready", "place", "confirm"].includes(command) ||
    (command === "place") !== Boolean(site)
  ) {
    console.error(
      "Usage: publish <upload|ready|place|confirm> <work folder> [<site checkout, for place>] [--branch staging|main]",
    );
    process.exit(2);
  }
  const repository = await readRepository(values.root, publishingBranch(values.branch));
  if (command === "upload") {
    const uploaded = await uploadPackages({
      work,
      repository,
      releases: githubReleases(repository),
    });
    console.log(uploaded.join("\n") || "Every package is there already.");
    return;
  }
  const keys = await readKeys(values.root, repository.branch);
  if (command === "ready") await readyToDeploy({ work, repository, keys });
  else if (command === "place") await placeSite({ work, site: site!, repository, keys });
  else await confirmRelease({ work, repository, keys });
}
