# Data source plugins

English | [简体中文](source-plugins.zh_CN.md)

A data source plugin lets a person connect an account of a service, such as a task
list or a wiki, so that Athena can find things there and change them. It brings the
code that connects the account and works with it.

The plugins for Gmail, Slack and the others we publish are something else: they only
name a service that Athena connects by itself. Only ids that start with `ai.phi.` may
do that, because such a plugin stands for the accounts people have connected there.

A source needs `engines.athenaPluginApi` `^1.2.0`. A range that also takes 1.1.0 is
refused, or an older Athena would offer a version it cannot run.

## Who does what

| Athena                                                      | The plugin                                                       |
| ----------------------------------------------------------- | ---------------------------------------------------------------- |
| Shows the form, or opens the service's page to sign in      | Says which fields there are, or which addresses and scopes       |
| Keeps the keys and tokens, and refreshes a token            | Is given them for one account at a time, and makes the requests  |
| Keeps the list of accounts, and lets people rename them     | Says whose account it is                                         |
| Decides which account an action is for, and whether to ask  | Does it for the account it is given                              |
| Forgets the keys and tokens when an account is disconnected | Withdraws them at the service, if the service has a way to do it |

New content of these accounts is not watched yet: `watches` can only be `false`.

## Start from the tool template

There is no template of its own yet. Copy [`templates/tool`](../templates/tool) to
`community/<author>/<name>/` as the [tool guide](tool-plugins.md#start-from-the-template)
says, then replace `contributes` and the code with what follows.

## The manifest

```json
"engines": { "athenaPluginApi": "^1.2.0" },
"meta": { "name": { "en": "Example Tasks" }, "category": "other" },
"main": "index.js",
"contributes": {
  "toolSummary": "Find and add tasks in Example Tasks.",
  "sources": [
    {
      "id": "tasks",
      "name": { "en": "Example Tasks" },
      "auth": {
        "type": "fields",
        "fields": {
          "apiKey": { "type": "secret", "required": true, "label": { "en": "API key" } }
        }
      },
      "actions": [
        {
          "name": "find_tasks",
          "title": { "en": "Find tasks" },
          "description": "Returns the open tasks that contain a text, at most 50.",
          "effect": "read",
          "investigation": {
            "records": "tasks",
            "objectId": ["id"],
            "link": ["url"],
            "actor": ["creatorId"],
            "absent": ["thread"]
          },
          "inputSchema": {
            "type": "object",
            "properties": { "text": { "type": "string" } },
            "required": ["text"],
            "additionalProperties": false
          }
        },
        {
          "name": "add_task",
          "title": { "en": "Add a task" },
          "description": "Adds a task to the person's own list. Nobody else sees it.",
          "effect": "write",
          "reachesOthers": false,
          "inputSchema": {
            "type": "object",
            "properties": { "title": { "type": "string" } },
            "required": ["title"],
            "additionalProperties": false
          }
        }
      ]
    }
  ]
}
```

| Field           | What it is                                                                                                                                               |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `meta.category` | `mail`, `files`, `communication`, `development` or `other`                                                                                               |
| `toolSummary`   | One line in English, at most 200 characters. At first the model sees only this, and loads the actions when it needs them                                 |
| `sources`       | Exactly one source, and the plugin brings nothing else                                                                                                   |
| `id`            | Small letters, digits and `-`. Only the code uses it, to register the source. Accounts are saved under the plugin's id, which is the one never to change |
| `name`          | What people see. English is required                                                                                                                     |
| `auth`          | How an account is connected: [with a form](#with-a-form) or [on a web page](#on-a-web-page)                                                              |
| `actions`       | 1 to 32 [actions](#actions). All of them must be registered in `activate`, and no others, or the plugin does not start                                   |
| `watches`       | Leave it out, or `false`                                                                                                                                 |

A part Athena does not know is refused here rather than ignored.

### With a form

`"type": "fields"` asks the person for a key, and for whatever else tells the account
apart. A field is a `text`, `url`, `select` or `secret`; the other types of the settings
are refused, and so is an `origin` on an option. Labels and descriptions need English.

The plugin is given every value, the keys too. So a `secret` has neither `sendTo` nor
`givenToPlugin`, and people are told before they install the plugin that it gets the key.

### On a web page

`"type": "oauth2"` opens the service's own page, where the person signs in:

```json
"auth": {
  "type": "oauth2",
  "authorizationUrl": "https://tasks.example.com/oauth/authorize",
  "tokenUrl": "https://tasks.example.com/oauth/token",
  "scopes": ["tasks:read", "tasks:write"],
  "clientId": "your-client-id",
  "redirectPort": 47123
}
```

| Field                          | What it is                                                                                                              |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `authorizationUrl`, `tokenUrl` | `https` addresses, without a user name or a `#`                                                                         |
| `scopes`                       | One scope in each text. Ask only for what the actions need: people have to sign in again when you add one               |
| `clientId`                     | Of the app you registered at the service. Without it, each person fills in the client ID and secret of an app of theirs |
| `redirectPort`                 | 1024 to 65535, for a service that wants to know the whole address people come back to. Otherwise any free port is used  |

With a `redirectPort`, register exactly `http://127.0.0.1:<port>/oauth/callback` at the
service. `localhost` is another address to it.

There is no place for a client secret, because anybody can read a manifest. Register an
app that needs none, or leave `clientId` out.

## Actions

An action has the `name`, `title`, `description` and `inputSchema` of a
[tool](tool-plugins.md#the-manifest), and these:

| Field           | What it is                                                                                                                                         |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `effect`        | `read` or `write`, chosen [as for a tool](tool-plugins.md#which-effect-to-choose). There is no `local`: what only computes is no use of an account |
| `reachesOthers` | Only on a `write`, and only `false`. See below                                                                                                     |
| `investigation` | Only on a `read`. See [below](#investigation)                                                                                                      |

Athena adds an input `account` to every action, with the name of the account, and takes it
out again before your code is called. An action cannot have an input of that name. So that this
can be seen, all inputs are in `properties`: the top level of `inputSchema` takes no `$ref`,
`then`, `else`, `dependencies`, `dependentRequired` or `dependentSchemas`.

### `reachesOthers`

Athena asks the person before a `write`, unless they clearly asked for just that. With
`"reachesOthers": false` you say that the action sends nothing to other people, tells them
nothing and invites nobody. Then Athena looks at each call itself, and asks only when
something about it seems wrong.

| Action                                            | `reachesOthers` | Why                                                  |
| ------------------------------------------------- | --------------- | ---------------------------------------------------- |
| Add a task to the person's own list               | `false`         | Nobody else sees it                                  |
| Mark something as read                            | `false`         | Only the person's own view changes                   |
| Assign a task to somebody                         | leave it out    | The service tells them                               |
| Comment on a shared page                          | leave it out    | Others read it, and some get a message               |
| Add a task to any list, which may be a shared one | leave it out    | It depends on the input. When in doubt, leave it out |

A wrong `false` lets Athena write to people without a question. A review looks at every one.

### `investigation`

Before Athena tells a person about something, it may look into it in the background, where
nobody is there to ask. It uses only actions with `investigation`, and only answers in which it
can tell what they returned. So this is not `true` as for a tool, but says where things are in
`data`:

| Field      | What it is                                                                                                     |
| ---------- | -------------------------------------------------------------------------------------------------------------- |
| `records`  | Where the records are: one, or a list. Left out, `data` itself is the record or the list                       |
| `objectId` | The id of a record. Required                                                                                   |
| `link`     | The address of its page                                                                                        |
| `thread`   | The id of the conversation or page it belongs to                                                               |
| `actor`    | The id of whoever wrote or made it                                                                             |
| `absent`   | `"thread"`, `"actor"` or both: what the service does not have. Each of the two is either here or has its paths |

`records` is one path; the others are lists of paths into one record. The parts of a path are
divided by dots, such as `creator.id`. The first path that gives a text is taken. **Only text
counts**: when the service gives a number, make a text of it before you return it.

Use the ids the service itself gives, which never change, and the same ones everywhere: the
`actor` of what the person wrote is the `id` that `identify` returned.

**One record without what the marks promise, and Athena uses nothing of the whole answer.** It
needs an `objectId`, and a `thread` and an `actor` unless they are in `absent`. So leave out a
record that has none before you return the others.

`thread` and `actor` are for later. For now people can only tell Athena to leave out a whole
account. Once accounts of these sources can be watched, they can leave out a conversation or
somebody too, and an action that has it in `absent` is then not used for that account. So write
`absent` only when the service really has no such thing.

## The code

```ts
import type { AthenaPlugin, SourceAccount } from "@phi-ai/athena-plugin-sdk/athena-plugin";
import { SourceSignInNeeded } from "@phi-ai/athena-plugin-sdk/errors";

async function ask(account: SourceAccount, path: string, init: RequestInit): Promise<any> {
  const response = await fetch(`https://api.example.com/v1${path}`, {
    ...init,
    // Of an oauth2 account: `Bearer ${await account.token()}`.
    headers: { authorization: `Bearer ${account.fields.apiKey}` },
    redirect: "error",
  });
  if (response.status === 401) throw new SourceSignInNeeded();
  if (!response.ok) throw new Error(`The service answered with status ${response.status}.`);
  return response.json();
}

const activate: AthenaPlugin["activate"] = (api) => {
  api.sources.register("tasks", {
    async identify(account, { signal }) {
      const me = await ask(account, "/me", { signal });
      return { id: String(me.id), name: me.email };
    },
    actions: {
      async find_tasks({ text }: { text: string }, { account, signal }) {
        const found = await ask(account, `/tasks?${new URLSearchParams({ text })}`, { signal });
        const tasks = found.items.map((task: any) => ({
          id: String(task.id),
          title: task.title,
          url: task.url,
          creatorId: String(task.creator.id),
        }));
        return { data: { tasks } };
      },
      async add_task({ title }: { title: string }, { account, signal }) {
        const body = JSON.stringify({ title });
        const task = await ask(account, "/tasks", { method: "POST", body, signal });
        return { data: { id: String(task.id), url: task.url } };
      },
    },
  });
};
```

- **`account`** is the one account the call is for: its `id` and `name` in Athena, what the
  person filled in (`fields`), and `token()`. There is no way to the others.
- **`token()`** gives the access token of an `oauth2` account, and refreshes it first when it is
  about to run out. Call it for every request and do not keep what it returns. An account that was
  connected with a form has none, and it throws. The plugin never sees the refresh token.
- **`identify`** says whose account it is. Athena calls it when an account is connected and when
  it signs in again, and waits 20 seconds. `id` is a text: the service's own fixed id, never an
  email address or a name, which people change. By it Athena knows that an account is connected
  already, and that somebody else signed in. `name` is what Athena calls the account at first.
  `groups` may name the teams the person is in, by their ids.
- **Actions** get the input, which Athena has checked against `inputSchema`, and return
  `{ data }`: anything that can be written as JSON. Return what the model needs, not everything
  the service said.
- **`revoke`** is optional. It withdraws the key or the token at the service when the account is
  disconnected. Athena waits ten seconds at most, for all accounts together, and forgets the
  account in any case. Without it, people are told to do that at the service themselves.
- **`signal`** is aborted when the person stops or the time is over. Pass it on to every request.
- **Errors.** Throw `SourceSignInNeeded` when the service no longer takes the key or token: Athena
  then asks the person to sign in again. For anything else throw an `Error` whose message says
  what went wrong and what can be done about it. Do not try a `write` again by yourself: it may
  have worked.

### You are given the keys

Elsewhere Athena puts a key on a request itself, and the plugin does not see it. A source is given
its keys and tokens, and makes its own requests. So send them only to the service they belong to,
over `https`, and follow no redirect with them. Do not log or return them: Athena takes them out
of what it finds, but do not count on it.

## When a new major version is needed

People are asked before they get a new major version, and are told what changes for them. Make one
when you

- need another way to sign in, so that every account has to do it again: a new scope, another
  `authorizationUrl`, `tokenUrl` or `clientId`, a form instead of a web page or the other way
  round, a field that is newly required or has another type, or a `select` that has lost an
  option;
- add a `write` action, or change one from `read` to `write`;
- put `"reachesOthers": false` on an action that did not have it;
- set `investigation` on an action that did not have it;
- ask for a key you did not ask for before;
- remove or rename an action, or require an input it did not need before.

Another `redirectPort`, other texts, fewer scopes, a new option, a new field that may be left
empty and is no `secret`, and a field that is gone need none.
`pnpm check` finds all of these.

## What a review looks at

1. An action with `"reachesOthers": false` really reaches nobody.
2. `identify` and an action that says `read` change nothing at the service.
3. The marks of `investigation` lead to what they say, in the service's fixed ids, and what is in
   `absent` is really not there.
4. Keys and tokens go to the service and nowhere else.

It also needs what every plugin needs: an introduction that says what the service costs and where
the data goes, tests, and an icon.

## Tests

`createTestApi` of `@phi-ai/athena-plugin-sdk/testing` has what was registered in `sources`. A test
makes the account itself, and answers for the service with a server on `127.0.0.1` or a `fetch` of
its own; no test asks the real one or holds a real key:

```ts
const { api, sources } = createTestApi({ manifest, fetch: async () => new Response() });
await plugin.activate(api);
const source = sources.get("tasks")!;
const account = {
  id: "1",
  name: "Me",
  fields: { apiKey: "a-key-for-tests" },
  token: async () => assert.fail("this account has no token"),
};
const { signal } = new AbortController();
assert.deepEqual(await source.identify(account, { signal }), { id: "7", name: "me@example.com" });
```

Registering refuses a source or an action the manifest does not declare, and one that is missing.
It does not check the input against `inputSchema`, nor the marks against what an action returned:
test that each path leads to a text. Test at least a good answer, a key that is refused
(`SourceSignInNeeded`), and that a failure is thrown.

## Try it in Athena

From the root of the repository:

```bash
pnpm package community/<author>/<name>
```

It writes `dist/<id>-<version>.athenapkg`. Install that file with **Settings → Plugins → Install
from File…**. Athena warns that it is not signed, as any package you make yourself.

Connect two accounts made for testing. Ask for something in one of them without naming it, then by
its name. Ask for each `write` once in full and once vaguely. Then withdraw the key at the service:
Athena should ask you to sign in again.
