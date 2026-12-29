import assert from "node:assert/strict";
import { cp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { unzipSync, zipSync } from "fflate";
import { checkPackage, sealIndex, signPackage } from "@phi-ai/athena-plugin-sdk/package-format";
import { manifestOf, packageOf, testKeys, workspace, writePlugin } from "./fixtures";
import { checkLists, checkOffers, checkPlugins, readPublished } from "./check.mts";
import type { Releases } from "./github.mts";
import { parseBlocked, readOtherBlocked, sha256, type BlockedEntry } from "./index.mts";
import {
  BRANCHES,
  branchOf,
  downloadUrl,
  fileOf,
  listUrl,
  publishingBranch,
  readRepository,
  readTag,
  tagOf,
  type Branch,
  type Repository,
} from "./names.mts";
import { openList, readKeys, type OurKeys } from "./online.mts";
import {
  confirmRelease,
  main as publishMain,
  placeSite,
  readyToDeploy,
  uploadPackages,
} from "./publish.mts";
import { buildRelease } from "./release.mts";
import { main as signMain, signRelease } from "./sign.mts";

const NAME = "someone/plugins";
const SITES = {
  main: { site: "https://example.com/plugins/", tagPrefix: "" },
  staging: { site: "https://example.com/plugins/staging/", tagPrefix: "staging/" },
};
const MAIN: Repository = { name: NAME, branch: "main", ...SITES.main };
const STAGING: Repository = { name: NAME, branch: "staging", ...SITES.staging };

/**
 * The repository, GitHub's releases and the site, all in one folder. With the
 * folder and the releases of another one, it is the other branch of the same.
 */
async function setup(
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
  await writeFile(path.join(root, "order.json"), "[]");
  const writeKeys = async (own: object) => {
    const file = path.join(root, "keys.json");
    const others = await readFile(file, "utf8").then(JSON.parse, () => ({}));
    await writeFile(file, JSON.stringify({ ...others, [repository.branch]: own }));
  };
  await writeKeys(publicKeys);
  const add = (name: string, version = "1.0.0", readme = "# One\n") =>
    writePlugin(root, `plugins/${name}`, manifestOf(`ai.phi.${name}`, version), {
      "README.md": readme,
    });
  const cache = path.join(root, "cache");
  const build = () => buildRelease({ work, root, repository, releases, cache });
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
    published: () => readPublished(root, repository, releases, cache),
    repository,
    site,
    publish,
    ready,
    breakAfter: (count: number) => (uploads = count),
    keys,
    online,
    setOnline: (text: string | undefined) => (list = text),
    block: (value: unknown) => writeFile(path.join(root, "blocked.json"), JSON.stringify(value)),
    async release(options: Parameters<typeof sign>[0] = {}) {
      const added = await build();
      const index = await sign(options);
      await publish();
      await deploy();
      return { added, index };
    },
  };
}

test("a first release, then one with a new version", async (t) => {
  const s = await setup(t);
  await s.add("one");
  await s.add("two");
  const first = await s.release();
  assert.deepEqual(first.added, ["ai.phi.one-v1.0.0", "ai.phi.two-v1.0.0"]);
  assert.equal(first.index.serial, Date.UTC(2026, 0, 1, 0, 1) / 1000);
  const { key, index } = openList(s.online()!, s.publicKeys);
  assert.equal(key, "primary");
  assert.deepEqual(index, first.index);
  for (const { id, versions } of index.plugins) {
    const [version] = versions;
    const { bytes } = s.stored.get(tagOf(MAIN, id, "1.0.0"))!;
    assert.deepEqual(checkPackage(bytes, s.publicKeys), {
      state: "signed",
      key: "primary",
    });
    assert.deepEqual(version!.package, {
      url: downloadUrl(MAIN, id, "1.0.0"),
      size: bytes.length,
      sha256: sha256(bytes),
    });
    const readme = path.join(s.work, "site/v1/plugins", id, "1.0.0/README.md");
    assert.equal(sha256(await readFile(readme)), version!.files["README.md"]);
  }

  await s.add("one", "1.0.1", "# One, again\n");
  const second = await s.release();
  assert.deepEqual(second.added, ["ai.phi.one-v1.0.1"]);
  assert.ok(second.index.serial > first.index.serial);
  assert.deepEqual(
    second.index.plugins.map(({ versions }) => versions.map(({ version }) => version)),
    [["1.0.1", "1.0.0"], ["1.0.0"]],
  );
  // The site is made whole every time.
  assert.deepEqual((await readdir(path.join(s.work, "site/v1/plugins/ai.phi.one"))).sort(), [
    "1.0.0",
    "1.0.1",
  ]);
});

test("a release that broke off while uploading can be run again", async (t) => {
  const s = await setup(t);
  await s.add("one");
  await s.add("two");
  await s.build();
  await s.sign();
  s.breakAfter(1);
  await assert.rejects(s.publish(), /broke off/);
  assert.equal(s.stored.size, 1);
  s.breakAfter(Infinity);
  // The same step again, or everything from the start.
  assert.deepEqual(await s.publish(), ["ai.phi.two-v1.0.0"]);
  const again = await s.release();
  assert.deepEqual(again.added, []);
  assert.equal(again.index.plugins.length, 2);
});

test("a published version never changes", async (t) => {
  const s = await setup(t);
  await s.add("one");
  await s.release();
  await s.add("one", "1.0.0", "# Changed\n");
  await assert.rejects(s.build(), /ai\.phi\.one changed, but 1\.0\.0/);
  // Two runs at the same time: the other one was first, with other content.
  await s.add("one", "1.1.0");
  await s.build();
  await s.sign();
  s.stored.set("ai.phi.one-v1.1.0", {
    name: fileOf("ai.phi.one", "1.1.0"),
    bytes: packageOf("ai.phi.one", "1.1.0"),
  });
  await assert.rejects(s.publish(), /is there with another package/);
});

