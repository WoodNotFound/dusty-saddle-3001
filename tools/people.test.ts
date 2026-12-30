import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMaintainers, parseOwners } from "./people.mts";

const ada = { login: "ada", id: 11 };

test("people are a list of names and numbers, and nothing else", () => {
  assert.deepEqual(parseOwners(JSON.stringify({ owners: [ada] })), [ada]);
  assert.deepEqual(parseMaintainers(JSON.stringify([ada, { login: "Bob-2", id: 12 }])), [
    ada,
    { login: "Bob-2", id: 12 },
  ]);
  for (const [people, words] of [
    ["ada", /a list of people/],
    [[], /a list of people/],
    [{ ada: 11 }, /a list of people/],
    [[null], /login and an id/],
    [[{ login: "ada" }], /login and an id/],
    [[{ ...ada, id: "11" }], /login and an id/],
    [[{ ...ada, id: 0 }], /login and an id/],
    [[{ ...ada, id: 1.5 }], /login and an id/],
    [[{ ...ada, login: "ada\n::error::" }], /login and an id/],
    [[{ ...ada, admin: true }], /login and an id/],
    [[ada, { login: "eve", id: 11 }], /11 is there twice/],
  ] as const) {
    assert.throws(() => parseOwners(JSON.stringify({ owners: people })), words);
    assert.throws(() => parseMaintainers(JSON.stringify(people)), words);
  }
  assert.throws(() => parseOwners("{"), /owners\.json is not JSON/);
  assert.throws(() => parseOwners(JSON.stringify([ada])), /owners\.json/);
  assert.throws(() => parseOwners(JSON.stringify({ owners: [ada], teams: [] })), /owners\.json/);
});
