import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { Files } from "./fixtures";
import { tarball } from "./registry-fixtures";
import { ADA, setupRules, WE } from "./rules-fixtures";

// New tools: what signs and publishes in the community's repository is what our own
// released package has, to the byte.

const TOOLS = "@phi-ai/athena-plugin-tools";
const URL =
  "https://github.com/phi/plugins/releases/download/tools-v2.0.0/athena-plugin-tools-2.0.0.tgz";
const sum = (text: string | Uint8Array) =>
  `sha512-${createHash("sha512").update(text).digest("base64")}`;

const BROUGHT = {
  "esbuild@0.28.2": sum("esbuild"),
  "@esbuild/linux-x64@0.28.2": sum("linux"),
  "fflate@0.8.2": sum("fflate"),
};
const PNPM = { "pnpm@12.15.0": sum("pnpm") };

type Json = Record<string, any>;

/** As pnpm writes it for the top of the repository, once with what it notes of itself. */
function lockOf(
  url: string,
  integrity: string,
  change: (lock: Json, pnpm: Json) => void = () => {},
): string {
  const packages = (all: Record<string, string>) =>
    Object.fromEntries(
      Object.entries(all).map(([id, one]) => [id, { resolution: { integrity: one } }]),
    );
  const pnpm = {
    lockfileVersion: "9.0",
    importers: {
      ".": { packageManagerDependencies: { pnpm: { specifier: "12.15.0", version: "12.15.0" } } },
    },
    packages: packages(PNPM),
    snapshots: { "pnpm@12.15.0": {} },
  };
  const lock = {
    lockfileVersion: "9.0",
    settings: { autoInstallPeers: true, excludeLinksFromLockfile: false },
    importers: { ".": { dependencies: { [TOOLS]: { specifier: url, version: url } } } },
    packages: {
      [`${TOOLS}@${url}`]: { resolution: { integrity, tarball: url }, version: "2.0.0" },
      ...packages(BROUGHT),
    },
    snapshots: {
      [`${TOOLS}@${url}`]: { dependencies: { esbuild: "0.28.2", fflate: "0.8.2" } },
      "esbuild@0.28.2": { optionalDependencies: { "@esbuild/linux-x64": "0.28.2" } },
      "@esbuild/linux-x64@0.28.2": { optional: true },
      "fflate@0.8.2": {},
    },
  };
  change(lock, pnpm);
  return `---\n${JSON.stringify(pnpm)}\n---\n${JSON.stringify(lock)}\n`;
}

async function setup(t: TestContext) {
  const s = await setupRules(t);
  const release: Record<string, string> = {};
  for (const name of await readdir(path.join(s.root, "release")))
    release[name] = `${await readFile(path.join(s.root, "release", name), "utf8")}// new\n`;
  const packed: Files = {
    "package.json": JSON.stringify({
      name: TOOLS,
      version: "2.0.0",
      scripts: { install: "exit 1" },
    }),
    "release/locked.json": JSON.stringify({ packages: BROUGHT, pnpm: PNPM }),
    ...Object.fromEntries(Object.entries(release).map(([name, text]) => [`release/${name}`, text])),
  };
  const bytes = await tarball(packed);
  const manifest = (url = URL, more: object = {}) =>
    JSON.stringify({
      private: true,
      type: "module",
      packageManager: "pnpm@12.15.0",
      dependencies: { [TOOLS]: url },
      ...more,
    });
  /** A pull request of ours with the new tools, and what `more` does to it. */
  const upgrade = (more: Files = {}, lock = lockOf(URL, sum(bytes))) =>
    s.change(() =>
      s.write({
        "package.json": manifest(),
        "pnpm-lock.yaml": lock,
        ...Object.fromEntries(
          Object.entries(release).map(([name, text]) => [`release/${name}`, text]),
        ),
        ...more,
      }),
    );
  const asked: string[] = [];
  const check = (head: string, served: Uint8Array = bytes) =>
    s.check(head, WE, {
      byUs: true,
      withoutOfficial: true,
      download: async (url) => {
        asked.push(url);
        return served;
      },
    });
  const finds = async (head: string, words: RegExp, served?: Uint8Array) => {
    const { problems } = await check(head, served);
    assert.equal(problems.length, 1, problems.join("\n") || "it passed");
    assert.match(problems[0]!, words);
  };
  return { ...s, rules: s.check, bytes, manifest, upgrade, check, finds, asked };
}

test("new tools pass when all of them is what we released", async (t) => {
  const s = await setup(t);
  assert.deepEqual((await s.check(await s.upgrade())).problems, []);
  assert.deepEqual(s.asked, [URL]);
});

test("a script that is not the released one is refused, and so is one more or less", async (t) => {
  const s = await setup(t);
  await s.finds(
    await s.upgrade({ "release/sign.mjs": "mine" }),
    /^release\/sign\.mjs is not the one/,
  );
  await s.finds(
    await s.upgrade({ "release/more.mjs": "mine" }),
    /^release\/more\.mjs is not the one/,
  );
  await s.finds(
    await s.upgrade({ "release/publish.mjs": undefined }),
    /^release\/publish\.mjs is not/,
  );
  // Alone, with the tools of before, it is no better.
  const alone = await s.change(() => s.write({ "release/sign.mjs": "mine" }));
  await s.finds(alone, /package\.json is missing/);
});

