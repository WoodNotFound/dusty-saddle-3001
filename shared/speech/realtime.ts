import { SpeechError } from "@phi-ai/athena-plugin-sdk/model-provider";
import { record } from "../record";
import type { Session, Wire, Channel } from "./call-socket";
import type { SpeechFailure } from "./failures";
import { converter24kHz } from "./resample";

type Reply = {
  index: number;
  item: string;
  content: number;
  response: string;
  cut: boolean;
  ended: boolean;
  bytes: number;
};
/** What the person said in one go. */
type Turn = {
  /** Empty until the vendor names it. */
  id: string;
  /** The person has finished it. */
  spoken: boolean;
  /** Undefined until its transcript comes; empty when there is none to come. */
  words?: string;
  /** Its words, if any, have been handed on, and those of all turns before. */
  told: boolean;
  /** The model was asked to go on after a request that could not be granted. */
  prompted: boolean;
};
/** The tool requests of one response, and the turn it responds to. */
type Group = { turn: Turn; open: Set<string>; ended: boolean; completed: boolean };
type Request = { group: Group; name: string; arguments: string };
/** An output the model was given and has not answered yet. */
type Unanswered = { group: Group; known: boolean; asked: boolean };

const text = (v: unknown) => (typeof v === "string" ? v : "");

/** The codes several of these vendors share. */
const COMMON: Readonly<Record<string, SpeechFailure>> = {
  invalid_api_key: "key_rejected",
  unauthorized: "key_rejected",
  insufficient_quota: "quota",
  rate_limit_exceeded: "quota",
  rate_limit_error: "quota",
};
/** Asked too often, which passes, unlike a balance that is spent. */
const PASSING = new Set(["rate_limit_exceeded", "rate_limit_error"]);
const RUNNING = "conversation_already_has_active_response";
const UNCONFIRMED = "No confirmed user request. Do not act.";

/** Errors in a row, with nothing said or done between them, that end a call.
 * One turn can bring two or three that pass; this many mean that nothing the
 * person says gets an answer any more. */
const MOST_ERRORS = 8;
/** A response begins within a moment of the end of a turn, or of our asking.
 * One that has not is no longer waited for once there is more to answer. */
const RESPONSE_MS = 3000;
/** How much longer than a later turn's transcript one is waited for. */
const TRANSCRIPT_MS = 5000;

export interface RealtimeConfig {
  settings: object;
  rate: 16000 | 24000;
  truncate: boolean;
  /** Remove vendor expression tags from the text associated with speech. */
  transcript?(text: string): string;
  /** Sent in order once the session is set up, to invite the greeting. The
   * last one is a `response.create`. */
  opening: readonly object[];
  /** The vendor's own error codes that say more than the common ones. During a
   * call, those for a rejected key or for `quota` end it. */
  failures?: Readonly<Record<string, SpeechFailure>>;
}

/** Shared Realtime event vocabulary. Each provider owns its configuration,
 * endpoint, authentication and catalog. Incoming audio never waits on a tool
 * or on the transcript that accompanies the user's turn. */
