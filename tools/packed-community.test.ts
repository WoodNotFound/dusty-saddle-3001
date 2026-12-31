import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  appendFile,
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { openIndex, sealIndex } from "@phi-ai/athena-plugin-sdk/package-format";
import { parseStoreIndex } from "@phi-ai/athena-plugin-sdk/store-index";
import { build } from "esbuild";
import { buildPackage, PACKAGES, type PackageName } from "./build-packages.mts";
import type { GhState } from "./fake-gh";
import { git, MODEL_MANIFEST, MODEL_PLUGIN, testKeys, writePlugin } from "./fixtures";
import { emptyGitHub, FORK, HERE, now, type FakeGitHub } from "./github-fixtures";
import { TOOLS } from "./lockfile.mts";
import { lock, openRegistry } from "./registry-fixtures";
import { FROM_OURS, NAME, SITES } from "./release-fixtures";
import { ADA, official, owners, WE, type Someone } from "./rules-fixtures";
import type { RulesReport } from "./status.mts";

// The repository of the community, which has our packages and nothing else of ours. npm is
// the real one, since the rules compare its checksums. GitHub is on this computer: our
// releases, its API and `gh`.

const ROOT = path.resolve(import.meta.dirname, "..");
const run = promisify(execFile);
/** The versions of the tools: what main has, and new ones. */
const [OLD, NEW] = ["7.0.0", "7.1.0"] as const;
const addressOf = (name: PackageName, version: string) =>
  `https://github.com/${FROM_OURS.packagesFrom[0]}/releases/download/` +
  `${name}-v${version}/athena-plugin-${name}-${version}.tgz`;

let work: string;
let root: string;
let github: FakeGitHub;
/** What stands in for GitHub in a command, and for `gh`. */
let standIns: string;
let env: NodeJS.ProcessEnv;
const signing = testKeys();
// Those of a `before` would run right after it.
const closing: (() => unknown)[] = [];
after(async () => {
  for (const close of closing) await close();
  await rm(work, { recursive: true, force: true });
});

const write = async (name: string, content: string | object) => {
  const file = path.join(root, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, typeof content === "string" ? content : JSON.stringify(content));
};