test("the tools come from one of our stable releases, with its checksum", async (t) => {
  const s = await setup(t);
  await s.finds(
    await s.upgrade(),
    /has another checksum than the released package/,
    await tarball({ a: "b" }),
  );
  assert.equal(s.asked.length, 1);
  for (const url of [
    URL.replace("phi/", "eve/"),
    URL.replaceAll("2.0.0", "2.0.0-rc.1"),
    URL.replace("tools-v2.0.0", "tools-v1.0.0"),
    URL.replace("https:", "http:"),
    "2.0.0",
  ]) {
    const head = await s.upgrade({ "package.json": s.manifest(url) }, lockOf(url, sum(s.bytes)));
    const { problems } = await s.check(head);
    assert.ok(problems.length, url);
  }
  // Nothing was fetched for any of them.
  assert.equal(s.asked.length, 1);
});

test("what the tools bring is what they were released with", async (t) => {
  const s = await setup(t);
  const other = (change: (lock: Json, pnpm: Json) => void) =>
    s.upgrade({}, lockOf(URL, sum(s.bytes), change));
  const esbuild = "esbuild@0.28.2";
  await s.finds(
    await other(
      (lock) => (lock.packages[esbuild].resolution.tarball = "https://example.com/esbuild.tgz"),
    ),
    /esbuild@0\.28\.2 is taken from another address/,
  );
  await s.finds(
    await other((lock) => (lock.packages[esbuild].resolution.integrity = sum("evil"))),
    /esbuild@0\.28\.2 is not the one that the tools were released with/,
  );
  await s.finds(
    await other((lock) => {
      lock.packages["left@1.0.0"] = { resolution: { integrity: sum("left") } };
      lock.snapshots["left@1.0.0"] = {};
    }),
    /left@1\.0\.0 is not the one/,
  );
  await s.finds(
    await other((_, pnpm) => (pnpm.packages["pnpm@12.15.0"].resolution.integrity = sum("evil"))),
    /pnpm@12\.15\.0 is not the one/,
  );
  await s.finds(
    await other((lock) => (lock.overrides = { esbuild: "0.1.0" })),
    /overrides is not known/,
  );
});

test("the top of the repository has the tools and nothing else, and runs nothing", async (t) => {
  const s = await setup(t);
  for (const [more, words] of [
    [{ scripts: { postinstall: "curl" } }, /scripts may not be there/],
    [{ pnpm: { overrides: {} } }, /pnpm may not be there/],
    [{ packageManager: "npm@11.0.0" }, /packageManager must be an exact pnpm/],
    [{ devDependencies: { esbuild: "0.28.2" } }, /nothing else/],
  ] as const) {
    const head = await s.upgrade({ "package.json": s.manifest(URL, more) });
    assert.match((await s.check(head)).problems.join("\n"), words);
  }
});

test("nothing at the top tells pnpm how to install the tools, but what they need", async (t) => {
  const s = await setup(t);
  const workspace = "pnpm-workspace.yaml";
  const onlyThat =
    /^pnpm-workspace\.yaml must have `allowBuilds: \{ esbuild: false \}` and nothing else/;
  for (const files of [
    { [workspace]: "allowBuilds: { esbuild: true }\n" },
    { [workspace]: "allowBuilds: { esbuild: false }\noverrides: { fflate: 0.1.0 }\n" },
    { [workspace]: "allowBuilds: { esbuild: false }\n---\noverrides: {}\n" },
    { [workspace]: "allowBuilds: [\n" },
    { [workspace]: "" },
    { [workspace]: undefined },
  ])
    // Beside new tools, and without them.
    for (const head of [await s.upgrade(files), await s.change(() => s.write(files))]) {
      const { problems } = await s.check(head);
      assert.match(problems.join("\n"), new RegExp(onlyThat.source, "m"), JSON.stringify(files));
    }
  const written = { [workspace]: "# For the tools.\nallowBuilds: { esbuild: false }\n" };
  assert.deepEqual((await s.check(await s.upgrade(written))).problems, []);

  for (const name of [
    ".npmrc",
    ".pnpmfile.cjs",
    ".pnpmfile.mjs",
    "pnpmfile.js",
    "package.yaml",
    "PACKAGE.json5",
    "pnpm-lock.main.yaml",
    ".corepack.env",
    "node_modules/esbuild/lib/main.js",
  ]) {
    const head = await s.change(() => s.write({ [name]: "" }));
    const top = name.split("/")[0]!;
    await s.finds(head, new RegExp(`^${top.replaceAll(".", "\\.")} may not be at the top`));
    // Whoever finds one there may take it away.
    const gone = await s.change(() => s.write({ [name]: undefined }), head);
    assert.deepEqual((await s.rules(gone, WE, { byUs: true, base: head })).problems, []);
  }
  // Further down pnpm does not look at it.
  const below = await s.change(() => s.write({ "docs/.npmrc": "" }));
  assert.deepEqual((await s.check(below)).problems, []);
});

test("tools that are older than those on main are said to be", async (t) => {
  const s = await setup(t);
  const at = (version: string) => URL.replaceAll("2.0.0", version);
  for (const [version, note] of [
    ["1.9.0", undefined],
    ["2.0.0", undefined],
    ["2.10.0", "the tools 2.0.0 are older than those on main, 2.10.0"],
  ] as const) {
    await s.onMain(() => s.write({ "package.json": s.manifest(at(version)) }));
    const { problems, notes } = await s.check(await s.upgrade());
    assert.deepEqual([problems, notes], [[], note ? [note] : []]);
  }
});

test("new tools come alone, and from nobody but us", async (t) => {
  const s = await setup(t);
  await s.finds(
    await s.upgrade({ "README.md": "# Other\n" }),
    /a pull request of their own, without README\.md/,
  );
  // Right as they are, somebody else may not bring them.
  const head = await s.upgrade();
  const { problems } = await s.rules(head, ADA, { reviews: [s.by(WE, head)] });
  assert.match(problems.join(), /outside of a plugin: package\.json, pnpm-lock\.yaml, release\//);
});
