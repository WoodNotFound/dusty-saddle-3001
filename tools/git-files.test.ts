import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { commit, git, workspace, type Files } from "./fixtures";
import {
  committedTree,
  fileProblems,
  filesOnDisk,
  gitFiles,
  readBlobs,
  treeOf,
  writeFiles,
} from "./git-files.mts";

const FOLDER = "plugins/ada/notes";

async function repository(t: TestContext, files: Files = {}) {
  const root = await workspace(t);
  const folder = path.join(root, FOLDER);
  const write = async (more: Files) => {
    for (const [name, content] of Object.entries(more)) {
      const file = path.join(folder, name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content!);
    }
  };
  await write({ "README.md": "# Notes\n", "src/index.ts": "export {};\n", ...files });
  const problems = async () => fileProblems(await gitFiles(root, commit(root), FOLDER));
  return { root, folder, write, problems };
}

test("the files of a folder are those of the commit, whatever is on disk", async (t) => {
  const { root, folder, write } = await repository(t, { "bin/run": "run", "图/é.txt": "a" });
  await chmod(path.join(folder, "bin/run"), 0o755);
  await writeFile(path.join(root, "other.txt"), "other");
  const first = commit(root);
  await write({ "README.md": "changed", "new.txt": "new" });
  const files = await gitFiles(root, first, FOLDER);
  assert.deepEqual(
    files.map(({ path, mode }) => [path, mode]),
    [
      ["README.md", "100644"],
      ["bin/run", "100755"],
      ["src/index.ts", "100644"],
      ["图/é.txt", "100644"],
    ],
  );
  assert.equal(files[0]!.sha, git(root, "rev-parse", `${first}:${FOLDER}/README.md`));
  assert.ok((await gitFiles(root, first)).some(({ path }) => path === `${FOLDER}/bin/run`));
  assert.ok((await gitFiles(root, first)).some(({ path }) => path === "other.txt"));
  assert.deepEqual(await gitFiles(root, first, "plugins/bob"), []);
  await assert.rejects(gitFiles(root, "0".repeat(40), FOLDER));
  await assert.rejects(gitFiles(root, "--help", FOLDER));
});

test("the files are read and written as the commit has them, and not as a checkout would", async (t) => {
  const { root, folder, write } = await repository(t, { "a/ü b.txt": "line\r\nline\n", empty: "" });
  await writeFile(path.join(root, ".gitattributes"), "* text eol=crlf export-subst\n");
  await writeFile(path.join(folder, "bytes"), Buffer.from([0, 255, 10, 13]));
  const made = commit(root);
  await write({ "README.md": "changed" });
  const files = await gitFiles(root, made, FOLDER);
  const read = await readBlobs(root, files);
  assert.equal(read.length, files.length);
  const into = path.join(await workspace(t), "copy");
  await writeFiles(root, files, into);
  for (const [at, { path: name }] of files.entries()) {
    const expected = execFileSync("git", [
      "-C",
      root,
      "cat-file",
      "blob",
      `${made}:${FOLDER}/${name}`,
    ]);
    assert.deepEqual(read[at], expected, name);
    assert.deepEqual(await readFile(path.join(into, name)), expected, name);
  }
  assert.deepEqual(await readBlobs(root, []), []);
  await assert.rejects(readBlobs(root, [{ ...files[0]!, sha: "0".repeat(40) }]), /missing/);
});

test("nothing is written outside of the folder, nor what is no file", async (t) => {
  const { root } = await repository(t);
  const [file] = await gitFiles(root, commit(root), FOLDER);
  const into = path.join(await workspace(t), "copy");
  for (const wrong of [
    { path: "../escaped" },
    { path: "/escaped" },
    { mode: "120000" },
    { mode: "160000" },
  ] as const)
    await assert.rejects(writeFiles(root, [{ ...file!, ...wrong }], into), /may not be written/);
});

test("git gets no key, though the step that signs asks it", async (t) => {
  const { root } = await repository(t);
  const first = commit(root);
  const { PATH, PLUGIN_SIGNING_KEY } = process.env;
  const bin = path.join(root, "bin");
  await mkdir(bin);
  await writeFile(
    path.join(bin, "git"),
    `#!/bin/sh\necho "key: $PLUGIN_SIGNING_KEY" >> "${root}/asked.txt"\nPATH='${PATH}' exec git "$@"\n`,
    { mode: 0o755 },
  );
  t.after(() => {
    process.env.PATH = PATH;
    if (PLUGIN_SIGNING_KEY === undefined) delete process.env.PLUGIN_SIGNING_KEY;
    else process.env.PLUGIN_SIGNING_KEY = PLUGIN_SIGNING_KEY;
  });
  process.env.PATH = `${bin}${path.delimiter}${PATH}`;
  process.env.PLUGIN_SIGNING_KEY = "made-up";
  assert.equal((await gitFiles(root, first, FOLDER)).length, 2);
  assert.match(await readFile(path.join(root, "asked.txt"), "utf8"), /^(?:key: \n)+$/);
});

