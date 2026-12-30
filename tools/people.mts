/**
 * Who may change what: `maintainers.json` has us, and `owners.json` in the folder of an
 * author has those whose plugins these are. People are told apart by GitHub's number
 * alone. A name can be given up, and then it is somebody else's.
 */

export interface Person {
  /** For whoever reads the file. */
  login: string;
  id: number;
}

/** `[{ "login": "someone", "id": 1234567 }]` */
export const parseMaintainers = (text: string): Person[] =>
  people("maintainers.json", read("maintainers.json", text));

/** `{ "owners": [{ "login": "someone", "id": 1234567 }] }` */
export function parseOwners(text: string): Person[] {
  const value = read("owners.json", text) as { owners?: unknown } | null;
  if (Object.keys(value ?? {}).join() !== "owners")
    throw new Error("owners.json must have owners, and nothing else");
  return people("owners.json", value!.owners);
}

function read(file: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${file} is not JSON`);
  }
}

function people(file: string, value: unknown): Person[] {
  if (!Array.isArray(value) || !value.length) throw new Error(`${file} needs a list of people`);
  const seen = new Set<number>();
  return value.map((item: Partial<Person> | null) => {
    const { login, id, ...others } = item ?? {};
    if (
      typeof login !== "string" ||
      !/^[\w-]{1,100}$/.test(login) ||
      !Number.isSafeInteger(id) ||
      id! <= 0 ||
      Object.keys(others).length
    )
      throw new Error(`${file} needs a login and an id of each person, and nothing else`);
    if (seen.has(id!)) throw new Error(`${file}: ${id} is there twice`);
    seen.add(id!);
    return { login, id: id! };
  });
}
