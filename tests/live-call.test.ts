import assert from "node:assert/strict";
import test from "node:test";
import { VOICE_KINDS, type VoicesCall } from "@phi-ai/athena-plugin-sdk/model-provider";
import { createTestApi } from "@phi-ai/athena-plugin-sdk/testing";
import type { AthenaPlugin } from "@phi-ai/athena-plugin-sdk/athena-plugin";
import { openAIPlugin } from "../plugins/openai/src/index";
import { azureOpenAIPlugin } from "../plugins/azure-openai/src/index";
import { openAICompatiblePlugin } from "../plugins/openai-compatible/src/index";
import { xaiPlugin } from "../plugins/xai/src/index";
import { bailianPlugin } from "../plugins/bailian/src/index";
import { elevenLabsPlugin } from "../plugins/elevenlabs/src/index";
import { geminiPlugin } from "../plugins/gemini/src/index";
import { vendorSockets, type VendorSocket } from "../test-support/vendor-socket";
import { caller, settled } from "../test-support/live-call";

const apiKey = "fake-only-for-tests";
const openai = "gpt-realtime-2.1";
const endpoint = "https://resource.openai.azure.com";
const host = "https://test.cn-beijing.maas.aliyuncs.com";

/** The plugin with an account of its own, and no vendor but the sockets. */
async function started(plugin: AthenaPlugin) {
  const { webSocket, sockets } = vendorSockets();
  const { api, providers, account } = createTestApi({
    manifest: plugin.manifest,
    settings:
      plugin === azureOpenAIPlugin
        ? { endpoint, deployments: "my-live=" + openai }
        : plugin === bailianPlugin
          ? { host }
          : {},
    instances:
      plugin === openAICompatiblePlugin
        ? [
            {
              id: "chosen",
              contributionId: "openai-compatible",
              settings: { baseUrl: "https://custom.example/edge/v1" },
              secrets: { apiKey },
            },
          ]
        : [],
    secrets: { apiKey },
    catalogs: {},
    fetch: async () => assert.fail("Unexpected network call"),
    webSocket,
  });
  await plugin.activate(api);
  const [provider] = providers.values();
  assert.ok(provider?.supports.includes("liveCall"));
  assert.deepEqual(provider.supports, plugin.manifest.contributes.providers?.[0]?.supports);
  const whose = { account, ...(plugin === openAICompatiblePlugin && { instanceId: "chosen" }) };
  return { provider, sockets, whose };
}

async function connected(
  plugin: AthenaPlugin,
  model: string,
  changed: object = {},
  vendor: (ws: VendorSocket) => void = () => {},
) {
  const { provider, sockets, whose } = await started(plugin);
  const { session, abort, send } = caller(model);
  const ask = async (model: string) =>
    provider.liveCall!({ ...session, ...changed, model, ...whose });
  await assert.rejects(ask("just-tts"), { code: "unsupported" });
  assert.equal(sockets.length, 0);
  const reader = (await ask(model)).getReader();
  const ws = sockets[0]!;
  assert.equal(sockets.length, 1);
  vendor(ws);
  ws.open();
  return { ws, reader, send, abort, next: async () => (await reader.read()).value };
}

