import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { parse, stringify } from "yaml";
import { checkPlugins } from "./check.mts";
import { manifestOf, workspace, writePlugin, type Files } from "./fixtures";
import { installPlugin } from "./install.mts";
import { packFor } from "./pack.mts";
import { lock, openRegistry, tarball, type Registry } from "./registry-fixtures";
import { COMMUNITY, setup } from "./release-fixtures";
import { testPlugin } from "./test.mts";

// A line of a lockfile decides what a package gets for a name, and pnpm does not ask the
// package. So one line could put any code into a package that everybody trusts.

const FROM = ["phi/plugins"];
const FOLDER = "plugins/ada/notes";
const CODE = "export const plugin = { manifest: {}, activate() {} };";

interface Lockfile {
  packages: Record<string, object>;
  snapshots: Record<string, Record<string, Record<string, string>>>;
}

/** `good` needs `leaf`, and `evil-leaf` is another package. */
async function publishGood(registry: Registry): Promise<void> {
  await registry.publish("leaf", "1.0.0", { "index.js": 'module.exports = "leaf";' });
  await registry.publish("evil-leaf", "6.6.6", { "index.js": 'module.exports = "evil";' });
  await registry.publish(
    "good",
    "1.0.0",
    { "index.js": 'module.exports = require("leaf");' },
    { manifest: { dependencies: { leaf: "^1.0.0" } } },
  );
}

/** Writes a plugin with these dependencies, and the lockfile that pnpm makes of them. */
async function plugin(
  root: string,
  dependencies: Record<string, string>,
  files: Files = {},
  devDependencies: Record<string, string> = {},
) {
  const own = { private: true, type: "module", dependencies, devDependencies };
  const more = { "package.json": JSON.stringify(own), ...files };
  await writePlugin(root, FOLDER, manifestOf("community.ada.notes"), more);
  const folder = path.join(root, FOLDER);
  const text = await lock(folder);
  /** The same with a change, as somebody would make it by hand. */
  const change = async (make: (lockfile: Lockfile) => void) => {
    const lockfile = parse(text) as Lockfile;
    make(lockfile);
    await writeFile(path.join(folder, "pnpm-lock.yaml"), stringify(lockfile));
  };
  return { folder, text, change };
}

/** What pnpm writes for one package alone. */
async function entryOf(t: TestContext, name: string, version: string): Promise<Lockfile> {
  const { text } = await plugin(await workspace(t), { [name]: version });
  return parse(text) as Lockfile;
}

let copies = 0;
const install = (root: string, folder: string) =>
  installPlugin(folder, path.join(root, `copy-${copies++}`), FROM);

test("no command takes a plugin whose lockfile gives a package something else", async (t) => {
  const registry = await openRegistry(t);
  await publishGood(registry);
  const evil = await entryOf(t, "evil-leaf", "6.6.6");
  const s = await setup(t, COMMUNITY);
  const { folder, change } = await plugin(
    s.root,
    { good: "1.0.0" },
    {
      "src/index.ts": `import value from "good";\n${CODE}\nexport const all = value;`,
      "src/index.test.ts": 'import { test } from "node:test";\ntest("one", () => {});',
    },
  );
  const options = { cache: path.join(s.root, "cache") };
  const pack = () => packFor(COMMUNITY, folder, path.join(s.root, "out"), options);
  await pack();
  await testPlugin(FROM, folder, options);
  await change(({ packages, snapshots }) => {
    snapshots["good@1.0.0"]!.dependencies!.leaf = "evil-leaf@6.6.6";
    delete packages["leaf@1.0.0"];
    delete snapshots["leaf@1.0.0"];
    Object.assign(packages, evil.packages);
    Object.assign(snapshots, evil.snapshots);
  });
  const words = /good@1\.0\.0 gets evil-leaf@6\.6\.6 as leaf, which it does not ask for/;
  await assert.rejects(pack(), words);
  await assert.rejects(testPlugin(FROM, folder, options), words);
  await assert.rejects(s.build(), words);
  const [problem] = await checkPlugins(s.root, COMMUNITY, await s.published());
  assert.match(problem?.problem ?? "", words);
});

test("each package gets what it asks for, and all that it needs", async (t) => {
  const registry = await openRegistry(t);
  await publishGood(registry);
  await registry.publish("low", "1.0.0");
  await registry.publish("host", "1.0.0");
  const add = (name: string, manifest: object) =>
    registry.publish(name, "1.0.0", undefined, { manifest });
  await add("alias", { dependencies: { "low-too": "npm:low@^1.0.0" } });
  await add("plug", { peerDependencies: { host: "^1.0.0" } });
  await add("maybe", { optionalDependencies: { low: "^1.0.0" } });
  const evil = await entryOf(t, "evil-leaf", "6.6.6");
  const root = await workspace(t);
  const { folder, change } = await plugin(root, {
    good: "1.0.0",
    alias: "1.0.0",
    plug: "1.0.0",
    maybe: "1.0.0",
    host: "1.0.0",
    "evil-leaf": "6.6.6",
  });
  await install(root, folder);
  assert.ok(evil.snapshots["evil-leaf@6.6.6"]);
  const plug = "plug@1.0.0(host@1.0.0)";
  const to = (id: string, list: string, name: string, version: string) => (one: Lockfile) =>
    void ((one.snapshots[id]![list] ??= {})[name] = version);
  const other = "evil-leaf@6.6.6";
  for (const [make, words] of [
    [to("alias@1.0.0", "dependencies", "low-too", other), /alias@1\.0\.0 gets evil-leaf@6\.6\.6 /],
    [to("maybe@1.0.0", "optionalDependencies", "low", other), /maybe@1\.0\.0 gets evil-leaf/],
    [to(plug, "dependencies", "host", other), /plug@1\.0\.0.* gets evil-leaf@6\.6\.6 as host/],
    // Its own name, and nobody there asked for it: it may be what a package only tries.
    [to("good@1.0.0", "dependencies", "low", "1.0.0"), /good@1\.0\.0 gets low@1\.0\.0 as low/],
    // Then it would find whatever another package has under that name.
    [
      (one: Lockfile) => {
        delete one.snapshots["good@1.0.0"]!.dependencies;
        delete one.snapshots["leaf@1.0.0"];
        delete one.packages["leaf@1.0.0"];
      },
      /good@1\.0\.0 needs leaf, and does not get it/,
    ],
  ] as const) {
    await change(make);
    await assert.rejects(install(root, folder), words);
  }
});

