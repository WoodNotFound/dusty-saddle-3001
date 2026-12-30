/** What a pull request changes in the community's repository, and where that is. */
import { FOLDER, gitEntries, type GitEntry } from "./git-files.mts";

export interface Changes {
  /** The folders of the plugins, as `plugins/<author>/<name>`. */
  plugins: string[];
  /** The authors whose list of owners changes, or is new or gone. */
  owners: string[];
  /** Every other file. */
  others: string[];
}

/** Whose files are in the folder `plugins/<author>`. */
export const ownersFile = (author: string): string => `plugins/${author}/owners.json`;
export const authorIn = (plugin: string): string => plugin.split("/")[1]!;

/**
 * What is not the same in both commits. A folder can differ although its files do not, and
 * then it counts as a file of its own: what is published is known by the id of its folder.
 */
export async function changesBetween(
  repository: string,
  base: string,
  head: string,
): Promise<Changes> {
  const [before, after] = await Promise.all([
    gitEntries(repository, base),
    gitEntries(repository, head),
  ]);
  const found = {
    plugins: new Set<string>(),
    owners: new Set<string>(),
    others: new Set<string>(),
  };
  for (const place of changed(before, after)) {
    const [top, author, name, ...below] = place.replace(/\/$/, "").split("/");
    if (top !== "plugins" || !name) found.others.add(place);
    else if (below.length || place.endsWith("/")) found.plugins.add(`plugins/${author}/${name}`);
    else if (name === "owners.json") found.owners.add(author!);
    else found.others.add(place);
  }
  return {
    plugins: [...found.plugins].sort(),
    owners: [...found.owners].sort(),
    others: [...found.others].sort(),
  };
}

/** The files, and with a `/` at the end the folders of which nothing else says it. */
function changed(before: readonly GitEntry[], after: readonly GitEntry[]): string[] {
  const about = ({ mode, sha, path }: GitEntry) => `${mode} ${sha} ${path}`;
  const [old, now] = [new Set(before.map(about)), new Set(after.map(about))];
  const differ = [
    ...before.filter((entry) => !now.has(about(entry))),
    ...after.filter((entry) => !old.has(about(entry))),
  ];
  // Every folder above one that differs does so too.
  const above = new Set(
    differ.flatMap(({ path }) =>
      path.split("/").map((_, at, names) => names.slice(0, at).join("/")),
    ),
  );
  return differ
    .filter(({ mode, path }) => mode !== FOLDER || !above.has(path))
    .map(({ mode, path }) => (mode === FOLDER ? `${path}/` : path));
}
