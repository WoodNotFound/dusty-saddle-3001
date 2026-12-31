import { SpeechError, type LiveEvent } from "@phi-ai/athena-plugin-sdk/model-provider";
import { record } from "../../../shared/record";
import {
  callSocket,
  type Channel,
  type Session,
  type Wire,
} from "../../../shared/speech/call-socket";
import type { SpeechFailure } from "../../../shared/speech/failures";
import { directions, voiceKind } from "../../../shared/speech/live-model";
import { Connections } from "./connections";
import { ACCENTS, NO_ACCENT_MODELS } from "./data/speech";

const text = (value: unknown) => (typeof value === "string" ? value : "");

/** What a person says is whole when nothing more was written for this long
 * after the model began to answer it. */
const SETTLE_MS = 400;
/** The longest a request of the model is held for the words it answers. */
const HOLD_MS = 1000;
/** Kept of the time the vendor leaves before it ends a connection. */
const LEAVE_MS = 5000;

/**
 * https://aistudio.google.com/api-reference/live
 * `check` asks the vendor something that needs only the key and the model.
 */
export function geminiCall(connect: () => WebSocket, session: Session, check: () => Promise<void>) {
  const voiceName = {
    bright: "Zephyr",
    soft: "Aoede",
    warm: "Kore",
    calm: "Charon",
    lively: "Puck",
    deep: "Fenrir",
  }[voiceKind(session.voice)];
  // Without it the voice speaks American English, whatever is asked in words.
  const languageCode = NO_ACCENT_MODELS.includes(session.model)
    ? undefined
    : ACCENTS[session.voice.split("-").at(-1)!];
  const playing = new Set<number>();
  /** With the host, by id. */
  const pending = new Map<string, string>();
  /** Not yet with the host: the words they answer are not whole. */
  const waiting = new Map<string, Extract<LiveEvent, { type: "tool_call" }>>();
  /** Held when the person cut in, and not cancelled by the vendor so far. */
  const cut = new Map<string, string>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let channel: Channel;
  let index = 0;
  let output: number | undefined;
  let ready = false;
  /** This connection is set up. */
  let connected = false;
  let handle = "";
  let leaving = false;
  let failure: SpeechFailure | undefined;

  let words = "";
  /** Nothing was added to `words` for `SETTLE_MS`. */
  let whole = false;
  /** The model has begun to answer, so the person has ended. */
  let reacted = false;
  /** The latest confirmed words are those of the turn that is going on. */
  let current = false;
  /** Any words were confirmed in this call. */
  let asked = false;
  /** The person spoke since, and the words are not here yet. */
  let unheard = false;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  let hold: ReturnType<typeof setTimeout> | undefined;

  function later(ms: number, act: () => void) {
    const timer = setTimeout(() => {
      timers.delete(timer);
      try {
        act();
      } catch (error) {
        channel.fail(error instanceof SpeechError ? error : new SpeechError("refused"));
      }
    }, ms);
    timers.add(timer);
    return timer;
  }
  function stop(timer: ReturnType<typeof setTimeout> | undefined) {
    clearTimeout(timer);
    if (timer) timers.delete(timer);
  }
  function answer(id: string, name: string, response: object) {
    channel.send({ toolResponse: { functionResponses: [{ id, name, response }] } });
  }

  // The vendor promises no order between what the person said and the model's
  // answer to it. The host takes the latest confirmed words as the request.
  function confirm() {
    stop(quiet);
    channel.emit({ type: "user_input", text: words.trim() });
    words = "";
    whole = reacted = unheard = false;
    asked = current = true;
    release();
  }
  function confirmWhole() {
    if (whole && reacted && words.trim()) confirm();
  }
  function release() {
    stop(hold);
    hold = undefined;
    for (const request of waiting.values()) {
      pending.set(request.call_id, request.name);
      channel.emit(request);
    }
    waiting.clear();
  }
  /** No more waiting: the words so far, those of the request before, as the
   * model may ask again for the same one, or none at all. */
  function expire() {
    hold = undefined;
    if (words.trim()) return confirm();
    if (asked && !unheard) return release();
    for (const { call_id, name } of waiting.values())
      answer(call_id, name, { error: "The request was not heard. Ask the caller to repeat it." });
    waiting.clear();
  }
  function interrupted() {
    for (const output_index of playing) {
      channel.emit({ type: "agent_output_cancel", output_index });
      channel.emit({ type: "agent_output_heard", output_index, text: "" });
    }
    playing.clear();
    output = undefined;
    reacted = current = false;
    unheard = true;
    stop(hold);
    hold = undefined;
    // The vendor cancels some of these itself, in a message of its own.
    for (const { call_id, name } of waiting.values()) {
      cut.set(call_id, name);
      later(HOLD_MS, () => {
        if (cut.delete(call_id))
          answer(call_id, name, { error: "Not done: the caller spoke again." });
      });
    }
    waiting.clear();
  }
  function ask(value: unknown) {
    const call = record(value),
      call_id = text(call.id),
      name = text(call.name);
    if (!call_id) throw new SpeechError("refused");
    if (pending.has(call_id) || waiting.has(call_id)) return;
    if (!session.tools.some((t) => t.name === name))
      return answer(call_id, name, { error: "There is no such tool." });
    if (waiting.size + pending.size >= 16)
      return answer(call_id, name, { error: "Too many requests at once." });
    waiting.set(call_id, {
      type: "tool_call",
      call_id,
      name,
      arguments: JSON.stringify(record(call.args)),
    });
  }
  function start() {
    if (output === undefined) {
      output = index++;
      playing.add(output);
      channel.emit({ type: "agent_output_start", output_index: output });
    }
    return output;
  }
  function end() {
    if (output !== undefined) channel.emit({ type: "agent_output_end", output_index: output });
    output = undefined;
  }

  /** The vendor does not say that a handle carries open requests, only that
   * resuming during one loses data. So they end with their connection. */
  function resume() {
    connected = leaving = false;
    if (!ready || !handle) return false;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    hold = undefined;
    waiting.clear();
    cut.clear();
    try {
      if (words.trim()) confirm();
      for (const call_id of pending.keys()) channel.emit({ type: "tool_cancel", call_id });
      pending.clear();
      end();
    } catch {
      return false;
    }
    reacted = current = unheard = false;
    return true;
  }

  const wire: Wire = {
    open(opened) {
      channel = opened;
      channel.send({
        setup: {
          model: "models/" + session.model,
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: { prebuiltVoiceConfig: { voiceName } },
              ...(languageCode && { languageCode }),
            },
          },
          systemInstruction: { parts: [{ text: directions(session, false) }] },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          // Without these a session ends after 15 minutes, and with its
          // connection, which some models end after 10.
          contextWindowCompression: { slidingWindow: {} },
          sessionResumption: handle ? { handle } : {},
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
    read(event) {
      const { send, emit } = channel;
      // Not in the reference, which has the vendor close the socket instead.
      if (event.error && !ready) throw new SpeechError("refused");
      if (event.setupComplete) {
        connected = true;
        connections.settled();
        if (ready) return;
        ready = true;
        emit({ type: "ready" });
        send({
          realtimeInput: {
            text: "The call just connected. Give only a brief natural greeting in my likely language.",
          },
        });
        return;
      }
      if (!connected) return;
      if (event.goAway && !leaving) {
        leaving = true;
        const left = Number.parseFloat(text(record(event.goAway).timeLeft)) * 1000 || 0;
        later(Math.max(0, left - LEAVE_MS), () => {
          if (handle) connections.renew();
        });
      }
      const update = record(event.sessionResumptionUpdate);
      if (update.resumable === true && text(update.newHandle)) {
        handle = text(update.newHandle);
        // Nothing is lost now. Later the model may be speaking again.
        if (leaving && !pending.size && !waiting.size) return connections.renew();
      }
      const ids = record(event.toolCallCancellation).ids;
      if (Array.isArray(ids))
        for (const call_id of ids) {
          waiting.delete(call_id);
          cut.delete(call_id);
          if (pending.delete(call_id)) emit({ type: "tool_cancel", call_id });
        }
      const content = record(event.serverContent);
      if (content.interrupted) interrupted();
      const input = record(content.inputTranscription);
      const heard = text(input.text);
      const preview = text(record(content.interimInputTranscription).text);
      if (heard) {
        words += heard;
        whole = false;
        stop(quiet);
        quiet = later(SETTLE_MS, () => {
          whole = true;
          confirmWhole();
        });
      }
      if (words.length > 32000) throw new SpeechError("refused");
      if (preview) unheard = true;
      if (heard || preview) emit({ type: "user_hearing", final: words, nonfinal: preview });
      if (input.finished === true && words.trim()) confirm();

      const parts = record(content.modelTurn).parts;
      const transcript = text(record(content.outputTranscription).text);
      const requests = record(event.toolCall).functionCalls;
      if (Array.isArray(requests)) requests.forEach(ask);
      if (parts || transcript || waiting.size || content.turnComplete) reacted = true;
      confirmWhole();
      if (waiting.size) {
        if (current && !words && !unheard) release();
        else hold ??= later(HOLD_MS, expire);
      }
      if (Array.isArray(parts))
        for (const part of parts) {
          const blob = record(record(part).inlineData);
          const audio = text(blob.data);
          if (audio && text(blob.mimeType).startsWith("audio/pcm"))
            emit({ type: "agent_output_audio", output_index: start(), audio });
        }
      if (transcript) emit({ type: "agent_output_text", output_index: start(), text: transcript });
      if (content.turnComplete === true) {
        end();
        if (content.interactionStatus !== "IN_PROGRESS") current = false;
      }
      // What the person says after this is not what the model just answered.
      if ((content.turnComplete || content.generationComplete) && !words && !waiting.size)
        reacted = false;
    },
    write(frame, { send }) {
      if (frame.type === "audio") {
        if (!connected) return;
        return send({
          realtimeInput: {
            audio: {
              mimeType: "audio/pcm;rate=16000",
              data: Buffer.from(frame.pcm).toString("base64"),
            },
          },
        });
      }
      if (frame.type === "position") {
        if (frame.done) playing.delete(frame.output_index);
        return;
      }
      const id = frame.call_id;
      const name = pending.get(id);
      if (!name) return;
      pending.delete(id);
      answer(id, name, "result" in frame ? { result: frame.result } : { error: frame.error });
    },
    stop: ({ send }) => send({ realtimeInput: { audioStreamEnd: true } }),
    dispose() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
  const connections = new Connections(connect, {
    resume,
    // The same end for a wrong key, a missing model and a wrong request.
    async ended(code) {
      if (ready || (code !== 1007 && code !== 1008)) return;
      failure = await check().then(
        () => "refused",
        (error) => (error instanceof SpeechError ? error.code : "refused"),
      );
    },
  });
  return callSocket(
    connections as unknown as WebSocket,
    session,
    wire,
    (code) => failure ?? (code === 1007 ? "refused" : undefined),
  );
}
