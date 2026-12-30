/**
 * The dependencies of a community plugin, as its package.json and pnpm-lock.yaml
 * say them. Both are only read here: nothing is installed or asked for.
 */
import { isVersion } from "@phi-ai/athena-plugin-sdk/version";
import { parseAllDocuments, stringify } from "yaml";
import { shown } from "./words.mts";

/** The pnpm that installs a plugin, and whose lockfiles are read here: that of our repository. */
export const PNPM = "12.15.0";

type Fields = Record<string, unknown>;
type Report = (problem: string) => void;
/** What each dependency is taken as, by its name: a version, or the address of one of ours. */
type Wanted = Map<string, string>;

const GROUPS = ["dependencies", "devDependencies"] as const;

/**
 * Of package.json and the lockfile together: each name, version and address in one
 * stands for the same in the other. A `.tgz` is only the SDK or the shared code, from
 * a release of one of `packagesFrom`. Problems in words; empty when all is well.
 */
export function dependencyProblems(
  manifest: string,
  lockfile: string,
  packagesFrom: readonly string[],
): string[] {
  const problems = new Set<string>();
  const sourceOf = (name: string, version: string) => whereFrom(name, version, packagesFrom);
  const wanted = checkManifest(manifest, sourceOf, (problem) =>
    problems.add(`package.json: ${problem}`),
  );
  const report: Report = (problem) => problems.add(`pnpm-lock.yaml: ${problem}`);
  let documents: unknown[];
  try {
    documents = documentsOf(lockfile);
  } catch (error) {
    report((error as Error).message);
    return [...problems];
  }
  const plugin = documents.pop();
  for (const pnpm of documents) checkPnpmDocument(pnpm, sourceOf, report);
  checkDocument(plugin, ["settings"], sourceOf, report, (importer, targets) => {
    only(importer, GROUPS, "importers", report);
    for (const group of GROUPS) checkImporter(importer[group], wanted[group], targets, report);
  });
  // Only what has the right form can be read further.
  if (!problems.size)
    for (const id of unused(
      lockfile,
      Object.keys((plugin as { packages?: Fields }).packages ?? {}),
    ))
      report(`nothing uses ${shown(id)}: run pnpm install`);
  return [...problems];
}

/** pnpm would install these too, and a package that only tries whether it has one finds it. */
function unused(lockfile: string, packages: readonly string[]): string[] {
  const { own, uses } = edgesOf(lockfile);
  // It grows while it is read.
  const used = new Set(own.map(({ id }) => id));
  for (const id of used) for (const edge of uses.get(id) ?? []) used.add(edge.id);
  const versions = new Set([...used].map(withoutPeers));
  return [
    ...packages.filter((id) => !versions.has(id)),
    ...[...uses.keys()].filter((id) => !used.has(id) && versions.has(withoutPeers(id))),
  ];
}

export const TOOLS = "@phi-ai/athena-plugin-tools";

export interface LockedTools {
  problems: string[];
  /** Where our package of the tools is from, and its checksum. */
  tools?: { url: string; integrity: string };
  /** The checksum of every other package, by its name and version. */
  packages: Record<string, string>;
  /** The same of what pnpm notes of itself. */
  pnpm: Record<string, string>;
}

/**
 * The same of the top of the community's repository, which has the tools and nothing
 * else. What the tools bring is for whoever has their package to compare.
 */
export function readLockedTools(
  manifest: string,
  lockfile: string,
  packagesFrom: readonly string[],
): LockedTools {
  const problems = new Set<string>();
  const locked: LockedTools = { problems: [], packages: {}, pnpm: {} };
  const sourceOf: SourceOf = (name, version) => {
    if (name !== TOOLS)
      return !name.startsWith("@phi-ai/") && NAME.test(name) && isVersion(version)
        ? "npm"
        : undefined;
    const number = /-v(\d+\.\d+\.\d+)\//.exec(version)?.[1];
    const file = `releases/download/tools-v${number}/athena-plugin-tools-${number}.tgz`;
    return packagesFrom.some((one) => version === `https://github.com/${one}/${file}`)
      ? "us"
      : undefined;
  };
  const wanted = checkManifest(
    manifest,
    sourceOf,
    (problem) => problems.add(`package.json: ${problem}`),
    ["packageManager"],
  );
  const names = GROUPS.flatMap((group) => [...wanted[group].keys()]);
  if (names.join() !== TOOLS) problems.add(`package.json: it must have ${TOOLS} and nothing else`);
  const report: Report = (problem) => problems.add(`pnpm-lock.yaml: ${problem}`);
  try {
    const documents = documentsOf(lockfile);
    const own = documents.pop();
    checkDocument(own, ["settings"], sourceOf, report, (importer, targets) => {
      only(importer, GROUPS, "importers", report);
      for (const group of GROUPS) checkImporter(importer[group], wanted[group], targets, report);
    });
    for (const pnpm of documents) checkPnpmDocument(pnpm, sourceOf, report);
    // Only what has the right form can be read further.
    if (!problems.size) {
      locked.pnpm = Object.assign({}, ...documents.map(checksumsOf));
      for (const [id, integrity] of Object.entries(checksumsOf(own)))
        if (id.startsWith(`${TOOLS}@`))
          locked.tools = { url: id.slice(TOOLS.length + 1), integrity };
        else locked.packages[id] = integrity;
    }
  } catch (error) {
    report((error as Error).message);
  }
  return { ...locked, problems: [...problems] };
}

