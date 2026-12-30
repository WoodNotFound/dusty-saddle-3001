#!/usr/bin/env node
/**
 * The command `athena-plugin`. Each part is loaded when it is asked for, so
 * `sign` and `publish` run without the bundler.
 */
import { harmless } from "./words.mts";

type Command = { main(argv: string[]): Promise<void> };

const COMMANDS: Record<string, () => Promise<Command>> = {
  check: () => import("./check.mts"),
  package: () => import("./pack.mts"),
  test: () => import("./test.mts"),
  rules: () => import("./rules-command.mts"),
  merge: () => import("./merge.mts"),
  release: () => import("./release.mts"),
  sign: () => import("./sign.mts"),
  publish: () => import("./publish.mts"),
  "local-store": () => import("./local-store.mts"),
  "generate-key": () => import("./generate-key.mts"),
};

const [name = "", ...argv] = process.argv.slice(2);
// Where child.mts runs code of a plugin. Nobody types it, so nobody is told of it.
if (name === "in-child") COMMANDS[name] = () => import("./in-child.mts");
if (!Object.hasOwn(COMMANDS, name)) {
  console.error(
    `Usage: athena-plugin <${Object.keys(COMMANDS).join("|")}> … [--root <repository>]`,
  );
  process.exit(2);
}
const { main } = await COMMANDS[name]!();
await main(argv).catch((error: Error) => {
  // It may have the words of a plugin in it.
  console.error(harmless(error.stack ?? String(error)));
  process.exit(1);
});
