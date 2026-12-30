/** The community's repository with a main and pull requests, for the tests of the rules. */
import { execFileSync } from "node:child_process";
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { TestContext } from "node:test";
import { pluginKind } from "@phi-ai/athena-plugin-sdk/athena-plugin";
import {
  commit,
  git,
  manifestOf,
  packageOf,
  testKeys,
  workspace,
  writePlugin,
  type Files,
} from "./fixtures";
import { buildIndex, readPackage } from "./index.mts";
import type { Published } from "./published.mts";
import { NO_DEPENDENCIES } from "./registry-fixtures";
import { FROM_OURS, MAIN, NAME, SITES } from "./release-fixtures";
import { checkRules, type PullRequest } from "./rules.mts";

const ROOT = path.resolve(import.meta.dirname, "..");

export const WE = { login: "we", id: 1 };
export const ADA = { login: "Ada", id: 11 };
export const BOB = { login: "bob", id: 12 };
export const EVE = { login: "eve", id: 13 };
export type Someone = typeof ADA;

export const owners = (...people: Someone[]) => JSON.stringify({ owners: people });

/** Our own list: a plugin "Gmail" with an icon of its own. */
export const OUR_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path d="M1 1h2v2H1z"/></svg>';
export const official = buildIndex({
  packages: [
    {
      url: "https://example.com/gmail",
      bytes: packageOf(
        "ai.phi.gmail",
        "1.0.0",
        { "icon.svg": OUR_ICON },
        { meta: { name: { en: "Gmail", zh_CN: "谷歌邮箱" }, summary: { en: "Mail." } } },
      ),
    },
  ],
  repository: MAIN,
  blocked: [],
  order: [],
  serial: 1,
  publishedAt: "2026-01-01T00:00:00.000Z",
}).index;

/** One line of `git ls-tree`: what a tree has in it. */
export interface TreeEntry {
  mode: string;
  sha: string;
  name: string;
}

/**
 * A commit after `head` whose folder `folder` has this in it, made by hand: so it can hold
 * what no checkout makes. An entry of the same name is replaced.
 */
export function commitByHand(
  root: string,
  head: string,
  folder: string,
  ...entries: TreeEntry[]
): string {
  const mktree = (own: readonly TreeEntry[]) =>
    execFileSync("git", ["-C", root, "mktree"], {
      input: own
        .map(({ mode, sha, name }) => `${mode} ${isTree(mode) ? "tree" : "blob"} ${sha}\t${name}\n`)
        .join(""),
      encoding: "utf8",
    }).trim();
  const build = (tree: string | undefined, [name, ...below]: readonly string[]): string => {
    const own: TreeEntry[] = tree
      ? git(root, "ls-tree", tree)
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const [about = "", file = ""] = line.split("\t");
            const [mode = "", , sha = ""] = about.split(" ");
            return { mode, sha, name: file };
          })
      : [];
    const more =
      name === undefined
        ? entries
        : [{ mode: "040000", sha: build(own.find((one) => one.name === name)?.sha, below), name }];
    return mktree([
      ...own.filter((one) => !more.some((other) => other.name === one.name)),
      ...more,
    ]);
  };
  const tree = build(git(root, "rev-parse", `${head}^{tree}`), folder ? folder.split("/") : []);
  return git(root, "commit-tree", tree, "-p", head, "-m", "By hand");
}
const isTree = (mode: string) => mode === "040000";
/** The tree of a folder with nothing in it, which git never makes itself. */
export const emptyTree = (root: string): string =>
  execFileSync("git", ["-C", root, "mktree"], { input: "", encoding: "utf8" }).trim();

