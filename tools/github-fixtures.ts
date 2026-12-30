/** What GitHub answers of pull requests, their reviews and statuses, for the tests of the rules. */

export interface FakeReview {
  id: number;
  user: { login: string; id: number } | null;
  state: string;
  commit_id: string | null;
  submitted_at?: string;
}

export interface FakePull {
  number: number;
  state: string;
  user: { login: string; id: number } | null;
  /** The repository is its author's own when no other owner is said. */
  head: { sha: string; repo: { id: number; owner?: { login: string; id: number } } | null };
  base: { ref: string; sha: string; repo: { id: number } };
  labels: { name: string }[];
}

export interface FakeStatus {
  id: number;
  context: string;
  state: string;
  description: string;
}

export interface FakeGitHub {
  name: string;
  main: string;
  pulls: FakePull[];
  reviews: Record<number, FakeReview[]>;
  /** Of each commit, the oldest first. */
  statuses: Record<string, FakeStatus[]>;
  releases: object[];
  /** What is at other addresses, in base64. */
  web: Record<string, string>;
  /** Everything that was asked, as method and address. */
  asked: string[];
}

/** The id of our repository. That of a fork is another one. */
export const HERE = 1;
export const FORK = 2;

export const emptyGitHub = (name: string, main: string): FakeGitHub => ({
  name,
  main,
  pulls: [],
  reviews: {},
  statuses: {},
  releases: [],
  web: {},
  asked: [],
});

let time = Date.UTC(2026, 0, 1);
/** Each is a second after the one before. */
export const now = () => new Date((time += 1000)).toISOString();

/** Undefined when there is nothing at the path, which begins after the name of the repository. */
export function answer(
  github: FakeGitHub,
  method: string,
  path: string,
  body?: string,
): unknown | undefined {
  const { pathname, searchParams } = new URL(path, "https://api.github.com/");
  const page = <T>(items: T[]): T[] => {
    const size = Number(searchParams.get("per_page") ?? 30);
    const start = (Number(searchParams.get("page") ?? 1) - 1) * size;
    return items.slice(start, start + size);
  };
  const [, what = "", which = "", more = ""] =
    /^\/([a-z]+)(?:\/([^/]+))?(?:\/(.+))?$/.exec(pathname) ?? [];
  if (method === "POST" && what === "statuses") {
    const all = (github.statuses[which] ??= []);
    all.push({ id: all.length + 1, ...JSON.parse(body!) });
    return all.at(-1);
  }
  if (method !== "GET") return undefined;
  if (pathname === "/git/ref/heads/main") return { object: { sha: github.main } };
  if (pathname === "/releases") return page(github.releases);
  if (what === "commits" && more === "statuses")
    return page([...(github.statuses[which] ?? [])].reverse());
  if (what !== "pulls") return undefined;
  if (!which) return page(github.pulls.filter(({ state }) => state === "open"));
  if (more === "reviews") return page(github.reviews[Number(which)] ?? []);
  const pull = github.pulls.find(({ number }) => number === Number(which));
  const { repo } = pull?.head ?? {};
  return repo
    ? {
        ...pull,
        head: { ...pull!.head, repo: { owner: pull!.user ?? { login: "", id: 0 }, ...repo } },
      }
    : pull;
}

/** Answers for the repository and for `web`. Whatever else is asked for is an error. */
export const fetchOf =
  (github: FakeGitHub): typeof fetch =>
  async (url, { method = "GET", body } = {}) => {
    github.asked.push(`${method} ${String(url)}`);
    const file = github.web[String(url)];
    if (method === "GET" && file !== undefined) return new Response(Buffer.from(file, "base64"));
    const start = `https://api.github.com/repos/${github.name}/`;
    if (!String(url).startsWith(start)) throw new Error(`nobody may ask for ${String(url)}`);
    const found = answer(github, method, String(url).slice(start.length), body as string);
    return Response.json(found ?? { message: "Not Found" }, { status: found ? 200 : 404 });
  };
