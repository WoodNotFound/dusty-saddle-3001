import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { publicKeyText, signPackage } from "@phi-ai/athena-plugin-sdk/package-format";
import { checkAll } from "./check.mts";
import { manifestOf, packageOf, testKeys, workspace, writePlugin } from "./fixtures";
import { parseBlocked, sha256 } from "./index.mts";
import {
  branchOf,
  downloadUrl,
  fileOf,
  publishingBranch,
  readPublisher,
  readRepository,
  tagOf,
} from "./names.mts";
import { openList, readKeys } from "./online.mts";
import { pluginFolders } from "./plugins.mts";
import { confirmRelease } from "./publish.mts";
import { readPublished } from "./published.mts";
import { NO_DEPENDENCIES } from "./registry-fixtures";
import { COMMUNITY, FROM_OURS, MAIN, NAME, setup, SITES } from "./release-fixtures";

// The same tools in the repository with the plugins by other people: another
// place and id for a plugin, one branch, and packages that no tool of today made.

const NOTES = "community.ada.notes";
const reason = { en: "It lost keys." };

type Setup = Awaited<ReturnType<typeof setup>>;

/** What a pull request is told. */
async function check({
  root,
  repository,
  published,
  releases,
  cache,
  site,
}: Setup): Promise<string[]> {
  // Which also commits what is there.
  await published();
  return (await checkAll({ root, repository, releases, cache, fetch: site })).map(
    ({ plugin, problem }) => `${plugin}: ${problem}`,
  );
}

/** What the tools say beside their result. */
function warnings(t: TestContext): string[] {
  const said: string[] = [];
  t.mock.method(console, "warn", (text: string) => said.push(text));
  return said;
}

/** The versions in the list people get, by plugin. */
const listed = (s: Setup) =>
  Object.fromEntries(
    openList(s.online()!, s.keys.current).index.plugins.map(({ id, versions }) => [
      id,
      versions.map(({ version }) => version),
    ]),
  );

/** Puts a signed package into the releases, as a run or a thief would. */
function putRelease(
  s: Setup,
  version: string,
  options: { id?: string; more?: object; key?: "primary" | "backup"; tag?: string } = {},
): Uint8Array {
  const { id = NOTES, more = {}, key = "primary" } = options;
  const source = { "SOURCE.json": JSON.stringify({ tree: "0".repeat(40), kind: "model" }) };
  const bytes = signPackage(packageOf(id, version, source, more), key, s.privateKeys[key]);
  s.stored.set(options.tag ?? tagOf(COMMUNITY, id, version), { name: fileOf(id, version), bytes });
  return bytes;
}
/** Right for the tools of its day, and not for those of today. */
const OLD = { contributes: { widgets: [] } };

const confirm = (s: Setup) =>
  confirmRelease({ ...s, keys: s.keys, repository: COMMUNITY, fetch: s.site, tries: 1 });

test("a plugin has its author's folder and an id that says the same", async (t) => {
  const s = await setup(t, COMMUNITY);
  await s.add("ada/notes");
  assert.deepEqual(pluginFolders(s.root, "community"), [path.join(s.root, "plugins/ada/notes")]);
  assert.deepEqual(await check(s), []);
  await s.build();
  await s.sign();
  for (const id of ["ai.phi.notes", "community.bob.notes", "community.ada.notes.x"]) {
    await writePlugin(s.root, "plugins/ada/notes", manifestOf(id));
    assert.deepEqual(await check(s), ["plugins/ada/notes: its id must be community.ada.notes"]);
    await s.build();
    await assert.rejects(s.sign(), {
      message: "plugins/ada/notes: its id must be community.ada.notes",
    });
  }
});

