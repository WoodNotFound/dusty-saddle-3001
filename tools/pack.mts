/**
 * Packs a plugin's folder into `<id>-<version>.athenapkg`, not yet signed:
 *
 *   pnpm package plugins/example      one plugin
 *   pnpm package --all                every plugin
 *
 * The same sources give the same bytes, whoever packs them and whenever.
 */
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { zipSync, type Zippable } from "fflate";
import { pluginKind } from "@phi-ai/athena-plugin-sdk/athena-plugin";
import { MAX_PACKAGE_BYTES } from "@phi-ai/athena-plugin-sdk/package-format";
import { bundlePlugin } from "./bundle.mts";
import { entryKey, entryProblems } from "./entries.mts";
import { githubReleases } from "./github.mts";
import { sha256 } from "./index.mts";
import { refuseOutside } from "./inside.mts";
import { installPlugin } from "./install.mts";
import { licensesOf } from "./licenses.mts";
import {
  readOrigin,
  readPublisher,
  readRepository,
  type Origin,
  type Publisher,
} from "./names.mts";
import { notPublished } from "./new-plugins.mts";
import { pluginFolders, readManifest, readmeProblems } from "./plugins.mts";
import { SOURCE_FILE, sourceText } from "./source.mts";
import { startPackage } from "./start.mts";

/** Git keeps every version of a file for ever, so a large one is downloaded. */
const MAX_SOURCE_FILE_BYTES = 5 * 1024 * 1024;
const ASSETS = "assets.json";
const LICENSES_FILE = "LICENSES.txt";
/** Written here, beside what comes from the plugin. */
const WRITTEN = new Set([LICENSES_FILE, SOURCE_FILE].map(entryKey));
/** The comment that a signature is: sdk/src/package-format.ts. */
const SIGNATURE_BYTES = JSON.stringify({
  format: 1,
  key: "primary",
  signature: Buffer.alloc(64).toString("base64"),
}).length;

export interface PackedPlugin {
  file: string;
  id: string;
  version: string;
  size: number;
  sha256: string;
}

interface Asset {
  path: string;
  url: string;
  size: number;
  sha256: string;
  executable: boolean;
}

export interface PackOptions {
  /** Where downloaded files are kept, by their SHA-256. */
  cache: string;
  fetch?: typeof fetch;
  /** Whether to run the code once, to see that it loads. Of the community it is started. */
  load?: boolean;
  /** Ends an install that is going on. */
  signal?: AbortSignal;
  /**
   * Of the community: the tree of its folder, which is written into what is released.
   * The check has it too, or it would pass what a release cannot make.
   */
  tree?: string;
}

/**
 * Packs a plugin of ours, or one of the community, whose dependencies are installed for
 * it alone. All that packs a plugin comes here.
 */
