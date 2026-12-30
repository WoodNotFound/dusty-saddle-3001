import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
} from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  checkPackage,
  openIndex,
  publicKeyText,
  type PublicKeys,
} from "@phi-ai/athena-plugin-sdk/package-format";
import { unzipSync } from "fflate";
import { parseStoreIndex } from "@phi-ai/athena-plugin-sdk/store-index";
import { ICON, manifestOf, testKeys, workspace, writePlugin } from "./fixtures";
import { sha256 } from "./index.mts";
import { localKey, openLocalStore } from "./local-store.mts";
import { NO_DEPENDENCIES } from "./registry-fixtures";
import { COMMUNITY, NAME, SITES, STAGING } from "./release-fixtures";

const { primary: privateKey } = testKeys().privateKeys;

const inRepository = (root: string, value: object) =>
  writeFile(path.join(root, "repository.json"), JSON.stringify(value));

/** A checkout that has a plugin with code and one without. */
async function plugins(t: TestContext) {
  const root = await workspace(t);
  await inRepository(root, { publisher: "phi", name: NAME, branches: SITES });
  await writePlugin(root, "plugins/one", manifestOf("ai.phi.one", "1.2.0"));
  await writePlugin(
    root,
    "plugins/mail",
    manifestOf("ai.phi.mail", "1.0.0", {
      main: undefined,
      engines: { athenaPluginApi: "^1.1.0" },
      contributes: { sources: [{ service: "gmail" }] },
    }),
    { "src/index.ts": undefined },
  );
  return { root, folders: ["one", "mail"].map((name) => path.join(root, "plugins", name)) };
}

const bytesOf = async (url: string | URL) => {
  const response = await fetch(url);
  assert.equal(response.status, 200, String(url));
  return new Uint8Array(await response.arrayBuffer());
};

test("Athena's own reader takes the local list and its packages", async (t) => {
  const { folders } = await plugins(t);
  const store = await openLocalStore({ folders, port: 0, privateKey, repository: STAGING });
  t.after(() => store.close());
  assert.match(store.url, /^http:\/\/127\.0\.0\.1:\d+\/v1\/index\.json$/);
  const envelope = await (await fetch(store.url)).text();
  const { key, index } = openIndex(envelope, store.keys);
  assert.equal(key, "primary");
  const list = parseStoreIndex(index);
  assert.deepEqual(list, index);
  assert.deepEqual(
    list.plugins.map(({ id, versions }) => [id, versions.map(({ version }) => version)]),
    [
      ["ai.phi.mail", ["1.0.0"]],
      ["ai.phi.one", ["1.2.0"]],
    ],
  );
  for (const { id, versions } of list.plugins) {
    const { version, package: listed, files } = versions[0]!;
    assert.equal(new URL(listed.url).origin, new URL(store.url).origin);
    const bytes = await bytesOf(listed.url);
    assert.equal(bytes.length, listed.size);
    assert.equal(sha256(bytes), listed.sha256);
    assert.deepEqual(checkPackage(bytes, store.keys), { state: "signed", key: "primary" });
    // What is shown before installing is beside the list.
    const shown = new URL(`plugins/${id}/${version}/`, store.url);
    assert.deepEqual(Object.keys(files), ["README.md", "icon.svg"]);
    for (const [name, hash] of Object.entries(files))
      assert.equal(sha256(await bytesOf(new URL(name, shown))), hash);
    assert.equal(Buffer.from(await bytesOf(new URL("icon.svg", shown))).toString(), ICON);
  }
  assert.equal((await fetch(new URL("other", store.url))).status, 404);
});

test("a plugin that cannot be packed is named, and that is the end", async (t) => {
  const { root, folders } = await plugins(t);
  await writePlugin(root, "bad", manifestOf("ai.phi.bad"), {
    "src/index.ts": 'import "./missing";',
  });
  await assert.rejects(
    openLocalStore({
      folders: [...folders, path.join(root, "bad")],
      port: 0,
      privateKey,
      repository: STAGING,
    }),
    /bad cannot be packed: [^]*Could not resolve "\.\/missing"/,
  );
});

