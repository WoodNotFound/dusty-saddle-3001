import assert from "node:assert/strict";
import { chmod, mkdir, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { unzipSync } from "fflate";
import { signPackage, withoutSignature } from "@phi-ai/athena-plugin-sdk/package-format";
import { checkLists, checkPlugins } from "./check.mts";
import { commit, git, manifestOf, packageOf, testKeys, workspace, writePlugin } from "./fixtures";
import { sha256 } from "./index.mts";
import { fileOf, tagOf } from "./names.mts";
import { notPublished } from "./new-plugins.mts";
import { packFor } from "./pack.mts";
import { NO_DEPENDENCIES } from "./registry-fixtures";
import { COMMUNITY, setup } from "./release-fixtures";
import { buildRelease } from "./release.mts";

// What a release says that a community plugin was made from. Nobody packs a
// published one again: the tree of its folder tells whether it is the same.

const NOTES = "community.ada.notes";
const FOLDER = "plugins/ada/notes";
/** Right for the tools of another day, and not for those of today. */
const OLD = { contributes: { widgets: [] } };
const TOOL = {
  contributes: {
    toolSummary: "Sends.",
    tools: [
      {
        name: "send",
        title: { en: "Send" },
        description: "Sends.",
        effect: "write",
        inputSchema: { type: "object" },
      },
    ],
  },
};

type Setup = Awaited<ReturnType<typeof setup>>;

const treeIn = (s: Setup) => git(s.root, "rev-parse", `HEAD:${FOLDER}`);

async function check(s: Setup): Promise<string[]> {
  const released = await s.published();
  return [
    ...(await checkLists(s.root, COMMUNITY, released.versions)),
    ...(await checkPlugins(s.root, COMMUNITY, released)),
  ].map(({ plugin, problem }) => `${plugin}: ${problem}`);
}

/** Without a commit before it. */
const buildAsItIs = ({ work, root, releases, cache }: Setup) =>
  buildRelease({ work, root, repository: COMMUNITY, releases, cache });

function put(s: Setup, version: string, source: object | undefined, more = {}): void {
  const files: Record<string, string> = source ? { "SOURCE.json": JSON.stringify(source) } : {};
  const bytes = signPackage(
    packageOf(NOTES, version, files, more),
    "primary",
    s.privateKeys.primary,
  );
  s.stored.set(tagOf(COMMUNITY, NOTES, version), { name: fileOf(NOTES, version), bytes });
}

const sourceIn = (bytes: Uint8Array) => {
  const file = unzipSync(bytes)["SOURCE.json"];
  return file && JSON.parse(Buffer.from(file).toString());
};

test("a release says what a package was made from, and nothing else does", async (t) => {
  const s = await setup(t, COMMUNITY);
  await s.add("ada/notes");
  await s.build();
  const file = path.join(s.work, "unsigned", fileOf(NOTES, "1.0.0"));
  assert.deepEqual(sourceIn(await readFile(file)), { tree: treeIn(s), kind: "model" });
  const packed = await packFor(COMMUNITY, path.join(s.root, FOLDER), path.join(s.root, "out"), {
    cache: s.cache,
  });
  assert.equal(sourceIn(await readFile(packed.file)), undefined);

  const ours = await setup(t);
  await ours.add("one");
  await ours.build();
  const our = path.join(ours.work, "unsigned", fileOf("ai.phi.one", "1.0.0"));
  assert.equal(sourceIn(await readFile(our)), undefined);
});

test("a release starts no plugin, which could change the package of another one", async (t) => {
  const s = await setup(t, COMMUNITY);
  await s.add("ada/notes");
  const code = "export const plugin = { manifest: {}, activate() { throw new Error('it ran'); } };";
  await writeFile(path.join(s.root, FOLDER, "src/index.ts"), code);
  await s.build();
  assert.match((await check(s)).join(), /it cannot be started: it ran/);
});

test("a release is made from a commit alone", async (t) => {
  const s = await setup(t, COMMUNITY);
  await s.add("ada/notes");
  await assert.rejects(buildAsItIs(s), /not a git repository/);
  git(s.root, "init", "--quiet");
  git(s.root, "commit", "--quiet", "--allow-empty", "--message", "Nothing");
  const words = { message: `${FOLDER} has changes that are not committed` };
  await assert.rejects(buildAsItIs(s), words);
  assert.ok((await checkPlugins(s.root, COMMUNITY, { versions: new Map(), plugins: [] })).length);
  commit(s.root);
  await buildAsItIs(s);

  const readme = path.join(s.root, FOLDER, "README.md");
  await chmod(readme, 0o755);
  await assert.rejects(buildAsItIs(s), words);
  await chmod(readme, 0o644);
  // Git says nothing of this one.
  await writeFile(path.join(s.root, ".git/info/exclude"), "*.txt\n");
  await writeFile(path.join(s.root, FOLDER, "more.txt"), "more");
  await assert.rejects(buildAsItIs(s), words);
  await rm(path.join(s.root, FOLDER, "more.txt"));
  git(s.root, "update-index", "--assume-unchanged", `${FOLDER}/README.md`);
  await writeFile(readme, "# Other\n");
  assert.equal(git(s.root, "status", "--short", FOLDER), "");
  await assert.rejects(buildAsItIs(s), words);
});

test("a published version is compared by its tree, and not packed again", async (t) => {
  const s = await setup(t, COMMUNITY);
  await s.add("ada/notes");
  await s.add("bob/clock");
  await s.release();
  // The history was cleaned, and the files are the same.
  await rename(path.join(s.root, ".git"), path.join(s.root, "git-before"));
  assert.deepEqual(await s.build(), []);
  assert.deepEqual(await readdir(path.join(s.work, "unsigned")), []);
  assert.deepEqual(await check(s), []);

  // Nobody ran the check.
  await s.add("ada/notes", "1.0.0", "# Other\n");
  const changed = `${NOTES} changed, but 1.0.0 is published: raise its version`;
  await assert.rejects(s.build(), { message: changed });
  assert.deepEqual(await check(s), [
    `${FOLDER}: it changed, but 1.0.0 is published: raise the version above 1.0.0`,
  ]);
  await s.add("ada/notes", "1.0.1", "# Other\n");
  assert.deepEqual(await check(s), []);
  assert.deepEqual(await s.build(), [`${NOTES}-v1.0.1`]);
  assert.deepEqual(await readdir(path.join(s.work, "unsigned")), [fileOf(NOTES, "1.0.1")]);
});

test("a published package that does not say it stops everything", async (t) => {
  for (const source of [undefined, {}, { tree: 1, kind: "model" }, { tree: "0".repeat(40) }]) {
    const s = await setup(t, COMMUNITY);
    await s.add("ada/notes");
    put(s, "1.0.0", source);
    const words = /^Error: community\.ada\.notes-v1\.0\.0\b.*SOURCE\.json/;
    await assert.rejects(s.build(), words);
    await assert.rejects(check(s), words);
  }
});

test("one that did not change is not looked into, though the tools cannot read it", async (t) => {
  const s = await setup(t, COMMUNITY);
  t.mock.method(console, "warn", () => {});
  await s.add("bob/clock");
  await writePlugin(s.root, FOLDER, manifestOf(NOTES, "1.0.0", OLD), {
    "package.json": '{ "scripts": {} }',
    "pnpm-lock.yaml": "lockfileVersion: '7.0'",
    "src/index.ts": "this is no code",
    "tests/a.test.ts": "nor is this",
  });
  commit(s.root);
  assert.equal((await check(s)).length, 1);
  put(s, "1.0.0", { tree: treeIn(s), kind: "model" }, OLD);
  assert.deepEqual(await check(s), []);
  await s.release();
  const reason = { en: "It lost keys." };
  await s.block([{ id: NOTES, versions: ["1.0.0"], reason }]);
  assert.deepEqual(await check(s), []);
  const { added, index } = await s.release();
  assert.deepEqual(added, []);
  assert.equal(index.blocked.length, 1);

  // Changed, it has to be right.
  await writeFile(path.join(s.root, FOLDER, "README.md"), "# Other\n");
  assert.equal((await check(s)).length, 1);
  await writePlugin(s.root, FOLDER, manifestOf(NOTES, "2.0.0", OLD));
  assert.match((await check(s)).join(), /widgets|scripts/);
  // Nor may somebody else have it.
  await s.block([]);
  put(s, "1.0.0", { tree: "0".repeat(40), kind: "model" }, OLD);
  await s.add("ada/notes", "2.0.0");
  await mkdir(path.join(s.root, "plugins/eve"));
  await rename(path.join(s.root, FOLDER), path.join(s.root, "plugins/eve/notes"));
  commit(s.root);
  put(s, "2.0.0", { tree: git(s.root, "rev-parse", "HEAD:plugins/eve/notes"), kind: "model" });
  assert.ok((await check(s)).includes("plugins/eve/notes: its id must be community.eve.notes"));
});

test("no version is of another kind, also when the one before cannot be read", async (t) => {
  const s = await setup(t, COMMUNITY);
  t.mock.method(console, "warn", () => {});
  for (const more of [OLD, TOOL]) {
    put(s, "1.0.0", { tree: "0".repeat(40), kind: "tool" }, more);
    await s.add("ada/notes", "2.0.0");
    const [problem, ...others] = await check(s);
    assert.match(problem!, /^plugins\/ada\/notes: .*(?:never changes|no version may change)/);
    assert.deepEqual(others, []);
  }
  put(s, "1.0.0", { tree: "0".repeat(40), kind: "model" }, OLD);
  assert.deepEqual(await check(s), []);
});

test("a link shows in the check, whatever the checkout made of it", async (t) => {
  const s = await setup(t, COMMUNITY);
  await s.add("ada/notes");
  await symlink("/etc/hosts", path.join(s.root, FOLDER, "notes.txt"));
  await s.published();
  const problem = `${FOLDER}: notes.txt is a link: put the file itself there`;
  const nothing = { versions: new Map(), plugins: [] };
  assert.deepEqual(
    (await checkPlugins(s.root, COMMUNITY, nothing)).map((one) => `${one.plugin}: ${one.problem}`),
    [problem],
  );
  const other = path.join(await workspace(t), "other");
  git(s.root, "-c", "core.symlinks=false", "clone", "--quiet", s.root, other);
  git(other, "config", "core.symlinks", "false");
  assert.equal(await readFile(path.join(other, FOLDER, "notes.txt"), "utf8"), "/etc/hosts");
  assert.deepEqual(
    (await checkPlugins(other, COMMUNITY, nothing)).map((one) => `${one.plugin}: ${one.problem}`),
    [problem],
  );
  await assert.rejects(s.build(), /notes\.txt is a link/);
});

/** One with a name that is far too long for a list with a few of them. */
const longName = (s: Setup, version: string, size: number) =>
  writePlugin(
    s.root,
    FOLDER,
    manifestOf(NOTES, version, { meta: { name: { en: "n".repeat(size) }, summary: { en: "A" } } }),
    NO_DEPENDENCIES,
  );

test("what the tools make is no name for a file or a folder of a plugin", async (t) => {
  for (const name of ["SOURCE.json", "source.JSON", "LICENSES.txt", "licenses.TXT"]) {
    const s = await setup(t, COMMUNITY);
    await writePlugin(
      s.root,
      FOLDER,
      manifestOf(NOTES, "1.0.0", { ui: { entry: `${name}/deep/index.html` } }),
      { ...NO_DEPENDENCIES, [`${name}/deep/index.html`]: "<p>" },
    );
    const words = `${name} is a name that the tools need for a file of their own`;
    assert.deepEqual(await check(s), [`${FOLDER}: it cannot be packed: ${words}`]);
    await assert.rejects(s.build(), { message: words });
  }
});

test("the check counts what a release puts into the package", async (t) => {
  const s = await setup(t, COMMUNITY);
  const cache = path.join(s.cache, "assets");
  const asset = { url: "https://example.com/a", size: 1, sha256: sha256(Buffer.from("a")) };
  await mkdir(cache, { recursive: true });
  await writeFile(path.join(cache, asset.sha256), "a");
  await s.add("ada/notes");
  // Beside athena-plugin.json, index.mjs, README.md, icon.svg, LICENSES.txt and assets.json.
  const fill = async (entries: number) => {
    const files = [];
    // Folders count, and a deep one needs only one download.
    for (let left = entries - 6; left > 0; left -= 200) {
      const place = Array.from({ length: Math.min(left, 200) }, () => "a");
      files.push({ ...asset, path: [`d${files.length}`, ...place.slice(1)].join("/") });
    }
    await writeFile(path.join(s.root, FOLDER, "assets.json"), JSON.stringify({ files }));
    const { versions, plugins } = await s.published();
    return checkPlugins(s.root, COMMUNITY, { versions, plugins }, { cache });
  };
  assert.deepEqual(await fill(9999), []);
  await s.build();
  const [problem] = await fill(10_000);
  const words = /there are 10001 files and folders, and Athena takes 10000/;
  assert.match(problem!.problem, words);
  await assert.rejects(s.build(), words);
});

test("a list that would be too long to be signed is found by the check, and stops the release", async (t) => {
  const s = await setup(t, COMMUNITY);
  await s.add("ada/notes");
  const tooLong = "the list would be over 5 MB, which is all that Athena reads";
  await longName(s, "1.0.0", 2_700_000);
  await s.release();
  // Each is right by itself. Together with the old one they are not.
  await longName(s, "1.0.1", 2_700_000);
  assert.deepEqual(await check(s), [`index.json: ${tooLong}`]);
  await assert.rejects(s.build(), { message: tooLong });
  await longName(s, "1.0.1", 100);
  assert.deepEqual(await check(s), []);
  await s.build();
  // Blocked, the old one is not in it.
  await longName(s, "1.0.1", 2_700_000);
  await s.block([{ id: NOTES, versions: ["1.0.0"], reason: { en: "Its name is too long." } }]);
  assert.deepEqual(await check(s), []);
  await s.release();
  // Nor are two new ones, each of which is right by itself.
  await longName(s, "1.0.2", 1_300_000);
  await s.add("bob/clock");
  const clock = manifestOf("community.bob.clock", "1.0.0", {
    meta: { name: { en: "n".repeat(1_300_000) }, summary: { en: "A" } },
  });
  await writeFile(path.join(s.root, "plugins/bob/clock/athena-plugin.json"), JSON.stringify(clock));
  assert.deepEqual(await check(s), [`index.json: ${tooLong}`]);
});

test("only a package that we signed counts as published", async (t) => {
  const s = await setup(t, COMMUNITY);
  await s.add("ada/notes");
  await s.release();
  const folder = path.join(s.root, FOLDER);
  const left = () => notPublished(s.root, COMMUNITY, s.releases);
  assert.deepEqual(await left(), []);
  const tag = tagOf(COMMUNITY, NOTES, "1.0.0");
  const right = s.stored.get(tag)!;
  const source = { "SOURCE.json": JSON.stringify({ tree: treeIn(s), kind: "model" }) };
  const thief = testKeys().privateKeys.primary;
  for (const bytes of [
    withoutSignature(right.bytes),
    signPackage(withoutSignature(right.bytes), "primary", thief),
    // Ours, and of another plugin.
    signPackage(
      packageOf("community.bob.clock", "1.0.0", source),
      "primary",
      s.privateKeys.primary,
    ),
    Buffer.from("no package"),
  ]) {
    s.stored.set(tag, { ...right, bytes });
    assert.deepEqual(await left(), [folder]);
  }
  s.stored.set(tag, right);
  assert.deepEqual(await left(), []);
});

test("a community without a plugin has a release with nothing in it", async (t) => {
  const s = await setup(t, COMMUNITY);
  assert.deepEqual(await check(s), []);
  assert.deepEqual(await s.build(), []);
  // Otherwise there would be nothing to hand to the next step.
  assert.deepEqual((await readdir(s.work)).sort(), ["README.txt", "published", "unsigned"]);
  assert.match(await readFile(path.join(s.work, "README.txt"), "utf8"), /published/);
  assert.deepEqual((await s.release()).index.plugins, []);
});

test("the signing takes only a package that says the tree of the commit", async (t) => {
  const s = await setup(t, COMMUNITY);
  await s.add("ada/notes");
  await s.build();
  const file = path.join(s.work, "unsigned", fileOf(NOTES, "1.0.0"));
  const right = await readFile(file);
  for (const [source, words] of [
    [undefined, /has no SOURCE\.json/],
    [{ tree: "0".repeat(40), kind: "model" }, /SOURCE\.json in .* is not the one of its source/],
    [{ tree: treeIn(s), kind: "tool" }, /SOURCE\.json in .* is not the one of its source/],
  ] as const) {
    const files = Object.fromEntries(
      Object.entries(unzipSync(right)).map(([name, bytes]) => [
        name,
        Buffer.from(bytes).toString(),
      ]),
    );
    delete files["SOURCE.json"];
    if (source) files["SOURCE.json"] = JSON.stringify(source);
    await writeFile(file, packageOf(NOTES, "1.0.0", files));
    await assert.rejects(s.sign(), words);
  }
  await writeFile(file, right);
  await s.sign();
});
