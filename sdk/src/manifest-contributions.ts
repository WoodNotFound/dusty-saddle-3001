/** What a plugin that is not a model provider declares: `contributes`. */
import {
  englishText,
  ManifestError,
  object,
  parseFields,
  parseSourceFields,
  strings,
  type PluginField,
  type SourceField,
} from "./manifest-fields";
import type { LocalizedText } from "./localized-text";
import { schemaProblem } from "./tool-schema";

/**
 * `local`: only computes here. `read`: reads from outside and changes nothing.
 * `write`: sends, makes, changes, deletes or spends something.
 */
export type ToolEffect = "local" | "read" | "write";

export interface PluginToolDeclaration {
  /** `/^[a-z][a-z0-9_]{0,31}$/`, once in a plugin. */
  name: string;
  title: LocalizedText;
  /** For the model, in English. */
  description: string;
  effect: ToolEffect;
  /** Athena may use it on its own to look into something. Not for a `write`. */
  investigation?: true;
  /** JSON Schema of the input, an object. */
  inputSchema: Record<string, unknown>;
}

/** A service Athena itself connects to: the plugin holds no code. */
export interface ServiceSourceDeclaration {
  service: string;
  /** New content of a connected account is watched for what matters. */
  watches: boolean;
}

/** A service the plugin connects to, with its own code. */
export interface OwnSourceDeclaration {
  id: string;
  name: LocalizedText;
  auth: SourceAuth;
  actions: SourceAction[];
  /** Not yet: no new content of its accounts is watched. */
  watches: false;
}

export type SourceDeclaration = ServiceSourceDeclaration | OwnSourceDeclaration;

/** How a person connects an account. */
export type SourceAuth =
  | { type: "fields"; fields: Record<string, SourceField> }
  | {
      type: "oauth2";
      authorizationUrl: string;
      tokenUrl: string;
      scopes: string[];
      /** Without it, a person fills in a client of their own. */
      clientId?: string;
      /** 1024 to 65535, for a service that wants to know the whole address to come back to. */
      redirectPort?: number;
    };

/**
 * Paths into one record of `data`, their parts divided by dots. The first that
 * gives something is taken. Text alone counts: a number has to be made text by
 * the plugin.
 */
export interface InvestigationMarks {
  /** Where the records are: one, or a list. Left out: `data` itself. */
  records?: string;
  objectId: string[];
  link?: string[];
  thread?: string[];
  actor?: string[];
  /** What the service does not have. */
  absent?: ("thread" | "actor")[];
}

export type SourceAction = Omit<PluginToolDeclaration, "effect" | "investigation"> & {
  effect: "read" | "write";
  /** Athena may use it on its own to look into something. Not for a `write`. */
  investigation?: InvestigationMarks;
  /**
   * Only on a `write`: it sends nothing to other people, tells them nothing and
   * invites nobody. Left out, the user confirms each call.
   */
  reachesOthers?: false;
};

export interface ImChannelDeclaration {
  /** For plugins Phi publishes. Any other channel is named by its plugin's id. */
  id?: string;
  /** The hosts it connects to, with their subdomains. Shown, and reviewed. */
  hosts: string[];
  /** What a person fills in for each bot. The plugin is given the secrets. */
  fields: Record<string, PluginField>;
  pairing: { hint: LocalizedText; prefix?: "/start " | "/pair " };
  /** What to tell the person, by the code the plugin reports. */
  problems?: Record<string, LocalizedText>;
  appLink?: { label: LocalizedText; show: "before-pairing" | "always" };
  /** Ask for a name and a colour first, and let what `setup` returns be copied. */
  setup?: { hint: LocalizedText };
}

const TOOL_NAME = /^[a-z][a-z0-9_]{0,31}$/;
const SERVICE = /^[a-z0-9][a-z0-9_]{0,63}$/;
/** Of a channel, or of a source with its own code. */
const CONTRIBUTION_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/;
/** One scope, by the grammar of OAuth 2.0: without a space. */
const SCOPE = /^[\x21\x23-\x5b\x5d-\x7e]+$/;
const CLIENT_ID = /^[\x21-\x7e]{1,512}$/;
const PATH = /^(?=.{1,200}$)[^.\p{Cc}]+(?:\.[^.\p{Cc}]+)*$/u;
const MAX_SCHEMA_BYTES = 16 * 1024;

const only = (value: unknown) =>
  Array.isArray(value) && value.length === 1 ? object(value[0]) : undefined;

type Refuse = (what: string) => never;

function parseToolSummary(value: unknown, refuse: Refuse): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > 200 ||
    /[\p{Cc}\u2028\u2029]/u.test(value)
  )
    return refuse("toolSummary must be one line of at most 200 characters");
  return value;
}

