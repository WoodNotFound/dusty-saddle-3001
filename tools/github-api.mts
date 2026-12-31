/** Asks GitHub. A token is only needed to write, and is never said. */

/** Reads what is at a path below the repository. */
export type Get = (path: string) => Promise<unknown>;

export interface GitHubApi {
  get: Get;
  post(path: string, body: object): Promise<unknown>;
}

/** Any other answer than a good one throws, with the method and the path. */
export const sender =
  (ask: typeof fetch, token: string | undefined) =>
  async (url: string, init: RequestInit = {}): Promise<Response> => {
    const response = await ask(url, {
      ...init,
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        ...(token && { authorization: `Bearer ${token}` }),
        ...init.headers,
      },
    });
    if (!response.ok)
      throw new Error(
        `GitHub answered ${response.status} to ${init.method ?? "GET"} ${new URL(url).pathname}`,
      );
    return response;
  };

/** `repository` is `owner/name`. */
export function gitHubApi(
  repository: string,
  ask: typeof fetch = fetch,
  token: string | undefined = process.env.GITHUB_TOKEN,
): GitHubApi {
  const send = sender(ask, token);
  const at = (path: string) => `https://api.github.com/repos/${repository}/${path}`;
  return {
    get: async (path) => (await send(at(path))).json(),
    post: async (path, body) =>
      (
        await send(at(path), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      ).json(),
  };
}

/** The whole of a list. It ends with an empty page: one before may be short of what is hidden. */
export async function allPages<T>(get: Get, path: string): Promise<T[]> {
  const found: T[] = [];
  for (let page = 1; ; page++) {
    const items = await get(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    if (!Array.isArray(items)) throw new Error(`GitHub has no list at ${path}`);
    if (!items.length) return found;
    found.push(...items);
  }
}
