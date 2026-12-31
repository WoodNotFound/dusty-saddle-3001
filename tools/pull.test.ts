import assert from "node:assert/strict";
import { test } from "node:test";
import { gitHubApi } from "./github-api.mts";
import { emptyGitHub, fetchOf, FORK, HERE, now, type FakeGitHub } from "./github-fixtures";
import { digestOf, readPull } from "./pull.mts";

const [MAIN, HEAD, OLD] = ["a", "b", "c"].map((letter) => letter.repeat(40)) as [
  string,
  string,
  string,
];
const ADA = { login: "ada", id: 11 };
const BOB = { login: "bob", id: 12 };

function setup() {
  const github = emptyGitHub("someone/plugins", MAIN);
  const add = (number: number, more: Partial<FakeGitHub["pulls"][number]> = {}) =>
    github.pulls.push({
      number,
      state: "open",
      user: ADA,
      head: { sha: HEAD, repo: { id: FORK } },
      // What GitHub calls the base stays as it was.
      base: { ref: "main", sha: OLD, repo: { id: HERE } },
      labels: [],
      ...more,
    });
  add(7);
  let id = 100;
  const review = (user: typeof ADA | null, state: string, commit: string | null = HEAD) => {
    const one = { id: id++, user, state, commit_id: commit, submitted_at: now() };
    (github.reviews[7] ??= []).push(one);
    return one;
  };
  const read = () => readPull(gitHubApi(github.name, fetchOf(github), undefined).get, 7);
  return { github, add, review, read, digest: async () => digestOf(await read()) };
}

test("a pull request is read with the main of now", async () => {
  const { read, github } = setup();
  github.pulls[0]!.labels = [{ name: "tool" }, { name: "high risk" }];
  assert.deepEqual(await read(), {
    number: 7,
    isOpen: true,
    author: ADA,
    fromHere: false,
    branchOwner: ADA,
    head: HEAD,
    into: "main",
    main: MAIN,
    labels: ["high risk", "tool"],
    reviews: [],
    others: [],
  });
  github.pulls[0]!.head.repo = { id: HERE };
  assert.equal((await read()).fromHere, true);
  // The fork is gone, or its owner.
  github.pulls[0]!.head.repo = null;
  assert.equal((await read()).fromHere, false);
  github.pulls[0]!.user = null;
  assert.equal((await read()).author.id, 0);
});

test("the newest review of each person counts that approves or refuses", async () => {
  const { read, review, github } = setup();
  const of = async () =>
    (await read()).reviews.map(({ id, approves, commit }) => [id, approves, commit]);
  const first = review(ADA, "APPROVED", OLD);
  review(BOB, "COMMENTED");
  review(null, "APPROVED");
  assert.deepEqual(await of(), [[ADA.id, true, OLD]]);
  // Not sent yet, which only whoever writes it sees.
  delete (review(ADA, "PENDING") as Partial<typeof first>).submitted_at;
  review(ADA, "COMMENTED");
  assert.deepEqual(await of(), [[ADA.id, true, OLD]]);
  const refused = review(ADA, "CHANGES_REQUESTED");
  assert.deepEqual(await of(), [[ADA.id, false, HEAD]]);
  // Whoever dismisses the last word of a person does not bring back the one before.
  refused.state = "DISMISSED";
  assert.deepEqual(await of(), []);
  review(ADA, "APPROVED");
  review(BOB, "APPROVED", null);
  assert.deepEqual(await of(), [[ADA.id, true, HEAD]]);
  // Whatever their order in the answer.
  github.reviews[7]!.reverse();
  assert.deepEqual(await of(), [[ADA.id, true, HEAD]]);
});

test("every page is read, of the reviews and of the pull requests", async () => {
  const { read, review, add } = setup();
  for (let i = 0; i < 250; i++) review(BOB, "COMMENTED");
  review(ADA, "CHANGES_REQUESTED");
  for (let i = 0; i < 250; i++) add(100 + i, { head: { sha: OLD, repo: { id: FORK } } });
  add(900);
  const pull = await read();
  assert.deepEqual(
    pull.reviews.map(({ id }) => id),
    [ADA.id],
  );
  assert.deepEqual(pull.others, [900]);
});

test("the digest changes with all that the rules go by, and with nothing else", async () => {
  const s = setup();
  s.review(ADA, "APPROVED");
  const seen = new Set([await s.digest()]);
  assert.match([...seen][0]!, /^[0-9a-f]{64}$/);
  const isNew = async (what: string) => {
    const digest = await s.digest();
    assert.ok(!seen.has(digest), what);
    seen.add(digest);
  };
  const [pull] = s.github.pulls as [FakeGitHub["pulls"][number]];
  // The same words on the same commit, and still another review.
  s.review(ADA, "APPROVED");
  await isNew("another review");
  s.review(BOB, "CHANGES_REQUESTED");
  await isNew("a refusal");
  s.github.reviews[7]!.at(-1)!.state = "DISMISSED";
  s.review(BOB, "APPROVED", OLD);
  await isNew("an approval of another commit");
  pull.labels = [{ name: "high risk" }];
  await isNew("a label");
  s.github.main = OLD;
  await isNew("main");
  s.add(8);
  await isNew("another pull request with the commit");
  pull.head.repo = { id: FORK, owner: BOB };
  await isNew("the owner of the fork");
  pull.head.sha = OLD;
  await isNew("the head");
  pull.base.ref = "other";
  await isNew("the branch it goes into");
  pull.state = "closed";
  await isNew("closed");

  pull.base.sha = MAIN;
  s.review(ADA, "COMMENTED");
  s.add(9, { head: { sha: MAIN, repo: { id: FORK } } });
  assert.ok(seen.has(await s.digest()));
  pull.labels = [{ name: "b" }, { name: "a" }];
  const one = await s.digest();
  pull.labels.reverse();
  assert.equal(await s.digest(), one);
});

test("an answer that is none stops it", async () => {
  const { github, read } = setup();
  github.pulls = [];
  await assert.rejects(read(), /GitHub answered 404 to GET .*\/pulls\/7/);
});