test("a port that is in use is said to be", async (t) => {
  const store = await openLocalStore({ folders: [], port: 0, privateKey, repository: STAGING });
  t.after(() => store.close());
  const port = Number(new URL(store.url).port);
  await assert.rejects(
    openLocalStore({ folders: [], port, privateKey, repository: STAGING }),
    /port \d+ is in use: .* --port/,
  );
});

const pemOf = (key: KeyObject) => key.export({ type: "pkcs8", format: "pem" }) as string;
const publicOf = (key: KeyObject) => publicKeyText(createPublicKey(key));

/** Where the key of a checkout is. */
async function keyFile(t: TestContext) {
  const folder = path.join(await workspace(t), ".cache");
  return { folder, file: path.join(folder, "local-store-key.pem") };
}

test("the key is made once, for its owner alone", async (t) => {
  const { folder, file } = await keyFile(t);
  const made = await localKey(file);
  assert.equal(made.replaced, false);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(publicOf(createPrivateKey(await readFile(file))), publicOf(made.key));
  const again = await localKey(file);
  assert.deepEqual([publicOf(again.key), again.replaced], [publicOf(made.key), false]);
  assert.deepEqual(await readdir(folder), ["local-store-key.pem"]);
});

test("a key that somebody put there is used, and closed to others", async (t) => {
  const { folder, file } = await keyFile(t);
  await mkdir(folder);
  await writeFile(file, pemOf(privateKey));
  for (const [before, after] of [
    [0o644, 0o600],
    [0o660, 0o600],
    [0o400, 0o400],
  ] as const) {
    await chmod(file, before);
    const { key, replaced } = await localKey(file);
    assert.deepEqual([publicOf(key), replaced], [publicOf(privateKey), false]);
    assert.equal((await stat(file)).mode & 0o777, after);
    assert.equal(await readFile(file, "utf8"), pemOf(privateKey));
  }
});

for (const [what, content] of [
  ["is empty", ""],
  ["was cut off", pemOf(privateKey).slice(0, 60)],
  ["has a key of another kind", pemOf(generateKeyPairSync("x25519").privateKey)],
] as const)
  test(`a key file that ${what} is replaced`, async (t) => {
    const { folder, file } = await keyFile(t);
    await mkdir(folder);
    await writeFile(file, content);
    const { key, replaced } = await localKey(file);
    assert.equal(replaced, true);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const again = await localKey(file);
    assert.deepEqual([publicOf(again.key), again.replaced], [publicOf(key), false]);
    assert.deepEqual(await readdir(folder), ["local-store-key.pem"]);
  });

for (const [what, content] of [
  ["without a key", undefined],
  ["with a broken one", "broken"],
] as const)
  test(`many starts at once ${what} end up with the same one`, async (t) => {
    for (let round = 0; round < 20; round += 1) {
      const { folder, file } = await keyFile(t);
      await mkdir(folder);
      if (content) await writeFile(file, content);
      const made = await Promise.all(Array.from({ length: 12 }, () => localKey(file)));
      const kept = publicOf(createPrivateKey(await readFile(file)));
      assert.deepEqual([...new Set(made.map(({ key }) => publicOf(key)))], [kept]);
      assert.deepEqual(await readdir(folder), ["local-store-key.pem"]);
    }
  });

test("what cannot be a key file ends the start", async (t) => {
  const { file } = await keyFile(t);
  await mkdir(file, { recursive: true });
  await assert.rejects(localKey(file), /EISDIR/);
});

