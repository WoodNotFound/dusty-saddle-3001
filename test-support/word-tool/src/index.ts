import type { AthenaPlugin, PluginManifest } from "@phi-ai/athena-plugin-sdk/athena-plugin";
import manifest from "../athena-plugin.json";

/** A small tool with a key, for the tests of the tools and of the checks here. */
export const plugin: AthenaPlugin = {
  manifest: manifest as PluginManifest,
  activate(api) {
    api.tools.register("look_up_word", async ({ word }, { account, signal }) => {
      const response = await api.fetch(
        { account, field: "apiKey", path: `/v1/words/${encodeURIComponent(String(word))}` },
        {
          signal,
          secret: { key: "apiKey", in: "header", name: "authorization", prefix: "Bearer " },
        },
      );
      if (!response.ok) throw new Error(`The dictionary answered with status ${response.status}.`);
      const { meaning } = (await response.json()) as { meaning: string };
      return { text: meaning };
    });
  },
};
