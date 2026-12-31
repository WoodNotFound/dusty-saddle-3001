/**
 * `release/locked.json` of the tools package: the checksums of all that comes with the
 * tools, from the lockfile of this repository. The community's rules compare its own
 * lockfile with them, in `tools-package.mts`.
 */
import { checksumsOf, documentsOf, withoutPeers } from "./lockfile.mts";
import type { Locked } from "./tools-package.mts";

type Dependencies = Record<string, string>;
interface Lockfile {
  importers: Record<string, { dependencies?: Record<string, { version: string }> }>;
  snapshots: Record<
    string,
    { dependencies?: Dependencies; optionalDependencies?: Dependencies } | undefined
  >;
}

/** Of the dependencies of the folder `tools`, and of theirs, for every computer. */
export function lockedOf(lockfile: string): Locked {
  const documents = documentsOf(lockfile);
  const own = documents.pop();
  const { importers, snapshots } = own as Lockfile;
  const checksums = checksumsOf(own);
  const packages: Record<string, string> = {};
  const seen = new Set<string>();
  const add = (dependencies: Dependencies = {}) => {
    for (const [name, version] of Object.entries(dependencies)) {
      // Under another name it says the whole one.
      const id = Object.hasOwn(snapshots, version) ? version : `${name}@${version}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const checksum = checksums[withoutPeers(id)];
      if (!checksum) throw new Error(`pnpm-lock.yaml has no checksum of ${id}`);
      packages[withoutPeers(id)] = checksum;
      add(snapshots[id]?.dependencies);
      add(snapshots[id]?.optionalDependencies);
    }
  };
  add(
    Object.fromEntries(
      Object.entries(importers.tools?.dependencies ?? {}).map(([name, { version }]) => [
        name,
        version,
      ]),
    ),
  );
  return { packages, pnpm: Object.assign({}, ...documents.map(checksumsOf)) };
}
