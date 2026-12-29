import assert from "node:assert/strict";
import test from "node:test";
import { ManifestError, parseManifest } from "@phi-ai/athena-plugin-sdk/athena-plugin";

import { contributionChanges } from "./contribution-changes.mts";

type Json = Record<string, unknown>;
const parse = (id: string, contributes: Json, main?: string, athenaPluginApi = "^1.1.0") => {
  const result = parseManifest(
    {
      manifestVersion: 1,
      id,
      version: "1.0.0",
      engines: { athenaPluginApi },
      meta: { name: { en: "Example" } },
      ...(main && { main }),
      contributes,
    },
    { trusted: true },
  );
  if (result instanceof ManifestError) throw result;
  return result.manifest;
};
const read = {
  name: "find",
  title: { en: "Find" },
  description: "Finds.",
  effect: "read",
  inputSchema: {
    type: "object",
    properties: { q: { type: "string" }, n: { type: "number" } },
    required: ["q"],
  },
};
const tools = (...list: Json[]) =>
  parse("community.someone.tools", { toolSummary: "Finds things.", tools: list }, "index.js");
const channel = {
  hosts: ["api.example.com"],
  fields: { token: { type: "secret", required: true } },
  pairing: { hint: { en: "Send this" } },
};
const bot = (changes: Json = {}) =>
  parse("ai.phi.bot", { imChannels: [{ id: "chat", ...channel, ...changes }] }, "index.js");
const web = {
  type: "oauth2",
  authorizationUrl: "https://a.test/authorize",
  tokenUrl: "https://a.test/token",
  scopes: ["read"],
};
const own = (auth: Json, ...actions: Json[]) =>
  parse(
    "community.someone.tasks",
    {
      toolSummary: "Tasks.",
      sources: [{ id: "tasks", name: { en: "Tasks" }, auth, actions }],
    },
    "index.js",
    "^1.2.0",
  );
const source = (service: string) => parse("ai.phi.mail", { sources: [{ service, watches: true }] });

test("what a person allowed a tool to do may not grow quietly", () => {
  const before = tools(read);
  const changes = (...after: Json[]) => contributionChanges(before, tools(...after));
  assert.deepEqual(changes(read), []);
  assert.deepEqual(changes({ ...read, description: "Finds more." }), []);
  assert.deepEqual(changes(read, { ...read, name: "look" }), []);
  assert.deepEqual(changes({ ...read, effect: "local" }), []);
  assert.deepEqual(changes({ ...read, name: "search" }), ["tool find is gone"]);
  assert.deepEqual(changes({ ...read, effect: "write" }), ["tool find now changes things"]);
  assert.deepEqual(changes(read, { ...read, name: "send", effect: "write" }), [
    "tool send is new and changes things",
  ]);
  assert.deepEqual(changes({ ...read, investigation: true }), [
    "tool find may now be used in investigations",
  ]);
  assert.deepEqual(changes(read, { ...read, name: "look", investigation: true }), [
    "tool look may now be used in investigations",
  ]);
  assert.deepEqual(
    changes({
      ...read,
      inputSchema: { ...read.inputSchema, required: ["q", "n"] },
    }),
    ["tool find now needs n"],
  );
  assert.deepEqual(contributionChanges(tools({ ...read, effect: "write" }), before), []);
});

test("a channel may not reach more quietly", () => {
  assert.deepEqual(contributionChanges(bot(), bot()), []);
  assert.deepEqual(
    contributionChanges(bot(), bot({ hosts: ["api.example.com", "other.example.com"] })),
    ["the channel now connects to other.example.com"],
  );
});

