/** What a pull request changes in the community's repository, and where that is. */
import { gitFiles, type GitFile } from "./git-files.mts";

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

/** Every file that is not the same in both commits, sorted by where it is. */
export async function changesBetween(
  repository: string,
  base: string,
  head: string,
): Promise<Changes> {
  const [before, after] = await Promise.all([
    gitFiles(repository, base),
    gitFiles(repository, head),
  ]);
  const found = {
    plugins: new Set<string>(),
    owners: new Set<string>(),
    others: new Set<string>(),
  };
  for (const file of changed(before, after)) {
    const [top, author, name, ...below] = file.split("/");
    if (top !== "plugins" || !name) found.others.add(file);
    else if (below.length) found.plugins.add(`plugins/${author}/${name}`);
    else if (name === "owners.json") found.owners.add(author!);
    else found.others.add(file);
  }
  return {
    plugins: [...found.plugins].sort(),
    owners: [...found.owners].sort(),
    others: [...found.others].sort(),
  };
}

function changed(before: readonly GitFile[], after: readonly GitFile[]): Set<string> {
  const about = ({ mode, sha, path }: GitFile) => `${mode} ${sha} ${path}`;
  const [old, now] = [new Set(before.map(about)), new Set(after.map(about))];
  return new Set(
    [
      ...before.filter((file) => !now.has(about(file))),
      ...after.filter((file) => !old.has(about(file))),
    ].map((file) => file.path),
  );
}