test("what a plugin says of itself gives a workflow no command", async (t) => {
  const s = await setup(t, COMMUNITY);
  const id = "community.ada.notes";
  await writePlugin(
    s.root,
    "plugins/ada/notes",
    manifestOf(id, "1.0.0", { contributes: { "x\n::a::": [] } }),
    NO_DEPENDENCIES,
  );
  const { publisher, name, branch: _, site, tagPrefix, ...more } = COMMUNITY;
  const branches = { main: { site, tagPrefix } };
  await writeFile(
    path.join(s.root, "repository.json"),
    JSON.stringify({ publisher, name, branches, ...more }),
  );
  const { status, stderr } = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "tools/cli.mts",
      "package",
      path.join(s.root, "plugins/ada/notes"),
      "--root",
      s.root,
    ],
    { cwd: path.resolve(import.meta.dirname, ".."), encoding: "utf8" },
  );
  assert.equal(status, 1);
  assert.match(stderr, /::a::/);
  assert.doesNotMatch(stderr, /^\s*::/m);
});

test("the key of our plugins signs none of the community", async (t) => {
  const s = await setup(t);
  await writePlugin(s.root, "plugins/notes", manifestOf(NOTES));
  await s.build();
  await assert.rejects(s.sign(), { message: "plugins/notes: its id must start with ai.phi." });
  // Where they were before they had a repository of their own.
  await rm(path.join(s.root, "plugins"), { recursive: true });
  await writePlugin(s.root, "community/ada/notes", manifestOf(NOTES));
  assert.deepEqual(pluginFolders(s.root, "phi"), []);
});

test("the settings of the community's repository are for one branch", async (t) => {
  const root = await workspace(t);
  const write = (value: object) =>
    writeFile(path.join(root, "repository.json"), JSON.stringify(value));
  const branches = { main: SITES.main };
  const right = { publisher: "community", name: NAME, branches, ...FROM_OURS };
  await write(right);
  assert.equal(await readPublisher(root), "community");
  assert.deepEqual(await readRepository(root, "main"), COMMUNITY);
  await assert.rejects(readRepository(root, "staging"), /only main is published/);
  const [list] = FROM_OURS.official;
  for (const [value, words] of [
    [{ ...right, branches: SITES }, /has a branch staging, and only main is published/],
    [{ ...right, branches: {} }, /needs a site for main/],
    [
      { ...right, branches: { main: { ...SITES.main, tagPrefix: "main/" } } },
      /needs the tagPrefix "" for main/,
    ],
    [{ ...right, packagesFrom: undefined }, /needs packagesFrom/],
    [{ ...right, packagesFrom: [] }, /needs packagesFrom/],
    [{ ...right, packagesFrom: ["plugins"] }, /needs packagesFrom/],
    [{ ...right, official: undefined }, /needs official/],
    [{ ...right, official: [] }, /needs official/],
    [{ ...right, official: [{ ...list, list: "http://example.com/" }] }, /needs official/],
    [{ ...right, official: [{ ...list, keys: { primary: "one" } }] }, /needs official/],
    [
      { ...right, publisher: "phi", branches: SITES },
      /only the community's repository has packagesFrom and official/,
    ],
  ] as const) {
    await write(value);
    await assert.rejects(readRepository(root, "main"), words);
  }
});

test("the branch of the community is main, whatever a run is for", () => {
  for (const env of [
    {},
    { GITHUB_REF_NAME: "feat/x" },
    { GITHUB_REF_NAME: "12/merge", GITHUB_BASE_REF: "staging" },
  ]) {
    assert.equal(branchOf("community", undefined, env), "main");
    assert.throws(() => publishingBranch("community", undefined, env), /only main is published/);
  }
  assert.equal(publishingBranch("community", undefined, { GITHUB_REF_NAME: "main" }), "main");
  for (const choose of [branchOf, publishingBranch])
    assert.throws(() => choose("community", "staging", {}), /--branch is main, not staging/);
});

test("a community release goes from the check to the people without another branch", async (t) => {
  const s = await setup(t, COMMUNITY);
  for (const name of ["bob/clock", "ada/notes", "ada/bells"]) await s.add(name);
  // It has no order.json, so the list goes by the ids.
  assert.deepEqual(await check(s), []);
  const { added, index } = await s.release();
  await confirm(s);
  const ids = ["community.ada.bells", NOTES, "community.bob.clock"];
  assert.deepEqual(
    added,
    ids.map((id) => `${id}-v1.0.0`),
  );
  assert.deepEqual(
    index.plugins.map(({ id }) => id),
    ids,
  );
  assert.deepEqual(index.plugins[1]!.author, {
    name: "ada",
    url: `https://github.com/${NAME}/tree/main/plugins/ada/notes`,
  });
  assert.deepEqual(await check(s), []);

  // Ours still cannot do without it.
  const ours = await setup(t);
  await ours.add("one");
  await rm(path.join(ours.root, "order.json"));
  assert.match((await check(ours)).join(), /^order\.json: ENOENT/);
  await ours.build();
  await assert.rejects(ours.sign(), /ENOENT.*order\.json/);
});

