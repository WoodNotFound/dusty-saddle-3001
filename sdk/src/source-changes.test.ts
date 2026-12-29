import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  PluginManifest,
  SourceAction,
  SourceAuth,
  SourceDeclaration,
  SourceField,
} from "./athena-plugin";
import { signInChange, sourceChanges } from "./source-changes";

const fields = (all: Record<string, SourceField>): SourceAuth => ({ type: "fields", fields: all });
const web = (changes: Partial<Extract<SourceAuth, { type: "oauth2" }>> = {}): SourceAuth => ({
  type: "oauth2",
  authorizationUrl: "https://tasks.example.com/authorize",
  tokenUrl: "https://tasks.example.com/token",
  scopes: ["read", "write"],
  clientId: "one",
  redirectPort: 47_123,
  ...changes,
});
const key: SourceField = { type: "secret", required: true };
const text: SourceField = { type: "text" };
const plan = (...options: Extract<SourceField, { type: "select" }>["options"]): SourceAuth =>
  fields({ plan: { type: "select", options } });

const action = (changes: Partial<SourceAction> = {}): SourceAction => ({
  name: "act",
  title: { en: "Act" },
  description: "Acts.",
  effect: "read",
  inputSchema: { type: "object" },
  ...changes,
});
const marks = { objectId: ["id"], absent: ["thread" as const, "actor" as const] };
const manifest = (contributes: PluginManifest["contributes"]): PluginManifest => ({
  manifestVersion: 1,
  id: "community.someone.tasks",
  version: "1.0.0",
  engines: { athenaPluginApi: "^1.2.0" },
  meta: { name: { en: "Tasks" } },
  main: "index.js",
  contributes,
});
const own = (auth: SourceAuth, ...actions: SourceAction[]) =>
  manifest({
    toolSummary: "Tasks.",
    sources: [{ id: "tasks", name: { en: "Tasks" }, auth, actions, watches: false }],
  });

for (const [name, before, after, expected] of [
  ["nothing", web(), web(), undefined],
  ["scopes in another order", web(), web({ scopes: ["write", "read"] }), undefined],
  ["fewer scopes", web(), web({ scopes: ["read"] }), undefined],
  ["another port", web(), web({ redirectPort: 47_124 }), undefined],
  ["no fixed port", web(), web({ redirectPort: undefined }), undefined],
  [
    "a new scope",
    web(),
    web({ scopes: ["read", "share", "write"] }),
    { why: "scopes", scopes: ["share"] },
  ],
  [
    "another page to sign in on",
    web(),
    web({ authorizationUrl: "https://other.example.com/authorize" }),
    { why: "sign-in" },
  ],
  [
    "another address for the tokens",
    web(),
    web({ tokenUrl: "https://other.example.com/token" }),
    { why: "sign-in" },
  ],
  [
    "another address and a new scope",
    web(),
    web({ tokenUrl: "https://other.example.com/token", scopes: ["read", "share"] }),
    { why: "sign-in", scopes: ["share"] },
  ],
  ["another client", web(), web({ clientId: "two" }), { why: "client" }],
  ["the person's own client", web(), web({ clientId: undefined }), { why: "client" }],
  ["the author's client", web({ clientId: undefined }), web(), { why: "client" }],
  ["a page instead of a key", fields({ key }), web(), { why: "sign-in" }],
  ["a key instead of a page", web(), fields({ key }), { why: "sign-in" }],
  ["the same form", fields({ key, text }), fields({ text, key }), undefined],
  [
    "another label",
    fields({ key }),
    fields({ key: { ...key, label: { en: "API key" } } }),
    undefined,
  ],
  ["a new optional field", fields({ key }), fields({ key, text }), undefined],
  ["a field that is gone", fields({ key, text }), fields({ key }), undefined],
  ["a key that is gone", fields({ key, text }), fields({ text }), undefined],
  ["a key that may be left out", fields({ key }), fields({ key: { type: "secret" } }), undefined],
  [
    "a new required field",
    fields({ key }),
    fields({ key, text: { ...text, required: true } }),
    { why: "fields" },
  ],
  [
    "a field that must be filled in now",
    fields({ key, text }),
    fields({ key, text: { ...text, required: true } }),
    { why: "fields" },
  ],
  // What was typed as a key may not turn up as a text.
  ["a key that is a text now", fields({ key }), fields({ key: text }), { why: "fields" }],
  [
    "a text that is a key now",
    fields({ text }),
    fields({ text: { type: "secret" } }),
    { why: "fields" },
  ],
  [
    "a text that is an address now",
    fields({ text }),
    fields({ text: { type: "url" } }),
    { why: "fields" },
  ],
  [
    "an address that is a text now",
    fields({ text: { type: "url" } }),
    fields({ text }),
    { why: "fields" },
  ],
  ["a text that is a choice now", fields({ plan: text }), plan("free"), { why: "fields" }],
  ["a choice that has lost an option", plan("free", "team"), plan("free"), { why: "fields" }],
  ["a choice with another value", plan("free"), plan("none"), { why: "fields" }],
  ["a choice with a new option", plan("free"), plan("team", "free"), undefined],
  [
    "a choice with another label",
    plan("free"),
    plan({ value: "free", label: { en: "Free" } }),
    undefined,
  ],
  ["a choice that is gone", plan("free"), fields({}), undefined],
  [
    "a required field with the name of what every object has",
    fields({ key }),
    fields({ key, constructor: { type: "text", required: true } }),
    { why: "fields" },
  ],
] as [string, SourceAuth, SourceAuth, ReturnType<typeof signInChange>][])
  test(`${name}: ${expected ? "sign in again" : "what was signed in with is still good"}`, () => {
    assert.deepEqual(signInChange(before, after), expected);
    assert.deepEqual(
      sourceChanges(own(before, action()), own(after, action())),
      expected ? [{ kind: "sign-in-again", ...expected }] : [],
    );
  });

