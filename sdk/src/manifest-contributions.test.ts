import assert from "node:assert/strict";
import test from "node:test";
import {
  ManifestError,
  ownSourceOf,
  parseManifest,
  pluginActions,
  pluginBinding,
  pluginKind,
  providersOf,
  savesValue,
  secretsGivenToPlugin,
  type PluginManifest,
} from "./athena-plugin";

type Json = Record<string, unknown>;
const base = (id: string, rest: Json): Json => ({
  manifestVersion: 1,
  id,
  version: "1.0.0",
  engines: { athenaPluginApi: "^1.1.0" },
  meta: { name: { en: "Example" } },
  ...rest,
});
const rate = {
  name: "get_rate",
  title: { en: "Get exchange rate", zh_CN: "查汇率" },
  description: "Returns today's rate between two currencies.",
  effect: "read",
  inputSchema: {
    type: "object",
    properties: { from: { type: "string" }, to: { type: "string" } },
    required: ["from", "to"],
  },
};
const tools = (changes: Json = {}, contributes: Json = {}, root: Json = {}) =>
  base("community.someone.exchange-rate", {
    main: "tools.js",
    settings: {
      apiKey: {
        type: "secret",
        sendTo: "https://api.example.com",
        required: true,
      },
    },
    contributes: {
      toolSummary: "Look up currency exchange rates.",
      tools: [{ ...rate, ...changes }],
      ...contributes,
    },
    ...root,
  });
const source = (changes: Json = {}, root: Json = {}) =>
  base("ai.phi.gmail", {
    meta: { name: { en: "Gmail" }, category: "mail" },
    contributes: { sources: [{ service: "gmail", watches: true, ...changes }] },
    ...root,
  });
const channel = {
  id: "telegram",
  hosts: ["api.telegram.org"],
  fields: {
    token: {
      type: "secret",
      required: true,
      label: { en: "Bot token", zh_CN: "机器人 token" },
    },
  },
  pairing: { hint: { en: "Open the bot and send this" }, prefix: "/start " },
  problems: { "telegram-401": { en: "The token no longer works." } },
};
const bot = (changes: Json = {}, root: Json = {}) =>
  base("ai.phi.telegram-bot", {
    main: "bot.js",
    contributes: { imChannels: [{ ...channel, ...changes }] },
    ...root,
  });
const find = {
  name: "find_tasks",
  title: { en: "Find tasks", zh_CN: "查找待办" },
  description: "Returns the tasks that match a text.",
  effect: "read",
  investigation: {
    records: "tasks",
    objectId: ["id"],
    link: ["url"],
    actor: ["creator.id", "owner.id"],
    absent: ["thread"],
  },
  inputSchema: { type: "object", properties: { text: { type: "string" } } },
};
const add = {
  name: "add_task",
  title: { en: "Add a task" },
  description: "Adds a task to the person's own list.",
  effect: "write",
  reachesOthers: false,
  inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
};
const invite = {
  ...add,
  name: "share_list",
  title: { en: "Share a list" },
  reachesOthers: undefined,
};
const keyAuth = {
  type: "fields",
  fields: {
    server: { type: "url", label: { en: "Server" }, default: "https://tasks.example.com" },
    plan: { type: "select", options: ["free", { value: "team", label: { en: "Team" } }] },
    team: { type: "text", description: { en: "Its short name" } },
    apiKey: { type: "secret", required: true, label: { en: "API key" } },
  },
};
const webAuth = {
  type: "oauth2",
  authorizationUrl: "https://tasks.example.com/oauth/authorize?access_type=offline",
  tokenUrl: "https://tasks.example.com/oauth/token",
  scopes: ["tasks:read", "tasks:write"],
  clientId: "athena-example",
  redirectPort: 47_123,
};
/** A source with its own code. */
const own = (changes: Json = {}, root: Json = {}, contributes: Json = {}) =>
  base("community.someone.tasks", {
    engines: { athenaPluginApi: "^1.2.0" },
    main: "source.js",
    contributes: {
      toolSummary: "Find and add tasks.",
      sources: [
        { id: "tasks", name: { en: "Tasks" }, auth: keyAuth, actions: [find, add], ...changes },
      ],
      ...contributes,
    },
    ...root,
  });
