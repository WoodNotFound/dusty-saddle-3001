import { SpeechError, type LiveEvent } from "@phi-ai/athena-plugin-sdk/model-provider";
import { record } from "../../../shared/record";
import {
  callSocket,
  type Channel,
  type Session,
  type Wire,
} from "../../../shared/speech/call-socket";
import type { SpeechFailure } from "../../../shared/speech/failures";
import { directions } from "../../../shared/speech/live-model";
import { Connections } from "./connections";
import { callLanguage, NO_ACCENT_MODELS } from "./data/speech";

const text = (value: unknown) => (typeof value === "string" ? value : "");

/** What a person says is whole when nothing more was written for this long
 * after the model began to answer it. */
const SETTLE_MS = 400;
/** Words the model does not answer, as it had already done so or stays silent,
 * are confirmed after this long without another. */
const LATE_MS = 4000;
/** The longest a request of the model is held for the words it answers. */
const HOLD_MS = 1000;
/** Kept of the time the vendor leaves before it ends a connection. */
const LEAVE_MS = 5000;

/** The vendor's ids of the voices a person made begin so. */
export const isReplicated = (voice: string) => voice.startsWith("voice_");

type Request = "open" | "paused" | "held" | "done";

/**
 * https://aistudio.google.com/api-reference/live
 * `check` asks the vendor something that needs only the key and the model.
 * `accent` is that of the voice, if it has one of its own.
 */