export async function packFor(
  origin: Origin,
  folder: string,
  out: string,
  options: PackOptions,
): Promise<PackedPlugin> {
  if (origin.publisher === "phi") return packPlugin(folder, out, options);
  const work = await mkdtemp(path.join(tmpdir(), "athena-install-"));
  try {
    const copy = await installPlugin(
      folder,
      path.join(work, "plugin"),
      origin.packagesFrom,
      options.signal,
    );
    const packed = await packPlugin(copy, out, { ...options, alone: true });
    if (options.load !== false)
      await startPackage(packed.file, options).catch(async (error: Error) => {
        // So a package that cannot start is never made.
        await rm(packed.file);
        throw new Error(`it cannot be started: ${error.message}`, { cause: error });
      });
    return packed;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export async function packPlugin(
  source: string,
  out: string,
  options: PackOptions & {
    /** The folder is the copy of a community plugin: none of its code runs in here. */
    alone?: boolean;
  },
): Promise<PackedPlugin> {
  const { alone = false } = options;
  if (alone) await refuseOutside(source, [path.join(source, "athena-plugin.json")]);
  const manifest = readManifest(await readFile(path.join(source, "athena-plugin.json"), "utf8"));
  const problems = await readmeProblems(source);
  if (problems.length) throw new Error(problems.join("; "));
  await refuseLargeFiles(source);
  const stage = await mkdtemp(path.join(tmpdir(), "athena-pack-"));
  try {
    const folder = path.join(stage, "plugin");
    const { inputs } = await bundlePlugin(source, folder, {
      ...options,
      ...(alone && { load: false }),
    });
    const taken = (await readdir(folder)).find((name) => WRITTEN.has(entryKey(name)));
    if (taken) throw new Error(`${taken} is a name that the tools need for a file of their own`);
    await writeFile(
      path.join(folder, LICENSES_FILE),
      await licensesOf(inputs, alone ? source : undefined),
    );
    if (options.tree) {
      const about = { tree: options.tree, kind: pluginKind(manifest) };
      await writeFile(path.join(folder, SOURCE_FILE), sourceText(about));
    }
    await addAssets(source, folder, options);
    const zip = await zipFolder(folder);
    await mkdir(out, { recursive: true });
    const file = path.join(out, `${manifest.id}-${manifest.version}.athenapkg`);
    await writeFile(file, zip);
    return {
      file,
      id: manifest.id,
      version: manifest.version,
      size: zip.length,
      sha256: sha256(zip),
    };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function refuseLargeFiles(source: string): Promise<void> {
  for (const file of await filesIn(source, ["node_modules", "dist"]))
    if ((await stat(path.join(source, file))).size > MAX_SOURCE_FILE_BYTES)
      throw new Error(`${file} is over 5 MB: put it on a server and list it in ${ASSETS}`);
}

/** Downloads what assets.json lists into the package, and assets.json itself. */
async function addAssets(
  source: string,
  folder: string,
  { cache, fetch: ask = fetch, alone }: PackOptions & { alone?: boolean },
): Promise<void> {
  const text = await readFile(path.join(source, ASSETS), "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    },
  );
  if (text === undefined) return;
  if (alone) await refuseOutside(source, [path.join(source, ASSETS)]);
  await writeFile(path.join(folder, ASSETS), text);
  const files = [...new Set([...(await filesIn(folder)), SOURCE_FILE])];
  const taken = new Set(files.map(entryKey));
  const assets = parseAssets(text);
  for (const asset of assets) {
    if (taken.has(entryKey(asset.path)))
      throw new Error(`${ASSETS}: ${asset.path} is there already`);
    taken.add(entryKey(asset.path));
  }
  // Before any is written, since one may take the place of another there.
  const problems = entryProblems([...files, ...assets.map((asset) => asset.path)]);
  if (problems.length) throw new Error(`${ASSETS}: ${problems.join("; ")}`);
  for (const asset of assets) {
    const target = path.join(folder, asset.path);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, await assetBytes(asset, cache, ask));
    await chmod(target, asset.executable ? 0o755 : 0o644);
  }
}

function parseAssets(text: string): Asset[] {
  const refuse = (problem: string) => new Error(`${ASSETS}: ${problem}`);
  const files = (JSON.parse(text) as { files?: unknown } | null)?.files;
  if (!Array.isArray(files)) throw refuse("files must be a list");
  return files.map((value) => {
    const { path: name, url, size, sha256, executable = false } = value ?? {};
    if (
      typeof name !== "string" ||
      !/^[^\\:\0]+$/.test(name) ||
      name.split("/").some((part) => !part || part === "." || part === "..")
    )
      throw refuse(`${String(name)} is not a path in the package`);
    if (typeof url !== "string" || !isHttps(url)) throw refuse(`the url of ${name} must be https`);
    if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_PACKAGE_BYTES)
      throw refuse(`the size of ${name} must be its bytes, at most 64 MB`);
    if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256))
      throw refuse(`the sha256 of ${name} must be 64 hex digits`);
    if (typeof executable !== "boolean")
      throw refuse(`executable of ${name} must be true or false`);
    return { path: name, url, size, sha256, executable };
  });
}

const isHttps = (url: string) => URL.canParse(url) && new URL(url).protocol === "https:";

