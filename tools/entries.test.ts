import assert from "node:assert/strict";
import { test } from "node:test";
import { entryProblems } from "./entries.mts";

// Two such files are one on many computers, where a test could not write them.

test("plain names in folders are what Athena unpacks", () => {
  assert.deepEqual(entryProblems([]), []);
  assert.deepEqual(entryProblems(["a.txt", "images/a.png", "images/b/a.png", "图/é.png"]), []);
});

test("two names that are one on some computers are refused", () => {
  for (const [one, other] of [
    ["images/a.png", "images/A.png"],
    ["images/é.png", "images/e\u0301.png"],
    ["images/É.png", "images/e\u0301.png"],
    ["images/a.png", "images/a.png"],
    // A long s and a final sigma, whose small letters differ. A Mac takes them for one.
    ["athena-plugin.json", "athena-plugin.j\u017fon"],
    ["images/\u03c3.png", "images/\u03c2.png"],
    // On one computer that is one folder, and on another two.
    ["images/a.png", "Images/b.png"],
    // A file and a folder.
    ["images/a", "images/A/b.png"],
  ] as const)
    for (const names of [
      [one, other],
      [other, one],
    ])
      assert.match(entryProblems(names).join("\n"), /are the same name/, names.join(" "));
  // Each folder once, however much is in it.
  assert.equal(entryProblems(["ui/a", "UI/b", "UI/c", "UI/d"]).length, 1);
});

test("a name that Athena leaves out or stops at is refused", () => {
  for (const name of [
    "",
    "/a",
    "a//b",
    "a/../b",
    "./a",
    "a\\b",
    "C:/a",
    "c:a",
    "a\0b",
    "a\nb",
    "a\ufffdb",
    "a\ud800b",
    "__MACOSX/a",
    "images/._a.png",
  ])
    assert.match(entryProblems([name]).join("\n"), /is no name for a file/, JSON.stringify(name));
  // Nothing in a name begins a line of its own in what the tools say.
  assert.equal(entryProblems(["a\n::error::b"]).join("").includes("\n"), false);
});

test("a name or a path that is too long for a disk is refused", () => {
  // A name counts in bytes, of which this letter has three, and a path in characters.
  for (const [right, wrong, words] of [
    [`images/${"图".repeat(85)}`, `images/${"图".repeat(86)}`, /a name of over 255 bytes$/],
    [`${"图".repeat(85)}/a`, `${"图".repeat(86)}/a`, /a name of over 255 bytes$/],
    ["图/".repeat(89) + "ab", "图/".repeat(89) + "abc", /^图\/[图/]+… is a path of over 180 char/],
  ] as const) {
    assert.deepEqual(entryProblems([right]), []);
    const [problem, ...more] = entryProblems([wrong]);
    assert.match(problem ?? "", words);
    assert.ok(problem!.length < 100);
    assert.deepEqual(more, []);
  }
});

test("folders count for the limit of 10,000 too", () => {
  const files = (count: number) => Array.from({ length: count }, (_, at) => `ui/${at}`);
  assert.deepEqual(entryProblems(files(9_999)), []);
  assert.deepEqual(entryProblems(files(10_000)), [
    "there are 10001 files and folders, and Athena takes 10000",
  ]);
});
