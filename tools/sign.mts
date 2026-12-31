/**
 * The one step that has the private key:
 *
 *   PLUGIN_SIGNING_KEY=… node tools/dist/sign.mjs <work folder> --other-blocked <file>
 *
 * The file is the `blocked.json` the other branch has now, or `[]` when there is
 * no such branch: what is blocked on one branch is signed on none, and not
 * listed for the first time either. The community's repository has no other
 * branch, and there the option is refused.
 *
 * It signs the packages in `unsigned/`, makes the list and signs that. It
 * installs nothing and runs no plugin. `tools/dist/sign.mjs` is this file with
 * what it imports, so that nothing has to be downloaded where the key is.
 */
import { createPrivateKey, type KeyObject } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  checkPackage,
  sealIndex,
  signPackage,
  type KeyName,
} from "@phi-ai/athena-plugin-sdk/package-format";
import type { StoreIndex } from "@phi-ai/athena-plugin-sdk/store-index";
import {
  blockedOn,
  buildIndex,
  goneButNotBlocked,
  identityOf,
  mayNotBeSigned,
  notSigned,
  packagesIn,
  parseBlocked,
  readOtherBlocked,
  readPackage,
  sha256,
  type BlockedEntry,
  type PublishedPackage,
} from "./index.mts";
import {
  downloadUrl,
  fileOf,
  isOwnId,
  publishingBranch,
  readPublisher,
  readRepository,
  type Publisher,
  type Repository,
} from "./names.mts";
import {
  mayReplace,
  onlineList,
  readApproved,
  readKeys,
  readPublishedPackage,
  refuseBlockedOffers,
  whoSigned,
  type OurKeys,
} from "./online.mts";
import { folderName, idProblems, packedManifest, pluginFolders } from "./plugins.mts";
import { SOURCE_FILE, sourceOf, treeHere } from "./source.mts";

export async function signRelease(options: {
  /** Has `published/` and `unsigned/`; gets `signed/` and `site/`. */
  work: string;
  /** The checkout, which says what may be signed. */
  root: string;
  repository: Repository;
  key: KeyName;
  privateKey: KeyObject;
  keys: OurKeys;
  /** What the other branch has in its blocked.json now. Nothing of it is listed. */
  otherBlocked: readonly BlockedEntry[];
  /** The list people get now, or undefined when there is none. */
  online: string | undefined;
  now?: Date;
}): Promise<StoreIndex> {
  const { work, root, repository, key, privateKey, keys, now = new Date() } = options;
  const { publisher } = repository;
  if (!keys.current[key]) throw new Error(`keys.json has no ${key} key: sign with backup`);
  const json = async (name: string) => JSON.parse(await readFile(path.join(root, name), "utf8"));
  const blocked = parseBlocked(await json("blocked.json"), publisher);
  // The own file has entries for the other branch too, which may lack them by now.
  const onAnyBranch = [...blocked, ...options.otherBlocked];
  const approved = await readApproved(root, publisher);
  const sources = await sourcesOf(root, publisher);
  const withSource = new Set(sources.keys());
  const packages: PublishedPackage[] = [];
  const released: { id: string; version: string }[] = [];
  for (const { file, bytes } of await packagesIn(work, "published")) {
    const { id, version } = named(file, bytes);
    // What is online already came back through a step without the key.
    const signer = whoSigned({ id, version, bytes }, keys, approved);
    if (!signer) throw new Error(`${file} is published but not signed by us`);
    // One that a lost key signed is left out below; no entry of blocked.json could name it.
    if (isOwnId(publisher, id)) released.push({ id, version });
    else if (signer === "current") throw new Error(`${id} belongs to nobody who may publish here`);
    const source = sources.get(id);
    if (source?.version === version) {
      if (signer === "retired")
        throw new Error(
          `${id} ${version} is signed with a retired key: raise its version` +
            (publisher === "community" ? ", or name it in approved-packages.json" : ""),
        );
      sources.delete(id);
    }
    const url = downloadUrl(repository, id, version);
    if (readPublishedPackage(repository, { url, bytes, id, version }, signer))
      packages.push({ url, bytes, ...(signer === "retired" && { unusable: true }) });
  }
  // Its last version may have been released after the pull request was checked.
  const gone = goneButNotBlocked(released, (id) => withSource.has(id), blocked);
  if (publisher === "community" && gone.length) throw new Error(gone.join("\n"));
  const signed = path.join(work, "signed");
  await rm(signed, { recursive: true, force: true });
  await mkdir(signed, { recursive: true });
  for (const { file, bytes } of await packagesIn(work, "unsigned")) {
    const { id, version } = named(file, bytes);
    const source = sources.get(id);
    if (!source) throw new Error(`${file} is not of a plugin that is new here`);
    if (mayNotBeSigned(onAnyBranch, id, version))
      throw new Error(`${id} ${version} ${notSigned(publisher)}`);
    await refuseOthers(file, bytes, source);
    if (publisher === "community") await refuseOtherTree(root, file, bytes, source);
    sources.delete(id);
    const result = signPackage(bytes, key, privateKey);
    const check = checkPackage(result, keys.current);
    if (check.state !== "signed" || check.key !== key)
      throw new Error(`the private key is not the one of ${key} in keys.json`);
    packages.push({ url: downloadUrl(repository, id, version), bytes: result });
    await writeFile(path.join(signed, file), result);
  }
  if (sources.size) throw new Error(`no package came of ${[...sources.keys()].join(", ")}`);
  const { index, files } = buildIndex({
    packages,
    released,
    repository,
    blocked: blockedOn(blocked, repository.branch),
    // The community's list goes by the ids.
    order: publisher === "phi" ? await json("order.json") : [],
    // Always above the one before, whatever that was.
    serial: Math.floor(now.getTime() / 1000),
    publishedAt: now.toISOString(),
  });
  const envelope = sealIndex(JSON.stringify(index), key, privateKey);
  mayReplace(options.online, envelope, keys);
  refuseBlockedOffers(options.online, envelope, keys, repository, onAnyBranch);
  const site = path.join(work, "site");
  await rm(site, { recursive: true, force: true });
  for (const [name, bytes] of [...files, ["index.json", Buffer.from(envelope)] as const]) {
    const target = path.join(site, "v1", name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes);
  }
  return index;
}

