import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { workspace } from "./fixtures";
import type { GhState, Meanwhile } from "./fake-gh";
import { emptyGitHub, FORK, HERE, now } from "./github-fixtures";
import { mergePull } from "./merge.mts";
import { FROM_OURS, NAME, SITES } from "./release-fixtures";

// Merging on the computer of one of us, with a stand-in for `gh`: it takes the rules to
// have passed and has something happen right after.

const [MAIN, HEAD] = ["a".repeat(40), "b".repeat(40)] as const;
const [WE, ADA] = [
  { login: "we", id: 1 },
  { login: "ada", id: 11 },
];
/** With a message of its own: a title with [skip ci] in it would keep what is merged from people. */
const MERGE =
  `pr merge 7 --repo ${NAME} --merge --admin ` +
  `--subject Merge pull request #7 --body  --match-head-commit ${HEAD}`;

async function setup(t: TestContext, meanwhile: Meanwhile = "nothing") {
  const root = await workspace(t);
  const file = path.join(root, "github.json");
  const github = emptyGitHub(NAME, MAIN);
  github.pulls.push({
    number: 7,
    state: "open",
    user: ADA,
    head: { sha: HEAD, repo: { id: FORK } },
    base: { ref: "main", sha: MAIN, repo: { id: HERE } },
    labels: [],
  });
  github.reviews[7] = [
    { id: 1, user: WE, state: "APPROVED", commit_id: HEAD, submitted_at: now() },
  ];
  const state: GhState = { github, meanwhile, polls: 0, calls: [] };
  const save = () => writeFile(file, JSON.stringify(state));
  await save();
  const gh = path.join(root, "gh");
  const script = path.join(import.meta.dirname, "fake-gh.ts");
  const start = `"${process.execPath}" --import "${import.meta.resolve("tsx")}" "${script}"`;
  await writeFile(gh, `#!/bin/sh\nexec ${start} "$@"\n`);
  await chmod(gh, 0o755);
  const env = {
    ...process.env,
    PATH: `${root}${path.delimiter}${process.env.PATH}`,
    FAKE_GH: file,
  };
  const calls = async () => (JSON.parse(await readFile(file, "utf8")) as GhState).calls;
  return {
    root,
    env,
    state,
    save,
    calls,
    merges: async () => (await calls()).filter((call) => call.startsWith("pr merge")),
    merge: (tries = 20) => mergePull({ name: NAME, pull: 7, commit: HEAD, env, pause: 1, tries }),
  };
}

test("the rules are started anew, and what passed them is merged once", async (t) => {
  const s = await setup(t);
  await s.merge();
  const calls = await s.calls();
  const started = `workflow run rules.yml --repo ${NAME} --ref main -f commit=${HEAD}`;
  assert.equal(calls.filter((call) => call === started).length, 1);
  assert.deepEqual(await s.merges(), [MERGE]);
  assert.equal(calls.at(-1), MERGE);
  // Right before, all is read once more.
  const rest = calls.slice(calls.indexOf(started));
  for (const what of ["/reviews?", "/pulls?", "/pulls/7", "/git/ref/heads/main", "/statuses?"])
    assert.ok(
      rest.some((call) => call.includes(what)),
      what,
    );
});

test("nothing is merged that changed after the rules passed", async (t) => {
  for (const [meanwhile, words] of [
    ["the approval is withdrawn", /changed since the rules passed/],
    ["the approval is dismissed", /changed since the rules passed/],
    ["it is marked", /changed since the rules passed/],
    ["main goes on", /changed since the rules passed/],
    ["another pull request has the commit", /changed since the rules passed/],
    ["another run passes", /another run/],
    ["another run begins", /did not say that it passed/],
    ["it has a new commit", /another commit/],
  ] as const) {
    const s = await setup(t, meanwhile);
    await assert.rejects(s.merge(), words, meanwhile);
    assert.deepEqual(await s.merges(), [], meanwhile);
  }
});

test("nothing is merged when the rules do not pass, or do not end", async (t) => {
  for (const [meanwhile, words] of [
    ["the run fails", /did not pass.*actions\/runs\/55/],
    ["the run is cancelled", /did not pass/],
    ["the run does not end", /did not end in time/],
    ["nobody says which run it is", /which run.*newer gh/],
  ] as const) {
    const s = await setup(t, meanwhile);
    // A status of before does not count.
    s.state.github.statuses[HEAD] = [
      {
        id: 1,
        context: "rules",
        state: "success",
        description: `Run 1 passed, state ${"0".repeat(64)}`,
      },
    ];
    await s.save();
    await assert.rejects(s.merge(5), words, meanwhile);
    assert.deepEqual(await s.merges(), [], meanwhile);
  }
});

test("what cannot be merged starts nothing", async (t) => {
  const s = await setup(t);
  const [pull] = s.state.github.pulls;
  const before = { ...pull! };
  for (const [more, words] of [
    [{ state: "closed" }, /not open/],
    [{ base: { ...before.base, ref: "other" } }, /not for main/],
    [{ head: { ...before.head, sha: MAIN } }, /another commit/],
  ] as const) {
    s.state.github.pulls = [{ ...before, ...more }];
    await s.save();
    await assert.rejects(s.merge(), words);
    assert.ok(!(await s.calls()).some((call) => /^(?:workflow|pr) /.test(call)));
  }
});

test("the command does it for the repository it is in, and never says a token", async (t) => {
  const s = await setup(t);
  await writeFile(
    path.join(s.root, "repository.json"),
    JSON.stringify({
      publisher: "community",
      name: NAME,
      branches: { main: SITES.main },
      ...FROM_OURS,
    }),
  );
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      ["--import", "tsx", "tools/cli.mts", "merge", ...args, "--root", s.root],
      {
        cwd: path.resolve(import.meta.dirname, ".."),
        encoding: "utf8",
        env: { ...s.env, GH_TOKEN: "made-up" },
      },
    );
  for (const args of [
    [],
    ["--pr", "7"],
    ["--pr", "7", "--commit", "main"],
    ["--pr", "x", "--commit", HEAD],
  ])
    assert.equal(run(...args).status, 2);
  assert.deepEqual(await s.calls(), []);
  const { status, stdout, stderr } = run("--pr", "7", "--commit", HEAD);
  assert.equal(status, 0, stderr);
  assert.match(stdout, /Merged #7/);
  assert.doesNotMatch(stdout + stderr, /made-up/);
  assert.deepEqual(await s.merges(), [MERGE]);
  assert.ok(!(await s.calls()).some((call) => call.startsWith("auth")));
});
