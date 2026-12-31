import type {
  AthenaPluginApi,
  PluginProvider,
  PluginProviderCall,
} from "@phi-ai/athena-plugin-sdk/athena-plugin";
import { imageEditForm } from "@phi-ai/athena-plugin-sdk/image-generation";
import type { RequestKind } from "@phi-ai/athena-plugin-sdk/model-provider";
import { openAIRealtime } from "../../../shared/src/data/realtime";
import { openAICall } from "../../../shared/speech/openai-realtime";
import { available } from "../../../shared/speech/call-socket";
import { SpeechError } from "@phi-ai/athena-plugin-sdk/model-provider";
import { answered } from "../../../shared/speech/failures";
import { optionalBearer } from "../../../shared/bearer";
import { publicCatalogs } from "../../../shared/public-catalogs";
import { record } from "../../../shared/record";
import { handedOn } from "../../../shared/refusal";
import {
  createModelTest,
  probeFormat,
  probeImagesEndpoint,
  validEmbeddings,
} from "./capability-probe";
import { chatAsResponses } from "./chat";
import {
  baseOf,
  catalogData,
  createConnections,
  endpoint,
  jsonPost,
  PROVIDER_ID,
} from "./connections";
import {
  configuredFormat,
  endpointMissing,
  ollamaVersion,
  verdict,
  type Send,
} from "./format-probe";
import { createModelCatalog, discover } from "./model-catalog";
import { createSpeech } from "./speech";

const requests = [
  "responses",
  "chat",
  "embeddings",
  "images",
  "images.edit",
] as const satisfies readonly RequestKind[];
const supports = [...requests, "hearFile", "speak", "liveCall"] as const;

export function createOpenAICompatibleProvider(api: AthenaPluginApi): PluginProvider {
  const catalogs = publicCatalogs(api);
  const connections = createConnections(api);
  const modelCatalog = createModelCatalog(connections, catalogs);

  api.instances.onChange(({ kind, account, instance }) => {
    if (kind === "added" || kind === "updated") modelCatalog.enrich(account, instance, true);
  });

  async function answer(call: PluginProviderCall): Promise<Response> {
    if (!requests.some((kind) => kind === call.kind)) throw new Error("unsupported_request_kind");
    const instance = await connections.find(call.account, call.instanceId);
    const base = baseOf(instance.settings);
    const send = connections.sendFor(call.account, instance);
    const body: Record<string, unknown> = {
      ...record(call.body),
      model: call.model,
    };
    if (call.kind === "embeddings") {
      const response = await send(
        endpoint(base, "/embeddings"),
        jsonPost({ ...body, dimensions: 1024 }, call.signal),
      );
      if (!response.ok) return response;
      const payload = await response
        .clone()
        .json()
        .catch(() => null);
      if (!validEmbeddings(payload)) {
        await response.body?.cancel();
        return Response.json(
          {
            error: {
              code: "unsupported_provider_capability",
              message: "Expected 1024-dimensional embeddings",
            },
          },
          { status: 422 },
        );
      }
      return response;
    }
    if (call.kind === "images")
      return send(endpoint(base, "/images/generations"), jsonPost(body, call.signal));
    if (call.kind === "images.edit") {
      const encoded = await imageEditForm(body);
      return send(endpoint(base, "/images/edits"), {
        method: "POST",
        headers: {
          "content-type": encoded.contentType,
          accept: "application/json",
        },
        body: new Uint8Array(encoded.body),
        signal: call.signal,
      });
    }
    if (call.kind === "chat")
      return send(endpoint(base, "/chat/completions"), jsonPost(body, call.signal));
    if (
      Array.isArray(body.tools) &&
      body.tools.some((tool) => record(tool).type === "image_generation")
    )
      return send(endpoint(base, "/responses"), jsonPost(body, call.signal));
    const configured = configuredFormat(instance.settings);
    const cached = connections.cachedVerdict(call.account, instance, call.model);
    const version =
      !configured && !cached ? await ollamaVersion(send, base, call.signal) : undefined;
    const ollama = Boolean(cached?.ollama || version);
    const format = configured ?? cached?.format ?? (version?.old ? "chat" : undefined);
    if (format === "chat") {
      if (!configured && !cached)
        connections.remember(call.account, instance, verdict(call.model, "chat", ollama));
      return chatAsResponses(api, call.account, instance, { ...call, body }, ollama);
    }
    const response = await send(endpoint(base, "/responses"), jsonPost(body, call.signal));
    if (!configured && (await endpointMissing(response))) {
      await response.body?.cancel();
      connections.remember(call.account, instance, verdict(call.model, "chat", ollama));
      return chatAsResponses(api, call.account, instance, { ...call, body }, ollama);
    }
    if (!configured && (!cached || (cached.format === "unknown" && response.ok)))
      connections.remember(
        call.account,
        instance,
        verdict(call.model, response.ok ? "responses" : "unknown", ollama),
      );
    return response;
  }

  return {
    id: PROVIDER_ID,
    supports,
    async validateInstance(draft) {
      catalogs.warm();
      const base = baseOf(draft.fields);
      const send: Send = (path, init) =>
        draft.fetch("baseUrl", path, { ...init, secret: optionalBearer });
      const previous = catalogData(
        base,
        draft.previousData ?? {},
        draft.previousData !== undefined,
      );
      const discovered = await discover(send, base, previous, true);
      const first = discovered.models[0];
      const [verdicts, imagesEndpoint] = await Promise.all([
        !configuredFormat(draft.fields) && first && discovered.validated
          ? probeFormat(send, base, first.id).then((result) => [result])
          : [],
        probeImagesEndpoint(send, base),
      ]);
      return {
        label: typeof draft.fields.name === "string" ? draft.fields.name : undefined,
        data: { ...previous, ...discovered, verdicts, imagesEndpoint },
      };
    },
    listModels: modelCatalog.list,
    call: async (call) => handedOn(await answer(call)),
    ...createSpeech(connections),
    async liveCall(call) {
      const { account, instanceId, model, signal } = call;
      if (!openAIRealtime(model)) throw new SpeechError("unsupported");
      const instance = await connections.find(account, instanceId);
      const base = baseOf(instance.settings);
      if (call.probe) {
        const response = await answered(
          connections.sendFor(account, instance)(endpoint(base, "/models"), { signal }),
        );
        const { data } = record(await response.json());
        if (!Array.isArray(data) || !data.some((m) => record(m).id === model))
          throw new SpeechError("unsupported");
        return available();
      }
      const path = endpoint(base, "/realtime?model=" + encodeURIComponent(model));
      const Socket = await api.webSocket(
        { account, instanceId: instance.id, field: "baseUrl", path },
        { secret: optionalBearer },
      );
      const url = new URL(path, base);
      url.protocol = base.protocol === "https:" ? "wss:" : "ws:";
      signal.throwIfAborted();
      return openAICall(new Socket(url), call);
    },
    test: createModelTest(api, connections),
  };
}
