import assert from "node:assert/strict";
import { test } from "node:test";
import { githubReleases } from "./github.mts";
import { sha256 } from "./index.mts";

/** GitHub's answers about releases, as far as the tools ask. */
function fakeGitHub() {
  type Release = {
    id: number;
    tag_name: string;
    draft: boolean;
    body: string;
    upload_url: string;
    assets: {
      name: string;
      state: string;
      digest: string | null;
      browser_download_url: string;
    }[];
  };
  const releases: Release[] = [];
  const files = new Map<string, Uint8Array>();
  /** Of every tag, as Git has them. A draft has none yet. */
  const tags = new Map<string, string>();
  const requests: { method: string; url: URL; token: string | null }[] = [];
  let failUpload = false;
  const add = (tag: string, draft: boolean, body = ""): Release => {
    const id = 100 + requests.length + releases.length;
    const release = {
      id,
      tag_name: tag,
      draft,
      body,
      upload_url: `https://uploads.github.com/r/${id}/assets{?name,label}`,
      assets: [],
    };
    releases.push(release);
    return release;
  };
  const upload = (release: Release, name: string, bytes: Uint8Array) => {
    // A slash in the tag stays one.
    const url = `https://github.com/someone/plugins/releases/download/${release.tag_name}/${name}`;
    files.set(url, bytes);
    release.assets.push({
      name,
      state: "uploaded",
      digest: `sha256:${sha256(bytes)}`,
      browser_download_url: url,
    });
  };
  const ask = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const token = new Headers(init.headers).get("authorization");
    requests.push({ method, url, token });
    if (url.host === "github.com") return new Response(new Uint8Array(files.get(url.href)!));
    const id = Number(/\/(\d+)(?:\/assets)?$/.exec(url.pathname)?.[1]);
    const release = releases.find((item) => item.id === id);
    if (url.host === "uploads.github.com") {
      if (failUpload) return new Response("", { status: 502 });
      const bytes = new Uint8Array(await new Response(init.body).arrayBuffer());
      upload(release!, url.searchParams.get("name")!, bytes);
      return Response.json({}, { status: 201 });
    }
    if (method === "DELETE") {
      releases.splice(releases.indexOf(release!), 1);
      return new Response(null, { status: 204 });
    }
    if (method === "POST") {
      const { tag_name, draft, body, target_commitish } = JSON.parse(String(init.body));
      // For a commit whose workflows are not those of the default branch, a
      // workflow's token may not do that.
      if (target_commitish) return new Response("", { status: 403 });
      return Response.json(add(tag_name, draft, body), { status: 201 });
    }
    if (method === "PATCH") {
      Object.assign(release!, { draft: JSON.parse(String(init.body)).draft });
      if (!release!.draft && !tags.has(release!.tag_name))
        tags.set(release!.tag_name, "the default branch");
      return Response.json(release);
    }
    // What is not made here has no answer, such as one release by its tag.
    if (url.pathname !== "/repos/someone/plugins/releases")
      return new Response("", { status: 404 });
    const page = Number(url.searchParams.get("page"));
    return Response.json(releases.slice((page - 1) * 100, page * 100));
  };
  return {
    ask,
    add,
    upload,
    releases,
    tags,
    requests,
    failUpload: (fail: boolean) => (failUpload = fail),
  };
}
const HERE = {
  publisher: "phi",
  name: "someone/plugins",
  branch: "main",
  site: "https://example.com/plugins/",
  tagPrefix: "",
} as const;
const bytes = Buffer.from("a package");
const NAME = "ai.phi.a-1.0.0.athenapkg";
const TAG = "ai.phi.a-v1.0.0";

