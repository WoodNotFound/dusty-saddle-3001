import { createXai } from "@ai-sdk/xai";
import type { AthenaPluginApi, PluginProvider } from "@phi-ai/athena-plugin-sdk/athena-plugin";
import {
  PartialModelCatalogError,
  SpeechError,
  type ProviderModel,
} from "@phi-ai/athena-plugin-sdk/model-provider";

import { modelList, imageFetch } from "../../../shared/site-provider";
import { bearer } from "../../../shared/bearer";
import { checkKey } from "../../../shared/check-key";
import { publicCatalogs } from "../../../shared/public-catalogs";
import {
  createAiSdkProvider,
  PLACEHOLDER_KEY,
  type SdkContext,
} from "../../../shared/ai-sdk/provider";
import { describeModels } from "../../../shared/vendor-models";
import { available, callSocket } from "../../../shared/speech/call-socket";
import { realtime } from "../../../shared/speech/realtime";
import { directions, voiceKind } from "../../../shared/speech/live-model";
import { answered } from "../../../shared/speech/failures";
import { imageModels, unsupportedModels, VOICE_AGENT } from "./data/models";
import { SPEECH_MODELS } from "./data/speech";
import { createXaiSpeech, isWrongKey } from "./speech";

const supports = ["responses", "chat", "image"] as const;

export function createXaiProvider(api: AthenaPluginApi): PluginProvider {
  const catalogs = publicCatalogs(api);
  const sdk = (context: SdkContext, image = false) =>
    createXai({
      apiKey: PLACEHOLDER_KEY,
      baseURL: context.baseUrl,
      fetch: image ? imageFetch(context) : context.fetch(bearer),
    });

  async function vendorModels(
    context: SdkContext,
    { asked }: { asked: boolean },
  ): Promise<ProviderModel[]> {
    catalogs.warm(asked);
    const { entries } = await modelList(context.fetch(bearer)(`${context.baseUrl}/models`));
    return describeModels(
      entries.flatMap((item) => {
        if (typeof item.id !== "string") return [];
        if (unsupportedModels.has(item.id)) return [];
        return [
          {
            id: item.id,
            ...(imageModels.has(item.id) && { kinds: ["image" as const] }),
          },
        ];
      }),
      {
        catalogs,
        vendor: { modelsDev: "xai" },
        supports,
        imageApis: ["native"],
      },
    );
  }

  async function listModels(...asked: Parameters<typeof vendorModels>): Promise<ProviderModel[]> {
    try {
      return [...(await vendorModels(...asked)), ...SPEECH_MODELS];
    } catch (error) {
      if (error instanceof PartialModelCatalogError)
        throw new PartialModelCatalogError(
          [...error.models, ...SPEECH_MODELS],
          error.stale,
          error.lacks,
        );
      throw new PartialModelCatalogError([...SPEECH_MODELS]);
    }
  }

  const provider = createAiSdkProvider(api, {
    id: "xai",
    address: () => "https://api.grok.com/v1",
    language: (id, context) => sdk(context)(id),
    image: {
      model: (id, context) => sdk(context, true).image(id),
      settings: (request) => {
        const resolution =
          request.imageSize === "1K" || request.imageSize === "2K"
            ? request.imageSize.toLowerCase()
            : undefined;
        return {
          options: { xai: { resolution } },
          downgraded: [
            ...(request.imageSize && !resolution ? ["imageSize"] : []),
            ...(["quality", "background", "outputFormat"] as const).filter(
              (field) => request[field] !== undefined,
            ),
          ],
        };
      },
    },
    rules: {
      toolChoice: "any",
      structuredOutput: "schema",
      sampling: true,
      images: true,
      files: false,
      strictTools: false,
      providerOptions: { xai: { store: false } },
    },
    listModels,
    check: (context) =>
      checkKey(() => context.fetch(bearer)(`${context.baseUrl}/models`), {
        rejects: isWrongKey,
      }),
  });
  return {
    ...provider,
    ...createXaiSpeech(api),
    supports: [...provider.supports, "hearLive", "hearFile", "speak", "liveCall"],
    async liveCall(call) {
      const { account, model, signal } = call;
      if (model !== VOICE_AGENT) throw new SpeechError("unsupported");
      if (call.probe) {
        const response = await answered(
          api.fetch("https://api.grok.com/v1/models", { account, secret: bearer, signal }),
        );
        await response.body?.cancel();
        return available();
      }
      const url = "wss://api.grok.com/v1/realtime?model=" + encodeURIComponent(model);
      const Socket = await api.webSocket(url, { account, secret: bearer });
      const voice = {
        bright: "eve",
        soft: "ara",
        warm: "ara",
        calm: "sal",
        deep: "leo",
        lively: "rex",
      }[voiceKind(call.voice)];
      const terms = call.terms.filter((t) => t.length <= 50).slice(0, 100);
      signal.throwIfAborted();
      return callSocket(
        new Socket(url),
        call,
        realtime(call, {
          rate: 16000,
          truncate: true,
          opening: "item",
          settings: {
            voice,
            instructions: directions(call),
            reasoning: { effort: "none" },
            turn_detection: { type: "server_vad" },
            audio: {
              input: {
                format: { type: "audio/pcm", rate: 16000 },
                ...(terms.length > 0 && { transcription: { keyterms: terms } }),
              },
              output: { format: { type: "audio/pcm", rate: 24000 }, speed: call.speed },
            },
            tools: call.tools.map((tool) => ({ type: "function", ...tool })),
          },
        }),
      );
    },
  };
}
