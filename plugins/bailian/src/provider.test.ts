import assert from "node:assert/strict";
import { test } from "node:test";
import { PluginSettingsError } from "@phi-ai/athena-plugin-sdk/athena-plugin";
import {
  PartialModelCatalogError,
  speechMatches,
  VOICE_KINDS,
  type RecordedFile,
} from "@phi-ai/athena-plugin-sdk/model-provider";
import { harness, KEY, sse, streamed, type VendorRequest } from "../../../test-support/harness";
import {
  allOf,
  soundOf,
  vendorSockets,
  type VendorSocket,
} from "../../../test-support/vendor-socket";
import { caller, settled } from "../../../test-support/live-call";
import manifest from "../athena-plugin.json";
import { createBailianProvider } from "./provider";

const BEIJING = "https://llm-7.cn-beijing.maas.aliyuncs.com";
const SINGAPORE = "https://llm-7.ap-southeast-1.maas.aliyuncs.com";
const LIVE = "qwen-audio-3.1-asr-flash-streaming";
const MESSAGE = "qwen-audio-3.1-asr-flash-message";
const FILES = "qwen-audio-3.1-asr-flash";
const SPEAKS = "qwen-audio-3.1-tts-flash";
const SPEAKS_WELL = "qwen-audio-3.1-tts-plus";
const signal = new AbortController().signal;

function setup(
  options: {
    host?: string;
    answer?: (request: VendorRequest) => Response | Promise<Response>;
    met?: (socket: VendorSocket) => void;
  } = {},
) {
  const { host = BEIJING } = options;
  const { sockets, webSocket } = vendorSockets(options.met);
  const h = harness({
    settings: { host },
    secrets: { apiKey: KEY },
    keyOrigin: new URL(host).origin,
    answer: (request) => {
      assert.equal(request.headers.get("authorization"), `Bearer ${KEY}`);
      assert.ok(options.answer, request.url);
      return options.answer(request);
    },
    webSocket,
  });
  const { account } = h;
  return { ...h, account, sockets, provider: createBailianProvider(h.api) };
}

const result = (sentence: object) => ({
  header: { event: "result-generated" },
  payload: { output: { sentence } },
});
const started = { header: { event: "task-started" }, payload: {} };
const finished = { header: { event: "task-finished" }, payload: {} };

/** A vendor that hears these sentences in whatever it is sent. */
const hears =
  (...sentences: object[]) =>
  (socket: VendorSocket) => {
    const send = socket.send.bind(socket);
    socket.send = (data) => {
      send(data);
      if (typeof data !== "string") return;
      const { action } = JSON.parse(data).header;
      queueMicrotask(() => {
        if (action === "run-task") return socket.says(started);
        for (const sentence of sentences) socket.says(result(sentence));
        socket.says(finished);
      });
    };
    socket.open();
  };

const live = (call: Partial<{ model: string; languages: string[]; words: string[] }> = {}) => ({
  model: LIVE,
  audio: soundOf(new Uint8Array(32_000).fill(1)),
  languages: [],
  words: [],
  signal,
  ...call,
});

const failsWith =
  (code: string, detail?: string) =>
  (error: unknown): boolean => {
    const { name, code: got, detail: said, message, stack } = error as any;
    assert.deepEqual([name, got, said], ["SpeechError", code, detail]);
    assert.doesNotMatch(`${said} ${message} ${stack}`, /secret words/);
    return true;
  };

test("the methods are those the manifest names", () => {
  const { provider } = setup();
  const [declared] = manifest.contributes.providers;
  assert.equal(provider.id, declared!.id);
  assert.deepEqual(provider.supports, declared!.supports);
  assert.ok(speechMatches(provider));
});