test("every page is read, without drafts and releases of something else", async () => {
  const github = fakeGitHub();
  for (let at = 0; at < 120; at++)
    github.upload(github.add(`ai.phi.p${at}-v1.0.0`, false), NAME, bytes);
  github.upload(github.add("ai.phi.draft-v1.0.0", true), NAME, bytes);
  github.upload(github.add("sdk-v1.0.0", false), "sdk.tgz", bytes);
  const releases = githubReleases(HERE, github.ask, "token");
  assert.equal((await releases.tags()).length, 120);
  const found = await releases.read("ai.phi.p119-v1.0.0");
  assert.equal(found!.name, NAME);
  assert.equal(found!.sha256, sha256(bytes));
  assert.deepEqual(Buffer.from(await found!.bytes()), bytes);
  assert.equal(await releases.read("ai.phi.draft-v1.0.0"), undefined);
  assert.equal(await releases.read("sdk-v1.0.0"), undefined);
  // The list was read once, to an empty page, and the download had no token.
  assert.deepEqual(
    github.requests.map(({ url, token }) => [url.host, token]),
    [
      ["api.github.com", "Bearer token"],
      ["api.github.com", "Bearer token"],
      ["api.github.com", "Bearer token"],
      ["github.com", null],
    ],
  );
});

test("a page that is short of what is hidden is not the last one", async () => {
  const github = fakeGitHub();
  for (let at = 0; at < 120; at++)
    github.upload(github.add(`ai.phi.p${at}-v1.0.0`, false), NAME, bytes);
  const hidden = github.releases[7]!.id;
  const ask: typeof fetch = async (url, init) => {
    const page = (await (await github.ask(url as string, init)).json()) as { id: number }[];
    return Response.json(page.filter(({ id }) => id !== hidden));
  };
  assert.equal((await githubReleases(HERE, ask).tags()).length, 119);
});

test("a release appears with its package or not at all", async () => {
  const github = fakeGitHub();
  const releases = githubReleases(HERE, github.ask, "token", "commit");
  assert.equal(await releases.read(TAG), undefined);
  github.failUpload(true);
  await assert.rejects(releases.create(TAG, NAME, bytes), /GitHub answered 502 to POST/);
  assert.deepEqual(
    github.releases.map(({ draft }) => draft),
    [true],
  );
  assert.equal(await releases.read(TAG), undefined);
  github.failUpload(false);
  await releases.create(TAG, NAME, bytes);
  // The draft from before is gone.
  assert.equal(github.releases.length, 1);
  assert.equal((await releases.read(TAG))!.sha256, sha256(bytes));
});

test("a tag may have a slash, and a release says what it was made from", async () => {
  const github = fakeGitHub();
  const releases = githubReleases(HERE, github.ask, "token", "0123abc");
  for (const [tag, content] of [
    [TAG, bytes],
    [`staging/${TAG}`, Buffer.from("of staging")],
  ] as const) {
    github.failUpload(true);
    await assert.rejects(releases.create(tag, NAME, content), /502/);
    github.failUpload(false);
    assert.equal(await releases.create(tag, NAME, content), tag);
  }
  assert.deepEqual(await releases.tags(), [TAG, `staging/${TAG}`]);
  assert.deepEqual([...github.tags.keys()], [TAG, `staging/${TAG}`]);
  assert.deepEqual(
    github.releases.map(({ body }) => body),
    ["Made from 0123abc.", "Made from 0123abc."],
  );
  const read = async (tag: string) => Buffer.from(await (await releases.read(tag))!.bytes());
  assert.deepEqual(await read(TAG), bytes);
  assert.deepEqual(await read(`staging/${TAG}`), Buffer.from("of staging"));
});

test("an error names the request and not the token", async () => {
  const releases = githubReleases(
    HERE,
    async () => new Response("token", { status: 403 }),
    "token",
  );
  await assert.rejects(releases.tags(), (error: Error) => {
    assert.match(error.message, /GitHub answered 403 to GET \/repos\/someone\/plugins\//);
    assert.doesNotMatch(error.message, /token/);
    return true;
  });
});

test("a package without a digest is not trusted", async () => {
  const github = fakeGitHub();
  const release = github.add(TAG, false);
  github.upload(release, NAME, bytes);
  release.assets[0]!.digest = null;
  await assert.rejects(githubReleases(HERE, github.ask).read(TAG), /GitHub has no digest/);
});
