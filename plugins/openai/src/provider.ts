import type { AthenaPluginApi, PluginProvider } from "@phi-ai/athena-plugin-sdk/athena-plugin";
import { PartialModelCatalogError } from "@phi-ai/athena-plugin-sdk/model-provider";
import { openAIRealtime } from "../../../shared/src/data/realtime";
import { CALL_VOICES, FAILURES, openAICall } from "../../../shared/speech/openai-realtime";
import { available } from "../../../shared/speech/call-socket";
import { liveModel } from "../../../shared/speech/live-model";
import { SpeechError } from "@phi-ai/athena-plugin-sdk/model-provider";
import { bearer } from "../../../shared/bearer";
import { checkModelsKey, nativeCall, nativeKinds } from "../../../shared/openai-native";
import { publicCatalogs } from "../../../shared/public-catalogs";
import { record } from "../../../shared/record";
import { openAIModelFacts } from "../../../shared/src/data/openai-models";
import { answered } from "../../../shared/speech/failures";
import { hearOverSocket } from "../../../shared/speech/live-socket";
import { describeModels } from "../../../shared/vendor-models";
import { SPEECH_MODELS } from "./data/models";
import { heardIn, liveSession, liveWire, recordingForm } from "./hear";
import { to24kHz } from "./resample";

const base = "https://api.openai.com/v1";
const live = "wss://api.openai.com/v1/realtime?intent=transcription";

export function createOpenAIProvider(api: AthenaPluginApi): PluginProvider {
  const catalogs = publicCatalogs(api);
  return {
    id: "openai",
    supports: [...nativeKinds, "hearLive", "hearFile", "liveCall"],
    validateSettings: ({ fetch }, account) =>
      checkModelsKey(() => fetch(base + "/models", { account, secret: bearer })),
    async listModels(account, options) {
      catalogs.warm(options?.asked);
      const response = await api.fetch(base + "/models", {
        account,
        secret: bearer,
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new PartialModelCatalogError([]);
      }
      const data = record(await response.json()).data;
      if (!Array.isArray(data)) throw new PartialModelCatalogError([]);
      const ids = [
        ...new Set(
          data.flatMap((entry) => {
            const id = record(entry).id;
            return typeof id === "string" && id.trim() ? [id] : [];
          }),
        ),
      ];
      const speech = [
        ...SPEECH_MODELS.filter(({ id }) => ids.includes(id)),
        ...ids.filter(openAIRealtime).map((id) => liveModel(id)),
      ];
      const others = ids.filter((id) => !speech.some((one) => one.id === id));
      try {
        const described = await describeModels(others.map(openAIModelFacts), {
          catalogs,
          vendor: { modelsDev: "openai", openRouter: "openai" },
          supports: nativeKinds,
          imageApis: ["images"],
        });
        return [...described, ...speech];
      } catch (error) {
        if (!(error instanceof PartialModelCatalogError)) throw error;
        throw new PartialModelCatalogError([...error.models, ...speech], error.stale, error.lacks);
      }
    },

    async liveCall(call) {
      const { account, signal, model } = call;
      if (!openAIRealtime(model)) throw new SpeechError("unsupported");
      if (call.probe) {
        const response = await answered(
          api.fetch(base + "/models", { account, secret: bearer, signal }),
          FAILURES,
        );
        const { data } = record(await response.json());
        if (!Array.isArray(data) || !data.some((m) => record(m).id === model))
          throw new SpeechError("unsupported");
        return available();
      }
      const url = "wss://api.openai.com/v1/realtime?model=" + encodeURIComponent(model);
      const Socket = await api.webSocket(url, { account, secret: bearer });
      signal.throwIfAborted();
      return openAICall(new Socket(url), call);
    },

    // It does not read aloud, which is what a call without `job` asks about.
    voices: async ({ job }) => (job === "liveCall" ? CALL_VOICES : []),

    async hearLive(call) {
      const { account, audio, model, signal } = call;
      const Socket = await api.webSocket(live, { account, secret: bearer });
      return hearOverSocket(
        new Socket(live),
        {
          audio: audio.pipeThrough(to24kHz()),
          signal,
          hello: liveSession(model, call),
        },
        liveWire(),
      );
    },

    async hearFile(call) {
      const { account, signal } = call;
      const response = await answered(
        api.fetch(base + "/audio/transcriptions", {
          account,
          secret: bearer,
          method: "POST",
          body: await recordingForm(call),
          signal,
        }),
        FAILURES,
      );
      return heardIn(await response.json());
    },

    call: nativeCall(api, (_account, path) => base + path, bearer, nativeKinds),
  };
}
