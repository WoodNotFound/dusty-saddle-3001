import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import type { LiveEvent } from "@phi-ai/athena-plugin-sdk/model-provider";
import { harness, KEY, type VendorRequest } from "../../../test-support/harness";
import { caller, settled } from "../../../test-support/live-call";
import { vendorSockets, type VendorSocket } from "../../../test-support/vendor-socket";
import { createGeminiProvider } from "./provider";

const wrongKey = readFileSync(new URL("../__fixtures__/bad-key.body", import.meta.url), "utf8");
const sound = { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm", data: "AAE=" } }] } };
const SETTLE = 400;
const HOLD = 1000;
const LATE = 4000;
const played = (output_index: number) =>
  ({ type: "position", output_index, played_s: 1, done: true }) as const;

/** The plugin with a vendor that is asked by `answer` and called by `sockets`. */
function plugged(answer: (request: VendorRequest) => Response | Promise<Response>) {
  const { sockets, webSocket } = vendorSockets();
  const { api, account } = harness({
    secrets: { apiKey: KEY },
    keyOrigin: "https://generativelanguage.googleapis.com",
    webSocket,
    answer,
  });
  return { sockets, account, provider: createGeminiProvider(api) };
}

/** A call with the clock in the test's hands, and all it has emitted. */
async function called(
  t: TestContext,
  options: {
    model?: string;
    voice?: string;
    languages?: string[];
    answer?: (request: VendorRequest) => Response | Promise<Response>;
  } = {},
) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { sockets, account, provider } = plugged(
    options.answer ?? (() => assert.fail("nothing is to be asked")),
  );
  const { session, abort, send } = caller(
    options.model ?? "gemini-4-live",
    options.voice ?? "Kore",
  );
  const stream = await provider.liveCall!({
    ...session,
    languages: options.languages ?? session.languages,
    account,
  });
  const events: LiveEvent[] = [];
  const end: { error?: any } = {};
  void (async () => {
    for await (const event of stream) events.push(event);
  })().catch((error) => (end.error = error));
  t.after(() => abort.abort());
  return {
    sockets,
    abort,
    events,
    end,
    /** What was emitted since the last time. */
    async heard() {
      await settled();
      return events.splice(0);
    },
    async sends(event: Parameters<typeof send>[0]) {
      send(event);
      await settled();
    },
    async waits(ms: number) {
      t.mock.timers.tick(ms);
      await settled();
    },
  };
}

function setUp(socket: VendorSocket, handle?: string) {
  socket.open();
  socket.says({ setupComplete: {} });
  if (handle) resumable(socket, handle);
}
const resumable = (socket: VendorSocket, newHandle: string) =>
  socket.says({ sessionResumptionUpdate: { newHandle, resumable: true } });
const person = (socket: VendorSocket, text: string) =>
  socket.says({ serverContent: { inputTranscription: { text } } });
const model = (socket: VendorSocket, content: object) => socket.says({ serverContent: content });
const asks = (socket: VendorSocket, id: string, name = "ask_athena") =>
  socket.says({ toolCall: { functionCalls: [{ id, name, args: {} }] } });
const answers = (socket: VendorSocket) =>
  socket.said.flatMap((one) => one.toolResponse?.functionResponses ?? []);
const without = (events: LiveEvent[], ...types: string[]) =>
  events.filter(({ type }) => !types.includes(type));

/** A call in which one request was made, answered and is over. */
async function answered(t: TestContext) {
  const call = await called(t);
  const socket = call.sockets[0]!;
  setUp(socket);
  person(socket, "What's the weather?");
  asks(socket, "first");
  await call.waits(SETTLE);
  await call.sends({ type: "tool_result", call_id: "first", result: "dry" });
  model(socket, sound);
  model(socket, { turnComplete: true });
  await call.heard();
  return { ...call, socket };
}

test("a session is set up to outlast 15 minutes and its connection", async (t) => {
  const { sockets } = await called(t);
  sockets[0]!.open();
  const { setup } = sockets[0]!.said[0];
  assert.deepEqual(setup.contextWindowCompression, { slidingWindow: {} });
  assert.deepEqual(setup.sessionResumption, {});
});

/** What the vendor is told of the voice at the start of a call. */
async function speech(t: TestContext, options: NonNullable<Parameters<typeof called>[1]>) {
  let config: any;
  await t.test(`${options.voice} ${options.languages} ${options.model}`, async (t) => {
    const { sockets } = await called(t, options);
    sockets[0]!.open();
    config = sockets[0]!.said[0].setup.generationConfig.speechConfig;
  });
  return config;
}

