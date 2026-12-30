import assert from "node:assert/strict";
import { test } from "node:test";
import { harmless, quoted, shown, whyIn } from "./words.mts";

test("a message with the words of a stranger gives a workflow no command", () => {
  const ours = "Error: it has no name\n    at main (check.mts:1:2)";
  assert.equal(harmless(ours), ours);
  assert.equal(
    harmless("no x\n::a::\r  ::b::\r\n\u2028::c:: d::e\n##[f]"),
    "no x\n| ::a::\n| ::b::\n\n| ::c:: d::e\n## [f]",
  );
  // .NET takes this one for a space too, and JavaScript does not.
  assert.equal(harmless("a\n\u0085::b::\u0085 ::c::"), "a\n\n| ::b::\n| ::c::");
});

test("what a stranger wrote begins no line and changes no terminal", () => {
  assert.equal(shown("src/图.ts"), "src/图.ts");
  assert.equal(shown("a\n::error::b"), '"a\\n::error::b"');
  assert.equal(
    quoted("one\r\n::add-mask::x\n\n \x1b[31mred\x1b[0m\x1b]0;title\x07\t2\n##[error]x"),
    ["  | one", "  | ::add-mask::x", "  |  red\t2", "  | ## [error]x"].join("\n"),
  );
});

test("an error is its message, and a mistake in the code also where it is", () => {
  assert.equal(whyIn(new Error("no x\n::a::b")), "no x\n| ::a::b");
  assert.match(whyIn(new TypeError("x is undefined")), /^TypeError: x is undefined\n +at /);
  assert.equal(whyIn("a word"), "a word");
});
