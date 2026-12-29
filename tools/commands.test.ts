import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { manifestOf, testKeys, workspace, writePlugin } from "./fixtures";
import { sha256 } from "./index.mts";

// What the workflows start: the commands, and the script that gets the
// blocked.json of the other branch for them.

const ROOT = path.resolve(import.meta.dirname, "..");
const BLOCKED = JSON.stringify([
  { id: "ai.phi.one", versions: ["1.0.0"], reason: { en: "It lost keys." } },
]);

/** Without what this run was started with, such as the settings of a workflow. */
const clean = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^(?:GITHUB_|GH_|PLUGIN_|NODE_)/.test(name)),
);

/** A repository with one plugin, where nothing is published yet. */
async function repository(t: TestContext) {
  const root = await workspace(t);
  const { privateKeys, publicKeys } = testKeys();
  await writePlugin(root, "plugins/one", manifestOf("ai.phi.one"));
  const write = (name: string, content: string) => writeFile(path.join(root, name), content);
  await write(
    "repository.json",
    JSON.stringify({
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
  // Stands in for GitHub and the site, and takes nothing.
  await write(
    "online.mjs",
    `import { appendFileSync, readFileSync } from "node:fs";
    globalThis.fetch = async (url, { method = "GET" } = {}) => {
      appendFileSync(${JSON.stringify(path.join(root, "asked.txt"))}, method + "\\n");
      if (method !== "GET") return new Response("", { status: 418 });
      const { host, protocol } = new URL(url);
      if (protocol === "file:") return new Response(readFileSync(new URL(url)));
      return host === "api.github.com"
        ? new Response(readFileSync(${JSON.stringify(path.join(root, "releases.json"))}))
        : new Response("", { status: 404 });
    };`,
  );
  const run = async (...args: string[]) => {
    await write("asked.txt", "");
    const { status, stderr } = spawnSync(
      process.execPath,
      ["--import", "tsx", "tools/cli.mts", ...args, "--root", root],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: {
          ...clean,
          NODE_OPTIONS: `--import ${path.join(root, "online.mjs")}`,
          GITHUB_REF_NAME: "main",
          PLUGIN_SIGNING_KEY: privateKeys.primary
            .export({ type: "pkcs8", format: "pem" })
            .toString(),
        },
      },
    );
    const asked = (await readFile(path.join(root, "asked.txt"), "utf8")).trim().split("\n");
    return { status, stderr, asked };
  };
  return { root, run, work: path.join(root, "work") };
}

test("every command that takes the blocked.json of the other branch goes by it", async (t) => {
  const { root, run, work } = await repository(t);
  const none = ["--other-blocked", path.join(root, "none.json")];
  const other = ["--other-blocked", path.join(root, "other.json")];
  const words = /1\.0\.0 is blocked on staging or main: raise its version/;
  const stopped = async (...args: string[]) => {
    const { status, stderr, asked } = await run(...args, ...other);
    assert.equal(status, 1, stderr);
    assert.match(stderr, words);
    assert.ok(!asked.includes("POST"));
  };
  const done = async (...args: string[]) => {
    const { status, stderr } = await run(...args);
    assert.equal(status, 0, stderr);
  };
  await stopped("check");
  await done("check", ...none);
  await done("release", "build", work);
  await stopped("sign", work);
  await done("sign", work, ...none);
  await stopped("publish", "upload", work);
  const upload = await run("publish", "upload", work, ...none);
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
    const { status, stderr } = await run(...args, ...none);
    assert.equal(status, 1, stderr);
    assert.match(stderr, words);
  }

  // It cannot be forgotten.
  for (const args of [
    ["sign", work],
    ["publish", "upload", work],
    ["publish", "ready", work],
  ]) {
    const { status, stderr } = await run(...args);
    assert.equal(status, 2);
    assert.match(stderr, /^Usage: .*--other-blocked <file>/);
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
