/**
 * Whether every package got what it asks for. A line of the lockfile decides that, and
 * pnpm does not compare it with the package: so `leaf: evil-leaf@6.6.6` would put another
 * package into one that everybody trusts. This reads each `package.json` that was
 * installed, and runs nothing.
 *
 * Whether a version is in the range that is asked for is not looked at.
 */
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { edgesOf, withoutPeers, type Edge } from "./lockfile.mts";
import { PNPM_ADDS } from "./pnpm-adds.mts";
import { shown } from "./words.mts";

interface Installed {
  /** With the name and the version, as the lockfile has it. */
  id: string;
  name: string;
  folder: string;
  manifest: Record<string, unknown>;
  uses: readonly Edge[];
}

/** `copy` is where the plugin was installed, by this lockfile. Problems in words. */
export async function installedProblems(copy: string, lockfile: string): Promise<string[]> {
  const { own, uses } = edgesOf(lockfile);
  const problems = new Set<string>();
  const installed = new Map<string, Installed>();
  /** Where to look for each, from whoever uses it. */
  const next: { edge: Edge; folder: string; user?: Installed }[] = own.map((edge) => ({
    edge,
    folder: path.join(copy, "node_modules", edge.name),
  }));
  for (const { edge, folder, user } of next) {
    if (installed.has(edge.id)) continue;
    const real = await realpath(folder).catch(() => undefined);
    if (!real) {
      // One for another system. Nothing of it can be in the package.
      if (!edge.isOptional) problems.add(`${shown(edge.id)} was not installed`);
      continue;
    }
    // One that uses an older one of itself. pnpm may lose that, and then it finds itself.
    if (real === user?.folder) continue;
    const manifest = JSON.parse(await readFile(path.join(real, "package.json"), "utf8"));
    const name = nameIn(edge.id);
    if (manifest.name !== name)
      problems.add(`${shown(edge.id)} is ${shown(String(manifest.name))} once it is installed`);
    const one = { id: edge.id, name, folder: real, manifest, uses: uses.get(edge.id) ?? [] };
    installed.set(edge.id, one);
    for (const below of one.uses)
      next.push({ edge: below, folder: await placeOf(one, below.name), user: one });
  }

  const all = [...installed.values()];
  /** What somebody asks for under another name. Whoever is beside it gets it as a peer. */
  const renamed = new Set<string>();
  for (const { manifest, uses: edges } of all)
    for (const { name, id } of edges)
      if (nameIn(id) !== name && asked(manifest, OWN, name).some((spec) => isFor(spec, name, id)))
        renamed.add(`${name} ${nameIn(id)}`);
  for (const { id, name: user, manifest, uses: edges } of all) {
    const adds = PNPM_ADDS[user]?.split(" ") ?? [];
    for (const { name, id: gets } of edges) {
      const peers = asked(manifest, ["peerDependencies"], name);
      if (Object.hasOwn(fieldsOf(manifest.peerDependenciesMeta), name) || adds.includes(name))
        peers.push("*");
      if (
        ![...asked(manifest, OWN, name), ...peers].some((spec) => isFor(spec, name, gets)) &&
        !(peers.length && renamed.has(`${name} ${nameIn(gets)}`))
      )
        problems.add(
          `${shown(withoutPeers(id))} gets ${shown(withoutPeers(gets))} as ${shown(name)}, ` +
            "which it does not ask for",
        );
    }
    // Then it would find whatever another package has under that name.
    for (const name of Object.keys(fieldsOf(manifest.dependencies)))
      if (!edges.some((edge) => edge.name === name) && !isLeftOut(manifest, name))
        problems.add(`${shown(withoutPeers(id))} needs ${shown(name)}, and does not get it`);
  }
  return [...problems];
}

const OWN = ["dependencies", "optionalDependencies"] as const;

const fieldsOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

/** What a package says of this name in these lists. */
const asked = (
  manifest: Installed["manifest"],
  lists: readonly (typeof OWN)[number][] | ["peerDependencies"],
  name: string,
): string[] =>
  lists.flatMap((list) => {
    const own = fieldsOf(manifest[list]);
    return Object.hasOwn(own, name) ? [String(own[name])] : [];
  });

/** `npm:other@^1.0.0` asks for another package under this name, and an address for that one. */
function isFor(spec: string, name: string, id: string): boolean {
  const other = /^npm:((?:@[^@/]+\/)?[^@/]+)(?:@|$)/.exec(spec)?.[1];
  if (!other && /[:/]/.test(spec)) return withoutPeers(id) === `${name}@${spec}`;
  return nameIn(id) === (other ?? name);
}

/** Whether pnpm leaves it out of a lockfile: the package has it in itself, or can do without. */
function isLeftOut(manifest: Installed["manifest"], name: string): boolean {
  const bundled = manifest.bundledDependencies ?? manifest.bundleDependencies;
  return (
    bundled === true ||
    (Array.isArray(bundled) && bundled.includes(name)) ||
    Object.hasOwn(fieldsOf(manifest.optionalDependencies), name)
  );
}

const nameIn = (id: string) => id.slice(0, id.indexOf("@", 1));

/** pnpm puts what a package uses beside it, and into it what has the same name as itself. */
async function placeOf({ folder, name }: Installed, used: string): Promise<string> {
  const inside = path.join(folder, "node_modules", used);
  const isLink = await lstat(inside).then(
    (about) => about.isSymbolicLink(),
    () => false,
  );
  return isLink ? inside : path.join(folder, ...name.split("/").map(() => ".."), used);
}
