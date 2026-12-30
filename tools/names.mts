/** What a published package is called, and where it is. */
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { PublicKeys } from "@phi-ai/athena-plugin-sdk/package-format";

/** Whose plugins a repository has: ours, or those by other people. */
export type Publisher = "phi" | "community";

/** The branches that are published. Each has a list, tags and keys of its own. */
export const BRANCHES = ["staging", "main"] as const;
export type Branch = (typeof BRANCHES)[number];

/** There is one list of community plugins, for every Athena. */
export const branchesOf = (publisher: Publisher): readonly Branch[] =>
  publisher === "phi" ? BRANCHES : ["main"];

/** `repository.json`: the only place that says where all this is published. */
export type Repository = PublishedBranch &
  (
    | { publisher: "phi" }
    | {
        publisher: "community";
        /** The repositories, as `owner/name`, whose releases have our SDK and shared code. */
        packagesFrom: string[];
        /** Our own lists, to compare with. Only what these keys signed counts. */
        official: OfficialList[];
      }
  );

export interface OfficialList {
  /** Its address. */
  list: string;
  keys: PublicKeys;
}

interface PublishedBranch {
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

interface Settings {
  publisher: Publisher;
  name?: string;
  branches?: Partial<Record<Branch, Partial<Pick<Repository, "site" | "tagPrefix">>>>;
  packagesFrom?: unknown;
  official?: unknown;
}

async function readSettings(root: string): Promise<Settings> {
  const settings = JSON.parse(await readFile(path.join(root, "repository.json"), "utf8"));
  if (settings.publisher !== "phi" && settings.publisher !== "community")
    throw new Error('repository.json needs a publisher, which is "phi" or "community"');
  return settings;
}

/** To be asked first: it decides which branches there are, and what a command needs. */
export const readPublisher = async (root: string): Promise<Publisher> =>
  (await readSettings(root)).publisher;

/** Whose a plugin is, and for the community where it may have our packages from. */
export type Origin =
  | { publisher: "phi" }
  | { publisher: "community"; packagesFrom: readonly string[] };

/** What packing asks for. A folder without repository.json is packed as ours is. */
export async function readOrigin(root: string): Promise<Origin> {
  const publisher = await readPublisher(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "phi" as const;
    throw error;
  });
  return publisher === "phi" ? { publisher } : readRepository(root, "main");
}

/** Reads what is said of every branch, so that a mistake shows on any. */
export async function readRepository(root: string, branch: Branch): Promise<Repository> {
  const settings = await readSettings(root);
  const { publisher, name, branches = {}, packagesFrom, official } = settings;
  const known = branchesOf(publisher);
  if (!known.includes(branch)) throw new Error(`${onlyPublished(publisher)}, not ${branch}`);
  if (!isRepositoryName(name)) throw new Error("repository.json needs a name, as owner/name");
  const other = Object.keys(branches).find((one) => !(known as readonly string[]).includes(one));
  if (other)
    throw new Error(`repository.json has a branch ${other}, and ${onlyPublished(publisher)}`);
  const read = (of: Branch): PublishedBranch => {
    const { site, tagPrefix } = branches[of] ?? {};
    if (!site || !/^https:\/\/.+\/$/.test(site))
      throw new Error(`repository.json needs a site for ${of}, from https:// to a last /`);
    if (tagPrefix === undefined || !/^(?:[a-z0-9-]+\/)?$/.test(tagPrefix))
      throw new Error(`repository.json needs a tagPrefix for ${of}, which is "" or ends in /`);
    return { name, branch: of, site, tagPrefix };
  };
  if (publisher === "community") {
    const main = read("main");
    if (main.tagPrefix) throw new Error('repository.json needs the tagPrefix "" for main');
    if (!isListOf(packagesFrom, isRepositoryName))
      throw new Error("repository.json needs packagesFrom, a list of repositories as owner/name");
    if (!isListOf(official, isOfficialList))
      throw new Error("repository.json needs official, our lists with their address and both keys");
    return { ...main, publisher, packagesFrom, official };
  }
  if (packagesFrom !== undefined || official !== undefined)
    throw new Error(
      "repository.json: only the community's repository has packagesFrom and official",
    );
  const [staging, main] = [read("staging"), read("main")];
  // `publish place` goes by the folder, and everybody else by the address.
  if (staging.site !== main.site + folderOf("staging"))
    throw new Error(`repository.json needs the site of staging at ${main.site}staging/`);
  if (staging.tagPrefix === main.tagPrefix)
    throw new Error("repository.json needs another tagPrefix for each branch");
  return { ...(branch === "main" ? main : staging), publisher };
}

const isRepositoryName = (value: unknown): value is string =>
  typeof value === "string" && /^[\w.-]+\/[\w.-]+$/.test(value);

const isListOf = <T,>(value: unknown, isOne: (item: unknown) => item is T): value is T[] =>
  Array.isArray(value) && value.length > 0 && value.every(isOne);

function isOfficialList(value: unknown): value is OfficialList {
  const { list, keys } = (value ?? {}) as Partial<OfficialList>;
  return (
    typeof list === "string" &&
    /^https:\/\/./.test(list) &&
    [keys?.primary, keys?.backup].every((key) => typeof key === "string" && key !== "")
  );
}

/**
 * `--branch`, else the branch a run or a pull request is for, else "staging". In
 * the community's repository it is always "main".
 */
export function branchOf(
  publisher: Publisher,
  value: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Branch {
  const branches = branchesOf(publisher);
  if (value !== undefined) return named(branches, value);
  return (
    branches.find((branch) => branch === env.GITHUB_BASE_REF) ??
    branches.find((branch) => branch === env.GITHUB_REF_NAME) ??
    branches[0]!
  );
}

/**
 * For the steps that sign or publish: there a run of any other branch must
 * stop, or it would be published as staging.
 */
export function publishingBranch(
  publisher: Publisher,
  value: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Branch {
  const branches = branchesOf(publisher);
  if (value !== undefined) return named(branches, value);
  const { GITHUB_REF_NAME: ref } = env;
  const branch = branches.find((one) => one === ref);
  if (branch) return branch;
  throw new Error(
    `${onlyPublished(publisher)}, ${ref ? `not ${ref}` : "so name one with --branch"}`,
  );
}

const onlyPublished = (publisher: Publisher) =>
  publisher === "phi" ? "only staging and main are published" : "only main is published";

function named(branches: readonly Branch[], value: string): Branch {
  const branch = branches.find((one) => one === value);
  if (branch) return branch;
  throw new Error(`--branch is ${branches.join(" or ")}, not ${value}`);
}

const COMMUNITY_ID = /^community\.([a-z0-9][a-z0-9-]*)\.([a-z0-9][a-z0-9-]*)$/;

/** Whether a plugin with this id may come from the repository. Its key is for no other. */
export const isOwnId = (publisher: Publisher, id: string): boolean =>
  publisher === "phi" ? id.startsWith("ai.phi.") : COMMUNITY_ID.test(id);

/** Who wrote a community plugin, with the place of its source. Undefined for one of ours. */
export function authorOf(
  { name }: Repository,
  id: string,
): { name: string; url: string } | undefined {
  const [, author, plugin] = COMMUNITY_ID.exec(id) ?? [];
  return author
    ? { name: author, url: `https://github.com/${name}/tree/main/plugins/${author}/${plugin}` }
    : undefined;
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