const settings = {
  guide: {
    type: "steps",
    label: { en: "Create an app" },
    items: [{ en: "Open the console" }, { en: "Copy both values below" }],
    link: {
      label: { en: "Open the console" },
      url: "https://example.com/console",
    },
  },
  intro: {
    type: "copy",
    label: { en: "App description" },
    text: "Athena assistant",
  },
  appId: { type: "text", label: { en: "App ID" }, required: true },
  secret: {
    type: "secret",
    label: { en: "App secret" },
    sendTo: "https://api.example.com",
  },
  state: { type: "status", action: "usage" },
  resync: { type: "button", label: { en: "Sync again" }, action: "resync" },
};

function parsed(json: Json, mode?: "load"): PluginManifest {
  const result = parseManifest(json, { trusted: true, mode });
  if (result instanceof ManifestError) throw new Error(`${result.code}: ${result.message}`);
  return result.manifest;
}
function refused(json: Json, code: string, what = code) {
  // What was refused at install never starts either.
  for (const mode of ["install", "load"] as const) {
    const result = parseManifest(json, { trusted: true, mode });
    assert.ok(result instanceof ManifestError, `${what} (${mode})`);
    assert.equal(result.code, code, `${what}: ${result.message}`);
  }
}

test("a plugin that brings tools", () => {
  const manifest = parsed(tools());
  assert.equal(pluginKind(manifest), "tool");
  assert.deepEqual(providersOf(manifest), []);
  assert.deepEqual(manifest.contributes.tools, [rate]);
  assert.equal(manifest.contributes.toolSummary, "Look up currency exchange rates.");
  assert.deepEqual(pluginActions(manifest), [
    { name: "get_rate", title: rate.title, effect: "read" },
  ]);
  assert.equal(pluginBinding(manifest), undefined);
  assert.deepEqual(pluginActions(parsed(tools({ investigation: true })))[0]?.investigation, true);
});

test("a plugin for a service Athena connects has no code of its own", () => {
  const manifest = parsed(source());
  assert.equal(pluginKind(manifest), "source");
  assert.equal(manifest.main, undefined);
  assert.equal(manifest.meta.category, "mail");
  assert.deepEqual(manifest.contributes.sources, [{ service: "gmail", watches: true }]);
  assert.equal(pluginBinding(manifest), "source:gmail");
  assert.equal(parsed(source({ watches: undefined })).contributes.sources?.[0].watches, false);
  refused(source({}, { main: "source.js" }), "invalid_main");
});

test("a plugin that brings an IM channel", () => {
  const manifest = parsed(bot());
  assert.equal(pluginKind(manifest), "im");
  assert.deepEqual(manifest.contributes.imChannels, [channel]);
  assert.equal(pluginBinding(manifest), "im:telegram");
});

test("only Phi's plugins name a service or a channel", () => {
  const community = { id: "community.someone.chat" };
  refused(source({}, community), "service_not_allowed");
  refused(bot({}, community), "channel_id_not_allowed");
  const { id: _, ...own } = channel;
  const manifest = parsed(bot({}, { ...community, contributes: { imChannels: [own] } }));
  // Its channel is the plugin, so it cannot stand for another's bots.
  assert.equal(pluginBinding(manifest), "im:community.someone.chat");
});

test("a plugin brings one kind of thing, and code unless Athena has it", () => {
  const both = tools();
  (both.contributes as Json).providers = [];
  assert.ok(parseManifest(both, { trusted: true, mode: "install" }) instanceof ManifestError);
  refused(tools({}, {}, { main: undefined }), "invalid_main");
  refused(bot({}, { main: undefined }), "invalid_main");
  refused(source({}, { contributes: { sources: [] } }), "invalid_contributes");
});