async function assetBytes(asset: Asset, cache: string, ask: typeof fetch): Promise<Uint8Array> {
  const kept = path.join(cache, asset.sha256);
  const before = await readFile(kept).catch(() => undefined);
  if (before && isAsset(before, asset)) return before;
  const response = await ask(asset.url);
  // The bytes are checked below, so a redirect may lead anywhere on https.
  if (response.url && !isHttps(response.url))
    throw new Error(`${asset.path}: redirected to an address without https`);
  if (!response.ok || !response.body)
    throw new Error(`${asset.path}: ${asset.url} answered ${response.status}`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > asset.size) break;
    chunks.push(chunk);
  }
  if (size !== asset.size) throw new Error(`${asset.path}: its size is not ${asset.size}`);
  const bytes = Buffer.concat(chunks);
  if (!isAsset(bytes, asset)) throw new Error(`${asset.path}: its SHA-256 is not ${asset.sha256}`);
  await mkdir(cache, { recursive: true });
  // Whole or not at all, also when two plugins are packed at once.
  const part = `${kept}.${process.pid}.part`;
  await writeFile(part, bytes);
  await rename(part, kept);
  return bytes;
}

const isAsset = (bytes: Uint8Array, asset: Asset) =>
  bytes.length === asset.size && sha256(bytes) === asset.sha256;

/** The files by name, with one time and only the modes 0644 and 0755. */
async function zipFolder(folder: string): Promise<Uint8Array> {
  const files = await filesIn(folder);
  const problems = entryProblems(files);
  if (problems.length) throw new Error(problems.join("; "));
  const entries: Zippable = {};
  let size = 0;
  for (const file of files) {
    const full = path.join(folder, file);
    const executable = ((await stat(full)).mode & 0o100) !== 0;
    const bytes = await readFile(full);
    size += bytes.length;
    entries[file] = [
      bytes,
      {
        level: 9,
        os: 3,
        attrs: (executable ? 0o100755 : 0o100644) * 0x10000,
        // A ZIP has no time zone: this is written as midnight everywhere.
        mtime: new Date(1980, 0, 1),
      },
    ];
  }
  // The host counts what a package unpacks to.
  if (size > MAX_PACKAGE_BYTES) throw new Error("the package's files are over 64 MB");
  const zip = zipSync(entries);
  const problem = sizeProblem(zip.length);
  if (problem) throw new Error(problem);
  return zip;
}

/** Athena counts the bytes of a package with its signature, which it gets later. */
export const sizeProblem = (size: number): string | undefined =>
  size + SIGNATURE_BYTES > MAX_PACKAGE_BYTES ? "the package is over 64 MB" : undefined;

/** The files below a folder, sorted, with `/` between the names. */
async function filesIn(folder: string, except: readonly string[] = []): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (except.includes(entry.name) || entry.name === ".DS_Store") continue;
    if (entry.isSymbolicLink())
      throw new Error(`${entry.name} is a link; a package holds only files`);
    if (entry.isDirectory())
      found.push(
        ...(await filesIn(path.join(folder, entry.name))).map((file) => `${entry.name}/${file}`),
      );
    else found.push(entry.name);
  }
  return found.sort();
}

async function allFolders(root: string, publisher: Publisher): Promise<string[]> {
  if (publisher === "phi") return pluginFolders(root, publisher);
  // Those that did not change may be too old for the tools of today.
  const repository = await readRepository(root, "main");
  return notPublished(root, repository, githubReleases(repository));
}

export async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      all: { type: "boolean" },
      out: { type: "string" },
      root: { type: "string", default: "." },
    },
  });
  const root = path.resolve(values.root);
  const sources = values.all ? await allFolders(root, await readPublisher(root)) : positionals;
  const origin = await readOrigin(root);
  // Only the community may have no plugin, before the first one.
  if (!sources.length && !(values.all && origin.publisher === "community")) {
    console.error("Usage: package <plugin folder>... | --all [--out <folder>]");
    process.exit(2);
  }
  const out = path.resolve(values.out ?? path.join(root, "dist"));
  for (const source of sources) {
    const packed = await packFor(origin, source, out, {
      cache: path.join(root, ".cache", "assets"),
    });
    console.log(
      `${path.relative(process.cwd(), packed.file)}  ${packed.size} bytes  ${packed.sha256}`,
    );
  }
}