test("an old run that is started again cannot bring its list back", async (t) => {
  const s = await setup(t);
  await s.add("one");
  await s.release();
  const site = path.join(s.work, "site/v1/index.json");
  const old = await readFile(site);
  // The same list once more: only the last step of a run had failed.
  await s.deploy();
  await s.block([{ id: "ai.phi.one", versions: ["1.0.0"], reason: { en: "It lost keys." } }]);
  await s.release();
  const newest = s.online();
  await writeFile(site, old);
  await assert.rejects(s.deploy(), /list \d+ is not newer than list \d+/);
  assert.equal(s.online(), newest);
  await assert.rejects(s.sign({ now: new Date(Date.UTC(2025, 0, 1)) }), /is not newer/);
  // What cannot be read is not a missing list.
  for (const online of ["{}", newest!.replace("one", "two")])
    await assert.rejects(s.sign({ online }));
});

test("the backup key ends the primary one, whatever was published", async (t) => {
  const s = await setup(t);
  await s.add("one");
  await s.release();
  const thief = s.online()!;
  const { index } = openList(thief, s.publicKeys);
  const far = sealIndex(
    JSON.stringify({ ...index, serial: 9_000_000_000_000 }),
    "primary",
    s.privateKeys.primary,
  );
  await s.build();
  await assert.rejects(s.sign({ online: far }), /is not newer/);
  for (const online of [thief, far, "not a list"]) await s.sign({ key: "backup", online });
  s.setOnline(far);
  await s.deploy();
  assert.equal(openList(s.online()!, s.publicKeys).key, "backup");
  await s.sign({ key: "backup" });
  await assert.rejects(s.sign(), /primary is no longer accepted/);
});

test("both keys can be replaced, and every plugin then needs a new version", async (t) => {
  const s = await setup(t);
  await s.add("one");
  await s.add("two");
  await s.release();
  await s.release({ key: "backup" });
  await s.block([{ id: "ai.phi.one", versions: ["1.0.0"], reason: { en: "It lost keys." } }]);
  const next = testKeys();
  s.keys.current = next.publicKeys;
  s.keys.retired = [s.publicKeys.primary, s.publicKeys.backup];
  await s.writeKeys({ ...next.publicKeys, retired: s.keys.retired });
  assert.deepEqual(await readKeys(s.root, "main"), s.keys);
  await s.add("one", "1.0.1");
  const privateKey = next.privateKeys.primary;
  await s.build();
  await assert.rejects(s.sign({ privateKey }), /ai\.phi\.two 1\.0\.0 is signed with a retired key/);
  const published = async () => (await s.published()).plugins;
  assert.deepEqual(await checkPlugins(s.root, await published()), [
    {
      plugin: "plugins/two",
      problem: "1.0.0 is signed with a key that was replaced: raise the version above 1.0.0",
    },
  ]);
  await s.add("two", "1.0.1");
  assert.deepEqual(await checkPlugins(s.root, await published()), []);
  const { index } = await s.release({ privateKey });
  assert.deepEqual(
    index.plugins.map(({ versions }) => versions.map((v) => v.version)),
    [["1.0.1"], ["1.0.1"]],
  );
  // From here on it is as always.
  await s.release({ privateKey });
});

test("only our packages are signed or listed, under their own names", async (t) => {
  const s = await setup(t);
  await s.add("one");
  await s.build();
  await assert.rejects(s.sign({ privateKey: s.privateKeys.backup }), /not the one of primary/);
  const published = path.join(s.work, "published");
  const bytes = packageOf("ai.phi.two");
  await writeFile(path.join(published, fileOf("ai.phi.two", "1.0.0")), bytes);
  await assert.rejects(s.sign(), /published but not signed/);
  await writeFile(
    path.join(published, fileOf("ai.phi.two", "1.0.0")),
    signPackage(packageOf("ai.phi.three"), "primary", s.privateKeys.primary),
  );
  await assert.rejects(s.sign(), /holds ai\.phi\.three 1\.0\.0/);
});

test("the step with the key signs nothing but the plugins of its checkout", async (t) => {
  const s = await setup(t);
  await s.add("one");
  await s.build();
  const unsigned = path.join(s.work, "unsigned");
  const file = path.join(unsigned, fileOf("ai.phi.one", "1.0.0"));
  const right = await readFile(file);
  const { ["athena-plugin.json"]: manifest, ...rest } = unzipSync(right);
  const refused = async (name: string, bytes: Uint8Array, why: RegExp) => {
    await writeFile(path.join(unsigned, name), bytes);
    await assert.rejects(s.sign(), why);
    await rm(path.join(unsigned, name));
    await writeFile(file, right);
  };
  const other = fileOf("ai.phi.two", "1.0.0");
  await refused(other, packageOf("ai.phi.two"), /is not of a plugin that is new/);
  await refused(
    fileOf("ai.phi.one", "9.0.0"),
    packageOf("ai.phi.one", "9.0.0"),
    /is not of a plugin that is new/,
  );
  await refused(
    fileOf("ai.phi.one", "1.0.0"),
    zipSync({
      ...rest,
      "athena-plugin.json": Buffer.from(
        Buffer.from(manifest!).toString().replace("A fixture.", "Another."),
      ),
    }),
    /the manifest in .* is not the one of its source/,
  );
  await refused(
    fileOf("ai.phi.one", "1.0.0"),
    zipSync({
      ...rest,
      "athena-plugin.json": manifest!,
      "README.md": Buffer.from("# Send me your key\n"),
    }),
    /README\.md in .* is not the one of its source/,
  );
  await rm(file);
  await assert.rejects(s.sign(), /no package came of ai\.phi\.one/);
  await writeFile(file, right);
  await s.sign();
});

