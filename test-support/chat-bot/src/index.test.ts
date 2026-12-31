import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestApi } from "@phi-ai/athena-plugin-sdk/testing";
import { plugin } from "./index";

test("the token is checked, and nothing is sent once the bot is stopped", async (t) => {
  const { api, channels } = createTestApi({
    manifest: plugin.manifest,
    fetch: async () => assert.fail("a bot connects by itself"),
  });
  await plugin.activate(api);
  const driver = channels.get(plugin.manifest.id)!;

  const asked: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    init.signal!.throwIfAborted();
    assert.equal(init.headers!["authorization" as never], "Bearer test-token");
    asked.push(url);
    return url.endsWith("/me")
      ? Response.json({ id: "bot-1", name: "Athena" })
      : Response.json({ id: "m1" });
  });
  const secrets = { token: "test-token" };
  assert.deepEqual(
    await driver.inspect({ secrets, settings: {}, signal: new AbortController().signal }),
    { platformBotId: "bot-1", displayName: "Athena" },
  );

  const reports: unknown[] = [];
  const { runtime, chatFor } = driver.create({
    bot: { id: "b1", displayName: "Athena", platformBotId: "bot-1" },
    secrets,
    handle: async () => {},
    saveCursor: async () => {},
    report: async (change) => void reports.push(change),
  });
  runtime.start();
  assert.equal(await chatFor("c42").send("Hello"), "m1");
  await runtime.stop();
  await assert.rejects(chatFor("c42").send("too late"), { name: "AbortError" });
  assert.deepEqual(asked, [
    "https://api.example.com/v1/me",
    "https://api.example.com/v1/chats/c42/messages",
  ]);
  assert.deepEqual(reports, [{ status: "running", problem: null }]);
});