export function realtime(session: Session, config: RealtimeConfig): Wire {
  const convert = config.rate === 24000 ? converter24kHz() : (pcm: Uint8Array) => pcm;
  const failures = { ...COMMON, ...config.failures };
  let ready = false;
  let index = 0;
  let errors = 0;
  /** A response is running. */
  let active = false;
  let speaking = false;
  let current = "";
  const replies = new Map<string, Reply>();
  const ignored = new Set<string>();

  // The input transcript can arrive after the model has already asked for a
  // tool, and after the person has gone on. Never bind that tool to a previous
  // utterance or to the greeting.
  const greeting: Turn = { id: "", spoken: true, words: "", told: true, prompted: false };
  const turns: Turn[] = [];
  /** The turn whose words the host was told last. */
  let latest = greeting;
  let missing: ReturnType<typeof setTimeout> | undefined;

  const groups = new Map<string, Group>();
  const waiting = new Map<string, Request>();
  const pending = new Map<string, Request>();
  const unanswered = new Map<string, Unanswered>();
  /** The vendor tells when it has put an output into the conversation. */
  let tells = false;
  let asks = 0;
  /** Our `response.create` that the vendor has not dealt with yet. */
  let asked = "";
  /** A response is to begin: ours, or the vendor's own to the turn that ended. */
  let coming = false;
  let late: ReturnType<typeof setTimeout> | undefined;

  const newest = () => turns.at(-1) ?? greeting;

  function after(ms: number, channel: Channel, run: () => void) {
    return setTimeout(() => {
      try {
        run();
      } catch (error) {
        channel.fail(error as SpeechError);
      }
    }, ms);
  }
  /** Asks for an answer to the outputs that no response had in its context. */
  function reply(channel: Channel) {
    if (active || speaking) return;
    if (![...unanswered.values()].some(({ asked, group }) => !asked && !group.open.size)) return;
    if (coming) {
      late ??= after(RESPONSE_MS, channel, () => {
        expect(false);
        reply(channel);
      });
      return;
    }
    for (const output of unanswered.values()) output.asked = true;
    expect(true);
    asked = "answer-" + ++asks;
    channel.send({ type: "response.create", event_id: asked });
  }
  function expect(response: boolean) {
    coming = response;
    clearTimeout(late);
    late = undefined;
  }
  function give(channel: Channel, call_id: string, group: Group, output: string, answer: boolean) {
    group.open.delete(call_id);
    channel.send({
      type: "conversation.item.create",
      item: { type: "function_call_output", call_id, output },
    });
    if (answer) unanswered.set(call_id, { group, known: false, asked: false });
  }
  /** The model gets an output for every request it made, or it would wait. It
   * may speak about it once a turn; newer words are answered anyway. */
  function refuse(channel: Channel, call_id: string, group: Group, output: string) {
    const { turn } = group;
    const answer = turn === newest() && !turn.prompted;
    if (answer) turn.prompted = true;
    give(channel, call_id, group, output, answer);
  }
  function release(channel: Channel) {
    for (const [call_id, request] of waiting) {
      const { group, name } = request;
      const { turn } = group;
      if (!group.ended) continue;
      if (!session.tools.some((tool) => tool.name === name)) {
        waiting.delete(call_id);
        refuse(channel, call_id, group, JSON.stringify({ error: "unknown_tool" }));
      } else if (
        !group.completed ||
        (turn.told && (!turn.words || turn !== latest)) ||
        // Whoever speaks again has not hung up.
        (name === "end_call" && turn !== newest())
      ) {
        waiting.delete(call_id);
        refuse(channel, call_id, group, UNCONFIRMED);
      } else if (turn.told) {
        waiting.delete(call_id);
        pending.set(call_id, request);
        channel.emit({ type: "tool_call", name, call_id, arguments: request.arguments });
      }
    }
  }
  /** Hands on what was said, in the order spoken. */
  function tell(channel: Channel) {
    for (const turn of turns) {
      if (turn.told) continue;
      if (turn.words === undefined) {
        // Some sounds never get a transcript.
        if (turns.some(({ told, words }) => !told && words !== undefined))
          missing ??= after(TRANSCRIPT_MS, channel, () => {
            turn.words = "";
            tell(channel);
          });
        break;
      }
      turn.told = true;
      clearTimeout(missing);
      missing = undefined;
      if (turn.words) {
        latest = turn;
        channel.emit({ type: "user_input", text: turn.words });
      }
      release(channel);
    }
    reply(channel);
  }
  /** Some vendors name a turn only at its end. */
  function named(id: string) {
    if (turns.some((turn) => turn.id === id)) return true;
    const turn = turns.find((turn) => !turn.id && turn.words === undefined);
    if (turn) turn.id = id;
    return Boolean(turn);
  }
  function newTurn(id: string) {
    turns.push({ id, spoken: false, told: false, prompted: false });
    if (turns.length > 512) turns.shift();
  }
  function stopped() {
    for (const turn of turns) turn.spoken = true;
    if (!speaking) return;
    speaking = false;
    expect(true);
    // The vendor takes messages in order, so its response will know of these.
    if (!tells) for (const output of unanswered.values()) output.known = true;
  }
  function groupOf(response: string) {
    let group = groups.get(response);
    if (!group) {
      const turn = turns.findLast(({ spoken }) => spoken) ?? greeting;
      group = { turn, open: new Set(), ended: ignored.has(response), completed: false };
      groups.set(response, group);
      if (groups.size > 64) groups.delete(groups.keys().next().value!);
    }
    return group;
  }
  function cut(channel: Channel, response?: string) {
    for (const out of replies.values()) {
      if (out.cut || (response && out.response !== response)) continue;
      out.cut = true;
      channel.emit({ type: "agent_output_cancel", output_index: out.index });
      // These APIs cannot align a partial transcript to the playback cut.
      channel.emit({ type: "agent_output_heard", output_index: out.index, text: "" });
    }
  }
  function ignore(id: string) {
    if (!id) return;
    ignored.add(id);
    if (ignored.size > 64) ignored.delete(ignored.values().next().value!);
  }
  function finish(channel: Channel, response: string) {
    for (const out of replies.values()) {
      if (out.ended || out.cut || (response && out.response && out.response !== response)) continue;
      out.ended = true;
      channel.emit({ type: "agent_output_end", output_index: out.index });
    }
  }
  /** Most errors pass, and the vendor keeps the session open. */
  function survive(error: Record<string, unknown>) {
    const code = [error.code, error.type].find(
      (one): one is string => typeof one === "string" && Object.hasOwn(failures, one),
    );
    const failure = code ? failures[code]! : "refused";
    const over = failure === "key_rejected" || (failure === "quota" && !PASSING.has(code!));
    if (!ready || over || ++errors >= MOST_ERRORS) throw new SpeechError(failure);
  }

  return {
    open({ send }) {
      send({ type: "session.update", session: config.settings });
    },
    read(e, channel) {
      const { emit, send } = channel;
      const type = text(e.type);
      const response = text(e.response_id) || text(record(e.response).id) || current;
      const item = text(e.item_id);
      switch (type) {
        case "error": {
          const error = record(e.error);
          survive(error);
          const { code, event_id } = error;
          if (!asked || (event_id ? event_id !== asked : code !== RUNNING)) return;
          asked = "";
          // With a response running, the answer is asked for after it.
          if (code === RUNNING || active)
            for (const output of unanswered.values()) output.asked = false;
          else {
            expect(false);
            for (const [id, output] of unanswered) if (output.asked) unanswered.delete(id);
          }
          return reply(channel);
        }
        case "session.updated":
          if (ready) return;
          ready = true;
          emit({ type: "ready" });
          expect(true);
          for (const message of config.opening) send(message);
          return;
        case "input_audio_buffer.speech_started":
          if (current) ignore(current);
          cut(channel);
          speaking = true;
          expect(false);
          if (!item || !turns.some(({ id }) => id === item)) newTurn(item);
          return;
        case "input_audio_buffer.speech_stopped":
          return stopped();
        case "input_audio_buffer.committed":
          if (item && !named(item)) newTurn(item);
          return stopped();
        case "conversation.item.added":
        case "conversation.item.created": {
          const { type: kind, call_id } = record(e.item);
          if (kind !== "function_call_output") return;
          tells = true;
          const output = unanswered.get(text(call_id));
          if (output) output.known = true;
          return;
        }
        case "conversation.item.input_audio_transcription.failed":
        case "conversation.item.input_audio_transcription.completed": {
          const failed = type.endsWith("failed");
          if (failed) survive(record(e.error));
          if (!(item && named(item)) && !turns.length) newTurn(item);
          const turn = turns.find(({ id, words }) => (item ? id === item : words === undefined));
          if (!turn || turn.words !== undefined) return;
          turn.spoken = true;
          turn.words = failed ? "" : text(e.transcript).trim();
          return tell(channel);
        }
        case "response.created":
          active = true;
          current = text(record(e.response).id);
          expect(false);
          groups.delete(current);
          groupOf(current);
          for (const [id, output] of unanswered) if (output.known) unanswered.delete(id);
          return;
        case "response.done": {
          const { status, status_details } = record(e.response);
          if (status === "failed") survive(record(record(status_details).error));
          // A cancelled response can still finish streaming its function
          // arguments. Only a completed response can authorize a handoff.
          const completed =
            (status === undefined || status === "completed") && !ignored.has(response);
          if (completed) errors = 0;
          const group = groupOf(response);
          group.ended = true;
          group.completed = completed;
          groups.delete(response);
          if (status === "cancelled" || ignored.has(response)) cut(channel, response);
          else finish(channel, response);
          ignore(response);
          const running = current && response && current !== response;
          if (!running) {
            active = false;
            current = "";
            asked = "";
            for (const [id, output] of unanswered) if (output.asked) unanswered.delete(id);
          }
          release(channel);
          return reply(channel);
        }
      }
      if (!ready) return;
      if (type === "response.function_call_arguments.done") {
        const call_id = text(e.call_id);
        if (!call_id || pending.size + waiting.size >= 16) throw new SpeechError("refused");
        if (pending.has(call_id) || waiting.has(call_id)) return;
        const group = groupOf(response);
        group.open.add(call_id);
        waiting.set(call_id, { group, name: text(e.name), arguments: text(e.arguments) });
        // Usually it waits for the end of its response.
        release(channel);
        return reply(channel);
      }
      if (ignored.has(response)) return;
      if (!/^response\.(output_)?audio(_transcript)?\.(delta|done)$/.test(type)) return;
      if (!item && !response) throw new SpeechError("refused");
      const key = item || response;
      let out = replies.get(key);
      if (!out) {
        if (replies.size >= 24) throw new SpeechError("unreachable");
        out = {
          item,
          response,
          index: index++,
          content: typeof e.content_index === "number" ? e.content_index : 0,
          cut: false,
          ended: false,
          bytes: 0,
        };
        replies.set(key, out);
        emit({ type: "agent_output_start", output_index: out.index });
      }
      if (out.cut || out.ended) return;
      const output_index = out.index;
      if (type.endsWith("audio.delta")) {
        const audio = text(e.delta);
        if (!audio) return;
        errors = 0;
        out.bytes += Buffer.byteLength(audio, "base64");
        emit({ type: "agent_output_audio", output_index, audio });
      } else if (type.endsWith("transcript.delta")) {
        emit({
          type: "agent_output_text",
          output_index,
          text: config.transcript?.(text(e.delta)) ?? text(e.delta),
        });
      } else if (type.endsWith("transcript.done") && text(e.transcript)) {
        emit({
          type: "agent_output_text_end",
          output_index,
          text: config.transcript?.(text(e.transcript)) ?? text(e.transcript),
        });
      }
    },
    write(frame, channel) {
      const { send } = channel;
      switch (frame.type) {
        case "audio": {
          const pcm = convert(frame.pcm);
          if (pcm.length)
            send({ type: "input_audio_buffer.append", audio: Buffer.from(pcm).toString("base64") });
          return;
        }
        case "position":
          if (!frame.done) return;
          for (const [key, out] of replies) {
            if (out.index !== frame.output_index) continue;
            replies.delete(key);
            if (config.truncate && out.cut && out.item && out.bytes)
              send({
                type: "conversation.item.truncate",
                item_id: out.item,
                content_index: out.content,
                audio_end_ms: Math.floor(Math.min(frame.played_s * 1000, out.bytes / 48)),
              });
            return;
          }
          return;
        case "tool_result": {
          const { call_id } = frame;
          const request = pending.get(call_id);
          if (!request) return;
          pending.delete(call_id);
          const { group, name } = request;
          const output = "result" in frame ? frame.result : JSON.stringify({ error: frame.error });
          give(channel, call_id, group, output, name !== "end_call" || "error" in frame);
          reply(channel);
        }
      }
    },
    dispose() {
      clearTimeout(late);
      clearTimeout(missing);
    },
  };
}
