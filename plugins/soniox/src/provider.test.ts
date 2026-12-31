import assert from "node:assert/strict";
import test from "node:test";
import { harness, KEY, type VendorRequest } from "../../../test-support/harness";
import { allOf, vendorSockets } from "../../../test-support/vendor-socket";
import { caller, settled } from "../../../test-support/live-call";
import { createSonioxProvider } from "./provider";
import { voiceFor } from "./data/models";

const model = "omnio-v1",
  base = "https://api.soniox.com";
const link = "wss://interactions-rt.soniox.com/v1/interactions-websocket?interaction_id=abc";

function setup(url = link, status = 200) {
  const requests: VendorRequest[] = [];
  const { webSocket, sockets } = vendorSockets();
  const { api, account } = harness({
    secrets: { apiKey: KEY },
    keyOrigin: base,
    webSocket,
    answer: (req) => {
      requests.push(req);
      if (req.method === "DELETE") return new Response(null, { status: 204 });
      if (req.method === "GET")
        return Response.json({ models: [{ id: model }, { id: "transcribe" }] }, { status });
      return Response.json(
        { ws_url: url, interaction_id: "abc", temp_api_key: "once" },
        { status },
      );
    },
  });
  const provider = createSonioxProvider(api);
  const { session, ...controls } = caller(model);
  return {
    provider,
    account,
    sockets,
    requests,
    ...controls,
    call: () => provider.liveCall!({ ...session, account }),
  };
}

test("only Omnio appears for calls and the probe pays for no media", async () => {
  const { provider, account, sockets, requests } = setup();
  const models = await provider.listModels!(account);
  assert.deepEqual(
    models.map((m) => m.id),
    [model],
  );
  assert.deepEqual(models[0]?.kinds, ["liveCall"]);
  assert.equal(models[0]?.capabilities.speech?.liveCall?.duplex, true);
  assert.deepEqual(
    await allOf(
      await provider.liveCall!({
        account,
        probe: true,
        signal: new AbortController().signal,
        model,
      }),
    ),
    [{ type: "ready" }],
  );
  assert.equal(sockets.length, 0);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.method, "GET");
    assert.equal(request.url, base + "/v1/interaction-models");
    assert.equal(request.headers.get("authorization"), "Bearer " + KEY);
  }
});

test("one interactive session keeps the key on REST, sends background after opening and relays both directions", async () => {
  const { requests, call, abort, sockets, send } = setup();
  const out = (await call()).getReader();
  const request = requests[0]!;
  assert.equal(request.headers.get("authorization"), "Bearer " + KEY);
  const body = request.json();
  assert.equal(body.model, model);
  assert.deepEqual(body.opening, { mode: "agent" });
  assert.deepEqual(body.language_hints, ["en", "zh"]);
  assert.equal(body.voice, "Poppy");
  assert.equal(body.speed, 0.9);
  assert.equal(body.initial_state.assistant_name, "River");
  assert.equal(request.body.includes("hang up"), false);
  const socket = sockets[0]!;
  assert.deepEqual(socket.protocols, ["soniox-api-key", "once"]);
  assert.equal(socket.headers.has("authorization"), false);
  assert.equal(socket.url, link);
  socket.open();
  socket.says({ type: "interaction_ready", interaction_id: "abc", temp_api_key: "once" });
  assert.deepEqual((await out.read()).value, { type: "ready" });
  assert.deepEqual(socket.sent, []);
  const pcm = new Uint8Array([2, 0, 1, 0]);
  send({ type: "audio", pcm });
  await settled();
  assert.deepEqual(socket.sent, [pcm]);
  for (const event of [
    { type: "agent_output_start", output_index: 0 },
    { type: "agent_output_audio", output_index: 0, audio: "AAA=" },
    { type: "agent_output_cancel", output_index: 0 },
    { type: "agent_output_heard", output_index: 0, text: "Hello" },
    { type: "user_hearing", final: "wea", nonfinal: "ther" },
    { type: "user_input", text: "weather" },
    { type: "tool_call", call_id: "ask1", name: "ask_athena", arguments: "{}" },
  ]) {
    socket.says({ ...event, internal: "private" });
    assert.deepEqual((await out.read()).value, event);
  }
  assert.deepEqual(
    socket.said.map((m) => m.name),
    ["task_status", "prior_chat_1_user"],
  );
  const position = { type: "position" as const, output_index: 0, played_s: 0.4, done: true };
  const reply = { type: "tool_result" as const, call_id: "ask1", result: "rain" };
  send(position);
  send(reply);
  await settled();
  assert.deepEqual(socket.said.slice(-2), [position, reply]);
  abort.abort();
  await settled();
  assert.deepEqual(socket.said.at(-1), { type: "stop" });
  assert.equal(socket.readyState, 3);
  assert.equal(requests[1]?.method, "DELETE");
  assert.equal(requests[1]?.url, base + "/v1/interactions/abc");
  assert.equal((await out.read()).done, true);
});

async function started() {
  const { call, sockets, ...rest } = setup();
  const out = (await call()).getReader();
  const socket = sockets[0]!;
  socket.open();
  return { ...rest, out, socket };
}

test("an error of the vendor becomes the reason its status stands for", async () => {
  for (const [error_code, error_type, code] of [
    [401, "unauthenticated", "key_rejected"],
    [403, "permission_denied", "key_rejected"],
    [402, "organization_balance_exhausted", "quota"],
    [402, "organization_monthly_budget_exhausted", "quota"],
    [402, "project_monthly_budget_exhausted", "quota"],
    [429, "limit_exceeded", "quota"],
    [500, "internal_error", "unreachable"],
    [503, "service_unavailable", "unreachable"],
    [400, "model_not_available", "refused"],
    [400, "invalid_request", "refused"],
  ] as const) {
    const { out, socket } = await started();
    socket.says({ type: "error", error_code, error_type, error_message: "heard: my secret" });
    await assert.rejects(out.read(), (error: any) => {
      assert.equal(error.code, code, error_type);
      assert.equal(error.detail, error_type);
      return true;
    });
  }
});

test("a message the vendor drops does not end the call", async () => {
  const { out, socket, abort } = await started();
  socket.says({ type: "interaction_ready", interaction_id: "abc" });
  assert.deepEqual((await out.read()).value, { type: "ready" });
  socket.says({ type: "message_rejected", reason: "invalid_message", message_type: "position" });
  socket.says({ type: "state_rejected", reason: "rate_limited", name: "task_status" });
  socket.says({ type: "event_rejected", reason: "events_disabled" });
  socket.says({ type: "user_input", text: "Still here?" });
  assert.deepEqual((await out.read()).value, { type: "user_input", text: "Still here?" });
  abort.abort();
});

test("a ticket cannot be sent to a substituted origin or another interaction", async () => {
  for (const url of [link.replace("soniox.com", "wrong.invalid"), link + "2", link + "#fragment"]) {
    const { call, sockets, requests } = setup(url);
    await assert.rejects(call(), { code: "refused" });
    assert.equal(sockets.length, 0);
    assert.equal(requests.at(-1)?.method, "DELETE");
  }
  const { call } = setup(link, 401);
  await assert.rejects(call(), { code: "key_rejected" });
});

test("the speaker belongs to the chosen accent", () => {
  assert.equal(voiceFor("female-soft"), "Juliet");
  assert.equal(voiceFor("male-bright-ja"), "Haruto");
  assert.equal(voiceFor("male-deep-british"), "Oliver");
  assert.equal(voiceFor("female-warm-ko"), undefined);
  assert.equal(voiceFor("invalid"), undefined);
});