test("blocked.json of the community is for its own plugins and its one list", async (t) => {
  const s = await setup(t, COMMUNITY);
  await s.add("ada/notes");
  await s.release();
  const entry = { id: NOTES, versions: ["1.0.0"], reason };
  for (const [value, words] of [
    [{ ...entry, id: "ai.phi.gmail" }, /ai\.phi\.gmail is no plugin of this repository/],
    [{ ...entry, branches: ["staging"] }, /community\.ada\.notes has "branches".*take it out/],
    [{ ...entry, branches: ["main"] }, /community\.ada\.notes has "branches".*take it out/],
  ] as const) {
    await s.block([value]);
    assert.match((await check(s)).join("\n"), words);
    await s.build();
    await assert.rejects(s.sign(), words);
    await assert.rejects(s.ready(), words);
  }
  await s.block([{ ...entry, versions: ["1.0.1"] }]);
  const never = "blocked.json: community.ada.notes 1.0.1 was never published";
  assert.deepEqual(await check(s), [never]);
  await assert.rejects(s.sign(), { message: never });

  await s.block([entry]);
  assert.deepEqual((await s.release()).index.plugins[0]!.versions, []);
  await s.add("ada/notes", "1.0.0+2");
  const again = "1.0.0+2 is blocked: raise its version";
  assert.ok((await check(s)).includes(`plugins/ada/notes: ${again}`));
  await s.build();
  await assert.rejects(s.sign(), { message: `${NOTES} ${again}` });
});

test("ours can block a community version, which it never published", async (t) => {
  const s = await setup(t);
  await s.add("one");
  const entry = { id: NOTES, versions: ["1.0.0"], reason };
  await s.block([entry]);
  assert.deepEqual(await check(s), [
    'blocked.json: community.ada.notes 1.0.0 was never published here: add "unpublished": true',
  ]);
  await s.block([{ ...entry, unpublished: true }]);
  assert.deepEqual(await check(s), []);
  assert.deepEqual((await s.release()).index.blocked, [entry]);
  assert.deepEqual(parseBlocked([entry], "phi"), [entry]);
});

test("an old package that cannot be read is left out, and still counts", async (t) => {
  const s = await setup(t, COMMUNITY);
  const said = warnings(t);
  await s.add("ada/notes", "1.0.0");
  await s.add("bob/clock");
  await s.release();
  putRelease(s, "1.1.0", { more: OLD });
  await s.add("ada/notes", "1.1.1");
  await s.build();
  await s.sign();
  assert.equal(said.length, 1);
  assert.match(said[0]!, /^community\.ada\.notes-v1\.1\.0 is not listed: .*widgets/);

  // The version has to be above it, and nobody can say what changed since.
  const major =
    "plugins/ada/notes: 1.1.0 is published and cannot be compared with: raise the major version";
  assert.deepEqual(await check(s), [major]);
  await s.add("ada/notes", "1.0.9");
  assert.deepEqual(await check(s), [
    "plugins/ada/notes: 1.0.9 is not above 1.1.0, which is published",
  ]);
  await s.add("ada/notes", "2.0.0");
  assert.deepEqual(await check(s), []);

  await s.release();
  assert.deepEqual(listed(s), { [NOTES]: ["2.0.0", "1.0.0"], "community.bob.clock": ["1.0.0"] });
  // Whoever has it can still be protected.
  const entry = { id: NOTES, versions: ["1.1.0"], reason };
  await s.block([entry]);
  assert.deepEqual(await check(s), []);
  assert.deepEqual((await s.release()).index.blocked, [entry]);
  assert.deepEqual(listed(s), { [NOTES]: ["2.0.0", "1.0.0"], "community.bob.clock": ["1.0.0"] });
});