for (const [plugin, model, url] of [
  [openAIPlugin, openai, "wss://api.openai.com/v1/realtime"],
  [azureOpenAIPlugin, "my-live", "wss://resource.openai.azure.com/openai/v1/realtime"],
  [openAICompatiblePlugin, openai, "wss://custom.example/edge/v1/realtime"],
  [xaiPlugin, "grok-voice-3.0", "wss://api.grok.com/v1/realtime"],
  [
    bailianPlugin,
    "qwen3.8-omni-flash-realtime",
    "wss://test.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime",
  ],
] as const)
  test(
    plugin.manifest.id + " runs a full duplex call and uses the current transcript for tools",
    async () => {
      const { ws, send, abort, next, reader } = await connected(plugin, model);
      const qwen = plugin === bailianPlugin;
      const open = plugin !== xaiPlugin && !qwen;
      const kind = qwen ? "audio" : "output_audio";
      assert.equal(ws.url, url + "?model=" + model);
      if (plugin === azureOpenAIPlugin) assert.equal(ws.headers.get("api-key"), apiKey);
      else assert.equal(ws.headers.get("authorization"), "Bearer " + apiKey);
      const [setup] = ws.said;
      assert.equal(setup.type, "session.update");
      const config = setup.session;
      assert.ok(config.instructions.includes("River"));
      assert.ok(config.instructions.includes("Copernicus"));
      assert.equal(config.tools[0].type, "function");
      assert.equal((qwen ? config.tools[0].function : config.tools[0]).name, "ask_athena");
      assert.equal(config.audio.output.format[qwen ? "sample_rate" : "rate"], 24000);
      assert.equal(config.audio.input.format[qwen ? "sample_rate" : "rate"], open ? 24000 : 16000);
      assert.equal(JSON.stringify(setup).includes(apiKey), false);
      ws.says({ type: "session.updated" });
      assert.deepEqual(await next(), { type: "ready" });
      assert.equal(ws.said.at(-1).type, "response.create");
      if (open) assert.deepEqual(ws.said.at(-1).response, { tool_choice: "none" });
      send({ type: "audio", pcm: new Uint8Array(3200) });
      await settled();
      const appended = ws.said.at(-1);
      assert.equal(appended.type, "input_audio_buffer.append");
      const n = Buffer.from(appended.audio, "base64").length;
      assert.ok(open ? n > 4700 && n <= 4800 : n === 3200);
      ws.says({ type: "response.created", response: { id: "hello" } });
      ws.says({
        type: "response." + kind + ".delta",
        item_id: "r",
        delta: Buffer.alloc(4800).toString("base64"),
      });
      assert.deepEqual(await next(), { type: "agent_output_start", output_index: 0 });
      assert.equal((await next())?.type, "agent_output_audio");
      ws.says({ type: "input_audio_buffer.speech_started", item_id: "question" });
      assert.equal((await next())?.type, "agent_output_cancel");
      assert.deepEqual(await next(), { type: "agent_output_heard", output_index: 0, text: "" });
      send({ type: "position", output_index: 0, played_s: 0.05, done: true });
      await settled();
      if (!qwen)
        assert.deepEqual(ws.said.at(-1), {
          type: "conversation.item.truncate",
          item_id: "r",
          content_index: 0,
          audio_end_ms: 50,
        });
      ws.says({ type: "response.done", response: { id: "hello", status: "cancelled" } });
      ws.says({ type: "input_audio_buffer.speech_stopped", item_id: "question" });
      ws.says({ type: "response.created", response: { id: "weather" } });
      ws.says({
        type: "response.function_call_arguments.done",
        call_id: "t",
        name: "ask_athena",
        arguments: '{"request":"rain"}',
      });
      ws.says({ type: "response.done", response: { id: "weather", status: "completed" } });
      ws.says({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "question",
        transcript: "Is it raining?",
      });
      assert.deepEqual(await next(), { type: "user_input", text: "Is it raining?" });
      assert.equal((await next())?.type, "tool_call");
      send({ type: "tool_result", call_id: "t", result: "dry" });
      await settled();
      assert.equal(ws.said.at(-2).item.output, "dry");
      assert.equal(ws.said.at(-1).type, "response.create");
      ws.says({ type: "response.created", response: { id: "answer" } });
      ws.says({ type: "response." + kind + "_transcript.done", item_id: "a", transcript: "No." });
      ws.says({ type: "response." + kind + ".delta", item_id: "a", delta: "AAA=" });
      ws.says({ type: "response.done", response: { id: "answer", status: "completed" } });
      assert.equal((await next())?.type, "agent_output_start");
      assert.deepEqual(await next(), {
        type: "agent_output_text_end",
        output_index: 1,
        text: "No.",
      });
      assert.equal((await next())?.type, "agent_output_audio");
      assert.equal((await next())?.type, "agent_output_end");
      abort.abort();
      assert.equal(ws.readyState, 3);
      assert.equal((await reader.read()).done, true);
    },
  );

/** A vendor that takes the session and gives a reply when it is asked for one. */
function greets(ws: VendorSocket) {
  const send = ws.send.bind(ws);
  const says = (...messages: object[]) =>
    queueMicrotask(() => messages.forEach((message) => ws.says(message)));
  ws.send = (data) => {
    send(data);
    const { type } = JSON.parse(String(data));
    if (type === "session.update") says({ type: "session.updated" });
    if (type === "response.create")
      says(
        { type: "response.created", response: { id: "hello" } },
        { type: "response.output_audio.delta", item_id: "r", delta: "AAA=" },
        { type: "response.output_audio_transcript.done", item_id: "r", transcript: "Hello." },
        { type: "response.done", response: { id: "hello", status: "completed" } },
      );
  };
}

