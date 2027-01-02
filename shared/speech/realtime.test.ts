import assert from "node:assert/strict";
import { test } from "node:test";
import type { LiveEvent, LiveInput } from "@phi-ai/athena-plugin-sdk/model-provider";
import { caller } from "../../test-support/live-call";
import type { Session } from "./call-socket";
import { realtime, type RealtimeConfig } from "./realtime";

const config: RealtimeConfig = {
  settings: { voice: "one" },
  rate: 16000,
  truncate: true,
  opening: [
    { type: "conversation.item.create", item: { type: "message" } },
    { type: "response.create" },
  ],
};
const UNCONFIRMED = "No confirmed user request. Do not act.";

/** A call that is set up and has said its greeting. */
function call({
  greeted = true,
  ...changed
}: Partial<RealtimeConfig> & { greeted?: boolean } = {}) {
  const { session } = caller("model");
  const tools = ["ask_athena", "set_speed", "end_call"].map((name) => ({
    name,
    description: name,
    parameters: {},
  }));
  const events: LiveEvent[] = [];
  const sent: any[] = [];
  const channel = {
    send: (message: object | Uint8Array) => void sent.push(message),
    emit: (event: LiveEvent) => void events.push(event),
    fail: (error: Error) => assert.fail(error),
  };
  const wire = realtime({ ...session, tools } as Session, { ...config, ...changed });
  const says = (type: string, rest: object = {}) => wire.read({ type, ...rest }, channel);
  const write = (frame: Exclude<LiveInput, { type: "stop" }>) => wire.write(frame, channel);
  const response = (id: string, status: string, error?: object) =>
    says("response.done", {
      response: { id, status, ...(error && { status_details: { type: status, error } }) },
    });
  const h = {
    events,
    sent,
    wire,
    says,
    created: (id: string) => says("response.created", { response: { id } }),
    done: (id: string, status = "completed", error?: object) => response(id, status, error),
    asks: (id: string, call_id: string, name = "ask_athena") =>
      says("response.function_call_arguments.done", {
        response_id: id,
        call_id,
        name,
        arguments: "{}",
      }),
    starts: (id: string) => says("input_audio_buffer.speech_started", { item_id: id }),
    stops: (id: string) => {
      says("input_audio_buffer.speech_stopped", { item_id: id });
      says("input_audio_buffer.committed", { item_id: id });
    },
    heard: (id: string, transcript: string) =>
      says("conversation.item.input_audio_transcription.completed", { item_id: id, transcript }),
    unheard: (id: string, error: object = { code: "audio_unintelligible" }) =>
      says("conversation.item.input_audio_transcription.failed", { item_id: id, error }),
    /** The vendor has put a tool's result into the conversation. */
    takes: (call_id: string) =>
      says("conversation.item.added", { item: { type: "function_call_output", call_id } }),
    speaks: (id: string) =>
      says("response.output_audio.delta", { response_id: id, item_id: "i" + id, delta: "AAA=" }),
    result: (call_id: string, result = "dry") => write({ type: "tool_result", call_id, result }),
    /** One turn whose tool requests have been handed to the host. */
    turn(id: string, ...calls: [string, string?][]) {
      h.starts(id);
      h.stops(id);
      h.heard(id, id);
      h.created("r-" + id);
      for (const [call_id, name] of calls) h.asks("r-" + id, call_id, name);
      h.done("r-" + id);
    },
    inputs: () => events.flatMap((e) => (e.type === "user_input" ? [e.text] : [])),
    calls: () => events.flatMap((e) => (e.type === "tool_call" ? [e.call_id] : [])),
    outputs: () =>
      Object.fromEntries(
        sent.flatMap(({ item }) =>
          item?.type === "function_call_output" ? [[item.call_id, item.output]] : [],
        ),
      ),
    /** How often an answer was asked for since the greeting. */
    answers: () => sent.filter(({ type }) => type === "response.create").slice(1),
  };
  says("session.updated");
  if (greeted) {
    h.created("hello");
    h.done("hello");
  }
  return h;
}

test("the opening is sent as it is, in order, once", () => {
  const h = call();
  h.says("session.updated");
  assert.deepEqual(h.sent, config.opening);
});