/** What tools and the actions of a source have in common; `parseOwn` reads the rest. */
function parseCalls<Own extends object>(
  values: unknown,
  kind: "tool" | "action",
  refuse: Refuse,
  parseOwn: (value: Record<string, unknown>, name: string) => Own,
): (Pick<PluginToolDeclaration, "name" | "title" | "description" | "inputSchema"> & Own)[] {
  if (!Array.isArray(values) || values.length < 1 || values.length > 32)
    return refuse(`there must be 1 to 32 ${kind}s`);
  const names = new Set<string>();
  return values.map((raw) => {
    const value = object(raw) ?? {};
    const { name, title, description } = value;
    if (typeof name !== "string" || !TOOL_NAME.test(name))
      return refuse(`invalid ${kind} name ${String(name)}`);
    if (names.has(name)) return refuse(`${kind} ${name} is declared twice`);
    names.add(name);
    if (!englishText(title, 100)) return refuse(`${kind} ${name} needs a title in English`);
    if (typeof description !== "string" || !description.trim() || description.length > 1000)
      return refuse(`${kind} ${name} needs a description of at most 1000 characters`);
    const own = parseOwn(value, name);
    const inputSchema = object(value.inputSchema);
    if (
      inputSchema?.type !== "object" ||
      new TextEncoder().encode(JSON.stringify(inputSchema)).length > MAX_SCHEMA_BYTES
    )
      return refuse(
        `the inputSchema of ${kind} ${name} must be a JSON Schema of type object, at most 16 KB`,
      );
    const problem = schemaProblem(inputSchema);
    if (problem) return refuse(`the inputSchema of ${kind} ${name} ${problem}`);
    return { name, title, description, ...own, inputSchema };
  });
}

export function parseTools(contributes: Record<string, unknown>): {
  toolSummary: string;
  tools: PluginToolDeclaration[];
} {
  const refuse: Refuse = (what) => {
    throw new ManifestError("invalid_tool", what);
  };
  return {
    toolSummary: parseToolSummary(contributes.toolSummary, refuse),
    tools: parseCalls(contributes.tools, "tool", refuse, (tool, name) => {
      const { effect, investigation, reachesOthers } = tool;
      if (effect !== "local" && effect !== "read" && effect !== "write")
        return refuse(`the effect of tool ${name} is local, read or write`);
      if (investigation !== undefined && investigation !== true)
        return refuse(`investigation of tool ${name} can only be true`);
      if (investigation && effect === "write")
        return refuse(`tool ${name} changes things: no investigation uses it`);
      // Dropped without a word, it would seem to spare the person a question.
      if (reachesOthers !== undefined)
        return refuse(`tool ${name} cannot have reachesOthers: only an action of a source can`);
      return { effect, ...(investigation && { investigation }) };
    }),
  };
}

const refuseSource: Refuse = (what) => {
  throw new ManifestError("invalid_contributes", what);
};

/** So that a part with a typing error is not taken for one that was left out. */
function refuseOthers(value: Record<string, unknown>, known: readonly string[], what: string) {
  const other = Object.keys(value).find((key) => value[key] !== undefined && !known.includes(key));
  if (other !== undefined) refuseSource(`${what} has the unknown part ${other}`);
}

const OWN_SOURCE_PARTS = ["id", "name", "auth", "actions"];

/** Whether a manifest's source is written as one with its own code. */
export function isOwnSource(sources: unknown): boolean {
  const source = only(sources);
  return (
    source?.service === undefined || OWN_SOURCE_PARTS.some((part) => source[part] !== undefined)
  );
}

export function parseSources(
  contributes: Record<string, unknown>,
  byPhi: boolean,
):
  | { sources: [ServiceSourceDeclaration] }
  | { toolSummary: string; sources: [OwnSourceDeclaration] } {
  const source = only(contributes.sources);
  if (!source) throw new ManifestError("invalid_contributes", "there must be one source");
  const { service, watches } = source;
  // With it, a plugin would stand for the accounts connected through Phi.
  if (service !== undefined && !byPhi)
    throw new ManifestError("service_not_allowed", "only plugins Phi publishes name a service");
  if (isOwnSource(contributes.sources)) {
    if (service !== undefined)
      return refuseSource("a source names a service or has its own code, not both");
    return {
      toolSummary: parseToolSummary(contributes.toolSummary, refuseSource),
      sources: [parseOwnSource(source)],
    };
  }
  if (
    typeof service !== "string" ||
    !SERVICE.test(service) ||
    (watches !== undefined && typeof watches !== "boolean")
  )
    throw new ManifestError("invalid_contributes", "invalid source");
  return { sources: [{ service, watches: watches === true }] };
}

