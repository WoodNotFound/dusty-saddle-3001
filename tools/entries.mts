/** The names of the files of a package, held to what Athena does when it unpacks one. */
import { MAX_PACKAGE_FILES } from "@phi-ai/athena-plugin-sdk/package-format";
import { shown } from "./words.mts";

/**
 * What a disk takes for one name, and well below what any system takes for a path. A
 * checkout stops at a longer one, and with it every release.
 */
const [MAX_NAME_BYTES, MAX_PATH_BYTES] = [255, 512];

/** Two names with the same key are one file, or one folder, on many computers. */
export const entryKey = (name: string): string => name.normalize("NFC").toLowerCase();

/** What stops Athena, or is another file on another computer. Folders count as well. */
export function entryProblems(files: readonly string[]): string[] {
  const problems = new Set<string>();
  const entries = new Map<string, { name: string; isFolder: boolean }>();
  for (const file of files) {
    if (!isName(file)) {
      problems.add(`${shown(file) || '""'} is no name for a file of a plugin`);
      continue;
    }
    const parts = file.split("/");
    const start = `${shown([...file].slice(0, 40).join(""))}…`;
    if (parts.some((part) => Buffer.byteLength(part) > MAX_NAME_BYTES))
      problems.add(`${start} has a name of over ${MAX_NAME_BYTES} bytes`);
    else if (Buffer.byteLength(file) > MAX_PATH_BYTES)
      problems.add(`${start} is a path of over ${MAX_PATH_BYTES} bytes`);
    for (let end = 1; end <= parts.length; end++) {
      const name = parts.slice(0, end).join("/");
      const isFolder = end < parts.length;
      const before = entries.get(entryKey(name));
      if (!before) entries.set(entryKey(name), { name, isFolder });
      else if (before.name !== name || !before.isFolder || !isFolder) {
        problems.add(`${before.name} and ${name} are the same name on many computers`);
        break;
      }
    }
  }
  if (entries.size > MAX_PACKAGE_FILES)
    problems.add(
      `there are ${entries.size} files and folders, and Athena takes ${MAX_PACKAGE_FILES}`,
    );
  return [...problems];
}

/** Whether Athena unpacks it. What a Mac adds beside a file is left out there. */
const isName = (file: string): boolean =>
  file.isWellFormed() &&
  !/[\\\p{Cc}\ufffd]/u.test(file) &&
  !/^(?:[a-z]:|__MACOSX(?:\/|$))/i.test(file) &&
  file.split("/").every((part) => part && part !== "." && part !== ".." && !part.startsWith("._"));
