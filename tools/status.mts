/**
 * Writes what the rules found to the commit of a pull request, as its status `rules`. The
 * two jobs of rules.yml that may do that run it from one committed file, `release/status.mjs`
 * in the community's repository, with nothing installed:
 *
 *   status begin --commit <commit>
 *   status report --pr <number> --commit <commit> --result <file>
 *
 * `begin` finds the pull request and writes that it is being checked. Its number goes to
 * the next jobs as the output `pr`, which is not there when no open one has the commit.
 * `report` reads what `rules --result` wrote, and says that it passed only as long as this
 * run is the last that began and the pull request is as the rules saw it.
 */
import { appendFile, readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { allPages, gitHubApi, type Get, type GitHubApi } from "./github-api.mts";
import { digestOf, pullsOf, readPull } from "./pull.mts";

/** What the rules hand on, and `report` reads. */
export interface RulesReport {
  head: string;
  /** Of the pull request as the rules saw it: `digestOf`. */
  digest: string;
  problems: string[];
  notes: string[];
}

export interface Status {
  id: number;
  context: string;
  state: string;
  description: string | null;
}

interface Run {
  api: GitHubApi;
  commit: string;
  /** Its number on GitHub. */
  run: string;
  /** Where it can be looked at. */
  url: string;
}

const CONTEXT = "rules";
const begun = (run: string) => `Run ${run} checks it`;
const passed = (run: string, digest: string) => `Run ${run} passed, state ${digest}`;

/** Which run found which state to be right, or undefined for any other status. */
export function readPassed({ state, description }: Status) {
  const [, run, digest] = /^Run (\d+) passed, state ([0-9a-f]{64})$/.exec(description ?? "") ?? [];
  return state === "success" && run && digest ? { run, digest } : undefined;
}

/** The status of the rules that counts for a commit: the newest one. */
export async function lastStatus(get: Get, commit: string): Promise<Status | undefined> {
  const all = await allPages<Status>(get, `commits/${commit}/statuses`);
  return all.filter(({ context }) => context === CONTEXT).sort((a, b) => b.id - a.id)[0];
}

const write = ({ api, commit, url }: Run, state: string, description: string) =>
  api.post(`statuses/${commit}`, { context: CONTEXT, state, description, target_url: url });

/** The number of the pull request, or undefined when none has the commit any more. */
export async function beginRules(run: Run): Promise<number | undefined> {
  const [pull, ...others] = await pullsOf(run.api.get, run.commit);
  if (others.length) {
    const count = others.length + 1;
    await write(
      run,
      "failure",
      `Run ${run.run} found the commit in ${count} open pull requests: close all but one`,
    );
    throw new Error(`more than one pull request has the commit: ${[pull, ...others].join(", ")}`);
  }
  if (pull !== undefined) await write(run, "pending", begun(run.run));
  return pull;
}

/** Whether it passed, and is written so. */
export async function reportRules(run: Run & { pull: number; result: string }): Promise<boolean> {
  const { api, commit, pull } = run;
  const result = await readReport(run.result);
  const problem = await problemOf(result, commit, () => readPull(api.get, pull));
  // Last of all: another run may have begun since.
  const last = await lastStatus(api.get, commit);
  if (last?.state !== "pending" || last.description !== begun(run.run)) {
    console.error("Another run began after this one, or this one is done: nothing is written.");
    return false;
  }
  if (problem) {
    const why = `Run ${run.run} ${problem}`;
    await write(run, "failure", why);
    console.error(`The status of ${commit} is a failure now: ${why}`);
  } else await write(run, "success", passed(run.run, result!.digest));
  return !problem;
}

async function problemOf(
  result: RulesReport | undefined,
  commit: string,
  read: () => ReturnType<typeof readPull>,
): Promise<string | undefined> {
  if (!result) return "has no result: see its log";
  if (result.head !== commit) return "looked at another commit";
  const { length } = result.problems;
  if (length) return `found ${length} problem${length > 1 ? "s" : ""}: see its log`;
  if (digestOf(await read()) !== result.digest)
    return "is out of date: the pull request or main changed while it was checked";
  return undefined;
}

async function readReport(file: string): Promise<RulesReport | undefined> {
  try {
    const value = JSON.parse(await readFile(file, "utf8")) as Partial<RulesReport>;
    const { head, digest, problems } = value;
    return typeof head === "string" && typeof digest === "string" && Array.isArray(problems)
      ? (value as RulesReport)
      : undefined;
  } catch {
    // The job before did not come so far.
    return undefined;
  }
}

export async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      commit: { type: "string", default: "" },
      pr: { type: "string", default: "" },
      result: { type: "string", default: "" },
    },
  });
  const [command] = positionals;
  const { commit, pr, result } = values;
  const { GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_OUTPUT } = process.env;
  if (
    !/^[0-9a-f]{40}$/.test(commit) ||
    !(command === "begin" ? !pr && !result : command === "report" && /^\d+$/.test(pr) && result)
  ) {
    console.error(
      "Usage: status begin --commit <commit> | report --pr <number> --commit <commit> --result <file>",
    );
    process.exit(2);
  }
  if (!GITHUB_REPOSITORY || !GITHUB_RUN_ID) throw new Error("this is only for a workflow");
  const run: Run = {
    api: gitHubApi(GITHUB_REPOSITORY),
    commit,
    run: GITHUB_RUN_ID,
    url: `https://github.com/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`,
  };
  if (command === "report") {
    if (!(await reportRules({ ...run, pull: Number(pr), result }))) process.exit(1);
    console.log("The rules passed.");
    return;
  }
  const pull = await beginRules(run);
  if (pull === undefined) console.log("No open pull request has this commit.");
  else if (GITHUB_OUTPUT) await appendFile(GITHUB_OUTPUT, `pr=${pull}\n`);
  else console.log(pull);
}
