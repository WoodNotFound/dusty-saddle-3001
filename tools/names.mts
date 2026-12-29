/** What a published package is called, and where it is. */
import { readFile } from "node:fs/promises";
import path from "node:path";

/** The branches that are published. Each has a list, tags and keys of its own. */
export const BRANCHES = ["staging", "main"] as const;
export type Branch = (typeof BRANCHES)[number];

/** `repository.json`: the only place that says where all this is published. */
export interface Repository {
  /** `owner/name` on GitHub. */
  name: string;
  branch: Branch;
  /** Of this branch; ends in "/". The list is at `v1/index.json` below it. */
  site: string;
  /** "" for main, "staging/" for staging. */
  tagPrefix: string;
}

export const isBranch = (value: unknown): value is Branch =>
  (BRANCHES as readonly unknown[]).includes(value);

export const otherBranch = (branch: Branch): Branch => (branch === "main" ? "staging" : "main");

/** The part of the one site that is this branch's: the root is for main. */
export const folderOf = (branch: Branch) => (branch === "main" ? "" : `${branch}/`);

/** Reads what is said of both branches, so that a mistake shows on either. */
export async function readRepository(root: string, branch: Branch): Promise<Repository> {
  const { name, branches } = JSON.parse(
    await readFile(path.join(root, "repository.json"), "utf8"),
  ) as {
    name?: string;
    branches?: Partial<Record<Branch, Partial<Pick<Repository, "site" | "tagPrefix">>>>;
  };
  if (!name || !/^[\w.-]+\/[\w.-]+$/.test(name))
    throw new Error("repository.json needs a name, as owner/name");
  const read = (of: Branch): Repository => {
    const { site, tagPrefix } = branches?.[of] ?? {};
    if (!site || !/^https:\/\/.+\/$/.test(site))
      throw new Error(`repository.json needs a site for ${of}, from https:// to a last /`);
    if (tagPrefix === undefined || !/^(?:[a-z0-9-]+\/)?$/.test(tagPrefix))
      throw new Error(`repository.json needs a tagPrefix for ${of}, which is "" or ends in /`);
    return { name, branch: of, site, tagPrefix };
  };
  const [staging, main] = [read("staging"), read("main")];
  // `publish place` goes by the folder, and everybody else by the address.
  if (staging.site !== main.site + folderOf("staging"))
    throw new Error(`repository.json needs the site of staging at ${main.site}staging/`);
  if (staging.tagPrefix === main.tagPrefix)
    throw new Error("repository.json needs another tagPrefix for each branch");
  return branch === "main" ? main : staging;
}

/** `--branch`, else the branch a run or a pull request is for, else "staging". */
export function branchOf(value: string | undefined, env: NodeJS.ProcessEnv = process.env): Branch {
  if (value !== undefined) return named(value);
  return [env.GITHUB_BASE_REF, env.GITHUB_REF_NAME].find(isBranch) ?? "staging";
}

/**
 * For the steps that sign or publish: there a run of any other branch must
 * stop, or it would be published as staging.
 */
export function publishingBranch(
  value: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Branch {
  if (value !== undefined) return named(value);
  const { GITHUB_REF_NAME: ref } = env;
  if (isBranch(ref)) return ref;
  throw new Error(
    `only staging and main are published, ${ref ? `not ${ref}` : "so name one with --branch"}`,
  );
}

function named(value: string): Branch {
  if (isBranch(value)) return value;
  throw new Error(`--branch is staging or main, not ${value}`);
}

export const listUrl = ({ site }: Repository) => `${site}v1/index.json`;

export const tagOf = ({ tagPrefix }: Repository, id: string, version: string) =>
  `${tagPrefix}${id}-v${version}`;
export const fileOf = (id: string, version: string) => `${id}-${version}.athenapkg`;
export const downloadUrl = (repository: Repository, id: string, version: string) =>
  `https://github.com/${repository.name}/releases/download/${tagOf(repository, id, version)}/${fileOf(id, version)}`;

/**
 * Undefined for a release that is no plugin's, such as the SDK's, and for one
 * of the other branch: neither an id nor a version has a slash.
 */
export function readTag(
  { tagPrefix }: Repository,
  tag: string,
): { id: string; version: string } | undefined {
  if (!tag.startsWith(tagPrefix)) return undefined;
  const [, id, version] =
    /^([a-z0-9]+(?:\.[a-z0-9-]+?)+)-v(\d+\.\d+\.\d+[^/]*)$/.exec(tag.slice(tagPrefix.length)) ?? [];
  return id && version ? { id, version } : undefined;
}
