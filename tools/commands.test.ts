import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { KeyName } from "@phi-ai/athena-plugin-sdk/package-format";
import { commit, manifestOf, testKeys, workspace, writePlugin } from "./fixtures";
import { sha256 } from "./index.mts";
import { NO_DEPENDENCIES } from "./registry-fixtures";
import { FROM_OURS } from "./release-fixtures";

// What the workflows start: the commands, and the script that gets the
// blocked.json of the other branch for them.

const ROOT = path.resolve(import.meta.dirname, "..");
const BLOCKED = JSON.stringify([
  { id: "ai.phi.one", versions: ["1.0.0"], reason: { en: "It lost keys." } },
]);

const COMMUNITY_SETTINGS = {
  publisher: "community",
  name: "someone/plugins",
  branches: { main: { site: "https://example.com/plugins/", tagPrefix: "" } },
  ...FROM_OURS,
};

/** Stands in for a GitHub that takes releases, and for a site with `online.json` as its list. */
const takesReleases = (root: string) => `
  import { existsSync, readFileSync, writeFileSync } from "node:fs";
  const file = (name) => ${JSON.stringify(root)} + "/" + name;
  const saved = () => JSON.parse(readFileSync(file("releases.json")));
  const save = (releases) => writeFileSync(file("releases.json"), JSON.stringify(releases));
  globalThis.fetch = async (url, { method = "GET", body } = {}) => {
    const { host, pathname, searchParams } = new URL(url);
    if (host === "example.com") {
      const list = file("online.json");
      return pathname === "/plugins/v1/index.json" && existsSync(list)
        ? new Response(readFileSync(list))
        : new Response("", { status: 404 });
    }
    if (host === "downloads.test") return new Response(readFileSync(file(pathname.slice(1))));
    const releases = saved();
    if (host === "uploads.test") {
      const name = searchParams.get("name");
      const bytes = Buffer.from(await body.arrayBuffer());
      writeFileSync(file(name), bytes);
      const { createHash } = await import("node:crypto");
      releases.at(-1).assets.push({
        name,
        state: "uploaded",
        digest: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
        browser_download_url: "https://downloads.test/" + name,
      });
      save(releases);
      return Response.json({});
    }
    if (method === "POST") {
      const { tag_name, draft } = JSON.parse(body);
      const upload_url = "https://uploads.test/{?name}";
      releases.push({ id: releases.length + 1, tag_name, draft, upload_url, assets: [] });
    }
    if (method === "PATCH") releases.at(-1).draft = false;
    save(releases);
    // All of them are on the first page.
    if (method === "GET")
      return Response.json(searchParams.get("page") === "1" ? releases : []);
    return Response.json(releases.at(-1));
  };`;

/** Without what this run was started with, such as the settings of a workflow. */
const clean = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^(?:GITHUB_|GH_|PLUGIN_|NODE_)/.test(name)),
);

/** A repository with one plugin, where nothing is published yet. */
async function repository(t: TestContext) {
  const root = await workspace(t);
  const { privateKeys, publicKeys } = testKeys();
  await writePlugin(root, "plugins/one", manifestOf("ai.phi.one"));
  await writePlugin(root, "plugins/ada/notes", manifestOf("community.ada.notes"));
  const write = (name: string, content: string) => writeFile(path.join(root, name), content);
  await write(
    "repository.json",
    JSON.stringify({
      publisher: "phi",
      name: "someone/plugins",
      branches: {
        main: { site: "https://example.com/plugins/", tagPrefix: "" },
        staging: { site: "https://example.com/plugins/staging/", tagPrefix: "staging/" },
      },
    }),
  );
  await write("keys.json", JSON.stringify({ main: publicKeys }));
  await write("order.json", "[]");
  await write("blocked.json", "[]");
  await write("none.json", "[]");
  await write("other.json", BLOCKED);
  await write("releases.json", "[]");
  /** Makes it the community's. */
  const forCommunity = async (keys: object = publicKeys) => {
    await write("repository.json", JSON.stringify(COMMUNITY_SETTINGS));
    await write("keys.json", JSON.stringify({ main: keys }));
    await write("approved-packages.json", "[]");
    for (const name of ["order.json", "plugins/one"])
      await rm(path.join(root, name), { recursive: true });
    await write("online.mjs", takesReleases(root));
  };
  // Stands in for GitHub and the site, and takes nothing.
  await write(
    "online.mjs",
    `import { appendFileSync, readFileSync } from "node:fs";
    globalThis.fetch = async (url, { method = "GET" } = {}) => {
      appendFileSync(${JSON.stringify(path.join(root, "asked.txt"))}, method + "\\n");
      if (method !== "GET") return new Response("", { status: 418 });
      const { host, protocol, searchParams } = new URL(url);
      if (protocol === "file:") return new Response(readFileSync(new URL(url)));
      if (host === "api.github.com" && searchParams.get("page") !== "1") return Response.json([]);
      return host === "api.github.com"
        ? new Response(readFileSync(${JSON.stringify(path.join(root, "releases.json"))}))
        : new Response("", { status: 404 });
    };`,
  );
  const run = async (args: readonly string[], key: KeyName = "primary") => {
    await write("asked.txt", "");
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      ["--import", "tsx", "tools/cli.mts", ...args, "--root", root],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: {
          ...clean,
          NODE_OPTIONS: `--import ${path.join(root, "online.mjs")}`,
          GITHUB_REF_NAME: "main",
          PLUGIN_SIGNING_KEY: privateKeys[key].export({ type: "pkcs8", format: "pem" }).toString(),
        },
      },
    );
    const asked = (await readFile(path.join(root, "asked.txt"), "utf8")).trim().split("\n");
    return { status, stdout, stderr, asked };
  };
  return { root, run, publicKeys, forCommunity, work: path.join(root, "work") };
}

