import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { ownSourceOf } from "@phi-ai/athena-plugin-sdk/athena-plugin";
import { createTestApi } from "@phi-ai/athena-plugin-sdk/testing";
import { plugin } from "./index";

const TOKEN = "a-token-for-tests";
const realFetch = globalThis.fetch;

interface Asked {
  method: string;
  path: string;
  query: Record<string, string>;
  authorization?: string;
  contentType?: string;
  body: unknown;
}

/** The plugin with one account, and a server on this computer in the place of Todoist. */
async function connect(t: TestContext, answer: (response: ServerResponse, asked: Asked) => void) {
  const requests: Asked[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { pathname, searchParams } = new URL(request.url!, "http://localhost");
    const asked = {
      method: request.method!,
      path: pathname,
      query: Object.fromEntries(searchParams),
      authorization: request.headers.authorization,
      contentType: request.headers["content-type"],
      body: body ? JSON.parse(body) : undefined,
    };
    requests.push(asked);
    answer(response, asked);
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const { port } = server.address() as AddressInfo;
  // The code asks with the global `fetch`, not with the one of createTestApi.
  t.mock.method(globalThis, "fetch", (address: string, init?: RequestInit) => {
    const url = new URL(address);
    assert.equal(url.origin, "https://api.todoist.com", "the token goes to Todoist alone");
    return realFetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, init);
  });

  const { api, sources } = createTestApi({
    manifest: plugin.manifest,
    fetch: async () => assert.fail("a source makes its own requests"),
  });
  await plugin.activate(api);
  const source = sources.get("todoist")!;
  const account = {
    id: "acct_1",
    name: "maria@example.com",
    fields: { apiToken: TOKEN },
    token: async () => assert.fail("this account has no token of a web page"),
  };
  return {
    requests,
    identify: (signal = new AbortController().signal) => source.identify(account, { signal }),
    run: async (name: string, input: object, signal = new AbortController().signal) =>
      (await source.actions[name]!(input as never, { account, signal })).data as any,
  };
}

const json = (response: ServerResponse, value: unknown, status = 200): void => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
};

/** An error as Todoist writes it. */
const refuse = (response: ServerResponse, status: number, error: string, more = {}): void =>
  json(
    response,
    { error, error_code: 0, error_tag: "TEST", error_extra: more, http_code: status },
    status,
  );

/** A task as Todoist gives it, with some of what is not used. */
const task = (changes = {}) => ({
  user_id: "1234567",
  id: "6XGgmFVcrG5RRjVr",
  project_id: "6XGgm6PHrGgMpCFX",
  section_id: null,
  parent_id: null,
  added_by_uid: "1234567",
  assigned_by_uid: null,
  responsible_uid: null,
  labels: ["errands"],
  checked: false,
  priority: 1,
  content: "Buy milk",
  description: "Two bottles",
  due: { date: "2027-02-12", is_recurring: false, lang: "en", string: "tomorrow" },
  ...changes,
});

const milk = {
  id: "6XGgmFVcrG5RRjVr",
  url: "https://app.todoist.com/app/task/6XGgmFVcrG5RRjVr",
  projectId: "6XGgm6PHrGgMpCFX",
  addedBy: "1234567",
  title: "Buy milk",
  description: "Two bottles",
  due: "2027-02-12",
  repeats: false,
};

/** Asserts that each path of `investigation` leads to a text in every record. */
function assertMarked(name: string, data: any): void {
  const { records, objectId, link, thread, actor } = ownSourceOf(plugin.manifest)!.actions.find(
    (action) => action.name === name,
  )!.investigation!;
  const at = (value: any, path: string) =>
    path.split(".").reduce((part, key) => (Array.isArray(part) ? undefined : part?.[key]), value);
  const found = records === undefined ? data : at(data, records);
  assert.ok(found, "there are no records");
  for (const record of [found].flat())
    for (const paths of [objectId, link, thread, actor]) {
      if (!paths) continue;
      const value = paths.map((path) => at(record, path)).find((one) => one != null);
      assert.ok(typeof value === "string" && value.trim(), `no text at ${paths.join(", ")}`);
    }
}

