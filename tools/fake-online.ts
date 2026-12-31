/**
 * Loaded before a command that a test starts: everything the command asks for comes from
 * the file that FAKE_ONLINE names, which has a `FakeGitHub`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fetchOf, type FakeGitHub } from "./github-fixtures";

const file = process.env.FAKE_ONLINE!;

globalThis.fetch = async (url, init) => {
  const github = JSON.parse(readFileSync(file, "utf8")) as FakeGitHub;
  try {
    return await fetchOf(github)(url, init);
  } finally {
    writeFileSync(file, JSON.stringify(github));
  }
};
