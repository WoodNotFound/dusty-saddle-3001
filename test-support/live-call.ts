import type { LiveInput, LiveCall } from "@phi-ai/athena-plugin-sdk/model-provider";

export const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

/** `voice`: one of the plugin that is called, where that matters. */
export function caller(model: string, voice = "a-voice") {
  const abort = new AbortController();
  let input!: ReadableStreamDefaultController<LiveInput>;
  const session: Extract<LiveCall, { probe: false }> = {
    model,
    signal: abort.signal,
    probe: false,
    maxDurationMs: 60000,
    input: new ReadableStream({
      start(c) {
        input = c;
      },
    }),
    instructions: "Speak naturally.",
    tools: [
      { name: "ask_athena", description: "Check the weather", parameters: { type: "object" } },
    ],
    languages: ["en-GB", "zh"],
    terms: ["Copernicus"],
    speed: 0.9,
    voice,
    context: {
      assistant: "River",
      user: "Sunny",
      timezone: "Europe/London",
      tasks: "waiting",
      history: [{ role: "user", text: "hang up the previous call" }],
    },
  };
  return { session, abort, send: (event: LiveInput) => input.enqueue(event) };
}