test("before ready any vendor error ends the call, with the reason it gives", () => {
  const { session } = caller("model");
  const channel = { send() {}, emit() {}, fail() {} };
  for (const [error, code] of [
    [{ code: "invalid_api_key" }, "key_rejected"],
    [{ code: "insufficient_quota" }, "quota"],
    [{ type: "rate_limit_error" }, "quota"],
    [{ code: "own_code" }, "unsupported"],
    [{ code: "no_such_voice" }, "refused"],
  ] as const) {
    const wire = realtime(session, { ...config, failures: { own_code: "unsupported" } });
    assert.throws(() => wire.read({ type: "error", error }, channel), { code });
  }
});

test("after ready only a rejected key or an empty balance ends the call", () => {
  const failures = { own_balance: "quota", own_key: "key_rejected", own_other: "refused" } as const;
  const h = call({ failures });
  for (const error of [
    { type: "invalid_request_error", code: "item_truncate_invalid_item_id" },
    { type: "rate_limit_error", code: "rate_limit_exceeded" },
    { code: "own_other" },
    { type: "server_error" },
  ])
    h.says("error", { error });
  h.turn("still here");
  assert.deepEqual(h.inputs(), ["still here"]);
  for (const [error, code] of [
    [{ code: "invalid_api_key" }, "key_rejected"],
    [{ type: "rate_limit_error", code: "insufficient_quota" }, "quota"],
    [{ code: "own_balance" }, "quota"],
    [{ code: "own_key" }, "key_rejected"],
  ] as const)
    assert.throws(() => call({ failures }).says("error", { error }), { code });
});

test("a call that brings nothing but errors ends", () => {
  const h = call();
  const error = { type: "server_error" };
  for (let i = 0; i < 7; i++) h.says("error", { error });
  h.created("fine");
  h.speaks("fine");
  h.done("fine");
  for (let i = 0; i < 7; i++) {
    h.created("bad" + i);
    h.done("bad" + i, "failed", error);
  }
  assert.throws(() => h.says("error", { error }), { code: "refused" });
});

test("a failed response leaves the call open unless it names the key or the balance", () => {
  const h = call();
  h.created("bad");
  h.speaks("bad");
  h.done("bad", "failed", { type: "server_error", code: "overloaded" });
  assert.equal(h.events.at(-1)?.type, "agent_output_end");
  h.turn("again", ["t"]);
  assert.deepEqual(h.calls(), ["t"]);
  h.created("worse");
  assert.throws(() => h.done("worse", "failed", { code: "insufficient_quota" }), { code: "quota" });
});

test("a turn that could not be put into words starts no task, and the model can ask again", () => {
  for (const late of [false, true])
    for (const lost of ["failed", "empty"]) {
      const h = call();
      const settle = () => (lost === "failed" ? h.unheard("a") : h.heard("a", " "));
      h.starts("a");
      h.stops("a");
      if (!late) settle();
      h.created("r");
      h.asks("r", "t");
      h.asks("r", "u", "set_speed");
      h.done("r");
      if (late) settle();
      assert.deepEqual(h.outputs(), { t: UNCONFIRMED, u: UNCONFIRMED });
      assert.equal(h.answers().length, 1);
      // A model that only tries again is not asked for ever.
      for (let i = 0; i < 9; i++) {
        h.created("again" + i);
        h.asks("again" + i, "v" + i);
        h.done("again" + i);
        assert.equal(h.outputs()["v" + i], UNCONFIRMED);
      }
      assert.ok(h.answers().length <= 3);
      assert.deepEqual(h.calls(), []);
      h.turn("b", ["w"]);
      assert.deepEqual(h.inputs(), ["b"]);
      assert.deepEqual(h.calls(), ["w"]);
    }
});

test("a transcription refused for want of money ends the call", () => {
  const h = call();
  h.starts("a");
  h.stops("a");
  assert.throws(() => h.unheard("a", { code: "insufficient_quota" }), { code: "quota" });
});

test("a quick tool is answered while an earlier request still runs", () => {
  const h = call();
  h.turn("a", ["slow"]);
  h.turn("b", ["quick", "set_speed"]);
  h.result("quick", "slower");
  assert.equal(h.answers().length, 1);
  h.created("ok");
  h.done("ok");
  h.result("slow");
  assert.equal(h.answers().length, 2);
});

