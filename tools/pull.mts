/**
 * What GitHub says of a pull request that the rules go by, and the digest of all that. The
 * rules, the status they are written into and `merge` compare it, and all of them have it
 * from here: so none of them can miss what another one saw.
 */
import { createHash } from "node:crypto";
import { allPages, type Get } from "./github-api.mts";
import type { Person } from "./people.mts";

export interface PullState {
  number: number;
  isOpen: boolean;
  author: Person;
  /** Its branch is in our repository. Into a fork its owner can push, whoever asked for the pull. */
  fromHere: boolean;
  /** Whose repository its branch is in: they can add commits. None when it is gone. */
  branchOwner?: Person;
  /** The newest commit. */
  head: string;
  /** The branch it is for. */
  into: string;
  /** The head of main now. What GitHub calls the base stays as it was when it was opened. */
  main: string;
  labels: string[];
  /** The last word of each person who approved it or asked for changes, by the person's number. */
  reviews: Review[];
  /** Other open pull requests with the same head: a status is of the commit, and so of all. */
  others: number[];
}

export interface Review {
  /** Of the person. */
  id: number;
  /** Of the review itself. */
  review: number;
  approves: boolean;
  /** The commit it was given for. */
  commit: string;
}

interface RawPull {
  number: number;
  state: string;
  user: Person | null;
  head: { sha: string; repo: { id: number; owner: Person } | null };
  base: { ref: string; repo: { id: number } };
  labels: { name: string }[];
}

interface RawReview {
  id: number;
  user: Person | null;
  state: string;
  commit_id: string | null;
  submitted_at?: string;
}

export async function readPull(get: Get, number: number): Promise<PullState> {
  const pull = (await get(`pulls/${number}`)) as RawPull;
  const { object } = (await get("git/ref/heads/main")) as { object: { sha: string } };
  const { user, head, base } = pull;
  return {
    number: pull.number,
    isOpen: pull.state === "open",
    author: user ? { login: user.login, id: user.id } : { login: "", id: 0 },
    fromHere: head.repo?.id === base.repo.id,
    ...(head.repo && {
      branchOwner: { login: head.repo.owner.login, id: head.repo.owner.id },
    }),
    head: head.sha,
    into: base.ref,
    main: object.sha,
    labels: pull.labels.map(({ name }) => name).sort(),
    reviews: lastWords(await allPages<RawReview>(get, `pulls/${number}/reviews`)),
    others: (await pullsOf(get, head.sha)).filter((other) => other !== number),
  };
}

/** The open pull requests with this head. */
export async function pullsOf(get: Get, head: string): Promise<number[]> {
  const open = await allPages<RawPull>(get, "pulls?state=open&sort=created&direction=asc");
  const numbers = open.filter((pull) => pull.head.sha === head).map((pull) => pull.number);
  return [...new Set(numbers)].sort((a, b) => a - b);
}

/**
 * A comment says neither yes nor no. A review that was dismissed counts for nothing, and
 * what the same person said before it does not come back.
 */
function lastWords(all: readonly RawReview[]): Review[] {
  const last = new Map<number, RawReview>();
  const isLater = (one: RawReview, other: RawReview) =>
    (Date.parse(one.submitted_at ?? "") - Date.parse(other.submitted_at ?? "") ||
      one.id - other.id) > 0;
  for (const review of all) {
    if (!review.user || !["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state))
      continue;
    const before = last.get(review.user.id);
    if (!before || isLater(review, before)) last.set(review.user.id, review);
  }
  return [...last]
    .filter(([, { state, commit_id }]) => state !== "DISMISSED" && commit_id)
    .map(([id, { id: review, state, commit_id }]) => ({
      id,
      review,
      approves: state === "APPROVED",
      commit: commit_id!,
    }))
    .sort((a, b) => a.id - b.id);
}

export function digestOf(pull: PullState): string {
  const { number, isOpen, branchOwner, head, into, main, labels, reviews, others } = pull;
  const said = reviews.map(({ id, review, approves, commit }) => [id, review, approves, commit]);
  return createHash("sha256")
    .update(
      JSON.stringify([number, isOpen, branchOwner?.id, head, into, main, labels, said, others]),
    )
    .digest("hex");
}