/** The built package once more, with nothing changed but its version. */
async function asVersion(file: string, version: string): Promise<string> {
  const folder = await mkdtemp(path.join(work, "version-"));
  await run("tar", ["-xzf", file, "-C", folder]);
  const manifest = path.join(folder, "package/package.json");
  const about = JSON.parse(await readFile(manifest, "utf8"));
  await writeFile(manifest, JSON.stringify({ ...about, version }));
  const again = path.join(folder, "again.tgz");
  await run("tar", ["-czf", again, "-C", folder, "package"], {
    // The tar of a Mac would add files with what the system notes of each.
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  return again;
}

const packageJson = (version: string, packageManager: string) => ({
  private: true,
  type: "module",
  packageManager,
  dependencies: { [TOOLS]: addressOf("tools", version) },
});

/** Commits what is not ignored. */
function commit(): string {
  git(root, "add", "--all");
  git(root, "commit", "--quiet", "--message", "A commit");
  return git(root, "rev-parse", "HEAD");
}

/** Commits a change beside main, which is there again afterwards. */
async function change(make: () => Promise<unknown>): Promise<string> {
  git(root, "checkout", "--quiet", "--detach");
  try {
    await make();
    return commit();
  } finally {
    git(root, "checkout", "--quiet", "--force", "main");
  }
}

const command = () => path.join(root, "node_modules/.bin/athena-plugin");

/** The command as the workflows and the people there have it, in the folder of the repository. */
async function athena(args: string[], more: NodeJS.ProcessEnv = {}) {
  await writeFile(env.FAKE_ONLINE!, JSON.stringify(github));
  const options = { cwd: root, env: { ...env, ...more } };
  return run(command(), args, options).then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    ({ code, stdout, stderr }) => ({ code, stdout, stderr }),
  );
}

async function says(args: string[], more?: NodeJS.ProcessEnv): Promise<string> {
  const { code, stdout, stderr } = await athena(args, more);
  assert.equal(stderr, "", args.join(" "));
  assert.equal(code, 0);
  return stdout;
}

/** The only open pull request, and what the rules find in it. */
async function rulesOf(author: Someone, head: string, { approved = true } = {}) {
  const fromHere = author === WE;
  github.pulls = [
    {
      number: 7,
      state: "open",
      user: author,
      head: { sha: head, repo: { id: fromHere ? HERE : FORK } },
      base: { ref: "main", sha: head, repo: { id: HERE } },
      labels: [],
    },
  ];
  const review = { id: 1, user: WE, state: "APPROVED", commit_id: head, submitted_at: now() };
  github.reviews = { 7: approved ? [review] : [] };
  const file = path.join(work, "result.json");
  const args = ["rules", "--pr", "7", "--commit", head, "--result", file];
  const { code, stderr } = await athena(args);
  const { problems } = JSON.parse(await readFile(file, "utf8")) as RulesReport;
  assert.equal(code, problems.length ? 1 : 0, stderr);
  return problems;
}

/** Of one kind each, as their author has them. */
const PLUGINS = ["bot", "model", "tasks", "words"].map((name) => `plugins/ada/${name}`);

async function addPlugins(sdk: string, shared: string): Promise<void> {
  const ours = JSON.parse(await readFile(path.join(ROOT, "package.json"), "utf8")).dependencies;
  const SDK = { "@phi-ai/athena-plugin-sdk": sdk };
  const add = async (name: string, dependencies: object) => {
    const folder = path.join(root, "plugins/ada", name);
    const manifest = JSON.parse(await readFile(path.join(folder, "athena-plugin.json"), "utf8"));
    await write(`plugins/ada/${name}/athena-plugin.json`, {
      ...manifest,
      id: `community.ada.${name}`,
    });
    await write(`plugins/ada/${name}/package.json`, {
      private: true,
      type: "module",
      dependencies,
    });
    await lock(folder, { like: path.join(ROOT, "pnpm-lock.yaml") });
  };
  for (const [name, from] of [
    ["words", "test-support/word-tool"],
    ["bot", "test-support/chat-bot"],
    ["tasks", "test-support/todoist-source"],
  ] as const)
    await cp(path.join(ROOT, from), path.join(root, "plugins/ada", name), { recursive: true });
  const license = "licenses/@ai-sdk/provider-utils.txt";
  await writePlugin(root, "plugins/ada/model", MODEL_MANIFEST, {
    "src/index.ts": MODEL_PLUGIN,
    "src/index.test.ts": `
      import assert from "node:assert/strict";
      import { test } from "node:test";
      import { createTestApi } from "@phi-ai/athena-plugin-sdk/testing";
      import { plugin } from "./index";

      test("it brings its provider", async () => {
        const { api, providers } = createTestApi({
          manifest: plugin.manifest,
          fetch: () => assert.fail("starting asks nobody"),
        });
        await plugin.activate(api);
        assert.deepEqual([...providers.keys()], ["example"]);
      });
    `,
    [license]: await readFile(path.join(ROOT, "tools", license), "utf8"),
  });
  await add("words", SDK);
  await add("bot", SDK);
  await add("tasks", SDK);
  await add("model", {
    ...SDK,
    "@phi-ai/athena-plugin-shared": shared,
    "@ai-sdk/openai-compatible": ours["@ai-sdk/openai-compatible"],
  });
}

before(async () => {
  work = await realpath(await mkdtemp(path.join(tmpdir(), "packed-community-")));
  root = path.join(work, "repository");
  const built = Object.fromEntries(
    await Promise.all(
      PACKAGES.map(async (name) => [name, await buildPackage(name, path.join(work, "packages"))]),
    ),
  ) as Record<PackageName, string>;
  const registry = await openRegistry(
    { after: (close) => void closing.push(close as () => unknown) },
    { realNpm: true },
  );
  const at = {} as Record<"sdk" | "shared", string>;
  for (const name of ["sdk", "shared"] as const) {
    const version = /-(\d[^/]*)\.tgz$/.exec(built[name])![1]!;
    at[name] = addressOf(name, version);
    registry.release(at[name], await readFile(built[name]));
  }
  github = emptyGitHub(NAME, "");
  for (const version of [OLD, NEW]) {
    const bytes = await readFile(await asVersion(built.tools, version));
    registry.release(addressOf("tools", version), bytes);
    github.web[addressOf("tools", version)] = bytes.toString("base64");
  }

  const ours = testKeys();
  const { list } = FROM_OURS.official[0]!;
  github.web[list] = Buffer.from(
    sealIndex(JSON.stringify(official), "primary", ours.privateKeys.primary),
  ).toString("base64");
  await mkdir(root);
  const { packageManager } = JSON.parse(await readFile(path.join(ROOT, "package.json"), "utf8"));
  for (const [name, content] of Object.entries({
    "package.json": packageJson(OLD, packageManager),
    "pnpm-workspace.yaml": "allowBuilds:\n  esbuild: false\n",
    ".gitignore": "node_modules/\n.cache/\ndist/\nwork/\n",
    "README.md": "# Plugins\n",
    "repository.json": {
      publisher: "community",
      name: NAME,
      branches: { main: SITES.main },
      packagesFrom: FROM_OURS.packagesFrom,
      official: [{ list, keys: ours.publicKeys }],
    },
    "keys.json": { main: signing.publicKeys },
    "blocked.json": "[]",
    "approved-packages.json": "[]",
    "maintainers.json": [WE],
    "plugins/ada/owners.json": owners(ADA),
  }))
    await write(name, content);
  await addPlugins(at.sdk, at.shared);
  const clean = Object.entries(process.env).filter(
    ([name]) => !/^(?:npm_|pnpm_|GITHUB_|GH_|GIT_|PLUGIN_|NODE_)/i.test(name),
  );
  // As plain JavaScript: with tsx beside it, a command would run that needs TypeScript.
  standIns = path.join(work, "stand-ins");
  await build({
    entryPoints: ["fake-online.ts", "fake-gh.ts"],
    absWorkingDir: import.meta.dirname,
    outdir: standIns,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node24",
    logLevel: "silent",
  });
  env = {
    ...Object.fromEntries(clean),
    NODE_OPTIONS: `--import=${pathToFileURL(path.join(standIns, "fake-online.mjs")).href}`,
    FAKE_ONLINE: path.join(work, "online.json"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${pathToFileURL(root).href}.insteadOf`,
    GIT_CONFIG_VALUE_0: `https://github.com/${NAME}.git`,
  };
  await run("pnpm", ["install", "--ignore-scripts"], { cwd: root });
  await copyRelease();
  // As if the tools of before had another one.
  await appendFile(path.join(root, "release/status.mjs"), "// older\n");
  git(root, "init", "--quiet", "--initial-branch", "main");
  github.main = commit();
});

/** What docs/publishing.md of that repository will say to do with new tools. */
async function copyRelease(): Promise<void> {
  const from = path.join(root, "node_modules", TOOLS, "release");
  await mkdir(path.join(root, "release"), { recursive: true });
  for (const name of await readdir(from))
    if (name.endsWith(".mjs"))
      await copyFile(path.join(from, name), path.join(root, "release", name));
}

test("one plugin of each kind is checked, tested and packed, each with its own dependencies", async () => {
  assert.deepEqual(await readdir(path.join(root, "node_modules/@phi-ai")), ["athena-plugin-tools"]);
  // Nothing went into the pnpm of whoever runs the tests.
  const installed = await realpath(path.join(root, "node_modules", TOOLS));
  assert.ok(installed.startsWith(await realpath(tmpdir())), installed);
  assert.equal(await says(["check"]), "Every plugin can be published.\n");
  await says(["check", "--static"]);
  const passed = (await says(["test", "--all"])).trim().split("\n");
  assert.deepEqual(
    passed.map((line) => line.split(": ")[0]),
    PLUGINS,
  );
  for (const line of passed) assert.match(line, /\.test\.ts: [1-9]\d* passed$/);
  const packed = await says(["package", "--all"]);
  for (const plugin of PLUGINS)
    assert.ok(packed.includes(`community.ada.${path.basename(plugin)}-1.0.0.athenapkg`));
  assert.equal(git(root, "status", "--porcelain"), "");
});

test("what the workflows run from release/ signs what the tools have built", async () => {
  const tags = (await says(["release", "build", "work"])).trim().split("\n");
  const names = PLUGINS.map((plugin) => `community.ada.${path.basename(plugin)}`);
  assert.deepEqual(
    tags,
    names.map((id) => `${id}-v1.0.0`),
  );
  const nothing = path.join(work, "nothing-online.mjs");
  await writeFile(nothing, 'globalThis.fetch = async () => new Response("", { status: 404 });');
  const pem = signing.privateKeys.primary.export({ type: "pkcs8", format: "pem" }) as string;
  await run(process.execPath, ["release/sign.mjs", "work"], {
    cwd: root,
    env: {
      ...env,
      NODE_OPTIONS: `--import=${pathToFileURL(nothing).href}`,
      GITHUB_REF_NAME: "main",
      PLUGIN_SIGNING_KEY: pem,
    },
  });
  const list = await readFile(path.join(root, "work/site/v1/index.json"), "utf8");
  const { plugins } = parseStoreIndex(openIndex(list, signing.publicKeys).index);
  assert.deepEqual(
    plugins.map(({ id }) => id),
    names,
  );
});

test("a pull request is held to the rules, and merged with gh", async (t) => {
  const manifest = "plugins/ada/words/athena-plugin.json";
  const head = await change(async () => {
    const before = JSON.parse(await readFile(path.join(root, manifest), "utf8"));
    await write(manifest, { ...before, version: "1.0.1" });
  });
  assert.deepEqual(await rulesOf(ADA, head, { approved: false }), [
    "it needs the approval of one of us",
  ]);
  assert.deepEqual(await rulesOf(ADA, head), []);

  const folder = await mkdtemp(path.join(work, "gh-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const state = path.join(folder, "state.json");
  const known: GhState = { github, meanwhile: "nothing", polls: 1, calls: [] };
  await writeFile(state, JSON.stringify(known));
  const gh = path.join(folder, "gh");
  const script = path.join(standIns, "fake-gh.mjs");
  await writeFile(gh, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  await chmod(gh, 0o755);
  await says(["merge", "--pr", "7", "--commit", head], {
    PATH: `${folder}${path.delimiter}${env.PATH}`,
    FAKE_GH: state,
  });
  const { calls } = JSON.parse(await readFile(state, "utf8")) as GhState;
  assert.match(calls.at(-1)!, new RegExp(`^pr merge 7 .*--match-head-commit ${head}$`));
});

test("new tools pass the rules as pnpm installs them, with the files of their release/", async () => {
  const { packageManager } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  const folder = await mkdtemp(path.join(work, "upgrade-"));
  const manifest = JSON.stringify(packageJson(NEW, packageManager));
  await writeFile(path.join(folder, "package.json"), manifest);
  await run("pnpm", ["install", "--ignore-scripts", "--lockfile-only"], { cwd: folder });
  const lockfile = await readFile(path.join(folder, "pnpm-lock.yaml"), "utf8");
  const upgrade = (more = async () => {}) =>
    change(async () => {
      await write("package.json", manifest);
      await write("pnpm-lock.yaml", lockfile);
      await copyRelease();
      await more();
    });
  assert.deepEqual(await rulesOf(WE, await upgrade()), []);
  const forgotten = await upgrade(async () => {
    git(root, "checkout", "--quiet", "main", "--", "release");
  });
  assert.deepEqual(await rulesOf(WE, forgotten), [
    "release/status.mjs is not the one of the released tools",
  ]);
  const esbuild = /esbuild@[\d.]+'?:\n {4}resolution: \{integrity: sha512-/;
  assert.match(lockfile, esbuild);
  const other = await upgrade(() =>
    write("pnpm-lock.yaml", lockfile.replace(new RegExp(`(${esbuild.source}).{4}`), "$1AAAA")),
  );
  assert.match((await rulesOf(WE, other)).join(), /esbuild@\S+ is not the one that the tools were/);
});

test("somebody serves the plugins to their own Athena, and makes a key", async () => {
  await writeFile(env.FAKE_ONLINE!, JSON.stringify(github));
  const store = spawn(command(), ["local-store", "--port", "0", "--for-parent"], {
    cwd: root,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  closing.push(() => store.kill("SIGKILL"));
  let said = "";
  let errors = "";
  store.stderr.setEncoding("utf8").on("data", (text) => (errors += text));
  store.stdout.setEncoding("utf8").on("data", (text) => (said += text));
  const end = once(store, "close");
  while (!said.includes("\n"))
    await Promise.race([
      once(store.stdout, "data"),
      end.then(() => assert.fail(`it ended: ${errors}`)),
    ]);
  const { url, keys } = JSON.parse(said);
  const { plugins } = parseStoreIndex(openIndex(await (await fetch(url)).text(), keys).index);
  assert.equal(plugins.length, PLUGINS.length);
  assert.match(errors, /PHI_PLUGIN_COMMUNITY_STORE_URL=/);
  store.stdin.end();
  assert.deepEqual(await end, [0, null]);
  assert.equal(git(root, "status", "--porcelain"), "");

  const out = path.join(work, "made-up.pem");
  assert.match(await says(["generate-key", "backup", "--out", out]), /^backup public key: \S+=\n$/);
  assert.equal((await stat(out)).mode & 0o777, 0o600);
});
