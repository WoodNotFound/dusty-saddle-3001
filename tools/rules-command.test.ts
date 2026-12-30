import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { sealIndex, signPackage } from "@phi-ai/athena-plugin-sdk/package-format";
import { unzipSync } from "fflate";
import { git, packageOf, testKeys, workspace } from "./fixtures";
import { answer, emptyGitHub, FORK, HERE, now } from "./github-fixtures";
import { buildIndex, sha256 } from "./index.mts";
import { listUrl, readRepository } from "./names.mts";
import { openList } from "./online.mts";
import { FROM_OURS, NAME } from "./release-fixtures";
import { digestOf, readPull } from "./pull.mts";
import {
  ADA,
  BOB,
  commitByHand,
  emptyTree,
  EVE,
  official,
  owners,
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
  /** Version 1.0.0 as it was released from a commit. */
  const release = (name: string, from: string) => {
    const id = `community.${name.replace("/", ".")}`;
    const tree = git(s.root, "rev-parse", `${from}:plugins/${name}`);
    const source = JSON.stringify({ tree, kind: "model" });
    const signed = signPackage(
      packageOf(id, "1.0.0", { "SOURCE.json": source }),
      "primary",
      s.privateKeys.primary,
    );
    const url = `https://downloads.example.org/${id}`;
    github.web[url] = Buffer.from(signed).toString("base64");
    github.releases.push({
      id: github.releases.length + 1,
      tag_name: `${id}-v1.0.0`,
      draft: false,
      assets: [
        {
          name: `${id}-1.0.0.athenapkg`,
          state: "uploaded",
          digest: `sha256:${sha256(signed)}`,
          browser_download_url: url,
        },
      ],
    });
    return { url, bytes: signed };
  };
  const digest = async (number: number) =>
    digestOf(await readPull(async (what) => answer(github, "GET", `/${what}`), number));
  return { ...s, github, work, checkout, open, approve, run, rules, digest, seal, release };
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
  s.release("bob/clock", "main");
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

test("what cannot be packed is taken back by us, and a block gets out with it", async (t) => {
  const s = await setup(t);
  const packages = ["ada/notes", "bob/clock"].map((name) => s.release(name, "main"));
  const published = s.main();
  const repository = await readRepository(s.root, "main");
  const rest = { blocked: [], order: [], serial: 1, publishedAt: "2026-01-01T00:00:00.000Z" };
  const { index } = buildIndex({ packages, repository, ...rest });
  const online = sealIndex(JSON.stringify(index), "primary", s.privateKeys.primary);
  s.github.web[listUrl(repository)] = Buffer.from(online).toString("base64");
  // What is on main cannot be bundled, and was merged all the same.
  const broken = { "src/index.ts": "this is no code" };
  await s.onMain(async () => {
    await s.add("bob/clock", "1.0.1", broken);
    await s.add("eve/tasks", "1.0.0", broken);
    await s.write({ "plugins/eve/owners.json": owners(EVE) });
  });
  const main = s.main();
  const at = (commit: string) => {
    git(s.checkout, "fetch", "--quiet", "origin", commit);
    git(s.checkout, "checkout", "--quiet", commit);
  };
  const work = path.join(s.work, "release");
  await mkdir(work);
  const build = () => s.run(["release", "build", work, "--root", s.checkout, "--branch", "main"]);
  assert.match((await build()).stderr, /^plugins\/bob\/clock cannot be packed: [^]*src\/index\.ts/);

  const restore = () => git(s.root, "checkout", "--quiet", published, "--", "plugins/bob/clock");
  const block = () =>
    s.write({
      "blocked.json": JSON.stringify([
        { id: "community.ada.notes", versions: ["1.0.0"], reason: { en: "It lost keys." } },
      ]),
    });
  const ours = { repo: { id: HERE } };
  const rulesOf = async (head: string, author: Someone, repo: object = ours) => {
    s.open(7, head, author, { head: { sha: head, ...repo } });
    s.approve(7, WE, head);
    return (await s.rules(7, head)).report.problems.join("\n");
  };
  // Only to exactly what is published, and only by us.
  const lower = /it changed, but 1\.0\.1 is on main: raise the version above it/;
  const back = await s.change(async () => restore());
  assert.match(await rulesOf(back, BOB, { repo: { id: FORK } }), lower);
  const other = await s.change(async () => {
    restore();
    await s.write({ "plugins/bob/clock/README.md": "# Other\n" });
  });
  assert.match(await rulesOf(other, WE), lower);

  const head = await s.change(async () => {
    restore();
    // It was never published, so nothing of it has to be blocked.
    await s.write({ "plugins/eve": undefined });
    await block();
  });
  assert.equal(await rulesOf(head, WE), "");
  const tree = git(s.root, "merge-tree", "--write-tree", main, head);
  at(git(s.root, "commit-tree", tree, "-p", main, "-p", head, "-m", "Merge"));
  const checked = await s.run(["check", "--static", "--root", s.checkout]);
  assert.equal(checked.status, 0, checked.stderr);
  const built = await build();
  assert.equal(built.status, 0, built.stderr);
  assert.deepEqual(await readdir(path.join(work, "unsigned")), []);
  const PLUGIN_SIGNING_KEY = s.privateKeys.primary
    .export({ type: "pkcs8", format: "pem" })
    .toString();
  const signing = ["sign", work, "--root", s.checkout, "--branch", "main"];
  const signed = await s.run(signing, { PLUGIN_SIGNING_KEY });
  assert.equal(signed.status, 0, signed.stderr);
  const envelope = await readFile(path.join(work, "site/v1/index.json"), "utf8");
  const after = openList(envelope, s.publicKeys).index;
  assert.deepEqual(
    after.plugins.map(({ id, versions }) => [id, versions.map(({ version }) => version)]),
    [
      ["community.ada.notes", []],
      ["community.bob.clock", ["1.0.0"]],
    ],
  );
  assert.deepEqual(
    after.blocked.map(({ id }) => id),
    ["community.ada.notes"],
  );
});

test("a key is replaced only with a word on every version that is still here", async (t) => {
  const s = await setup(t);
  const [notes, clock] = ["ada/notes", "bob/clock"].map((name) => s.release(name, "main"));
  const { publicKeys } = testKeys();
  const retired = Object.values(s.publicKeys);
  const approval = (id: string, { bytes }: { bytes: Uint8Array }) => ({
    id,
    version: "1.0.0",
    sha256: sha256(bytes),
  });
  const ofNotes = approval("community.ada.notes", notes!);
  const ofClock = approval("community.bob.clock", clock!);
  const problems = async (approved: object[], from?: string) => {
    const head = await s.change(
      () =>
        s.write({
          "keys.json": JSON.stringify({ main: { ...publicKeys, retired } }),
          "approved-packages.json": JSON.stringify(approved),
          // Nobody gets it any more, and its folder still has this version.
          "blocked.json": JSON.stringify([
            { id: ofNotes.id, versions: ["1.0.0"], reason: { en: "It lost keys." } },
          ]),
        }),
      from,
    );
    s.open(7, head, WE, { head: { sha: head, repo: { id: HERE } } });
    const { report } = await s.rules(7, head);
    said = report.notes;
    return report.problems;
  };
  let said: string[] = [];
  const words =
    "plugins/ada/notes: 1.0.0 is published and cannot be compared with: " +
    "raise the major version, or name 1.0.0 in approved-packages.json if it is ours";
  assert.deepEqual(await problems([ofClock]), [words]);
  // An entry for another package names nothing.
  assert.deepEqual(await problems([ofClock, { ...ofNotes, sha256: "0".repeat(64) }]), [words]);
  assert.deepEqual(await problems([ofClock, ofNotes]), []);
  assert.deepEqual(said, []);
  // The folder has a later one now, so nothing stops, and still people lose this one.
  await s.onMain(() => s.add("bob/clock", "2.0.0"));
  s.github.main = s.main();
  await rm(s.checkout, { recursive: true });
  assert.deepEqual(await problems([ofNotes]), []);
  assert.deepEqual(said, [
    "only a replaced key signed these, so the list leaves them out: community.bob.clock 1.0.0. " +
      "Name those that are ours in approved-packages.json",
  ]);
  // `check` says the same of the same commit.
  await problems([ofClock]);
  const head = s.github.pulls.at(-1)!.head.sha;
  git(s.checkout, "fetch", "--quiet", "origin", head);
  git(s.checkout, "checkout", "--quiet", head);
  const { stderr } = await s.run(["check", "--static", "--root", s.checkout]);
  assert.ok(stderr.split("\n").includes(words), stderr);
});

test("what is left out of the list is said once", async (t) => {
  const s = await setup(t);
  s.release("ada/notes", "main");
  s.release("bob/clock", "main");
  const lost = { main: { ...testKeys().publicKeys, retired: Object.values(s.publicKeys) } };
  await s.onMain(async () => {
    await s.write({ "keys.json": JSON.stringify(lost) });
    await s.add("ada/notes", "2.0.0");
    await s.add("bob/clock", "2.0.0");
  });
  s.github.main = s.main();
  const head = await s.change(async () => {
    await s.add("ada/notes", "2.0.1");
    await s.write({ "approved-packages.json": "[ ]" });
  });
  s.open(7, head, WE, { head: { sha: head, repo: { id: HERE } } });
  const { report, stderr } = await s.rules(7, head);
  assert.deepEqual(report.problems, []);
  const why = "it is signed with a key that was replaced, and not in approved-packages.json";
  assert.deepEqual(stderr.trim().split("\n"), [
    `community.ada.notes-v1.0.0 is not listed: ${why}`,
    `community.bob.clock-v1.0.0 is not listed: ${why}`,
  ]);
});