test("a preset voice speaks the person's first language, and nothing is asked for it", async (t) => {
  for (const [languages, code, model] of [
    [["zh-CN", "en-US"], "zh-Hans", "gemini-4-live"],
    [["zh-TW"], "zh-Hant", "gemini-live-1"],
    [["en-GB"], "en-GB", "gemini-3.8-live"],
    [["en-CA"], "en", "gemini-3.8-live"],
    [["fr-FR"], "fr", "gemini-3.8-live"],
    [["pt"], "pt-BR", "gemini-3.8-live"],
    [["pt-AO"], "pt-BR", "gemini-3.8-live"],
    // Without a code it is American English, so the next one is nearer.
    [["eo", "de-AT"], "de", "gemini-4-live"],
    [["eo"], undefined, "gemini-4-live"],
    [[], undefined, "gemini-4-live"],
    [["zh-CN"], undefined, "gemini-3.1-flash-live-preview"],
  ] as const) {
    let asked = 0;
    const answer = () => (asked++, new Response("", { status: 404 }));
    const config = await speech(t, { languages: [...languages], model, answer });
    assert.deepEqual(config, {
      voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } },
      ...(code && { languageCode: code }),
    });
    assert.equal(asked, 0);
  }
});

const LIBRARY = [
  { id: "Elinor Ash", display_name: "Elinor Ash", language_code: "en-US" },
  { id: "Elinor", display_name: "Elinor", language_code: "en-GB", accent: "British" },
  { id: "Lin", display_name: "Lin", language_code: "cmn-CN" },
  { id: "Odd", display_name: "Odd", language_code: "not a language" },
  { id: "Ngozi", display_name: "Storyteller", description: "Calm.", language_code: "en-NG" },
  { id: "Plain", display_name: "Plain" },
];
/** The vendor's list. As documented, it is searched by the name a voice is shown
 * with and by its description, not by its id. */
const library = (asked: string[], voices: Record<string, string>[] = LIBRARY) =>
  (({ url }) => {
    const { pathname, searchParams } = new URL(url);
    const search = searchParams.get("search");
    asked.push(pathname + (search ?? ""));
    if (pathname.endsWith("/voices/voice_abc"))
      return Response.json({ id: "voice_abc", type: "replicated", language_code: "ja-JP" });
    const words = (search ?? "").toLowerCase();
    return Response.json({
      voices: voices.filter(({ display_name, description }) =>
        `${display_name}\n${description}`.toLowerCase().includes(words),
      ),
    });
  }) satisfies (request: VendorRequest) => Response;

test("another voice speaks with its own accent, which is asked for by its name", async (t) => {
  const asked: string[] = [];
  const answer = library(asked);
  for (const [voice, code] of [
    ["Elinor", "en-GB"],
    ["Lin", "zh-Hans"],
    // Of these nothing is known, so they speak the person's language.
    ["Odd", "fr"],
    ["Gone", "fr"],
    // The search does not find it, as it is shown with another name.
    ["Ngozi", "fr"],
  ] as const) {
    const config = await speech(t, { voice, languages: ["fr-FR"], answer });
    assert.deepEqual(config, {
      voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } },
      languageCode: code,
    });
    assert.equal(asked.pop(), "/v1beta/voices" + voice);
  }
  // One the person made has another field.
  assert.deepEqual(await speech(t, { voice: "voice_abc", answer }), {
    voiceConfig: { voice: "voice_abc" },
    languageCode: "ja",
  });
  assert.equal(asked.pop(), "/v1beta/voices/voice_abc");
  assert.deepEqual(asked, []);

  // The call does not hang on it.
  const refused = () => new Response("", { status: 503 });
  assert.equal(
    (await speech(t, { voice: "Elinor", languages: ["fr-FR"], answer: refused })).languageCode,
    "fr",
  );
});