/** The checksum of every package in a document, by its name and version. */
export const checksumsOf = (document: unknown): Record<string, string> =>
  Object.fromEntries(
    Object.entries(
      (document as { packages?: Record<string, { resolution: { integrity: string } }> }).packages ??
        {},
    ).map(([id, { resolution }]) => [id, resolution.integrity]),
  );

/**
 * What a lockfile has that the one of before had not, for whoever reviews it. Each is code
 * that goes into the plugin. The names alone when there was none before.
 */
export function newPackages(before: string | undefined, now: string): string | undefined {
  const read = (text: string) => checksumsOf(documentsOf(text).at(-1));
  try {
    const [old, own] = [before === undefined ? {} : read(before), read(now)];
    const ids = Object.keys(own).filter((id) => own[id] !== old[id]);
    if (!ids.length) return undefined;
    if (before !== undefined) return `new in pnpm-lock.yaml: ${ids.map(shown).join(", ")}`;
    const names = new Set(ids.map((id) => id.slice(0, id.indexOf("@", 1))));
    return `pnpm-lock.yaml brings ${ids.length} packages: ${[...names].map(shown).join(", ")}`;
  } catch {
    // It is refused, or is repaired now.
    return undefined;
  }
}

/**
 * What pnpm gets of a lockfile without problems. It is written anew, so pnpm reads
 * nothing in another way than it was checked, and without the part about pnpm itself.
 */
export const lockfileToInstall = (lockfile: string): string =>
  stringify(documentsOf(lockfile).at(-1), {
    lineWidth: 0,
    defaultStringType: "QUOTE_DOUBLE",
    defaultKeyType: "QUOTE_DOUBLE",
  });

/** One package that another one, or the plugin, gets under a name. */
export interface Edge {
  name: string;
  /** Its name in `snapshots`. */
  id: string;
  /** Goes on without it, on a system that it is not for. */
  isOptional: boolean;
}

/** Who gets what, of a lockfile without problems: the plugin itself, and each package. */
export function edgesOf(lockfile: string): { own: Edge[]; uses: ReadonlyMap<string, Edge[]> } {
  const { importers, snapshots = {} } = documentsOf(lockfile).at(-1) as {
    importers: { ".": Record<string, Record<string, { version: string }>> };
    snapshots?: Record<string, Record<string, Record<string, string>>>;
  };
  const targets = new Set(Object.keys(snapshots));
  const edges = (list: Record<string, string> = {}, isOptional = false) =>
    Object.entries(list).map(([name, version]): Edge => {
      const id = isIn(targets, name, version) ? `${name}@${version}` : version;
      return { name, id, isOptional };
    });
  return {
    own: GROUPS.flatMap((group) =>
      Object.entries(importers["."][group] ?? {}).flatMap(([name, { version }]) =>
        edges({ [name]: version }),
      ),
    ),
    uses: new Map(
      Object.entries(snapshots).map(([id, { dependencies, optionalDependencies }]) => [
        id,
        [...edges(dependencies), ...edges(optionalDependencies, true)],
      ]),
    ),
  };
}

/** The lockfile of the plugin is the last document. pnpm may put one about itself before it. */
export function documentsOf(text: string): unknown[] {
  const documents = parseAllDocuments(text);
  const count = documents.length;
  if (count < 1 || count > 2) throw new Error(`it has ${count} documents, not one or two`);
  return documents.map((document) => {
    const [error] = [...document.errors, ...document.warnings];
    if (error) throw new Error(`it cannot be read: ${shown(error.message.split("\n")[0]!)}`);
    // A name for another part of the file is nothing that pnpm writes.
    const value: unknown = document.toJS({ maxAliasCount: 0 });
    if (!isPlain(value)) throw new Error("it has a tag, which nothing that pnpm writes has");
    return value;
  });
}

/** Whether all of it shows as fields and items. A tag can make a `Map`, whose content does not. */
function isPlain(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return true;
  return (
    (Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype) &&
    Object.values(value).every(isPlain)
  );
}

