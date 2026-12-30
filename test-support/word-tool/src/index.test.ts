import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestApi } from "@phi-ai/athena-plugin-sdk/testing";
import { plugin } from "./index";

const KEY = "test-key-Fx9Qr7Lm2Vz";

test("a word is looked up with the person's key, and a failure is thrown", async () => {
  const answers = [Response.json({ meaning: "The sea." }), new Response("", { status: 503 })];
  const { api, tools, account } = createTestApi({
    manifest: plugin.manifest,
    secrets: { apiKey: KEY },
    fetch: async (url, init) => {
      const { url: address, headers } = new Request(url, init);
      assert.equal(address, "https://api.example.com/v1/words/tide%20%26%20time");
      assert.equal(headers.get("authorization"), `Bearer ${KEY}`);
      return answers.shift()!;
    },
  });
  await plugin.activate(api);
  const lookUp = () =>
    tools.get("look_up_word")!(
      { word: "tide & time" },
      { account, signal: new AbortController().signal, language: "en" },
    );
  assert.deepEqual(await lookUp(), { text: "The sea." });
  await assert.rejects(lookUp(), /503/);
});
