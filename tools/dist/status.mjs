// Made from tools/status.mts by `pnpm build:dist`.
// tools/status.mts
import { appendFile, readFile } from "node:fs/promises";
import { parseArgs } from "node:util";

// tools/github-api.mts
var sender = (ask, token) => async (url, init = {}) => {
  const response = await ask(url, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      ...token && { authorization: `Bearer ${token}` },
      ...init.headers
    }
  });
  if (!response.ok)
    throw new Error(
      `GitHub answered ${response.status} to ${init.method ?? "GET"} ${new URL(url).pathname}`
    );
  return response;
};
function gitHubApi(repository, ask = fetch, token = process.env.GITHUB_TOKEN) {
  const send = sender(ask, token);
  const at = (path) => `https://api.github.com/repos/${repository}/${path}`;
  return {
    get: async (path) => (await send(at(path))).json(),
    post: async (path, body) => (await send(at(path), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    })).json()
  };
}
async function allPages(get, path) {
  const found = [];
  for (let page = 1; ; page++) {
    const items = await get(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    if (!Array.isArray(items)) throw new Error(`GitHub has no list at ${path}`);
    if (!items.length) return found;
    found.push(...items);
  }
}

// tools/pull.mts
import { createHash } from "node:crypto";
async function readPull(get, number) {
  const pull = await get(`pulls/${number}`);
  const { object } = await get("git/ref/heads/main");
  const { user, head, base } = pull;
  return {
    number: pull.number,
    isOpen: pull.state === "open",
    author: user ? { login: user.login, id: user.id } : { login: "", id: 0 },
    fromHere: head.repo?.id === base.repo.id,
    ...head.repo && {
      branchOwner: { login: head.repo.owner.login, id: head.repo.owner.id }
    },
    head: head.sha,
    into: base.ref,
    main: object.sha,
    labels: pull.labels.map(({ name }) => name).sort(),
    reviews: lastWords(await allPages(get, `pulls/${number}/reviews`)),
    others: (await pullsOf(get, head.sha)).filter((other) => other !== number)
  };
}
async function pullsOf(get, head) {
  const open = await allPages(get, "pulls?state=open&sort=created&direction=asc");
  const numbers = open.filter((pull) => pull.head.sha === head).map((pull) => pull.number);
  return [...new Set(numbers)].sort((a, b) => a - b);
}
function lastWords(all) {
  const last = /* @__PURE__ */ new Map();
  const isLater = (one, other) => (Date.parse(one.submitted_at ?? "") - Date.parse(other.submitted_at ?? "") || one.id - other.id) > 0;
  for (const review of all) {
    if (!review.user || !["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state))
      continue;
    const before = last.get(review.user.id);
    if (!before || isLater(review, before)) last.set(review.user.id, review);
  }
  return [...last].filter(([, { state, commit_id }]) => state !== "DISMISSED" && commit_id).map(([id, { id: review, state, commit_id }]) => ({
    id,
    review,
    approves: state === "APPROVED",
    commit: commit_id
  })).sort((a, b) => a.id - b.id);
}
function digestOf(pull) {
  const { number, isOpen, branchOwner, head, into, main: main2, labels, reviews, others } = pull;
  const said = reviews.map(({ id, review, approves, commit }) => [id, review, approves, commit]);
  return createHash("sha256").update(
    JSON.stringify([number, isOpen, branchOwner?.id, head, into, main2, labels, said, others])
  ).digest("hex");
}

// tools/status.mts
var CONTEXT = "rules";
var begun = (run) => `Run ${run} checks it`;
var passed = (run, digest) => `Run ${run} passed, state ${digest}`;
async function lastStatus(get, commit) {
  const all = await allPages(get, `commits/${commit}/statuses`);
  return all.filter(({ context }) => context === CONTEXT).sort((a, b) => b.id - a.id)[0];
}
var write = ({ api, commit, url }, state, description) => api.post(`statuses/${commit}`, { context: CONTEXT, state, description, target_url: url });
async function beginRules(run) {
  const [pull, ...others] = await pullsOf(run.api.get, run.commit);
  if (others.length) {
    const count = others.length + 1;
    await write(
      run,
      "failure",
      `Run ${run.run} found the commit in ${count} open pull requests: close all but one`
    );
    throw new Error(`more than one pull request has the commit: ${[pull, ...others].join(", ")}`);
  }
  if (pull !== void 0) await write(run, "pending", begun(run.run));
  return pull;
}
async function reportRules(run) {
  const { api, commit, pull } = run;
  const result = await readReport(run.result);
  const problem = await problemOf(result, commit, () => readPull(api.get, pull));
  const last = await lastStatus(api.get, commit);
  if (last?.state !== "pending" || last.description !== begun(run.run)) {
    console.error("Another run began after this one, or this one is done: nothing is written.");
    return false;
  }
  if (problem) {
    const why = `Run ${run.run} ${problem}`;
    await write(run, "failure", why);
    console.error(`The status of ${commit} is a failure now: ${why}`);
  } else await write(run, "success", passed(run.run, result.digest));
  return !problem;
}
async function problemOf(result, commit, read) {
  if (!result) return "has no result: see its log";
  if (result.head !== commit) return "looked at another commit";
  const { length } = result.problems;
  if (length) return `found ${length} problem${length > 1 ? "s" : ""}: see its log`;
  if (digestOf(await read()) !== result.digest)
    return "is out of date: the pull request or main changed while it was checked";
  return void 0;
}
async function readReport(file) {
  try {
    const value = JSON.parse(await readFile(file, "utf8"));
    const { head, digest, problems } = value;
    return typeof head === "string" && typeof digest === "string" && Array.isArray(problems) ? value : void 0;
  } catch {
    return void 0;
  }
}
async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      commit: { type: "string", default: "" },
      pr: { type: "string", default: "" },
      result: { type: "string", default: "" }
    }
  });
  const [command] = positionals;
  const { commit, pr, result } = values;
  const { GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_OUTPUT } = process.env;
  if (!/^[0-9a-f]{40}$/.test(commit) || !(command === "begin" ? !pr && !result : command === "report" && /^\d+$/.test(pr) && result)) {
    console.error(
      "Usage: status begin --commit <commit> | report --pr <number> --commit <commit> --result <file>"
    );
    process.exit(2);
  }
  if (!GITHUB_REPOSITORY || !GITHUB_RUN_ID) throw new Error("this is only for a workflow");
  const run = {
    api: gitHubApi(GITHUB_REPOSITORY),
    commit,
    run: GITHUB_RUN_ID,
    url: `https://github.com/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`
  };
  if (command === "report") {
    if (!await reportRules({ ...run, pull: Number(pr), result })) process.exit(1);
    console.log("The rules passed.");
    return;
  }
  const pull = await beginRules(run);
  if (pull === void 0) console.log("No open pull request has this commit.");
  else if (GITHUB_OUTPUT) await appendFile(GITHUB_OUTPUT, `pr=${pull}
`);
  else console.log(pull);
}

// tools/words.mts
var harmless = (text) => text.replace(/\r\n?|[\u0085\u2028\u2029]/g, "\n").replace(/^[^\S\n]*(?=::)/gm, "| ").replaceAll("##[", "## [");
function whyIn(error) {
  if (!(error instanceof Error)) return harmless(String(error));
  const isOurs = !/^(?:Eval|Range|Reference|Syntax|Type)Error$/.test(error.name);
  return harmless(isOurs ? error.message : error.stack ?? String(error));
}

// <stdin>
await main(process.argv.slice(2)).catch((error) => {
  console.error(whyIn(error));
  process.exit(1);
});
