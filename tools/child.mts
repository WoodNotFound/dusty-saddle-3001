/**
 * Runs code of a stranger in a process of its own. That it went well is only what the
 * process says over its channel, with a word it got before that code was there, and nothing
 * it printed. One that runs tests has to end well after that too, as under `node --test`.
 *
 * This is no jail. The code has the rights of whoever starts it, and one that looks for
 * the word in its own memory finds it. So nothing secret may be where this runs, and
 * nobody may go on with a file that it could have changed.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Answers, Task } from "./in-child.mts";
import { quoted, shown } from "./words.mts";

/** So much of the end of what it printed is kept, for when it fails. */
const MAX_OUTPUT = 32 * 1024;

/** Ends what is running when this process ends. */
const running = new Set<() => void>();
const stopAll = () => running.forEach((stop) => stop());
process.on("exit", stopAll);
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const onSignal = (signal: NodeJS.Signals) => {
  stopAll();
  // Whoever else listens decides whether this process ends.
  if (process.listenerCount(signal) > 1) return;
  process.off(signal, onSignal);
  process.kill(process.pid, signal);
};

export async function inChild<K extends keyof Answers>(
  task: Extract<Task, { kind: K }>,
  options: { cwd: string; timeout: number; signal?: AbortSignal },
): Promise<Answers[K]> {
  const { cwd, timeout, signal } = options;
  signal?.throwIfAborted();
  const own = await mkdtemp(path.join(tmpdir(), "athena-child-"));
  const [HOME, TMPDIR] = [path.join(own, "home"), path.join(own, "tmp")];
  await mkdir(HOME);
  await mkdir(TMPDIR);
  // The command beside this file, compiled or not.
  const type = path.extname(import.meta.filename);
  const loader = type === ".mts" ? ["--import", import.meta.resolve("tsx")] : [];
  const child = spawn(
    process.execPath,
    [...loader, path.join(import.meta.dirname, `cli${type}`), "in-child"],
    {
      cwd,
      env: { PATH: process.env.PATH, HOME, TMPDIR },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      // A group of its own, so that what it starts ends with it.
      detached: true,
    },
  );
  const stop = () => {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      // It has ended.
    }
  };
  if (!running.size) for (const name of SIGNALS) process.on(name, onSignal);
  running.add(stop);
  let output = "";
  for (const stream of [child.stdout!, child.stderr!])
    stream.setEncoding("utf8").on("data", (text: string) => {
      output = (output + text).slice(-MAX_OUTPUT);
    });
  try {
    return (await answerOf(child, task, timeout, signal)) as Answers[K];
  } catch (error) {
    // The last lines may still be on their way.
    await Promise.race([once(child, "close").catch(() => {}), sleep(500)]);
    const text = quoted(output);
    throw new Error(`${(error as Error).message}${text && `\n${text}`}`, { cause: error });
  } finally {
    stop();
    running.delete(stop);
    if (!running.size) for (const name of SIGNALS) process.off(name, onSignal);
    for (const stream of [child.stdout!, child.stderr!]) stream.destroy();
    await rm(own, { recursive: true, force: true, maxRetries: 5 });
  }
}

function answerOf(
  child: ChildProcess,
  task: Task,
  timeout: number,
  signal?: AbortSignal,
): Promise<unknown> {
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  const token = randomUUID();
  child.on("message", (message: { token?: unknown; result?: unknown; error?: unknown } | null) => {
    if (message?.token !== token) return;
    if (message.error !== undefined) reject(new Error(shown(String(message.error))));
    else {
      result = { is: message.result };
      settle();
    }
  });
  child.on("error", reject);
  let result: { is: unknown } | undefined;
  let end: number | NodeJS.Signals | undefined;
  /** Either of the two may come first. */
  const settle = () => {
    if (!result || (task.kind === "test" && end === undefined)) return;
    if (!end) resolve(result.is);
    else reject(new Error(`it ended with ${end}, though its tests passed`));
  };
  child.on("exit", (code, signal) => {
    end = code ?? signal!;
    settle();
  });
  // It comes after the last message, also when the process ends.
  child.on("disconnect", () => result ?? reject(new Error("it ended before it was done")));
  const late = setTimeout(
    () => reject(new Error(`it was not done after ${timeout / 1000} seconds`)),
    timeout,
  );
  const abort = () => reject(signal!.reason as Error);
  signal?.addEventListener("abort", abort);
  child.send({ token, task }, (error) => error && reject(error));
  return promise.finally(() => {
    clearTimeout(late);
    signal?.removeEventListener("abort", abort);
  });
}