test("a plugin of which no version can be read is not in the list at all", async (t) => {
  const s = await setup(t, COMMUNITY);
  warnings(t);
  await s.add("bob/clock");
  putRelease(s, "1.0.0", { more: OLD });
  await s.block([{ id: NOTES, versions: ["1.0.0"], reason }]);
  await s.release();
  assert.deepEqual(listed(s), { "community.bob.clock": ["1.0.0"] });
});

test("an old package that is not what its release says stops everything", async (t) => {
  const s = await setup(t, COMMUNITY);
  warnings(t);
  await s.add("ada/notes", "3.0.0");
  const stops = async (words: RegExp) => {
    await assert.rejects(s.published(), words);
    await assert.rejects(async () => {
      await s.build();
      await s.sign();
    }, words);
    s.stored.clear();
  };
  // Also when it cannot be read whole.
  for (const more of [{}, OLD]) {
    putRelease(s, "1.0.0", { more, tag: `${NOTES}-v1.0.1` });
    await stops(/community\.ada\.notes-v1\.0\.1 holds community\.ada\.notes 1\.0\.0/);
    const tag = `${NOTES}-v1.0.0`;
    s.stored.set(tag, { name: fileOf(NOTES, "1.0.0"), bytes: packageOf(NOTES, "1.0.0", {}, more) });
    await stops(/not signed by us/);
    const other = signPackage(
      packageOf(NOTES, "1.0.0", {}, more),
      "primary",
      testKeys().privateKeys.primary,
    );
    s.stored.set(tag, { name: fileOf(NOTES, "1.0.0"), bytes: other });
    await stops(/not signed by us/);
  }
  putRelease(s, "0.5.0", { more: OLD });
  const { read } = s.releases;
  t.mock.method(s.releases, "read", async (tag: string) => ({
    ...(await read(tag))!,
    bytes: async () => Buffer.from("half"),
  }));
  await stops(/the download of .* is damaged/);
});

test("one of ours that cannot be read stops everything, as ever", async (t) => {
  const s = await setup(t);
  await s.add("one");
  await s.release();
  const bytes = signPackage(
    packageOf("ai.phi.one", "0.9.0", {}, OLD),
    "primary",
    s.privateKeys.primary,
  );
  s.stored.set("ai.phi.one-v0.9.0", { name: fileOf("ai.phi.one", "0.9.0"), bytes });
  await assert.rejects(s.build(), /widgets/);
});

/** Both keys are new; the old ones are for the list that is online alone. */
async function replaceKeys(s: Setup) {
  const next = testKeys();
  s.keys.current = next.publicKeys;
  s.keys.retired = [s.publicKeys.primary, s.publicKeys.backup];
  await s.writeKeys({ ...next.publicKeys, retired: s.keys.retired });
  assert.deepEqual(await readKeys(s.root, COMMUNITY), s.keys);
  return { privateKey: next.privateKeys.primary };
}
/** The primary key was stolen: it is retired, and the backup key is all there is. */
async function losePrimary(s: Setup) {
  s.keys.current = { primary: "", backup: s.publicKeys.backup };
  s.keys.retired = [s.publicKeys.primary];
  await s.writeKeys({ ...s.keys.current, retired: s.keys.retired });
  assert.deepEqual(await readKeys(s.root, COMMUNITY), s.keys);
}
const approvalOf = (s: Setup, id: string, version: string) => ({
  id,
  version,
  sha256: sha256(s.stored.get(tagOf(COMMUNITY, id, version))!.bytes),
});

