/** The other end of child.mts: the only process that code of a stranger runs in. */
import { once } from "node:events";
import path from "node:path";
import { run } from "node:test";
import { spec } from "node:test/reporters";
import { pathToFileURL } from "node:url";
import type { AthenaPlugin, PluginManifest } from "@phi-ai/athena-plugin-sdk/athena-plugin";
import { createTestApi } from "@phi-ai/athena-plugin-sdk/testing";

export type Task =
  /** Starts an unpacked package. */
  | { kind: "start"; folder: string; manifest: PluginManifest }
  /** Runs a file with tests. */
  | { kind: "test"; file: string };

export interface Answers {
  /** What it registered, by name. */
  start: Record<"providers" | "tools" | "sources" | "channels", string[]>;
  /** Only when all went well. */
  test: { passed: number };
}

const load = (file: string): Promise<unknown> => import(pathToFileURL(file).href);

const DO: { [K in keyof Answers]: (task: Extract<Task, { kind: K }>) => Promise<Answers[K]> } = {
  async start({ folder, manifest }) {
    const { activate } = (await load(path.join(folder, manifest.main!))) as Partial<AthenaPlugin>;
    if (typeof activate !== "function") throw new Error("it has no activate()");
    const { api, ...registered } = createTestApi({
      manifest,
      fetch: async () => {
        throw new Error("a plugin asks nobody while it starts");
      },
    });
    await activate(api);
    const names = (map: ReadonlyMap<string, unknown>) => [...map.keys()];
    return {
      providers: names(registered.providers),
      tools: names(registered.tools),
      sources: names(registered.sources),
      channels: names(registered.channels),
    };
  },
  async test({ file }) {
    process.setSourceMapsEnabled(true);
    const uncaught = watchErrors();
    let summary: {
      success: boolean;
      counts: Record<"tests" | "passed" | "skipped" | "todo", number>;
    };
    // In this process, or whatever the tests start would be in another group.
    const results = run({ files: [file], isolation: "none" });
    results.on("test:summary", (event) => {
      // There may be one for the file as well.
      if (event.file === undefined) summary = event;
    });
    // A file without a test counts as one that passed, by its own name.
    let isEmpty = false;
    results.on("test:pass", ({ name }) => (isEmpty ||= name === file));
    // A hook of the whole file that fails has that name too, and the summary leaves it out.
    let isBroken = false;
    results.on("test:fail", ({ name, details }) => {
      if (name === file) isBroken = true;
      // It came in a test, which may be one that is allowed to fail.
      else uncaught.errors.delete((details.error as Error).cause);
    });
    for await (const text of results.compose(spec)) process.stdout.write(text);
    // An error that ended the file is thrown once more. It is loaded already, so nothing
    // runs again.
    await load(file);
    await nothingLeft();
    const { success, counts } = summary!;
    const { tests, passed, skipped, todo } = counts;
    const failed = tests - passed - skipped - todo;
    if (failed) throw new Error(`${failed} of ${tests} tests failed`);
    for (const error of uncaught.errors) console.error(error);
    if (!success || isBroken || uncaught.errors.size)
      throw new Error("an error came outside of a test");
    uncaught.isLate = true;
    if (!passed || isEmpty) throw new Error("no test passed: there has to be one");
    return { passed };
  },
};

/**
 * Every error that nobody caught, whatever else listens. What the runner of Node says of one
 * depends on its version: that of 24.23 counts it for a test that it never reports.
 */
function watchErrors() {
  const uncaught = { errors: new Set<unknown>(), isLate: false };
  const add = (error: unknown) => {
    uncaught.errors.add(error);
    // The answer is on its way already, and child.mts looks at this as well.
    if (!uncaught.isLate) return;
    console.error(error);
    process.exitCode = 1;
  };
  process.on("uncaughtExceptionMonitor", add);
  process.on("unhandledRejection", add);
  return uncaught;
}

/** Waits until this process would end by itself. */
async function nothingLeft(): Promise<void> {
  const end = once(process, "beforeExit");
  // Node says it again only when something happened since the last time.
  setImmediate(() => {});
  await end;
}

export async function main(): Promise<void> {
  if (!process.send) {
    console.error("This is for the other commands alone.");
    process.exit(2);
  }
  // Before any other code is here.
  const send = process.send.bind(process);
  const [{ token, task }] = (await once(process, "message")) as [{ token: string; task: Task }];
  // The one that asked is gone.
  process.on("disconnect", () => process.exit(1));
  // Tests are done when nothing is left to wait for, and this would be something.
  process.channel?.unref();
  try {
    send({ token, result: await DO[task.kind](task as never) });
  } catch (error) {
    send({ token, error: error instanceof Error ? error.message : String(error) });
  }
}