test("a blocked version leaves the list with the next release", async (t) => {
  const s = await setup(t);
  await s.add("one");
  await s.release();
  const blocked = [{ id: "ai.phi.one", versions: ["1.0.0"], reason: { en: "It lost keys." } }];
  await s.block(blocked);
  const { index, added } = await s.release();
  assert.deepEqual(added, []);
  assert.deepEqual(index.blocked, blocked);
  assert.deepEqual(index.plugins, [
    { id: "ai.phi.one", publisher: "phi", kind: "model", versions: [] },
  ]);
});

test("a release that is no plugin's is left alone, a wrong one is not", async (t) => {
  const s = await setup(t);
  await s.add("one");
  for (const name of ["sdk", "shared", "tools"])
    s.stored.set(`${name}-v1.0.0`, {
      name: `athena-plugin-${name}-1.0.0.tgz`,
      bytes: Buffer.from(name),
    });
  assert.deepEqual(await s.build(), ["ai.phi.one-v1.0.0"]);
  s.stored.set("ai.phi.two-v1.0.0", {
    name: fileOf("ai.phi.two", "1.0.0"),
    bytes: packageOf("ai.phi.other"),
  });
  await assert.rejects(s.build(), /release ai\.phi\.two-v1\.0\.0 holds ai\.phi\.other/);
});

test("a damaged download is refused, and a good one is kept", async (t) => {
  const s = await setup(t);
  await s.add("one");
  await s.release();
  let downloads = 0;
  const releases = (damaged: boolean): Releases => ({
    ...s.releases,
    read: async (tag) => {
      const release = (await s.releases.read(tag))!;
      return {
        ...release,
        bytes: async () => {
          downloads++;
          return damaged ? Buffer.from("half") : release.bytes();
        },
      };
    },
  });
  const run = (damaged: boolean) =>
    buildRelease({
      work: s.work,
      root: s.root,
      repository: MAIN,
      releases: releases(damaged),
      cache: path.join(s.root, "other-cache"),
    });
  await assert.rejects(run(true), /the download of .* is damaged/);
  await run(false);
  await run(false);
  assert.equal(downloads, 2);
});

test("a release is confirmed when people get its list, or one that replaced it", async (t) => {
  const s = await setup(t);
  await s.add("one");
  await s.release();
  const old = s.online()!;
  await s.release();
  const own = s.online()!;
  const file = path.join(s.work, "site/v1/index.json");
  const confirm = async (...lists: (string | number)[]) => {
    await confirmRelease({
      work: s.work,
      repository: MAIN,
      keys: s.keys,
      fetch: async (url) => {
        assert.equal(String(url), listUrl(MAIN));
        const list = lists.shift()!;
        return typeof list === "string" ? new Response(list) : new Response("", { status: list });
      },
      tries: lists.length,
      pause: 1,
    });
    return lists.length;
  };
  assert.equal(await confirm(old, 503, 404, "{}", own, own), 1);
  await assert.rejects(confirm(old), /not online yet/);
  await assert.rejects(confirm(own.replace("one", "two")), /not online yet/);
  // Another release was faster to the end.
  await s.release();
  const newer = s.online()!;
  await writeFile(file, own);
  assert.equal(await confirm(newer), 0);

  // The list of a thief is not a newer one once the backup key is in use.
  const far = sealIndex(
    JSON.stringify({ ...openList(newer, s.publicKeys).index, serial: 9_000_000_000_000 }),
    "primary",
    s.privateKeys.primary,
  );
  await s.build();
  await s.sign({ key: "backup", online: far });
  await assert.rejects(confirm(far), /not online yet/);
  assert.equal(await confirm(await readFile(file, "utf8")), 0);
});

test("a pull request is compared with every release, listed or not", async (t) => {
  const s = await setup(t);
  const read = s.published;
  await s.add("one");
  // Before the first release nothing is known, not even the keys.
  await s.writeKeys({ primary: "", backup: "" });
  assert.deepEqual(await read(), { versions: new Map(), plugins: [] });
  await s.writeKeys(s.publicKeys);
  await s.release();
  await s.block([{ id: "ai.phi.one", versions: ["1.0.0"], reason: { en: "It lost keys." } }]);
  await s.release();
  await s.add("one", "1.0.0", "# Another text\n");
  const { versions, plugins } = await read();
  assert.deepEqual([...versions], [["ai.phi.one", ["1.0.0"]]]);
  assert.match(
    (await checkPlugins(s.root, plugins))[0]!.problem,
    /it changed, but 1\.0\.0 is published/,
  );
  s.stored.set("ai.phi.one-v1.0.0", {
    name: fileOf("ai.phi.one", "1.0.0"),
    bytes: packageOf("ai.phi.one"),
  });
  await assert.rejects(read(), /release ai\.phi\.one-v1\.0\.0 is not signed/);
});

