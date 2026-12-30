import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { sealIndex, signPackage } from "@phi-ai/athena-plugin-sdk/package-format";
import { unzipSync } from "fflate";
import { git, packageOf, testKeys, workspace } from "./fixtures";
import { answer, emptyGitHub, FORK, HERE, now } from "./github-fixtures";
import { sha256 } from "./index.mts";
import { FROM_OURS, NAME } from "./release-fixtures";
import { digestOf, readPull } from "./pull.mts";
import {
  ADA,
  BOB,
  commitByHand,
  emptyTree,
  EVE,
  official,
  setupRules,
  WE,
  type Someone,
} from "./rules-fixtures";
import type { RulesReport } from "./status.mts";

// The command as rules.yml starts it, with git and GitHub on this computer.

const TOOLS = import.meta.dirname;
const { list } = FROM_OURS.official[0]!;

async function setup(t: TestContext) {
  const s = await setupRules(t);
  const ours = testKeys();
  await s.onMain(async () => {
    const settings = JSON.parse(await readFile(path.join(s.root, "repository.json"), "utf8"));
    settings.official[0].keys = ours.publicKeys;
    await s.write({ "repository.json": JSON.stringify(settings) });
  });
  const github = emptyGitHub(NAME, s.main());
  const seal = (key = ours.privateKeys.primary) =>
    Buffer.from(sealIndex(JSON.stringify(official), "primary", key)).toString("base64");
  github.web[list] = seal();
  const work = await workspace(t);
  const online = path.join(work, "online.json");
  const checkout = path.join(work, "checkout");
  /** What a workflow has: main, and nothing of what came before it. */
  const checkOut = () => {
    git(work, "clone", "--quiet", "--depth", "1", pathToFileURL(s.root).href, checkout);
  };
  const open = (number: number, head: string, author: Someone, more: object = {}) => {
    github.pulls = github.pulls.filter((pull) => pull.number !== number);
    github.pulls.push({
      number,
      state: "open",
      user: author,
      head: { sha: head, repo: { id: FORK } },
      base: { ref: "main", sha: "0".repeat(40), repo: { id: HERE } },
      labels: [],
      ...more,
    });
    github.main = s.main();
  };
  let review = 1;
  const approve = (number: number, person: Someone, commit: string, state = "APPROVED") =>
    (github.reviews[number] ??= []).push({
      id: review++,
      user: person,
      state,
      commit_id: commit,
      submitted_at: now(),
    });
  const run = async (args: string[], more: NodeJS.ProcessEnv = {}) => {
    if (!existsSync(checkout)) checkOut();
    github.asked = [];
    await writeFile(online, JSON.stringify(github));
    const loaded = ["tsx", pathToFileURL(path.join(TOOLS, "fake-online.ts")).href];
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [...loaded.flatMap((name) => ["--import", name]), path.join(TOOLS, "cli.mts"), ...args],
      {
        cwd: path.resolve(TOOLS, ".."),
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          COREPACK_HOME: process.env.COREPACK_HOME,
          FAKE_ONLINE: online,
          GITHUB_TOKEN: "made-up",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: `url.${pathToFileURL(s.root).href}.insteadOf`,
          GIT_CONFIG_VALUE_0: `https://github.com/${NAME}.git`,
          ...more,
        },
      },
    );
    github.asked = JSON.parse(await readFile(online, "utf8")).asked;
    assert.doesNotMatch(stdout + stderr, /made-up/);
    return { status, stdout, stderr };
  };
  const rules = async (number: number, commit: string) => {
    const file = path.join(work, "result.json");
    const args = ["rules", "--pr", String(number), "--commit", commit, "--result", file];
    const done = await run([...args, "--root", checkout]);
    const report = JSON.parse(await readFile(file, "utf8")) as RulesReport;
    assert.equal(done.status, report.problems.length ? 1 : 0, done.stderr);
    assert.equal(report.head, commit);
    return { ...done, report };
  };
  const digest = async (number: number) =>
    digestOf(await readPull(async (what) => answer(github, "GET", `/${what}`), number));
  return { ...s, github, work, checkout, open, approve, run, rules, digest, seal };
}

test("a pull request is read from GitHub, checked, and written with its digest", async (t) => {
  const s = await setup(t);
  const head = await s.change(() => s.add("ada/notes", "1.0.1"));
  s.open(7, head, ADA);
  s.approve(7, WE, head);
  const { report, stdout, stderr } = await s.rules(7, head);
  assert.deepEqual(report, { head, digest: await s.digest(7), problems: [], notes: [] });
  assert.equal(stderr, "");
  assert.equal(stdout, "The rules have nothing against it.\n");
  // The files of main are what is there, and stay so.
  assert.equal(git(s.checkout, "status", "--porcelain"), "");
  assert.equal(git(s.checkout, "rev-parse", "HEAD"), s.main());
  s.approve(7, WE, head, "CHANGES_REQUESTED");
  const refused = await s.rules(7, head);
  assert.deepEqual(refused.report.problems, ["it needs the approval of one of us"]);
  assert.deepEqual(refused.report.notes, ["1 asks for changes"]);
  for (const args of [
    ["rules"],
    ["rules", "--pr", "7"],
    ["rules", "--pr", "7", "--commit", "main"],
  ])
    assert.equal((await s.run([...args, "--root", s.checkout])).status, 2);
});

