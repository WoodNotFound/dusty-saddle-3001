import type {
  AthenaPluginApi,
  PluginProvider,
  PluginAccount,
} from "@phi-ai/athena-plugin-sdk/athena-plugin";
import { SpeechError, type ProviderModel } from "@phi-ai/athena-plugin-sdk/model-provider";
import { bearer } from "../../../shared/bearer";
import { checkKey } from "../../../shared/check-key";
import { record } from "../../../shared/record";
import { available, callSocket } from "../../../shared/speech/call-socket";
import { liveModel } from "../../../shared/speech/live-model";
import { answered } from "../../../shared/speech/failures";
import { OMNIO } from "./data/models";
import { CALL_VOICES } from "./data/voices";
import { request, interaction } from "./interaction";

const catalog = "https://api.soniox.com/v1/interaction-models";
const sessions = "https://api.soniox.com/v1/interactions";
const destination = "wss://interactions-rt.soniox.com/v1/interactions-websocket";

export function createSonioxProvider(api: AthenaPluginApi): PluginProvider {
  async function models(account: PluginAccount, signal: AbortSignal): Promise<ProviderModel[]> {
    const response = await answered(api.fetch(catalog, { account, secret: bearer, signal }));
    const { models } = record(await response.json());
    if (!Array.isArray(models)) throw new SpeechError("refused");
    return models.some((m) => record(m).id === OMNIO) ? [liveModel(OMNIO, "Omnio v1")] : [];
  }
  // A close can take a moment to reach the records API. Cleanup has its
  // own short deadline and never attempts to reconnect a dropped session.
  async function remove(account: PluginAccount, id: string) {
    const signal = AbortSignal.timeout(5000);
    for (const pause of [0, 250, 750, 1800]) {
      if (pause) await new Promise((resolve) => setTimeout(resolve, pause));
      if (signal.aborted) return;
      const response = await api
        .fetch(sessions + "/" + id, { account, secret: bearer, method: "DELETE", signal })
        .catch(() => undefined);
      await response?.body?.cancel().catch(() => {});
      if (response && response.status !== 409 && response.status < 500) return;
    }
  }
  return {
    id: "soniox",
    supports: ["liveCall"],
    validateSettings: ({ fetch }, account) =>
      checkKey(() => fetch(catalog, { account, secret: bearer })),
    listModels: (account) => models(account, AbortSignal.timeout(10000)),
    async liveCall(call) {
      const { account, signal, model } = call;
      if (model !== OMNIO) throw new SpeechError("unsupported");
      if (call.probe) {
        if (!(await models(account, signal)).length) throw new SpeechError("unsupported");
        return available();
      }
      const response = await answered(
        api.fetch(sessions, {
          account,
          secret: bearer,
          method: "POST",
          signal,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request(call)),
        }),
      );
      const {
        interaction_id: id,
        ws_url: url,
        temp_api_key: ticket,
      } = record(await response.json());
      if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(id))
        throw new SpeechError("refused");
      const cleanup = () => void remove(account, id).catch(() => {});
      try {
        // Only the one-use ticket reaches the media host. Do not trust a
        // URL returned by the API to choose a different path, id or origin.
        if (
          url !== destination + "?interaction_id=" + id ||
          typeof ticket !== "string" ||
          !ticket ||
          ticket.length > 4096
        )
          throw new SpeechError("refused");
        const Socket = await api.webSocket(url, { account });
        signal.throwIfAborted();
        return callSocket(
          new Socket(url, ["soniox-api-key", ticket]),
          call,
          interaction(call, id, cleanup),
        );
      } catch (error) {
        cleanup();
        if (signal.aborted) throw signal.reason;
        throw error instanceof SpeechError ? error : new SpeechError("unreachable");
      }
    },
    // It does not read aloud, which is what a call without `job` asks about.
    voices: async ({ job }) => (job === "liveCall" ? CALL_VOICES : []),
    call: () => Promise.reject(new Error("unsupported_request_kind")),
  };
}
