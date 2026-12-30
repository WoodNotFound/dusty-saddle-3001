import assert from "node:assert/strict";
import { cp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { checkPlugins } from "./check.mts";
import { checkCommit } from "./check-files.mts";
import { commit, ICON, manifestOf, workspace, writePlugin, type Files } from "./fixtures";
import { NO_DEPENDENCIES } from "./registry-fixtures";
import { COMMUNITY, setup } from "./release-fixtures";

// What the repository of the community is told without any code of a plugin.

const NOTES = "community.ada.notes";
const FOLDER = "plugins/ada/notes";
const ASSET = { path: "a", url: "https://assets.test/a", size: 1, sha256: "0".repeat(64) };
const ROOT = path.resolve(import.meta.dirname, "..");

type Setup = Awaited<ReturnType<typeof setup>>;

const write = (s: Setup, manifest: object, files: Files = {}) =>
  writePlugin(s.root, FOLDER, manifest, { ...NO_DEPENDENCIES, ...files });

async function check(s: Setup): Promise<string[]> {
  const published = await s.published();
  const problems = await checkPlugins(s.root, COMMUNITY, published, { pack: false });
  return problems.map(({ plugin, problem }) => `${plugin}: ${problem}`);
}

test("the static check says all but what packing and starting would", async (t) => {
  const s = await setup(t, COMMUNITY);
  await write(s, manifestOf(NOTES));
  await s.release();
  const required = {
    settings: { key: { type: "text", label: { en: "Name" }, required: true } },
  };
  const readme = { "README.md": "# Other\n" };
  for (const [manifest, files, words] of [
    [manifestOf(NOTES), readme, /^it changed, but 1\.0\.0 is published/],
    [manifestOf(NOTES, "0.9.0"), readme, /^0\.9\.0 is not above 1\.0\.0/],
    [manifestOf(NOTES, "1.1.0", required), {}, /required: this needs a new major version$/],
    [manifestOf("community.bob.notes"), {}, /^its id must be community\.ada\.notes$/],
    [
      manifestOf(NOTES, "1.0.1", { meta: { name: { ja: "例" }, summary: { en: "A" } } }),
      {},
      /meta\.name/,
    ],
    [manifestOf(NOTES, "1.0.1"), { "icon.svg": ICON.replace("<path", "<script/><path") }, /script/],
    [manifestOf(NOTES, "1.0.1"), { "package.json": '{"scripts":{}}' }, /scripts may not be there/],
    [manifestOf(NOTES, "1.0.1"), { ".npmrc": "" }, /\.npmrc may not be in the folder/],
    [
      manifestOf(NOTES, "1.0.1"),
      { "assets.json": JSON.stringify({ files: [{ ...ASSET, path: "README.ja.md" }] }) },
      /^assets\.json: README\.ja\.md is shown, so it has to be in the folder itself$/,
    ],
    [manifestOf(NOTES, "1.0.1"), { "assets.json": "{" }, /^assets\.json: it is not JSON$/],
    [
      manifestOf(NOTES, "1.0.1"),
      { "src/large.bin": "a".repeat(5 * 1024 * 1024 + 1) },
      /^src\/large\.bin is over 5 MB: put it on a server and list it in assets\.json$/,
    ],
  ] as const) {
    await rm(path.join(s.root, FOLDER), { recursive: true });
    await write(s, manifest, files);
    const [problem, ...others] = await check(s);
    assert.match(problem!.slice(`${FOLDER}: `.length), words);
    assert.deepEqual(others, []);
  }
  await rm(path.join(s.root, FOLDER), { recursive: true });
  // It can neither be packed nor started, which nobody finds out here.
  await write(s, manifestOf(NOTES, "1.0.1"), { "src/index.ts": "this is no code" });
  assert.deepEqual(await check(s), []);
});

test("a plugin has one icon, and names no other", async (t) => {
  for (const [files, icon, words] of [
    [{}, undefined, undefined],
    [{}, "icon.svg", undefined],
    [{ "icon.png": "png" }, undefined, /icon\.svg and icon\.png are both there/],
    [{ "icon.png": "png" }, "icon.png", /icon\.svg and icon\.png are both there/],
    [{}, "icon.png", /meta\.icon names icon\.png, and the icon is icon\.svg/],
    [{ "art.svg": ICON }, "art.svg", /meta\.icon must be icon\.svg or icon\.png/],
  ] as const) {
    const s = await setup(t, COMMUNITY);
    const text = { en: "A" };
    await write(
      s,
      manifestOf(NOTES, "1.0.0", { meta: { name: text, summary: text, icon } }),
      files,
    );
    const problems = await check(s);
    assert.equal(problems.length, words ? 1 : 0, problems.join());
    if (words) assert.match(problems[0]!, words);
  }
});

test("a version of the community can be the name of a release", async (t) => {
  const s = await setup(t, COMMUNITY);
  for (const [version, isRight] of [
    ["1.0.1", true],
    ["10.20.30-beta.1", true],
    ["1.0.1-lock.2", true],
    // Git takes no tag of these.
    ["1.0.1-x.lock", false],
    ["1.0.1-a..b", false],
    ["1.0.1-a.", false],
    ["1.0.1-.a", false],
    // Two that are one tag on many computers, one version to Athena, or too long for a name.
    ["1.0.1-Beta", false],
    ["1.0.1-a-b", false],
    ["1.0.1+2", false],
    [`1.0.1-${"a".repeat(26)}`, true],
    [`1.0.1-${"a".repeat(27)}`, false],
  ] as const) {
    await rm(path.join(s.root, FOLDER), { recursive: true, force: true });
    await write(s, manifestOf(NOTES, version));
    const form =
      `${FOLDER}: ${version} is no version for a plugin of the community: it must be like ` +
      "1.2.3 or 1.2.3-beta.1, with small letters and digits, and at most 32 characters";
    assert.deepEqual(await check(s), isRight ? [] : [form], version);
  }
});

test("a manifest of the community is at most 64 KB", async (t) => {
  const s = await setup(t, COMMUNITY);
  const of = (size: number) => {
    const without = JSON.stringify(manifestOf(NOTES, "1.0.0", { "x-more": "" }));
    return without.replace('"x-more":""', `"x-more":"${"m".repeat(size - without.length)}"`);
  };
  const problem = `${FOLDER}: athena-plugin.json is over 64 KB, which is all that it may have`;
  for (const [size, says] of [
    [64 * 1024, false],
    [64 * 1024 + 1, true],
  ] as const) {
    await write(s, {}, { "athena-plugin.json": of(size) });
    assert.equal((await check(s)).includes(problem), says);
  }
  await assert.rejects(s.build(), /athena-plugin\.json is over 64 KB/);
});

test("every committed file is looked at for keys, and only code of a plugin for console", async (t) => {
  const root = await workspace(t);
  // What our own release is made with, and what authors begin with.
  await cp(path.join(ROOT, "tools/dist"), path.join(root, "release"), { recursive: true });
  await cp(path.join(ROOT, "templates"), path.join(root, "templates"), {
    recursive: true,
    filter: (file) => !file.includes("node_modules"),
  });
  assert.ok((await readdir(path.join(root, "release"))).includes("sign.mjs"));
  await writePlugin(root, FOLDER, manifestOf(NOTES), NO_DEPENDENCIES);
  assert.deepEqual(await checkCommit(root, commit(root)), []);

  const log = "console.log(1);";
  // Put together here, or this file would be found itself.
  const key = `sk-${"aB3".repeat(12)}`;
  const files: Record<string, [string, RegExp?]> = {
    [`${FOLDER}/src/a.ts`]: [log, /console/],
    [`${FOLDER}/src/a.test.ts`]: [log],
    "templates/tool/src/a.ts": [log, /console/],
    "release/a.mjs": [log],
    "docs/dist/a.md": [key, /OpenAI/],
    "node_modules/a.json": [key, /OpenAI/],
    ".cache/a.txt": [key, /OpenAI/],
  };
  for (const [name, [text]] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), text);
  }
  const made = commit(root);
  // Nobody asks for what is on disk.
  await rm(path.join(root, "docs"), { recursive: true });
  const found = await checkCommit(root, made);
  assert.deepEqual(
    found.map(({ plugin }) => plugin).sort(),
    Object.keys(files)
      .filter((name) => files[name]![1])
      .sort(),
  );
  for (const { plugin, problem } of found) assert.match(problem, files[plugin]![1]!);
});
