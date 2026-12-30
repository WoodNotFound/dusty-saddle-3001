/** Whether a community plugin could be taken for one of ours. */
import type { PluginManifest } from "@phi-ai/athena-plugin-sdk/athena-plugin";
import type { StoreIndex } from "@phi-ai/athena-plugin-sdk/store-index";
import { MAX_INDEX_BYTES } from "@phi-ai/athena-plugin-sdk/package-format";
import { isClose, isSame } from "./names-alike.mts";
import type { OfficialList } from "./names.mts";
import { openList } from "./online.mts";
import { shown } from "./words.mts";

/** All our lists as one. Throws when one of them cannot be had, or is not signed by us. */
export async function readOfficial(
  lists: readonly OfficialList[],
  ask: typeof fetch = fetch,
): Promise<StoreIndex> {
  const all = await Promise.all(
    lists.map(async ({ list, keys }) => {
      const response = await ask(list);
      if (!response.ok) throw new Error(`our own list ${list} answered ${response.status}`);
      const text = await response.text();
      if (Buffer.byteLength(text) > MAX_INDEX_BYTES)
        throw new Error(`our own list ${list} is over 5 MB`);
      try {
        return openList(text, keys).index;
      } catch (error) {
        throw new Error(`our own list ${list} cannot be used: ${(error as Error).message}`, {
          cause: error,
        });
      }
    }),
  );
  return { ...all[0]!, plugins: all.flatMap(({ plugins }) => plugins) };
}

/** In any language, and in any version that is offered. */
export function likeOurs(
  { meta }: PluginManifest,
  /** The SHA-256 of its icon. */
  icon: string,
  official: StoreIndex,
): { problems: string[]; notes: string[] } {
  const problems = new Set<string>();
  const notes = new Set<string>();
  const names = [...new Set(Object.values(meta.name))];
  for (const { id, versions } of official.plugins)
    for (const version of versions) {
      if ([version.files["icon.svg"], version.files["icon.png"]].includes(icon))
        problems.add(`its icon is that of ${id}`);
      for (const ours of Object.values(version.meta.name))
        for (const name of names)
          if (isSame(name, ours))
            problems.add(`its name ${shown(name)} looks like ${ours} of ${id}`);
          else if (isClose(name, ours))
            notes.add(`its name ${shown(name)} is close to ${ours} of ${id}`);
    }
  return { problems: [...problems], notes: [...notes] };
}