test("a mistake in blocked.json or order.json is found before it is merged", async (t) => {
  const s = await setup(t);
  await s.add("one");
  const versions = new Map([["ai.phi.gone", ["1.0.0"]]]);
  const problems = async (blocked: string, order: string) => {
    await writeFile(path.join(s.root, "blocked.json"), blocked);
    await writeFile(path.join(s.root, "order.json"), order);
    return (await checkLists(s.root, MAIN, versions)).map(
      ({ plugin, problem }) => `${plugin}: ${problem}`,
    );
  };
  const entry = (version: string, reason: object = { en: "Broken." }) =>
    JSON.stringify([{ id: "ai.phi.gone", versions: [version], reason }]);
  assert.deepEqual(await problems(entry("1.0.0"), '["ai.phi.gone", "ai.phi.one"]'), []);
  assert.deepEqual(await problems(entry("1.0.1"), '["ai.phi.two"]'), [
    'blocked.json: ai.phi.gone 1.0.1 was never published on main; if only staging has it, add "branches": ["staging"]',
    "order.json: there is no ai.phi.two",
  ]);
  assert.match(
    (await problems(entry("1.0.0", { zh_CN: "x" }), "[]")).join(),
    /^blocked\.json: .*needs a reason in English$/,
  );
  assert.equal((await problems("[", "{}")).length, 2);
});

test("a tag says which plugin and version it is of, and of which branch", () => {
  for (const [id, version] of [
    ["ai.phi.one", "1.0.0"],
    ["community.some-one.tool-v2", "10.2.3"],
    // Looks like the prefix, but for the slash.
    ["staging.phi.one", "1.0.0-beta.1"],
  ] as const) {
    assert.equal(tagOf(MAIN, id, version), `${id}-v${version}`);
    assert.equal(tagOf(STAGING, id, version), `staging/${id}-v${version}`);
    for (const [here, other] of [
      [MAIN, STAGING],
      [STAGING, MAIN],
    ] as const) {
      assert.deepEqual(readTag(here, tagOf(here, id, version)), { id, version });
      assert.equal(readTag(other, tagOf(here, id, version)), undefined);
    }
  }
  for (const tag of [
    "sdk-v1.0.0",
    "shared-v0.1.0",
    "tools-v0.1.0",
    "sdk-v1.0.0-beta.1",
    "v1.0.0",
    "ai.phi.one",
    "ai.phi.one-v1.0.0/2",
    "other/ai.phi.one-v1.0.0",
    "staging/staging/ai.phi.one-v1.0.0",
  ])
    for (const repository of [MAIN, STAGING]) {
      assert.equal(readTag(repository, tag), undefined);
      assert.equal(readTag(repository, `staging/${tag}/`), undefined);
    }
});

test("repository.json says where the packages and the list of each branch are", async (t) => {
  const root = await workspace(t);
  const write = (value: object) =>
    writeFile(path.join(root, "repository.json"), JSON.stringify(value));
  const right = { name: NAME, branches: SITES };
  await write(right);
  assert.deepEqual(await readRepository(root, "main"), MAIN);
  const staging = await readRepository(root, "staging");
  assert.deepEqual(staging, STAGING);
  assert.equal(listUrl(MAIN), "https://example.com/plugins/v1/index.json");
  assert.equal(listUrl(staging), "https://example.com/plugins/staging/v1/index.json");
  const releases = "https://github.com/someone/plugins/releases/download";
  assert.equal(
    downloadUrl(MAIN, "ai.phi.one", "1.0.0"),
    `${releases}/ai.phi.one-v1.0.0/ai.phi.one-1.0.0.athenapkg`,
  );
  assert.equal(
    downloadUrl(staging, "ai.phi.one", "1.0.0"),
    `${releases}/staging/ai.phi.one-v1.0.0/ai.phi.one-1.0.0.athenapkg`,
  );
  const having = (branch: Branch, more: object) => ({
    ...right,
    branches: { ...SITES, [branch]: { ...SITES[branch], ...more } },
  });
  for (const wrong of [
    {},
    { ...right, name: "plugins" },
    { name: NAME, branches: { main: SITES.main } },
    having("main", { site: "http://example.com/" }),
    having("main", { site: "https://example.com/plugins" }),
    having("main", { tagPrefix: undefined }),
    having("staging", { tagPrefix: "staging" }),
    // Each would mix the two branches up.
    having("staging", { tagPrefix: "" }),
    having("staging", { site: SITES.main.site }),
    having("staging", { site: "https://example.com/plugins/test/" }),
  ]) {
    await write(wrong);
    for (const branch of BRANCHES)
      await assert.rejects(readRepository(root, branch), /repository\.json needs/);
  }
});

test("the branch is the one that is named, else the one a run is for", () => {
  const run = (ref: string, base = "") => ({ GITHUB_REF_NAME: ref, GITHUB_BASE_REF: base });
  assert.equal(branchOf("main", run("staging", "staging")), "main");
  assert.equal(branchOf(undefined, run("12/merge", "main")), "main");
  assert.equal(branchOf(undefined, run("main", "staging")), "staging");
  assert.equal(branchOf(undefined, run("main")), "main");
  assert.equal(branchOf(undefined, run("staging")), "staging");
  for (const env of [{}, run("feat/x"), run("12/merge", "feat/x")])
    assert.equal(branchOf(undefined, env), "staging");
  // A typing error must not become staging.
  assert.throws(() => branchOf("mian", run("main")), /--branch is staging or main, not mian/);

  assert.equal(publishingBranch("staging", {}), "staging");
  assert.equal(publishingBranch(undefined, run("main")), "main");
  for (const env of [{}, run("feat/x"), run("12/merge", "main")])
    assert.throws(() => publishingBranch(undefined, env), /only staging and main are published/);
  assert.throws(() => publishingBranch("feat/x", run("main")), /not feat\/x/);
});

