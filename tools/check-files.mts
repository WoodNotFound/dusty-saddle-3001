import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { gitFiles, readBlobs } from "./git-files.mts";
import { hiddenProblem } from "./hidden.mts";
import { shown } from "./words.mts";

export interface Problem {
  /** The plugin's folder, or the file. */
  plugin: string;
  problem: string;
}

/** Looks like a real key. Test values are written so that they do not. */
const SECRETS: readonly [string, RegExp][] = [
  ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----\s+[A-Za-z0-9+/=]{20}/],
  ["an OpenAI or Anthropic key", /\bsk-(?:proj-|ant-|or-)?[A-Za-z0-9_-]{32,}/],
  ["a Google key", /\bAIza[A-Za-z0-9_-]{35}/],
  ["an AWS key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ["a GitHub token", /\b(?:gh[oprsu]_[A-Za-z0-9]{36}|github_pat_\w{50})/],
  ["a Slack token", /\bxox[abeoprs]-[A-Za-z0-9-]{20,}/],
  ["a Groq key", /\bgsk_[A-Za-z0-9]{40,}/],
  ["a Hugging Face token", /\bhf_[A-Za-z0-9]{30,}/],
  ["an xAI key", /\bxai-[A-Za-z0-9]{40,}/],
  ["a signed token", /\beyJ[\w-]{15,}\.eyJ[\w-]{15,}\.[\w-]{20,}/],
];

/**
 * No code of a plugin writes to the console, where Athena's log does not see
 * it, no code has a character that nobody sees, and no file has something that
 * looks like a key.
 */
export async function checkFiles(root: string): Promise<Problem[]> {
  const problems: Problem[] = [];
  for (const file of await sourceFiles(root))
    problems.push(...textProblems(file, await readFile(path.join(root, file), "utf8")));
  return problems;
}

/** The same of every file that is committed, as it is in the commit. */
export async function checkCommit(repository: string, commit: string): Promise<Problem[]> {
  // A submodule has no text here.
  const files = (await gitFiles(repository, commit)).filter(({ mode }) => mode !== "160000");
  const texts = await readBlobs(repository, files);
  return files.flatMap(({ path: file }, at) => textProblems(file, texts[at]!.toString()));
}

function textProblems(file: string, text: string): Problem[] {
  const problems: string[] = [];
  if (isPluginCode(file) && /\bconsole\s*\.\s*\w/.test(text))
    problems.push("it uses console; write to api.log");
  const hidden = hiddenProblem(file, text);
  if (hidden) problems.push(hidden);
  for (const [what, pattern] of SECRETS)
    if (pattern.test(text)) problems.push(`it has what looks like ${what}`);
  return problems.map((problem) => ({ plugin: shown(file), problem }));
}

/** Code that runs in Athena, not the tools, the tests or their helpers. */
const isPluginCode = (file: string) =>
  /\.[cm]?[jt]sx?$/.test(file) &&
  !/\.test\.[cm]?[jt]sx?$/.test(file) &&
  !/^(?:tools|release|scripts|test-support|docs|\.github)\//.test(file);

async function sourceFiles(root: string, below = ""): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(path.join(root, below), {
    withFileTypes: true,
  })) {
    const name = below ? `${below}/${entry.name}` : entry.name;
    if (["node_modules", "dist", ".git", ".cache"].includes(entry.name)) continue;
    if (entry.isDirectory()) found.push(...(await sourceFiles(root, name)));
    else if (entry.isFile()) found.push(name);
  }
  return found.sort();
}
