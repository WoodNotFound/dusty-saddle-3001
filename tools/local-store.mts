/**
 * Serves plugins of this checkout to an Athena on this computer, as if they
 * were published, for work on both sides at once:
 *
 *   pnpm local-store                                      every plugin
 *   pnpm local-store --port 28791 plugins/a plugins/b     only these
 *
 * Whoever has the tools as a package has it as `athena-plugin local-store`.
 *
 * The key is made at the first start and stays in `.cache/` of the checkout, so
 * Athena's settings stay right. What is published is not read, and nothing else
 * is written into the repository. The plugins of the community have settings of
 * their own in Athena, as their list has.
 *
 * With `--for-parent` a program starts it: standard output gets one line,
 * `{"url","keys"}`, once the list is there, all else goes to standard error,
 * and it ends when its standard input is closed, so also when the parent is
 * killed. A plugin's code runs in this process when it is packed. What it writes
 * to descriptor 1 itself, or a program it starts, is not caught and comes before
 * that line: the parent has to take the line that parses as `{"url","keys"}`.
 */
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  type KeyObject,
} from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  publicKeyText,
  sealIndex,
  signPackage,
  type PublicKeys,
} from "@phi-ai/athena-plugin-sdk/package-format";
import { buildIndex, type PublishedPackage } from "./index.mts";
import { branchOf, readPublisher, readRepository, type Repository } from "./names.mts";
import { packFor } from "./pack.mts";
import { pluginFolders } from "./plugins.mts";
import { harmless } from "./words.mts";

/** Always the same, since Athena's settings have it. */
const DEFAULT_PORT = 28791;
const KEY_FILE = path.join(".cache", "local-store-key.pem");

export interface LocalStore {
  /** Of the list. */
  url: string;
  keys: PublicKeys;
  close(): Promise<void>;
}