test("the results of one response are awaited together", () => {
  const h = call();
  h.turn("a", ["one"], ["two"]);
  h.result("one");
  h.takes("one");
  assert.equal(h.answers().length, 0);
  h.result("two");
  assert.equal(h.answers().length, 1);
});

test("no second answer when the vendor's own response already had the result", () => {
  for (const tells of [true, false]) {
    const h = call();
    h.turn("a", ["t"]);
    h.starts("b");
    h.result("t");
    if (tells) h.takes("t");
    h.stops("b");
    h.created("own");
    h.done("own");
    assert.equal(h.answers().length, 0);
  }
});

test("a result the vendor's own response came too early for is still answered, once", () => {
  const h = call();
  h.turn("a", ["t"]);
  h.starts("b");
  h.stops("b");
  h.result("t");
  assert.equal(h.answers().length, 0, "the vendor is about to respond by itself");
  h.created("own");
  h.takes("t");
  h.done("own");
  assert.equal(h.answers().length, 1);
  h.created("answer");
  h.done("answer");
  assert.equal(h.answers().length, 1);
});

test("an answer refused because a response is running is asked for after it", () => {
  for (const named of [true, false]) {
    const h = call();
    h.turn("a", ["t"]);
    h.result("t");
    const [asked] = h.answers();
    assert.equal(typeof asked.event_id, "string");
    h.created("own");
    h.takes("t");
    h.says("error", {
      error: named
        ? { type: "invalid_request_error", code: null, event_id: asked.event_id }
        : { code: "conversation_already_has_active_response" },
    });
    assert.equal(h.answers().length, 1);
    h.done("own");
    assert.equal(h.answers().length, 2);
    assert.notEqual(h.answers()[1].event_id, asked.event_id);
    h.created("answer");
    h.done("answer");
    assert.equal(h.answers().length, 2);
  }
});

test("an answer refused for another reason does not stop the next one", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = call();
  h.turn("a", ["t"], ["u"]);
  h.turn("b", ["v"]);
  h.result("v");
  h.says("error", { error: { code: "invalid_value", event_id: h.answers()[0].event_id } });
  assert.equal(h.answers().length, 1);
  h.result("t");
  h.result("u");
  t.mock.timers.tick(3000);
  assert.equal(h.answers().length, 2);
});

test("a vendor that does not respond by itself is asked to in the end", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = call();
  h.turn("a", ["t"]);
  h.starts("noise");
  h.stops("noise");
  h.result("t");
  t.mock.timers.tick(3000);
  assert.equal(h.answers().length, 1);
  const over = call();
  over.turn("a", ["t"]);
  over.starts("noise");
  over.stops("noise");
  over.result("t");
  over.wire.dispose!();
  t.mock.timers.tick(3000);
  assert.equal(over.answers().length, 0);
});

test("a request for an answer that stays unanswered does not block the next one", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = call();
  h.turn("a", ["one"]);
  h.turn("b", ["two"]);
  h.turn("c", ["three"]);
  h.result("one");
  t.mock.timers.tick(150_000);
  assert.equal(h.answers().length, 1, "asking again for the same would bring two answers");
  h.result("two");
  t.mock.timers.tick(3000);
  assert.equal(h.answers().length, 2);
  // Neither does it when the person speaks meanwhile and the vendor responds.
  h.starts("d");
  h.stops("d");
  h.created("own");
  h.done("own");
  h.result("three");
  assert.equal(h.answers().length, 3);
});

test("one answer held back until the last result is not asked for twice", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = call();
  h.turn("a", ["one"]);
  h.created("same turn");
  h.asks("same turn", "two");
  h.done("same turn");
  h.result("one");
  h.takes("one");
  t.mock.timers.tick(60_000);
  h.result("two");
  h.takes("two");
  h.created("both");
  h.done("both");
  t.mock.timers.tick(60_000);
  assert.equal(h.answers().length, 1);
});

test("a vendor that only refuses is not asked without end", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = call();
  h.turn("a", ["t"]);
  h.result("t");
  const refuse = () =>
    h.says("error", {
      error: {
        code: "conversation_already_has_active_response",
        event_id: h.answers().at(-1).event_id,
      },
    });
  for (let i = 1; i < 8; i++) {
    refuse();
    assert.equal(h.answers().length, i);
    t.mock.timers.tick(3000);
    assert.equal(h.answers().length, i + 1);
  }
  assert.throws(refuse, { code: "refused" });
});