test("a plugin stays what it is", () => {
  assert.throws(() => contributionChanges(bot(), bot({ id: "other" })), /never changes/);
  assert.throws(() => contributionChanges(source("gmail"), source("outlook")), /never changes/);
  assert.throws(() => contributionChanges(tools(read), bot()), /never changes/);
  // Its accounts are kept by Athena in one case and with the plugin in the other.
  const mail = parse("ai.phi.mail", { ...own(web, read).contributes }, "index.js", "^1.2.0");
  assert.throws(() => contributionChanges(source("gmail"), mail), /never changes: source:gmail/);
  assert.throws(() => contributionChanges(mail, source("gmail")), /never changes: it has none/);
  assert.deepEqual(contributionChanges(mail, mail), []);
});

test("a key may not begin to be given to a plugin quietly", () => {
  const speech = (givenToPlugin?: boolean) =>
    parse(
      "community.someone.speech",
      {
        providers: [
          {
            id: "asr",
            name: { en: "ASR" },
            supports: ["hearLive"],
            instances: {
              fields: {
                key: {
                  type: "secret",
                  sendTo: "https://asr.example.com",
                  ...(givenToPlugin && { givenToPlugin }),
                },
              },
            },
          },
        ],
      },
      "index.js",
    );
  assert.deepEqual(contributionChanges(speech(), speech(true)), [
    "the plugin is now given the key providers.asr.key",
  ]);
  assert.deepEqual(contributionChanges(speech(true), speech(true)), []);
  assert.deepEqual(contributionChanges(speech(true), speech()), []);
});

test("a source may not sign in to more, or do more, quietly", () => {
  const before = own(web, read);
  const signIn = (auth: Json) => contributionChanges(before, own({ ...web, ...auth }, read));
  assert.deepEqual(signIn({ redirectPort: 47_123 }), []);
  assert.deepEqual(signIn({ scopes: [] }), []);
  assert.deepEqual(signIn({ scopes: ["write", "read", "share"] }), [
    "every account has to sign in again, for the scopes write, share",
  ]);
  assert.deepEqual(signIn({ tokenUrl: "https://b.test/token" }), [
    "every account has to sign in again, in another way or at another address",
  ]);
  assert.deepEqual(signIn({ clientId: "one" }), [
    "every account has to sign in again, with another client ID",
  ]);

  const changes = (...after: Json[]) => contributionChanges(before, own(web, ...after));
  const write = { ...read, name: "send", effect: "write" };
  const investigation = { objectId: ["id"], absent: ["thread", "actor"] };
  assert.deepEqual(changes(read, { ...read, name: "look" }), []);
  assert.deepEqual(changes(read, write), ["action send may now change things"]);
  assert.deepEqual(changes({ ...read, effect: "write" }), ["action find may now change things"]);
  assert.deepEqual(changes({ ...read, investigation }), [
    "action find may now be used in investigations",
  ]);
  assert.deepEqual(
    contributionChanges(own(web, write), own(web, { ...write, reachesOthers: false })),
    ["action send no longer asks each time"],
  );
  assert.deepEqual(changes({ ...read, name: "search" }), ["action find is gone"]);
  assert.deepEqual(
    changes({ ...read, inputSchema: { ...read.inputSchema, required: ["q", "n"] } }),
    ["action find now needs n"],
  );
});

test("a source may not ask for another key quietly", () => {
  const form = (fields: Json) => own({ type: "fields", fields }, read);
  const key = { type: "secret", required: true };
  assert.deepEqual(contributionChanges(form({ key }), form({ key, other: { type: "text" } })), []);
  const plan = (...options: string[]) => form({ key, plan: { type: "select", options } });
  assert.deepEqual(contributionChanges(plan("free"), plan("free", "team")), []);
  assert.deepEqual(contributionChanges(plan("free", "team"), plan("free")), [
    "every account has to sign in again, with other fields",
  ]);
  assert.deepEqual(contributionChanges(form({ key }), form({ key, more: { type: "secret" } })), [
    "the plugin is now given the key sources.more",
  ]);
  assert.deepEqual(contributionChanges(form({ key }), form({ key, more: key })), [
    "every account has to sign in again, with other fields",
    "the plugin is now given the key sources.more",
  ]);
});
