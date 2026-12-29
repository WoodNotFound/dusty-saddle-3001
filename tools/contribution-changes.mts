import {
  ownSourceOf,
  pluginBinding,
  pluginKind,
  secretsGivenToPlugin,
  type PluginManifest,
  type PluginToolDeclaration,
} from "@phi-ai/athena-plugin-sdk/athena-plugin";
import { sourceChanges, type SourceChange } from "@phi-ai/athena-plugin-sdk/source-changes";

/**
 * Why going from `before` to `after` needs a major version, for what a plugin
 * does and where it connects; its fields are compared like any other's. An
 * update that is not a major one is installed without asking the person who
 * allowed the earlier one.
 *
 * Throws for what no version may change: then it is another plugin.
 */
export function contributionChanges(before: PluginManifest, after: PluginManifest): string[] {
  if (pluginKind(before) !== pluginKind(after))
    throw new Error("the kind of a plugin never changes");
  if (pluginBinding(before) !== pluginBinding(after))
    throw new Error(
      `the service or channel of a plugin never changes: ${pluginBinding(before) ?? "it has none"}`,
    );
  return [
    ...toolChanges(before.contributes.tools, after.contributes.tools),
    ...lostCalls("action", ownSourceOf(before)?.actions, ownSourceOf(after)?.actions),
    ...sourceChanges(before, after).map(sourceChange),
    ...hostChanges(before, after),
    ...keyChanges(before, after),
  ];
}

type Call = Pick<PluginToolDeclaration, "name" | "inputSchema">;

/** What could be asked of a tool or an action before, and cannot any more. */
function lostCalls(
  kind: "tool" | "action",
  before: readonly Call[] = [],
  after: readonly Call[] = [],
): string[] {
  return before.flatMap((old) => {
    const now = after.find(({ name }) => name === old.name);
    if (!now) return [`${kind} ${old.name} is gone`];
    const known = requiredInputs(old);
    return requiredInputs(now)
      .filter((input) => !known.includes(input))
      .map((input) => `${kind} ${old.name} now needs ${String(input)}`);
  });
}

const requiredInputs = ({ inputSchema }: Call): unknown[] =>
  Array.isArray(inputSchema.required) ? inputSchema.required : [];

function toolChanges(
  before: readonly PluginToolDeclaration[] = [],
  after: readonly PluginToolDeclaration[] = [],
): string[] {
  const changes = lostCalls("tool", before, after);
  for (const tool of after) {
    const old = before.find(({ name }) => name === tool.name);
    if (tool.effect === "write" && old?.effect !== "write")
      changes.push(`tool ${tool.name} ${old ? "now" : "is new and"} changes things`);
    if (tool.investigation && !old?.investigation)
      changes.push(`tool ${tool.name} may now be used in investigations`);
  }
  return changes;
}

function sourceChange(change: SourceChange): string {
  switch (change.kind) {
    case "sign-in-again":
      return `every account has to sign in again, ${
        {
          scopes: `for the scopes ${change.scopes?.join(", ")}`,
          "sign-in": "in another way or at another address",
          client: "with another client ID",
          fields: "with other fields",
        }[change.why]
      }`;
    case "new-write":
      return `action ${change.action} may now change things`;
    case "new-investigation":
      return `action ${change.action} may now be used in investigations`;
    case "asks-less":
      return `action ${change.action} no longer asks each time`;
    case "now-watches":
      return "the accounts are now watched";
  }
}

function keyChanges(before: PluginManifest, after: PluginManifest): string[] {
  const known = secretsGivenToPlugin(before).map(({ name }) => name);
  return secretsGivenToPlugin(after)
    .filter(({ name }) => !known.includes(name))
    .map(({ name }) => `the plugin is now given the key ${name}`);
}

function hostChanges(before: PluginManifest, after: PluginManifest): string[] {
  const known = before.contributes.imChannels?.[0].hosts ?? [];
  return (after.contributes.imChannels?.[0].hosts ?? [])
    .filter((host) => !known.includes(host))
    .map((host) => `the channel now connects to ${host}`);
}
