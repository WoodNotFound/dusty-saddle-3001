import assert from "node:assert/strict";
import { test } from "node:test";
import { quoted, shown } from "./words.mts";

test("what a stranger wrote begins no line and changes no terminal", () => {
  assert.equal(shown("src/图.ts"), "src/图.ts");
  assert.equal(shown("a\n::error::b"), '"a\\n::error::b"');
  assert.equal(
    quoted("one\r\n::add-mask::x\n\n \x1b[31mred\x1b[0m\x1b]0;title\x07\t2\n##[error]x"),
    ["  | one", "  | ::add-mask::x", "  |  red\t2", "  | ## [error]x"].join("\n"),
  );
});