test("a tool says what it does, in a form that can be shown and checked", () => {
  for (const changes of [
    { effect: undefined },
    { effect: "readonly" },
    { name: "GetRate" },
    { name: "a".repeat(33) },
    { name: "1st" },
    { title: { zh_CN: "查汇率" } },
    { title: undefined },
    { description: "" },
    { description: "x".repeat(1001) },
    { investigation: true, effect: "write" },
    { investigation: "yes" },
    { inputSchema: undefined },
    { inputSchema: { type: "string" } },
    { inputSchema: { type: "object", $ref: "https://example.com/schema" } },
    {
      inputSchema: {
        type: "object",
        properties: { a: { items: [{ $ref: "other.json#/x" }] } },
      },
    },
    { inputSchema: { type: "object", description: "x".repeat(16_385) } },
  ])
    refused(tools(changes), "invalid_tool", JSON.stringify(changes));
  for (const contributes of [
    { tools: [rate, rate] },
    { tools: [] },
    {
      tools: Array.from({ length: 33 }, (_, i) => ({ ...rate, name: `t${i}` })),
    },
    { toolSummary: undefined },
    { toolSummary: "Two\nlines" },
    { toolSummary: "x".repeat(201) },
  ])
    refused(tools({}, contributes), "invalid_tool", JSON.stringify(contributes));
  parsed(
    tools({
      inputSchema: {
        type: "object",
        properties: { a: { $ref: "#/$defs/a" }, $ref: { type: "string" } },
        $defs: { a: { type: "string" } },
      },
    }),
  );
});

test("a schema that could not be used is refused before anybody installs it", () => {
  const schema = (rest: Json) => tools({ inputSchema: { type: "object", ...rest } });
  const a = (one: unknown) => ({ properties: { a: one } });
  for (const rest of [
    a({ type: "string", pattern: "(" }),
    { patternProperties: { "[": { type: "string" } } },
    a({ type: "strin" }),
    a({ type: ["string", "nil"] }),
    a({ items: { type: "text" } }),
    a({ $ref: "#/$defs/gone" }),
    a({ $ref: "#gone" }),
    a({ anyOf: [{ type: "string" }, { $ref: "#/$defs/gone" }] }),
    a("string"),
    a({ type: [] }),
    a({ enum: "abc" }),
    a({ enum: [] }),
    a({ anyOf: { type: "string" } }),
    a({ oneOf: [] }),
    a({ $ref: 5 }),
    a({ properties: [{ type: "string" }] }),
    a({ properties: null }),
    a({ required: true }),
    { required: "city" },
    { $defs: [] },
    { dependentSchemas: { a: { $ref: "#" } } },
    { dependencies: { a: { $ref: "#" } } },
    {
      ...a({ $recursiveRef: "#/$defs/s" }),
      $defs: { s: { $recursiveRef: "#/$defs/s" } },
    },
    { ...a({ $ref: "#/$defs/s" }), $defs: { s: { $ref: "#/$defs/s" } } },
    {
      ...a({ $ref: "#/$defs/s" }),
      $defs: {
        s: { anyOf: [{ $ref: "#n" }] },
        n: { $anchor: "n", not: { $ref: "#/$defs/s" } },
      },
    },
    // Model services refuse these at the top, and with it the whole request.
    { anyOf: [{ required: ["a"] }] },
    { oneOf: [{ required: ["a"] }] },
    { allOf: [{ required: ["a"] }] },
    { not: { required: ["a"] } },
    { enum: [{}] },
  ])
    refused(schema(rest), "invalid_tool", JSON.stringify(rest));
  for (const rest of [
    a({ type: ["string", "null"], pattern: "^\\p{L}+$" }),
    a(true),
    a({ anyOf: [{ type: "string" }, { type: "number" }] }),
    a({ $ref: "#" }),
    // A tree: each step goes one level into the value.
    {
      ...a({ $ref: "#/$defs/n" }),
      required: [],
      $defs: { n: { properties: { of: { items: { $ref: "#/$defs/n" } } } } },
    },
    a({ dependencies: { b: ["c"] } }),
    { ...a({ $ref: "#name" }), $defs: { n: { $anchor: "name" } } },
    { ...a({ $ref: "#/$defs/a~1b%20c" }), $defs: { "a/b c": {} } },
    // Only names and values here, whatever they look like.
    a({ default: { type: "x", pattern: "(" }, enum: [{ $ref: "#/gone" }] }),
    { properties: { type: { type: "string" }, pattern: {}, not: {} } },
  ])
    parsed(schema(rest));
});

