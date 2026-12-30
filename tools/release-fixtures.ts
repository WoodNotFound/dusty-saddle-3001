/** A repository, GitHub's releases and the site in one folder, for the tests of a release. */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { TestContext } from "node:test";
import { commit, manifestOf, testKeys, workspace, writePlugin } from "./fixtures";
import type { Releases } from "./github.mts";
import { sha256, type BlockedEntry } from "./index.mts";
import { listUrl, type Repository } from "./names.mts";
import type { OurKeys } from "./online.mts";
import { readyToDeploy, uploadPackages } from "./publish.mts";
import { readPublished } from "./published.mts";
import { NO_DEPENDENCIES } from "./registry-fixtures";
import { buildRelease } from "./release.mts";
import { signRelease } from "./sign.mts";

export const NAME = "someone/plugins";
export const SITES = {
  main: { site: "https://example.com/plugins/", tagPrefix: "" },
  staging: { site: "https://example.com/plugins/staging/", tagPrefix: "staging/" },
};
export const MAIN: Repository = { publisher: "phi", name: NAME, branch: "main", ...SITES.main };
export const STAGING: Repository = {
  publisher: "phi",
  name: NAME,
  branch: "staging",
  ...SITES.staging,
};
/** What only the repository of the community has in its repository.json. */
export const FROM_OURS = {
  packagesFrom: ["phi/plugins", "elsewhere/plugins"],
  official: [
    { list: "https://example.com/ours/v1/index.json", keys: { primary: "one", backup: "two" } },
  ],
};
export const COMMUNITY: Repository = {
  publisher: "community",
  name: NAME,
  branch: "main",
  ...SITES.main,
  ...FROM_OURS,
};

/**
 * The repository, GitHub's releases and the site, all in one folder. With the
 * folder and the releases of another one, it is the other branch of the same.
 */
export async function setup(
  t: TestContext,
  repository: Repository = MAIN,
  shared: { root?: string; stored?: Map<string, { name: string; bytes: Uint8Array }> } = {},
) {
  const root = shared.root ?? (await workspace(t));
  const work = path.join(root, `work-${repository.branch}`);
  const { privateKeys, publicKeys } = testKeys();
  const keys: OurKeys = { current: publicKeys, retired: [] };
  // Every list is a minute after the one before.
  let now = Date.UTC(2026, 0, 1);
  const stored = shared.stored ?? new Map<string, { name: string; bytes: Uint8Array }>();
  let uploads = Infinity;
  const releases: Releases = {
    tags: async () => [...stored.keys()],
    read: async (tag) => {
      const release = stored.get(tag);
      return (
        release && {
          name: release.name,
          sha256: sha256(release.bytes),
          bytes: async () => release.bytes,
        }
      );
    },
    create: async (tag, name, bytes) => {
      if (uploads-- <= 0) throw new Error("the connection broke off");
      stored.set(tag, { name, bytes });
      return tag;
    },
  };
  let list: string | undefined;
  await writeFile(path.join(root, "blocked.json"), "[]");
  if (repository.publisher === "phi") await writeFile(path.join(root, "order.json"), "[]");
  else await writeFile(path.join(root, "approved-packages.json"), "[]");
  const writeKeys = async (own: object) => {
    const file = path.join(root, "keys.json");
    const others = await readFile(file, "utf8").then(JSON.parse, () => ({}));
    await writeFile(file, JSON.stringify({ ...others, [repository.branch]: own }));
  };
  await writeKeys(publicKeys);
  /** In the community's repository `name` is `<author>/<name>`. */
  const add = (name: string, version = "1.0.0", readme = "# One\n") => {
    const place = repository.publisher === "phi" ? "ai.phi" : "community";
    const id = `${place}.${name.replace("/", ".")}`;
    return writePlugin(root, `plugins/${name}`, manifestOf(id, version), {
      "README.md": readme,
      ...(repository.publisher === "community" && NO_DEPENDENCIES),
    });
  };
  /** The community's tools go by the commit, so they are only started with one. */
  const committed = () => {
    if (repository.publisher === "community") commit(root);
  };
  const cache = path.join(root, "cache");
  const build = async () => {
    committed();
    return buildRelease({ work, root, repository, releases, cache });
  };
  const online = () => list;
  const site: typeof fetch = async (url) => {
    assert.equal(String(url), listUrl(repository));
    return new Response(list ?? "", { status: list === undefined ? 404 : 200 });
  };
  const sign = (options: Partial<Parameters<typeof signRelease>[0]> = {}) =>
    signRelease({
      work,
      root,
      repository,
      otherBlocked: [],
      key: "primary",
      privateKey: privateKeys[options.key ?? "primary"],
      keys,
      online: list,
      now: new Date((now += 60_000)),
      ...options,
    });
  const publish = (otherBlocked: BlockedEntry[] = []) =>
    uploadPackages({ work, repository, releases, otherBlocked });
  const ready = (otherBlocked: BlockedEntry[] = []) =>
    readyToDeploy({ work, root, repository, keys, otherBlocked, fetch: site });
  const deploy = async () => {
    await ready();
    list = await readFile(path.join(work, "site/v1/index.json"), "utf8");
  };
  return {
    root,
    work,
    cache,
    privateKeys,
    publicKeys,
    releases,
    stored,
    add,
    build,
    sign,
    deploy,
    writeKeys,
    async published() {
      committed();
      return readPublished(root, repository, releases, cache);
    },
    repository,
    site,
    publish,
    ready,
    breakAfter: (count: number) => (uploads = count),
    keys,
    online,
    setOnline: (text: string | undefined) => (list = text),
    block: (value: unknown) => writeFile(path.join(root, "blocked.json"), JSON.stringify(value)),
    approve: (value: unknown) =>
      writeFile(path.join(root, "approved-packages.json"), JSON.stringify(value)),
    async release(options: Parameters<typeof sign>[0] = {}) {
      const added = await build();
      const index = await sign(options);
      await publish();
      await deploy();
      return { added, index };
    },
  };
}