/** Where a package is from, or undefined when it may not be there. */
type SourceOf = (name: string, version: string) => "npm" | "us" | undefined;

const NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;

/** Nothing of ours is on npm, so a package with our name there is by somebody else. */
function whereFrom(
  name: string,
  version: string,
  packagesFrom: readonly string[],
): ReturnType<SourceOf> {
  if (!NAME.test(name)) return undefined;
  if (!name.startsWith("@phi-ai/")) return isVersion(version) ? "npm" : undefined;
  const what = /^@phi-ai\/athena-plugin-(sdk|shared)$/.exec(name)?.[1];
  const number = /-(\d[^/]*)\.tgz$/.exec(version)?.[1];
  if (!what || !isVersion(number)) return undefined;
  const file = `releases/download/${what}-v${number}/athena-plugin-${what}-${number}.tgz`;
  return packagesFrom.some((one) => version === `https://github.com/${one}/${file}`)
    ? "us"
    : undefined;
}

function checkManifest(
  text: string,
  sourceOf: SourceOf,
  report: Report,
  more: readonly string[] = [],
): Record<(typeof GROUPS)[number], Wanted> {
  const wanted = { dependencies: new Map(), devDependencies: new Map() };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    report("package.json is not JSON");
    return wanted;
  }
  if (!isFields(value)) {
    report("package.json is no object");
    return wanted;
  }
  for (const field of Object.keys(value))
    if (!["name", "private", "type", ...GROUPS, ...more].includes(field))
      report(`${shown(field)} may not be there`);
  const { name = "", private: isPrivate = true, type = "module" } = value;
  if (typeof name !== "string") report("name must be a text");
  if (isPrivate !== true) report("private must be true");
  if (more.includes("packageManager") && !isPackageManager(value.packageManager))
    report("packageManager must be an exact pnpm");
  if (type !== "module" && type !== "commonjs") report('type must be "module" or "commonjs"');
  for (const group of GROUPS) {
    const own = value[group] ?? {};
    if (!isFields(own)) {
      report(`${group} must be an object`);
      continue;
    }
    for (const [name, version] of Object.entries(own)) {
      if (!NAME.test(name)) report(`${shown(name)} is no name of a package`);
      else if (typeof version !== "string" || !sourceOf(name, version))
        report(
          name.startsWith("@phi-ai/")
            ? `${name} needs the address of the SDK or the shared code in one of our releases`
            : `${name} needs an exact version, such as 1.2.3`,
        );
      wanted[group].set(name, String(version));
    }
  }
  return wanted;
}

const isPackageManager = (value: unknown): boolean =>
  value === undefined ||
  (typeof value === "string" && /^pnpm@\d+\.\d+\.\d+(?:\+sha512\.[0-9a-f]{128})?$/.test(value));

/** What pnpm notes about itself when a package.json names its version. */
function checkPnpmDocument(document: unknown, sourceOf: SourceOf, report: Report): void {
  checkDocument(document, [], sourceOf, report, (importer) => {
    only(importer, ["configDependencies", "packageManagerDependencies"], "importers", report);
    const { configDependencies = {}, packageManagerDependencies = {} } = importer;
    // Those can have code that pnpm runs.
    if (!isFields(configDependencies) || Object.keys(configDependencies).length)
      report("configDependencies may have nothing");
    if (
      !isFields(packageManagerDependencies) ||
      Object.keys(packageManagerDependencies).some((name) => name !== "pnpm")
    )
      report("packageManagerDependencies may have only pnpm");
  });
}

/** Whatever pnpm can write that is not named here has not been thought about: it is refused. */
function checkDocument(
  document: unknown,
  more: readonly string[],
  sourceOf: SourceOf,
  report: Report,
  checkOwn: (importer: Fields, targets: ReadonlySet<string>) => void,
): void {
  if (!isFields(document)) return report("it is no lockfile");
  const known = ["lockfileVersion", "importers", "packages", "snapshots", ...more];
  only(document, known, "the top", report);
  const { lockfileVersion, settings = {}, importers, packages = {}, snapshots = {} } = document;
  if (lockfileVersion !== "9.0") report("lockfileVersion must be 9.0, which pnpm 12 writes");
  if (!isFields(settings)) report("settings must be an object");
  else only(settings, ["autoInstallPeers", "excludeLinksFromLockfile"], "settings", report);
  const importer = isFields(importers) ? importers["."] : undefined;
  if (!isFields(importers) || !isFields(importer) || Object.keys(importers).length !== 1)
    return report('importers must have "." and nothing else');
  if (!isFields(packages) || !isFields(snapshots))
    return report("packages and snapshots must be objects");
  for (const [id, about] of Object.entries(packages)) checkPackage(id, about, sourceOf, report);
  const targets = new Set(Object.keys(snapshots));
  for (const [id, about] of Object.entries(snapshots))
    checkSnapshot(id, about, packages, targets, report);
  checkOwn(importer, targets);
}