test("a channel says what it needs, where it connects and how to pair", () => {
  for (const changes of [
    { fields: { name: { type: "text", label: { en: "Name" } } } },
    { hosts: ["https://api.telegram.org"] },
    { hosts: ["api.telegram.org/bot"] },
    { hosts: ["127.0.0.1"] },
    { hosts: [] },
    { hosts: Array.from({ length: 17 }, (_, i) => `h${i}.example.com`) },
    { pairing: undefined },
    { pairing: { hint: { zh_CN: "发送" } } },
    { pairing: { hint: { en: "Send" }, prefix: "/begin " } },
    { problems: { "Bad code": { en: "x" } } },
    { problems: { gone: { ja: "x" } } },
    { appLink: { label: { en: "Open" }, show: "never" } },
    { setup: { hint: "text" } },
    { id: "Telegram" },
  ])
    refused(bot(changes), "invalid_channel", JSON.stringify(changes));
  const more = {
    appLink: { label: { en: "Open" }, show: "always" },
    setup: { hint: { en: "Name it" } },
  };
  assert.deepEqual(parsed(bot(more)).contributes.imChannels?.[0], {
    ...channel,
    ...more,
  });
  const token = channel.fields.token;
  refused(bot({ fields: { token: { ...token, sendTo: "https://x.example" } } }), "invalid_field");
  refused(
    bot({ fields: { token, go: { type: "button", action: "go" } } }),
    "unsupported_field_type",
  );
  parsed(bot({ fields: { token, guide: settings.guide, intro: settings.intro } }));
});

test("settings can explain, copy, ask and place a list", () => {
  const manifest = parsed(tools({}, {}, { settings }));
  assert.deepEqual(manifest.settings, settings);
  assert.deepEqual(
    Object.entries(manifest.settings!)
      .filter(([, field]) => savesValue(field))
      .map(([key]) => key),
    ["appId", "secret"],
  );
  const { guide } = settings;
  for (const field of [
    { ...guide, items: [] },
    { ...guide, items: Array(11).fill({ en: "Step" }) },
    { ...guide, items: [{ zh_CN: "步骤" }] },
    { ...guide, link: { ...guide.link, url: "http://example.com" } },
    { ...guide, link: { ...guide.link, url: "javascript:alert(1)" } },
    { ...guide, link: { url: "https://example.com" } },
    { type: "copy" },
    { type: "copy", text: "x".repeat(4001) },
    { type: "button", label: { en: "Go" } },
    { type: "button", label: { en: "Go" }, action: "a b" },
    { type: "status" },
    { type: "list", of: "models" },
    { type: "copy", text: "x", required: true },
  ])
    refused(tools({}, {}, { settings: { field } }), "invalid_field", JSON.stringify(field));
});

test("a choice that must be made has something to choose, unless it is installed already", () => {
  const manifest = tools(
    {},
    {},
    { settings: { plan: { type: "select", options: [], required: true } } },
  );
  const refusal = parseManifest(manifest);
  assert.ok(refusal instanceof ManifestError);
  assert.equal(refusal.code, "invalid_field");
  assert.ok(!(parseManifest(manifest, { mode: "load" }) instanceof Error));
});

