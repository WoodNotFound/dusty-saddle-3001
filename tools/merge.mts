/**
 * Merges a pull request of the community's repository, on the computer of an admin and
 * with their own `gh`:
 *
 *   athena-plugin merge --pr <number> --commit <commit>
 *
 * A status that the rules passed can be out of date: an approval may have been withdrawn
 * since, and nothing starts the rules then. So they are started anew, and what they saw is
 * compared with what there is right before the merge. `gh` has the token: it is neither
 * asked for nor seen here.
 */
import { execFile } from "node:child_process";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import type { Get } from "./github-api.mts";
import { readRepository } from "./names.mts";
import { digestOf, readPull, type PullState } from "./pull.mts";
import { lastStatus, readPassed } from "./status.mts";
import { quoted } from "./words.mts";

const WORKFLOW = "rules.yml";

/** Throws, with nothing merged, unless the rules passed for all that there is now. */
export async function mergePull(options: {
  /** `owner/name` */
  name: string;
  pull: number;
  commit: string;
  env?: NodeJS.ProcessEnv;
  /** Between two looks at the run, in milliseconds. */
  pause?: number;
  /** How often it is looked at: ten minutes by itself. */
  tries?: number;
}): Promise<void> {
  const { name, pull, commit, env = process.env, pause = 5_000, tries = 120 } = options;
  const gh = async (...args: string[]) => {
    try {
      const { stdout, stderr } = await promisify(execFile)("gh", args, {
        env: { ...env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1" },
        maxBuffer: 64 * 1024 * 1024,
      });
      return { stdout, stderr };
    } catch (error) {
      const { code, stderr = "" } = error as { code?: unknown; stderr?: string };
      if (code === "ENOENT") throw new Error("gh is needed to merge, and signed in");
      // Not the error itself.
      throw new Error(`gh ${args.slice(0, 2).join(" ")} did not work:\n${quoted(stderr)}`);
    }
  };
  const get: Get = async (what) =>
    JSON.parse((await gh("api", "--method", "GET", `repos/${name}/${what}`)).stdout);

  refuse(await readPull(get, pull), commit);
  const start = ["workflow", "run", WORKFLOW, "--repo", name, "--ref", "main"];
  const started = await gh(...start, "-f", `commit=${commit}`);
  const said = started.stdout + started.stderr;
  const run = /\/actions\/runs\/(\d+)/.exec(said)?.[1];
  if (!run) throw new Error("gh does not say which run it started: this needs a newer gh");
  const url = `https://github.com/${name}/actions/runs/${run}`;
  console.log(`The rules are checked once more: ${url}`);
  await finished(get, run, url, { pause, tries });

  const status = await lastStatus(get, commit);
  const passed = status && readPassed(status);
  if (!passed) throw new Error(`the rules did not say that it passed: ${url}`);
  if (passed.run !== run)
    throw new Error(`another run wrote the status since, ${passed.run}: start this again`);
  // Last of all, so that as little as possible can happen in between.
  const now = await readPull(get, pull);
  refuse(now, commit);
  if (digestOf(now) !== passed.digest)
    throw new Error(
      "the pull request, its approvals or main changed since the rules passed: start this again",
    );
  const merge = ["pr", "merge", String(pull), "--repo", name, "--merge", "--admin"];
  // Not the title of the pull request: nobody looked at it, and with [skip ci] in it nothing
  // of what is merged would be published.
  const message = ["--subject", `Merge pull request #${pull}`, "--body", ""];
  await gh(...merge, ...message, "--match-head-commit", commit);
}

function refuse({ isOpen, into, head }: PullState, commit: string): void {
  if (!isOpen) throw new Error("the pull request is not open");
  if (into !== "main") throw new Error("the pull request is not for main");
  if (head !== commit) throw new Error(`the pull request has another commit by now: ${head}`);
}

async function finished(
  get: Get,
  run: string,
  url: string,
  { pause, tries }: { pause: number; tries: number },
): Promise<void> {
  for (let left = tries; left > 0; left--) {
    const { status, conclusion } = (await get(`actions/runs/${run}`)) as {
      status: string;
      conclusion: string | null;
    };
    if (status === "completed") {
      if (conclusion !== "success")
        throw new Error(`the rules did not pass (${conclusion}): ${url}`);
      return;
    }
    await sleep(pause);
  }
  throw new Error(`the rules did not end in time: ${url}`);
}

export async function main(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      root: { type: "string", default: "." },
      pr: { type: "string", default: "" },
      commit: { type: "string", default: "" },
    },
  });
  const { pr, commit } = values;
  if (!/^[1-9]\d*$/.test(pr) || !/^[0-9a-f]{40}$/.test(commit)) {
    console.error("Usage: merge --pr <number> --commit <the commit that was reviewed>");
    process.exit(2);
  }
  const { publisher, name } = await readRepository(path.resolve(values.root), "main");
  if (publisher !== "community") throw new Error("this is for the community's repository");
  await mergePull({ name, pull: Number(pr), commit });
  console.log(`Merged #${pr}.`);
}
