import assert from "node:assert/strict";
import test from "node:test";
import { VOICE_KINDS } from "@phi-ai/athena-plugin-sdk/model-provider";
import { harness, KEY, type VendorRequest } from "../../../test-support/harness";
import { allOf, vendorSockets } from "../../../test-support/vendor-socket";
import { caller, settled } from "../../../test-support/live-call";
import { createSonioxProvider } from "./provider";

const model = "omnio-v1",
  base = "https://api.soniox.com";
const link = "wss://interactions-rt.soniox.com/v1/interactions-websocket?interaction_id=abc";

function setup(url = link, status = 200, voice = "Poppy") {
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
  const { session, ...controls } = caller(model, voice);
  return {
    provider,
    account,
    sockets,
    requests,
    session,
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

const signal = new AbortController().signal;

test("each speaker is listed with the accent, and one of each kind for a language", async () => {
  const { provider, account, requests } = setup();
  const voices = await provider.voices!({ account, model, signal, job: "liveCall" });
  assert.equal(voices.length, 51);
  assert.equal(new Set(voices.map(({ id }) => id)).size, voices.length);
  assert.deepEqual(voices[0], {
    id: "Brooke",
    name: "Brooke",
    gender: "female",
    languages: ["en"],
    accent: "en-US",
    kinds: ["female-bright"],
  });
  assert.deepEqual(
    voices.find(({ id }) => id === "Mina"),
    {
      id: "Mina",
      name: "Mina",
      gender: "female",
      languages: ["ko"],
      kinds: ["female-soft", "female-warm"],
    },
  );
  // As Athena takes them: the first of a kind that speaks the language, else
  // the first of the kind.
  const heard = (language: string) =>
    VOICE_KINDS.map((kind) => {
      const those = voices.filter(({ kinds }) => kinds?.includes(kind));
      return (those.find(({ languages }) => languages?.includes(language)) ?? those[0])?.id;
    });
  for (const [language, speakers] of [
    ["en", "Brooke Juliet Hazel Reid Shane Logan"],
    // Two of the kinds have no Chinese speaker.
    ["zh", "Meilin Juliet Hazel Haoran Zihan Wei"],
    ["ja", "Aoi Sakura Rina Kenji Haruto Sota"],
    ["ko", "Jiwoo Mina Mina Minjun Hyunwoo Seojun"],
    ["de", "Lena Annika Marlene Tobias Stefan Jonas"],
    ["fr", "Elodie Camille Celine Baptiste Julien Mathieu"],
    ["es", "Camila Lucia Paulina Rafael Alonso Damian"],
    ["pt", "Larissa Juliana Bianca Vinicius Thiago Leandro"],
    ["it", "Brooke Juliet Hazel Reid Shane Logan"],
  ] as const)
    assert.equal(heard(language).join(" "), speakers, language);

  // It does not read aloud, and a missing `job` means that.
  assert.deepEqual(await provider.voices!({ account, model, signal, job: "speak" }), []);
  const unsaid = { account, model, signal } as Parameters<NonNullable<typeof provider.voices>>[0];
  assert.deepEqual(await provider.voices!(unsaid), []);
  assert.equal(requests.length, 0);
});

test("a call greets in the voice asked for, with a silent microphone", async () => {
  // One it does not know is the vendor's to refuse: it is not replaced.
  for (const [voice, end] of [
    ["Seojun", "stop"],
    ["not-a-voice", "abort"],
  ] as const) {
    const { call, sockets, requests, send, abort } = setup(link, 200, voice);
    const out = (await call()).getReader();
    const body = requests[0]!.json();
    assert.equal(body.voice, voice);
    // The vendor speaks by itself when it is told to open the conversation.
    assert.deepEqual(body.opening, { mode: "agent" });
    const socket = sockets[0]!;
    socket.open();
    socket.says({ type: "interaction_ready", interaction_id: "abc" });
    const reply = [
      { type: "agent_output_start", output_index: 0 },
      { type: "agent_output_audio", output_index: 0, audio: "AAA=" },
      { type: "agent_output_text_end", output_index: 0, text: "Hello." },
      { type: "agent_output_end", output_index: 0 },
    ];
    for (const event of reply) socket.says(event);
    for (const event of [{ type: "ready" }, ...reply])
      assert.deepEqual((await out.read()).value, event);
    await settled();
    assert.deepEqual(socket.sent, []);
    assert.equal(socket.readyState, 1);
    if (end === "stop") send({ type: "stop" });
    else abort.abort();
    assert.equal((await out.read()).done, true);
    assert.deepEqual(socket.said, [{ type: "stop" }]);
    assert.equal(socket.readyState, 3);
  }
});

test("a call without tools says nothing of them", async () => {
  const { provider, account, session, requests, abort } = setup();
  await provider.liveCall!({ ...session, account, tools: [] });
  assert.equal("tools" in requests[0]!.json(), false);
  abort.abort();
});