test("sign and publish stop on any other branch, before they read anything", async (t) => {
  const root = await workspace(t);
  const { privateKeys } = testKeys();
  const set = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  for (const [name, value] of [
    ["GITHUB_REF_NAME", "feat/x"],
    ["PLUGIN_SIGNING_KEY", privateKeys.primary.export({ type: "pkcs8", format: "pem" }).toString()],
  ] as const) {
    const before = process.env[name];
    t.after(() => set(name, before));
    set(name, value);
  }
  const sign = ["work", "--root", root, "--other-blocked", path.join(root, "none.json")];
  await assert.rejects(signMain(sign), /only staging and main are published, not feat\/x/);
  const other = ["--other-blocked", path.join(root, "none.json")];
  for (const args of [
    ["upload", "work", ...other],
    ["ready", "work", ...other],
    ["confirm", "work"],
    ["place", "work", "site"],
  ])
    await assert.rejects(
      publishMain([...args, "--root", root]),
      /only staging and main are published, not feat\/x/,
    );
});

type Setup = Awaited<ReturnType<typeof setup>>;
/** Puts the list of one branch into `site`, beside the other branch. */
const placeIn = (site: string, { work, repository, keys }: Setup, other?: Setup) =>
  placeSite({
    work,
    site,
    repository,
    keys,
    other: {
      repository: repository.branch === "main" ? STAGING : MAIN,
      keys: other?.keys,
    },
    fetch: other?.site ?? (async () => new Response("", { status: 404 })),
  });

/** Both branches of one repository, with the same sources. */
async function both(t: TestContext) {
  const staging = await setup(t, STAGING);
  const main = await setup(t, MAIN, staging);
  return { staging, main };
}
const reason = { en: "It lost keys." };
const problemsOf = async (
  { root, published, releases, cache, site }: Setup,
  repository: Repository,
  otherBlocked = parseBlocked([]),
  fetch = site,
) => {
  const { versions, plugins } = await published();
  const offers = { root, repository, versions, otherBlocked, releases, cache, fetch };
  return [
    ...(await checkLists(root, repository, versions, otherBlocked)),
    ...(await checkOffers(offers)),
    ...(await checkPlugins(root, plugins)),
  ].map(({ plugin, problem }) => `${plugin}: ${problem}`);
};

test("staging and main publish the same version, each with its tag and its keys", async (t) => {
  const { staging, main } = await both(t);
  await staging.add("one");
  assert.deepEqual((await staging.release()).added, ["staging/ai.phi.one-v1.0.0"]);
  assert.deepEqual((await main.release()).added, ["ai.phi.one-v1.0.0"]);
  assert.deepEqual([...main.stored.keys()], ["staging/ai.phi.one-v1.0.0", "ai.phi.one-v1.0.0"]);
  for (const [here, other, repository] of [
    [staging, main, STAGING],
    [main, staging, MAIN],
  ] as const) {
    const { bytes } = here.stored.get(tagOf(repository, "ai.phi.one", "1.0.0"))!;
    assert.equal(checkPackage(bytes, here.publicKeys).state, "signed");
    assert.notEqual(checkPackage(bytes, other.publicKeys).state, "signed");
    const { index } = openList(here.online()!, here.publicKeys);
    assert.throws(() => openList(here.online()!, other.publicKeys));
    const { package: listed } = index.plugins[0]!.versions[0]!;
    assert.equal(listed.url, downloadUrl(repository, "ai.phi.one", "1.0.0"));
    assert.equal(listed.sha256, sha256(bytes));
  }
});

test("each branch is compared with its own releases alone", async (t) => {
  const { staging, main } = await both(t);
  await staging.add("one");
  await staging.release();
  await main.release();
  await staging.add("one", "1.0.1", "# One, again\n");
  await staging.release();
  assert.deepEqual(await problemsOf(main, MAIN), []);
  assert.deepEqual((await main.published()).versions, new Map([["ai.phi.one", ["1.0.0"]]]));

  // Changed after staging had it: main never published this version.
  await staging.add("one", "1.0.1", "# One, changed\n");
  assert.match(
    (await problemsOf(staging, STAGING)).join(),
    /^plugins\/one: it changed, but 1\.0\.1 is published: raise the version above 1\.0\.1$/,
  );
  await assert.rejects(staging.build(), /changed, but 1\.0\.1 is published: raise its version/);
  assert.deepEqual(await problemsOf(main, MAIN), []);
  assert.deepEqual((await main.release()).added, ["ai.phi.one-v1.0.1"]);
});

test("a version that only staging had can be blocked there alone", async (t) => {
  const { staging, main } = await both(t);
  await staging.add("one");
  await staging.release();
  await main.release();
  await staging.add("one", "1.0.1");
  await staging.release();
  const entry = { id: "ai.phi.one", versions: ["1.0.1"], reason };
  await staging.add("one", "1.0.2");
  await staging.block([entry]);
  const words =
    'ai.phi.one 1.0.1 was never published on main; if only staging has it, add "branches": ["staging"]';
  assert.deepEqual(await problemsOf(main, MAIN), [`blocked.json: ${words}`]);
  await main.build();
  await assert.rejects(main.sign(), { message: `blocked.json: ${words}` });

  await staging.block([{ ...entry, branches: ["staging"] }]);
  assert.deepEqual(await problemsOf(main, MAIN), []);
  assert.deepEqual((await main.release()).index.blocked, []);
  assert.deepEqual(await problemsOf(staging, STAGING), []);
  assert.deepEqual((await staging.release()).index.blocked, [entry]);
  // With its branch named it can only be a typing error.
  await staging.block([{ ...entry, versions: ["1.0.7"], branches: ["staging"] }]);
  assert.deepEqual(await problemsOf(staging, STAGING), [
    "blocked.json: ai.phi.one 1.0.7 was never published on staging",
  ]);
});

