/** The files of a plugin as a commit has them. Nothing here runs any of them. */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { entryKey, entryProblems } from "./entries.mts";
import { shown } from "./words.mts";

/** A file as the commit has it: so a link shows as one, whatever the checkout made of it. */
export interface GitFile {
  path: string;
  /** A file, one that can be run, a link, a submodule. */
  mode: "100644" | "100755" | "120000" | "160000";
  sha: string;
}

/** A file, or a folder with everything in it. */
export interface GitEntry extends Omit<GitFile, "mode"> {
  mode: GitFile["mode"] | typeof FOLDER;
}
export const FOLDER = "040000";

/** Every file of the commit; of a folder, with the paths from there. */
export async function gitFiles(
  repository: string,
  commit: string,
  folder?: string,
): Promise<GitFile[]> {
  const tree = folder === undefined ? commit : await treeOf(repository, commit, folder);
  return tree === undefined ? [] : ((await list(repository, ["-r"], tree)) as GitFile[]);
}

/** The id of the folder's tree: changes with every name, mode and content in it. */
export async function treeOf(
  repository: string,
  commit: string,
  folder: string,
): Promise<string | undefined> {
  const [entry] = await list(repository, [], commit, folder.replace(/\/+$/, ""));
  return entry?.mode === FOLDER ? entry.sha : undefined;
}

/** Every file and folder of the commit. Only a folder's own id tells all that is in it. */
export const gitEntries = (repository: string, commit: string): Promise<GitEntry[]> =>
  list(repository, ["-r", "-t"], commit);

/**
 * The folders of the commit that git itself would not make of its files, or check out: one
 * with an empty folder in it, with a file of an odd mode, or with a name that leads out of
 * it. No list of files shows these, and still the folder has another id than before.
 */
export async function strangeFolders(repository: string, commit: string): Promise<string[]> {
  const work = await mkdtemp(path.join(tmpdir(), "git-index-"));
  try {
    const env = { GIT_INDEX_FILE: path.join(work, "index") };
    const files = await git(repository, ["ls-tree", "-r", "-z", "--full-tree", commit]);
    // As strict as on a Mac and on Windows, wherever this runs.
    const strict = ["-c", "core.protectHFS=true", "-c", "core.protectNTFS=true"];
    await git(repository, [...strict, "update-index", "-z", "--index-info"], files, env);
    const made = (await git(repository, ["write-tree"], "", env)).toString().trim();
    const right = new Set((await gitEntries(repository, made)).map(({ path, sha }) => sha + path));
    const wrong = (await gitEntries(repository, commit))
      .filter(({ mode, path, sha }) => mode === FOLDER && !right.has(sha + path))
      .map((folder) => folder.path);
    const top = (await git(repository, ["rev-parse", `${commit}^{tree}`])).toString().trim();
    if (!wrong.length && top !== made) return ["the top of the repository"];
    // The folders above are wrong only for what is in them.
    return wrong.filter((one) => !wrong.some((other) => other.startsWith(`${one}/`)));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function list(
  repository: string,
  options: readonly string[],
  tree: string,
  ...paths: string[]
): Promise<GitEntry[]> {
  const args = ["-z", "--full-tree", ...options, "--end-of-options", tree, ...paths];
  const stdout = await git(repository, ["ls-tree", ...args]);
  return stdout
    .toString()
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const [about, name] = [line.slice(0, line.indexOf("\t")), line.slice(line.indexOf("\t") + 1)];
      const [mode, , sha] = about.split(" ");
      return { path: name, mode: mode as GitEntry["mode"], sha: sha! };
    });
}

/** Runs git with what it is to read. The step that asks may have a key, which git does not need. */
export async function git(
  repository: string,
  args: readonly string[],
  input: string | Uint8Array = "",
  more: NodeJS.ProcessEnv = {},
): Promise<Buffer> {
  const { PLUGIN_SIGNING_KEY: _, GITHUB_TOKEN: _1, GH_TOKEN: _2, ...env } = process.env;
  const running = promisify(execFile)("git", args, {
    cwd: repository,
    env: { ...env, ...more },
    encoding: "buffer",
    maxBuffer: Infinity,
  });
  // It may end before it has read all, and says why itself.
  running.child.stdin!.on("error", () => {}).end(input);
  return (await running).stdout;
}