test("a list is placed once, for what the plugin has", () => {
  const list = (of: string) => ({ list: { type: "list", of } });
  parsed(source({}, { settings: list("accounts") }));
  parsed(bot({}, { settings: list("bots") }));
  refused(source({}, { settings: list("bots") }), "invalid_field");
  refused(bot({}, { settings: list("accounts") }), "invalid_field");
  refused(tools({}, {}, { settings: list("accounts") }), "invalid_field");
  refused(bot({}, { settings: { ...list("bots"), again: list("bots").list } }), "invalid_field");
});

test("a new kind's settings must have English, a model plugin's are read as before", () => {
  const settings = { region: { type: "text", label: { ja: "地域" } } };
  refused(tools({}, {}, { settings }), "invalid_field");
  parsed(
    base("community.someone.models", {
      main: "index.js",
      settings,
      contributes: { providers: [] },
    }),
  );
});

test("each kind has its own small headings, and any other is `other`", () => {
  const category = (json: Json, name: string) =>
    parsed({ ...json, meta: { name: { en: "Example" }, category: name } }).meta.category;
  assert.equal(category(tools(), "search"), "search");
  assert.equal(category(tools(), "vendor"), "other");
  assert.equal(category(source(), "files"), "files");
  assert.equal(category(source(), "search"), "other");
  assert.equal(category(bot(), "search"), undefined);
});

test("a plugin is given a key only where its manifest says so", () => {
  const parse = (settings: Json, contributes?: Json) =>
    parseManifest(tools({}, {}, { settings, ...(contributes && { contributes }) }));
  const sendTo = "https://asr.example.com";
  const manifest = (value: ReturnType<typeof parseManifest>) => {
    if (value instanceof ManifestError) throw value;
    return value.manifest;
  };
  assert.deepEqual(
    secretsGivenToPlugin(
      manifest(
        parse({
          first: { type: "secret", sendTo },
          second: {
            type: "secret",
            sendTo,
            givenToPlugin: true,
            label: { en: "Secret key" },
          },
          third: { type: "secret", sendTo, givenToPlugin: false },
        }),
      ),
    ),
    [{ name: "settings.second", label: { en: "Secret key" } }],
  );
  const fields = {
    id: { type: "text" },
    key: { type: "secret", sendTo, givenToPlugin: true },
  };
  assert.deepEqual(
    secretsGivenToPlugin(
      manifest(
        parse(
          {},
          {
            providers: [
              {
                id: "asr",
                name: { en: "ASR" },
                supports: ["hearLive"],
                instances: { fields },
              },
            ],
          },
        ),
      ),
    ),
    [{ name: "providers.asr.key" }],
  );
  // A bot connects by itself: it has always been given its keys.
  const telegram = parseManifest(bot(), { trusted: true });
  assert.deepEqual(secretsGivenToPlugin(manifest(telegram)), [
    {
      name: "imChannels.telegram.token",
      label: { en: "Bot token", zh_CN: "机器人 token" },
    },
  ]);
  for (const field of [
    { type: "secret", sendTo, givenToPlugin: "yes" },
    { type: "text", givenToPlugin: true },
    { type: "secret", givenToPlugin: true },
  ])
    assert.ok(parse({ field }) instanceof ManifestError, JSON.stringify(field));
});

/** Refused with this code, although the same with only that put right is taken. */
function refusedUnlike(bad: Json, good: Json, code: string, what: string) {
  parsed(good);
  parsed(good, "load");
  refused(bad, code, what);
}

