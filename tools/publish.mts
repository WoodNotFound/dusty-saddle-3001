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
 * Each can be run again, also days after the signing. So `upload` and `ready`
 * need `--other-blocked <file>` as sign.mts does: what the other branch blocked
 * since does not go out. Until the site changes, people have the list from
 * before.
 *
 * The community's repository has one branch. There the option is refused, and so
 * is `place`: `site/` is the whole site, which its workflow puts online itself.
 */
import { cp, lstat, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { githubReleases, type Releases } from "./github.mts";
import {
  mayNotBeSigned,
  notSigned,
  packagesIn,
  parseBlocked,
  readOtherBlocked,
  readPackage,
  releasedButBlocked,
  sha256,
  type BlockedEntry,
} from "./index.mts";
import {
  folderOf,
  otherBranch,
  publishingBranch,
  readPublisher,
  readRepository,
  tagOf,
  type Repository,
} from "./names.mts";
import {
  isOurList,
  mayReplace,
  onlineList,
  readKeys,
  refuseBlockedOffers,
  type OurKeys,
} from "./online.mts";

/** Stops when the other branch blocked one of `signed/` after it was signed. */
async function refuseBlocked(
  work: string,
  repository: Repository,
  otherBlocked: readonly BlockedEntry[],
  isReleased: (id: string, version: string) => Promise<boolean>,
): Promise<void> {
  const problems: string[] = [];
  for (const { file, bytes } of await packagesIn(work, "signed")) {
    const { id, manifest } = readPackage({ url: file, bytes });
    const { version } = manifest;
    if (!mayNotBeSigned(otherBlocked, id, version)) continue;
    problems.push(
      (await isReleased(id, version))
        ? releasedButBlocked(id, version, repository)
        : `${id} ${version} ${notSigned(repository.publisher)}`,
    );
  }
  if (problems.length) throw new Error(problems.join("\n"));
}

/** Uploads `signed/`. What is there from a run that broke off is used again. */
export async function uploadPackages(options: {
  work: string;
  repository: Repository;
  releases: Releases;
  /** What the other branch has in its blocked.json now. */
  otherBlocked: readonly BlockedEntry[];
}): Promise<string[]> {
  const { work, repository, releases, otherBlocked } = options;
  // Before the first one: they go out together or not at all.
  await refuseBlocked(work, repository, otherBlocked, async (id, version) =>
    Boolean(await releases.read(tagOf(repository, id, version))),
  );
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
  /** The checkout, whose blocked.json counts as well. */
  root: string;
  repository: Repository;
  keys: OurKeys;
  /** What the other branch has in its blocked.json now. */
  otherBlocked: readonly BlockedEntry[];
  fetch?: typeof fetch;
}): Promise<void> {
  const { work, root, repository, keys, otherBlocked } = options;
  const blocked = parseBlocked(
    JSON.parse(await readFile(path.join(root, "blocked.json"), "utf8")),
    repository.publisher,
  );
  // `signed/` was uploaded in the step before.
  await refuseBlocked(work, repository, otherBlocked, async () => true);
  const [online, next] = [await onlineList(repository, options.fetch), await newList(work)];
  mayReplace(online, next, keys);
  // Also what an earlier run uploaded, which is not in `signed/`.
  refuseBlockedOffers(online, next, keys, repository, [...blocked, ...otherBlocked]);
}

/**
 * Puts the new list in the place of the old one in `site`, a checkout of the
 * branch that has the whole site. The other branch's part stays as it is, and
 * has to be there when people get a list from it.
 */
export async function placeSite(options: {
  work: string;
  site: string;
  repository: Repository;
  keys: OurKeys;
  /** The other branch. Its keys are not there before its first release. */
  other: { repository: Repository; keys?: OurKeys };
  fetch?: typeof fetch;
}): Promise<void> {
  const { work, site, repository, keys, other } = options;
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
  const { branch } = other.repository;
  const others = path.join(site, folderOf(branch), "v1", "index.json");
  if (!(await lstat(others).catch(orMissing))) {
    const online = await onlineList(other.repository, options.fetch);
    if (online !== undefined && (!other.keys || isOurList(online, other.keys)))
      throw new Error(
        `the branch site has no list of ${branch}, which is online and would be gone: ` +
          "restore the branch site as docs/publishing.md says",
      );
  }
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
    options: {
      root: { type: "string", default: "." },
      branch: { type: "string" },
      "other-blocked": { type: "string" },
    },
  });
  const [command = "", work, site] = positionals;
  const file = values["other-blocked"];
  const publisher = await readPublisher(values.root);
  const hasOther = publisher === "phi";
  if (
    !work ||
    !["upload", "ready", "confirm", ...(hasOther ? ["place"] : [])].includes(command) ||
    (command === "place") !== Boolean(site) ||
    (hasOther && ["upload", "ready"].includes(command)) !== Boolean(file)
  ) {
    console.error(
      hasOther
        ? "Usage: publish <upload|ready> <work folder> --other-blocked <file> | place <work folder> <site checkout> | confirm <work folder> [--branch staging|main]"
        : "Usage: publish <upload|ready|confirm> <work folder> [--branch main]",
    );
    process.exit(2);
  }
  const repository = await readRepository(values.root, publishingBranch(publisher, values.branch));
  const otherBlocked = file ? await readOtherBlocked(file) : [];
  if (command === "upload") {
    const uploaded = await uploadPackages({
      work,
      repository,
      releases: githubReleases(repository),
      otherBlocked,
    });
    console.log(uploaded.join("\n") || "Every package is there already.");
    return;
  }
  const keys = await readKeys(values.root, repository);
  if (command === "ready")
    await readyToDeploy({ work, root: values.root, repository, keys, otherBlocked });
  else if (command === "place") {
    const other = await readRepository(values.root, otherBranch(repository.branch));
    await placeSite({
      work,
      site: site!,
      repository,
      keys,
      other: {
        repository: other,
        keys: await readKeys(values.root, other).catch(() => undefined),
      },
    });
  } else await confirmRelease({ work, repository, keys });
}
