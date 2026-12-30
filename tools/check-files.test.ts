import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { checkFiles } from "./check-files.mts";
import { hiddenProblem } from "./hidden.mts";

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
    // A letter that is an emoji, and a flag that is written with a word in tags.
    '"\u2139\ufe0f"',
    '"\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}"',
    // A word that ends in one, where no name of the code can be.
    '"می\u200c"',
    "'خواهم می\u200c '",
    "`${a} خواهم می\u200c`",
    '"خانه\u200c خواهم"',
    "// می\u200c\n",
    // Hebrew, and what ends the sentence.
    '"\u05e9\u05dc\u05d5\u05dd\u200f"',
    '"\u05e9\u05dc\u05d5\u05dd!\u200f"',
  ])
    assert.deepEqual(await found(text), [], text);
  // Another name than without it, and a word in tags that nobody sees.
  for (const text of [
    "const نام\u200c = 1;",
    "return نام\u200c;",
    "f(نام\u200c, 1)",
    "نام\u200c`a`",
    '"a\u200f"',
    '"\u05e9" + a\u200f',
    '"\u{1f3f4}\u{e0068}\u{e0069}\u{e007f}"',
  ])
    assert.equal((await found(text)).length, 1, text);
  assert.deepEqual(await found("a\u200bb", "README.md"), []);
});

test("a long file is looked through once, whatever is in it", () => {
  const letter = "ب";
  const [joiner, mark] = ["\u200c", "\u200f"];
  for (const part of [
    letter + joiner,
    letter,
    joiner,
    " ",
    "/",
    '"',
    `${letter} `,
    `${letter}!`,
    mark,
    "\u{1f469}\u200d",
    "\ufe0f",
    "\u{1f3f4}\u{e0067}",
    "1",
    "\r",
    "\n",
  ])
    for (const [before, after] of [
      ["", joiner],
      [`"${letter}`, `${letter}${joiner} x`],
    ] as const) {
      const text = before + part.repeat(100_000 / part.length) + after;
      const start = performance.now();
      hiddenProblem("a.ts", text);
      const took = performance.now() - start;
      assert.ok(took < 1000, `${JSON.stringify(part)} took ${Math.round(took)} ms`);
    }
});