/** What the files have in them, in the same order. No filter of a checkout is applied. */
export async function readBlobs(repository: string, files: readonly GitFile[]): Promise<Buffer[]> {
  const found: Buffer[] = [];
  // Not all at once, since a submission may have as much as it likes.
  for (let start = 0; start < files.length; start += 500) {
    const part = files.slice(start, start + 500);
    const names = part.map(({ sha }) => `${sha}\n`).join("");
    const out = await git(repository, ["cat-file", "--batch"], names);
    let at = 0;
    for (const { sha } of part) {
      const end = out.indexOf("\n", at);
      const about = out.toString("utf8", at, end);
      const size = /^[0-9a-f]+ blob (\d+)$/.exec(about)?.[1];
      if (size === undefined) throw new Error(`git has no file ${sha}: ${about}`);
      at = end + 1 + Number(size);
      found.push(out.subarray(end + 1, at));
      at++;
    }
  }
  return found;
}

/** Writes files that `fileProblems` says nothing against into a folder of their own. */
export async function writeFiles(
  repository: string,
  files: readonly GitFile[],
  into: string,
): Promise<void> {
  const contents = await readBlobs(repository, files);
  for (const [at, { path: name, mode }] of files.entries()) {
    const file = path.resolve(into, name);
    if (!file.startsWith(path.resolve(into) + path.sep) || !mode.startsWith("100"))
      throw new Error(`${shown(name)} may not be written`);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, contents[at]!);
  }
}

/** These change how a plugin is installed, built or shown on GitHub, or are made from it. */
const NOT_HERE = new Set(
  ["node_modules", "dist", "pnpm-workspace.yaml", "tsconfig.json", "jsconfig.json"].map(entryKey),
);

/** Problems in words for the author; empty when all is well. Run nothing, fetch nothing. */
export function fileProblems(files: readonly GitFile[]): string[] {
  const problems = new Set<string>();
  for (const { path: file, mode } of files) {
    const names = file.split("/");
    const at = names.findIndex((name) => name.startsWith(".") || NOT_HERE.has(entryKey(name)));
    if (at >= 0)
      problems.add(
        `${shown(names.slice(0, at + 1).join("/"))} may not be in the folder of a plugin`,
      );
    if (mode === "120000") problems.add(`${shown(file)} is a link: put the file itself there`);
    else if (mode === "160000") problems.add(`${shown(file)} is a submodule: put its files there`);
  }
  return [...problems, ...entryProblems(files.map((file) => file.path))];
}

/**
 * The same of a folder on disk. Without the `node_modules` its author has, which is
 * never copied, and what a Mac leaves everywhere.
 */
export async function filesOnDisk(
  folder: string,
  hash: "sha1" | "sha256" = "sha1",
): Promise<GitFile[]> {
  const found: GitFile[] = [];
  const visit = async (below: string) => {
    for (const { name } of await readdir(path.join(folder, below), { withFileTypes: true })) {
      const file = below ? `${below}/${name}` : name;
      if (file === "node_modules" || name === ".DS_Store") continue;
      const full = path.join(folder, file);
      const stat = await lstat(full);
      if (stat.isDirectory()) {
        await visit(file);
        continue;
      }
      if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error(`${shown(file)} is no file`);
      const isLink = stat.isSymbolicLink();
      const bytes = isLink ? await readlink(full, { encoding: "buffer" }) : await readFile(full);
      // What git calls it: `git hash-object`.
      const sha = createHash(hash).update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
      found.push({
        path: file,
        mode: isLink ? "120000" : stat.mode & 0o100 ? "100755" : "100644",
        sha,
      });
    }
  };
  await visit("");
  return found;
}

/**
 * The tree of a plugin's folder in the commit that is checked out. Undefined when
 * there is none, or when the folder has anything else than the commit, also a file
 * that git was told to pass over: it would be packed and nobody would have seen it.
 */
export async function committedTree(root: string, folder: string): Promise<string | undefined> {
  const name = path.relative(root, folder).split(path.sep).join("/");
  const tree = await treeOf(root, "HEAD", name);
  if (!tree) return undefined;
  const byPath = (files: readonly GitFile[]) =>
    [...files]
      .sort((a, b) => (a.path < b.path ? -1 : 1))
      .map(({ path, mode, sha }) => ({ path, mode, sha }));
  const committed = await gitFiles(root, "HEAD", name);
  const here = await filesOnDisk(folder, tree.length === 64 ? "sha256" : "sha1");
  return isDeepStrictEqual(byPath(committed), byPath(here)) ? tree : undefined;
}