test("an account is known by the id that Todoist gave the person", async (t) => {
  const { identify, requests } = await connect(t, (response) =>
    json(response, { id: "1234567", email: "maria@example.com", full_name: "Maria Garcia" }),
  );
  assert.deepEqual(await identify(), { id: "1234567", name: "maria@example.com" });
  assert.deepEqual(requests, [
    {
      method: "GET",
      path: "/api/v1/user",
      query: {},
      authorization: `Bearer ${TOKEN}`,
      contentType: undefined,
      body: undefined,
    },
  ]);
});

test("a token that Todoist does not take asks for a new sign-in", async (t) => {
  const { identify, run } = await connect(t, (response) =>
    refuse(response, 401, "Unauthorized", { retry_after: 3 }),
  );
  const signIn = { name: "SourceSignInNeeded" };
  await assert.rejects(identify(), signIn);
  await assert.rejects(run("find_tasks", { filter: "today" }), signIn);
  await assert.rejects(run("add_task", { title: "Buy milk" }), signIn);
  await assert.rejects(run("complete_task", { taskId: "6XGgmFVcrG5RRjVr" }), signIn);
});

test("tasks are found with a filter, a page at a time", async (t) => {
  const { run, requests } = await connect(t, (response, { query }) =>
    json(
      response,
      query.cursor
        ? { results: [task({ id: "6XGgmFQrx44wfGHr", due: null })], next_cursor: null }
        : { results: [task()], next_cursor: "page2.X9DBH8ya" },
    ),
  );
  const filter = "search: milk & #Home";
  const first = await run("find_tasks", { filter });
  assert.deepEqual(first, { nextCursor: "page2.X9DBH8ya", leftOut: 0, tasks: [milk] });
  // A long answer is cut at its end.
  assert.equal(Object.keys(first).at(-1), "tasks");
  assertMarked("find_tasks", first);

  const second = await run("find_tasks", { filter, cursor: first.nextCursor });
  assert.equal(second.tasks[0].due, null);
  assert.equal(second.nextCursor, null);
  assertMarked("find_tasks", second);
  assert.deepEqual(
    requests.map(({ method, path, query }) => ({ method, path, query })),
    [
      { method: "GET", path: "/api/v1/tasks/filter", query: { query: filter, limit: "20" } },
      {
        method: "GET",
        path: "/api/v1/tasks/filter",
        query: { query: filter, limit: "20", cursor: "page2.X9DBH8ya" },
      },
    ],
  );
});

test("nothing found is an answer too", async (t) => {
  const { run } = await connect(t, (response) =>
    json(response, { results: [], next_cursor: null }),
  );
  const data = await run("find_tasks", { filter: "overdue" });
  assert.deepEqual(data, { nextCursor: null, leftOut: 0, tasks: [] });
  assertMarked("find_tasks", data);
});

test("a task of which Todoist does not say who added it is left out and counted", async (t) => {
  const { run } = await connect(t, (response) =>
    json(response, {
      results: [task(), task({ id: "6XGgmFQrx44wfGHr", added_by_uid: null })],
      next_cursor: null,
    }),
  );
  const data = await run("find_tasks", { filter: "today" });
  assert.deepEqual(data, { nextCursor: null, leftOut: 1, tasks: [milk] });
  assertMarked("find_tasks", data);
});

test("a task is added to the Inbox, where nobody else sees it", async (t) => {
  const { run, requests } = await connect(t, (response) => json(response, task()));
  assert.deepEqual(
    await run("add_task", { title: "Buy milk", description: "Two bottles", due: "tomorrow" }),
    milk,
  );
  await run("add_task", { title: "Buy milk" });
  // `reachesOthers: false` depends on this: no project, and nobody it is assigned to.
  assert.deepEqual(
    requests.map(({ method, path, contentType, body }) => ({ method, path, contentType, body })),
    [
      {
        method: "POST",
        path: "/api/v1/tasks",
        contentType: "application/json",
        body: {
          content: "Buy milk",
          description: "Two bottles",
          due_string: "tomorrow",
          due_lang: "en",
        },
      },
      {
        method: "POST",
        path: "/api/v1/tasks",
        contentType: "application/json",
        body: { content: "Buy milk" },
      },
    ],
  );
});

test("a task is completed", async (t) => {
  const { run, requests } = await connect(t, (response) => response.writeHead(204).end());
  assert.deepEqual(await run("complete_task", { taskId: "6XGgmFVcrG5RRjVr" }), {
    id: "6XGgmFVcrG5RRjVr",
    completed: true,
  });
  assert.deepEqual(
    requests.map(({ method, path }) => `${method} ${path}`),
    ["POST /api/v1/tasks/6XGgmFVcrG5RRjVr/close"],
  );
});

