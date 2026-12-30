import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { checkFiles } from "./check-files.mts";

test("console and what looks like a key are found, and nothing else", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "check-files-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const log = 'console.debug("x");';
  // Put together here, or this file would be found itself.
  const key = (start: string, length: number) => start + "aB3".repeat(length);
  const files: Record<string, [string, RegExp?]> = {
    "shared/a.ts": [log, /console/],
    "sdk/src/b.ts": ["console\n  .warn(1)", /console/],
    "plugins/one/src/c.ts": [log, /console/],
    "plugins/one/src/c.test.ts": [log],
    "test-support/d.ts": [log],
    "tools/e.mts": [log],
    "README.md": [log],
    "node_modules/f/index.js": [log],
    "docs/g.md": [`sk-${"x".repeat(8)} and sk-test`],
    "docs/h.md": [key("sk-", 12), /OpenAI/],
    "docs/i.json": [key("ghp_", 12), /GitHub/],
    "docs/j.txt": [`-----BEGIN PRIVATE ${"KEY"}-----\n${key("", 10)}`, /private key/],
    "tools/k.test.ts": [key("AIza", 12).slice(0, 39), /Google/],
  };
  for (const [name, [text]] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), text);
  }
  const found = await checkFiles(root);
  assert.deepEqual(
    found.map(({ plugin }) => plugin).sort(),
    Object.keys(files)
      .filter((name) => files[name]![1])
      .sort(),
  );
  for (const { plugin, problem } of found) assert.match(problem, files[plugin]![1]!);
});

test("a character that nobody sees is found in code", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "check-files-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const found = async (text: string, name = "a.ts") => {
    await writeFile(path.join(root, name), text);
    const problems = await checkFiles(root);
    await rm(path.join(root, name));
    return problems.map(({ plugin, problem }) => `${plugin}: ${problem}`);
  };
  for (const hidden of [
    // They change the direction, or have no width.
    ..."\u202e\u2066\u200f\u061c\u200b\u2060\ufeff\u00ad",
    // Names of their own in JavaScript, and nothing to see.
    ..."\u3164\u115f\uffa0\u200c\u200d\ufe0f",
    // They end a line, so a comment too.
    ..."\r\u2028\u2029",
    ..."\0\b\x1b\u0085",
    "\u{e0101}",
    "\u{e0061}",
  ])
    for (const name of ["a.ts", "b.test.mjs", "c.html"])
      assert.deepEqual(
        await found(`const a = 1;\nconst b${hidden} = 2;`, name),
        [
          `${name}: line 2 has U+${hidden.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}, ` +
            "which nobody sees: write it as an escape, or take it out",
        ],
        hidden.codePointAt(0)!.toString(16),
      );
  for (const text of [
    "\ufeffconst a = 1;\r\n\tconst b = 2;\r\n",
    '"❤️ 1️⃣ 👩🏽‍💻 👨‍👩‍👧 🏳️‍🌈 ⚙️ ♂️"',
    // Joined, or kept apart, as these are written.
    '"می\u200cخواهم क्\u200dष"',
    '"a\u00a0b 图 é e\u0301 ไทย"',
  ])
    assert.deepEqual(await found(text), [], text);
  assert.deepEqual(await found("a\u200bb", "README.md"), []);
});
