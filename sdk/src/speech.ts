/**
 * What Athena asks of a plugin that hears or speaks, in Athena's own terms.
 * How the vendor is reached (its SDK, a socket, HTTP, a realtime model) is the
 * plugin's own business.
 *
 * Dictation, file transcription and synthesis each do one job. A live call
 * instead owns both audio directions for the lifetime of a single session.
 */

/** The work a provider can do, as in its `supports`: each a method of its name. */
export const SPEECH_JOBS = ["hearLive", "hearFile", "speak", "liveCall"] as const;
export type SpeechJob = (typeof SPEECH_JOBS)[number];

/** PCM16, mono, little endian: 16 kHz towards the plugin, 24 kHz back. */
export type Sound = ReadableStream<Uint8Array>;

export interface SpeechCall {
  model: string;
  instanceId?: string;
  /** Aborted too when what the call returned is no longer read. */
  signal: AbortSignal;
}

/**
 * Dictation needs a live transcript from a model with `partials` set to true.
 * A plugin that only accepts whole recordings implements `hearFile` instead.
 */
export interface HearLiveCall extends SpeechCall {
  /** One stretch of speech, of 20 s at most. Its end asks for the final text. */
  audio: Sound;
  /** Likeliest first, BCP 47. */
  languages: readonly string[];
  /** Names and terms, most important first. Take as many as fit. */
  words: readonly string[];
}

/**
 * `text` is always the whole text of the stretch so far, whatever the vendor
 * sends. `final` comes once and last.
 */
export type Heard = { type: "partial"; text: string } | { type: "final"; text: string };

/** A recording, which may be in memory alone. */
export interface RecordedFile {
  mimeType: string;
  bytes: number;
  seconds?: number;
  /** All of it, from the start each time, so that a request can be sent again. */
  read(): ReadableStream<Uint8Array>;
  /**
   * Only when it was a file on this computer already, for an SDK that wants
   * one. A plugin works without it, and never writes sound to a file itself.
   */
  path?: string;
}

/** Walkie-talkie, voice messages, and podcasts to be put into words. */
export interface HearFileCall extends SpeechCall {
  /** There is no public address for it. */
  file: RecordedFile;
  languages: readonly string[];
  words: readonly string[];
  /** Tell who spoke, and when. Only asked of a model that says it can. */
  speakers: boolean;
}

export interface HeardFile {
  text: string;
  language?: string;
  /** Times in seconds from the start. */
  segments?: ReadonlyArray<{
    start: number;
    end: number;
    text: string;
    speaker?: string;
  }>;
}

/** Reading aloud, calls and podcasts. */
export interface SpeakCall extends SpeechCall {
  /** One sentence or a few, to be said word for word. */
  text: string;
  /** The id of one of `voices`. Another is an error, never replaced. */
  voice: string;
  /** 1 is the voice's own. Only sent within the model's `speed`. */
  speed?: number;
  /** How to say it, in plain words. The plugin turns it into tags or styles. */
  direction?: string;
  languages: readonly string[];
}

/** Athena's six kinds of voice in a call. */
export const VOICE_KINDS = [
  "female-bright",
  "female-soft",
  "female-warm",
  "male-calm",
  "male-bright",
  "male-deep",
] as const;
export type VoiceKind = (typeof VOICE_KINDS)[number];

export interface VoicesCall extends SpeechCall {
  /** What the voice is for: the answer has only voices that `model` takes for it. */
  job: "speak" | "liveCall";
}

export interface Voice {
  id: string;
  name: string;
  gender?: "female" | "male";
  languages?: readonly string[];
  /** BCP 47, such as `en-GB`. */
  accent?: string;
  /** The https address of a recording. */
  sample?: string;
  /**
   * The kinds it is the vendor's nearest voice for. Athena starts with such a
   * one until the person has picked. More than one voice may have a kind: the
   * first that speaks the person's language is taken.
   */
  kinds?: readonly VoiceKind[];
}

/**
 * What a model can do. Left out means unknown, and what is unknown is not
 * offered to a person as if it were there.
 */
export interface SpeechAbilities {
  /** A single model that hears and responds with audio while it listens. */
  liveCall?: { duplex: true; tools?: boolean; languages?: readonly string[] };
  hearLive?: {
    /**
     * False: a text comes only when the stretch is over. Such a model is not
     * offered for dictation.
     */
    partials: boolean;
    languages?: readonly string[];
    mixedLanguages?: boolean;
    /** How many words it takes; 0 for none. */
    words?: number;
  };
  hearFile?: {
    maxBytes?: number;
    maxSeconds?: number;
    /** The longest recording it can tell speakers apart in; 0 for never. */
    speakersUpToSeconds?: number;
    languages?: readonly string[];
    words?: number;
  };
  speak?: {
    /** Sound begins before all of it is made. */
    streams: boolean;
    speed?: { min: number; max: number };
    direction?: boolean;
    languages?: readonly string[];
  };
}

