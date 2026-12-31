/**
 * Whether these people may make this change of the community's repository. We may change
 * all of it. Everybody else changes one plugin, or the list of its owners, and somebody
 * else has to approve. Who owns what is read from main: a pull request cannot say it.
 */
import { authorIn, ownersFile, type Changes } from "./changes.mts";
import { gitFiles, treeOf } from "./git-files.mts";
import { parseOwners, type Person } from "./people.mts";
import type { PullRequest } from "./rules.mts";
import { textIn } from "./text-in.mts";
import { shown } from "./words.mts";

/** Labels, which only somebody with write access can set. */
const ORGANIZATION = "organization confirmed";
const HIGH_RISK = "high risk";

interface Asked {
  repository: string;
  pull: PullRequest;
  changes: Changes;
}

/** Why nobody but us may do it, or which approvals are missing. */
export type Answer = { refused: string } | { missing: string[]; notes: string[] };

export async function mayChange(asked: Asked): Promise<Answer> {
  const { pull, changes } = asked;
  if (pull.byUs) return { missing: [], notes: [] };
  const refused = await outsideOf(asked);
  if (refused) return { refused };
  // Now it is about one author.
  const [plugin] = changes.plugins;
  const author = plugin ? authorIn(plugin) : changes.owners[0]!;
  const place = `plugins/${shown(author)}`;
  const isNew = !(await gitFiles(asked.repository, pull.base, `plugins/${author}`)).length;
  if (isNew) {
    const problem = await firstProblem(asked, author);
    return problem ? { refused: problem } : approvals(asked, author, []);
  }
  let owners: Person[];
  try {
    const text = await textIn(asked.repository, pull.base, ownersFile(author));
    if (text === undefined) return { refused: `${place} has no owners.json on main: ask us` };
    owners = parseOwners(text);
  } catch (error) {
    const why = (error as Error).message;
    return { refused: `${place} has no owners.json on main that can be read: ask us (${why})` };
  }
  const isOwner = owners.some(({ id }) => id === pull.author.id);
  if (!plugin && !isOwner) return { refused: `only its owners and we change ${place}/owners.json` };
  return approvals(asked, author, owners, !isOwner);
}

/** Why nobody but us may make the change, whoever approves it. */
async function outsideOf({ repository, pull, changes }: Asked): Promise<string | undefined> {
  const { plugins, owners, others } = changes;
  if (others.length) {
    const more = others.length > 10 ? ` and ${others.length - 10} more` : "";
    return `it changes files outside of a plugin: ${others.slice(0, 10).map(shown).join(", ")}${more}`;
  }
  if (plugins.length > 1)
    return `a pull request is for one plugin, and this one changes ${plugins.length}: ${plugins.slice(0, 10).map(shown).join(", ")}`;
  const [plugin] = plugins;
  if (!plugin && !owners.length) return "it changes nothing";
  const before = plugin ? await gitFiles(repository, pull.base, plugin) : [];
  const manifest = plugin && (await textIn(repository, pull.head, `${plugin}/athena-plugin.json`));
  if (before.length && manifest === undefined) return "only we delete or rename a plugin";
  const authors = new Set([...owners, ...plugins.map(authorIn)]);
  const isNew = !(await gitFiles(repository, pull.base, `plugins/${[...authors][0]}`)).length;
  if (authors.size > 1 || (plugin && owners.length && !isNew))
    return "a pull request changes a plugin or owners.json, not both";
  return undefined;
}

/** What is against somebody's first plugin, besides what is wrong with any. */
async function firstProblem({ repository, pull, changes }: Asked, author: string) {
  const file = ownersFile(shown(author));
  if (!changes.plugins.length) return `a new ${file} comes with a plugin`;
  const text = await textIn(repository, pull.head, ownersFile(author));
  if (text === undefined) return `a first plugin comes with ${file}, the list of its owners`;
  let owners: Person[];
  try {
    owners = parseOwners(text);
  } catch (error) {
    return `plugins/${shown(author)}/${(error as Error).message}`;
  }
  const { login, id } = pull.author;
  if (!owners.some((owner) => owner.id === id))
    return `${file} does not name ${login} with the number ${id}`;
  if (author !== login.toLowerCase() && !pull.labels.includes(ORGANIZATION))
    return (
      `the folder has to be plugins/${login.toLowerCase()}. Is it for an organization? ` +
      `Then one of us sets the label "${ORGANIZATION}"`
    );
  return undefined;
}

/** The author is who asked for the pull request. Its commits can be of whoever has the branch. */
function branchNotes({ author, branchOwner }: PullRequest): string[] {
  if (!branchOwner) return ["its branch is gone, and nobody knows whose repository it was in"];
  if (branchOwner.id === author.id) return [];
  return [
    `its branch is in the repository of ${shown(branchOwner.login)}, so not all of it may be ` +
      `the work of ${shown(author.login)}`,
  ];
}

/**
 * An approval is for what it was given for: it counts as long as the plugin and the list
 * of its owners are still the same. Main may have gone on.
 */
async function approvals(
  { repository, pull, changes }: Asked,
  author: string,
  owners: readonly Person[],
  byOwner = false,
): Promise<Answer> {
  const files = async (commit: string) => {
    const [plugin] = changes.plugins;
    const top = await gitFiles(repository, commit, `plugins/${author}`);
    const list = top.find(({ path }) => path === "owners.json");
    return [plugin && (await treeOf(repository, commit, plugin)), list?.sha].join(" ");
  };
  const isOwner = (id: number) => owners.some((owner) => owner.id === id);
  const now = await files(pull.head);
  const notes = branchNotes(pull);
  const approved = { byUs: new Set<number>(), byOwner: new Set<number>() };
  for (const { id, byUs, approves, commit } of pull.reviews) {
    // Nobody approves what is his own.
    if (id === pull.author.id || !(byUs || isOwner(id))) continue;
    if (!approves) {
      notes.push(`${id} asks for changes`);
      continue;
    }
    let then: string;
    try {
      then = await files(commit);
    } catch {
      notes.push(`the approval of ${id} is for a commit that cannot be found`);
      continue;
    }
    if (then !== now) {
      notes.push(`the approval of ${id} is for other files than there are now`);
      continue;
    }
    if (byUs) approved.byUs.add(id);
    if (isOwner(id)) approved.byOwner.add(id);
  }
  const missing: string[] = [];
  const isHighRisk = pull.labels.includes(HIGH_RISK);
  if (approved.byUs.size < (isHighRisk ? 2 : 1))
    missing.push(
      isHighRisk
        ? `it needs the approval of two of us, since it is marked "${HIGH_RISK}"`
        : "it needs the approval of one of us",
    );
  if (byOwner && !approved.byOwner.size)
    missing.push(
      `it needs the approval of one of the owners of plugins/${shown(author)}: ` +
        owners.map(({ login }) => login).join(", "),
    );
  return { missing, notes };
}