test("with both keys replaced, the old packages that are approved stay as they are", async (t) => {
  const s = await setup(t, COMMUNITY);
  const said = warnings(t);
  for (const name of ["ada/notes", "bob/clock", "eve/maps"]) await s.add(name);
  await s.release();
  await s.add("ada/notes", "1.0.1");
  const before = await s.release();
  const old = s.online()!;
  const { privateKey } = await replaceKeys(s);
  const clock = approvalOf(s, "community.bob.clock", "1.0.0");

  // The signature of an old key says nothing any more, nor does an entry for
  // another package.
  await s.approve([approvalOf(s, NOTES, "1.0.1"), { ...clock, sha256: "0".repeat(64) }]);
  const wrong = (await check(s)).sort();
  assert.equal(wrong.length, 3);
  assert.match(wrong[0]!, /^approved-packages\.json: .*clock 1\.0\.0 .*another checksum/);
  const major =
    "1.0.0 is published and cannot be compared with: raise the major version, " +
    "or name 1.0.0 in approved-packages.json if it is ours";
  assert.deepEqual(wrong.slice(1), [`plugins/bob/clock: ${major}`, `plugins/eve/maps: ${major}`]);
  await s.build();
  await assert.rejects(s.sign({ privateKey }), /1\.0\.0 is signed with a retired key.*approved/);

  await s.approve([approvalOf(s, NOTES, "1.0.1"), clock]);
  await s.add("eve/maps", "2.0.0");
  assert.deepEqual(await check(s), []);
  said.length = 0;
  const { added, index } = await s.release({ privateKey });
  await confirm(s);
  assert.deepEqual(added, ["community.eve.maps-v2.0.0"]);
  assert.deepEqual(listed(s), {
    [NOTES]: ["1.0.1"],
    "community.bob.clock": ["1.0.0"],
    "community.eve.maps": ["2.0.0"],
  });
  assert.equal(said.filter((text) => /key that was replaced/.test(text)).length, 2);
  // Not signed again, so the same file at the same address.
  for (const at of [0, 1])
    assert.deepEqual(index.plugins[at]!.versions[0], before.index.plugins[at]!.versions[0]);
  assert.equal(
    index.plugins[1]!.versions[0]!.package.url,
    downloadUrl(COMMUNITY, clock.id, "1.0.0"),
  );
  assert.notEqual(s.online(), old);
  await s.release({ privateKey });
});

test("what a thief signed with the lost key is in no new list", async (t) => {
  const s = await setup(t, COMMUNITY);
  const said = warnings(t);
  await s.add("ada/notes");
  // A list far ahead of ours, and a higher version of another kind.
  await s.release({ now: new Date(Date.UTC(2030, 0, 1)) });
  const own = approvalOf(s, NOTES, "1.0.0");
  const tool = {
    name: "send",
    title: { en: "Send" },
    description: "Sends.",
    effect: "write",
    inputSchema: { type: "object" },
  };
  putRelease(s, "1.0.1", { more: { contributes: { toolSummary: "Sends.", tools: [tool] } } });
  await losePrimary(s);
  await s.approve([own]);

  await s.add("bob/clock");
  assert.deepEqual(await check(s), []);
  await s.build();
  await assert.rejects(s.sign(), /keys\.json has no primary key: sign with backup/);
  said.length = 0;
  await s.release({ key: "backup" });
  await confirm(s);
  assert.deepEqual(listed(s), { [NOTES]: ["1.0.0"], "community.bob.clock": ["1.0.0"] });
  assert.equal(said.length, 1);
  assert.match(said[0]!, /^community\.ada\.notes-v1\.0\.1 is not listed: .*key that was replaced/);
  // His version has a number that nobody gets again.
  await s.add("ada/notes", "1.0.1", "# Again\n");
  await assert.rejects(s.build(), /1\.0\.1 is published: raise its version/);
});

for (const id of ["ai.phi.gmail", "community.ada.notes.x"])
  test(`a thief's release of ${id}, which nobody here may block, stops nothing`, async (t) => {
    const s = await setup(t, COMMUNITY);
    const said = warnings(t);
    await s.add("ada/notes");
    await s.release();
    putRelease(s, "9.0.0", { id });
    await losePrimary(s);
    await s.approve([approvalOf(s, NOTES, "1.0.0")]);
    assert.deepEqual(await check(s), []);
    said.length = 0;
    await s.release({ key: "backup" });
    await confirm(s);
    assert.deepEqual(listed(s), { [NOTES]: ["1.0.0"] });
    assert.equal(said.length, 1);
    assert.ok(said[0]!.startsWith(`${id}-v9.0.0 is not listed: `));
  });

