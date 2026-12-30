import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  realpath,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { workspace, writePlugin, type Files } from "./fixtures";
import { installPlugin } from "./install.mts";
import { PNPM } from "./lockfile.mts";
import { lock, NO_DEPENDENCIES, openRegistry } from "./registry-fixtures";

const FROM = ["phi/plugins"];

/** A plugin that depends on what the test published, and a place to install it at. */
async function plugin(t: TestContext, dependencies: Record<string, string>, files: Files = {}) {
  const root = await workspace(t);
  const folder = path.join(root, "notes");
  const own = { name: "notes", private: true, type: "module", dependencies };
  await writePlugin(root, "notes", {}, { "package.json": JSON.stringify(own), ...files });
  const into = path.join(root, "work", "copy");
  await mkdir(path.dirname(into));
  return { root, folder, into, install: () => installPlugin(folder, into, FROM) };
}

/** Another program under the name of pnpm, which writes down what it was given. */
async function fakePnpm(t: TestContext, version: string) {
  const bin = await workspace(t);
  await writeFile(
    path.join(bin, "pnpm"),
    `#!/bin/sh
{ echo "ran $*"; env; } >> "${bin}/said.txt"
[ "$1" = --version ] && echo "${version}"
exit 0
`,
  );
  await chmod(path.join(bin, "pnpm"), 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${before}`;
  t.after(() => (process.env.PATH = before));
  return () => readFile(path.join(bin, "said.txt"), "utf8").catch(() => "");
}

test("a plugin is installed in a copy, by its lockfile, and nothing of a dependency runs", async (t) => {
  const registry = await openRegistry(t);
  const mark = path.join(await workspace(t), "it-ran");
  const touch = `node -e "require('fs').writeFileSync('${mark}', '')"`;
  await registry.publish("scripted", "1.0.0", undefined, {
    manifest: { scripts: { preinstall: touch, install: touch, postinstall: touch } },
  });
  await registry.publish("scripted", "1.0.1");
  const p = await plugin(t, { scripted: "1.0.0" }, { "images/run.sh": "run" });
  await chmod(path.join(p.folder, "images/run.sh"), 0o755);
  await lock(p.folder);
  // What an author has from working on it, and what is above the copy.
  await writePlugin(p.folder, "node_modules/left", {});
  await writeFile(path.join(p.folder, ".DS_Store"), "");
  await writeFile(
    path.join(p.root, "work/pnpm-workspace.yaml"),
    "packages: ['*']\noverrides:\n  scripted: 1.0.1\npnpmfile: hooks.cjs\n",
  );
  await writeFile(
    path.join(p.root, "work/hooks.cjs"),
    `require("fs").writeFileSync("${mark}", "")`,
  );
  await writePlugin(p.root, "work/node_modules/above", {});
  const before = await readdir(p.folder, { recursive: true });

  const copy = await p.install();
  assert.equal(copy, await realpath(p.into));
  const own = path.join(copy, "node_modules/scripted");
  assert.equal(JSON.parse(await readFile(path.join(own, "package.json"), "utf8")).version, "1.0.0");
  // Nothing of it is outside, where another plugin could change it.
  assert.ok((await realpath(own)).startsWith(`${copy}${path.sep}`));
  assert.equal((await stat(path.join(own, "package.json"))).nlink, 1);
  assert.deepEqual(
    (await readdir(path.join(copy, "node_modules"))).filter((name) => !name.startsWith(".")),
    ["scripted"],
  );
  assert.equal(await readFile(path.join(copy, "images/run.sh"), "utf8"), "run");
  await assert.doesNotReject(readFile(path.join(copy, "src/index.ts")));
  assert.equal(existsSync(path.join(copy, ".DS_Store")), false);
  assert.equal(existsSync(mark), false);
  assert.deepEqual(await readdir(p.folder, { recursive: true }), before);
  const manifest = JSON.parse(await readFile(path.join(copy, "package.json"), "utf8"));
  assert.equal(manifest.packageManager, `pnpm@${PNPM}`);
  // A second time it would not be an empty folder.
  await assert.rejects(p.install(), { code: "EEXIST" });
});

test("a package that is not a day old stops the install", async (t) => {
  const registry = await openRegistry(t);
  await registry.publish("fresh", "1.0.0", {}, { publishedAt: new Date().toISOString() });
  const p = await plugin(t, { fresh: "1.0.0" });
  await lock(p.folder);
  await assert.rejects(p.install(), /fresh@1\.0\.0 was published at .*within/s);
});

test("a package that is not the one of the lockfile stops the install", async (t) => {
  const registry = await openRegistry(t);
  await registry.publish("one", "1.0.0", { "index.js": "1" });
  const p = await plugin(t, { one: "1.0.0" });
  const text = await lock(p.folder);
  await writeFile(
    path.join(p.folder, "pnpm-lock.yaml"),
    text.replace(/sha512-[^}]*/, `sha512-${"A".repeat(86)}==`),
  );
  await assert.rejects(p.install(), /one@1\.0\.0|integrity/i);
});

test("nothing is copied, asked for or started before all is well", async (t) => {
  const said = await fakePnpm(t, PNPM);
  for (const [files, words] of [
    [{ "package.json": undefined }, /^package\.json is missing$/],
    [{ "pnpm-lock.yaml": undefined }, /^pnpm-lock\.yaml is missing$/],
    [{ ".npmrc": "registry=https://example.com/" }, /^\.npmrc may not be/],
    [{ "package.json": '{ "scripts": {} }' }, /^package\.json: scripts may not/],
    [
      { "package.json": '{ "dependencies": { "one": "1.0.0" } }' },
      /^pnpm-lock\.yaml: one is missing/,
    ],
  ] as const) {
    const p = await plugin(t, {}, { ...NO_DEPENDENCIES, ...files });
    await assert.rejects(p.install(), (error: Error) => words.test(error.message));
    assert.equal(existsSync(p.into), false);
  }
  const p = await plugin(t, {}, NO_DEPENDENCIES);
  await symlink("/etc/hosts", path.join(p.folder, "images"));
  await assert.rejects(p.install(), /images is a link/);
  assert.equal(await said(), "");
});

test("pnpm gets what it needs of the environment, and no script to run", async (t) => {
  const said = await fakePnpm(t, PNPM);
  const { env } = process;
  Object.assign(env, { HARMLESS_FOR_TESTS: "x", NPM_CONFIG_REGISTRY: "x", GITHUB_TOKEN: "x" });
  t.after(() => {
    for (const name of ["HARMLESS_FOR_TESTS", "NPM_CONFIG_REGISTRY", "GITHUB_TOKEN"])
      delete env[name];
  });
  const p = await plugin(t, {}, NO_DEPENDENCIES);
  await p.install();
  const text = await said();
  const [, install] = text.split("\n").filter((line) => line.startsWith("ran "));
  for (const option of [
    "--frozen-lockfile",
    "--ignore-scripts",
    "--ignore-workspace",
    "--ignore-pnpmfile",
  ])
    assert.ok(install!.split(" ").includes(option), option);
  assert.match(text, /^PATH=/m);
  assert.match(text, /^HOME=/m);
  assert.doesNotMatch(text, /HARMLESS|REGISTRY|TOKEN/);
});

test("another pnpm installs nothing", async (t) => {
  const said = await fakePnpm(t, "11.0.0");
  const p = await plugin(t, {}, NO_DEPENDENCIES);
  await assert.rejects(p.install(), new RegExp(`pnpm ${PNPM} is needed.*11\\.0\\.0`));
  assert.doesNotMatch(await said(), /ran install/);
});