test("every command that takes the blocked.json of the other branch goes by it", async (t) => {
  const { root, run, work } = await repository(t);
  const none = ["--other-blocked", path.join(root, "none.json")];
  const other = ["--other-blocked", path.join(root, "other.json")];
  const words = /1\.0\.0 is blocked on staging or main: raise its version/;
  const stopped = async (...args: string[]) => {
    const { status, stderr, asked } = await run([...args, ...other]);
    assert.equal(status, 1, stderr);
    assert.match(stderr, words);
    assert.ok(!asked.includes("POST"));
  };
  const done = async (...args: string[]) => {
    const { status, stderr } = await run(args);
    assert.equal(status, 0, stderr);
  };
  await stopped("check");
  await done("check", ...none);
  await done("release", "build", work);
  await stopped("sign", work);
  await done("sign", work, ...none);
  await stopped("publish", "upload", work);
  const upload = await run(["publish", "upload", work, ...none]);
  assert.match(upload.stderr, /GitHub answered 418 to POST/);
  await stopped("publish", "ready", work);
  await done("publish", "ready", work, ...none);

  // Uploaded by a run that ended there: it has a release, and nobody was offered it.
  const file = path.join(work, "signed", "ai.phi.one-1.0.0.athenapkg");
  const asset = {
    name: path.basename(file),
    state: "uploaded",
    digest: `sha256:${sha256(await readFile(file))}`,
    browser_download_url: pathToFileURL(file).href,
  };
  await writeFile(
    path.join(root, "releases.json"),
    JSON.stringify([{ id: 1, tag_name: "ai.phi.one-v1.0.0", draft: false, assets: [asset] }]),
  );
  await stopped("check");
  await done("check", ...none);

  // The own file has entries for the other branch too, which count as well.
  const [entry] = JSON.parse(BLOCKED);
  await writeFile(
    path.join(root, "blocked.json"),
    JSON.stringify([{ ...entry, branches: ["staging"] }]),
  );
  for (const args of [["check"], ["publish", "ready", work]]) {
    const { status, stderr } = await run([...args, ...none]);
    assert.equal(status, 1, stderr);
    assert.match(stderr, words);
  }

  // It cannot be forgotten.
  for (const args of [
    ["sign", work],
    ["publish", "upload", work],
    ["publish", "ready", work],
  ]) {
    const { status, stderr } = await run(args);
    assert.equal(status, 2);
    assert.match(stderr, /^Usage: .*--other-blocked <file>/);
  }
});

for (const lost of [false, true])
  test(`the commands publish for the community${lost ? " when its primary key is lost" : ""}`, async (t) => {
    const { root, run, work, publicKeys, forCommunity } = await repository(t);
    const { primary, backup } = publicKeys;
    await forCommunity(lost ? { primary: "", backup, retired: [primary] } : publicKeys);
    const key = lost ? "backup" : "primary";
    const id = "community.ada.notes";
    const publish = async (version: string) => {
      await writePlugin(root, "plugins/ada/notes", manifestOf(id, version), NO_DEPENDENCIES);
      commit(root, "plugins");
      for (const [args, said] of [
        [["check"], /^Every plugin can be published\.$/],
        [["release", "build", work], new RegExp(`^${id}-v${version}$`)],
        [["sign", work, "--key", key], /^List \d+ with 1 plugins\.$/],
        [["publish", "upload", work], new RegExp(`^${id}-v${version}$`)],
        [["publish", "ready", work], /^$/],
      ] as const) {
        const { status, stdout, stderr } = await run(args, key);
        assert.equal(status, 0, stderr);
        assert.match(stdout.trim(), said);
        assert.equal(stderr, "");
      }
      // The workflow puts `work/site` online itself: there is no branch `site`.
      await cp(path.join(work, "site/v1/index.json"), path.join(root, "online.json"));
      const { status, stderr } = await run(["publish", "confirm", work], key);
      assert.equal(status, 0, stderr);
    };
    await publish("1.0.0");
    await publish("1.0.1");
  });