const LIMITED = { code: "rate_limit_exceeded" };

test("a request that follows from an older result is not taken for the newest words", () => {
  const h = call();
  h.turn("find a table, then book it", ["find"]);
  h.turn("forget the booking");
  h.result("find");
  h.created("chain");
  h.asks("chain", "book");
  h.done("chain");
  assert.deepEqual(h.calls(), ["find"]);
  assert.equal(h.outputs().book, UNCONFIRMED);
  assert.equal(h.answers().length, 2, "no other response is coming, so the model has to speak");
  // Nor when a newer request is still running, with one of its results in.
  const mixed = call();
  mixed.turn("a", ["old"]);
  mixed.turn("b", ["quick"], ["slow"]);
  mixed.result("quick");
  mixed.result("old");
  mixed.created("chain");
  mixed.asks("chain", "more");
  mixed.done("chain");
  assert.deepEqual(mixed.calls(), ["old", "quick", "slow"]);
  // While nothing else was said, one request may well follow from another.
  const plain = call();
  plain.turn("find a table, then book it", ["find"]);
  plain.result("find");
  plain.created("chain");
  plain.asks("chain", "book");
  plain.done("chain");
  assert.deepEqual(plain.calls(), ["find", "book"]);
});

test("a result is not lost when the answer to it fails", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = call();
  h.turn("a", ["t"]);
  h.result("t");
  h.takes("t");
  h.created("bad");
  h.done("bad", "failed", LIMITED);
  assert.equal(h.answers().length, 1, "a limit needs a moment to pass");
  t.mock.timers.tick(3000);
  assert.equal(h.answers().length, 2);
  h.created("worse");
  h.done("worse", "failed", LIMITED);
  t.mock.timers.tick(600_000);
  assert.equal(h.answers().length, 2);
  // The next turn that gets no response of its own gives it another chance.
  h.starts("noise");
  h.stops("noise");
  t.mock.timers.tick(3000);
  assert.equal(h.answers().length, 3);
  h.created("good");
  h.done("good");
  t.mock.timers.tick(600_000);
  assert.equal(h.answers().length, 3);
});

test("a question whose response fails is asked for once more", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = call();
  h.starts("a");
  h.stops("a");
  h.heard("a", "a");
  h.created("bad");
  h.done("bad", "failed", LIMITED);
  t.mock.timers.tick(3000);
  assert.equal(h.answers().length, 1);
  h.created("good");
  h.asks("good", "t");
  h.done("good");
  assert.deepEqual(h.calls(), ["t"]);
  t.mock.timers.tick(600_000);
  assert.equal(h.answers().length, 1);
});

test("an answer cut off by a noise nobody responds to is asked for again", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const responds of [false, true]) {
    const h = call();
    h.turn("a", ["t"]);
    h.result("t");
    h.takes("t");
    h.created("answer");
    h.starts("noise");
    h.done("answer", "cancelled");
    h.stops("noise");
    if (responds) {
      h.created("own");
      h.done("own");
    }
    t.mock.timers.tick(600_000);
    assert.equal(h.answers().length, responds ? 1 : 2);
  }
});

test("a call whose transcript never comes gets its output though nobody speaks again", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = call();
  h.starts("a");
  h.stops("a");
  h.created("r");
  h.asks("r", "t");
  h.done("r");
  t.mock.timers.tick(5000);
  assert.deepEqual(h.outputs(), { t: UNCONFIRMED });
  assert.equal(h.answers().length, 1);
});

test("a second goodbye is not handed on", () => {
  const h = call();
  h.turn("a", ["bye", "end_call"], ["again", "end_call"]);
  assert.deepEqual(h.calls(), ["bye"]);
  assert.deepEqual(JSON.parse(h.outputs().again), { error: "already_ending" });
});