test("what the actions may do more is told", () => {
  const changes = (before: SourceAction[], after: SourceAction[]) =>
    sourceChanges(own(web(), ...before), own(web(), ...after));
  const read = action();
  const write = action({ effect: "write" });
  const quiet = action({ effect: "write", reachesOthers: false });
  const looks = action({ investigation: marks });
  const is = (...kinds: string[]) => kinds.map((kind) => ({ kind, action: "act" }));
  assert.deepEqual(changes([read], [read]), []);
  assert.deepEqual(changes([], [read]), []);
  assert.deepEqual(changes([read], []), []);
  assert.deepEqual(changes([], [write]), is("new-write"));
  assert.deepEqual(changes([read], [write]), is("new-write"));
  assert.deepEqual(changes([write], [write]), []);
  assert.deepEqual(changes([write], [read]), []);
  assert.deepEqual(changes([], [looks]), is("new-investigation"));
  assert.deepEqual(changes([read], [looks]), is("new-investigation"));
  assert.deepEqual(changes([looks], [looks]), []);
  assert.deepEqual(changes([looks], [read]), []);
  assert.deepEqual(changes([write], [quiet]), is("asks-less"));
  assert.deepEqual(changes([quiet], [quiet]), []);
  assert.deepEqual(changes([quiet], [write]), []);
  // The person is told both: it is new, and it will not ask each time.
  assert.deepEqual(changes([], [quiet]), is("new-write", "asks-less"));
});

test("accounts that begin to be watched are told, for either kind of source", () => {
  const watching = (watches: boolean, source: object = { service: "mail" }) =>
    manifest({ sources: [{ ...source, watches } as SourceDeclaration] } as never);
  const its = own(web()).contributes.sources![0];
  for (const source of [undefined, its]) {
    assert.deepEqual(sourceChanges(watching(false, source), watching(true, source)), [
      { kind: "now-watches" },
    ]);
    assert.deepEqual(sourceChanges(watching(true, source), watching(false, source)), []);
    assert.deepEqual(sourceChanges(watching(true, source), watching(true, source)), []);
  }
  const model = manifest({ providers: [] });
  assert.deepEqual(sourceChanges(model, model), []);
});