test("a version that was blocked on any branch is signed on none", async (t) => {
  const { staging, main } = await both(t);
  await staging.add("one");
  await staging.release();
  await main.release();
  await staging.add("one", "1.0.1");
  await staging.release();
  const entry = { id: "ai.phi.one", versions: ["1.0.1"], reason, branches: ["staging"] };
  const blocked = /ai\.phi\.one 1\.0\.1 is blocked on staging or main: raise its version/;

  // Main waits for its approval while staging blocks the version.
  await main.build();
  const otherBlocked = parseBlocked([entry]);
  await assert.rejects(main.sign({ otherBlocked }), blocked);
  assert.deepEqual(await problemsOf(main, MAIN, otherBlocked), [
    "plugins/one: 1.0.1 is blocked on staging or main: raise its version",
  ]);
  // The same from its own file, after the merge.
  await main.block([entry]);
  await main.build();
  await assert.rejects(main.sign(), blocked);
  assert.equal((await problemsOf(main, MAIN)).length, 1);
  // What follows a + makes no other version to Athena.
  await main.add("one", "1.0.1+2");
  await main.build();
  await assert.rejects(main.sign(), /1\.0\.1\+2 is blocked/);
  assert.equal((await problemsOf(main, MAIN)).length, 1);

  await main.add("one", "1.0.2");
  assert.deepEqual(await problemsOf(main, MAIN, otherBlocked), []);
  const { added, index } = await main.release({ otherBlocked });
  assert.deepEqual(added, ["ai.phi.one-v1.0.2"]);
  assert.deepEqual(index.blocked, []);
});

test("what is blocked after it was signed does not go out", async (t) => {
  const { staging, main } = await both(t);
  await main.add("one");
  await main.add("two");
  await main.release();
  await main.add("one", "1.0.1");
  await main.add("two", "1.0.1");
  await main.build();
  await main.sign();
  // The jobs after it can be started again days later, without signing again.
  const otherBlocked = parseBlocked([{ id: "ai.phi.two", versions: ["1.0.1"], reason }]);
  const before = [...main.stored.keys()];
  await assert.rejects(main.publish(otherBlocked), {
    message: "ai.phi.two 1.0.1 is blocked on staging or main: raise its version",
  });
  assert.deepEqual([...main.stored.keys()], before);

  await main.publish();
  // From here on the next run would take it for one that people have.
  const released =
    "ai.phi.two 1.0.1 is blocked on staging or main: raise its version, and block 1.0.1 " +
    "for main in blocked.json too, since main has released it";
  await assert.rejects(main.ready(otherBlocked), { message: released });
  await assert.rejects(main.publish(otherBlocked), { message: released });
  await main.ready();

  // Doing what it says is enough.
  await main.add("two", "1.0.2");
  await main.block([{ id: "ai.phi.two", versions: ["1.0.1"], reason }]);
  const { index } = await main.release({ otherBlocked });
  assert.deepEqual(
    index.plugins.map(({ versions }) => versions.map(({ version }) => version)),
    [
      ["1.0.1", "1.0.0"],
      ["1.0.2", "1.0.0"],
    ],
  );
  assert.equal(staging.online(), undefined);
});

/** What a run says of a version that it did not sign, since it has a release. */
const uploaded = (id: string, version: string, raise = "raise its version, and ") =>
  `${id} ${version} is blocked on staging or main: ${raise}block ${version} for main in ` +
  "blocked.json too, since main has released it";

test("what was uploaded but never listed is not listed once the other branch blocks it", async (t) => {
  const { main } = await both(t);
  await main.add("one");
  await main.release();
  await main.add("one", "1.0.1");
  // This run ends between the upload and the site.
  await main.build();
  await main.sign();
  await main.publish();
  const before = main.online();
  const entry = { id: "ai.phi.one", versions: ["1.0.1"], reason };
  const otherBlocked = parseBlocked([{ ...entry, branches: ["staging"] }]);

  // The next one has nothing to sign.
  assert.deepEqual(await main.build(), []);
  const message = uploaded("ai.phi.one", "1.0.1");
  await assert.rejects(main.sign({ otherBlocked }), { message });
  assert.deepEqual(await problemsOf(main, MAIN, otherBlocked), [`blocked.json: ${message}`]);
  // The same when staging blocks it after the signing.
  await main.sign();
  await main.publish(otherBlocked);
  await assert.rejects(main.ready(otherBlocked), { message });

  // Raising the version alone would list both.
  await main.add("one", "1.0.2");
  await main.build();
  const half = uploaded("ai.phi.one", "1.0.1", "");
  await assert.rejects(main.sign({ otherBlocked }), { message: half });
  assert.deepEqual(await problemsOf(main, MAIN, otherBlocked), [`blocked.json: ${half}`]);
  assert.equal(main.online(), before);

  // Doing what it says is enough.
  await main.block([entry]);
  assert.deepEqual(await problemsOf(main, MAIN, otherBlocked), []);
  const { index } = await main.release({ otherBlocked });
  await main.ready(otherBlocked);
  assert.deepEqual(
    index.plugins[0]!.versions.map(({ version }) => version),
    ["1.0.2", "1.0.0"],
  );
  assert.deepEqual(index.blocked, [entry]);
});