test("the commands need no plugin in the community's repository, but a word on which", async (t) => {
  const { root, run, forCommunity } = await repository(t);
  await forCommunity();
  await rm(path.join(root, "plugins"), { recursive: true });
  commit(root);
  for (const args of [["package", "--all"], ["test", "--all"], ["check"], ["check", "--static"]]) {
    const { status, stderr } = await run(args);
    assert.equal(status, 0, stderr);
  }
  for (const name of ["package", "test"]) {
    const { status, stderr } = await run([name]);
    assert.equal(status, 2);
    assert.match(stderr, new RegExp(`^Usage: ${name} <plugin folder>`));
  }
});

test("package and test of all community plugins leave out what is published as it is", async (t) => {
  const { root, run, work, forCommunity } = await repository(t);
  await forCommunity();
  const add = (name: string, version: string, test = 'test("one", () => {});') =>
    writePlugin(root, `plugins/ada/${name}`, manifestOf(`community.ada.${name}`, version), {
      ...NO_DEPENDENCIES,
      "src/index.test.ts": `import { test } from "node:test";\n${test}`,
    });
  const done = async (...args: string[]) => {
    const { status, stdout, stderr } = await run(args);
    assert.equal(status, 0, stderr);
    return stdout;
  };
  const out = path.join(root, "out");
  // Nobody asks whether these pass today.
  await add("notes", "1.0.0", "process.exit(0);");
  commit(root, "plugins");
  for (const args of [
    ["release", "build", work],
    ["sign", work],
    ["publish", "upload", work],
  ])
    await done(...args);
  await add("clock", "1.0.0");
  assert.match(
    await done("test", "--all"),
    /^plugins\/ada\/clock: src\/index\.test\.ts: 1 passed$/m,
  );
  const packed = await done("package", "--all", "--out", out);
  assert.match(packed, /community\.ada\.clock-1\.0\.0\.athenapkg/);
  assert.doesNotMatch(packed, /notes/);
  const { status, stderr } = await run(["test", path.join(root, "plugins/ada/notes")]);
  assert.equal(status, 1);
  assert.match(stderr, /^plugins\/ada\/notes: src\/index\.test\.ts: it ended before it was done/m);
  // One that cannot start is no package.
  await add("clock", "1.0.1");
  await writeFile(
    path.join(root, "plugins/ada/clock/src/index.ts"),
    "export const plugin = { manifest: {}, activate() { throw new Error('not today'); } };",
  );
  const refused = await run(["package", "--all", "--out", out]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /not today/);
  assert.deepEqual(await readdir(out), ["community.ada.clock-1.0.0.athenapkg"]);
});

test("the name of a folder gives a workflow no command, whether its tests pass or not", async (t) => {
  const { root, run, forCommunity } = await repository(t);
  await forCommunity();
  await rm(path.join(root, "plugins"), { recursive: true });
  for (const [name, code] of [
    ["a\n::add-mask::x", ""],
    ["b\n::add-mask::x", "process.exit(0);"],
  ])
    await writePlugin(root, `plugins/ada/${name}`, manifestOf("community.ada.notes"), {
      ...NO_DEPENDENCIES,
      "a.test.ts": `import { test } from "node:test";\ntest("one", () => {});\n${code}`,
    });
  const { status, stdout, stderr } = await run(["test", "--all"]);
  assert.equal(status, 1);
  assert.match(stdout, /a\.test\.ts: 1 passed/);
  assert.match(stderr, /a\.test\.ts: it ended before/);
  assert.doesNotMatch(stdout + stderr, /^\s*::/m);
});

