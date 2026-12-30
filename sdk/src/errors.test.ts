import assert from "node:assert/strict";
import { test } from "node:test";
import { isErrorNamed, SourceSignInNeeded } from "./errors";

test("a source's need to sign in is known by its name, whoever's copy threw it", () => {
  assert.ok(isErrorNamed(new SourceSignInNeeded(), "SourceSignInNeeded"));
  assert.equal(new SourceSignInNeeded("The key was withdrawn.").message, "The key was withdrawn.");
  assert.equal(isErrorNamed(new Error("SourceSignInNeeded"), "SourceSignInNeeded"), false);
});