test("the accents in a list that was read are remembered for that account", async () => {
  const many = Array.from({ length: 5000 }, (_, at) => ({ id: `v${at}`, display_name: `v${at}` }));
  for (const [voices, voice, code, searches] of [
    [LIBRARY, "Ngozi", "en-NG", 0],
    // It has no accent, and there is no need to ask again.
    [LIBRARY, "Plain", "fr", 0],
    // Not without end: the first are forgotten.
    [[...LIBRARY, ...many], "Elinor", "en-GB", 1],
  ] as const)
    for (const job of ["liveCall", "speak"] as const) {
      const asked: string[] = [];
      const { provider, account, sockets } = plugged(library(asked, [...voices]));
      const calls = async (whose: typeof account) => {
        const { session, abort } = caller("gemini-4-live", voice);
        await provider.liveCall!({ ...session, languages: ["fr-FR"], account: whose });
        const socket = sockets.at(-1)!;
        socket.open();
        abort.abort();
        return socket.said[0].setup.generationConfig.speechConfig.languageCode;
      };
      const { signal } = new AbortController();
      await provider.voices!({ account, signal, model: "gemini-4-live", job });
      asked.length = 0;
      assert.equal(await calls(account), code);
      assert.equal(asked.length, searches);
      // What was asked once is remembered as well.
      assert.equal(await calls(account), code);
      assert.equal(asked.length, searches);
      await calls({ ...account });
      assert.equal(asked.length, searches + 1);
    }
});

/** A vendor that answers only once it is no longer waited for. */
const silent = ({ signal }: VendorRequest) =>
  new Promise<Response>((_, reject) =>
    signal!.addEventListener("abort", () => reject(signal!.reason)),
  );

test("a call waits three seconds for the accent of its voice, then does without", async (t) => {
  const limits: { ms: number; end: () => void }[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    const limit = new AbortController();
    limits.push({ ms, end: () => limit.abort(new DOMException("late", "TimeoutError")) });
    return limit.signal;
  });
  const { provider, account, sockets } = plugged(silent);
  const { session, abort } = caller("gemini-4-live", "Elinor");
  const call = provider.liveCall!({ ...session, languages: ["fr-FR"], account });
  await settled();
  assert.equal(sockets.length, 0);
  assert.deepEqual(
    limits.map(({ ms }) => ms),
    [3000],
  );
  limits[0]!.end();
  await call;
  sockets[0]!.open();
  assert.deepEqual(sockets[0]!.said[0].setup.generationConfig.speechConfig, {
    voiceConfig: { prebuiltVoiceConfig: { voiceName: "Elinor" } },
    languageCode: "fr",
  });
  abort.abort();
});

test("a call that is given up while the accent is asked for opens no socket", async (t) => {
  // So that it is not the limit that ends the request.
  t.mock.method(AbortSignal, "timeout", () => new AbortController().signal);
  const { provider, account, sockets } = plugged(silent);
  const { session, abort } = caller("gemini-4-live", "Elinor");
  const call = provider.liveCall!({ ...session, account });
  await settled();
  abort.abort();
  await assert.rejects(call, { name: "AbortError" });
  assert.equal(sockets.length, 0);
});

test("a call greets in the voice asked for, with a silent microphone", async (t) => {
  // One it does not know is the vendor's to refuse: it is not replaced.
  for (const [voice, end] of [
    ["Fenrir", "stop"],
    ["not-a-voice", "abort"],
  ] as const)
    await t.test(voice, async (t) => {
      const { sockets, heard, sends, abort } = await called(t, { voice, model: "gemini-3.8-live" });
      const socket = sockets[0]!;
      const send = socket.send.bind(socket);
      socket.send = (data) => {
        send(data);
        // It greets when it is asked to, and not before.
        if (!JSON.parse(String(data)).realtimeInput?.text) return;
        model(socket, { ...sound, outputTranscription: { text: "Hello." } });
        model(socket, { turnComplete: true });
      };
      setUp(socket);
      assert.deepEqual(await heard(), [
        { type: "ready" },
        { type: "agent_output_start", output_index: 0 },
        { type: "agent_output_audio", output_index: 0, audio: "AAE=" },
        { type: "agent_output_text", output_index: 0, text: "Hello." },
        { type: "agent_output_end", output_index: 0 },
      ]);
      const { voiceConfig } = socket.said[0].setup.generationConfig.speechConfig;
      assert.deepEqual(voiceConfig, { prebuiltVoiceConfig: { voiceName: voice } });
      assert.equal(socket.said.length, 2);
      assert.equal(socket.readyState, 1);
      if (end === "stop") await sends({ type: "stop" });
      else abort.abort();
      await settled();
      assert.equal(socket.readyState, 3);
      assert.equal(sockets.length, 1);
    });
});

