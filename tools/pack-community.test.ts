import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { unzipSync, zipSync } from "fflate";
import { MAX_PACKAGE_BYTES, signPackage } from "@phi-ai/athena-plugin-sdk/package-format";
import { ICON, manifestOf, workspace, writePlugin, type Files } from "./fixtures";
import { sha256 } from "./index.mts";
import { packFor, packPlugin, sizeProblem } from "./pack.mts";
import { lock, openRegistry } from "./registry-fixtures";

// A community plugin is packed from a copy with its own dependencies, and from
// nothing else on the computer.

const ID = "community.ada.notes";
const ORIGIN = { publisher: "community", packagesFrom: ["phi/plugins"] } as const;
const SECRET = "nobody may see this";
const CODE = "export const plugin = { manifest: {}, activate() {} };";

const text = (bytes?: Uint8Array) => new TextDecoder().decode(bytes);
const filesOf = async (file: string) => unzipSync(await readFile(file));

/** The copy, as an install leaves it, with a secret beside it. */
async function copyOf(t: TestContext, files: Files = {}, more: object = {}) {
  const root = await workspace(t);
  await writeFile(path.join(root, "secret.txt"), SECRET);
  await writeFile(path.join(root, "secret.js"), `export const value = "${SECRET}";`);
  await writePlugin(root, "copy", manifestOf(ID, "1.0.0", more), files);
  const [copy, out] = [path.join(root, "copy"), path.join(root, "out")];
  const pack = (fetch?: typeof globalThis.fetch) =>
    packPlugin(copy, out, { cache: path.join(root, "cache"), alone: true, fetch });
  /** Moves a file or folder out of the copy, and leaves a link to it. */
  const moveOut = async (name: string) => {
    await rename(path.join(copy, name), path.join(root, "outside"));
    await symlink(path.join(root, "outside"), path.join(copy, name));
  };
  return { root, copy, out, pack, moveOut };
}

const dependency = (name: string, files: Files = {}, about: object = {}): Files =>
  Object.fromEntries(
    Object.entries({
      "package.json": JSON.stringify({ name, version: "4.5.6", license: "MIT", ...about }),
      "index.js": `export const value = ${JSON.stringify(name)};`,
      LICENSE: `The license of ${name}`,
      ...files,
    }).map(([file, content]) => [`node_modules/${name}/${file}`, content]),
  );
const uses = (from: string) => `import { value } from "${from}";\n${CODE}\nconsole.log(value);`;

test("no code of a community plugin runs when it is packed", async (t) => {
  const p = await copyOf(t, { "src/index.ts": `throw new Error("it ran");\n${CODE}` });
  await p.pack();
});

test("a file of the package that is outside of the folder is named, and not packed", async (t) => {
  for (const [name, files, more] of [
    ["images", { "images/a.png": "a" }],
    ["images/a.png", { "images/a.png": "a" }],
    ["README.md", {}],
    ["README.ja.md", { "README.ja.md": "# 例" }],
    ["icon.svg", {}],
    [
      "art/logo.svg",
      { "art/logo.svg": ICON },
      { meta: { name: { en: "A" }, icon: "art/logo.svg" } },
    ],
    ["ui", { "ui/index.html": "<p>" }, { ui: { entry: "ui/index.html" } }],
    [
      "ui/deep/page.js",
      { "ui/index.html": "", "ui/deep/page.js": "" },
      { ui: { entry: "ui/index.html" } },
    ],
    ["THIRD_PARTY_NOTICES.md", { "THIRD_PARTY_NOTICES.md": "Thanks" }],
    [
      "src/other.ts",
      { "src/other.ts": "export const value = 1;", "src/index.ts": uses("./other") },
    ],
    ["athena-plugin.json", {}],
    ["assets.json", { "assets.json": '{ "files": [] }' }],
    ["node_modules/used", { ...dependency("used"), "src/index.ts": uses("used") }],
    ["node_modules/used/LICENSE", { ...dependency("used"), "src/index.ts": uses("used") }],
    ["node_modules/used/package.json", { ...dependency("used"), "src/index.ts": uses("used") }],
    [
      "licenses/used.txt",
      {
        ...dependency("used", { LICENSE: undefined }),
        "licenses/used.txt": "The license",
        "src/index.ts": uses("used"),
      },
    ],
  ] as [string, Files, object?][]) {
    const p = await copyOf(t, files, more);
    await p.pack();
    await rm(p.out, { recursive: true });
    await p.moveOut(name);
    await assert.rejects(p.pack(), (error: Error) => {
      assert.match(error.message, /is not in the folder of the plugin|is a link/, name);
      assert.ok(error.message.includes(name.split("/").at(-1)!) || /outside/.test(error.message));
      return true;
    });
    assert.deepEqual(await readdir(p.out).catch(() => []), []);
  }
});

