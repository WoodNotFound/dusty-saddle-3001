import assert from "node:assert/strict";
import test from "node:test";
import { caller } from "../../test-support/live-call";
import { directions } from "./live-model";

test("a model is told of the languages, and of the pace where it has no setting for it", () => {
  const { session } = caller("any");
  for (const [native, pace] of [
    [true, undefined],
    [false, 0.9],
  ] as const) {
    const text = directions(session, native);
    const [instructions, rule, data] = text.split("\n");
    assert.equal(instructions, session.instructions);
    assert.match(rule!, /^Use the language and pace preferences where natural\. /);
    assert.deepEqual(JSON.parse(data!).languages, session.languages);
    assert.equal(JSON.parse(data!).pace, pace);
    assert.doesNotMatch(text, /accent/);
  }
});
