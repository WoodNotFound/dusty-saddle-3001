import { SpeechError, type LiveEvent } from "@phi-ai/athena-plugin-sdk/model-provider";
import { record } from "../../../shared/record";
import type { Session, Wire, Channel } from "../../../shared/speech/call-socket";
import { directions, voiceKind } from "../../../shared/speech/live-model";

const text = (value: unknown) => (typeof value === "string" ? value : "");

// https://aistudio.google.com/api-reference/live
export function geminiCall(session: Session): Wire {
  const voiceName = {
    bright: "Zephyr",
    soft: "Aoede",
    warm: "Kore",
    calm: "Charon",
    lively: "Puck",
    deep: "Fenrir",
  }[voiceKind(session.voice)];
  const playing = new Set<number>();
  const pending = new Map<string, string>();
  const waiting = new Map<string, Extract<LiveEvent, { type: "tool_call" }>>();
  let index = 0;
  let output: number | undefined;
  let ready = false;
  let words = "";
  let confirmed = false;
  function confirm(channel: Channel) {
    if (words.trim()) {
      channel.emit({ type: "user_input", text: words.trim() });
      confirmed = true;
      words = "";
    }
    if (!confirmed) return;
    for (const request of waiting.values()) {
      pending.set(request.call_id, request.name);
      channel.emit(request);
    }
    waiting.clear();
  }
  function start(channel: Channel) {
    if (output === undefined) {
      output = index++;
      playing.add(output);
      channel.emit({ type: "agent_output_start", output_index: output });
    }
    return output;
  }
  return {
    open({ send }) {
      send({
        setup: {
          model: "models/" + session.model,
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } },
          },
          systemInstruction: { parts: [{ text: directions(session, false) }] },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          tools: [
            {
              functionDeclarations: session.tools.map(({ name, description, parameters }) => ({
                name,
                description,
                parametersJsonSchema: parameters,
              })),
            },
          ],
        },
      });
    },
    read(event, channel) {
      const { send, emit } = channel;
      if (event.error) throw new SpeechError("refused");
      if (event.setupComplete && !ready) {
        ready = true;
        emit({ type: "ready" });
        send({
          realtimeInput: {
            text: "The call just connected. Give only a brief natural greeting in my likely language.",
          },
        });
        return;
      }
      if (!ready) return;
      const ids = record(event.toolCallCancellation).ids;
      if (Array.isArray(ids))
        for (const call_id of ids) {
          waiting.delete(call_id);
          if (pending.delete(call_id)) emit({ type: "tool_cancel", call_id });
        }
      const content = record(event.serverContent);
      if (content.interrupted) {
        for (const output_index of playing) {
          emit({ type: "agent_output_cancel", output_index });
          emit({ type: "agent_output_heard", output_index, text: "" });
        }
        playing.clear();
        output = undefined;
        waiting.clear();
        confirmed = false;
      }
      const input = record(content.inputTranscription);
      if (text(input.text)) words += text(input.text);
      if (words.length > 32000) throw new SpeechError("refused");
      const preview = text(record(content.interimInputTranscription).text);
      if (words || preview) emit({ type: "user_hearing", final: words, nonfinal: preview });
      const parts = record(content.modelTurn).parts;
      const transcript = text(record(content.outputTranscription).text);
      const requests = record(event.toolCall).functionCalls;
      if (Array.isArray(requests))
        for (const value of requests) {
          const call = record(value),
            call_id = text(call.id),
            name = text(call.name);
          if (
            !call_id ||
            !session.tools.some((t) => t.name === name) ||
            waiting.size + pending.size >= 16
          )
            throw new SpeechError("refused");
          if (!pending.has(call_id))
            waiting.set(call_id, {
              type: "tool_call",
              call_id,
              name,
              arguments: JSON.stringify(record(call.args)),
            });
        }
      // Transcription arrives independently of modelTurn and toolCall. Hold
      // tool requests until there is a confirmed user turn to attach them to.
      if (input.finished === true || parts || transcript || content.turnComplete || waiting.size)
        confirm(channel);
      if (Array.isArray(parts))
        for (const part of parts) {
          const blob = record(record(part).inlineData);
          const audio = text(blob.data);
          if (audio && text(blob.mimeType).startsWith("audio/pcm"))
            emit({ type: "agent_output_audio", output_index: start(channel), audio });
        }
      if (transcript)
        emit({ type: "agent_output_text", output_index: start(channel), text: transcript });
      if (content.turnComplete === true) {
        if (output !== undefined) emit({ type: "agent_output_end", output_index: output });
        output = undefined;
        confirmed = false;
      }
    },
    write(frame, { send }) {
      if (frame.type === "audio")
        return send({
          realtimeInput: {
            audio: {
              mimeType: "audio/pcm;rate=16000",
              data: Buffer.from(frame.pcm).toString("base64"),
            },
          },
        });
      if (frame.type === "position") {
        if (frame.done) playing.delete(frame.output_index);
        return;
      }
      const id = frame.call_id;
      const name = pending.get(id);
      if (!name) return;
      pending.delete(id);
      const response = "result" in frame ? { result: frame.result } : { error: frame.error };
      send({ toolResponse: { functionResponses: [{ id, name, response }] } });
    },
    stop: ({ send }) => send({ realtimeInput: { audioStreamEnd: true } }),
  };
}