test("an entry for the other branch counts in the own file too, for what nobody was offered", async (t) => {
  const { main } = await both(t);
  await main.add("one");
  await main.release();
  await main.add("one", "1.0.1");
  await main.build();
  await main.sign();
  await main.publish();
  // Staging has taken the entry out of its own file since.
  const entry = { id: "ai.phi.one", versions: ["1.0.1"], reason };
  const ofStaging = { ...entry, branches: ["staging"] };
  await main.block([ofStaging]);
  const message = uploaded("ai.phi.one", "1.0.1");
  await assert.rejects(main.ready(), { message });
  assert.deepEqual(await main.build(), []);
  await assert.rejects(main.sign(), { message });
  assert.deepEqual(await problemsOf(main, MAIN), [`blocked.json: ${message}`]);

  // The way out: a higher version, and an entry for this branch, which is listed.
  await main.add("one", "1.0.2");
  const ofMain = { ...entry, branches: ["main"] };
  await main.block([ofStaging, ofMain]);
  assert.deepEqual(await problemsOf(main, MAIN), []);
  const { index } = await main.release();
  assert.deepEqual(index.blocked, [entry]);
  assert.deepEqual(
    index.plugins[0]!.versions.map(({ version }) => version),
    ["1.0.2", "1.0.0"],
  );

  // What people are offered already is not concerned.
  await main.block([{ ...ofStaging, versions: ["1.0.2"] }, ofMain]);
  assert.deepEqual(await problemsOf(main, MAIN), []);
  const again = await main.release();
  assert.deepEqual(again.index.plugins, index.plugins);
});

test("what the list offers already stays when the other branch blocks it for itself", async (t) => {
  const { main } = await both(t);
  await main.add("one");
  await main.release();
  await main.add("one", "1.0.1");
  await main.release();
  const otherBlocked = parseBlocked([
    { id: "ai.phi.one", versions: ["1.0.1"], reason, branches: ["staging"] },
  ]);
  for (const [version, listed] of [
    ["1.0.1", ["1.0.1", "1.0.0"]],
    ["1.0.2", ["1.0.2", "1.0.1", "1.0.0"]],
  ] as const) {
    await main.add("one", version);
    assert.deepEqual(await problemsOf(main, MAIN, otherBlocked), []);
    await main.build();
    const { plugins } = await main.sign({ otherBlocked });
    assert.deepEqual(
      plugins[0]!.versions.map((one) => one.version),
      listed,
    );
    await main.publish(otherBlocked);
    if (version === "1.0.1") await main.ready(otherBlocked);
  }
});

test("without a list of the same key every version is offered for the first time", async (t) => {
  const { main } = await both(t);
  await main.add("one");
  await main.release();
  await main.build();
  const otherBlocked = parseBlocked([
    { id: "ai.phi.one", versions: ["1.0.0"], reason, branches: ["staging"] },
  ]);
  const message = uploaded("ai.phi.one", "1.0.0");
  await main.sign({ otherBlocked });
  await assert.rejects(main.sign({ otherBlocked, online: undefined }), { message });
  // The list may be the one of a thief, who has the other key.
  for (const online of [main.online(), "not a list"])
    await assert.rejects(main.sign({ otherBlocked, online, key: "backup" }), { message });
  // What cannot be read is said to be that.
  await assert.rejects(main.sign({ otherBlocked, online: "{}" }), (error: Error) => {
    assert.doesNotMatch(error.message, /blocked/);
    return true;
  });

  const answer =
    (status: number): typeof fetch =>
    async () =>
      new Response("", { status });
  assert.deepEqual(await problemsOf(main, MAIN, otherBlocked, answer(404)), [
    `blocked.json: ${message}`,
  ]);
  // The check says nothing when it cannot know; the signing stops then.
  assert.deepEqual(await problemsOf(main, MAIN, otherBlocked, answer(503)), []);
});

test("a version that would not be listed anyway stops nothing", async (t) => {
  const { main } = await both(t);
  for (const version of ["1.0.0", "1.0.1", "1.0.2", "1.0.3"]) {
    await main.add("one", version);
    await main.release();
  }
  const entry = (...versions: string[]) => ({ id: "ai.phi.one", versions, reason });
  const old = parseBlocked([entry("1.0.0")]);
  assert.deepEqual(await problemsOf(main, MAIN, old), []);
  await main.release({ otherBlocked: old });
  // With a newer one gone, it would come back.
  await main.block([entry("1.0.2")]);
  const message = uploaded("ai.phi.one", "1.0.0", "");
  assert.deepEqual(await problemsOf(main, MAIN, old), [`blocked.json: ${message}`]);
  await main.build();
  await assert.rejects(main.sign({ otherBlocked: old }), { message });
});

test("blocking what main already published stops no release of main", async (t) => {
  const { staging, main } = await both(t);
  await main.add("one");
  await staging.release();
  await main.release();
  const entry = { id: "ai.phi.one", versions: ["1.0.0"], reason };
  // Only staging has the entry yet: it decides what is signed, and lists nothing.
  const otherBlocked = parseBlocked([entry]);
  assert.deepEqual(await problemsOf(main, MAIN, otherBlocked), []);
  assert.deepEqual((await main.release({ otherBlocked })).index.blocked, []);
  await main.block([entry]);
  assert.deepEqual(await problemsOf(main, MAIN, otherBlocked), []);
  const { index } = await main.release({ otherBlocked });
  assert.deepEqual(index.blocked, [entry]);
  assert.deepEqual(index.plugins[0]!.versions, []);
});

test("the blocked.json of the other branch is read whole or stops everything", async (t) => {
  const file = path.join(await workspace(t), "other.json");
  await assert.rejects(readOtherBlocked(file), /the other branch.*ENOENT/);
  for (const text of ["", "<html>", "{}", '[{"id":"ai.phi.one"}]']) {
    await writeFile(file, text);
    await assert.rejects(readOtherBlocked(file), /blocked\.json of the other branch/);
  }
  await writeFile(file, "[]");
  assert.deepEqual(await readOtherBlocked(file), []);
});