test("a request is the whole sentence, though the model asks or speaks in the middle", async (t) => {
  const { sockets, heard, waits } = await called(t);
  const socket = sockets[0]!;
  setUp(socket);
  person(socket, "What's the wea");
  asks(socket, "t");
  model(socket, sound);
  // The sound is not held for the words.
  assert.deepEqual(without(await heard(), "user_hearing"), [
    { type: "ready" },
    { type: "agent_output_start", output_index: 0 },
    { type: "agent_output_audio", output_index: 0, audio: "AAE=" },
  ]);
  await waits(SETTLE - 1);
  person(socket, "ther?");
  await waits(SETTLE - 1);
  assert.deepEqual(without(await heard(), "user_hearing"), []);
  await waits(1);
  assert.deepEqual(await heard(), [
    { type: "user_input", text: "What's the weather?" },
    { type: "tool_call", call_id: "t", name: "ask_athena", arguments: "{}" },
  ]);
});

test("the end of a reply the person cut or outlasted is no answer to their words", async (t) => {
  const over = { turnComplete: true };
  for (const [name, ...order] of [
    ["words, cut, end", "words", { interrupted: true }, over],
    ["cut, words, end", { interrupted: true }, "words", over],
    ["cut, end, words", { interrupted: true }, over, "words"],
    ["words, end", { generationComplete: true }, "words", over],
  ] as const)
    await t.test(name, async (t) => {
      const { sockets, heard, waits } = await called(t);
      const socket = sockets[0]!;
      setUp(socket);
      person(socket, "Tell me a story.");
      model(socket, sound);
      await waits(SETTLE);
      model(socket, sound);
      await heard();
      for (const one of order)
        if (one === "words") person(socket, "No, send Anna");
        else model(socket, one);
      await waits(SETTLE + 100);
      person(socket, " the report.");
      asks(socket, "t");
      await waits(SETTLE);
      assert.deepEqual(
        (await heard()).filter(({ type }) => type === "user_input" || type === "tool_call"),
        [
          { type: "user_input", text: "No, send Anna the report." },
          { type: "tool_call", call_id: "t", name: "ask_athena", arguments: "{}" },
        ],
      );
    });
});

test("words that are still being guessed at keep the sentence open", async (t) => {
  const { sockets, heard, waits } = await called(t);
  const socket = sockets[0]!;
  setUp(socket);
  person(socket, "Send Anna");
  model(socket, sound);
  for (let i = 0; i < 3; i++) {
    await waits(SETTLE - 100);
    model(socket, { interimInputTranscription: { text: " the rep" } });
  }
  person(socket, " the report.");
  await waits(SETTLE);
  assert.deepEqual(
    (await heard()).filter(({ type }) => type === "user_input"),
    [{ type: "user_input", text: "Send Anna the report." }],
  );
});

test("words the model does not answer are confirmed by themselves", async (t) => {
  const { sockets, heard, waits } = await called(t);
  const socket = sockets[0]!;
  setUp(socket);
  model(socket, sound);
  model(socket, { turnComplete: true });
  person(socket, "What is two plus two?");
  await waits(LATE - 1);
  assert.equal((await heard()).at(-1)?.type, "user_hearing");
  await waits(1);
  assert.deepEqual(await heard(), [{ type: "user_input", text: "What is two plus two?" }]);
  // A slow model may only now ask for it.
  asks(socket, "t");
  await waits(HOLD);
  assert.deepEqual(
    (await heard()).map(({ type }) => type),
    ["tool_call"],
  );
});

test("a full stop that comes late is not a request", async (t) => {
  const { sockets, heard, waits } = await called(t);
  const socket = sockets[0]!;
  setUp(socket);
  person(socket, "Mail Anna the report");
  asks(socket, "first");
  await waits(SETTLE);
  await heard();
  person(socket, ".");
  asks(socket, "second");
  await waits(LATE);
  assert.deepEqual(without(await heard(), "user_hearing"), [
    { type: "tool_call", call_id: "second", name: "ask_athena", arguments: "{}" },
  ]);
});

test("a pause in a sentence does not end it while the model is silent", async (t) => {
  const { sockets, heard, waits } = await called(t);
  setUp(sockets[0]!);
  person(sockets[0]!, "Book a table");
  await waits(SETTLE * 5);
  person(sockets[0]!, " for four.");
  await waits(SETTLE);
  assert.deepEqual(without(await heard(), "ready", "user_hearing"), []);
  asks(sockets[0]!, "t");
  assert.deepEqual((await heard())[0], { type: "user_input", text: "Book a table for four." });
});