function parseOwnSource(source: Record<string, unknown>): OwnSourceDeclaration {
  const { id, name, watches } = source;
  refuseOthers(source, [...OWN_SOURCE_PARTS, "watches"], "the source");
  if (typeof id !== "string" || !CONTRIBUTION_ID.test(id))
    return refuseSource("the source needs an id of small letters, digits and -");
  if (!englishText(name, 100)) return refuseSource("the source needs a name in English");
  if (watches !== undefined && watches !== false)
    return refuseSource("the accounts of a source with its own code cannot be watched yet");
  return {
    id,
    name,
    auth: parseAuth(source.auth),
    actions: parseCalls(source.actions, "action", refuseSource, parseActionParts),
    watches: false,
  };
}

function parseAuth(value: unknown): SourceAuth {
  const auth = object(value);
  if (auth?.type === "fields") {
    refuseOthers(auth, ["type", "fields"], "auth");
    return { type: "fields", fields: parseSourceFields(auth.fields) };
  }
  if (auth?.type !== "oauth2") return refuseSource("the type of auth is fields or oauth2");
  const { authorizationUrl, tokenUrl, scopes, clientId, redirectPort } = auth;
  refuseOthers(
    auth,
    ["type", "authorizationUrl", "tokenUrl", "scopes", "clientId", "redirectPort"],
    "auth",
  );
  if (!isEndpoint(authorizationUrl) || !isEndpoint(tokenUrl))
    return refuseSource("authorizationUrl and tokenUrl of auth must be https addresses");
  if (!strings(scopes) || !scopes.every((scope) => SCOPE.test(scope)))
    return refuseSource("scopes of auth must be a list with one scope in each text");
  if (clientId !== undefined && (typeof clientId !== "string" || !CLIENT_ID.test(clientId)))
    return refuseSource("invalid clientId of auth");
  if (
    redirectPort !== undefined &&
    (typeof redirectPort !== "number" ||
      !Number.isInteger(redirectPort) ||
      redirectPort < 1024 ||
      redirectPort > 65_535)
  )
    return refuseSource("redirectPort of auth must be from 1024 to 65535");
  return {
    type: "oauth2",
    authorizationUrl,
    tokenUrl,
    scopes,
    ...(clientId !== undefined && { clientId }),
    ...(redirectPort !== undefined && { redirectPort }),
  };
}

function isEndpoint(value: unknown): value is string {
  // The URL would leave out white space at its ends and line breaks.
  if (typeof value !== "string" || /\s/.test(value) || !URL.canParse(value)) return false;
  const { protocol, username, password, hash } = new URL(value);
  return protocol === "https:" && !username && !password && !hash;
}

const ACTION_PARTS = [
  "name",
  "title",
  "description",
  "effect",
  "investigation",
  "reachesOthers",
  "inputSchema",
];
/** Where the top of an action's inputSchema could have or require inputs unseen. */
const HIDES_INPUTS = [
  "$ref",
  "$dynamicRef",
  "$recursiveRef",
  "then",
  "else",
  "dependencies",
  "dependentRequired",
  "dependentSchemas",
];

function parseActionParts(
  action: Record<string, unknown>,
  name: string,
): Pick<SourceAction, "effect" | "investigation" | "reachesOthers"> {
  const { effect, investigation, reachesOthers } = action;
  refuseOthers(action, ACTION_PARTS, `action ${name}`);
  if (effect !== "read" && effect !== "write")
    return refuseSource(`the effect of action ${name} is read or write`);
  if (investigation !== undefined && effect === "write")
    return refuseSource(`action ${name} changes things: no investigation uses it`);
  if (reachesOthers !== undefined && (reachesOthers !== false || effect !== "write"))
    return refuseSource(`reachesOthers of action ${name} can only be false, and only on a write`);
  const schema = object(action.inputSchema) ?? {};
  const hides = HIDES_INPUTS.find((key) => Object.hasOwn(schema, key));
  if (hides)
    return refuseSource(`the inputSchema of action ${name} cannot have ${hides} at its top level`);
  const { properties, required } = schema;
  if (
    Object.hasOwn(object(properties) ?? {}, "account") ||
    (Array.isArray(required) && required.includes("account"))
  )
    return refuseSource(`action ${name} cannot have an input account: Athena adds one`);
  return {
    effect,
    ...(investigation !== undefined && { investigation: parseMarks(investigation, name) }),
    ...(reachesOthers === false && { reachesOthers }),
  };
}