test("speech is put into words while it is said", async () => {
  const h = setup();
  const heard = h.provider.hearLive!({ ...live(), account: h.account });
  while (!h.sockets.length) await new Promise(setImmediate);
  const socket = h.sockets[0]!;
  assert.equal(socket.headers.get("authorization"), `Bearer ${KEY}`);
  assert.equal(socket.url, "wss://llm-7.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference");
  socket.open();
  const [{ header, payload }] = socket.said;
  assert.match(header.task_id, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.equal(header.action, "run-task");
  assert.equal(header.streaming, "duplex");
  assert.deepEqual(payload, {
    task_group: "audio",
    task: "asr",
    function: "recognition",
    model: LIVE,
    parameters: {
      format: "pcm",
      sample_rate: 16_000,
      max_sentence_silence: 6000,
    },
    input: {},
  });
  await new Promise(setImmediate);
  assert.equal(socket.sent.length, 1, "sound waits until the task began");
  socket.says(started);
  const words = allOf(await heard);
  await new Promise(setImmediate);
  assert.deepEqual(socket.sent[1], new Uint8Array(32_000).fill(1));
  assert.deepEqual(JSON.parse(String(socket.sent[2])), {
    header: { ...header, action: "finish-task" },
    payload: { input: {} },
  });
  socket.says(result({ sentence_id: 1, text: "早上", sentence_end: false }));
  socket.says(result({ sentence_id: 1, heartbeat: true, text: "" }));
  socket.says(
    result({
      sentence_id: 1,
      text: "早上好。",
      sentence_end: true,
      stash: { sentence_id: 2, text: "今" },
    }),
  );
  socket.says(result({ sentence_id: 2, text: "Good", sentence_end: false }));
  socket.says(finished);
  assert.deepEqual(await words, [
    { type: "partial", text: "早上" },
    { type: "partial", text: "早上好。" },
    { type: "partial", text: "早上好。Good" },
    { type: "final", text: "早上好。Good" },
  ]);
  assert.equal(socket.readyState, 3);
});

test("sentences the vendor parts are one text, with spaces where they are due", async () => {
  const said = async (...texts: string[]) => {
    const h = setup({
      met: hears(...texts.map((text, at) => ({ sentence_id: at + 1, text }))),
    });
    const all = await allOf(await h.provider.hearLive!({ ...live(), account: h.account }));
    return all.at(-1)!.text;
  };
  assert.equal(await said("Hello.", " How are you?"), "Hello. How are you?");
  assert.equal(await said("你好。", "在吗？"), "你好。在吗？");
  assert.equal(await said("안녕하세요.", "네."), "안녕하세요. 네.");
  assert.equal(await said(), "");
});

test("the model for messages is asked for text while a person speaks", async () => {
  const asked = async (model: string, languages: string[]) => {
    const h = setup({ met: hears() });
    await allOf(
      await h.provider.hearLive!({
        ...live({ model, languages }),
        account: h.account,
      }),
    );
    const { language_hints, intermediate_result_enabled } =
      h.sockets[0]!.said[0].payload.parameters;
    return [language_hints, intermediate_result_enabled];
  };
  const languages = ["zh-Hans-CN", "en-US", "en-GB", "nb-NO", "fil", "xh"];
  assert.deepEqual(await asked(LIVE, languages), [["zh", "en", "no", "tl"], undefined]);
  // Told of any other language, it gives no text before the end.
  assert.deepEqual(await asked(MESSAGE, languages), [["zh", "en"], true]);
  assert.deepEqual(await asked(MESSAGE, []), [undefined, true]);
});

test("words are sent with the request, as far as the vendor takes them", async () => {
  const h = setup({ met: hears() });
  const words = [
    "Phi",
    "栗子",
    "一二三四五六七八九十一二三四五六",
    "one two three four five six seven",
    "one two three four five six seven eight",
    ...Array.from({ length: 2100 }, (_, at) => `word${at}`),
  ];
  await allOf(await h.provider.hearLive!({ ...live({ words }), account: h.account }));
  const { vocabulary } = h.sockets[0]!.said[0].payload.parameters;
  assert.equal(Object.keys(vocabulary).length, 2000);
  assert.deepEqual(Object.entries(vocabulary).slice(0, 4), [
    ["Phi", 4],
    ["栗子", 4],
    ["one two three four five six seven", 4],
    ["word0", 4],
  ]);
});

test("what goes wrong while hearing says what kind it is, and nothing said", async () => {
  const failing = (met: (socket: VendorSocket) => void) => {
    const h = setup({ met });
    return h.provider.hearLive!({ ...live(), account: h.account }).then(allOf);
  };
  const failed = (error_code: string) => (socket: VendorSocket) => {
    socket.open();
    socket.says({
      header: {
        event: "task-failed",
        error_code,
        error_message: "secret words",
      },
    });
  };
  for (const [code, kind] of [
    ["InvalidApiKey", "key_rejected"],
    ["Arrearage", "quota"],
    ["Throttling.RateQuota", "quota"],
    ["AccessDenied.Unpurchased", "refused"],
    ["InternalError.Algo", "unreachable"],
    ["UNSUPPORTED_FORMAT", "unsupported"],
    ["InvalidParameter", "refused"],
  ] as const)
    await assert.rejects(failing(failed(code)), failsWith(kind, code));
  await assert.rejects(failing(failed("secret words")), failsWith("refused", undefined));
  await assert.rejects(
    failing((socket) => socket.refused(401)),
    failsWith("key_rejected", "401"),
  );
  await assert.rejects(
    failing((socket) => {
      socket.open();
      socket.says(started);
      socket.closed(1006);
    }),
    failsWith("unreachable", "closed 1006"),
  );
});

test("hearing stops when the caller stops", async () => {
  const stop = new AbortController();
  const h = setup({
    met: (socket) => {
      socket.open();
      socket.says(started);
    },
  });
  const heard = await h.provider.hearLive!({
    ...live(),
    signal: stop.signal,
    account: h.account,
  });
  stop.abort(new Error("enough"));
  await assert.rejects(allOf(heard), /enough/);
  assert.equal(h.sockets[0]!.readyState, 3);
});

const recording = (more: Partial<RecordedFile> = {}): RecordedFile => ({
  mimeType: "audio/wav",
  bytes: 4,
  read: () => soundOf(new Uint8Array([1, 2]), new Uint8Array([3, 4])),
  ...more,
});
const file = {
  model: FILES,
  file: recording(),
  languages: [] as string[],
  words: [] as string[],
  speakers: false,
  signal,
};

test("a recording is sent in the request itself", async () => {
  const h = setup({
    answer: () => Response.json({ output: { text: " 你好。 " } }),
  });
  const heard = await h.provider.hearFile!({
    ...file,
    languages: ["zh-CN", "en", "ja", "ko", "fr"],
    words: ["Phi"],
    account: h.account,
  });
  assert.deepEqual(heard, { text: "你好。" });
  const [request] = h.requests;
  assert.equal(request!.method, "POST");
  assert.equal(request!.url, `${BEIJING}/api/v1/services/aigc/multimodal-generation/generation`);
  assert.equal(request!.headers.get("content-type"), "application/json");
  assert.deepEqual(request!.json(), {
    model: FILES,
    input: {
      messages: [
        {
          role: "user",
          content: [
            {
              type: "input_audio",
              input_audio: { data: "data:audio/wav;base64,AQIDBA==" },
            },
          ],
        },
      ],
    },
    parameters: {
      format: "wav",
      vocabulary: { Phi: 4 },
      language_hints: ["zh", "en", "ja", "ko"],
    },
  });
});

test("speakers are told apart, with times in seconds", async () => {
  const h = setup({
    answer: () =>
      Response.json({
        output: {
          text: "你好。Hi.",
          sentences: [
            { begin_time: 0, end_time: 1200, text: "你好。", speaker_id: 0 },
            { begin_time: 1500, end_time: 2000, text: " Hi.", speaker_id: 1 },
            { begin_time: 2000, end_time: null, text: "?" },
          ],
        },
      }),
  });
  const heard = await h.provider.hearFile!({
    ...file,
    languages: ["zh"],
    speakers: true,
    account: h.account,
  });
  assert.deepEqual(heard, {
    text: "你好。Hi.",
    segments: [
      { start: 0, end: 1.2, text: "你好。", speaker: "0" },
      { start: 1.5, end: 2, text: "Hi.", speaker: "1" },
    ],
  });
  // With speakers the vendor ignores the languages.
  assert.deepEqual(h.requests[0]!.json().parameters, {
    format: "wav",
    speaker_diarization_enabled: true,
  });
});

test("the kind of file is named as the vendor does, or refused", async () => {
  const formatOf = async (more: Partial<RecordedFile>) => {
    const h = setup({ answer: () => Response.json({ output: { text: "" } }) });
    await h.provider.hearFile!({
      ...file,
      file: recording(more),
      account: h.account,
    });
    const { input, parameters } = h.requests[0]!.json();
    const { data } = input.messages[0].content[0].input_audio;
    return [parameters.format, data.split(";")[0]];
  };
  assert.deepEqual(await formatOf({ mimeType: "audio/webm;codecs=opus" }), [
    "webm",
    "data:audio/webm",
  ]);
  assert.deepEqual(await formatOf({ mimeType: "audio/mpeg" }), ["mp3", "data:audio/mpeg"]);
  await assert.rejects(formatOf({ mimeType: "text/plain" }), failsWith("unsupported", "file type"));
  await assert.rejects(formatOf({ seconds: 301 }), failsWith("unsupported", "too long"));
});

test("a request for a recording stops, and its failure says what kind it is", async () => {
  const hearing = (answer: () => Response, given = signal) => {
    const h = setup({ answer });
    return h.provider.hearFile!({ ...file, signal: given, account: h.account });
  };
  await assert.rejects(
    hearing(() => Response.json({ code: "Throttling", message: "secret words" }, { status: 429 })),
    failsWith("quota", "429 Throttling"),
  );
  await assert.rejects(
    hearing(() => new Response("secret words")),
    failsWith("refused", "no text"),
  );
  await assert.rejects(
    hearing(() => Response.json({}), AbortSignal.abort(new Error("enough"))),
    /enough/,
  );
});

const speaking = {
  model: SPEAKS,
  voice: "longanlingxin_v3.1",
  text: "Hi",
  languages: [] as string[],
  signal,
};
const spoken = (data: string, finish_reason = "null") => ({
  output: { finish_reason, audio: { data } },
});

test("a text is spoken piece by piece, as the vendor makes it", async () => {
  const events = sse(
    { output: { type: "sentence-begin", audio: { data: "" } } },
    spoken("AQI="),
    spoken("AwQ="),
    spoken("", "stop"),
  ).replaceAll("data: ", "data:");
  const [first, rest] = [events.slice(0, 150), events.slice(150)];
  const h = setup({
    answer: () => streamed(soundOf(...[first, rest].map((one) => Buffer.from(one)))),
  });
  const sound = await h.provider.speak!({
    ...speaking,
    text: "Wait [laughing] here",
    speed: 1.2,
    direction: "cheerful",
    account: h.account,
  });
  assert.deepEqual(
    (await allOf(sound)).map((one) => [...one]),
    [
      [1, 2],
      [3, 4],
    ],
  );
  const [request] = h.requests;
  assert.equal(request!.url, `${BEIJING}/api/v1/services/audio/tts/SpeechSynthesizer`);
  assert.equal(request!.headers.get("x-dashscope-sse"), "enable");
  assert.deepEqual(request!.json(), {
    model: SPEAKS,
    input: {
      // In square brackets it would be acted, not read.
      text: "Wait (laughing) here",
      voice: "longanlingxin_v3.1",
      format: "pcm",
      sample_rate: 24_000,
      rate: 1.2,
      instruction: "cheerful",
    },
  });
});

test("the language of a text is named only when there is no doubt", async () => {
  const hint = async (...languages: string[]) => {
    const h = setup({ answer: () => streamed(sse(spoken("", "stop"))) });
    await allOf(await h.provider.speak!({ ...speaking, languages, account: h.account }));
    return h.requests[0]!.json().input.language_hints;
  };
  assert.deepEqual(await hint("ja-JP"), ["ja"]);
  assert.deepEqual(await hint("fil"), ["fil"]);
  assert.equal(await hint("zh-CN"), undefined);
  assert.equal(await hint("ja", "en"), undefined);
  assert.equal(await hint("nl"), undefined);
});

test("what goes wrong while speaking says what kind it is", async () => {
  const says = (answer: () => Response, voice = speaking.voice) => {
    const h = setup({ answer });
    return h.provider.speak!({ ...speaking, voice, account: h.account }).then(allOf);
  };
  const refusal = (status: number, code: string) => () =>
    Response.json({ code, message: "secret words" }, { status });
  await assert.rejects(
    says(refusal(400, "InvalidParameter")),
    failsWith("unsupported", "400 InvalidParameter"),
  );
  await assert.rejects(says(refusal(400, "Arrearage")), failsWith("quota", "400 Arrearage"));
  await assert.rejects(
    says(refusal(403, "AccessDenied.Unpurchased")),
    failsWith("refused", "403 AccessDenied.Unpurchased"),
  );
  await assert.rejects(
    says(refusal(401, "InvalidApiKey")),
    failsWith("key_rejected", "401 InvalidApiKey"),
  );
  await assert.rejects(
    says(() =>
      streamed(
        sse(spoken("AQI="), {
          code: "InternalError",
          message: "secret words",
        }),
      ),
    ),
    failsWith("unreachable", "InternalError"),
  );
  await assert.rejects(
    says(() => streamed(sse(spoken("AQI=")))),
    failsWith("unreachable", "ended early"),
  );
  await assert.rejects(
    says(() => streamed('data:{"output": secret words\n\n')),
    failsWith("unreachable", "broken event"),
  );
});

test("a voice the model does not have is not replaced", async () => {
  const speak = (model: string, voice: string, host?: string) => {
    const h = setup({
      host,
      answer: () => streamed(sse(spoken("", "stop"))),
    });
    return h.provider.speak!({ ...speaking, model, voice, account: h.account });
  };
  const unknown = failsWith("unsupported", "voice");
  await assert.rejects(speak(SPEAKS, "alloy"), unknown);
  await assert.rejects(speak(SPEAKS_WELL, "Emily_v3.1"), unknown);
  await assert.rejects(speak(SPEAKS, "longshu_v3.1", SINGAPORE), unknown);
  await speak(SPEAKS, "longshu_v3.1");
  await speak(SPEAKS, "Emily_v3.1", SINGAPORE);
  await speak(SPEAKS_WELL, `${SPEAKS_WELL}-mine-12ab`);
});

test("speaking stops when nobody listens", async () => {
  let cancelled = false;
  const h = setup({
    answer: () =>
      streamed(
        new ReadableStream({
          start: (controller) => controller.enqueue(Buffer.from(sse(spoken("AQI=")))),
          cancel: () => void (cancelled = true),
        }),
      ),
  });
  const sound = await h.provider.speak!({ ...speaking, account: h.account });
  const reader = sound.getReader();
  await reader.read();
  await reader.cancel();
  assert.ok(cancelled);
});

const noOwn = () => Response.json({ output: { voice_list: [] } });

test("the voices are the documented ones, and those a person made", async () => {
  const own = Array.from({ length: 10 }, (_, at) => ({
    voice_id: `${SPEAKS}-mine-${at}`,
    target_model: SPEAKS,
    status: at === 0 ? "DEPLOYING" : "OK",
  }));
  const h = setup({
    answer: (request) => {
      const { page_index } = request.json().input;
      return Response.json({
        output: {
          voice_list: page_index
            ? [
                { voice_id: "x", target_model: SPEAKS_WELL, status: "OK" },
                {
                  voice_id: `${SPEAKS}-last`,
                  target_model: SPEAKS,
                  status: "OK",
                },
              ]
            : own,
        },
      });
    },
  });
  const voices = await h.provider.voices!({
    model: SPEAKS,
    signal,
    account: h.account,
  });
  assert.deepEqual(voices[0], {
    id: "longanlingxin_v3.1",
    name: "龙安灵心",
    gender: "female",
    languages: ["zh", "en", "ja", "ko", "fr", "de", "pt", "it", "vi", "id"],
  });
  const voice = (id: string) => voices.find((one) => one.id === id);
  assert.deepEqual(voice("Emily_v3.1"), {
    id: "Emily_v3.1",
    name: "Emily",
    gender: "female",
    languages: ["en"],
    accent: "en-GB",
  });
  assert.deepEqual(voice(`${SPEAKS}-aurora_pt_br`), {
    id: `${SPEAKS}-aurora_pt_br`,
    name: "Aurora",
    gender: "male",
    languages: ["pt"],
    accent: "pt-BR",
  });
  // The documentation calls this voice a child, and says no more.
  assert.deepEqual(voice("longke_v3.1"), {
    id: "longke_v3.1",
    name: "龙可",
    languages: ["zh"],
  });
  assert.equal(voices.length, 4 + 42 + 15 + 27 + 65 + 10);
  assert.equal(new Set(voices.map(({ id }) => id)).size, voices.length);
  assert.deepEqual(voices.at(-1), { id: `${SPEAKS}-last`, name: "last" });
  assert.equal(h.requests[0]!.url, `${BEIJING}/api/v1/services/audio/tts/customization`);
  assert.deepEqual(h.requests[0]!.json(), {
    model: "voice-enrollment",
    input: { action: "list_voice", page_size: 10, page_index: 0 },
  });
});

test("voices are those of the model and the region", async () => {
  const count = async (model: string, host: string) => {
    const h = setup({ host, answer: noOwn });
    const call = { model, signal, account: h.account };
    return (await h.provider.voices!(call)).length;
  };
  assert.equal(await count(SPEAKS, SINGAPORE), 4 + 15 + 65);
  assert.equal(await count(SPEAKS_WELL, SINGAPORE), 4);
});

test("a key that may not read a person's own voices still has the others", async () => {
  const voices = (status: number, code: string) => {
    const h = setup({ answer: () => Response.json({ code }, { status }) });
    return h.provider.voices!({
      model: SPEAKS_WELL,
      signal,
      account: h.account,
    });
  };
  assert.equal((await voices(403, "Model.AccessDenied")).length, 4);
  await assert.rejects(
    voices(401, "InvalidApiKey"),
    failsWith("key_rejected", "401 InvalidApiKey"),
  );
});

test("models are listed with what each can do, if the vendor has them", async () => {
  const pages = [
    [{ model: LIVE }, { model: "paraformer-v2" }],
    [{ model: SPEAKS }, { model: FILES }],
  ];
  const h = setup({
    answer: ({ url }) => {
      const page = Number(new URL(url).searchParams.get("page_no"));
      return Response.json({
        success: true,
        output: { total: 4, models: pages[page - 1] },
      });
    },
  });
  const models = await h.provider.listModels!(h.account);
  assert.deepEqual(
    models.map(({ id, kinds }) => [id, kinds]),
    [
      [LIVE, ["hearLive"]],
      [FILES, ["hearFile"]],
      [SPEAKS, ["speak"]],
    ],
  );
  const [hearsLive, hearsFiles, speaks] = models.map(({ capabilities }) => capabilities.speech!);
  const { languages, ...abilities } = hearsLive!.hearLive!;
  assert.deepEqual(abilities, {
    partials: true,
    mixedLanguages: true,
    words: 2000,
  });
  assert.ok(languages!.includes("fil") && languages!.includes("nb"));
  // A recording may be in more languages than live speech.
  assert.ok(!languages!.includes("tr"));
  assert.ok(hearsFiles!.hearFile!.languages!.includes("tr"));
  assert.ok(hearsFiles!.hearFile!.languages!.includes("fil"));
  assert.equal(hearsFiles!.hearFile!.maxSeconds, 300);
  assert.equal(hearsFiles!.hearFile!.speakersUpToSeconds, 300);
  assert.equal(speaks!.speak!.streams, true);
  assert.equal(speaks!.speak!.direction, true);
  assert.deepEqual(speaks!.speak!.speed, { min: 0.5, max: 2 });
  assert.ok(speaks!.speak!.languages!.includes("ja"));
  const { pathname, searchParams } = new URL(h.requests[0]!.url);
  assert.equal(pathname, "/api/v1/models");
  assert.deepEqual(searchParams.getAll("capabilities"), [
    "ASR",
    "Realtime-ASR",
    "TTS",
    "Realtime-Text-to-Speech",
    "Realtime-Omni",
  ]);
});

test("without the vendor's list the known models can still be chosen", async () => {
  const h = setup({ answer: () => new Response("", { status: 500 }) });
  await assert.rejects(
    h.provider.listModels!(h.account),
    (error: unknown) =>
      error instanceof PartialModelCatalogError &&
      error.models.map(({ id }) => id).join() ===
        [LIVE, MESSAGE, FILES, SPEAKS, SPEAKS_WELL, "qwen3.8-omni-flash-realtime"].join(),
  );
});

test("a list with none of the known names does not leave the person with nothing", async () => {
  const h = setup({
    answer: () => Response.json({ output: { total: 1, models: [{ model: "another" }] } }),
  });
  await assert.rejects(
    h.provider.listModels!(h.account),
    (error: unknown) => error instanceof PartialModelCatalogError && error.models.length === 6,
  );
});

test("a key is checked at the address it was made for", async () => {
  const checked = (host: string, status = 200, body: object = {}) => {
    const h = setup({ host, answer: () => Response.json(body, { status }) });
    return h.provider.validateSettings!(
      { settings: h.settings, fetch: h.api.fetch, secret: async () => "" },
      h.account,
    ).then(() => h.requests.map(({ url }) => url));
  };
  const probe = "/api/v1/models?page_no=1&page_size=1";
  assert.deepEqual(await checked(BEIJING), [BEIJING + probe]);
  // The address of the vendor's other interfaces is of the same host.
  assert.deepEqual(await checked(`${SINGAPORE}/compatible-mode/v1`), [SINGAPORE + probe]);
  await assert.rejects(
    checked(BEIJING, 401, { code: "InvalidApiKey", message: "Invalid key" }),
    (error: unknown) =>
      error instanceof PluginSettingsError &&
      error.code === "key_rejected" &&
      error.detail === "Invalid key",
  );
  for (const other of [
    "https://dashscope.aliyuncs.com",
    "https://trial.cn-beijing.maas.aliyuncs.com",
    "https://llm-7.eu-central-1.maas.aliyuncs.com",
    "https://llm-7.cn-beijing.maas.aliyuncs.com.example.com",
    "http://llm-7.cn-beijing.maas.aliyuncs.com",
  ])
    await assert.rejects(
      checked(other),
      (error: unknown) =>
        error instanceof PluginSettingsError &&
        error.code === "vendor_refused" &&
        /API Host/.test(error.detail!),
      other,
    );
});

const CALLS = "qwen3.8-omni-flash-realtime";

async function calling() {
  const h = setup();
  const { session, send, abort } = caller(CALLS);
  const stream = await h.provider.liveCall!({ ...session, account: h.account });
  const ws = h.sockets[0]!;
  ws.open();
  return { ws, send, abort, reader: stream.getReader() };
}

/** The voices of a call; `list` answers for those the person made. */
const callVoices = (list: (request: VendorRequest) => Response = noOwn, host = BEIJING) => {
  const h = setup({ host, answer: list });
  const asked = { account: h.account, model: CALLS, signal, job: "liveCall" as const };
  return h.provider.voices!(asked).then((voices) => ({ voices, requests: h.requests }));
};

test("the voices of a call are those documented for its model, with one of each kind", async () => {
  const { voices } = await callVoices();
  assert.equal(voices.length, 56);
  assert.equal(new Set(voices.map(({ id }) => id)).size, voices.length);
  // Each kind is the voice it has been so far.
  assert.deepEqual(
    VOICE_KINDS.map((kind) => voices.filter(({ kinds }) => kinds?.includes(kind)).map((v) => v.id)),
    [["Tina"], ["Mia"], ["longanlingxin"], ["Raymond"], ["Ryan"], ["Zane"]],
  );
  const voice = (id: string) => voices.find((one) => one.id === id)!;
  const { languages, ...tina } = voice("Tina");
  // The page does not say whose voice it is.
  assert.deepEqual(tina, { id: "Tina", name: "甜甜", kinds: ["female-bright"] });
  assert.equal(languages![0], "zh");
  for (const language of ["en", "fil", "fa"]) assert.ok(languages!.includes(language), language);
  assert.equal(voice("Raymond").gender, "male");
  assert.equal(voice("Kiki").languages![0], "yue");
  assert.equal(voice("Cindy").accent, "zh-TW");

  // No calls in the other region, and so no voices for them.
  assert.deepEqual((await callVoices(noOwn, SINGAPORE)).voices, []);
});

test("the voices a person made for the call's model are listed after them", async () => {
  const made = "qwen-omni-vc-guanyu-voice-20260911161744020-3f9d";
  const full = Array.from({ length: 100 }, (_, at) => ({
    voice: `other-${at}`,
    target_model: "qwen3.5-omni-plus-realtime",
  }));
  const { voices, requests } = await callVoices((request) =>
    Response.json({
      output: {
        voice_list: request.json().input.page_index
          ? [
              { voice: made, gmt_create: "2026-09-11 16:17:44", target_model: CALLS },
              { voice: "mine", target_model: CALLS },
            ]
          : full,
      },
    }),
  );
  assert.deepEqual(voices.slice(56), [
    { id: made, name: "guanyu" },
    { id: "mine", name: "mine" },
  ]);
  assert.deepEqual(
    requests.map((request) => request.json()),
    [0, 1].map((page_index) => ({
      model: "qwen-voice-enrollment",
      input: { action: "list", page_size: 100, page_index },
    })),
  );

  const refused = (status: number, code: string) => () => Response.json({ code }, { status });
  const without = await callVoices(refused(403, "Model.AccessDenied"));
  assert.equal(without.voices.length, 56);
  await assert.rejects(
    callVoices(refused(401, "InvalidApiKey")),
    failsWith("key_rejected", "401 InvalidApiKey"),
  );
});

/** A vendor that takes the session and gives a reply when it is asked for one. */
function greets(ws: VendorSocket) {
  const send = ws.send.bind(ws);
  const says = (...messages: object[]) =>
    queueMicrotask(() => messages.forEach((message) => ws.says(message)));
  ws.send = (data) => {
    send(data);
    const { type, response } = JSON.parse(String(data));
    if (type === "session.update") says({ type: "session.updated" });
    // Before anything is said it takes none without instructions.
    if (type === "response.create" && response?.instructions)
      says(
        { type: "response.created", response: { id: "hello" } },
        { type: "response.audio.delta", item_id: "r", delta: "AAA=" },
        { type: "response.audio_transcript.done", item_id: "r", transcript: "Hello." },
        { type: "response.done", response: { id: "hello", status: "completed" } },
      );
  };
  ws.open();
}

test("a call greets in the voice asked for, with a silent microphone", async () => {
  // One it does not know is the vendor's to refuse: it is not replaced.
  for (const [voice, end] of [
    ["Eliška", "stop"],
    ["not-a-voice", "abort"],
  ] as const) {
    const h = setup({ met: greets });
    const { session, send, abort } = caller(CALLS, voice);
    const reader = (await h.provider.liveCall!({ ...session, account: h.account })).getReader();
    for (const event of [
      { type: "ready" },
      { type: "agent_output_start", output_index: 0 },
      { type: "agent_output_audio", output_index: 0, audio: "AAA=" },
      { type: "agent_output_text_end", output_index: 0, text: "Hello." },
      { type: "agent_output_end", output_index: 0 },
    ])
      assert.deepEqual((await reader.read()).value, event);
    const ws = h.sockets[0]!;
    assert.deepEqual(
      ws.said.map(({ type }) => type),
      ["session.update", "response.create"],
    );
    assert.equal(ws.said[0].session.audio.output.voice, voice);
    assert.equal(ws.readyState, 1);
    if (end === "stop") send({ type: "stop" });
    else abort.abort();
    assert.equal((await reader.read()).done, true);
    assert.equal(ws.readyState, 3);
  }
});

test("the greeting is asked for with instructions, which the vendor needs before anything is said", async () => {
  const { ws, abort, reader } = await calling();
  ws.says({ type: "session.updated" });
  assert.deepEqual((await reader.read()).value, { type: "ready" });
  const [{ session }, ...opening] = ws.said;
  assert.match(session.instructions, /^Speak naturally\./);
  assert.deepEqual(
    opening.map(({ type }) => type),
    ["response.create"],
  );
  // They stand in for those of the session, so they hold all of them.
  assert.ok(opening[0].response.instructions.startsWith(session.instructions));
  assert.match(opening[0].response.instructions, /greeting/);
  abort.abort();
});

test("a result that comes after the person spoke again is told with the request to answer", async () => {
  const { ws, reader, send, abort } = await calling();
  ws.says({ type: "session.updated" });
  assert.deepEqual((await reader.read()).value, { type: "ready" });
  const { instructions } = ws.said[0].session;
  const turn = (id: string) => {
    ws.says({ type: "input_audio_buffer.committed", item_id: id });
    ws.says({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: id,
      transcript: id,
    });
    ws.says({ type: "response.created", response: { id: "r-" + id } });
  };
  turn("weather");
  ws.says({
    type: "response.function_call_arguments.done",
    response_id: "r-weather",
    call_id: "a",
    name: "ask_athena",
    arguments: "{}",
  });
  ws.says({ type: "response.done", response: { id: "r-weather", status: "completed" } });
  turn("chat");
  ws.says({ type: "response.done", response: { id: "r-chat", status: "completed" } });
  for (const type of ["user_input", "tool_call", "user_input"])
    assert.equal((await reader.read()).value?.type, type);
  send({ type: "tool_result", call_id: "a", result: "Cloudy, 6 degrees." });
  await settled();
  const [output, create] = ws.said.slice(-2);
  assert.equal(output.item.type, "function_call_output");
  assert.equal(create.type, "response.create");
  // It keeps to what it was told for the whole call.
  assert.ok(create.response.instructions.startsWith(instructions + "\n"));
  assert.match(create.response.instructions, /not said by the person.*Cloudy, 6 degrees\.$/);
  abort.abort();
});

test("a call the vendor closes says what is documented of the reason, and no more", async () => {
  for (const [closeCode, reason, code] of [
    [1007, "Model not found", "unsupported"],
    [1007, "Requests rate limit exceeded, please try again later.", "quota"],
    [1007, "secret words", "unreachable"],
    [1000, "Model not found", "unreachable"],
    [1006, "", "unreachable"],
  ] as const) {
    const { ws, reader } = await calling();
    ws.dispatchEvent(Object.assign(new Event("close"), { code: closeCode, reason }));
    await assert.rejects(reader.read(), failsWith(code));
  }
});

test("an error of a call is sorted by the vendor's own codes", async () => {
  for (const [error, code] of [
    ["InvalidApiKey", "key_rejected"],
    ["invalid_api_key", "key_rejected"],
    ["Arrearage", "quota"],
    ["ModelNotFound", "unsupported"],
    ["model_not_found", "unsupported"],
    ["invalid_value", "refused"],
  ] as const) {
    const { ws, reader } = await calling();
    ws.says({ type: "error", error: { code: error, message: "secret words" } });
    await assert.rejects(reader.read(), { name: "SpeechError", code });
  }
});

test("trying a model for calls says what is wrong with the key or the account", async () => {
  const tried = (answer: () => Response) => {
    const h = setup({ answer });
    return h.provider.liveCall!({ model: CALLS, account: h.account, probe: true, signal });
  };
  const listed = (...models: string[]) =>
    Response.json({ output: { models: models.map((model) => ({ model })), total: 1 } });
  assert.deepEqual(await allOf(await tried(() => listed(CALLS))), [{ type: "ready" }]);
  await assert.rejects(
    tried(() => listed("another")),
    failsWith("unsupported"),
  );
  await assert.rejects(
    tried(() => Response.json({ code: "InvalidApiKey" }, { status: 401 })),
    failsWith("key_rejected", "401 InvalidApiKey"),
  );
  await assert.rejects(
    tried(() => Response.json({ code: "Arrearage" }, { status: 400 })),
    failsWith("quota", "400 Arrearage"),
  );
});