test("only people in maintainers.json of main are us, whoever may write here", async (t) => {
  const s = await setup(t);
  // Of nobody but us may it be: two plugins at once.
  const two = await s.change(async () => {
    await s.add("ada/notes", "1.0.1");
    await s.add("bob/clock", "1.0.1");
    await s.write({ "maintainers.json": JSON.stringify([WE, BOB, EVE]) });
  });
  const here = { head: { sha: two, repo: { id: HERE } } };
  const owner = { login: "someone", id: 21 };
  for (const [who, author, more, isOneOfUs] of [
    ["a listed collaborator", WE, here, true],
    ["the owner of the repository", owner, here, false],
    ["somebody who can write here", BOB, here, false],
    ["the name of one of us", { login: WE.login, id: 99 }, here, false],
    ["one of us, from a fork", WE, {}, false],
    ["an outsider", EVE, {}, false],
  ] as const) {
    s.open(7, two, author, more);
    const { report } = await s.rules(7, two);
    assert.equal(report.problems.length === 0, isOneOfUs, `${who}: ${report.problems.join()}`);
  }
  // Nor do they approve as one of us.
  const head = await s.change(() => s.add("ada/notes", "1.0.1"));
  s.open(8, head, ADA);
  for (const person of [owner, BOB, EVE]) s.approve(8, person, head);
  assert.deepEqual((await s.rules(8, head)).report.problems, [
    "it needs the approval of one of us",
  ]);
});

test("nothing passes that is not what would be merged", async (t) => {
  const s = await setup(t);
  const head = await s.change(() => s.add("ada/notes", "1.0.1"));
  const newer = await s.change(() => s.add("ada/notes", "1.0.2"), head);
  const finds = async (words: RegExp) => {
    const { problems } = (await s.rules(7, head)).report;
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.match(problems[0]!, words);
  };
  s.open(7, newer, ADA);
  s.approve(7, WE, head);
  await finds(/another commit by now/);
  s.open(7, head, ADA, { base: { ref: "other", sha: head, repo: { id: HERE } } });
  await finds(/not for main/);
  s.open(7, head, ADA, { state: "closed" });
  await finds(/not open/);
  s.open(7, head, ADA);
  s.open(8, head, EVE);
  await finds(/the same commit, .*#8/);
  s.github.pulls.pop();
  await s.onMain(() => s.write({ "README.md": "# Other\n" }));
  s.github.main = s.main();
  await finds(/main has gone on/);
  s.github.pulls = [];
  await finds(/it could not be checked: GitHub answered 404/);
});

test("an approval counts for a commit that can still be had", async (t) => {
  const s = await setup(t);
  const approved = await s.change(() => s.add("ada/notes", "1.0.1"));
  await s.onMain(() => s.add("bob/clock", "1.0.1"));
  const head = await s.follow(approved);
  s.open(7, head, ADA);
  s.approve(7, WE, approved);
  assert.deepEqual((await s.rules(7, head)).report.problems, []);
  s.approve(7, WE, "0".repeat(40));
  const { report } = await s.rules(7, head);
  assert.deepEqual(report.problems, ["it needs the approval of one of us"]);
  assert.match(report.notes.join(), /cannot be found/);
});

test("without our own lists a plugin is not checked, and can still be blocked", async (t) => {
  const s = await setup(t);
  const head = await s.change(() => s.add("ada/notes", "1.0.1"));
  s.open(7, head, ADA);
  s.approve(7, WE, head);
  const blocked = await s.change(() =>
    s.write({
      "blocked.json": JSON.stringify([
        {
          id: "community.ada.notes",
          versions: ["1.0.0"],
          reason: { en: "Bad." },
          unpublished: true,
        },
      ]),
    }),
  );
  s.open(8, blocked, WE, { head: { sha: blocked, repo: { id: HERE } } });
  const stranger = testKeys().privateKeys.primary;
  for (const content of [undefined, "e30=", s.seal(stranger)]) {
    if (content === undefined) delete s.github.web[list];
    else s.github.web[list] = content;
    const { report } = await s.rules(7, head);
    assert.equal(report.problems.length, 1, report.problems.join("\n"));
    assert.match(report.problems[0]!, /cannot be compared with our own plugins/);
    assert.equal(report.notes.length, 1);
    assert.deepEqual((await s.rules(8, blocked)).report.problems, []);
  }
});

test("no step before the package runs a line of a submission or asks for its files", async (t) => {
  const s = await setup(t);
  const ran = path.join(s.work, "ran.txt");
  const large = Buffer.from("a large file");
  const url = "https://downloads.example.org/large.bin";
  s.github.web[url] = large.toString("base64");
  const writes = `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(ran)}, "");\n`;
  const head = await s.change(() =>
    s.add("ada/notes", "1.0.1", {
      "src/index.ts": `${writes}export const plugin = { manifest: {}, activate() {} };`,
      "src/index.test.ts": writes,
      "tool.config.mjs": writes,
      "assets.json": JSON.stringify({
        files: [{ path: "bin/large", url, size: large.length, sha256: sha256(large) }],
      }),
    }),
  );
  s.open(7, head, ADA);
  s.approve(7, WE, head);
  const askedOnly = (...allowed: string[]) => {
    const others = s.github.asked.filter((one) => !allowed.some((start) => one.startsWith(start)));
    assert.deepEqual(others, []);
    assert.ok(s.github.asked.length);
  };
  const ourApi = `GET https://api.github.com/repos/${NAME}/`;
  assert.deepEqual((await s.rules(7, head)).report.problems, []);
  askedOnly(ourApi, `GET ${list}`);
  assert.ok(!existsSync(ran));

  // Merged.
  git(s.checkout, "checkout", "--quiet", head);
  const checked = await s.run(["check", "--static", "--root", s.checkout]);
  assert.equal(checked.status, 0, checked.stderr);
  askedOnly(`${ourApi}releases`);
  assert.ok(!existsSync(ran));

  const work = path.join(s.work, "release");
  await mkdir(work);
  const built = await s.run(["release", "build", work, "--root", s.checkout, "--branch", "main"]);
  assert.equal(built.status, 0, built.stderr);
  askedOnly(`${ourApi}releases`, `GET ${url}`);
  assert.ok(s.github.asked.includes(`GET ${url}`));
  assert.ok(!existsSync(ran));
  const name = "community.ada.notes-1.0.1.athenapkg";
  const files = unzipSync(await readFile(path.join(work, "unsigned", name)));
  assert.deepEqual(Buffer.from(files["bin/large"]!), large);
  // Another file at the address is not the one that was checked.
  s.github.web[url] = Buffer.from("another file").toString("base64");
  await rm(path.join(s.checkout, ".cache"), { recursive: true });
  const again = await s.run(["release", "build", work, "--root", s.checkout, "--branch", "main"]);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /SHA-256|size|bytes/);
});

