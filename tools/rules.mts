/**
 * Whether a pull request may be merged into the community's repository. Main says who owns
 * what and where our packages are from. The pull request is only read, out of git: none of
 * it is checked out, installed, imported or asked for.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pluginKind, type PluginManifest } from "@phi-ai/athena-plugin-sdk/athena-plugin";
import type { StoreIndex } from "@phi-ai/athena-plugin-sdk/store-index";
import { compareVersions, isMajorChange } from "@phi-ai/athena-plugin-sdk/version";
import { authorIn, changesBetween, ownersFile, type Changes } from "./changes.mts";
import { checkCommit } from "./check-files.mts";
import { breakingChanges } from "./compatibility.mts";
import { fileProblems, git, gitFiles, strangeFolders, treeOf, writeFiles } from "./git-files.mts";
import {
  goneButNotBlocked,
  identityIn,
  mayNotBeSigned,
  neverPublished,
  notSigned,
  parseBlocked,
  sha256,
  type BlockedEntry,
} from "./index.mts";
import { sourceProblems } from "./install.mts";
import { newPackages } from "./lockfile.mts";
import { isOwnId, readRepository, type Repository } from "./names.mts";
import { likeOurs } from "./official.mts";
import { readApproved, readKeys } from "./online.mts";
import { parseMaintainers, parseOwners, type Person } from "./people.mts";
import { folderProblems, idProblems, readManifest } from "./plugins.mts";
import type { Published } from "./published.mts";
import { shownProblems, versionNameProblems, versionProblems } from "./static-check.mts";
import { textIn } from "./text-in.mts";
import { olderTools, toolsProblems, touchesTools } from "./tools-package.mts";
import { topProblems } from "./top-files.mts";
import { mayChange } from "./who-may.mts";
import { shown } from "./words.mts";

export interface PullRequest {
  number: number;
  author: { login: string; id: number };
  /**
   * The author is in maintainers.json of main, by number, and the branch is in this
   * repository: into a fork its owner can push on.
   */
  byUs: boolean;
  /** Whose repository its branch is in. None when that is gone. */
  branchOwner?: { login: string; id: number };
  /** The commit that is checked. */
  head: string;
  /** The head of main now. What GitHub calls the base stays as it was when it was opened. */
  base: string;
  labels: string[];
  /** The newest review of each person that approves or refuses, with the commit it was given for. */
  reviews: { id: number; byUs: boolean; approves: boolean; commit: string }[];
}

export interface RulesResult {
  head: string;
  /** Why it may not be merged. Empty when it may. */
  problems: string[];
  /** What whoever reviews it should look at. */
  notes: string[];
}

type Community = Extract<Repository, { publisher: "community" }>;

interface Checked {
  repository: string;
  pull: PullRequest;
  published: Published;
  /** Our own plugins, or undefined when the lists cannot be had. */
  official?: StoreIndex;
  /** Of main. */
  settings: Community;
  blocked: BlockedEntry[];
  /** A folder for copies of what is read. */
  work: string;
}

/** Finds a package of the tools, which is only read. */
export type Download = (url: string) => Promise<Uint8Array>;

/**
 * `repository` holds both commits. Reads files alone: imports, installs and fetches
 * nothing of the pull request. Only for new tools `download` is asked, for our package.
 */
