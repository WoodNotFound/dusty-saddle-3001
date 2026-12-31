import { type Session, callSocket } from "./call-socket";
import { directions, voiceKind } from "./live-model";
import { realtime } from "./realtime";
import { INPUT_TRANSCRIPT } from "../src/data/realtime";

// https://developers.openai.com/api/docs/guides/realtime-conversations/
export function openAICall(socket: WebSocket, session: Session, transcript = INPUT_TRANSCRIPT) {
  const format = { type: "audio/pcm", rate: 24000 };
  const voice = {
    bright: "coral",
    soft: "shimmer",
    warm: "marin",
    calm: "cedar",
    lively: "verse",
    deep: "ash",
  }[voiceKind(session.voice)];
  return callSocket(
    socket,
    session,
    realtime(session, {
      rate: 24000,
      truncate: true,
      opening: "response",
      settings: {
        type: "realtime",
        output_modalities: ["audio"],
        instructions: directions(session),
        audio: {
          input: {
            format,
            transcription: { model: transcript },
            turn_detection: {
              type: "server_vad",
              silence_duration_ms: 430,
              prefix_padding_ms: 300,
              create_response: true,
              interrupt_response: true,
            },
          },
          output: { format, voice, speed: session.speed },
        },
        tools: session.tools.map((tool) => ({ type: "function", ...tool })),
      },
    }),
  );
}