test("a plugin brings its own source, with the code for it", () => {
  const manifest = parsed(own());
  assert.equal(pluginKind(manifest), "source");
  assert.equal(manifest.main, "source.js");
  assert.equal(manifest.contributes.toolSummary, "Find and add tasks.");
  const tasks = {
    id: "tasks",
    name: { en: "Tasks" },
    auth: keyAuth,
    actions: [find, add],
    watches: false,
  };
  assert.deepEqual(manifest.contributes.sources, [tasks]);
  assert.deepEqual(ownSourceOf(manifest), tasks);
  // It stands for no accounts but its own, whatever it calls itself.
  assert.equal(pluginBinding(parsed(own({ id: "gmail" }))), undefined);
  const web = ownSourceOf(parsed(own({ auth: webAuth, watches: false })))!;
  assert.deepEqual(web.auth, webAuth);
  const { clientId: _, redirectPort: __, ...least } = webAuth;
  assert.deepEqual(ownSourceOf(parsed(own({ auth: least })))!.auth, least);
  assert.equal(ownSourceOf(parsed(source())), undefined);
  // Phi's plugins may bring one too.
  parsed(own({}, { id: "ai.phi.tasks" }));
});

test("what the actions of a source do is told as of tools, without the marks", () => {
  assert.deepEqual(pluginActions(parsed(own())), [
    { name: "find_tasks", title: find.title, effect: "read", investigation: true },
    { name: "add_task", title: add.title, effect: "write" },
  ]);
});

test("a source names a service or brings its own code, not both", () => {
  const phi = { id: "ai.phi.gmail" };
  refusedUnlike(own({ service: "gmail" }, phi), own({}, phi), "invalid_contributes", "both");
  refusedUnlike(source({ id: "gmail" }), source(), "invalid_contributes", "a service with an id");
  refusedUnlike(own({ service: "gmail" }), own(), "service_not_allowed", "a service of Phi's");
  refusedUnlike(own({}, { main: undefined }), own(), "invalid_main", "no main");
  refusedUnlike(
    own({}, {}, { toolSummary: undefined }),
    own(),
    "invalid_contributes",
    "no summary",
  );
  refusedUnlike(
    own({}, {}, { toolSummary: "Two\nlines" }),
    own(),
    "invalid_contributes",
    "two lines",
  );
  // Only what has actions says what they are for.
  const summed = source();
  (summed.contributes as Json).toolSummary = "Reads mail.";
  const refusal = parseManifest(summed, { trusted: true, mode: "install" });
  assert.ok(refusal instanceof ManifestError);
  assert.equal(refusal.code, "unsupported_contribution");
});

test("an Athena that cannot run a source with its own code is not offered it", () => {
  for (const [athenaPluginApi, better] of [
    ["^1.1.0", "^1.2.0"],
    [">=1.1.0", ">=1.2.0"],
    ["^1.0.0", "~1.2.0"],
    ["1.1.0 || ^1.2.0", "1.3.0 || ^1.2.0"],
    ["*", "1.2.x"],
  ])
    refusedUnlike(
      own({}, { engines: { athenaPluginApi } }),
      own({}, { engines: { athenaPluginApi: better } }),
      "invalid_engine",
      athenaPluginApi!,
    );
});

test("a source of its own is told in full", () => {
  for (const changes of [
    { id: undefined },
    { id: "Tasks" },
    { name: { zh_CN: "待办" } },
    { auth: undefined },
    { auth: { type: "basic" } },
    { actions: undefined },
    { actions: [] },
    { actions: [add, add] },
    { actions: Array.from({ length: 33 }, (_, i) => ({ ...add, name: `a${i}` })) },
    { watches: true },
    { watches: "no" },
    { watch: true },
  ])
    refusedUnlike(own(changes), own(), "invalid_contributes", JSON.stringify(changes));
});

