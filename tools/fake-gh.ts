/**
 * Stands in for `gh` in the tests of `merge`. FAKE_GH names the file with all it knows. A
 * run of rules.yml is over at once and has passed, unless `meanwhile` says otherwise.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { answer, HERE, type FakeGitHub } from "./github-fixtures";
import { digestOf, readPull } from "./pull.mts";

export type Meanwhile =
  | "nothing"
  | "the approval is withdrawn"
  | "the approval is dismissed"
  | "it is marked"
  | "main goes on"
  | "it has a new commit"
  | "another pull request has the commit"
  | "another run passes"
  | "another run begins"
  | "the run fails"
  | "the run is cancelled"
  | "the run does not end"
  | "nobody says which run it is";

export interface GhState {
  github: FakeGitHub;
  meanwhile: Meanwhile;
  /** How often the run was asked for. */
  polls: number;
  calls: string[];
}

const RUN = 55;

/** What a run of rules.yml leaves, and what happens right after it. */
async function runRules({ github, meanwhile }: GhState, commit: string): Promise<void> {
  const say = (state: string, description: string) =>
    answer(
      github,
      "POST",
      `/statuses/${commit}`,
      JSON.stringify({ context: "rules", state, description }),
    );
  const [pull] = github.pulls;
  const digest = async () =>
    digestOf(await readPull(async (what) => answer(github, "GET", `/${what}`), pull!.number));
  const passed = async (run: number) =>
    say("success", `Run ${run} passed, state ${await digest()}`);
  say("pending", `Run ${RUN} checks it`);
  if (meanwhile === "the run fails") say("failure", `Run ${RUN} found 1 problem: see its log`);
  else if (!meanwhile.startsWith("the run ")) await passed(RUN);
  const [review] = github.reviews[pull!.number]!;
  const happens: { [what in Meanwhile]?: () => unknown } = {
    "the approval is withdrawn": () =>
      github.reviews[pull!.number]!.push({
        ...review!,
        id: 2,
        state: "CHANGES_REQUESTED",
        // Later than any that a test made, whose clock is another one.
        submitted_at: "2030-01-01T00:00:00Z",
      }),
    "the approval is dismissed": () => (review!.state = "DISMISSED"),
    "it is marked": () => pull!.labels.push({ name: "high risk" }),
    "main goes on": () => (github.main = "c".repeat(40)),
    "it has a new commit": () => (pull!.head.sha = "d".repeat(40)),
    "another pull request has the commit": () =>
      github.pulls.push({ ...pull!, number: 8, base: { ...pull!.base, repo: { id: HERE } } }),
    "another run passes": () => passed(RUN + 1),
    "another run begins": () => say("pending", `Run ${RUN + 1} checks it`),
  };
  await happens[meanwhile]?.();
}

async function main(state: GhState, args: readonly string[]): Promise<string> {
  const { github, meanwhile } = state;
  const [first, second] = args;
  const address = `repos/${github.name}`;
  if (first === "api" && args[1] === "--method" && args[2] === "GET" && args.length === 4) {
    const what = args[3]!;
    if (what === `${address}/actions/runs/${RUN}`) {
      const isDone = ++state.polls > 1 && meanwhile !== "the run does not end";
      const failed = { "the run fails": "failure", "the run is cancelled": "cancelled" };
      const conclusion = failed[meanwhile as keyof typeof failed] ?? "success";
      return JSON.stringify(
        isDone ? { status: "completed", conclusion } : { status: "in_progress", conclusion: null },
      );
    }
    const found = what.startsWith(`${address}/`)
      ? answer(github, "GET", what.slice(address.length))
      : undefined;
    if (found === undefined) throw new Error("gh: Not Found (HTTP 404)");
    return JSON.stringify(found);
  }
  if (first === "workflow" && second === "run") {
    await runRules(state, args.at(-1)!.replace("commit=", ""));
    return meanwhile === "nobody says which run it is"
      ? ""
      : `https://github.com/${github.name}/actions/runs/${RUN}`;
  }
  if (first === "pr" && second === "merge") return "";
  throw new Error(`unknown command ${args.join(" ")}`);
}

if (import.meta.main) {
  const file = process.env.FAKE_GH!;
  const state = JSON.parse(readFileSync(file, "utf8")) as GhState;
  const args = process.argv.slice(2);
  state.calls.push(args.join(" "));
  try {
    console.log(await main(state, args));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
  writeFileSync(file, JSON.stringify(state));
}