test("a tool call waits no longer than a second for words that go on", async (t) => {
  const { sockets, heard, waits } = await called(t);
  setUp(sockets[0]!);
  person(sockets[0]!, "one");
  asks(sockets[0]!, "t");
  for (let waited = 0; waited < HOLD; waited += 250) {
    assert.deepEqual(without(await heard(), "ready", "user_hearing"), []);
    person(sockets[0]!, " more");
    await waits(250);
  }
  assert.deepEqual(without(await heard(), "user_hearing"), [
    { type: "user_input", text: "one more more more more" },
    { type: "tool_call", call_id: "t", name: "ask_athena", arguments: "{}" },
  ]);
});

test("a tool call after the turn goes with its own request, not the next words", async (t) => {
  const { socket, heard, waits } = await answered(t);
  asks(socket, "chained");
  await waits(HOLD);
  assert.deepEqual(await heard(), [
    { type: "tool_call", call_id: "chained", name: "ask_athena", arguments: "{}" },
  ]);
  person(socket, "Thanks.");
  model(socket, sound);
  await waits(SETTLE);
  assert.deepEqual(
    without(await heard(), "user_hearing").map(({ type }) => type),
    ["agent_output_start", "agent_output_audio", "user_input"],
  );
});

test("a tool call after an answered question waits for its own words", async (t) => {
  for (const interactionStatus of ["IN_PROGRESS", "IDLE"])
    await t.test(interactionStatus, async (t) => {
      const { sockets, heard, waits } = await called(t);
      const socket = sockets[0]!;
      setUp(socket);
      person(socket, "What is a good name for a cat?");
      model(socket, sound);
      await waits(SETTLE);
      model(socket, { turnComplete: true, interactionStatus });
      await heard();
      asks(socket, "mail");
      await waits(200);
      person(socket, "Mail Anna the report.");
      await waits(SETTLE);
      assert.deepEqual(without(await heard(), "user_hearing"), [
        { type: "user_input", text: "Mail Anna the report." },
        { type: "tool_call", call_id: "mail", name: "ask_athena", arguments: "{}" },
      ]);
      model(socket, { turnComplete: true, interactionStatus: "IDLE" });
      asks(socket, "unheard");
      await waits(HOLD);
      assert.deepEqual(await heard(), []);
      assert.ok(answers(socket).at(-1).response.error);
    });
});

test("a tool call after a few words of the model is for the request still in progress", async (t) => {
  const paused = { turnComplete: true, interactionStatus: "IN_PROGRESS" };
  for (const [name, before] of [
    ["words confirmed before the turn's end", SETTLE],
    ["words confirmed after it", 0],
  ] as const)
    await t.test(name, async (t) => {
      const { sockets, heard, waits } = await called(t);
      const socket = sockets[0]!;
      setUp(socket);
      person(socket, "Mail Anna the report.");
      model(socket, sound);
      await waits(before);
      model(socket, paused);
      await waits(SETTLE);
      await heard();
      asks(socket, "mail");
      await waits(HOLD);
      assert.deepEqual(await heard(), [
        { type: "tool_call", call_id: "mail", name: "ask_athena", arguments: "{}" },
      ]);
      assert.deepEqual(answers(socket), []);
    });
  await t.test("not once the model has said it is done", async (t) => {
    const { sockets, heard, waits } = await called(t);
    const socket = sockets[0]!;
    setUp(socket);
    person(socket, "What is a good name for a cat?");
    model(socket, sound);
    await waits(SETTLE);
    model(socket, paused);
    model(socket, sound);
    model(socket, { turnComplete: true, interactionStatus: "IDLE" });
    await heard();
    asks(socket, "unheard");
    await waits(HOLD);
    assert.deepEqual(await heard(), []);
    assert.equal(answers(socket).length, 1);
  });
});

test("a tool call for words that never arrive is not taken for the request before", async (t) => {
  const { socket, heard, waits } = await answered(t);
  model(socket, { interimInputTranscription: { text: "Hang" } });
  asks(socket, "unheard");
  await waits(HOLD);
  assert.deepEqual(without(await heard(), "user_hearing"), []);
  assert.equal(answers(socket).at(-1).id, "unheard");
  assert.ok(answers(socket).at(-1).response.error);
});