test("the tree changes with every name, mode and content, and with nothing else", async (t) => {
  const { root, folder, write } = await repository(t);
  const now = async () => treeOf(root, commit(root), FOLDER);
  const first = await now();
  assert.match(first!, /^[0-9a-f]{40}$/);
  await writeFile(path.join(root, "other.txt"), "other");
  assert.equal(await now(), first);
  const seen = new Set([first]);
  const isNew = async () => {
    const tree = await now();
    assert.ok(!seen.has(tree));
    seen.add(tree);
  };
  await write({ "README.md": "# Other\n" });
  await isNew();
  await chmod(path.join(folder, "README.md"), 0o755);
  await isNew();
  await write({ "a.txt": "a" });
  await isNew();
  // The history may be another one.
  await rm(path.join(root, ".git"), { recursive: true });
  assert.ok(seen.has(await now()));
  assert.equal(await treeOf(root, "HEAD", "plugins/bob"), undefined);
  assert.equal(await treeOf(root, "HEAD", `${FOLDER}/README.md`), undefined);
  await assert.rejects(treeOf(root, "nowhere", FOLDER));
});

test("a folder has nothing that changes how it is shown, installed or built", async (t) => {
  assert.deepEqual(await (await repository(t)).problems(), []);
  for (const name of [
    ".gitattributes",
    ".npmrc",
    ".pnpmfile.cjs",
    ".git-blame",
    "node_modules",
    "Node_Modules",
    "dist",
    "pnpm-workspace.yaml",
    "tsconfig.json",
    "TSConfig.json",
    "jsconfig.json",
  ])
    // As a file, as a folder, and further down.
    for (const [file, shown] of [
      [name, name],
      [`${name}/a.txt`, name],
      [`src/deep/${name}`, `src/deep/${name}`],
    ] as const) {
      const files = [{ path: file, mode: "100644", sha: "" }] as const;
      assert.deepEqual(fileProblems(files), [`${shown} may not be in the folder of a plugin`]);
    }
  // Said once, not for every file in it.
  const { problems } = await repository(t, { "dist/a.js": "", "dist/b.js": "", ".npmrc": "" });
  assert.equal((await problems()).length, 2);
});

test("a link shows, also where the checkout made a file of it", async (t) => {
  const { root, folder } = await repository(t);
  await symlink("/etc/hosts", path.join(folder, "src/hosts.txt"));
  const made = commit(root);
  const link = ["src/hosts.txt is a link: put the file itself there"];
  assert.deepEqual(fileProblems(await gitFiles(root, made, FOLDER)), link);
  assert.deepEqual(fileProblems(await filesOnDisk(folder)), link);

  const other = path.join(await workspace(t), "checkout");
  git(root, "clone", "--quiet", "--config", "core.symlinks=false", root, other);
  const file = path.join(other, FOLDER, "src/hosts.txt");
  assert.ok((await lstat(file)).isFile());
  assert.deepEqual(fileProblems(await gitFiles(other, "HEAD", FOLDER)), link);
  assert.equal(await committedTree(other, path.join(other, FOLDER)), undefined);
});

test("another repository inside is refused", async (t) => {
  const { root } = await repository(t);
  const made = commit(root);
  git(root, "update-index", "--add", "--cacheinfo", `160000,${made},${FOLDER}/vendor`);
  git(root, "commit", "--quiet", "--message", "A submodule");
  assert.deepEqual(fileProblems(await gitFiles(root, "HEAD", FOLDER)), [
    "vendor is a submodule: put its files there",
  ]);
});

test("two names that are one on some computers are found in the commit", async (t) => {
  const { root } = await repository(t, { "images/a.png": "a" });
  const made = commit(root);
  const blob = git(root, "rev-parse", `${made}:${FOLDER}/images/a.png`);
  git(root, "config", "core.ignorecase", "false");
  git(root, "update-index", "--add", "--cacheinfo", `100644,${blob},${FOLDER}/images/A.png`);
  git(root, "commit", "--quiet", "--message", "The same name");
  assert.match(
    fileProblems(await gitFiles(root, "HEAD", FOLDER)).join(),
    /images\/A\.png and images\/a\.png are the same name/,
  );
});

test("a folder has a tree only as it was committed", async (t) => {
  const { root, folder, write } = await repository(t);
  await writeFile(path.join(root, ".gitignore"), "*.pem\nnode_modules/\n");
  const tree = await treeOf(root, commit(root), FOLDER);
  const is = async (expected: string | undefined) =>
    assert.equal(await committedTree(root, folder), expected);
  await is(tree);
  // What an install put there is not packed.
  await write({ "node_modules/a/index.js": "1", ".DS_Store": "" });
  await is(tree);
  await writeFile(path.join(root, "other.txt"), "other");
  await is(tree);
  // Also what git does not say itself.
  await write({ "images/key.pem": "ignored" });
  await is(undefined);
  await rm(path.join(folder, "images"), { recursive: true });
  git(root, "update-index", "--assume-unchanged", `${FOLDER}/README.md`);
  await write({ "README.md": "# Changed\n" });
  await is(undefined);
  await write({ "README.md": "# Notes\n" });
  await is(tree);
  await chmod(path.join(folder, "README.md"), 0o755);
  await is(undefined);
  await rm(path.join(folder, "README.md"));
  await is(undefined);
  await assert.rejects(committedTree(await workspace(t), folder), /git/);
});
