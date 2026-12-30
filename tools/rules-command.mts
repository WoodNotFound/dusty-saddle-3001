/**
 * Checks a pull request of the community's repository:
 *
 *   athena-plugin rules --pr <number> --commit <commit> [--result <file>]
 *
 * It is started in a checkout of main as it is now, which has the tools and says who we
 * are. The rest comes from GitHub, and into git without a checkout. Only this commit is
 * checked: it ends with 1 when the pull request has another one by now. rules.yml hands
 * the file on to status.mts, which says it to GitHub.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import type { StoreIndex } from "@phi-ai/athena-plugin-sdk/store-index";
import { changesBetween } from "./changes.mts";
import { git, gitFiles, readBlobs, treeOf } from "./git-files.mts";
import { gitHubApi } from "./github-api.mts";
import { githubReleases } from "./github.mts";
import { identityIn } from "./index.mts";
import { readRepository, type Repository } from "./names.mts";
import { readOfficial } from "./official.mts";
import { parseMaintainers, type Person } from "./people.mts";
import { readPublished, type Published } from "./published.mts";
import { digestOf, readPull, type PullState } from "./pull.mts";
import { checkRules, copyLists, type PullRequest, type RulesResult } from "./rules.mts";
import { versionProblems } from "./static-check.mts";
import type { RulesReport } from "./status.mts";
import { textIn } from "./text-in.mts";
import { harmless, shown } from "./words.mts";

/** Who of these people is one of us. Whoever may write to the repository is not, by that alone. */
export function pullRequestOf(state: PullState, maintainers: readonly Person[]): PullRequest {
  const isOneOfUs = (id: number) => maintainers.some((one) => one.id === id);
  const { number, author, fromHere, branchOwner, head, main, labels, reviews } = state;
  return {
    number,
    author,
    byUs: fromHere && isOneOfUs(author.id),
    branchOwner,
    head,
    base: main,
    labels,
    reviews: reviews.map(({ id, approves, commit }) => ({
      id,
      byUs: isOneOfUs(id),
      approves,
      commit,
    })),
  };
}

/** Why the pull request is not one to be checked now. */
function stateProblems(state: PullState, commit: string, here: string): string[] {
  const problems: string[] = [];
  if (!state.isOpen) problems.push("it is not open");
  if (state.head !== commit) problems.push(`it has another commit by now: ${state.head}`);
  if (state.into !== "main") problems.push("it is not for main");
  if (state.others.length)
    problems.push(
      `other open pull requests have the same commit, and one status is for all of them: ` +
        state.others.map((number) => `#${number}`).join(", "),
    );
  if (state.main !== here)
    problems.push("main has gone on since it was checked out: start this again");
  return problems;
}

async function check(
  root: string,
  repository: Extract<Repository, { publisher: "community" }>,
  state: PullState,
): Promise<RulesResult> {
  const { head } = state;
  const here = (await git(root, ["rev-parse", "HEAD"])).toString().trim();
  const problems = stateProblems(state, head, here);
  if (problems.length) return { head, problems, notes: [] };
  const maintainers = parseMaintainers(await readFile(path.join(root, "maintainers.json"), "utf8"));
  const pull = pullRequestOf(state, maintainers);
  await fetchCommit(root, repository.name, head);
  for (const commit of new Set(pull.reviews.map((review) => review.commit)))
    // One that is gone approves nothing, which `checkRules` says.
    await fetchCommit(root, repository.name, commit).catch(() => {});

  const { plugins, others } = await changesBetween(root, state.main, head);
  const sources: { id: string; version: string }[] = [];
  let hasPlugin = false;
  for (const plugin of plugins) {
    if (!(await treeOf(root, head, plugin))) continue;
    hasPlugin = true;
    try {
      const text = await textIn(root, head, `${plugin}/athena-plugin.json`);
      sources.push(identityIn(plugin, text ?? ""));
    } catch {
      // Said by `checkRules`.
    }
  }
  const releases = githubReleases(repository);
  const publishedAs = (lists: string, all: typeof sources) =>
    readPublished(lists, repository, releases, path.join(root, ".cache", "releases"), all);
  const published = await publishedAs(root, sources);
  let official: StoreIndex | undefined;
  const why: string[] = [];
  // Blocking a plugin has to go on when our own lists do not.
  if (hasPlugin)
    official = await readOfficial(repository.official).catch((error: Error) => {
      why.push(error.message);
      return undefined;
    });
  const result = await checkRules({ repository: root, pull, published, official });
  // Lists that cannot be read are said by then.
  const signers = ["keys.json", "approved-packages.json"];
  if (!result.problems.length && signers.some((name) => others.includes(name)))
    result.problems.push(...(await signerProblems(root, head, publishedAs)));
  return { ...result, notes: [...result.notes, ...why] };
}

