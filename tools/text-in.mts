import { git, readBlobs, type GitFile } from "./git-files.mts";
import { shown } from "./words.mts";

/** A file of a commit, or undefined when it is not there. A link is no file. */
export async function textIn(
  repository: string,
  commit: string,
  file: string,
): Promise<string | undefined> {
  const args = ["ls-tree", "-z", "--full-tree", "--end-of-options", commit, file];
  const [about] = (await git(repository, args)).toString().split("\0");
  if (!about) return undefined;
  const [mode, , sha] = about.slice(0, about.indexOf("\t")).split(" ") as [
    GitFile["mode"],
    "",
    string,
  ];
  if (!mode.startsWith("100")) throw new Error(`${shown(file)} is no file`);
  const [content] = await readBlobs(repository, [{ path: file, mode, sha }]);
  return content!.toString();
}