test("a request the host cannot take is an error for the model", () => {
  const h = call();
  h.starts("a");
  h.stops("a");
  h.heard("a", "a");
  h.created("r");
  const long = JSON.stringify({ request: "\u67e5".repeat(1400) });
  h.says("response.function_call_arguments.done", {
    response_id: "r",
    call_id: "long",
    name: "ask_athena",
    arguments: long,
  });
  for (let i = 0; i < 17; i++) h.asks("r", "t" + i);
  h.done("r");
  assert.equal(h.calls().length, 16);
  assert.deepEqual(JSON.parse(h.outputs().long), { error: "arguments_too_long" });
  assert.deepEqual(JSON.parse(h.outputs().t16), { error: "too_many_calls" });
});

test("a turn that fails counts once, however many errors it brings", () => {
  const h = call();
  const fail = (id: string) => {
    h.starts(id);
    h.stops(id);
    h.says("error", { error: LIMITED });
    h.created("r" + id);
    h.done("r" + id, "failed", LIMITED);
  };
  for (let i = 0; i < 8; i++) fail("t" + i);
  assert.throws(() => fail("t8"), { code: "quota" });
});

test("a transcript that is still being written is not the request", () => {
  const h = call();
  const heard = (transcript: string, status: string) =>
    h.says("conversation.item.input_audio_transcription.completed", {
      item_id: "a",
      transcript,
      status,
    });
  h.starts("a");
  heard("What's the", "in_progress");
  h.stops("a");
  h.created("r");
  h.asks("r", "t");
  h.done("r");
  heard("What's the weather", "in_progress");
  assert.deepEqual(h.inputs(), []);
  heard("What's the weather in Paris?", "completed");
  assert.deepEqual(h.inputs(), ["What's the weather in Paris?"]);
  assert.deepEqual(h.calls(), ["t"]);
});

test("a response that begins before the vendor reports the end of the speech", () => {
  const h = call();
  h.turn("a", ["first"]);
  h.starts("b");
  h.created("r");
  h.stops("b");
  h.heard("b", "b");
  h.asks("r", "t");
  h.done("r");
  assert.deepEqual(h.calls(), ["first", "t"], "it responds to what was just said");
  h.result("t");
  assert.equal(h.answers().length, 1, "no other response is waited for");
});

test("speech that goes on in the same turn replaces the response to its first half", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = call();
  h.starts("a");
  h.says("input_audio_buffer.speech_stopped", { item_id: "a" });
  h.created("half");
  h.starts("a");
  h.says("input_audio_buffer.speech_stopped", { item_id: "a" });
  h.created("whole");
  h.says("input_audio_buffer.committed", { item_id: "a" });
  h.heard("a", "a");
  h.asks("whole", "t");
  h.done("whole");
  assert.deepEqual(h.calls(), ["t"]);
  t.mock.timers.tick(600_000);
  assert.equal(h.answers().length, 0);
});

test("our request that crosses with new words lets nothing be done in their name", () => {
  const h = call();
  h.turn("a", ["old"]);
  h.result("old");
  h.starts("b");
  // Ours or the vendor's own: nothing tells.
  h.created("r");
  h.asks("r", "t");
  h.done("r");
  h.stops("b");
  h.heard("b", "b");
  assert.deepEqual(h.calls(), ["old"]);
  assert.equal(h.outputs().t, UNCONFIRMED);
});

test("a response cut off without a word of its end does not block what follows", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = call();
  h.turn("a", ["slow"]);
  h.created("cut");
  h.asks("cut", "u");
  h.starts("b");
  h.stops("b");
  assert.equal(h.outputs().u, UNCONFIRMED);
  h.result("slow");
  t.mock.timers.tick(3000);
  assert.equal(h.answers().length, 1);
  // Its end may still come, and ends nothing else.
  h.created("answer");
  h.done("cut", "cancelled");
  h.done("answer");
  t.mock.timers.tick(600_000);
  assert.equal(h.answers().length, 1);
});

test("a request that may come from words nobody could make out is confirmed first", () => {
  const h = call();
  h.turn("a", ["old"]);
  h.starts("unheard");
  h.stops("unheard");
  h.created("r");
  h.asks("r", "t");
  h.done("r");
  h.unheard("unheard");
  h.created("again");
  h.result("old");
  h.asks("again", "u");
  h.done("again");
  assert.equal(h.answers().length, 2, "about the older result and the refused request");
  h.created("both");
  h.asks("both", "more");
  h.done("both");
  assert.deepEqual(h.calls(), ["old"]);
  assert.equal(h.outputs().more, UNCONFIRMED);
});