for (const [plugin, model, voice] of [
  [openAIPlugin, openai, "ballad"],
  [azureOpenAIPlugin, "my-live", "sage"],
  [openAICompatiblePlugin, openai, "echo"],
  [xaiPlugin, "grok-voice-3.0", "carina"],
] as const)
  test(
    plugin.manifest.id + " greets in the voice asked for, with a silent microphone",
    async () => {
      // One it does not know is the vendor's to refuse: it is not replaced.
      for (const [asked, end] of [
        [voice, "stop"],
        ["not-a-voice", "abort"],
      ] as const) {
        const { ws, reader, next, send, abort } = await connected(
          plugin,
          model,
          { voice: asked },
          greets,
        );
        assert.deepEqual(await next(), { type: "ready" });
        assert.deepEqual(await next(), { type: "agent_output_start", output_index: 0 });
        assert.deepEqual(await next(), {
          type: "agent_output_audio",
          output_index: 0,
          audio: "AAA=",
        });
        assert.deepEqual(await next(), {
          type: "agent_output_text_end",
          output_index: 0,
          text: "Hello.",
        });
        assert.deepEqual(await next(), { type: "agent_output_end", output_index: 0 });
        const { session } = ws.said[0];
        assert.equal(plugin === xaiPlugin ? session.voice : session.audio.output.voice, asked);
        assert.equal(ws.said.filter(({ type }) => type === "response.create").length, 1);
        assert.ok(ws.said.every(({ type }) => type !== "input_audio_buffer.append"));
        assert.equal(ws.readyState, 1);
        if (end === "stop") send({ type: "stop" });
        else abort.abort();
        assert.equal((await reader.read()).done, true);
        assert.equal(ws.readyState, 3);
      }
    },
  );

// Soniox takes them in a request, not over the socket: see its own test.
for (const [plugin, model] of [
  [openAIPlugin, openai],
  [azureOpenAIPlugin, "my-live"],
  [openAICompatiblePlugin, openai],
  [xaiPlugin, "grok-voice-3.0"],
  [bailianPlugin, "qwen3.8-omni-flash-realtime"],
  [elevenLabsPlugin, "eleven_realtime_v1_mini"],
  [geminiPlugin, "gemini-3.8-live"],
] as const)
  test(plugin.manifest.id + " says nothing of tools in a call that has none", async () => {
    const { ws, next, abort } = await connected(plugin, model, { tools: [] });
    ws.says(plugin === geminiPlugin ? { setupComplete: {} } : { type: "session.updated" });
    assert.deepEqual(await next(), { type: "ready" });
    // The session, and the greeting that is asked for.
    assert.equal(ws.said.length, plugin === xaiPlugin ? 3 : 2);
    assert.doesNotMatch(JSON.stringify(ws.said), /tool/i);
    abort.abort();
  });

for (const plugin of [openAIPlugin, azureOpenAIPlugin, openAICompatiblePlugin])
  test(plugin.manifest.id + " tells the voices of a call without asking the vendor", async () => {
    // `started` fails on any request.
    const { provider, whose } = await started(plugin);
    const { signal } = new AbortController();
    const model = plugin === azureOpenAIPlugin ? "my-live" : openai;
    const asked = { model, signal, ...whose };
    const voices = await provider.voices!({ ...asked, job: "liveCall" });
    assert.deepEqual(
      voices.map(({ id }) => id),
      "alloy ash ballad coral echo sage shimmer verse marin cedar".split(" "),
    );
    // Each kind is the voice it has been so far.
    assert.deepEqual(
      VOICE_KINDS.map((kind) =>
        voices.filter(({ kinds }) => kinds?.includes(kind)).map((v) => v.id),
      ),
      [["coral"], ["shimmer"], ["marin"], ["cedar"], ["verse"], ["ash"]],
    );
    if (plugin === openAICompatiblePlugin) return;
    // It does not read aloud, and a missing `job` means that.
    assert.deepEqual(await provider.voices!({ ...asked, job: "speak" }), []);
    assert.deepEqual(await provider.voices!(asked as unknown as VoicesCall & typeof whose), []);
  });

test("a complete arguments event on a cancelled or superseded turn cannot start a task", async () => {
  const { ws, next, abort } = await connected(openAIPlugin, openai);
  const turn = (id: string) => {
    ws.says({ type: "input_audio_buffer.speech_started", item_id: id });
    ws.says({ type: "input_audio_buffer.speech_stopped", item_id: id });
    ws.says({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: id,
      transcript: id,
    });
  };
  const ask = (id: string) => {
    ws.says({ type: "response.created", response: { id } });
    ws.says({
      type: "response.function_call_arguments.done",
      name: "ask_athena",
      response_id: id,
      call_id: id,
      arguments: '{"request":"read the weather"}',
    });
  };
  const done = (id: string, status: string) =>
    ws.says({ type: "response.done", response: { id, status } });
  try {
    ws.says({ type: "session.updated" });
    assert.equal((await next())?.type, "ready");
    done("hello", "completed");
    turn("first");
    assert.equal((await next())?.type, "user_input");
    ask("cancelled");
    done("cancelled", "cancelled");
    ask("incomplete");
    done("incomplete", "incomplete");
    ask("late");
    turn("second");
    done("late", "completed");
    assert.deepEqual(await next(), { type: "user_input", text: "second" });
    ask("accepted");
    done("accepted", "completed");
    assert.deepEqual(await next(), {
      type: "tool_call",
      name: "ask_athena",
      call_id: "accepted",
      arguments: '{"request":"read the weather"}',
    });
  } finally {
    abort.abort();
  }
});