test("without keys main can be checked and not signed", async (t) => {
  const { staging, main } = await both(t);
  await main.writeKeys({ primary: "", backup: "" });
  await staging.add("one");
  await staging.release();
  assert.deepEqual(await problemsOf(main, MAIN), []);
  await assert.rejects(readKeys(main.root, "main"), {
    message: "keys.json has no keys for main yet; see docs/publishing.md",
  });
  assert.deepEqual(await readKeys(main.root, "staging"), staging.keys);
  // Else a package nobody approved would install in the Athena of everybody.
  await main.writeKeys({ ...main.publicKeys, backup: staging.publicKeys.backup });
  for (const branch of BRANCHES)
    await assert.rejects(readKeys(main.root, branch), /staging and main have a key in common/);
});

test("each branch changes only its own part of the site", async (t) => {
  const { staging, main } = await both(t);
  const site = path.join(staging.root, "site-branch");
  const files = async (...below: string[]) => {
    const names = await readdir(path.join(site, ...below), {
      recursive: true,
      withFileTypes: true,
    });
    const found = names
      .filter((item) => item.isFile())
      .map((item) => path.join(item.parentPath, item.name));
    return Object.fromEntries(
      await Promise.all(
        found.sort().map(async (file) => [path.relative(site, file), await readFile(file, "utf8")]),
      ),
    );
  };
  const place = (one: Setup) => placeIn(site, one, one.repository === MAIN ? staging : main);
  await mkdir(site);
  await main.add("one");
  await main.release();
  await place(main);
  const first = await files("v1");
  assert.equal(first["v1/index.json"], main.online());
  assert.deepEqual(await files(), { ...first, ".nojekyll": "" });

  await staging.release();
  await place(staging);
  assert.deepEqual(await files("v1"), first);
  const other = await files("staging");
  assert.equal(other["staging/v1/index.json"], staging.online());
  assert.ok(other["staging/v1/plugins/ai.phi.one/1.0.0/README.md"]);

  await main.block([{ id: "ai.phi.one", versions: ["1.0.0"], reason }]);
  const old = path.join(main.root, "old");
  await cp(main.work, old, { recursive: true });
  await main.release();
  await place(main);
  // Nothing of the old list stays, and the same once more changes nothing.
  assert.deepEqual(Object.keys(await files("v1")), ["v1/index.json"]);
  await place(main);
  assert.deepEqual(await files("staging"), other);
  await assert.rejects(place({ ...main, work: old }), /list \d+ is not newer than list \d+/);
  assert.equal((await files("v1"))["v1/index.json"], main.online());
});

test("a site that lost the list of the other branch is not put online", async (t) => {
  const { staging, main } = await both(t);
  const site = path.join(staging.root, "site-branch");
  await mkdir(site);
  await main.add("one");
  await staging.release();
  await main.release();
  const lost =
    /^Error: the branch site has no list of main, which is online .* restore the branch site/;
  await assert.rejects(placeIn(site, staging, main), lost);
  assert.deepEqual(await readdir(site), []);
  // Also one of before its keys were replaced, or when its keys are not known here.
  const current = testKeys().publicKeys;
  const retired = [main.publicKeys.primary];
  await assert.rejects(placeIn(site, staging, { ...main, keys: { current, retired } }), lost);
  const unknown = { ...main, keys: undefined } as unknown as Setup;
  await assert.rejects(placeIn(site, staging, unknown), lost);
  // Not to know is not to have none.
  const away: typeof fetch = async () => new Response("", { status: 503 });
  await assert.rejects(placeIn(site, staging, { ...main, site: away }), /answered 503/);

  // What is no list of ours is no loss, and before the first list there is none.
  const other: typeof fetch = async () => new Response("<html>");
  await placeIn(site, staging, { ...main, site: other });
  await rm(path.join(site, "staging"), { recursive: true });
  main.setOnline(undefined);
  await placeIn(site, staging, main);
  assert.deepEqual((await readdir(site)).sort(), [".nojekyll", "staging"]);
});

test("the backup key replaces the list of a thief on the site too", async (t) => {
  const s = await setup(t);
  await s.add("one");
  await s.release();
  const site = path.join(s.root, "site-branch");
  const far = sealIndex(
    JSON.stringify({ ...openList(s.online()!, s.publicKeys).index, serial: 9_000_000_000_000 }),
    "primary",
    s.privateKeys.primary,
  );
  const list = path.join(site, "v1/index.json");
  await mkdir(path.dirname(list), { recursive: true });
  await writeFile(list, far);
  const place = () => placeIn(site, s);
  await assert.rejects(place(), /is not newer/);
  await s.build();
  await s.sign({ key: "backup", online: far });
  await place();
  assert.equal(openList(await readFile(list, "utf8"), s.publicKeys).key, "backup");
});

test("a link in the site leads nowhere", async (t) => {
  const s = await setup(t, STAGING);
  await s.add("one");
  await s.release();
  const site = path.join(s.root, "site-branch");
  await mkdir(path.join(site, "v1"), { recursive: true });
  await writeFile(path.join(site, "v1/index.json"), "of main");
  const place = () => placeIn(site, s);
  await symlink(".", path.join(site, "staging"));
  await assert.rejects(place(), /staging in the site is a link/);
  await rm(path.join(site, "staging"));
  await mkdir(path.join(site, "staging"));
  await symlink("../v1", path.join(site, "staging/v1"));
  await assert.rejects(place(), /staging\/v1 in the site is a link/);
  await rm(path.join(site, "staging/v1"));
  await symlink("v1/index.json", path.join(site, ".nojekyll"));
  await place();
  assert.equal(await readFile(path.join(site, "v1/index.json"), "utf8"), "of main");
});