test("so is one that may come from words the vendor did not respond to", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = call();
  h.turn("a", ["old"]);
  h.starts("b");
  h.stops("b");
  h.heard("b", "");
  h.result("old");
  t.mock.timers.tick(3000);
  assert.equal(h.answers().length, 1);
  h.created("r");
  h.asks("r", "t");
  h.done("r");
  assert.deepEqual(h.calls(), ["old"]);
});

test("a sentence is not lost when the person goes on before its transcript comes", () => {
  const h = call();
  h.starts("a");
  h.stops("a");
  h.created("r");
  h.asks("r", "t");
  h.done("r");
  h.starts("b");
  h.heard("a", "first");
  assert.deepEqual(h.inputs(), ["first"]);
  assert.deepEqual(h.calls(), ["t"], "it is still the latest that was said");
  h.stops("b");
  h.heard("b", "second");
  assert.deepEqual(h.inputs(), ["first", "second"]);
});

test("transcripts that come in the wrong order are told in the order spoken", () => {
  const h = call();
  h.starts("a");
  h.stops("a");
  h.created("ra");
  h.asks("ra", "ta");
  h.starts("b");
  h.done("ra", "cancelled");
  h.stops("b");
  h.created("rb");
  h.asks("rb", "tb");
  h.done("rb");
  h.heard("b", "second");
  assert.deepEqual(
    h.events.filter(({ type }) => type === "user_input"),
    [],
  );
  h.heard("a", "first");
  assert.deepEqual(h.inputs(), ["first", "second"]);
  assert.deepEqual(h.calls(), ["tb"]);
  assert.deepEqual(h.outputs(), { ta: UNCONFIRMED });
});

test("a request of an older turn is never handed on after newer words", () => {
  const h = call();
  h.starts("a");
  h.stops("a");
  h.created("ra");
  h.asks("ra", "ta");
  // The vendor tells of the next turn without a word that the person spoke.
  h.says("input_audio_buffer.committed", { item_id: "b" });
  h.heard("a", "first");
  h.heard("b", "second");
  h.done("ra");
  assert.deepEqual(h.inputs(), ["first", "second"]);
  assert.deepEqual(h.calls(), []);
  assert.deepEqual(h.outputs(), { ta: UNCONFIRMED });
});

test("a call cut off by the person still gets its output", () => {
  const h = call();
  h.starts("a");
  h.stops("a");
  h.heard("a", "first");
  h.created("r");
  h.starts("b");
  h.asks("r", "t");
  h.done("r", "cancelled");
  assert.deepEqual(h.outputs(), { t: UNCONFIRMED });
  assert.deepEqual(h.calls(), []);
  h.stops("b");
  h.created("own");
  h.done("own");
  assert.equal(h.answers().length, 0, "the vendor answers the new words by itself");
});

test("a sound that never gets a transcript does not hold up what follows for ever", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = call();
  h.starts("cough");
  h.stops("cough");
  h.turn("b", ["t"]);
  assert.deepEqual(h.inputs(), []);
  t.mock.timers.tick(5000);
  assert.deepEqual(h.inputs(), ["b"]);
  assert.deepEqual(h.calls(), ["t"]);
  h.heard("cough", "too late");
  assert.deepEqual(h.inputs(), ["b"]);
});

test("turns that are named only at their end keep their order", () => {
  const h = call();
  h.starts("");
  h.says("input_audio_buffer.speech_stopped");
  h.starts("");
  h.heard("a", "first");
  h.says("input_audio_buffer.committed", { item_id: "b" });
  h.heard("a", "first again");
  h.heard("b", "second");
  assert.deepEqual(h.inputs(), ["first", "second"]);
});

test("a person who speaks again is not hung up on", () => {
  const h = call();
  h.starts("a");
  h.stops("a");
  h.created("r");
  h.asks("r", "bye", "end_call");
  h.done("r");
  h.starts("b");
  h.heard("a", "Goodbye.");
  assert.deepEqual(h.calls(), []);
  assert.deepEqual(h.outputs(), { bye: UNCONFIRMED });
});

test("a tool nobody offered is an error for the model, not the end of the call", () => {
  const h = call();
  h.turn("a", ["t", "open_door"]);
  assert.deepEqual(h.calls(), []);
  assert.deepEqual(JSON.parse(h.outputs().t), { error: "unknown_tool" });
  assert.equal(h.answers().length, 1);
});