test("a held tool call gets an answer when the person cuts in", async (t) => {
  const { sockets, heard, waits } = await called(t);
  const socket = sockets[0]!;
  setUp(socket);
  person(socket, "Is it");
  asks(socket, "cancelled");
  asks(socket, "left");
  socket.says({ toolCallCancellation: { ids: ["cancelled"] } });
  model(socket, { interrupted: true });
  assert.deepEqual(answers(socket), [
    { id: "left", name: "ask_athena", response: { error: "Not done: the caller spoke again." } },
  ]);
  await waits(HOLD);
  assert.deepEqual(without(await heard(), "ready", "user_hearing"), []);
});

test("a tool the host does not have is answered, and the call goes on", async (t) => {
  const { sockets, heard, end } = await called(t);
  setUp(sockets[0]!);
  asks(sockets[0]!, "x", "launch_rocket");
  assert.deepEqual(await heard(), [{ type: "ready" }]);
  assert.deepEqual(answers(sockets[0]!), [
    { id: "x", name: "launch_rocket", response: { error: "There is no such tool." } },
  ]);
  assert.equal(end.error, undefined);
});

test("an error ends the call before it began, not later", async (t) => {
  await t.test("before", async (t) => {
    const { sockets, end } = await called(t);
    sockets[0]!.open();
    sockets[0]!.says({ error: { code: 400 } });
    await settled();
    assert.equal(end.error?.code, "refused");
  });
  await t.test("later", async (t) => {
    const { sockets, end } = await called(t);
    setUp(sockets[0]!);
    sockets[0]!.says({ error: { code: 400 } });
    await settled();
    assert.equal(end.error, undefined);
  });
});

test("a close before the call began is told by asking for the model", async (t) => {
  for (const [name, close, answer, code] of [
    ["wrong key", 1008, () => new Response(wrongKey, { status: 400 }), "key_rejected"],
    ["wrong key, other code", 1007, () => new Response(wrongKey, { status: 400 }), "key_rejected"],
    ["no such model", 1008, () => Response.json({}, { status: 404 }), "refused"],
    ["wrong setup", 1007, () => Response.json({}), "refused"],
    // The vendor has one code for a used up quota and for its own failures.
    ["quota or failure", 1011, undefined, "unreachable"],
  ] as const)
    await t.test(name, async (t) => {
      const { sockets, end } = await called(t, { answer });
      sockets[0]!.open();
      sockets[0]!.closed(close);
      for (let i = 0; i < 5; i++) await settled();
      assert.equal(end.error?.code, code);
      assert.equal(sockets.length, 1);
    });
});

test("the call goes on in a new connection when the vendor says goodbye", async (t) => {
  const { sockets, heard, sends, waits, abort } = await called(t);
  const [first] = sockets as [VendorSocket];
  setUp(first, "early");
  model(first, sound);
  first.says({ goAway: { timeLeft: "50s" } });
  model(first, { turnComplete: true });
  resumable(first, "late");
  await waits(10_000);
  // The reply still plays.
  assert.equal(first.readyState, 1);
  await sends(played(0));
  assert.equal(first.readyState, 3);
  await sends({ type: "audio", pcm: new Uint8Array([1, 2]) });
  await waits(0);
  const second = sockets[1]!;
  second.open();
  await sends({ type: "audio", pcm: new Uint8Array([3, 4]) });
  assert.deepEqual(second.said[0].setup.sessionResumption, { handle: "late" });
  assert.deepEqual(
    { ...second.said[0].setup, sessionResumption: {} },
    { ...first.said[0].setup, sessionResumption: {} },
  );
  second.says({ setupComplete: {} });
  await settled();
  // Neither a second greeting nor the sound from in between.
  assert.equal(second.said.length, 1);
  await sends({ type: "audio", pcm: new Uint8Array([5, 6]) });
  assert.equal(second.said[1].realtimeInput.audio.data, "BQY=");
  model(second, sound);
  assert.deepEqual(
    (await heard()).map((event) => [event.type, "output_index" in event && event.output_index]),
    [
      ["ready", false],
      ["agent_output_start", 0],
      ["agent_output_audio", 0],
      ["agent_output_end", 0],
      ["agent_output_start", 1],
      ["agent_output_audio", 1],
    ],
  );
  abort.abort();
  assert.equal(second.readyState, 3);
});