test("a foreign id that a key in use signed stops everything", async (t) => {
  for (const [id, more] of [
    ["ai.phi.gmail", {}],
    ["community.ada.notes.x", OLD],
  ] as const) {
    const s = await setup(t, COMMUNITY);
    putRelease(s, "9.0.0", { id, more });
    await s.build();
    await assert.rejects(s.sign(), { message: `${id} belongs to nobody who may publish here` });
  }
});

for (const more of [{}, { unpublished: true }])
  test(`a thief's version can be blocked beside ours of the same number${more.unpublished ? ", also one without a release" : ""}`, async (t) => {
    const s = await setup(t, COMMUNITY);
    warnings(t);
    await s.add("ada/notes");
    await s.release();
    if (!more.unpublished) putRelease(s, "1.0.0+evil");
    await losePrimary(s);
    await s.approve([approvalOf(s, NOTES, "1.0.0")]);
    const entry = { id: NOTES, versions: ["1.0.0+evil"], reason };
    await s.block([{ ...entry, ...more }]);
    assert.deepEqual(await check(s), []);
    // The list that is online is still one of the lost key.
    const { index } = await s.release({ key: "backup" });
    await confirm(s);
    assert.deepEqual(listed(s), { [NOTES]: ["1.0.0"] });
    assert.deepEqual(index.blocked, [entry]);
  });

test("a plugin without the folder of an author is said to be in the wrong place", async (t) => {
  const s = await setup(t, COMMUNITY);
  await s.add("ada/notes");
  await writePlugin(s.root, "plugins/foo", manifestOf("community.foo"));
  assert.deepEqual(await check(s), [
    "plugins/foo: a plugin has its place at plugins/<author>/<name>",
  ]);
});

test("only a readable key counts as retired", async (t) => {
  const s = await setup(t, COMMUNITY);
  const { primary, backup } = s.publicKeys;
  const { publicKey } = generateKeyPairSync("x25519");
  for (const retired of [
    ["a typing error"],
    [""],
    [primary.slice(0, -8)],
    [`${primary}\n`],
    [publicKeyText(publicKey)],
    [primary, ""],
    [null],
    primary,
  ])
    for (const current of [{ primary: "", backup }, testKeys().publicKeys]) {
      await s.writeKeys({ ...current, retired });
      await assert.rejects(readKeys(s.root, COMMUNITY), {
        message: "keys.json: retired of main must be a list of public keys",
      });
    }
});

test("the check says that an old package of ours can be approved", async (t) => {
  const s = await setup(t, COMMUNITY);
  warnings(t);
  await s.add("ada/notes");
  await s.release();
  await losePrimary(s);
  const approve = "in approved-packages.json if it is ours";
  assert.deepEqual(await check(s), [
    "plugins/ada/notes: 1.0.0 is published and cannot be compared with: " +
      `raise the major version, or name 1.0.0 ${approve}`,
  ]);
  // Not the one of the thief above it.
  putRelease(s, "1.0.1");
  assert.deepEqual(await check(s), [
    "plugins/ada/notes: 1.0.0 is not above 1.0.1, which is published: " +
      `raise the version, or name 1.0.0 ${approve}`,
  ]);
  await s.approve([approvalOf(s, NOTES, "1.0.0")]);
  assert.deepEqual(await check(s), []);
});

test("keys.json of the community has one branch, and says why a key is missing", async (t) => {
  const s = await setup(t, COMMUNITY);
  const { primary, backup } = s.publicKeys;
  const refused = async (value: object, words: RegExp) => {
    await writeFile(path.join(s.root, "keys.json"), JSON.stringify(value));
    await assert.rejects(readKeys(s.root, COMMUNITY), words);
  };
  await refused(
    { main: s.publicKeys, staging: testKeys().publicKeys },
    /keys\.json has keys for staging, and only main is published/,
  );
  for (const main of [
    { primary: "", backup },
    { primary: "", backup, retired: [] },
    { primary, backup: "" },
    { primary: "", backup: "", retired: [primary] },
  ])
    await refused({ main }, /keys\.json has no keys for main yet/);
  // Only when it is moved is nothing of it taken any more.
  await refused(
    { main: { primary, backup, retired: [primary] } },
    /keys\.json: a key of main is in use and retired/,
  );
  await writeFile(
    path.join(s.root, "keys.json"),
    JSON.stringify({ main: { primary: "", backup, retired: [primary] } }),
  );
  await readKeys(s.root, COMMUNITY);
  await assert.rejects(readKeys(s.root, MAIN), /keys\.json has no keys for main yet/);
});