test("the transcript of a call gets the languages and names, as the model takes them", async () => {
  const heardBy = async (plugin: AthenaPlugin, model: string, changed: object = {}) => {
    const { ws, abort } = await connected(plugin, model, changed);
    abort.abort();
    return ws.said[0].session.audio.input.transcription;
  };
  const asked = { languages: ["en-GB", "zh-CN", "yue"], terms: ["Copernicus", "<b>", " "] };
  for (const plugin of [openAIPlugin, openAICompatiblePlugin]) {
    assert.deepEqual(await heardBy(plugin, openai, asked), {
      model: "gpt-transcribe",
      languages: ["en", "zh-cn", "yue"],
      keywords: ["Copernicus"],
    });
    assert.deepEqual(await heardBy(plugin, openai, { languages: [], terms: [] }), {
      model: "gpt-transcribe",
    });
  }
  // Whisper takes one language, and names only as the text before.
  assert.deepEqual(await heardBy(azureOpenAIPlugin, "my-live", asked), {
    model: "whisper-1",
    prompt: "Copernicus",
  });
  assert.deepEqual(
    await heardBy(azureOpenAIPlugin, "my-live", { languages: ["zh-CN"], terms: ["Ada", "Bob"] }),
    { model: "whisper-1", language: "zh", prompt: "Ada, Bob" },
  );
  const long = Array.from({ length: 48 }, (_, i) => "name number " + i);
  const { prompt } = await heardBy(azureOpenAIPlugin, "my-live", {
    languages: ["yue"],
    terms: long,
  });
  assert.ok(prompt.length <= 200 && prompt.startsWith("name number 0, name number 1,"));
});

test("OpenAI's own words for a spent balance end a call that is under way", async () => {
  for (const [plugin, model] of [
    [openAIPlugin, openai],
    [azureOpenAIPlugin, "my-live"],
  ] as const) {
    const { ws, next } = await connected(plugin, model);
    ws.says({ type: "session.updated" });
    assert.equal((await next())?.type, "ready");
    ws.says({ type: "error", error: { type: "server_error" } });
    ws.says({ type: "error", error: { code: "rate_limit_exceeded" } });
    assert.equal(ws.readyState, 1);
    ws.says({ type: "error", error: { code: "credit_balance_exhausted" } });
    await assert.rejects(next(), { code: "quota" });
  }
});

test("Gemini Live couples audio, turn boundaries, interruptions and tool cancellation", async () => {
  const { ws, send, abort, next } = await connected(geminiPlugin, "gemini-4-live");
  const { setup } = ws.said[0];
  assert.equal(new URL(ws.url).searchParams.get("key"), apiKey);
  assert.equal(setup.model, "models/gemini-4-live");
  assert.deepEqual(setup.generationConfig.responseModalities, ["AUDIO"]);
  assert.deepEqual(setup.inputAudioTranscription, {});
  assert.deepEqual(setup.outputAudioTranscription, {});
  ws.says({ setupComplete: {} }, true);
  assert.equal((await next())?.type, "ready");
  send({ type: "audio", pcm: new Uint8Array([1, 2]) });
  await settled();
  assert.deepEqual(ws.said.at(-1).realtimeInput.audio, {
    data: "AQI=",
    mimeType: "audio/pcm;rate=16000",
  });
  ws.says(
    {
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAE=" } }] },
        outputTranscription: { text: "Hi." },
      },
    },
    true,
  );
  assert.equal((await next())?.type, "agent_output_start");
  assert.equal((await next())?.type, "agent_output_audio");
  assert.equal((await next())?.type, "agent_output_text");
  ws.says({ serverContent: { interrupted: true } });
  assert.equal((await next())?.type, "agent_output_cancel");
  assert.equal((await next())?.type, "agent_output_heard");
  ws.says({
    toolCall: { functionCalls: [{ id: "t", name: "ask_athena", args: { request: "weather" } }] },
  });
  ws.says({ serverContent: { inputTranscription: { text: "Weather?" } } });
  assert.equal((await next())?.type, "user_hearing");
  assert.deepEqual(await next(), { type: "user_input", text: "Weather?" });
  assert.equal((await next())?.type, "tool_call");
  ws.says({ toolCallCancellation: { ids: ["t"] } });
  assert.deepEqual(await next(), { type: "tool_cancel", call_id: "t" });
  send({ type: "tool_result", call_id: "t", result: "not for a cancelled call" });
  await settled();
  assert.equal(
    ws.said.some((m) => m.toolResponse),
    false,
  );
  abort.abort();
  assert.equal(ws.readyState, 3);
});
