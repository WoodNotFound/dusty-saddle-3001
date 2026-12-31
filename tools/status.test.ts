import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { stepBundle } from "./build-dist.mts";
import { workspace } from "./fixtures";
import { gitHubApi } from "./github-api.mts";
import { emptyGitHub, fetchOf, FORK, HERE, now } from "./github-fixtures";
import { digestOf, readPull } from "./pull.mts";
import { beginRules, readPassed, reportRules } from "./status.mts";

// The two jobs of rules.yml that may write a status, around the one that checks.

const [MAIN, HEAD] = ["a".repeat(40), "b".repeat(40)] as const;
const ADA = { login: "ada", id: 11 };

async function setup(t: TestContext) {
  const root = await workspace(t);
  const github = emptyGitHub("someone/plugins", MAIN);
  const add = (number: number) =>
    github.pulls.push({
      number,
      state: "open",
      user: ADA,
      head: { sha: HEAD, repo: { id: FORK } },
      base: { ref: "main", sha: MAIN, repo: { id: HERE } },
      labels: [],
    });
  add(7);
  const api = gitHubApi(github.name, fetchOf(github), undefined);
  const file = path.join(root, "result.json");
  const run = (id: number) => {
    const about = { api, commit: HEAD, run: String(id), url: `https://example.com/${id}` };
    return {
      begin: () => beginRules(about),
      /** As `rules --result` writes it. */
      check: async (more: object = {}) => {
        const digest = digestOf(await readPull(api.get, 7));
        const result = { head: HEAD, digest, problems: [], notes: [], ...more };
        await writeFile(file, JSON.stringify(result));
      },
      report: () => reportRules({ ...about, pull: 7, result: file }),
    };
  };
  const last = () => {
    const { state, description } = github.statuses[HEAD]!.at(-1)!;
    return `${state}: ${description}`;
  };
  return { github, api, file, add, run, last };
}

test("what passed is written with the run and the state it was found in", async (t) => {
  const s = await setup(t);
  const run = s.run(123);
  assert.equal(await run.begin(), 7);
  assert.equal(s.last(), "pending: Run 123 checks it");
  await run.check();
  assert.equal(await run.report(), true);
  const digest = digestOf(await readPull(s.api.get, 7));
  assert.equal(s.last(), `success: Run 123 passed, state ${digest}`);
  assert.deepEqual(readPassed(s.github.statuses[HEAD]!.at(-1)!), { run: "123", digest });
  assert.ok(s.last().length < 140);
  assert.deepEqual(
    new Set(s.github.statuses[HEAD]!.map(({ context }) => context)),
    new Set(["rules"]),
  );
});

test("nothing passes that was not found to be right", async (t) => {
  for (const [more, words] of [
    [{ problems: ["it is wrong", "and this"] }, /2 problems/],
    [{ head: MAIN }, /another commit/],
    [{ digest: "0".repeat(64) }, /changed while it was checked/],
    [{ problems: undefined }, /no result/],
    [{ digest: undefined }, /no result/],
    ["no JSON", /no result/],
    [undefined, /no result/],
  ] as const) {
    const s = await setup(t);
    const run = s.run(1);
    await run.begin();
    if (typeof more === "string") await writeFile(s.file, more);
    else if (more) await run.check(more);
    assert.equal(await run.report(), false);
    assert.match(s.last(), /^failure: Run 1 /);
    assert.match(s.last(), words);
    assert.equal(readPassed(s.github.statuses[HEAD]!.at(-1)!), undefined);
  }
});

test("a change while it is checked is a failure", async (t) => {
  for (const change of [
    (s) => (s.github.main = HEAD),
    (s) => (s.github.pulls[0]!.labels = [{ name: "high risk" }]),
    (s) => s.add(8),
    (s) =>
      (s.github.reviews[7] = [
        { id: 1, user: ADA, state: "CHANGES_REQUESTED", commit_id: HEAD, submitted_at: now() },
      ]),
    (s) => (s.github.pulls[0]!.head.sha = MAIN),
  ] as ((s: Awaited<ReturnType<typeof setup>>) => void)[]) {
    const s = await setup(t);
    const run = s.run(1);
    await run.begin();
    await run.check();
    change(s);
    assert.equal(await run.report(), false);
    assert.match(s.last(), /changed while it was checked/);
  }
});

test("an older run writes nothing once a newer one began", async (t) => {
  const s = await setup(t);
  const [older, newer] = [s.run(1), s.run(2)];
  await older.begin();
  await older.check();
  await newer.begin();
  assert.equal(await older.report(), false);
  assert.equal(s.last(), "pending: Run 2 checks it");
  await newer.check();
  assert.equal(await newer.report(), true);
  const count = s.github.statuses[HEAD]!.length;
  // Also a part of a run that is started again.
  assert.equal(await older.report(), false);
  assert.equal(await newer.report(), false);
  assert.equal(s.github.statuses[HEAD]!.length, count);
});

test("a commit of two open pull requests passes for neither, and one of none is left alone", async (t) => {
  const s = await setup(t);
  s.add(8);
  await assert.rejects(s.run(1).begin(), /7, 8/);
  assert.match(s.last(), /^failure: Run 1 found the commit in 2 open pull requests/);
  s.github.pulls = [];
  s.github.statuses = {};
  assert.equal(await s.run(2).begin(), undefined);
  assert.deepEqual(s.github.statuses, {});
});

test("a workflow runs it from its one file", async (t) => {
  const { github, run, file } = await setup(t);
  await run(1).check();
  const [script, online, output] = ["status.mjs", "online.json", "output.txt"].map((name) =>
    path.join(path.dirname(file), name),
  ) as [string, string, string];
  await writeFile(script, await stepBundle("status"));
  await writeFile(output, "");
  const start = async (args: string[], id: string) => {
    await writeFile(online, JSON.stringify(github));
    const fakes = ["tsx", "./tools/fake-online.ts"].flatMap((name) => ["--import", name]);
    const { status, stdout, stderr } = spawnSync(process.execPath, [...fakes, script, ...args], {
      cwd: path.resolve(import.meta.dirname, ".."),
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        FAKE_ONLINE: online,
        GITHUB_REPOSITORY: github.name,
        GITHUB_RUN_ID: id,
        GITHUB_OUTPUT: output,
        GITHUB_TOKEN: "made-up",
      },
    });
    Object.assign(github, JSON.parse(await readFile(online, "utf8")));
    assert.doesNotMatch(stdout + stderr, /made-up/);
    return { status, stdout, stderr };
  };
  const begun = await start(["begin", "--commit", HEAD], "55");
  assert.deepEqual([begun.status, begun.stderr], [0, ""]);
  assert.equal(await readFile(output, "utf8"), "pr=7\n");
  const report = ["report", "--pr", "7", "--commit", HEAD, "--result", file];
  assert.equal((await start(report, "54")).status, 1);
  const said = await start(report, "55");
  assert.deepEqual([said.status, said.stderr], [0, ""]);
  assert.equal(readPassed(github.statuses[HEAD]!.at(-1)!)?.run, "55");
  // The log says what the status does.
  await run(56).begin();
  await run(56).check({ problems: ["it is wrong", "and this"] });
  const failed = await start(report, "56");
  assert.equal(failed.status, 1);
  assert.equal(
    failed.stdout + failed.stderr,
    `The status of ${HEAD} is a failure now: Run 56 found 2 problems: see its log\n`,
  );
  for (const wrong of [["begin", "--commit", "main"], ["report", "--commit", HEAD], ["begin"]])
    assert.equal((await start(wrong, "55")).status, 2);
});
