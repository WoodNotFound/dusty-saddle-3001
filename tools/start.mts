/** Starts a package as Athena would, and looks at what it registers. */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { unzipSync } from "fflate";
import {
  ManifestError,
  ownSourceOf,
  parseManifest,
  providersOf,
  type PluginManifest,
} from "@phi-ai/athena-plugin-sdk/athena-plugin";
import { inChild } from "./child.mts";
import type { Answers } from "./in-child.mts";

/** Athena waits for ten seconds. This has to start a process first. */
const TIMEOUT = 60_000;

/** Throws when the package does not start, or does not register all that it declares. */
export async function startPackage(
  file: string,
  { timeout = TIMEOUT, signal }: { timeout?: number; signal?: AbortSignal } = {},
): Promise<void> {
  const work = await mkdtemp(path.join(await realpath(tmpdir()), "athena-start-"));
  try {
    for (const [name, bytes] of Object.entries(unzipSync(await readFile(file)))) {
      await mkdir(path.dirname(path.join(work, name)), { recursive: true });
      await writeFile(path.join(work, name), bytes);
    }
    const text = await readFile(path.join(work, "athena-plugin.json"), "utf8");
    // As a package of somebody else than us.
    const parsed = parseManifest(JSON.parse(text), { mode: "install" });
    if (parsed instanceof ManifestError) throw new Error(`athena-plugin.json: ${parsed.message}`);
    const { manifest } = parsed;
    const task = { kind: "start", folder: work, manifest } as const;
    const registered = await inChild(task, { cwd: work, timeout, signal });
    const missing = Object.entries(declaredIn(manifest)).flatMap(([what, names]) =>
      names.filter((name) => !registered[what as keyof Answers["start"]].includes(name)),
    );
    if (missing.length)
      throw new Error(`it declares ${missing.join(", ")} and does not register it`);
  } finally {
    await rm(work, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** What it registers and does not declare is an error already when it does that. */
const declaredIn = (manifest: PluginManifest): Answers["start"] => ({
  providers: providersOf(manifest).map(({ id }) => id),
  tools: (manifest.contributes.tools ?? []).map(({ name }) => name),
  sources: [ownSourceOf(manifest)?.id ?? []].flat(),
  channels: (manifest.contributes.imChannels ?? []).map(({ id }) => id ?? manifest.id),
});