/** The command as a person runs it in a checkout, with a temporary folder of its own. */
async function start(
  t: TestContext,
  root: string,
  {
    args = [],
    stdin = "ignore",
    script = ["local-store.mts"],
    cwd = root,
  }: {
    args?: readonly string[];
    stdin?: "ignore" | "pipe";
    script?: readonly [string, ...string[]];
    cwd?: string;
  } = {},
) {
  const temporary = path.join(root, "temporary");
  await mkdir(temporary, { recursive: true });
  const command = spawn(
    process.execPath,
    [
      "--import",
      import.meta.resolve("tsx"),
      path.join(import.meta.dirname, script[0]),
      ...script.slice(1),
      ...(args.includes("--port") ? args : ["--port", "0", ...args]),
    ],
    {
      cwd,
      // All that Athena's own script gives it.
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: temporary },
      stdio: [stdin, "pipe", "pipe"],
    },
  );
  t.after(() => command.kill("SIGKILL"));
  const printed = { out: "", errors: "" };
  command.stdout!.setEncoding("utf8").on("data", (text) => (printed.out += text));
  command.stderr!.setEncoding("utf8").on("data", (text) => (printed.errors += text));
  const end = once(command, "close");
  return {
    command,
    printed,
    end,
    /** Waits until it has printed all it prints. */
    ready: async () => {
      while (!(printed.out + printed.errors).includes("Ctrl+C"))
        await Promise.race([
          once(command.stdout!, "data"),
          once(command.stderr!, "data"),
          end.then(() => assert.fail(`it ended: ${printed.errors}`)),
        ]);
    },
    /** But for what tsx and Node keep there themselves. */
    left: async () =>
      (await readdir(temporary)).filter((name) => !/^(?:tsx-|node-compile-cache)/.test(name)),
  };
}

/** What the command tells a person to give to Athena. */
function settingsIn(text: string, name = "PHI_PLUGIN_STORE"): { url: string; keys: PublicKeys } {
  const [, url] = new RegExp(`^${name}_URL=(\\S+)$`, "m").exec(text)!;
  const [, keys] = new RegExp(`^${name}_KEYS='(.+)'$`, "m").exec(text)!;
  return { url: url!, keys: JSON.parse(keys!) };
}

const listOf = async ({ url, keys }: { url: string; keys: PublicKeys }) =>
  parseStoreIndex(openIndex(await (await fetch(url)).text(), keys).index);

test("the command prints what Athena needs, and leaves nothing behind but its key", async (t) => {
  const { root } = await plugins(t);
  const { command, printed, end, left, ready } = await start(t, root);
  await ready();
  assert.equal((await listOf(settingsIn(printed.out))).plugins.length, 2);
  command.kill("SIGINT");
  assert.deepEqual(await end, [0, null]);
  assert.equal(printed.errors, "");
  assert.deepEqual(await left(), []);
  assert.deepEqual((await readdir(root)).sort(), [
    ".cache",
    "plugins",
    "repository.json",
    "temporary",
  ]);
  assert.deepEqual(await readdir(path.join(root, ".cache")), ["local-store-key.pem"]);
  const pem = await readFile(path.join(root, ".cache/local-store-key.pem"), "utf8");
  assert.ok(!printed.out.includes(pem.split("\n")[1]!));
});

test("as a command of the tools it works on another folder too, and keeps its key there", async (t) => {
  const { root } = await plugins(t);
  const cwd = await workspace(t);
  const { command, printed, end, ready } = await start(t, root, {
    script: ["cli.mts", "local-store"],
    args: ["--root", root],
    cwd,
  });
  await ready();
  assert.equal((await listOf(settingsIn(printed.out))).plugins.length, 2);
  command.kill("SIGINT");
  assert.deepEqual(await end, [0, null]);
  assert.equal(printed.errors, "");
  assert.deepEqual(await readdir(cwd), []);
  assert.deepEqual(await readdir(path.join(root, ".cache")), ["local-store-key.pem"]);
});

test("in the community's repository it serves theirs, under settings of their own", async (t) => {
  const root = await workspace(t);
  const { name, packagesFrom, official } = COMMUNITY;
  const branches = { main: SITES.main };
  await inRepository(root, { publisher: "community", name, branches, packagesFrom, official });
  await writePlugin(root, "plugins/ada/notes", manifestOf("community.ada.notes"), NO_DEPENDENCIES);
  await mkdir(path.join(root, ".cache"));
  await writeFile(path.join(root, ".cache/local-store-key.pem"), "broken");
  const { command, printed, end, ready } = await start(t, root);
  await ready();
  assert.doesNotMatch(printed.out, /PHI_PLUGIN_STORE/);
  const { plugins: listed } = await listOf(settingsIn(printed.out, "PHI_PLUGIN_COMMUNITY_STORE"));
  assert.deepEqual(
    listed.map(({ id, author }) => [id, author]),
    [
      [
        "community.ada.notes",
        { name: "ada", url: `https://github.com/${name}/tree/main/plugins/ada/notes` },
      ],
    ],
  );
  // It says no tree: nobody committed this.
  const files = unzipSync(await bytesOf(listed[0]!.versions[0]!.package.url));
  assert.ok(files["index.mjs"] && !files["SOURCE.json"]);
  command.kill("SIGINT");
  await end;
  assert.match(printed.errors, /Athena needs the new PHI_PLUGIN_COMMUNITY_STORE_KEYS/);
});