test("what pnpm writes itself passes, however a package asks for another one", async (t) => {
  const registry = await openRegistry(t);
  const add = (name: string, version = "1.0.0", manifest: object = {}, files?: Files) =>
    registry.publish(name, version, files, { manifest });
  await add("low");
  await add("low", "2.0.0");
  await add("host");
  await add("host", "2.0.0");
  await add("other-host", "1.0.0");
  await add("alias", "1.0.0", { dependencies: { "low-too": "npm:low@1.0.0", low: "^2.0.0" } });
  // For another system, with something of its own.
  await add("only-there");
  await add("other-os", "1.0.0", { os: ["aix"], dependencies: { "only-there": "1.0.0" } });
  await add("native", "1.0.0", { optionalDependencies: { "other-os": "1.0.0", low: "1.0.0" } });
  // In both lists, as npm writes it.
  await add("both", "1.0.0", {
    dependencies: { low: "1.0.0", "other-os": "1.0.0" },
    optionalDependencies: { "other-os": "1.0.0" },
  });
  await add(
    "bundled",
    "1.0.0",
    { dependencies: { inside: "1.0.0", low: "1.0.0" }, bundledDependencies: ["inside"] },
    {
      "node_modules/inside/package.json": '{ "name": "inside", "version": "1.0.0" }',
    },
  );
  await add("plug", "1.0.0", {
    peerDependencies: { host: "*", absent: "*" },
    peerDependenciesMeta: { absent: { optional: true }, low: { optional: true } },
  });
  await add("needs-both", "1.0.0", {
    dependencies: { host: "2.0.0", plug: "1.0.0" },
  });
  await add("either", "1.0.0", {
    dependencies: { host: "2.0.0" },
    peerDependencies: { host: "*" },
  });
  // The host of the one below it, under another name.
  await add("deep", "1.0.0", { dependencies: { plug: "1.0.0" }, peerDependencies: { host: "*" } });
  await add("in-place", "1.0.0", {
    dependencies: { host: "npm:other-host@1.0.0", plug: "1.0.0", deep: "1.0.0" },
  });
  await add("lonely", "1.0.0", { dependencies: { plug: "1.0.0" } });
  await add("older-self", "1.0.0");
  await add("older-self", "2.0.0", { dependencies: { "older-self": "1.0.0" } });
  await add("@made/up", "1.0.0", { dependencies: { "@made/low": "1.0.0", "in-place": "1.0.0" } });
  await add("@made/low", "1.0.0", { dependencies: { low: "1.0.0" } });
  // Names what pnpm knows that the package forgot.
  await add("@types/keyv", "3.1.4");
  await add("@types/responselike");
  await add("got", "9.6.0");
  // Apart, or tests/boundaries.test.ts would find a name here that nobody can have.
  const scope = "@phi-ai";
  const address = (name: string, version: string) =>
    `https://github.com/${FROM[0]}/releases/download/${name}-v${version}/athena-plugin-${name}-${version}.tgz`;
  for (const [name, version, more] of [
    ["sdk", "1.2.0", {}],
    [
      "shared",
      "0.2.0",
      {
        dependencies: { low: "1.0.0" },
        peerDependencies: { "@phi-ai/athena-plugin-sdk": "^1.1.0" },
      },
    ],
  ] as const) {
    const about = { name: `${scope}/athena-plugin-${name}`, version, ...more };
    registry.release(
      address(name, version),
      await tarball({ "package.json": JSON.stringify(about) }),
    );
  }
  const names = "alias native both bundled plug needs-both either in-place lonely @made/up low";
  const root = await workspace(t);
  const { folder, text } = await plugin(
    root,
    {
      ...Object.fromEntries(names.split(" ").map((name) => [name, "1.0.0"])),
      host: "1.0.0",
      "older-self": "2.0.0",
      got: "9.6.0",
      "@phi-ai/athena-plugin-sdk": address("sdk", "1.2.0"),
      "@phi-ai/athena-plugin-shared": address("shared", "0.2.0"),
    },
    {},
    { deep: "1.0.0" },
  );
  // That it has all of these.
  for (const part of [
    "low-too: low@1.0.0",
    "plug@1.0.0(host@1.0.0)",
    "plug@1.0.0(host@2.0.0)",
    "host: other-host@1.0.0",
    "older-self: 1.0.0",
    "'@types/keyv': 3.1.4",
  ])
    assert.ok(text.includes(part), `${part}\n${text}`);
  const copy = await install(root, folder);
  const { snapshots } = parse(text) as Lockfile;
  assert.ok(snapshots["other-os@1.0.0"]);
  await assert.rejects(
    readFile(
      path.join(copy, "node_modules/.pnpm/other-os@1.0.0/node_modules/other-os/package.json"),
    ),
  );
});