export async function checkRules(input: {
  repository: string;
  pull: PullRequest;
  published: Published;
  official?: StoreIndex;
  download?: Download;
}): Promise<RulesResult> {
  const { repository, pull, published, official, download } = input;
  const { base, head } = pull;
  const done = (problems: string[], notes: string[] = []): RulesResult => ({
    head,
    problems: [...new Set(problems)],
    notes: [...new Set(notes)],
  });
  // Merged, it would be another state than the one that is checked here.
  if (!(await contains(repository, head, base)))
    return done(["it does not have the newest main: merge main into it"]);
  const strange = await strangeFolders(repository, head);
  if (strange.length)
    return done(
      strange.map(
        (folder) =>
          `${shown(folder)} is not as git makes it: it has an empty folder, a file of an odd ` +
          "kind or a name that is not checked out",
      ),
    );
  const changes = await changesBetween(repository, base, head);
  const allowed = await mayChange({ repository, pull, changes });
  // Who may not change it at all needs no list of what else is wrong.
  if ("refused" in allowed) return done([allowed.refused]);

  const problems = [...allowed.missing];
  const notes = [...allowed.notes];
  for (const { plugin, problem } of await checkCommit(repository, head))
    problems.push(`${plugin}: ${problem}`);
  // `check --static` says the same of main, to everybody.
  for (const file of changes.others) {
    const [, folder] = /^(plugins\/[^/]+)\/athena-plugin\.json$/.exec(file) ?? [];
    if (folder && (await textIn(repository, head, file)) !== undefined)
      problems.push(`${shown(folder)}: a plugin has its place at plugins/<author>/<name>`);
  }
  const work = await mkdtemp(path.join(tmpdir(), "rules-"));
  try {
    const settings = await settingsOf(repository, base, path.join(work, "main"));
    const lists = await listProblems(input, changes, path.join(work, "head"));
    problems.push(...lists.problems);
    problems.push(...(await ownersProblems(repository, head, changes)));
    notes.push(...(await strangerNotes(input, changes, path.join(work, "main"))));
    notes.push(...(await formerNotes(input, changes)));
    for (const plugin of changes.plugins) {
      // Before anything is asked of git or written to a disk under such a name.
      const wrong = folderProblems(plugin);
      if (wrong.length) {
        problems.push(...wrong.map((problem) => `${shown(plugin)}: ${problem}`));
        continue;
      }
      if (!(await treeOf(repository, head, plugin))) continue;
      const { blocked } = lists;
      const about = { repository, pull, published, official, settings, blocked, work };
      const found = await pluginProblems(about, plugin);
      problems.push(...found.problems.map((problem) => `${shown(plugin)}: ${problem}`));
      notes.push(...found.notes.map((note) => `${shown(plugin)}: ${note}`));
    }
    problems.push(...(await topProblems(repository, head, changes)));
    if (changes.others.some(touchesTools)) {
      notes.push(...(await olderTools(repository, base, head)));
      problems.push(
        ...(await toolsProblems({
          repository,
          commit: head,
          changes,
          packagesFrom: settings.packagesFrom,
          download,
        })),
      );
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  return done(problems, notes);
}

async function contains(repository: string, head: string, base: string): Promise<boolean> {
  try {
    await git(repository, ["merge-base", "--is-ancestor", base, head]);
    return true;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false;
    throw error;
  }
}

/** What the tools read at the top of the repository. All of it has to be there. */
const LISTS = [
  "repository.json",
  "keys.json",
  "blocked.json",
  "approved-packages.json",
  "maintainers.json",
] as const;

async function settingsOf(repository: string, commit: string, into: string): Promise<Community> {
  await copyLists(repository, commit, into);
  return communityIn(into);
}

/** Copies the lists, which the tools read from a folder. Returns those that are not there. */
export async function copyLists(
  repository: string,
  commit: string,
  into: string,
): Promise<string[]> {
  await mkdir(into);
  const missing: string[] = [];
  for (const name of LISTS) {
    const text = await textIn(repository, commit, name);
    if (text === undefined) missing.push(name);
    else await writeFile(path.join(into, name), text);
  }
  return missing;
}

async function communityIn(folder: string): Promise<Community> {
  const settings = await readRepository(folder, "main");
  if (settings.publisher !== "community")
    throw new Error('repository.json must have the publisher "community"');
  return settings;
}

/** The lists as the pull request leaves them. Each that it changes has to be right. */
async function listProblems(
  { repository, pull, published }: Pick<Checked, "repository" | "pull" | "published">,
  { plugins, others }: Changes,
  into: string,
): Promise<{ problems: string[]; blocked: BlockedEntry[] }> {
  const missing = await copyLists(repository, pull.head, into);
  const problems = missing.map((name) => `${name} is missing`);
  const read = (name: string) => readFile(path.join(into, name), "utf8");
  let blocked: BlockedEntry[] = [];
  const isPublished = (id: string, version: string) =>
    Boolean(published.versions.get(id)?.includes(version));
  const looks: Record<(typeof LISTS)[number], () => Promise<unknown>> = {
    "repository.json": () => communityIn(into),
    "keys.json": async () => {
      // What is wrong with repository.json is said of it.
      const official = (await communityIn(into).catch(() => undefined))?.official;
      await readKeys(into, { publisher: "community", branch: "main", official });
    },
    "maintainers.json": async () => parseMaintainers(await read("maintainers.json")),
    "approved-packages.json": async () => {
      for (const { id, version } of await readApproved(into, "community"))
        if (!isPublished(id, version))
          problems.push(`approved-packages.json: ${id} ${version} was never published`);
    },
    "blocked.json": async () => {
      blocked = parseBlocked(JSON.parse(await read("blocked.json")), "community");
    },
  };
  const isLookedAt = (name: (typeof LISTS)[number]) =>
    name === "blocked.json" ||
    others.includes(name) ||
    // It has the keys of our own lists, which are none of the community.
    (name === "keys.json" && others.includes("repository.json"));
  for (const name of LISTS) {
    if (missing.includes(name) || !isLookedAt(name)) continue;
    try {
      await looks[name]();
    } catch (error) {
      const { message } = error as Error;
      problems.push(message.startsWith(name) ? message : `${name}: ${message}`);
    }
  }
  const sources = new Set(
    (await gitFiles(repository, pull.head))
      .map(({ path: file }) => /^plugins\/([^/]+)\/([^/]+)\/athena-plugin\.json$/.exec(file))
      .map((found) => found && `community.${found[1]}.${found[2]}`),
  );
  const isGone = plugins.some((plugin) => !sources.has(idOf(plugin)));
  if (!missing.includes("blocked.json") && (isGone || others.includes("blocked.json"))) {
    const released = [...published.versions]
      .filter(([id]) => isOwnId("community", id))
      .flatMap(([id, all]) => all.map((version) => ({ id, version })));
    const repositoryNow = await communityIn(into).catch(() => undefined);
    problems.push(
      ...[
        ...(repositoryNow ? neverPublished(blocked, repositoryNow, isPublished) : []),
        ...goneButNotBlocked(released, (id) => sources.has(id), blocked),
      ].map((problem) => `blocked.json: ${problem}`),
    );
  }
  return { problems, blocked };
}

const idOf = (plugin: string): string => `community.${plugin.split("/").slice(1).join(".")}`;

/** A login that was given up can be somebody else's now, and so would be the plugins of before. */
async function formerNotes(
  { repository, pull, published }: Pick<Checked, "repository" | "pull" | "published">,
  { plugins }: Changes,
): Promise<string[]> {
  const notes: string[] = [];
  for (const author of new Set(plugins.map(authorIn))) {
    const former = [...published.versions.keys()].filter((id) =>
      id.startsWith(`community.${author}.`),
    );
    if (former.length && !(await treeOf(repository, pull.base, `plugins/${author}`)))
      notes.push(
        `plugins/${shown(author)} is new, and ${former.join(", ")} was published before: ` +
          "is this the same author?",
      );
  }
  return notes;
}

/** Every author with a plugin has a list of owners that can be read. */
async function ownersProblems(
  repository: string,
  head: string,
  { plugins, owners }: Changes,
): Promise<string[]> {
  const problems: string[] = [];
  for (const author of new Set([...owners, ...plugins.map(authorIn)])) {
    if (!(await treeOf(repository, head, `plugins/${author}`))) continue;
    try {
      const text = await textIn(repository, head, ownersFile(author));
      if (text === undefined) problems.push(`${ownersFile(shown(author))} is missing`);
      else parseOwners(text);
    } catch (error) {
      const { message } = error as Error;
      problems.push(
        message.startsWith("owners.json") ? `plugins/${shown(author)}/${message}` : message,
      );
    }
  }
  return problems;
}

/** Only the number counts, so a login that people know could stand for somebody else. */
async function strangerNotes(
  { repository, pull }: Pick<Checked, "repository" | "pull">,
  { owners }: Changes,
  main: string,
): Promise<string[]> {
  const maintainers = parseMaintainers(await readFile(path.join(main, "maintainers.json"), "utf8"));
  const notes: string[] = [];
  for (const author of owners) {
    let people: Person[];
    try {
      people = parseOwners((await textIn(repository, pull.head, ownersFile(author))) ?? "");
    } catch {
      // Said by `ownersProblems`, or it is gone.
      continue;
    }
    for (const { login, id } of people) {
      const known = [pull.author, ...maintainers].filter(
        (one) => one.login.toLowerCase() === login.toLowerCase(),
      );
      if (known.length && !known.some((one) => one.id === id))
        notes.push(
          `${ownersFile(shown(author))}: ${login} has the number ${id} there, ` +
            `and the one we know has ${known[0]!.id}`,
        );
    }
  }
  return notes;
}

async function pluginProblems(
  about: Checked,
  plugin: string,
): Promise<{ problems: string[]; notes: string[] }> {
  const { repository, pull, published, official, settings, blocked, work } = about;
  const tree = (await treeOf(repository, pull.head, plugin))!;
  // We may go back to exactly what people have, below the version on main, when that one
  // cannot be released. Like `check`, this asks nothing else of what is published.
  const old = published.plugins.find(
    (item) => item.id === idOf(plugin) && item.source?.tree === tree,
  );
  if (pull.byUs && old) return { problems: versionProblems(old, published), notes: [] };
  const files = await gitFiles(repository, pull.head, plugin);
  const problems = fileProblems(files);
  if (!files.some((file) => file.path === "athena-plugin.json"))
    problems.push("athena-plugin.json is missing");
  // Nothing else may be written to a disk.
  if (problems.length) return { problems, notes: [] };
  const folder = path.join(work, "head", plugin);
  await writeFiles(repository, files, folder);
  problems.push(...(await sourceProblems(folder, files, settings.packagesFrom)));
  const root = path.join(work, "head");
  let manifest: PluginManifest;
  let version: string;
  try {
    const text = await readFile(path.join(folder, "athena-plugin.json"), "utf8");
    const identity = identityIn(plugin, text);
    problems.push(...idProblems(root, folder, "community", identity.id));
    ({ version } = identity);
    problems.push(...versionNameProblems(version));
    manifest = readManifest(text);
  } catch (error) {
    return { problems: [...problems, (error as Error).message], notes: [] };
  }
  problems.push(...(await shownProblems(folder, manifest)));
  const lockfile = `${plugin}/pnpm-lock.yaml`;
  const brings = newPackages(
    await textIn(repository, pull.base, lockfile),
    await readFile(path.join(folder, "pnpm-lock.yaml"), "utf8").catch(() => ""),
  );
  const notes = brings ? [brings] : [];
  const { id } = manifest;
  if (mayNotBeSigned(blocked, id, version)) problems.push(`${version} ${notSigned("community")}`);
  const now = { id, version, manifest, sha256: "", source: { tree, kind: pluginKind(manifest) } };
  // Merged and not released yet, main has more than what is published.
  const before = await onMain(about, plugin);
  if (before && compareVersions(version, before.version) <= 0)
    problems.push(`it changed, but ${before.version} is on main: raise the version above it`);
  else
    problems.push(...changesSince(before, version, manifest), ...versionProblems(now, published));
  if (!official) {
    problems.push(
      "it cannot be compared with our own plugins, since their lists could not be read",
    );
    return { problems, notes };
  }
  const icon = files.find((file) => file.path === "icon.svg" || file.path === "icon.png");
  const like = likeOurs(
    manifest,
    icon ? sha256(await readFile(path.join(folder, icon.path))) : "",
    official,
  );
  return { problems: [...problems, ...like.problems], notes: [...notes, ...like.notes] };
}

interface OnMain {
  version: string;
  /** None when the tools of today cannot read it. */
  manifest?: PluginManifest;
}

async function onMain({ repository, pull }: Checked, plugin: string): Promise<OnMain | undefined> {
  const text = await textIn(repository, pull.base, `${plugin}/athena-plugin.json`);
  if (text === undefined) return undefined;
  const { version } = identityIn(`${plugin} on main`, text);
  try {
    return { version, manifest: readManifest(text) };
  } catch {
    return { version };
  }
}

function changesSince(
  before: OnMain | undefined,
  version: string,
  manifest: PluginManifest,
): string[] {
  if (!before?.manifest) return [];
  try {
    const changes = breakingChanges(before.manifest, manifest);
    return isMajorChange(before.version, version)
      ? []
      : changes.map((change) => `${change}: this needs a new major version`);
  } catch (error) {
    // No version may do that.
    return [(error as Error).message];
  }
}