function parseMarks(value: unknown, action: string): InvestigationMarks {
  const what = `investigation of action ${action}`;
  const marks = object(value);
  if (!marks) return refuseSource(`${what} must say where the content is in its data`);
  refuseOthers(marks, ["records", "objectId", "link", "thread", "actor", "absent"], what);
  const { records, absent = [] } = marks;
  if (records !== undefined && !isPath(records))
    return refuseSource(`records in the ${what} must be a path`);
  const paths = (key: "objectId" | "link" | "thread" | "actor"): string[] | undefined => {
    const all = marks[key];
    if (all === undefined) return undefined;
    if (!strings(all) || all.length < 1 || all.length > 8 || !all.every(isPath))
      return refuseSource(`${key} in the ${what} must be a list of 1 to 8 paths`);
    return all;
  };
  const objectId = paths("objectId");
  if (!objectId) return refuseSource(`the ${what} needs objectId`);
  const [link, thread, actor] = [paths("link"), paths("thread"), paths("actor")];
  const missing = (key: unknown): key is "thread" | "actor" => key === "thread" || key === "actor";
  if (!Array.isArray(absent) || !absent.every(missing))
    return refuseSource(`absent in the ${what} is a list of thread and actor`);
  if (!thread !== absent.includes("thread") || !actor !== absent.includes("actor"))
    return refuseSource(`the ${what} has thread and actor each either as paths or in absent`);
  return {
    ...(records !== undefined && { records }),
    objectId,
    ...(link && { link }),
    ...(thread && { thread }),
    ...(actor && { actor }),
    ...(absent.length && { absent }),
  };
}

const isPath = (value: unknown): value is string => typeof value === "string" && PATH.test(value);

export function parseChannels(
  value: unknown,
  byPhi: boolean,
  warnings: string[],
  mode?: "install" | "load",
): [ImChannelDeclaration] {
  const channel = only(value);
  if (!channel) throw new ManifestError("invalid_contributes", "there must be one IM channel");
  const refuse = (what: string): never => {
    throw new ManifestError("invalid_channel", what);
  };
  const { id, hosts } = channel;
  // With it, a plugin would be given another one's bots and their tokens.
  if (id !== undefined && !byPhi)
    throw new ManifestError(
      "channel_id_not_allowed",
      "only plugins Phi publishes name their channel",
    );
  if (id !== undefined && (typeof id !== "string" || !CONTRIBUTION_ID.test(id)))
    return refuse("invalid channel id");
  if (
    !Array.isArray(hosts) ||
    hosts.length < 1 ||
    hosts.length > 16 ||
    !hosts.every((host) => typeof host === "string" && HOST.test(host))
  )
    return refuse("hosts must be 1 to 16 host names");
  const fields = parseFields(channel.fields, warnings, {
    mode,
    in: "form",
    english: true,
    handsOverSecrets: true,
  });
  if (!Object.values(fields).some(({ type }) => type === "secret"))
    return refuse("a bot needs at least one secret field");
  const pairing = object(channel.pairing);
  const prefix = pairing?.prefix;
  if (
    !pairing ||
    !englishText(pairing.hint, 500) ||
    (prefix !== undefined && prefix !== "/start " && prefix !== "/pair ")
  )
    return refuse('pairing needs a hint in English, and its prefix is "/start " or "/pair "');
  const problems = object(channel.problems);
  if (
    channel.problems !== undefined &&
    (!problems ||
      Object.keys(problems).length > 64 ||
      !Object.entries(problems).every(
        ([code, text]) => /^[a-z0-9][a-z0-9_-]{0,63}$/.test(code) && englishText(text, 500),
      ))
  )
    return refuse("problems must be texts in English by their codes");
  const appLink = object(channel.appLink);
  if (
    channel.appLink !== undefined &&
    (!appLink ||
      !englishText(appLink.label, 200) ||
      (appLink.show !== "before-pairing" && appLink.show !== "always"))
  )
    return refuse("invalid appLink");
  const setup = object(channel.setup);
  if (channel.setup !== undefined && (!setup || !englishText(setup.hint, 500)))
    return refuse("setup needs a hint in English");
  return [
    {
      ...(id !== undefined && { id }),
      hosts: hosts as string[],
      fields,
      pairing: { hint: pairing.hint, ...(prefix !== undefined && { prefix }) },
      ...(problems && {
        problems: problems as Record<string, LocalizedText>,
      }),
      ...(appLink && {
        appLink: {
          label: appLink.label as LocalizedText,
          show: appLink.show as "before-pairing" | "always",
        },
      }),
      ...(setup && { setup: { hint: setup.hint as LocalizedText } }),
    },
  ];
}