interface Source {
  folder: string;
  version: string;
  manifest: string;
}

async function sourcesOf(root: string, publisher: Publisher): Promise<Map<string, Source>> {
  const sources = new Map<string, Source>();
  for (const folder of pluginFolders(root, publisher)) {
    const manifest = packedManifest(
      await readFile(path.join(folder, "athena-plugin.json"), "utf8"),
    );
    const { id, version } = JSON.parse(manifest);
    const problems = idProblems(root, folder, publisher, id);
    if (problems.length) throw new Error(`${folderName(root, folder)}: ${problems.join("; ")}`);
    sources.set(id, { folder, version, manifest });
  }
  return sources;
}

/** What the file holds, which must be what it is called. */
function named(file: string, bytes: Uint8Array) {
  const { id, version } = identityOf({ url: file, bytes });
  if (file !== fileOf(id, version)) throw new Error(`${file} holds ${id} ${version}`);
  return { id, version };
}

/**
 * The step before runs code of our dependencies. What can be compared with the
 * reviewed source is: all but the code, which would have to be built again.
 */
async function refuseOthers(file: string, bytes: Uint8Array, source: Source): Promise<void> {
  const { manifestText, entry } = readPackage({ url: file, bytes });
  if (manifestText !== source.manifest)
    throw new Error(`the manifest in ${file} is not the one of its source`);
  for (const [name, hash] of Object.entries(entry.files)) {
    const same = await readFile(path.join(source.folder, name)).catch(() => undefined);
    if (!same || sha256(same) !== hash)
      throw new Error(`${name} in ${file} is not the one of its source`);
  }
}

/**
 * The next releases go by what the package says of its source, so it has to be right.
 * Its manifest is the reviewed one: `refuseOthers`.
 */
async function refuseOtherTree(
  root: string,
  file: string,
  bytes: Uint8Array,
  { folder }: Source,
): Promise<void> {
  const { tree, kind } = sourceOf({ url: file, bytes });
  const { stands } = readPackage({ url: file, bytes });
  if (tree !== (await treeHere(root, folder)) || kind !== stands.kind)
    throw new Error(`${SOURCE_FILE} in ${file} is not the one of its source`);
}

export async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      key: { type: "string", default: "primary" },
      root: { type: "string", default: "." },
      branch: { type: "string" },
      "other-blocked": { type: "string" },
    },
  });
  const [work] = positionals;
  const pem = process.env.PLUGIN_SIGNING_KEY;
  const other = values["other-blocked"];
  const publisher = await readPublisher(values.root);
  const hasOther = publisher === "phi";
  if (
    !work ||
    !pem ||
    hasOther !== Boolean(other) ||
    (values.key !== "primary" && values.key !== "backup")
  ) {
    console.error(
      hasOther
        ? "Usage: PLUGIN_SIGNING_KEY=<pem> sign <work folder> --other-blocked <file> [--key primary|backup] [--branch staging|main]"
        : "Usage: PLUGIN_SIGNING_KEY=<pem> sign <work folder> [--key primary|backup] [--branch main]",
    );
    process.exit(2);
  }
  const repository = await readRepository(values.root, publishingBranch(publisher, values.branch));
  // Or the list would name packages in another repository.
  const here = process.env.GITHUB_REPOSITORY;
  if (here && here.toLowerCase() !== repository.name.toLowerCase())
    throw new Error(`repository.json names ${repository.name}, not ${here}`);
  const index = await signRelease({
    work,
    repository,
    root: values.root,
    key: values.key,
    privateKey: createPrivateKey(pem),
    keys: await readKeys(values.root, repository),
    otherBlocked: other ? await readOtherBlocked(other) : [],
    online: await onlineList(repository),
  });
  console.log(`List ${index.serial} with ${index.plugins.length} plugins.`);
}
