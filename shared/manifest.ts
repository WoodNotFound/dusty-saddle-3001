import type { PluginManifest } from "@phi-ai/athena-plugin-sdk/athena-plugin";

/**
 * The manifest of a plugin, as its athena-plugin.json has it. It is not parsed
 * here, or every package would contain the parser: Athena, the check, the packing
 * and `tests/packages.test.ts` parse it.
 */
export function bundledManifest(json: unknown): PluginManifest {
  return json as PluginManifest;
}