test("a goodbye in a quiet moment is followed at once, if the handle has everything", async (t) => {
  for (const [name, before, changes] of [
    ["quiet", () => {}, true],
    ["not resumable", (s) => s.says({ sessionResumptionUpdate: { resumable: false } }), false],
    ["speaking", (s) => person(s, "Please"), false],
    ["asked", (s) => asks(s, "t"), false],
  ] as [string, (socket: VendorSocket) => void, boolean][])
    await t.test(name, async (t) => {
      const { sockets, waits } = await called(t);
      setUp(sockets[0]!, "h");
      before(sockets[0]!);
      sockets[0]!.says({ goAway: { timeLeft: "50s" } });
      await waits(0);
      assert.equal(sockets.length, changes ? 2 : 1);
      if (changes) return;
      // At the latest before the vendor ends it.
      await waits(44_999);
      assert.equal(sockets.length, 1);
      await waits(1);
      await waits(0);
      assert.equal(sockets.length, 2);
    });
});

test("a sentence is not cut in two by a change of the connection", async (t) => {
  await t.test("by a new handle", async (t) => {
    const { sockets, waits } = await called(t);
    setUp(sockets[0]!);
    sockets[0]!.says({ goAway: { timeLeft: "50s" } });
    person(sockets[0]!, "Please mail");
    resumable(sockets[0]!, "h");
    await waits(0);
    assert.equal(sockets.length, 1);
  });
  await t.test("by the end of the connection", async (t) => {
    const { sockets, heard, waits } = await called(t);
    setUp(sockets[0]!, "h");
    person(sockets[0]!, "Please mail");
    sockets[0]!.closed(1006);
    await waits(0);
    setUp(sockets[1]!);
    await waits(SETTLE);
    person(sockets[1]!, " Anna.");
    asks(sockets[1]!, "t");
    await waits(SETTLE);
    assert.deepEqual(without(await heard(), "ready", "user_hearing"), [
      { type: "user_input", text: "Please mail Anna." },
      { type: "tool_call", call_id: "t", name: "ask_athena", arguments: "{}" },
    ]);
  });
});

test("a lost connection ends open requests and replies, not the call", async (t) => {
  const { sockets, heard, sends, waits, end } = await called(t);
  const [first] = sockets as [VendorSocket];
  setUp(first, "h");
  person(first, "Rain?");
  asks(first, "t");
  model(first, sound);
  await waits(SETTLE);
  await heard();
  first.closed(1006);
  assert.deepEqual(await heard(), [
    { type: "tool_cancel", call_id: "t" },
    { type: "agent_output_end", output_index: 0 },
  ]);
  await sends({ type: "tool_result", call_id: "t", result: "too late" });
  await waits(0);
  setUp(sockets[1]!);
  await settled();
  assert.deepEqual(answers(sockets[1]!), []);
  // What still plays from before can be cut.
  model(sockets[1]!, { interrupted: true });
  assert.deepEqual((await heard())[0], { type: "agent_output_cancel", output_index: 0 });
  assert.equal(end.error, undefined);
});

test("a call does not go on without a handle, nor try new connections forever", async (t) => {
  await t.test("no handle", async (t) => {
    const { sockets, end } = await called(t);
    setUp(sockets[0]!);
    sockets[0]!.closed(1011);
    await settled();
    assert.equal(end.error?.code, "unreachable");
    assert.equal(sockets.length, 1);
  });
  await t.test("each is closed", async (t) => {
    const { sockets, end, waits } = await called(t);
    setUp(sockets[0]!, "h");
    for (let i = 0; i < 20 && !end.error; i++) {
      sockets.at(-1)!.closed(1008);
      await waits(1000);
    }
    assert.equal(end.error?.code, "unreachable");
    assert.equal(sockets.length, 7);
  });
  await t.test("none is set up", async (t) => {
    const { sockets, end, waits } = await called(t);
    setUp(sockets[0]!, "h");
    sockets[0]!.closed(1006);
    for (let waited = 0; waited < 14_000; waited += 1000) await waits(1000);
    assert.equal(end.error, undefined);
    await waits(1000);
    assert.equal(end.error?.code, "unreachable");
    assert.ok(sockets.every(({ readyState }) => readyState === 3));
  });
});

test("hanging up between two connections opens no other", async (t) => {
  const { sockets, abort, waits, end } = await called(t);
  setUp(sockets[0]!, "h");
  sockets[0]!.closed(1006);
  abort.abort();
  await waits(60_000);
  assert.equal(sockets.length, 1);
  assert.equal(end.error, undefined);
});
