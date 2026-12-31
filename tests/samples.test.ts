import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ManifestError,
  ownSourceOf,
  parseManifest,
  type AthenaPlugin,
} from "@phi-ai/athena-plugin-sdk/athena-plugin";
import { createTestApi } from "@phi-ai/athena-plugin-sdk/testing";
import { root as repository, SAMPLES } from "../test-support/code";
import { bundlePlugin } from "../tools/bundle.mts";
import { iconProblems } from "../tools/icon.mts";

// A plugin must work once it is copied to another place and renamed, as an author does it.

for (const sample of SAMPLES)
  test(`a renamed copy of ${sample} is a plugin that starts`, async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "sample-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    // Somewhere else, so nothing in it may depend on where it is.
    const copy = path.join(root, "copy");
    cpSync(path.join(repository, sample), copy, { recursive: true });
    // The SDK is there for every folder of the repository.
    symlinkSync(
      fileURLToPath(new URL("../node_modules", import.meta.url)),
      path.join(root, "node_modules"),
    );
    const file = path.join(copy, "athena-plugin.json");
    const json = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...json, id: "community.me.mine" }));

    const packed = path.join(root, "packed");
    await bundlePlugin(copy, packed);
    // As strict as an install, and with nothing left out that it says.
    const parsed = parseManifest(
      JSON.parse(readFileSync(path.join(packed, "athena-plugin.json"), "utf8")),
      { mode: "install" },
    );
    if (parsed instanceof ManifestError) assert.fail(parsed.message);
    const { manifest, warnings } = parsed;
    assert.deepEqual(warnings, []);
    assert.equal(manifest.id, "community.me.mine");
    assert.deepEqual(iconProblems(packed), []);

    const { activate } = (await import(
      pathToFileURL(path.join(packed, manifest.main!)).href
    )) as Pick<AthenaPlugin, "activate">;
    const { api, tools, channels, sources } = createTestApi({
      manifest,
      fetch: async () => assert.fail("starting asks nobody"),
    });
    await activate(api);
    assert.deepEqual(
      [...tools.keys()],
      (manifest.contributes.tools ?? []).map((tool) => tool.name),
    );
    // A channel that is not Phi's has the id of its plugin.
    assert.deepEqual(
      [...channels.keys()],
      (manifest.contributes.imChannels ?? []).map(() => manifest.id),
    );
    assert.deepEqual([...sources.keys()], ownSourceOf(manifest) ? [ownSourceOf(manifest)!.id] : []);
  });