test("the web page of a source and what it asks for can be shown and compared", () => {
  for (const changes of [
    { authorizationUrl: "http://tasks.example.com/oauth/authorize" },
    { authorizationUrl: undefined },
    { authorizationUrl: "https://me:secret@tasks.example.com/" },
    { authorizationUrl: "https://tasks.example.com/#authorize" },
    // `new URL` would take these away without a word.
    { authorizationUrl: " https://tasks.example.com/oauth/authorize" },
    { authorizationUrl: "https://tasks.example.com/oauth/\nauthorize" },
    { tokenUrl: "https://tasks.example.com/oauth/token\n" },
    { tokenUrl: "http://tasks.example.com/oauth/token" },
    { tokenUrl: "tasks.example.com" },
    { scopes: undefined },
    { scopes: "tasks:read" },
    { scopes: ["tasks:read tasks:write"] },
    { scopes: [""] },
    { clientId: "" },
    { clientId: 5 },
    { redirectPort: 1023 },
    { redirectPort: 65_536 },
    { redirectPort: 47_123.5 },
    { redirectPort: "47123" },
    { sendTo: "https://tasks.example.com" },
    // Anybody could read it there.
    { clientSecret: "not-a-secret" },
  ])
    refusedUnlike(
      own({ auth: { ...webAuth, ...changes } }),
      own({ auth: webAuth }),
      "invalid_contributes",
      JSON.stringify(changes),
    );
  for (const redirectPort of [1024, 65_535]) parsed(own({ auth: { ...webAuth, redirectPort } }));
  parsed(own({ auth: { ...webAuth, scopes: [] } }));
});

test("the form of a source has only fields whose value is a text", () => {
  const { apiKey } = keyAuth.fields;
  const form = (field: Json) => own({ auth: { type: "fields", fields: { apiKey, field } } });
  for (const field of [
    { type: "switch" },
    { type: "number" },
    { type: "modelChoice" },
    { type: "steps", items: [{ en: "Open the console" }] },
    { type: "copy", text: "x" },
    { type: "button", action: "go" },
    { type: "other" },
  ])
    refusedUnlike(form(field), form({ type: "text" }), "unsupported_field_type", field.type);
  const site = { type: "select", options: ["a"] };
  for (const [bad, good] of [
    // The plugin is given every key of the form.
    [{ type: "secret", givenToPlugin: true }, { type: "secret" }],
    [{ type: "secret", givenToPlugin: false }, { type: "secret" }],
    [{ type: "secret", sendTo: "https://tasks.example.com" }, { type: "secret" }],
    [{ type: "text", sendTo: "https://tasks.example.com" }, { type: "text" }],
    [{ type: "text", min: 1 }, { type: "text" }],
    [{ type: "text", placeholder: "x" }, { type: "text" }],
    [{ type: "url", options: ["a"] }, { type: "url" }],
    [
      { type: "url", default: "http://tasks.example.com" },
      { type: "url", default: "https://tasks.example.com" },
    ],
    [{ ...site, options: [{ value: "a", hint: "x" }] }, site],
    // It would seem to decide where the key goes.
    [
      { ...site, options: [{ value: "a", origin: "https://tasks.example.com" }] },
      { ...site, options: [{ value: "a", label: { en: "A" } }] },
    ],
    [
      { ...site, options: [], required: true },
      { ...site, required: true },
    ],
    [
      { type: "text", label: { ja: "名前" } },
      { type: "text", label: { en: "Name", ja: "名前" } },
    ],
  ] as [Json, Json][])
    refusedUnlike(form(bad), form(good), "invalid_field", JSON.stringify(bad));
  refusedUnlike(
    own({ auth: { ...keyAuth, sendTo: "https://tasks.example.com" } }),
    own(),
    "invalid_contributes",
    "sendTo beside the fields",
  );
  refusedUnlike(own({ auth: { type: "fields" } }), own(), "invalid_fields", "no fields");
});