/**
 * What `check` says of a version that is still here once the lists of `head` say whose
 * signature counts. sign.mts would stop at it, and with it every release.
 */
async function signerProblems(
  root: string,
  head: string,
  publishedAs: (lists: string, all: { id: string; version: string }[]) => Promise<Published>,
): Promise<string[]> {
  const work = await mkdtemp(path.join(tmpdir(), "rules-"));
  try {
    const lists = path.join(work, "head");
    await copyLists(root, head, lists);
    const files = (await gitFiles(root, head)).filter(({ path: file }) =>
      /^plugins\/[^/]+\/[^/]+\/athena-plugin\.json$/.test(file),
    );
    const texts = await readBlobs(root, files);
    const all = files.map((file, at) =>
      identityIn(path.posix.dirname(file.path), texts[at]!.toString()),
    );
    const after = await publishedAs(lists, all);
    return all.flatMap(({ id, version }, at) =>
      after.unapproved?.some((item) => item.id === id && item.version === version)
        ? versionProblems({ id, version, sha256: "" }, after).map(
            (problem) => `${shown(path.posix.dirname(files[at]!.path))}: ${problem}`,
          )
        : [],
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** With all that came before it. Without the settings of anybody, or their password. */
async function fetchCommit(root: string, name: string, commit: string): Promise<void> {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`${commit} is no commit`);
  const settings = ["credential.helper=", "core.askPass=true", "fetch.fsckObjects=true"];
  const options = ["--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head"];
  await git(root, [
    ...settings.flatMap((setting) => ["-c", setting]),
    "fetch",
    ...options,
    `https://github.com/${name}.git`,
    commit,
  ]);
}

export async function main(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      root: { type: "string", default: "." },
      pr: { type: "string", default: "" },
      commit: { type: "string", default: "" },
      result: { type: "string" },
    },
  });
  const { pr, commit, result: file } = values;
  if (!/^[1-9]\d*$/.test(pr) || !/^[0-9a-f]{40}$/.test(commit)) {
    console.error("Usage: rules --pr <number> --commit <commit> [--result <file>]");
    process.exit(2);
  }
  const root = path.resolve(values.root);
  const repository = await readRepository(root, "main");
  if (repository.publisher !== "community")
    throw new Error("the rules are for the community's repository");
  const report: RulesReport = { head: commit, digest: "", problems: [], notes: [] };
  try {
    const state = await readPull(gitHubApi(repository.name).get, Number(pr));
    report.digest = digestOf(state);
    const found =
      state.head === commit
        ? await check(root, repository, state)
        : { problems: stateProblems(state, commit, state.main), notes: [] };
    report.problems = found.problems;
    report.notes = found.notes;
  } catch (error) {
    report.problems.push(`it could not be checked: ${(error as Error).message}`);
  }
  if (file) await writeFile(file, `${JSON.stringify(report, null, 2)}\n`);
  for (const note of report.notes) console.log(harmless(`Note: ${note}`));
  for (const problem of report.problems) console.error(harmless(problem));
  if (report.problems.length) process.exit(1);
  console.log("The rules have nothing against it.");
}