export async function openLocalStore(options: {
  folders: readonly string[];
  /** 0 for any that is free. */
  port: number;
  privateKey: KeyObject;
  /** The checkout's, as it is published. */
  repository: Repository;
  /** Ends the packing, after the plugin it is at. */
  signal?: AbortSignal;
}): Promise<LocalStore> {
  const files = new Map<string, Uint8Array>();
  const server = createServer((request, response) => {
    const file = files.get(request.url ?? "");
    if (!file) response.statusCode = 404;
    response.end(file);
  });
  // First, since the address is part of the list, which is signed.
  server.listen(options.port, "127.0.0.1");
  await once(server, "listening").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EADDRINUSE") throw error;
    throw new Error(`port ${options.port} is in use: choose another with --port`);
  });
  const close = async () => {
    server.close();
    server.closeAllConnections();
    await once(server, "close");
  };
  try {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { privateKey } = options;
    const packages: PublishedPackage[] = [];
    for (const { name, bytes } of await packAll(options)) {
      const signed = signPackage(bytes, "primary", privateKey);
      files.set(`/packages/${name}`, signed);
      packages.push({ url: `${origin}/packages/${name}`, bytes: signed });
    }
    const now = new Date();
    const { index, files: shown } = buildIndex({
      packages,
      repository: options.repository,
      // These name plugins that may not be here.
      blocked: [],
      order: [],
      // Not in seconds: with the same key, Athena keeps the list it has when the
      // next one has the same number, and with it an address that may be gone.
      serial: now.getTime(),
      publishedAt: now.toISOString(),
    });
    for (const [name, bytes] of shown) files.set(`/v1/${name}`, bytes);
    const envelope = sealIndex(JSON.stringify(index), "primary", privateKey);
    files.set("/v1/index.json", Buffer.from(envelope));
    return {
      url: `${origin}/v1/index.json`,
      keys: { primary: publicKeyText(createPublicKey(privateKey)), backup: "" },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

/** The packages, not signed. They are kept in memory alone. */
async function packAll({
  folders,
  repository,
  signal,
}: Pick<Parameters<typeof openLocalStore>[0], "folders" | "repository" | "signal">): Promise<
  { name: string; bytes: Uint8Array }[]
> {
  const work = await mkdtemp(path.join(tmpdir(), "local-store-"));
  try {
    const packed: { name: string; bytes: Uint8Array }[] = [];
    for (const folder of folders) {
      signal?.throwIfAborted();
      const { file } = await packFor(repository, folder, work, {
        cache: path.join(work, "cache"),
        signal,
        fetch: (url, init) => fetch(url, { ...init, signal }),
      }).catch((error: Error) => {
        throw new Error(`${folder} cannot be packed: ${error.message}`, { cause: error });
      });
      packed.push({ name: path.basename(file), bytes: await readFile(file) });
    }
    signal?.throwIfAborted();
    return packed;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/**
 * The key in the file. A new one is made when there is none, or none that can be
 * used (`replaced`). Whoever starts at the same moment gets the same key.
 */
export async function localKey(file: string): Promise<{ key: KeyObject; replaced: boolean }> {
  const folder = path.dirname(file);
  await mkdir(folder, { recursive: true });
  const part = `${file}.${randomUUID()}.part`;
  // The key that is to replace a broken one.
  const next = `${file}.next`;
  let replaced = false;
  try {
    for (let time = 0; time < 10; time += 1) {
      const found = await keyIn(file);
      if (typeof found === "object") return { key: found, replaced };
      const { privateKey } = generateKeyPairSync("ed25519");
      await writeKey(part, privateKey);
      if (found === undefined) {
        await linkIfFree(part, file);
        continue;
      }
      // A rename also replaces a key that another start has just put there. So
      // all agree on one first, and look again whether it is still needed.
      replaced = true;
      await linkIfFree(part, next);
      const agreed = await keyIn(next);
      if (typeof agreed === "object" && (await keyIn(file)) === "broken") {
        await writeKey(part, agreed);
        await rename(part, file);
      }
      await rm(next, { force: true });
    }
  } finally {
    await rm(part, { force: true });
  }
  throw new Error(`${file} cannot be written`);
}

/** Undefined when there is no such file. */
async function keyIn(file: string): Promise<KeyObject | "broken" | undefined> {
  try {
    const { mode } = await stat(file);
    if (mode & 0o177) await chmod(file, 0o600);
    const pem = await readFile(file);
    try {
      const key = createPrivateKey(pem);
      return key.asymmetricKeyType === "ed25519" ? key : "broken";
    } catch {
      return "broken";
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function writeKey(file: string, key: KeyObject): Promise<void> {
  // A new file each time: the one before may have another name by now.
  await rm(file, { force: true });
  await writeFile(file, key.export({ type: "pkcs8", format: "pem" }), { flag: "wx", mode: 0o600 });
}

/** Gives a whole file a second name, unless something has that name. */
async function linkIfFree(from: string, to: string): Promise<void> {
  await link(from, to).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
}

/** Ends the process, once nobody wants the plugins any more. */
export async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      root: { type: "string", default: "." },
      port: { type: "string", default: String(DEFAULT_PORT) },
      "for-parent": { type: "boolean", default: false },
    },
  });
  const { root } = values;
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    console.error(
      `Usage: local-store [--port ${DEFAULT_PORT}] [--for-parent] [--root <repository>] [<plugin folder>...]`,
    );
    process.exit(2);
  }
  const stop = new AbortController();
  // Every time: pnpm hands on a Ctrl+C that the terminal sent here already.
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(name, () => stop.abort());
  // All temporary folders are made in this one, since the exits below do not wait
  // for whoever made them.
  const temporary = mkdtempSync(path.join(tmpdir(), "local-store-"));
  process.env.TMPDIR = temporary;
  process.on("exit", () => {
    try {
      rmSync(temporary, { recursive: true, force: true });
    } catch {
      // The system removes it some day.
    }
  });
  const forParent = values["for-parent"];
  const answer = process.stdout.write.bind(process.stdout);
  if (forParent) {
    // Also what a plugin prints when it is loaded.
    process.stdout.write = process.stderr.write.bind(process.stderr);
    const leave = () => stop.abort();
    process.stdin.on("end", leave).on("error", leave).resume();
  }
  // A plugin that is just being loaded may never be done.
  stop.signal.addEventListener("abort", () => setTimeout(() => process.exit(), 1000).unref());
  try {
    const publisher = await readPublisher(root);
    const repository = await readRepository(root, branchOf(publisher, undefined, {}));
    const folders = positionals.length ? positionals : pluginFolders(root, publisher);
    const setting = publisher === "phi" ? "PHI_PLUGIN_STORE" : "PHI_PLUGIN_COMMUNITY_STORE";
    const keyFile = path.join(root, KEY_FILE);
    const { key: privateKey, replaced } = await localKey(keyFile);
    if (replaced)
      console.error(
        `${keyFile} had no usable key and has a new one: Athena needs the new ${setting}_KEYS.`,
      );
    const { signal } = stop;
    const store = await openLocalStore({ folders, port, privateKey, repository, signal });
    console.log(`${folders.length} plugins. Start Athena's phi-agent with:

${setting}_URL=${store.url}
${setting}_KEYS='${JSON.stringify(store.keys)}'

They stop being served with Ctrl+C.`);
    if (forParent) answer(`${JSON.stringify({ url: store.url, keys: store.keys })}\n`);
    if (!stop.signal.aborted) await once(stop.signal, "abort");
    await store.close();
  } catch (error) {
    if (!stop.signal.aborted) {
      console.error(harmless((error as Error).message));
      process.exitCode = 1;
    }
  }
  // An open standard input, or a plugin that was loaded, would keep it alive.
  process.exit();
}

if (import.meta.main) await main(process.argv.slice(2));
