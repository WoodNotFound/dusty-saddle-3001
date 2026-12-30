import assert from "node:assert/strict";
import { test } from "node:test";
import { harmless, quoted, shown } from "./words.mts";

test("a message with the words of a stranger gives a workflow no command", () => {
  const ours = "Error: it has no name\n    at main (check.mts:1:2)";
  assert.equal(harmless(ours), ours);
  assert.equal(
    harmless("no x\n::a::\r  ::b::\r\n\u2028::c:: d::e\n##[f]"),
    "no x\n| ::a::\n| ::b::\n\n| ::c:: d::e\n## [f]",
  );
});

test("what a stranger wrote begins no line and changes no terminal", () => {
  assert.equal(shown("src/图.ts"), "src/图.ts");
  assert.equal(shown("a\n::error::b"), '"a\\n::error::b"');
  assert.equal(
    quoted("one\r\n::add-mask::x\n\n \x1b[31mred\x1b[0m\x1b]0;title\x07\t2\n##[error]x"),
    ["  | one", "  | ::add-mask::x", "  |  red\t2", "  | ## [error]x"].join("\n"),
  );
});
