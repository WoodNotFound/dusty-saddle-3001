import {
  SpeechError,
  type LiveCall,
  type LiveInput,
  type LiveEvent,
} from "@phi-ai/athena-plugin-sdk/model-provider";
import { record } from "../record";
import { failureOf, type SpeechFailure } from "./failures";

export type Session = Extract<LiveCall, { probe: false }>;
export interface Channel {
  send(message: object | Uint8Array): void;
  emit(event: LiveEvent): void;
  fail(error: SpeechError): void;
}
export interface Wire {
  open?(channel: Channel): void;
  read(message: Record<string, unknown>, channel: Channel): void;
  write(frame: Exclude<LiveInput, { type: "stop" }>, channel: Channel): void;
  stop?(channel: Channel): void;
  dispose?(): void;
}

export function available() {
  return new ReadableStream<LiveEvent>({
    start(c) {
      c.enqueue({ type: "ready" });
      c.close();
    },
  });
}

/** One socket and one reader per call. Never replay old microphone frames
 * after congestion, since that can repeat a request the user cancelled.
 * `closed` says what a close by the vendor means, where its code or reason
 * tells. The reason may repeat what was said, so it goes no further. */
export function callSocket(
  socket: WebSocket,
  session: Session,
  wire: Wire,
  closed?: (code: number, reason: string) => SpeechFailure | undefined,
) {
  const { signal, input } = session;
  const microphone = input.getReader();
  socket.binaryType = "arraybuffer";
  let done = false;
  let ready = false;
  let out: ReadableStreamDefaultController<LiveEvent>;
  const deadline = setTimeout(() => fail(new SpeechError("unreachable")), 12000);
  function finish(graceful: boolean) {
    if (done) return;
    done = true;
    clearTimeout(deadline);
    signal.removeEventListener("abort", abort);
    void microphone.cancel().catch(() => {});
    if (graceful && socket.readyState === 1) {
      try {
        wire.stop?.(channel);
      } catch {
        /* the socket may already be gone */
      }
    }
    try {
      socket.close();
    } finally {
      wire.dispose?.();
    }
  }
  function abort() {
    if (done) return;
    finish(true);
    out.close();
  }
  function fail(error: unknown) {
    if (done) return;
    finish(false);
    out.error(error instanceof SpeechError ? error : new SpeechError("refused"));
  }
  const channel: Channel = {
    send(message) {
      if (socket.readyState !== 1 || socket.bufferedAmount > 256 * 1024)
        throw new SpeechError("unreachable");
      socket.send(message instanceof Uint8Array ? message : JSON.stringify(message));
    },
    emit(event) {
      if (done) return;
      if (event.type === "ready") {
        if (ready) return;
        clearTimeout(deadline);
        ready = true;
        void pump().catch(fail);
      }
      if (!ready || (out.desiredSize ?? 0) <= 0) throw new SpeechError("unreachable");
      out.enqueue(event);
    },
    fail,
  };
  async function pump() {
    while (!done) {
      const item = await microphone.read();
      if (done) return;
      if (item.done || item.value.type === "stop") return abort();
      wire.write(item.value, channel);
    }
  }

  return new ReadableStream<LiveEvent>(
    {
      start(controller) {
        out = controller;
        socket.addEventListener("open", () => {
          if (!done)
            try {
              wire.open?.(channel);
            } catch (error) {
              fail(error);
            }
        });
        socket.addEventListener("message", ({ data }) => {
          if (done) return;
          try {
            const text = typeof data === "string" ? data : new TextDecoder().decode(data);
            if (text.length > 1024 * 1024) throw new SpeechError("refused");
            wire.read(record(JSON.parse(text)), channel);
          } catch (error) {
            fail(error);
          }
        });
        socket.addEventListener("error", (event) => {
          const status = Number(
            /Unexpected server response: (\d{3})/.exec(
              String("message" in event ? event.message : ""),
            )?.[1],
          );
          fail(new SpeechError(status ? failureOf(status) : "unreachable"));
        });
        socket.addEventListener("close", ({ code, reason }) =>
          fail(new SpeechError(closed?.(code, reason) ?? "unreachable")),
        );
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      },
      cancel() {
        finish(true);
      },
    },
    { highWaterMark: 128 },
  );
}
