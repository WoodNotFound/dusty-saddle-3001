import { SpeechError } from "@phi-ai/athena-plugin-sdk/model-provider";
import type { Session, Wire } from "../../../shared/speech/call-socket";
import { failureOf } from "../../../shared/speech/failures";
import { voiceFor } from "./data/models";

// https://docs.soniox.com/api-reference/interactions/create_interaction
export function request(session: Session) {
  const {
    model,
    instructions,
    tools,
    terms,
    speed,
    context: { assistant, user, timezone },
  } = session;
  const voice = voiceFor(session.voice);
  if (!voice) throw new SpeechError("unsupported");
  const languages = [
    ...new Set(
      session.languages
        .map((t) => t.split(/[-_]/)[0]!.toLowerCase())
        .filter((l) => ["en", "de", "fr", "zh", "nl", "pt", "ko", "ja", "es"].includes(l)),
    ),
  ];
  return {
    model,
    voice,
    speed,
    instructions,
    tools: tools.map((tool) => ({ type: "function", ...tool, timeout_seconds: 180 })),
    max_duration_ms: session.maxDurationMs,
    input_audio_format: "pcm_s16le",
    input_sample_rate: 16000,
    input_num_channels: 1,
    output_audio_format: "pcm_s16le",
    output_sample_rate: 24000,
    opening: { mode: "agent" },
    recognition_context: { terms },
    ...(assistant || user
      ? { initial_state: { assistant_name: assistant, preferred_address: user } }
      : {}),
    ...(timezone && { timezone }),
    ...(languages.length && { language_hints: languages, initial_language: languages[0] }),
  };
}

/** Every `error_type` comes with its HTTP status, which sorts them all. The
 * vendor's `error_message` is left out, as it may repeat what was said. */
function refusal({ error_code, error_type }: Record<string, unknown>) {
  const type = string(error_type);
  return new SpeechError(
    failureOf(Number(error_code)),
    /^[a-z_]{1,64}$/.test(type) ? type : undefined,
  );
}

const string = (value: unknown) => (typeof value === "string" ? value : "");

// https://docs.soniox.com/api-reference/interactions/websocket-api
export function interaction(session: Session, id: string, cleanup: () => void): Wire {
  let sent = false;
  let ready = false;
  const playing = new Set<number>();
  let yielding: ReturnType<typeof setTimeout> | undefined;
  function disarm() {
    clearTimeout(yielding);
    yielding = undefined;
  }
  return {
    read(frame, { send, emit, fail }) {
      const { type } = frame;
      switch (type) {
        case "interaction_ready":
          if (frame.interaction_id !== id || ready) throw new SpeechError("refused");
          ready = true;
          return emit({ type: "ready" });
        case "error":
          throw refusal(frame);
        case "interaction_ended":
          throw new SpeechError("unreachable");
        // `message_rejected`, `state_rejected` and `event_rejected` are about
        // one message that was dropped. The interaction goes on.
      }
      if (!ready) return;
      if (!sent && (type === "user_hearing" || type === "user_input")) {
        // A command from a previous chat must not trigger the opening.
        sent = true;
        const { history, tasks } = session.context;
        if (tasks) send({ type: "state", name: "task_status", content: tasks });
        history?.forEach(({ role, text }, i) =>
          send({ type: "state", name: "prior_chat_" + (i + 1) + "_" + role, content: text }),
        );
      }
      switch (type) {
        case "user_input":
          disarm();
          if (frame.typed !== true && string(frame.text)) emit({ type, text: string(frame.text) });
          return;
        case "user_hearing": {
          const final = string(frame.final),
            nonfinal = string(frame.nonfinal);
          // A short instruction to stop can be classified as a backchannel.
          // Give native interruption or a revised caption the first chance.
          const words = (final + nonfinal)
            .trim()
            .toLowerCase()
            .replace(/[.,!?。！？，]+$/, "")
            .trim();
          if (
            !playing.size ||
            !/^(?:stop|please stop|stop talking|hold on|i got it|got it|that's enough|停|打住|等一下|停一下|不用说了|知道了|我知道了|可以了|够了)$/.test(
              words,
            )
          )
            disarm();
          else if (!yielding)
            yielding = setTimeout(() => {
              if (playing.size)
                try {
                  send({ type: "stop_agent_output" });
                } catch {
                  fail(new SpeechError("unreachable"));
                }
            }, 150);
          return emit({ type, final, nonfinal });
        }
        case "tool_call":
          return emit({
            type,
            call_id: string(frame.call_id),
            name: string(frame.name),
            arguments: string(frame.arguments),
          });
        case "tool_cancel":
          return emit({ type, call_id: string(frame.call_id) });
      }
      const output_index = frame.output_index;
      if (typeof output_index !== "number") return;
      switch (type) {
        case "agent_output_start":
        case "agent_output_cancel":
        case "agent_output_end":
          if (type !== "agent_output_end") disarm();
          if (type === "agent_output_cancel") playing.delete(output_index);
          return emit({ type, output_index });
        case "agent_output_audio":
          if (string(frame.audio)) emit({ type, output_index, audio: string(frame.audio) });
          return;
        case "agent_output_text":
        case "agent_output_text_end":
        case "agent_output_heard":
          return emit({ type, output_index, text: string(frame.text) });
      }
    },
    write(frame, { send }) {
      if (frame.type === "position") {
        if (frame.done) playing.delete(frame.output_index);
        else if (frame.played_s > 0) playing.add(frame.output_index);
        if (!playing.size) disarm();
      }
      if (frame.type === "audio") {
        for (let i = 0; i < frame.pcm.byteLength; i += 6400) send(frame.pcm.subarray(i, i + 6400));
      } else send(frame);
    },
    stop: ({ send }) => send({ type: "stop" }),
    dispose() {
      disarm();
      cleanup();
    },
  };
}