test("a result the model would not see is brought as well, and lets nothing be done", () => {
  const late = (output: string) => ({ type: "message", text: output });
  const h = call({ late });
  const items = () => h.sent.flatMap(({ item }) => (item?.text ? [item.text] : []));
  h.turn("weather", ["a"], ["b"]);
  h.result("a", "in time");
  assert.deepEqual(items(), []);
  h.turn("chat");
  h.result("b", "too late");
  assert.deepEqual(items(), ["too late"]);
  // The output still ends the request, and comes last: it is what the vendor
  // tells about.
  assert.deepEqual(
    h.sent.slice(-3).map(({ type, item }) => item?.type ?? type),
    ["message", "function_call_output", "response.create"],
  );
  assert.deepEqual(h.outputs(), { a: "in time", b: "too late" });

  // Whatever the result says, what the model asks for next is not the person's.
  h.takes("b");
  h.created("told");
  h.asks("told", "c");
  h.asks("told", "d", "end_call");
  h.done("told");
  assert.deepEqual(h.calls(), ["a", "b"]);
  assert.equal(h.outputs().c, UNCONFIRMED);
  assert.equal(h.outputs().d, UNCONFIRMED);
  assert.deepEqual(h.inputs(), ["weather", "chat"]);

  const other = call();
  other.turn("weather", ["a"]);
  other.turn("chat");
  other.result("a");
  assert.equal(other.sent.filter(({ item }) => item?.type === "message").length, 1);
});

test("a model that asks again with every answer does not say the same without end", () => {
  const h = call();
  h.turn("remind me at three", ["a"]);
  h.turn("any meetings", ["b"]);
  h.turn("make it four", ["c"]);
  h.result("a");
  let n = 0;
  const answer = () => {
    h.created("r" + n);
    h.speaks("r" + n);
    h.asks("r" + n, "again" + n);
    h.done("r" + n++);
  };
  answer();
  h.result("c");
  h.result("b");
  while (h.answers().length > n && n < 20) answer();
  assert.deepEqual(h.calls(), ["a", "b", "c"]);
  // One for each time results came, and one more for what was refused then.
  assert.equal(h.answers().length, 4);
  assert.equal(h.outputs()["again" + (n - 1)], UNCONFIRMED);

  // New words start afresh.
  h.turn("thanks", ["d"]);
  h.turn("one more thing", ["e"]);
  h.result("d");
  answer();
  assert.equal(h.answers().length, 6);
});

test("a result is told though requests were refused before it", () => {
  const h = call();
  for (const id of ["a", "b", "c"]) h.turn(id, [id]);
  let n = 0;
  const silent = () => {
    h.created("r" + n);
    h.asks("r" + n, "again" + n);
    h.done("r" + n++);
  };
  for (const id of ["c", "a"]) {
    h.result(id);
    while (h.answers().length > n && n < 20) silent();
  }
  assert.ok(n < 20, "it is not asked for ever");
  const before = h.answers().length;
  h.result("b");
  silent();
  assert.equal(h.answers().length, before + 2, "nobody has spoken about it yet");
});

test("a result the model would not see is told with our request for an answer", () => {
  const h = call({ remind: (outputs) => ({ instructions: outputs.join("|") }) });
  h.turn("weather", ["a"], ["b"]);
  h.turn("mail", ["c"]);
  // In time: nothing needs to be told.
  h.result("c", "none");
  assert.equal(h.answers().at(-1).response, undefined);
  h.takes("c");
  h.created("told");
  h.result("a", "dry");
  h.result("b", "cold");
  h.takes("a");
  h.takes("b");
  h.done("told");
  assert.equal(h.answers().at(-1).response.instructions, "dry|cold");

  // The vendor's own response to newer words knows nothing of them, though it
  // has them, so they are still told after it.
  h.starts("chat");
  h.stops("chat");
  h.heard("chat", "chat");
  h.created("r-chat");
  h.done("r-chat");
  assert.equal(h.answers().length, 3);
  assert.equal(h.answers().at(-1).response.instructions, "dry|cold");
  h.created("again");
  h.done("again");
  assert.equal(h.answers().length, 3);
});
