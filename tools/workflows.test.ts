import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

// What every workflow of this repository keeps to, so that a job which runs the code of
// others cannot change what a job with a key or with rights takes.

interface Step {
  id?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}
interface Job {
  needs?: string | string[];
  environment?: unknown;
  permissions?: unknown;
  outputs?: Record<string, string>;
  steps: Step[];
}

const folder = path.resolve(import.meta.dirname, "../.github/workflows");
const files = globSync("*.{yml,yaml}", { cwd: folder }).sort();
/** Every job, with what the top of its file gives it. */
const jobs = files.flatMap((file) => {
  const workflow = parse(readFileSync(path.join(folder, file), "utf8")) as {
    permissions?: unknown;
    jobs: Record<string, Job>;
  };
  return Object.entries(workflow.jobs).map(([name, job]) => ({
    where: `${file}, ${name}`,
    job,
    others: workflow.jobs,
    permissions: job.permissions ?? workflow.permissions,
  }));
});
const stepsWith = (action: string) =>
  jobs.flatMap(({ job, ...rest }) =>
    job.steps
      .filter(({ uses }) => uses?.startsWith(`${action}@`))
      .map((step) => ({ ...rest, job, step })),
  );
const needsOf = ({ needs = [] }: Job) => [needs].flat();

test("every action is one commit, which nobody can move", () => {
  assert.ok(files.includes("publish.yml"));
  for (const { where, job } of jobs)
    for (const { uses } of job.steps)
      if (uses) assert.match(uses, /^[\w-]+\/[\w/-]+@[0-9a-f]{40}$/, where);
});

test("setup-node keeps no packages for another run", () => {
  const steps = stepsWith("actions/setup-node");
  assert.ok(steps.length);
  for (const { where, step } of steps) {
    assert.equal(step.with?.["package-manager-cache"], false, where);
    assert.equal(step.with?.cache, undefined, where);
  }
});

test("an artifact is taken by the number that the job it is from has said", () => {
  const steps = stepsWith("actions/download-artifact");
  assert.ok(steps.length);
  for (const { where, job, others, step } of steps) {
    const { path: _, "artifact-ids": ids, ...more } = step.with ?? {};
    // Any job of the run can put another one under the same name.
    assert.deepEqual(more, {}, where);
    // Without a number the action would take every artifact of the run.
    const [, from, output] =
      /^\$\{\{ needs\.([\w-]+)\.outputs\.([\w-]+) \|\| 'missing' \}\}$/.exec(String(ids)) ??
      assert.fail(`${where}: ${String(ids)}`);
    assert.ok(needsOf(job).includes(from!), `${where} does not need ${from}`);
    const [, id] =
      /^\$\{\{ steps\.([\w-]+)\.outputs\.artifact-id \}\}$/.exec(
        others[from!]?.outputs?.[output!] ?? "",
      ) ?? assert.fail(`${where}: ${from} has no number ${output}`);
    const made = others[from!]!.steps.find((one) => one.id === id);
    assert.match(made?.uses ?? "", /^actions\/upload-artifact@/, where);
  }
});

test("a job with a key or a right to write installs nothing", () => {
  const strong = jobs.filter(({ where, job, permissions }) => {
    // Without any it would have what the settings of the repository say.
    assert.ok(typeof permissions === "object" && permissions, `${where} names no permissions`);
    return (
      Object.values(permissions).includes("write") ||
      job.environment !== undefined ||
      /\bsecrets\b/.test(JSON.stringify(job))
    );
  });
  assert.ok(strong.length);
  for (const { where, job } of strong)
    for (const { uses = "", run = "" } of job.steps) {
      assert.doesNotMatch(run, /\b(?:npm|npx|pnpm|pnpx|yarn|bun|bunx|corepack|install)\b/, where);
      // GitHub's own alone: one that sets pnpm up installs too.
      if (uses) assert.match(uses, /^actions\//, where);
    }
});

test("the committed steps run or are released only when they are what their sources give", () => {
  // Two pull requests that each passed the check can leave old ones behind.
  const users = jobs.filter(({ job }) =>
    job.steps.some(({ run }) => /\btools\/dist\/|\bgh release create\b/.test(run ?? "")),
  );
  for (const file of ["publish.yml, ", "packages.yml, "])
    assert.ok(users.some(({ where }) => where.startsWith(file)));
  for (const { where, job, others } of users) {
    // All that has to end well before it.
    const before = new Set(needsOf(job));
    for (const name of before) for (const more of needsOf(others[name]!)) before.add(more);
    assert.ok(
      [...before].some((name) =>
        others[name]!.steps.some(({ run }) => run?.trim() === "pnpm build:dist --check"),
      ),
      where,
    );
  }
});