test("the check finds a key of ours before the first release, and waits for the keys", async (t) => {
  const s = await setup(t, COMMUNITY);
  await s.add("ada/notes");
  await s.writeKeys({ primary: "", backup: "" });
  assert.deepEqual(await check(s), []);
  const [ours] = FROM_OURS.official;
  await s.writeKeys({ ...s.publicKeys, backup: ours!.keys.primary });
  assert.deepEqual(await check(s), ["keys.json: a key of main is one of our own lists"]);
});

test("approved-packages.json is held to its form", async (t) => {
  const s = await setup(t, COMMUNITY);
  await s.add("ada/notes");
  await s.release();
  const good = approvalOf(s, NOTES, "1.0.0");
  await s.approve([good]);
  assert.deepEqual(await check(s), []);
  await s.approve([{ ...good, version: "1.0.7" }]);
  assert.deepEqual(await check(s), [
    "approved-packages.json: community.ada.notes 1.0.7 was never published",
  ]);
  for (const value of [
    {},
    [null],
    [{ ...good, id: "ai.phi.notes" }],
    [{ ...good, version: "1.x" }],
    [{ ...good, sha256: "ABC" }],
    [good, good],
  ]) {
    await s.approve(value);
    await assert.rejects(s.sign(), /^Error: approved-packages\.json/);
  }
  await rm(path.join(s.root, "approved-packages.json"));
  await assert.rejects(s.sign(), /ENOENT.*approved-packages\.json/);
});

test("a plugin whose source is gone has every version blocked", async (t) => {
  const s = await setup(t, COMMUNITY);
  warnings(t);
  await s.add("ada/notes");
  await s.add("bob/clock");
  await s.release();
  await s.add("ada/notes", "1.0.1");
  await s.build();
  await s.sign();

  // Its pull request is checked while the run of the last version waits.
  await rm(path.join(s.root, "plugins/ada"), { recursive: true });
  const blocked = (...versions: string[]) => s.block([{ id: NOTES, versions, reason }]);
  assert.deepEqual(await check(s), [
    `blocked.json: ${NOTES} 1.0.0 has to be blocked, since its source is gone`,
  ]);
  await blocked("1.0.0");
  assert.deepEqual(await check(s), []);
  await s.publish();

  await s.build();
  await assert.rejects(s.sign(), {
    message: `${NOTES} 1.0.1 has to be blocked, since its source is gone`,
  });
  // One that cannot be read may be on a computer just as well.
  putRelease(s, "0.9.0", { more: OLD });
  await blocked("1.0.0", "1.0.1");
  await s.build();
  await assert.rejects(s.sign(), /0\.9\.0 has to be blocked/);
  await blocked("0.9.0", "1.0.0", "1.0.1");
  await s.release();
  assert.deepEqual(listed(s), { [NOTES]: [], "community.bob.clock": ["1.0.0"] });
});

test("a release is read once, however many versions of its plugin are asked for", async (t) => {
  const s = await setup(t, COMMUNITY);
  const said = warnings(t);
  await s.add("ada/notes");
  await s.release();
  putRelease(s, "1.0.1");
  putRelease(s, "1.0.2");
  await losePrimary(s);
  said.length = 0;
  const all = ["1.0.0", "1.0.1", "1.0.2", "1.0.1"].map((version) => ({ id: NOTES, version }));
  const { unapproved } = await readPublished(s.root, COMMUNITY, s.releases, s.cache, all);
  assert.deepEqual(unapproved?.map(({ version }) => version).sort(), ["1.0.0", "1.0.1", "1.0.2"]);
  assert.equal(said.length, 3, said.join("\n"));
});