/** All that pnpm notes of a package and that says nothing of where it is from. */
const ABOUT =
  "engines cpu os libc hasBin deprecated peerDependencies peerDependenciesMeta bundledDependencies".split(
    " ",
  );

function checkPackage(id: string, about: unknown, sourceOf: SourceOf, report: Report): void {
  const at = id.indexOf("@", 1);
  const [name, version] = [id.slice(0, at), id.slice(at + 1)];
  const source = at > 0 ? sourceOf(name, version) : undefined;
  if (!source) return report(`${shown(id)} is neither a version on npm nor in one of our releases`);
  if (!isFields(about) || !isFields(about.resolution)) return report(`${id} has no resolution`);
  only(about, ["resolution", ...(source === "us" ? ["version"] : []), ...ABOUT], id, report);
  const { integrity, tarball, ...others } = about.resolution;
  if (typeof integrity !== "string" || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity))
    report(`${id} has no checksum of the kind sha512`);
  if (tarball !== (source === "us" ? version : undefined))
    report(`${id} is taken from another address`);
  only(others, [], id, report);
}

/** A package with those it uses here. Its name ends with the ones it did not bring itself. */
function checkSnapshot(
  id: string,
  about: unknown,
  packages: Fields,
  targets: ReadonlySet<string>,
  report: Report,
): void {
  if (!Object.hasOwn(packages, withoutPeers(id)))
    return report(`${shown(id)} is in snapshots and not in packages`);
  // pnpm makes the name of a folder from all of it.
  if (!peersOf(id)?.every((peer) => Object.hasOwn(packages, peer)))
    return report(`${shown(id)} names what is not in the lockfile`);
  if (!isFields(about)) return report(`${shown(id)} must be an object in snapshots`);
  const lists = ["dependencies", "optionalDependencies"];
  only(about, [...lists, "transitivePeerDependencies", "optional"], shown(id), report);
  for (const list of lists) {
    const own = about[list] ?? {};
    if (!isFields(own)) report(`${list} of ${shown(id)} must be an object`);
    else
      for (const [name, version] of Object.entries(own))
        // Under another name it says the whole one.
        if (!NAME.test(name) || !(isIn(targets, name, version) || targets.has(String(version))))
          report(`${shown(id)} uses ${shown(`${name}@${String(version)}`)}, which is not in it`);
  }
}

function checkImporter(
  own: unknown = {},
  wanted: Wanted,
  targets: ReadonlySet<string>,
  report: Report,
): void {
  if (!isFields(own)) return report("the dependencies of importers must be objects");
  for (const name of wanted.keys())
    if (!Object.hasOwn(own, name))
      report(`${shown(name)} is missing, which package.json has: run pnpm install`);
  for (const [name, about] of Object.entries(own)) {
    const version = wanted.get(name);
    const has = isFields(about) ? about : {};
    if (version === undefined) report(`${shown(name)} is not in package.json: run pnpm install`);
    else if (
      has.specifier !== version ||
      withoutPeers(String(has.version)) !== version ||
      !isIn(targets, name, has.version)
    )
      report(`${shown(name)} is not the one that package.json names: run pnpm install`);
  }
}

const isIn = (targets: ReadonlySet<string>, name: string, version: unknown) =>
  targets.has(`${name}@${String(version)}`);

/** `1.0.0(other@2.0.0)` is 1.0.0 beside that version of the other one. */
export const withoutPeers = (version: string) => version.split("(")[0]!;

/**
 * All that is named in the parentheses, which may have more of them in it, as in
 * `(other@2.0.0(third@3.0.0))(fourth@4.0.0)`. Undefined when they are not of this form.
 */
function peersOf(id: string): string[] | undefined {
  const peers: string[] = [];
  let open = 0;
  let before = ")";
  for (const part of id.slice(withoutPeers(id).length).match(/[()]|[^()]+/g) ?? []) {
    // What follows an opening one is a name, and a name follows nothing else.
    if ((part !== "(" && part !== ")") !== (before === "(")) return undefined;
    if (part === "(") open++;
    else if (part === ")") open--;
    else peers.push(part);
    if (open < 0) return undefined;
    before = part;
  }
  return open === 0 ? peers : undefined;
}

const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function only(value: Fields, known: readonly string[], where: string, report: Report): void {
  for (const field of Object.keys(value))
    if (!known.includes(field)) report(`${shown(field)} is not known in ${where}`);
}
