import { SpeechError, type LiveEvent } from "@phi-ai/athena-plugin-sdk/model-provider";
import { record } from "../record";
import type { Session, Wire, Channel } from "./call-socket";
import { converter24kHz } from "./resample";

type Tool = Extract<LiveEvent, { type: "tool_call" }>;
type Reply = {
  index: number;
  item: string;
  content: number;
  response: string;
  cut: boolean;
  ended: boolean;
  bytes: number;
};
const text = (v: unknown) => (typeof v === "string" ? v : "");

export interface RealtimeConfig {
  settings: object;
  rate: 16000 | 24000;
  truncate: boolean;
  /** Remove vendor expression tags from the text associated with speech. */
  transcript?(text: string): string;
  /** Some endpoints require a conversation item to invite the greeting. */
  opening: "response" | "item";
}

/** Shared Realtime event vocabulary. Each provider owns its configuration,
 * endpoint, authentication and catalog. Incoming audio never waits on a tool
 * or on the transcript that accompanies the user's turn. */
export function realtime(session: Session, config: RealtimeConfig): Wire {
  const convert = config.rate === 24000 ? converter24kHz() : (pcm: Uint8Array) => pcm;
  let ready = false;
  let index = 0;
  let active = false;
  let speaking = false;
  let answerDue = false;
  let current = "";
  const replies = new Map<string, Reply>();
  const ignored = new Set<string>();
  const pending = new Map<string, string>();
  const waiting = new Map<string, { tool: Tool; response: string; complete: boolean }>();
  // The input transcript can arrive after the model has already asked for a
  // tool. Never bind that tool to a previous utterance or to the greeting.
  let turn = "";
  let confirmed = false;
  let received = false;
  const older = new Set<string>();

  function reply(channel: Channel) {
    if (active || speaking || !answerDue || pending.size) return;
    answerDue = false;
    active = true;
    channel.send({ type: "response.create" });
  }
  function release(channel: Channel) {
    if (!confirmed || !turn) return;
    for (const { tool, complete } of waiting.values()) {
      if (!complete) continue;
      waiting.delete(tool.call_id);
      pending.set(tool.call_id, tool.name);
      channel.emit(tool);
    }
  }
  function newTurn(id: string) {
    if (turn && id === turn) return;
    if (turn) older.add(turn);
    if (older.size > 512) older.delete(older.values().next().value!);
    turn = id;
    confirmed = false;
    received = false;
    waiting.clear();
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
          const { code, type: kind } = record(e.error);
          if (code === "invalid_api_key" || code === "unauthorized")
            throw new SpeechError("key_rejected");
          if (
            code === "insufficient_quota" ||
            code === "rate_limit_exceeded" ||
            kind === "rate_limit_error"
          )
            throw new SpeechError("quota");
          throw new SpeechError("refused");
        }
        case "session.updated":
          if (ready) return;
          ready = true;
          emit({ type: "ready" });
          if (config.opening === "item")
            send({
              type: "conversation.item.create",
              item: {
                type: "message",
                role: "user",
                content: [
                  {
                    type: "input_text",
                    text: "The call just connected. Give only a brief greeting in my likely language.",
                  },
                ],
              },
            });
          active = true;
          return send({
            type: "response.create",
            ...(config.opening === "response" && { response: { tool_choice: "none" } }),
          });
        case "input_audio_buffer.speech_started":
          if (current) ignore(current);
          cut(channel);
          speaking = true;
          answerDue = false;
          newTurn(item);
          return;
        case "input_audio_buffer.speech_stopped":
          speaking = false;
          return;
        case "input_audio_buffer.committed":
          if (item && !older.has(item)) newTurn(item);
          speaking = false;
          return;
        case "conversation.item.input_audio_transcription.failed":
          throw new SpeechError("refused");
        case "conversation.item.input_audio_transcription.completed": {
          if (older.has(item)) return;
          if (!turn) newTurn(item || "voice-" + index);
          if (received || (item && item !== turn)) return;
          received = true;
          const words = text(e.transcript).trim();
          if (!words) {
            waiting.clear();
            return;
          }
          confirmed = true;
          emit({ type: "user_input", text: words });
          return release(channel);
        }
        case "response.created":
          active = true;
          current = text(record(e.response).id);
          return;
        case "response.done": {
          const status = record(e.response).status;
          if (status === "failed") throw new SpeechError("refused");
          // A cancelled response can still finish streaming its function
          // arguments. Only a completed response can authorize a handoff.
          const completed =
            (status === undefined || status === "completed") && !ignored.has(response);
          for (const [id, request] of waiting) {
            if (request.response !== response) continue;
            if (completed) request.complete = true;
            else waiting.delete(id);
          }
          if (status === "cancelled" || ignored.has(response)) cut(channel, response);
          else finish(channel, response);
          ignore(response);
          release(channel);
          if (current && response && current !== response) return;
          active = false;
          current = "";
          return reply(channel);
        }
      }
      if (!ready || ignored.has(response)) return;
      if (type === "response.function_call_arguments.done") {
        const call_id = text(e.call_id),
          name = text(e.name);
        if (
          !call_id ||
          !session.tools.some((t) => t.name === name) ||
          pending.size + waiting.size >= 16
        )
          throw new SpeechError("refused");
        if (pending.has(call_id) || waiting.has(call_id)) return;
        if (!turn || (received && !confirmed)) {
          send({
            type: "conversation.item.create",
            item: {
              type: "function_call_output",
              call_id,
              output: "No confirmed user request. Do not act.",
            },
          });
          return;
        }
        waiting.set(call_id, {
          response,
          complete: false,
          tool: { type: "tool_call", name, call_id, arguments: text(e.arguments) },
        });
        return;
      }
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
          const name = pending.get(call_id);
          if (!name) return;
          pending.delete(call_id);
          const output = "result" in frame ? frame.result : JSON.stringify({ error: frame.error });
          send({
            type: "conversation.item.create",
            item: { type: "function_call_output", call_id, output },
          });
          if (name !== "end_call" || "error" in frame) answerDue = true;
          reply(channel);
        }
      }
    },
  };
}