test("an action reads or writes, and says of a write whether it reaches others", () => {
  const { investigation: marks, ...plain } = find;
  const more = { properties: { account: { type: "string" } } };
  for (const [bad, good] of [
    [{ ...plain, effect: "local" }, plain],
    [{ ...plain, effect: undefined }, plain],
    [{ ...plain, reachesOthers: false }, plain],
    [{ ...invite, investigation: marks }, invite],
    [{ ...add, reachesOthers: true }, add],
    [{ ...add, reachesOthers: "no" }, add],
    [{ ...add, name: "AddTask" }, add],
    [{ ...add, title: { zh_CN: "加待办" } }, add],
    [{ ...add, description: "" }, add],
    [{ ...add, inputSchema: { type: "string" } }, add],
    // Athena adds it to every action, to say which account is meant.
    [
      { ...plain, inputSchema: { type: "object", properties: { account: { type: "string" } } } },
      { ...plain, inputSchema: { type: "object", properties: { accounts: { type: "string" } } } },
    ],
    [
      { ...plain, inputSchema: { type: "object", required: ["account"] } },
      { ...plain, inputSchema: { type: "object", required: ["accounts"] } },
    ],
    // It could have the input there.
    ...[
      { $ref: "#/$defs/more" },
      { $dynamicRef: "#/$defs/more" },
      { $recursiveRef: "#/$defs/more" },
      ...["then", "else"].map((key) => ({ [key]: more })),
      { dependencies: { list: more } },
      { dependentRequired: { list: ["account"] } },
      { dependentSchemas: { list: more } },
    ].map((hidden) => [
      { ...plain, inputSchema: { type: "object", $defs: { more }, ...hidden } },
      { ...plain, inputSchema: { type: "object", $defs: { more }, properties: { list: hidden } } },
    ]),
    // Dropped without a word, it would seem to change what is asked.
    [{ ...add, reachesOther: false }, add],
    [{ ...plain, confirm: true }, plain],
  ] as [Json, Json][])
    refusedUnlike(
      own({ actions: [bad] }),
      own({ actions: [good] }),
      "invalid_contributes",
      JSON.stringify(bad),
    );
  // Left out, the person confirms each call.
  const [shared] = ownSourceOf(parsed(own({ actions: [invite] })))!.actions;
  assert.equal(Object.hasOwn(shared!, "reachesOthers"), false);
});

test("a tool cannot say that it reaches nobody", () => {
  for (const reachesOthers of [false, true])
    refusedUnlike(
      tools({ effect: "write", reachesOthers }),
      tools({ effect: "write" }),
      "invalid_tool",
      `reachesOthers: ${reachesOthers}`,
    );
  // Any other unknown part is dropped, as before.
  parsed(tools({ reachesOther: false }));
});

test("an investigation finds what an action returned, or does not use it", () => {
  const marked = (investigation: unknown) => own({ actions: [{ ...find, investigation }] });
  const marks = { objectId: ["id"], thread: ["list.id"], absent: ["actor"] };
  for (const bad of [
    true,
    { ...marks, objectId: undefined },
    { ...marks, objectId: [] },
    { ...marks, objectId: "id" },
    { ...marks, objectId: ["list..id"] },
    { ...marks, objectId: [""] },
    { ...marks, records: "" },
    { ...marks, records: ["tasks"] },
    { ...marks, link: [] },
    // Neither found nor said to be missing.
    { ...marks, thread: undefined },
    { ...marks, absent: undefined },
    // Both at once.
    { ...marks, absent: ["actor", "thread"] },
    { ...marks, absent: ["actor", "link"] },
    { ...marks, absent: "actor" },
    // It would seem to keep somebody out.
    { ...marks, participants: ["members.id"] },
  ])
    refusedUnlike(marked(bad), marked(marks), "invalid_contributes", JSON.stringify(bad));
  parsed(marked({ objectId: ["id"], absent: ["thread", "actor"] }));
  parsed(marked({ objectId: ["id"], thread: ["id"], actor: ["by"] }));
  const [action] = ownSourceOf(parsed(marked(marks)))!.actions;
  assert.deepEqual(action!.investigation, marks);
});

test("the keys of a source are given to its plugin, whatever the source is called", () => {
  const given = [{ name: "sources.apiKey", label: { en: "API key" } }];
  assert.deepEqual(secretsGivenToPlugin(parsed(own())), given);
  assert.deepEqual(secretsGivenToPlugin(parsed(own({ id: "todos" }))), given);
  assert.deepEqual(secretsGivenToPlugin(parsed(own({ auth: webAuth }))), []);
  assert.deepEqual(secretsGivenToPlugin(parsed(source())), []);
});