test("the static check of the community runs nothing, and asks only for our releases", async (t) => {
  const { root, run, forCommunity } = await repository(t);
  const usage = await run(["check", "--static"]);
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /^Usage: check \[--branch/);
  await forCommunity();
  await writePlugin(root, "plugins/ada/notes", manifestOf("community.ada.notes"), {
    ...NO_DEPENDENCIES,
    "src/index.ts": `import { writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(path.join(root, "ran.txt"))}, "");
      export const plugin = { manifest: {}, activate() {} };`,
    "assets.json": JSON.stringify({
      files: [{ path: "a", url: "https://assets.test/a", size: 1, sha256: "0".repeat(64) }],
    }),
  });
  // Whatever else is asked for ends it.
  await writeFile(
    path.join(root, "online.mjs"),
    `globalThis.fetch = async (url) => {
      const { origin, pathname } = new URL(url);
      if (origin !== "https://api.github.com" || pathname !== "/repos/someone/plugins/releases")
        throw new Error("nobody may ask for " + url);
      return Response.json([]);
    };`,
  );
  commit(root);
  const done = await run(["check", "--static"]);
  assert.equal(done.status, 0, done.stderr);
  assert.equal(done.stdout, "Every plugin can be published.\n");
  await assert.rejects(readFile(path.join(root, "ran.txt")), { code: "ENOENT" });
  // The other one does start it.
  assert.match((await run(["check"])).stderr, /assets\.test/);

  await writePlugin(root, "plugins/ada/notes", manifestOf("community.ada.other"), NO_DEPENDENCIES);
  commit(root);
  const refused = await run(["check", "--static"]);
  assert.equal(refused.status, 1);
  assert.equal(refused.stderr, "plugins/ada/notes: its id must be community.ada.notes\n");
});

test("what is for two branches is refused in the community's repository", async (t) => {
  const { root, run, work, forCommunity } = await repository(t);
  await forCommunity();
  const other = ["--other-blocked", path.join(root, "none.json")];
  for (const args of [
    ["check", ...other],
    ["sign", work, ...other],
    ["publish", "upload", work, ...other],
    ["publish", "ready", work, ...other],
    ["publish", "place", work, path.join(root, "site")],
  ]) {
    const { status, stderr } = await run(args);
    assert.equal(status, 2, stderr);
    assert.match(stderr, /^Usage: /);
    assert.doesNotMatch(stderr, /--other-blocked|place|staging/);
  }
  for (const args of [["check"], ["release", "build", work], ["publish", "confirm", work]]) {
    const { status, stderr } = await run([...args, "--branch", "staging"]);
    assert.equal(status, 1);
    assert.match(stderr, /--branch is main, not staging/);
  }
});

test("the script gets the blocked.json of the other branch, as it is now", async (t) => {
  const folder = await workspace(t);
  const out = path.join(folder, "other-blocked.json");
  const bin = path.join(folder, "bin");
  await mkdir(bin);
  // Stands in for GitHub's own command.
  await writeFile(
    path.join(bin, "gh"),
    `#!/usr/bin/env bash
[ "$GH_TOKEN" = made-up ] || exit 9
echo "$*" >> "${folder}/asked.txt"
case "$*" in
  *matching-refs*) [ "$REF" = fails ] && exit 1; echo "$REF" ;;
  *) [ "$REF" = no-file ] && { echo '{"message":"Not Found"}'; exit 1; }; echo '["the file"]' ;;
esac
`,
  );
  await chmod(path.join(bin, "gh"), 0o755);
  const get = async (ref: string, more: Record<string, string>) => {
    await writeFile(path.join(folder, "asked.txt"), "");
    const { status } = spawnSync("bash", [".github/scripts/other-blocked.sh", out], {
      cwd: ROOT,
      env: {
        ...clean,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        GH_TOKEN: "made-up",
        GITHUB_REPOSITORY: "someone/plugins",
        REF: ref,
        ...more,
      },
    });
    const asked = await readFile(path.join(folder, "asked.txt"), "utf8");
    return { status, asked: /matching-refs\/heads\/(\w+)/.exec(asked)?.[1], all: asked };
  };
  // The same branch as `branchOf` takes, and then the other one.
  for (const [GITHUB_REF_NAME, GITHUB_BASE_REF, other] of [
    ["main", "", "staging"],
    ["staging", "", "main"],
    ["12/merge", "main", "staging"],
    ["12/merge", "staging", "main"],
    ["12/merge", "feat/x", "main"],
  ] as const) {
    const { status, asked, all } = await get("0123abc", { GITHUB_REF_NAME, GITHUB_BASE_REF });
    assert.equal(status, 0);
    assert.equal(asked, other);
    assert.match(all, /repos\/someone\/plugins\/contents\/blocked\.json\?ref=0123abc/);
    assert.equal(await readFile(out, "utf8"), '["the file"]\n');
  }
  const run = { GITHUB_REF_NAME: "main" };
  assert.equal((await get("", run)).status, 0);
  assert.equal(await readFile(out, "utf8"), "[]\n");
  for (const ref of ["fails", "no-file"]) assert.notEqual((await get(ref, run)).status, 0);
});
