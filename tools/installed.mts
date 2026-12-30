/**
 * Whether every package got what it asks for. A line of the lockfile decides that, and
 * pnpm does not compare it with the package: so `leaf: evil-leaf@6.6.6` would put another
 * package into one that everybody trusts.
 *
 * This looks at the disk and not at the lockfile, since what is there is what a package
 * finds. pnpm gives each package a folder of its own in `node_modules/.pnpm`, with a link
 * beside it for each that it uses. Every such folder is read, whoever uses it, and what is
 * laid out in another way is a problem. Nothing of a package runs.
 *
 * Whether a version is in the range that is asked for is not looked at.
 */
import { readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { edgesOf, withoutPeers } from "./lockfile.mts";
import { PNPM_ADDS } from "./pnpm-adds.mts";
import { shown } from "./words.mts";

type Fields = Record<string, unknown>;

interface Installed {
  /** For a person, with the version. */
  title: string;
  name: string;
  manifest: Fields;
  /** Each name it finds, with the folder that is behind it. */
  finds: { name: string; folder: string | undefined }[];
}

const PNPM_FOLDER = "node_modules/.pnpm";

/** `copy` is where the plugin was installed, by this lockfile. Problems in words. */
export async function installedProblems(copy: string, lockfile: string): Promise<string[]> {
  const problems: string[] = [];
  /** By its folder. */
  const installed = new Map<string, Installed>();
  const root = await realpath(copy);

  for (const folder of await foldersOf(path.join(root, PNPM_FOLDER))) {
    const where = `${PNPM_FOLDER}/${shown(folder)}`;
    if (folder === "node_modules") {
      problems.push(`${where} is there for every package`);
      continue;
    }
    const beside = await packagesIn(path.join(root, PNPM_FOLDER, folder, "node_modules"));
    if (beside.folders.length !== 1) {
      problems.push(`${where} has ${beside.folders.length} packages, not one`);
      continue;
    }
    const [own] = beside.folders as [string];
    // A folder in it is its own, from npm. A link is an older version of itself.
    const inside = await packagesIn(path.join(own, "node_modules"));
    const name = nameOf(own);
    const manifest = await manifestIn(own, name);
    const title = shown(`${name}@${String(manifest.version)}`);
    if (manifest.name !== name)
      problems.push(`${title} is ${shown(String(manifest.name))} once it is installed`);
    const finds = await behind([...beside.links, ...inside.links]);
    installed.set(own, { title, name, manifest, finds });
  }

  const top = await packagesIn(path.join(root, "node_modules"));
  for (const folder of top.folders)
    problems.push(`node_modules/${shown(nameOf(folder))} is not where pnpm puts a package`);
  const plugin: Installed = {
    title: "the plugin",
    name: "",
    manifest: await manifestIn(root, "the plugin"),
    finds: await behind(top.links),
  };
  // Those that it needs to be tested come in the same way.
  plugin.manifest.dependencies = {
    ...fieldsOf(plugin.manifest.devDependencies),
    ...fieldsOf(plugin.manifest.dependencies),
  };

  const ids = new Set([...edgesOf(lockfile).uses.keys()].map(withoutPeers));
  // What is laid out in another way cannot be compared.
  return problems.length ? problems : compare([plugin, ...installed.values()], installed, ids);
}

/** What each one finds, with what it asks for. */
function compare(
  all: readonly Installed[],
  installed: ReadonlyMap<string, Installed>,
  ids: ReadonlySet<string>,
): string[] {
  const problems: string[] = [];
  /** What somebody asks for under another name. Whoever is beside it gets it as a peer. */
  const renamed = new Set<string>();
  const each = all.map((one) => ({
    ...one,
    gets: one.finds.flatMap(({ name, folder }) => {
      if (folder === undefined) return [];
      const other = installed.get(folder);
      if (other) return [{ name, other }];
      problems.push(`${one.title} gets something as ${shown(name)} that pnpm did not install`);
      return [];
    }),
  }));
  for (const { manifest, gets } of each)
    for (const { name, other } of gets)
      if (
        other.name !== name &&
        asked(manifest, OWN, name).some((spec) => isFor(spec, name, other.name, ids))
      )
        renamed.add(`${name} ${other.name}`);
  for (const { title, name: user, manifest, gets } of each) {
    const adds = PNPM_ADDS[user]?.split(" ") ?? [];
    for (const { name, other } of gets) {
      const peers = asked(manifest, ["peerDependencies"], name);
      if (Object.hasOwn(fieldsOf(manifest.peerDependenciesMeta), name) || adds.includes(name))
        peers.push("*");
      if (
        ![...asked(manifest, OWN, name), ...peers].some((spec) =>
          isFor(spec, name, other.name, ids),
        ) &&
        !(peers.length && renamed.has(`${name} ${other.name}`))
      )
        problems.push(`${title} gets ${other.title} as ${shown(name)}, which it does not ask for`);
    }
    // Then it would find whatever the plugin has under that name. pnpm may lose an older
    // version of itself, and then it finds itself.
    for (const name of Object.keys(fieldsOf(manifest.dependencies)))
      if (name !== user && !gets.some((one) => one.name === name) && !isLeftOut(manifest, name))
        problems.push(`${title} needs ${shown(name)}, and does not get it`);
  }
  return problems;
}

const OWN = ["dependencies", "optionalDependencies"] as const;

const fieldsOf = (value: unknown): Fields =>
  typeof value === "object" && value !== null ? (value as Fields) : {};

/** What a package says of this name in these lists. */
const asked = (
  manifest: Fields,
  lists: readonly (typeof OWN)[number][] | ["peerDependencies"],
  name: string,
): string[] =>
  lists.flatMap((list) => {
    const own = fieldsOf(manifest[list]);
    return Object.hasOwn(own, name) ? [String(own[name])] : [];
  });

/** `npm:other@^1.0.0` asks for another package under this name, and an address for that one. */
function isFor(spec: string, name: string, gets: string, ids: ReadonlySet<string>): boolean {
  const other = /^npm:((?:@[^@/]+\/)?[^@/]+)(?:@|$)/.exec(spec)?.[1];
  if (!other && /[:/]/.test(spec)) return gets === name && ids.has(`${name}@${spec}`);
  return gets === (other ?? name);
}

/** Whether pnpm leaves it out of a lockfile: the package has it in itself, or can do without. */
function isLeftOut(manifest: Fields, name: string): boolean {
  const bundled = manifest.bundledDependencies ?? manifest.bundleDependencies;
  return (
    bundled === true ||
    (Array.isArray(bundled) && bundled.includes(name)) ||
    Object.hasOwn(fieldsOf(manifest.optionalDependencies), name)
  );
}

async function manifestIn(folder: string, name: string): Promise<Fields> {
  try {
    const text = await readFile(path.join(folder, "package.json"), "utf8");
    // Some begin with a byte order mark.
    return fieldsOf(JSON.parse(text.replace(/^\ufeff/, "")));
  } catch (error) {
    const { message } = error as Error;
    throw new Error(`the package.json of ${shown(name)} cannot be read: ${shown(message)}`, {
      cause: error,
    });
  }
}

const foldersOf = async (folder: string): Promise<string[]> =>
  (await entriesOf(folder)).filter((one) => one.isDirectory()).map(({ name }) => name);

/** What code can ask for by its name in a `node_modules`: real folders, and links. */
async function packagesIn(folder: string): Promise<{ folders: string[]; links: string[] }> {
  const found = { folders: [] as string[], links: [] as string[] };
  for (const one of await entriesOf(folder)) {
    const file = path.join(folder, one.name);
    // Of pnpm: `.bin` and `.pnpm`.
    if (one.name.startsWith(".")) continue;
    if (one.isSymbolicLink()) found.links.push(file);
    else if (
      one.isDirectory() &&
      one.name.startsWith("@") &&
      !path.basename(folder).startsWith("@")
    ) {
      const { folders, links } = await packagesIn(file);
      found.folders.push(...folders);
      found.links.push(...links);
    } else found.folders.push(file);
  }
  return found;
}

const entriesOf = (folder: string) =>
  readdir(folder, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });

/** One for another system is not there. */
const behind = (links: readonly string[]): Promise<Installed["finds"]> =>
  Promise.all(
    links.map(async (link) => ({
      name: nameOf(link),
      folder: await realpath(link).catch(() => undefined),
    })),
  );

const nameOf = (file: string): string => file.split("/node_modules/").at(-1)!;