/**
 * The methods, for whoever is said to ask: a plugin gets the `account`. A
 * provider has those of its `supports`, and `voices` with `speak` or `liveCall`.
 * What goes wrong is a `SpeechError`.
 */
export interface SpeechMethods<Caller> {
  liveCall?(call: LiveCall & Caller): Promise<ReadableStream<LiveEvent>>;
  hearLive?(call: HearLiveCall & Caller): Promise<ReadableStream<Heard>>;
  hearFile?(call: HearFileCall & Caller): Promise<HeardFile>;
  speak?(call: SpeakCall & Caller): Promise<Sound>;
  voices?(call: VoicesCall & Caller): Promise<readonly Voice[]>;
}

/** The host owns tool definitions and execution. The provider can only
 * request one of the supplied tools. No model receives a host credential. */
export interface LiveTool {
  name: string;
  description: string;
  parameters: Readonly<Record<string, unknown>>;
}

/** A probe checks access to the chosen model without opening the microphone,
 * transmitting chat history, or starting a paid interaction. Emit ready once. */
export type LiveCall = SpeechCall &
  (
    | { probe: true }
    | {
        probe: false;
        input: ReadableStream<LiveInput>;
        instructions: string;
        tools: readonly LiveTool[];
        languages: readonly string[];
        terms: readonly string[];
        /** The id of one of `voices` for `liveCall`. Another is an error, never replaced. */
        voice: string;
        speed: number;
        maxDurationMs: number;
        context: {
          assistant?: string;
          user?: string;
          timezone?: string;
          tasks?: string;
          history?: readonly { role: "user" | "assistant"; text: string }[];
        };
      }
  );

/** Input and output use PCM16 mono. The host sends raw 16 kHz frames and
 * reports actual playout in seconds, including the final point of a cut-in. */
export type LiveInput =
  | { type: "audio"; pcm: Uint8Array }
  | { type: "position"; output_index: number; played_s: number; done: boolean }
  | ({ type: "tool_result"; call_id: string } & ({ result: string } | { error: string }))
  | { type: "stop" };

/** Start each reply with an increasing index. Output audio is base64 24 kHz.
 * After cancellation only a confirmed heard prefix can enter chat history.
 * Only confirmed user_input can supply the text for an Athena task. */
export type LiveEvent =
  | { type: "ready" }
  | { type: "user_hearing"; final: string; nonfinal: string }
  | { type: "user_input"; text: string }
  | { type: "tool_call"; call_id: string; name: string; arguments: string }
  | { type: "tool_cancel"; call_id: string }
  | {
      type: "agent_output_start" | "agent_output_end" | "agent_output_cancel";
      output_index: number;
    }
  | {
      type: "agent_output_text" | "agent_output_text_end" | "agent_output_heard";
      output_index: number;
      text: string;
    }
  | { type: "agent_output_audio"; output_index: number; audio: string };

export const SPEECH_ERRORS = [
  "key_rejected",
  /** The account has no more to spend, or has asked too often. */
  "quota",
  /** No answer, or a broken connection: worth another try. */
  "unreachable",
  /** The model cannot do this: the voice, language, length or file type. */
  "unsupported",
  /** The vendor refused for another reason. */
  "refused",
] as const;

/** Athena knows it by its `code`, as it has a class of its own. */
export class SpeechError extends Error {
  readonly code: (typeof SPEECH_ERRORS)[number];
  /** The vendor's own words, for the log. */
  readonly detail?: string;
  constructor(code: SpeechError["code"], detail?: string) {
    super(code);
    this.name = "SpeechError";
    this.code = code;
    if (detail) this.detail = detail;
  }
}

/** Whether a provider has the methods that go with its `supports`. */
export function speechMatches(
  provider: SpeechMethods<never> & { supports: readonly string[] },
): boolean {
  return (
    SPEECH_JOBS.every(
      (job) => provider.supports.includes(job) === (typeof provider[job] === "function"),
    ) &&
    (typeof provider.voices === "function" ||
      !(provider.supports.includes("speak") || provider.supports.includes("liveCall")))
  );
}