test("code takes nothing from above the folder, whatever way it asks", async (t) => {
  for (const code of [
    `import { value } from "../../secret.js";\n${CODE}\nconsole.log(value);`,
    `import value from "../../secret.txt";\n${CODE}\nconsole.log(value);`,
    `${CODE}\nexport const later = () => import("../../secret.js");`,
    `${CODE}\nexport const any = (name: string) => import("../../" + name + ".js");`,
    // It would be found in a folder of packages above.
    uses("above"),
  ]) {
    const p = await copyOf(t, { "src/index.ts": code });
    await mkdir(path.join(p.root, "node_modules/above"), { recursive: true });
    await writeFile(
      path.join(p.root, "node_modules/above/index.js"),
      `export const value = "${SECRET}";`,
    );
    await assert.rejects(p.pack(), (error: Error) => {
      assert.match(error.message, /(?:secret|above).* is not in the folder of the plugin/, code);
      assert.ok(!error.message.includes(SECRET));
      return true;
    });
  }
});

test("a tsconfig.json above changes nothing", async (t) => {
  const code = { "src/index.ts": `class A { b = 1 }\n${CODE}\nconsole.log(new A());` };
  const [one, other] = [await copyOf(t, code), await copyOf(t, code)];
  await writeFile(
    path.join(other.root, "tsconfig.json"),
    '{ "compilerOptions": { "useDefineForClassFields": false } }',
  );
  assert.equal((await one.pack()).sha256, (await other.pack()).sha256);
});