test("only an id gets into the address of a task", () => {
  const { inputSchema } = ownSourceOf(plugin.manifest)!.actions.find(
    ({ name }) => name === "complete_task",
  )!;
  const { taskId } = inputSchema.properties as Record<string, { pattern: string }>;
  const pattern = new RegExp(taskId!.pattern, "u");
  assert.match("6XGgmFVcrG5RRjVr", pattern);
  for (const wrong of ["../user", "6XGg/reopen?", "6XGg#", ""]) assert.doesNotMatch(wrong, pattern);
});

const MAY_BE_DONE = " It may have been done all the same: look before trying again.";

test("a refusal is thrown in words the model can pass on", async (t) => {
  const answers: ((response: ServerResponse) => void)[] = [
    (response) => refuse(response, 400, "Invalid argument value", { argument: "due_string" }),
    (response) => refuse(response, 429, "Too many requests", { retry_after: 30 }),
    (response) => refuse(response, 429, "Too many requests"),
    (response) => response.writeHead(503).end("<h1>Unavailable</h1>"),
  ];
  const { run, requests } = await connect(t, (response) => answers[requests.length - 1]!(response));
  for (const message of [
    "Todoist answered with status 400 (Invalid argument value: due_string).",
    "Todoist was asked too often. Try again in 30 seconds.",
    "Todoist was asked too often. Try again later.",
    `Todoist answered with status 503.${MAY_BE_DONE}`,
  ])
    await assert.rejects(run("add_task", { title: "Buy milk", due: "soonish" }), {
      name: "Error",
      message,
    });
  assert.equal(requests.length, answers.length, "a write is not tried again");
});

/** What goes wrong with an answer -> how the server does it. */
const LOST: Record<string, (response: ServerResponse) => void> = {
  "the connection ends before the answer": (response) => response.destroy(),
  "the connection ends within the answer": (response) => {
    response.writeHead(200, { "content-length": 1000 });
    response.write('{"id": "a-private-thing', () => setTimeout(() => response.destroy(), 20));
  },
  "the answer is no JSON": (response) => response.writeHead(200).end("a-private-thing"),
  // The token does not go along to another address.
  "the answer leads elsewhere": (response) =>
    response.writeHead(302, { location: "/a-private-thing" }).end(),
};

for (const [what, answer] of Object.entries(LOST))
  test(`${what}: a write is said to be done perhaps, and is not tried again`, async (t) => {
    const { run, requests } = await connect(t, answer);
    const message = "Todoist could not be reached, or its answer could not be read.";
    // The whole error: nothing of the answer is in it, nor in a cause.
    const thrown = (expected: string) => (error: Error) => {
      assert.equal(error.message, expected);
      assert.equal(error.cause, undefined);
      return true;
    };
    await assert.rejects(run("find_tasks", { filter: "today" }), thrown(message));
    await assert.rejects(run("add_task", { title: "Buy milk" }), thrown(message + MAY_BE_DONE));
    assert.equal(requests.length, 2);
  });

type Connected = Awaited<ReturnType<typeof connect>>;
const CALLS: Record<string, (plugin: Connected, signal: AbortSignal) => Promise<unknown>> = {
  identify: ({ identify }, signal) => identify(signal),
  find_tasks: ({ run }, signal) => run("find_tasks", { filter: "today" }, signal),
  add_task: ({ run }, signal) => run("add_task", { title: "Buy milk" }, signal),
  complete_task: ({ run }, signal) => run("complete_task", { taskId: "6XGgmFVcrG5RRjVr" }, signal),
};

for (const [name, call] of Object.entries(CALLS))
  test(`${name} ends its request when the person stops`, { timeout: 5_000 }, async (t) => {
    const asked = Promise.withResolvers<ServerResponse>();
    const connected = await connect(t, (response) => asked.resolve(response));
    const stop = new AbortController();
    const stopped = assert.rejects(call(connected, stop.signal), /^Error: stopped$/);
    const response = await asked.promise;
    const closed = once(response, "close");
    stop.abort(new Error("stopped"));
    await stopped;
    await closed;
  });
