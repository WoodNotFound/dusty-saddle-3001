import type { AthenaPlugin, PluginManifest } from "@phi-ai/athena-plugin-sdk/athena-plugin";
import { ChannelCheckError, type ImChannelDriver } from "@phi-ai/athena-plugin-sdk/im-channel";
import {
  blobOf,
  chatSignal,
  clipMarkdown,
  StatusWriter,
} from "@phi-ai/athena-plugin-sdk/im-helpers";
import manifest from "../athena-plugin.json";

const TEXT_LIMIT = 4_000;

/** Asks Example Chat as the bot with this token. */
const client =
  (token: string, base = "https://api.example.com") =>
  (path: string, signal: AbortSignal, init: RequestInit = {}) =>
    fetch(`${base}/v1${path}`, { ...init, signal, headers: { authorization: `Bearer ${token}` } });

/** Checks the token and sends. It hears nothing: no test here needs a bot that does. */
const driver: ImChannelDriver = {
  async inspect({ secrets, apiBase, signal }) {
    const response = await client(secrets.token!, apiBase)("/me", signal);
    if (!response.ok)
      throw new ChannelCheckError(
        response.status === 401 ? "token_rejected" : "platform_unreachable",
      );
    const { id, name } = (await response.json()) as { id: string; name: string };
    return { platformBotId: id, displayName: name };
  },

  create({ bot, secrets, apiBase, report }) {
    const ask = client(secrets.token!, apiBase);
    const stopped = new AbortController();
    const status = new StatusWriter({}, ({ status, lastError }) =>
      report({ status, problem: lastError }),
    );
    return {
      runtime: {
        id: bot.id,
        start: () => void status.set("running"),
        stop: async () => stopped.abort(),
      },
      chatFor(chatId, pairing) {
        const signal = chatSignal(stopped.signal, pairing);
        const post = async (path: string, body: BodyInit) => {
          const response = await ask(`/chats/${chatId}${path}`, signal, { method: "POST", body });
          if (!response.ok) throw new Error(`Example Chat answered with status ${response.status}`);
          return ((await response.json()) as { id: string }).id;
        };
        const send = (body: { text: string; buttons?: object[] }) =>
          post("/messages", JSON.stringify({ ...body, text: clipMarkdown(body.text, TEXT_LIMIT) }));
        const change = async (ref: unknown, text: string) =>
          void (await post(`/messages/${ref}`, JSON.stringify({ text })));
        return {
          key: `${bot.id}:${chatId}`,
          botId: bot.id,
          textLimit: TEXT_LIMIT,
          send: (text) => send({ text }),
          edit: change,
          typing: async () => void (await post("/typing", "")),
          sendButtons: (text, buttons) => send({ text, buttons }),
          closeButtons: change,
          sendFile: ({ bytes, mediaType }) => post("/files", blobOf(bytes, mediaType)),
        };
      },
    };
  },
};

export const plugin: AthenaPlugin = {
  manifest: manifest as unknown as PluginManifest,
  activate(api) {
    api.imChannels.register(api.plugin.id, driver);
  },
};