test("what the rules let through is published with a plugin of somebody else unchanged", async (t) => {
  const s = await setup(t);
  const raised = await s.change(() => s.add("ada/notes", "1.0.1"));
  const nothing = { mode: "040000", sha: emptyTree(s.root), name: "nothing" };
  const hidden = commitByHand(s.root, raised, "plugins/bob/clock", nothing);
  const bytes = packageOf("community.bob.clock", "1.0.0", {
    "SOURCE.json": JSON.stringify({
      tree: git(s.root, "rev-parse", "main:plugins/bob/clock"),
      kind: "model",
    }),
  });
  const signed = signPackage(bytes, "primary", s.privateKeys.primary);
  const url = "https://downloads.example.org/clock";
  s.github.web[url] = Buffer.from(signed).toString("base64");
  s.github.releases = [
    {
      id: 1,
      tag_name: "community.bob.clock-v1.0.0",
      draft: false,
      assets: [
        {
          name: "community.bob.clock-1.0.0.athenapkg",
          state: "uploaded",
          digest: `sha256:${sha256(signed)}`,
          browser_download_url: url,
        },
      ],
    },
  ];
  const main = s.main();
  for (const [head, isRight] of [
    [raised, true],
    [hidden, false],
  ] as const) {
    s.open(7, head, ADA);
    s.approve(7, WE, head);
    assert.equal((await s.rules(7, head)).status, isRight ? 0 : 1);
    // As GitHub merges it.
    const tree = git(s.root, "merge-tree", "--write-tree", main, head);
    const merged = git(s.root, "commit-tree", tree, "-p", main, "-p", head, "-m", "Merge");
    git(s.checkout, "fetch", "--quiet", "origin", merged);
    git(s.checkout, "checkout", "--quiet", merged);
    const { status, stderr } = await s.run(["check", "--static", "--root", s.checkout]);
    assert.equal(status, isRight ? 0 : 1, stderr);
    if (!isRight) assert.match(stderr, /plugins\/bob\/clock: it changed, but 1\.0\.0 is published/);
    git(s.checkout, "checkout", "--quiet", main);
  }
});

test("a branch in the fork of somebody else than the author is said", async (t) => {
  const s = await setup(t);
  const head = await s.change(() => s.add("ada/notes", "1.0.1"));
  for (const [repo, words] of [
    [{ id: FORK, owner: ADA }, undefined],
    [
      { id: FORK, owner: EVE },
      "its branch is in the repository of eve, so not all of it may be the work of Ada",
    ],
    [null, "its branch is gone, and nobody knows whose repository it was in"],
  ] as const) {
    s.open(7, head, ADA, { head: { sha: head, repo } });
    s.approve(7, WE, head);
    const { report, status } = await s.rules(7, head);
    assert.deepEqual([status, report.notes], [0, words ? [words] : []]);
  }
  // To us it is nothing new when the branch is ours, as nobody else can add to it.
  s.open(8, head, WE, { head: { sha: head, repo: { id: HERE } } });
  s.github.pulls = s.github.pulls.filter(({ number }) => number === 8);
  assert.deepEqual((await s.rules(8, head)).report.notes, []);
});