test("the next start has the same key and packages, and a list that follows", async (t) => {
  const { root } = await plugins(t);
  const seen = [];
  for (let time = 0; time < 2; time += 1) {
    const { command, printed, end, ready } = await start(t, root);
    await ready();
    const settings = settingsIn(printed.out);
    const { serial, plugins: listed } = await listOf(settings);
    const hashes = listed.map(({ versions }) => versions[0]!.package.sha256);
    seen.push({ keys: settings.keys, hashes, serial });
    command.kill("SIGINT");
    await end;
  }
  const [first, second] = seen;
  assert.deepEqual(second!.keys, first!.keys);
  assert.equal(first!.keys.backup, "");
  assert.equal(first!.hashes.length, 2);
  assert.deepEqual(second!.hashes, first!.hashes);
  assert.ok(second!.serial > first!.serial);
});

test("a list made in the same second as the one before is newer too", async (t) => {
  const { folders } = await plugins(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  const serials = [];
  for (let time = 0; time < 2; time += 1) {
    const store = await openLocalStore({ folders, port: 0, privateKey, repository: STAGING });
    serials.push((await listOf(store)).serial);
    await store.close();
    t.mock.timers.tick(100);
  }
  assert.ok(serials[1]! > serials[0]!, String(serials));
});

test("a broken key file is replaced, and the command says so", async (t) => {
  const { root } = await plugins(t);
  await mkdir(path.join(root, ".cache"));
  await writeFile(path.join(root, ".cache/local-store-key.pem"), "broken");
  const { command, printed, end, ready } = await start(t, root);
  await ready();
  command.kill("SIGINT");
  await end;
  assert.match(printed.errors, /local-store-key\.pem had no usable key.*PHI_PLUGIN_STORE_KEYS/);
});

test("a wrong port gets the usage, with the port it takes by itself and all else", async (t) => {
  const { printed, end } = await start(t, await workspace(t), { args: ["--port", "none"] });
  assert.deepEqual(await end, [2, null]);
  for (const option of ["--port 28791", "--for-parent", "--root <repository>"])
    assert.ok(printed.errors.includes(option), option);
});

const FOR_PARENT = { args: ["--for-parent"], stdin: "pipe" } as const;

test("for a parent it prints one line, and ends when its input is closed", async (t) => {
  const { root } = await plugins(t);
  // Its code runs once when it is packed.
  await writePlugin(root, "plugins/loud", manifestOf("ai.phi.loud"), {
    "src/index.ts": `console.log("loaded"); setInterval(() => {}, 1000);
      export const plugin = { manifest: {}, activate() {} };`,
  });
  const { command, printed, end, left, ready } = await start(t, root, FOR_PARENT);
  await ready();
  while (!printed.out.includes("\n")) await once(command.stdout!, "data");
  assert.match(printed.out, /^\{.*\}\n$/);
  const settings = JSON.parse(printed.out);
  assert.deepEqual(settings, settingsIn(printed.errors));
  assert.deepEqual(Object.keys(settings), ["url", "keys"]);
  assert.match(settings.url, /^http:\/\/127\.0\.0\.1:\d+\/v1\/index\.json$/);
  assert.equal((await listOf(settings)).plugins.length, 3);
  const closed = Date.now();
  command.stdin!.end();
  assert.deepEqual(await end, [0, null]);
  assert.ok(Date.now() - closed < 2000, `${Date.now() - closed} ms`);
  assert.equal(printed.out.split("\n").length, 2);
  assert.deepEqual(await left(), []);
});

test("a parent that is gone while it packs ends it too", async (t) => {
  const { root } = await plugins(t);
  await writePlugin(root, "plugins/waits", manifestOf("ai.phi.waits"), {
    "src/index.ts": `console.log("loaded"); await new Promise(() => setInterval(() => {}, 1000));
      export const plugin = { manifest: {}, activate() {} };`,
  });
  const { command, printed, end, left } = await start(t, root, FOR_PARENT);
  while (!printed.errors.includes("loaded")) await once(command.stderr!, "data");
  const closed = Date.now();
  command.stdin!.end();
  assert.deepEqual(await end, [0, null]);
  assert.ok(Date.now() - closed < 2000, `${Date.now() - closed} ms`);
  assert.equal(printed.out, "");
  assert.deepEqual(await left(), []);
});

for (const [when, wait] of [
  ["once it serves", ""],
  ["while a plugin is never done loading", "await new Promise(() => {});"],
] as const)
  test(`Ctrl+C ends it ${when}, whatever a plugin keeps running`, async (t) => {
    const { root } = await plugins(t);
    await writePlugin(root, "plugins/busy", manifestOf("ai.phi.busy"), {
      "src/index.ts": `console.log("loaded"); setInterval(() => {}, 1000); ${wait}
      export const plugin = { manifest: {}, activate() {} };`,
    });
    const { command, printed, end, left, ready } = await start(t, root);
    if (wait) while (!printed.out.includes("loaded")) await once(command.stdout!, "data");
    else await ready();
    const stopped = Date.now();
    command.kill("SIGINT");
    const late = setTimeout(() => command.kill("SIGKILL"), 5000);
    assert.deepEqual(await end, [0, null]);
    clearTimeout(late);
    assert.ok(Date.now() - stopped < 2000, `${Date.now() - stopped} ms`);
    assert.equal(printed.errors, "");
    assert.deepEqual(await left(), []);
  });

test("a failure ends it although a plugin keeps running", async (t) => {
  const { root, folders } = await plugins(t);
  await writePlugin(root, "plugins/busy", manifestOf("ai.phi.busy"), {
    "src/index.ts": `setInterval(() => {}, 1000);
      export const plugin = { manifest: {}, activate() {} };`,
  });
  await writePlugin(root, "plugins/wrong", manifestOf("ai.phi.wrong"), {
    "src/index.ts": 'import "./missing";',
  });
  const args = [...folders, path.join(root, "plugins/busy"), path.join(root, "plugins/wrong")];
  const { command, printed, end, left } = await start(t, root, { args });
  const late = setTimeout(() => command.kill("SIGKILL"), 5000);
  assert.deepEqual(await end, [1, null]);
  clearTimeout(late);
  assert.match(printed.errors, /wrong cannot be packed/);
  assert.deepEqual(await left(), []);
});

test("for a parent that waits, a failure and a signal end it as well", async (t) => {
  const { root } = await plugins(t);
  await writePlugin(root, "plugins/busy", manifestOf("ai.phi.busy"), {
    "src/index.ts": `setInterval(() => {}, 1000);
      export const plugin = { manifest: {}, activate() {} };`,
  });
  const first = await start(t, root, FOR_PARENT);
  await first.ready();
  const { port } = new URL(settingsIn(first.printed.errors).url);
  const second = await start(t, root, { ...FOR_PARENT, args: ["--for-parent", "--port", port] });
  assert.deepEqual(await second.end, [1, null]);
  assert.equal(second.printed.out, "");
  assert.match(second.printed.errors, /port \d+ is in use: .* --port/);
  first.command.kill("SIGTERM");
  assert.deepEqual(await first.end, [0, null]);
});

for (const [what, signal] of [
  ["Ctrl+C", "SIGINT"],
  ["another program", "SIGTERM"],
  ["a terminal that is closed", "SIGHUP"],
])
  test(`stopped by ${what} while it packs, it leaves nothing behind either`, async (t) => {
    const { root } = await plugins(t);
    // Its code runs once when it is packed. The command is told by the terminal
    // and again by pnpm.
    const stop = `process.kill(process.pid, "${signal}");`;
    await writePlugin(root, "plugins/stops", manifestOf("ai.phi.stops"), {
      "src/index.ts": `${stop} await new Promise((next) => setTimeout(next, 50)); ${stop}
      export const plugin = { manifest: {}, activate() {} };`,
    });
    const { printed, end, left } = await start(t, root);
    assert.deepEqual(await end, [0, null]);
    assert.deepEqual(printed, { out: "", errors: "" });
    assert.deepEqual(await left(), []);
  });