export function geminiCall(
  connect: () => WebSocket,
  session: Session,
  check: () => Promise<void>,
  accent?: string,
) {
  const { voice } = session;
  const voiceConfig = isReplicated(voice)
    ? { voice }
    : { prebuiltVoiceConfig: { voiceName: voice } };
  // Without it the voice speaks American English, whatever is asked in words.
  const languageCode = NO_ACCENT_MODELS.includes(session.model)
    ? undefined
    : callLanguage([...(accent ? [accent] : []), ...session.languages]);
  const playing = new Set<number>();
  /** With the host, by id, and what `said` was then. */
  const pending = new Map<string, { name: string; said: number }>();
  /** Not yet with the host: the words they answer are not whole. */
  const waiting = new Map<string, Extract<LiveEvent, { type: "tool_call" }>>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let channel: Channel;
  let index = 0;
  let output: number | undefined;
  let ready = false;
  /** This connection is set up. */
  let connected = false;
  let handle = "";
  /** The handle has all that was said, asked and answered so far. */
  let covered = false;
  let leaving: ReturnType<typeof setTimeout> | undefined;
  let failure: SpeechFailure | undefined;

  let words = "";
  /** The vendor's guess at words that are still to come. */
  let guess = "";
  /** Nothing was added to `words` for `SETTLE_MS`. */
  let whole = false;
  /** Whether a tool call without words of its own is for the latest confirmed
   * ones. Open: yes, in the turn that answers them. Paused: that turn is over,
   * but the vendor says more is to come. Held: a result was given for them, or
   * nothing has answered them. In both, if no other words come in time. */
  let latest: Request = "done";
  /** What becomes of `latest` with `words`, once the model answers them: then
   * the person has ended. */
  let reaction: Request | undefined;
  /** Goes up whenever the person speaks. */
  let said = 0;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  let late: ReturnType<typeof setTimeout> | undefined;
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
    stop(late);
    channel.emit({ type: "user_input", text: words.trim() });
    words = guess = "";
    whole = false;
    said++;
    latest = reaction ?? "held";
    reaction = undefined;
    release();
  }
  function confirmWhole() {
    if (whole && reaction && words) confirm();
  }
  function hear(text: string, preview: string) {
    // A full stop may come alone, after its sentence was confirmed.
    if (words || /[\p{L}\p{N}]/u.test(text)) words += text;
    if (words.length > 32000) throw new SpeechError("refused");
    guess = preview;
    if (preview) spoke();
    whole = covered = false;
    stop(quiet);
    stop(late);
    if (words) {
      quiet = later(SETTLE_MS, () => {
        whole = true;
        confirmWhole();
      });
      late = later(LATE_MS, confirm);
    }
    channel.emit({ type: "user_hearing", final: words, nonfinal: preview });
  }
  function spoke() {
    said++;
    latest = "done";
  }
  function release() {
    stop(hold);
    hold = undefined;
    for (const request of waiting.values()) {
      pending.set(request.call_id, { name: request.name, said });
      channel.emit(request);
    }
    waiting.clear();
  }
  function refuse(error: string) {
    stop(hold);
    hold = undefined;
    for (const { call_id, name } of waiting.values()) answer(call_id, name, { error });
    waiting.clear();
  }
  function expire() {
    if (words) confirm();
    else if (latest !== "done") release();
    else refuse("The request was not heard. Ask the caller to repeat it.");
  }
  function interrupted() {
    for (const output_index of playing) {
      channel.emit({ type: "agent_output_cancel", output_index });
      channel.emit({ type: "agent_output_heard", output_index, text: "" });
    }
    playing.clear();
    output = undefined;
    reaction = undefined;
    spoke();
    refuse("Not done: the caller spoke again.");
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

  /** Before the vendor ends the connection, and when nothing is lost by it. */
  function leave() {
    const busy = playing.size || pending.size || waiting.size || words || guess;
    if (leaving && covered && !busy) connections.renew();
  }
  /** The vendor does not say that a handle carries open requests, only that
   * resuming during one loses data. So they end with their connection. What the
   * person has said so far waits for the rest of it. */
  function resume() {
    connected = false;
    stop(leaving);
    leaving = undefined;
    if (!ready || !handle) return false;
    stop(hold);
    hold = undefined;
    waiting.clear();
    try {
      for (const call_id of pending.keys()) channel.emit({ type: "tool_cancel", call_id });
      pending.clear();
      end();
    } catch {
      return false;
    }
    reaction = undefined;
    latest = "done";
    guess = "";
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
              voiceConfig,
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
          ...(session.tools.length > 0 && {
            tools: [
              {
                functionDeclarations: session.tools.map(({ name, description, parameters }) => ({
                  name,
                  description,
                  parametersJsonSchema: parameters,
                })),
              },
            ],
          }),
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
        const left = Number.parseFloat(text(record(event.goAway).timeLeft)) * 1000 || 0;
        leaving = later(Math.max(0, left - LEAVE_MS), () => {
          if (handle) connections.renew();
        });
        return leave();
      }
      if (event.sessionResumptionUpdate) {
        const { resumable, newHandle } = record(event.sessionResumptionUpdate);
        covered = resumable === true && text(newHandle) !== "";
        if (covered) handle = text(newHandle);
        return leave();
      }
      const ids = record(event.toolCallCancellation).ids;
      if (Array.isArray(ids))
        for (const call_id of ids) {
          waiting.delete(call_id);
          if (pending.delete(call_id)) emit({ type: "tool_cancel", call_id });
        }
      const content = record(event.serverContent);
      if (content.interrupted) interrupted();
      const heard = text(record(content.inputTranscription).text);
      const preview = text(record(content.interimInputTranscription).text);
      if (heard || preview) hear(heard, preview);

      const parts = record(content.modelTurn).parts;
      const transcript = text(record(content.outputTranscription).text);
      const requests = record(event.toolCall).functionCalls;
      if (Array.isArray(requests)) requests.forEach(ask);
      if (parts || transcript || requests) covered = false;
      // What more it says in a turn that has its words is no answer to others.
      if (waiting.size || ((parts || transcript) && latest !== "open")) reaction = "open";
      confirmWhole();
      if (waiting.size) {
        if (latest === "open" && !words) release();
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
      // Neither is an answer to words by itself: it may close a reply that the
      // person cut, or one from before they spoke.
      if (content.turnComplete || content.generationComplete) {
        if (!words && !waiting.size) reaction = undefined;
      }
      if (content.turnComplete) {
        end();
        const next = content.interactionStatus === "IN_PROGRESS" ? "paused" : "done";
        if (reaction === "open" || reaction === "paused") reaction = next;
        if (latest === "open" || latest === "paused") latest = next;
      }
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
        return leave();
      }
      const id = frame.call_id;
      const call = pending.get(id);
      if (!call) return;
      pending.delete(id);
      covered = false;
      if (call.said === said) latest = "held";
      answer(id, call.name, "result" in frame ? { result: frame.result } : { error: frame.error });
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
