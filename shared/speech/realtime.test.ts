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
      h.created("r2");
      h.asks("r2", "v");
      h.done("r2");
      assert.equal(h.outputs().v, UNCONFIRMED);
      assert.equal(h.answers().length, 1);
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

test("an answer refused for another reason does not stop the next one", () => {
  const h = call();
  h.turn("a", ["t"], ["u"]);
  h.turn("b", ["v"]);
  h.result("v");
  h.says("error", { error: { code: "invalid_value", event_id: h.answers()[0].event_id } });
  assert.equal(h.answers().length, 1);
  h.result("t");
  h.result("u");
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
