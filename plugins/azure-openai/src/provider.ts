import {
  PluginSettingsError,
  type AthenaPluginApi,
  type PluginAccount,
  type PluginProvider,
} from "@phi-ai/athena-plugin-sdk/athena-plugin";
import {
  PartialModelCatalogError,
  type ProviderModel,
} from "@phi-ai/athena-plugin-sdk/model-provider";
import { openAIRealtime, AZURE_TRANSCRIPT } from "../../../shared/src/data/realtime";
import { CALL_VOICES, keywords, openAICall } from "../../../shared/speech/openai-realtime";
import { available } from "../../../shared/speech/call-socket";
import { liveModel } from "../../../shared/speech/live-model";
import { SpeechError } from "@phi-ai/athena-plugin-sdk/model-provider";
import { answered } from "../../../shared/speech/failures";
import { azureKey, checkModelsKey, nativeCall, nativeKinds } from "../../../shared/openai-native";
import { publicCatalogs } from "../../../shared/public-catalogs";
import { openAIModelFacts } from "../../../shared/src/data/openai-models";
import { describeModels } from "../../../shared/vendor-models";

function requireHttps(endpoint: unknown): void {
  const url = typeof endpoint === "string" ? URL.parse(endpoint) : null;
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !["", "/openai/v1"].includes(url.pathname.replace(/\/+$/, ""))
  )
    throw new PluginSettingsError(
      "vendor_refused",
      "Enter an HTTPS Azure resource endpoint, optionally ending in /openai/v1.",
    );
}

function target(account: PluginAccount, path: string) {
  // An absolute path is relative to the configured origin, so the resource
  // address works with either form of the endpoint.
  return { account, field: "endpoint", path: "/openai/v1" + path };
}

/** Whisper keeps the end of a longer hint, where the least important are. */
const HINT_LENGTH = 200;

/** Whisper takes one language, and hears the others worse for it; names only
 * as a list in the text before.
 * https://learn.microsoft.com/azure/foundry/reference/rest/realtime-create-realtime-client-secret */
function whisper(languages: readonly string[], names: readonly string[]) {
  const language = languages.length === 1 ? new Intl.Locale(languages[0]!).language : "";
  let prompt = "";
  for (const name of keywords(names)) {
    const longer = prompt ? `${prompt}, ${name}` : name;
    if (longer.length > HINT_LENGTH) break;
    prompt = longer;
  }
  return {
    model: AZURE_TRANSCRIPT,
    // Its codes have two letters.
    ...(language.length === 2 && { language }),
    ...(prompt && { prompt }),
  };
}

function deployments(value: unknown): Map<string, string | undefined> {
  const result = new Map<string, string | undefined>();
  if (typeof value !== "string") return result;
  for (const entry of value.split(/[,\n]/)) {
    const [name, model] = entry.split("=", 2).map((part) => part.trim());
    if (name) result.set(name, model || undefined);
  }
  return result;
}

export function createAzureOpenAIProvider(api: AthenaPluginApi): PluginProvider {
  const catalogs = publicCatalogs(api);
  const call = nativeCall(api, target, azureKey, nativeKinds);
  return {
    id: "azure-openai",
    supports: [...nativeKinds, "liveCall"],
    async validateSettings({ fetch, settings }, account) {
      requireHttps(settings.endpoint);
      await checkModelsKey(() => fetch(target(account, "/models"), { secret: azureKey }));
    },
    async listModels(account, options) {
      catalogs.warm(options?.asked);
      const settings = await account.settings.get();
      const entries = deployments(settings.deployments);
      const ids = [
        ...new Set([...entries.values()].filter((name): name is string => name !== undefined)),
      ];
      function mapDeployments(models: ProviderModel[]): ProviderModel[] {
        const byId = new Map(models.map((model) => [model.id, model]));
        return [...entries].map(([id, modelName]) => {
          if (modelName && openAIRealtime(modelName)) return liveModel(id);
          const model = modelName && byId.get(modelName);
          return model
            ? { ...model, id }
            : // An unmapped deployment is only offered for conversation.
              {
                id,
                kinds: ["responses", "chat"],
                capabilities: { vision: false },
              };
        });
      }
      try {
        const models = await describeModels(ids.map(openAIModelFacts), {
          catalogs,
          vendor: { modelsDev: "openai", openRouter: "openai" },
          supports: nativeKinds,
          imageApis: ["images"],
        });
        return mapDeployments(models);
      } catch (error) {
        if (error instanceof PartialModelCatalogError)
          throw new PartialModelCatalogError(
            mapDeployments(error.models),
            error.stale,
            error.lacks,
          );
        throw error;
      }
    },
    // https://learn.microsoft.com/azure/foundry/openai/how-to/realtime-audio-websockets
    async liveCall(call) {
      const { model, account, signal } = call;
      const settings = await account.settings.get();
      requireHttps(settings.endpoint);
      if (!openAIRealtime(deployments(settings.deployments).get(model) ?? ""))
        throw new SpeechError("unsupported");
      if (call.probe) {
        // It shows the key alone: the resource lists the models it could
        // deploy, and tells of a deployment only when asked to run it.
        const response = await answered(
          api.fetch(target(account, "/models"), { secret: azureKey, signal }),
        );
        await response.body?.cancel();
        return available();
      }
      const path = "/realtime?model=" + encodeURIComponent(model);
      const Socket = await api.webSocket(target(account, path), { secret: azureKey });
      signal.throwIfAborted();
      return openAICall(
        new Socket("wss://" + new URL(String(settings.endpoint)).host + "/openai/v1" + path),
        call,
        whisper(call.languages, call.terms),
      );
    },
    // It does not read aloud, which is what a call without `job` asks about.
    voices: async ({ job }) => (job === "liveCall" ? CALL_VOICES : []),
    async call(request) {
      requireHttps((await request.account.settings.get()).endpoint);
      return call(request);
    },
  };
}