test("a license is the one of the dependency, or else the plugin has it", async (t) => {
  const code = { "src/index.ts": uses("@scope/used") };
  const bare = { ...code, ...dependency("@scope/used", { LICENSE: undefined }) };
  const own = { "licenses/@scope/used.txt": "Written down by the author" };
  const licenses = async (files: Files) =>
    text((await filesOf((await (await copyOf(t, files)).pack()).file))["LICENSES.txt"]);
  const with_ = await licenses({ ...code, ...dependency("@scope/used"), ...own });
  assert.match(with_, /^@scope\/used 4\.5\.6\n-+\n\nLicense: MIT\n\nThe license of @scope\/used$/m);
  assert.doesNotMatch(with_, /Written down/);
  assert.match(await licenses({ ...bare, ...own }), /Written down by the author/);
  await assert.rejects(licenses(bare), {
    message: "@scope/used 4.5.6 has no license file. Put its license in licenses/@scope/used.txt",
  });
  // The tools have this one for our own plugins.
  await assert.rejects(
    licenses({
      "src/index.ts": uses("@ai-sdk/provider-utils"),
      ...dependency("@ai-sdk/provider-utils", { LICENSE: undefined }),
    }),
    /has no license file/,
  );
  // Nothing of ours is said of it, and its own license is there whole.
  const plain = await licenses({});
  assert.doesNotMatch(plain, /Athena|Lobe|LobeHub/i);
  assert.match(plain, /^This plugin's own code is licensed under the Apache License 2\.0/);
  assert.match(plain, /9\. Accepting Warranty or Additional Liability/);
});

test("a dependency says no name that leads to a file elsewhere", async (t) => {
  const p = await copyOf(t, {
    "src/index.ts": uses("used"),
    "licenses/x.txt": "x",
    ...dependency("used", { LICENSE: undefined }, { name: "../../secret" }),
  });
  await assert.rejects(p.pack(), (error: Error) => {
    assert.match(error.message, /used 4\.5\.6 has no license file/);
    assert.ok(!error.message.includes(SECRET));
    return true;
  });
});

test("only a file that assets.json has the checksum of comes from elsewhere", async (t) => {
  const bytes = Buffer.from("large");
  const asset = { path: "bin/a", url: "https://example.com/a", size: 5, sha256: sha256(bytes) };
  const pack = async (files: object[], more: Files = {}) =>
    (await copyOf(t, { "assets.json": JSON.stringify({ files }), ...more })).pack((async () => {
      return new Response(bytes);
    }) as typeof fetch);
  assert.deepEqual(Buffer.from((await filesOf((await pack([asset])).file))["bin/a"]!), bytes);
  await assert.rejects(pack([{ ...asset, sha256: "0".repeat(64) }]), /SHA-256/);
  // One of them and one of the plugin, which are one file on many computers.
  for (const name of ["images/E\u0301.png", "images/é.png", "Images/b.png", "IMAGES"])
    await assert.rejects(
      pack([{ ...asset, path: name }], { "images/é.png": "e" }),
      /the same name|there already/,
      name,
    );
  // Folders count too.
  const many = Array.from({ length: 5000 }, (_, at) => ({ ...asset, path: `d${at}/a` }));
  await assert.rejects(pack(many), /there are 100\d\d files and folders, and Athena takes 10000/);
  // The tools say with it what the package was made from.
  await assert.rejects(pack([{ ...asset, path: "source.json" }]), /there already/);
});

test("a package has at most 64 MB with its signature", () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const zip = zipSync({ a: new Uint8Array(1) });
  const signature = signPackage(zip, "primary", privateKey).length - zip.length;
  assert.equal(sizeProblem(MAX_PACKAGE_BYTES - signature), undefined);
  assert.match(sizeProblem(MAX_PACKAGE_BYTES - signature + 1)!, /over 64 MB/);
});

test("a community plugin is installed and packed alone, to the same bytes each time", async (t) => {
  const registry = await openRegistry(t);
  await registry.publish("used", "1.0.0", { "index.js": 'export const value = "used";' });
  const root = await workspace(t);
  await writePlugin(root, "plugins/ada/notes", manifestOf(ID), {
    "src/index.ts": uses("used"),
    "package.json": JSON.stringify({ private: true, dependencies: { used: "1.0.0" } }),
  });
  const folder = path.join(root, "plugins/ada/notes");
  await lock(folder);
  const pack = (out: string) =>
    packFor(ORIGIN, folder, path.join(root, out), { cache: path.join(root, "cache") });
  const [one, two] = [await pack("one"), await pack("two")];
  assert.equal(path.basename(one.file), `${ID}-1.0.0.athenapkg`);
  assert.equal(one.sha256, two.sha256);
  const files = await filesOf(one.file);
  assert.deepEqual(Object.keys(files).sort(), [
    "LICENSES.txt",
    "README.md",
    "athena-plugin.json",
    "icon.svg",
    "index.mjs",
  ]);
  assert.match(text(files["LICENSES.txt"]), /^used 1\.0\.0$/m);
  // Not where it was packed.
  assert.doesNotMatch(text(files["index.mjs"]), /\/tmp|\/private|\/var|athena-pack/);
  assert.equal((await readdir(folder)).includes("node_modules"), false);
  // What only the author's computer has does not help.
  await writePlugin(folder, "node_modules/more", {}, dependency("x"));
  await writeFile(path.join(folder, "src/index.ts"), uses("more"));
  await assert.rejects(pack("three"), /Could not resolve "more"/);
  // Ours take what the repository has, as ever.
  await writePlugin(root, "plugins/one", manifestOf("ai.phi.one"), { "package.json": undefined });
  await packFor({ publisher: "phi" }, path.join(root, "plugins/one"), path.join(root, "four"), {
    cache: path.join(root, "cache"),
  });
});
