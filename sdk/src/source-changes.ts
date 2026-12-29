/**
 * What an update of a source changes for its accounts. The tools ask for a major
 * version by it, and Athena tells the person before the update.
 */
import { ownSourceOf, type PluginManifest, type SourceAuth } from "./athena-plugin";

/** Why what was signed in with `before` is no good for `after`; undefined when it still is. */
export function signInChange(
  before: SourceAuth,
  after: SourceAuth,
): { why: "scopes" | "sign-in" | "client" | "fields"; scopes?: string[] } | undefined {
  if (before.type === "oauth2" && after.type === "oauth2") {
    const scopes = after.scopes.filter((scope) => !before.scopes.includes(scope));
    const why =
      before.authorizationUrl !== after.authorizationUrl || before.tokenUrl !== after.tokenUrl
        ? "sign-in"
        : before.clientId !== after.clientId
          ? "client"
          : scopes.length
            ? "scopes"
            : undefined;
    return why && { why, ...(scopes.length && { scopes }) };
  }
  if (before.type === "oauth2" || after.type === "oauth2") return { why: "sign-in" };
  const isGood = Object.entries(after.fields).every(([name, field]) => {
    const old = Object.hasOwn(before.fields, name) ? before.fields[name] : undefined;
    if (field.required && !old?.required) return false;
    // A key and a text are kept apart, and a key may never be shown as a text.
    return !old || (old.type === "secret") === (field.type === "secret");
  });
  return isGood ? undefined : { why: "fields" };
}

export type SourceChange =
  | ({ kind: "sign-in-again" } & NonNullable<ReturnType<typeof signInChange>>)
  /** `asks-less`: `reachesOthers: false` is new on it. */
  | { kind: "new-write" | "new-investigation" | "asks-less"; action: string }
  | { kind: "now-watches" };

/** What a person has to know before `after` takes the place of `before`. */
export function sourceChanges(before: PluginManifest, after: PluginManifest): SourceChange[] {
  const changes: SourceChange[] = [];
  const [old, now] = [ownSourceOf(before), ownSourceOf(after)];
  if (old && now) {
    const signIn = signInChange(old.auth, now.auth);
    if (signIn) changes.push({ kind: "sign-in-again", ...signIn });
    for (const { name: action, effect, investigation, reachesOthers } of now.actions) {
      const known = old.actions.find(({ name }) => name === action);
      if (effect === "write" && known?.effect !== "write")
        changes.push({ kind: "new-write", action });
      if (investigation && !known?.investigation)
        changes.push({ kind: "new-investigation", action });
      if (reachesOthers === false && known?.reachesOthers !== false)
        changes.push({ kind: "asks-less", action });
    }
  }
  if (after.contributes.sources?.[0].watches && !before.contributes.sources?.[0].watches)
    changes.push({ kind: "now-watches" });
  return changes;
}