export async function setupRules(t: TestContext) {
  const root = await workspace(t);
  const { publicKeys, privateKeys } = testKeys();
  const write = async (files: Files) => {
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(root, name);
      if (content === undefined) {
        await rm(file, { recursive: true });
        continue;
      }
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content);
    }
  };
  /** A plugin as its author would write it: `ada/notes`. */
  const add = (name: string, version = "1.0.0", files: Files = {}, more: object = {}) =>
    writePlugin(
      root,
      `plugins/${name}`,
      manifestOf(`community.${name.replace("/", ".")}`, version, more),
      {
        ...NO_DEPENDENCIES,
        ...files,
      },
    );
  await write({
    "repository.json": JSON.stringify({
      publisher: "community",
      name: NAME,
      branches: { main: SITES.main },
      ...FROM_OURS,
    }),
    "keys.json": JSON.stringify({ main: publicKeys }),
    "blocked.json": "[]",
    "approved-packages.json": "[]",
    "maintainers.json": JSON.stringify([WE]),
    "README.md": "# Plugins\n",
    "pnpm-workspace.yaml": "allowBuilds:\n  esbuild: false\n",
    "plugins/ada/owners.json": owners(ADA),
    "plugins/bob/owners.json": owners(BOB),
  });
  await cp(path.join(ROOT, "tools/dist"), path.join(root, "release"), { recursive: true });
  await cp(path.join(ROOT, "templates"), path.join(root, "templates"), {
    recursive: true,
    filter: (file) => !file.includes("node_modules"),
  });
  await add("ada/notes");
  await add("bob/clock");
  git(root, "init", "--quiet", "--initial-branch", "main");
  commit(root);

  const main = () => git(root, "rev-parse", "main");
  /** Commits a change of `from` to a branch of its own, and leaves main as it was. */
  const change = async (work: () => Promise<unknown>, from = "main"): Promise<string> => {
    git(root, "checkout", "--quiet", "--detach", from);
    await work();
    const made = commit(root);
    git(root, "checkout", "--quiet", "--force", "main");
    return made;
  };
  const onMain = async (work: () => Promise<unknown>): Promise<string> => {
    await work();
    return commit(root);
  };
  /** Merges main into a branch, as its author would to keep up. */
  const follow = (head: string) =>
    change(async () => git(root, "merge", "--quiet", "--no-edit", "main"), head);
  /** As if these versions had been released from `commit`. */
  const released = (
    ...items: { name: string; version: string; commit?: string; more?: object }[]
  ): Published => {
    const plugins = items.map(({ name, version, commit: from = main(), more = {} }) => {
      const id = `community.${name.replace("/", ".")}`;
      const bytes = packageOf(id, version, {}, more);
      const { manifest } = readPackage({ url: id, bytes });
      const tree = git(root, "rev-parse", `${from}:plugins/${name}`);
      return { id, version, manifest, sha256: "", source: { tree, kind: pluginKind(manifest) } };
    });
    const versions = new Map<string, string[]>();
    for (const { id, version } of plugins) versions.set(id, [...(versions.get(id) ?? []), version]);
    return { versions, plugins };
  };
  /** An approval of `head` or another commit, by one of us when it is WE or told so. */
  const by = (
    person: Someone,
    commit: string,
    more: Partial<PullRequest["reviews"][number]> = {},
  ) => ({
    id: person.id,
    byUs: person.id === WE.id,
    approves: true,
    commit,
    ...more,
  });
  const check = (
    head: string,
    author: Someone,
    more: Partial<PullRequest> & {
      published?: Published;
      download?: (url: string) => Promise<Uint8Array>;
      withoutOfficial?: boolean;
    } = {},
  ) => {
    const { published = released(), download, withoutOfficial, ...pull } = more;
    return checkRules({
      repository: root,
      pull: {
        number: 7,
        author,
        byUs: false,
        branchOwner: author,
        head,
        base: main(),
        labels: [],
        reviews: [],
        ...pull,
      },
      published,
      official: withoutOfficial ? undefined : official,
      download: download ?? (() => Promise.reject(new Error("nobody may download"))),
    });
  };
  return {
    root,
    write,
    add,
    main,
    change,
    onMain,
    follow,
    released,
    by,
    check,
    publicKeys,
    privateKeys,
  };
}
export type Rules = Awaited<ReturnType<typeof setupRules>>;
