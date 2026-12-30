import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { packageOf, workspace } from "./fixtures";
import { startPackage } from "./start.mts";

// What counts is what the package registers when it is really started, and that the
// process it runs in says so itself.

const ID = "community.ada.notes";
const TOOL = {
  name: "send",
  title: { en: "Send" },
  description: "Sends.",
  effect: "write",
  inputSchema: { type: "object" },
};
const SENDS = { contributes: { toolSummary: "Sends.", tools: [TOOL] } };
const REGISTERS = 'api.tools.register("send", async () => "sent");';

/** Starts a package with this code. */
async function start(
  t: TestContext,
  code: string,
  more: object = SENDS,
  timeout?: number,
): Promise<void> {
  const file = path.join(await workspace(t), "one.athenapkg");
  await writeFile(
    file,
    packageOf(ID, "1.0.0", { "index.mjs": code }, { main: "index.mjs", ...more }),
  );
  await startPackage(file, { timeout });
}
/** Whether the process with the number in this file is gone, or soon is. */
async function hasEnded(file: string): Promise<void> {
  const pid = Number(await readFile(file, "utf8"));
  const lives = () => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  for (let time = 0; lives() && time < 50; time += 1) await sleep(100);
  assert.equal(lives(), false);
}

const activate = (code: string) => `export async function activate(api) { ${code} }`;

test("a package that registers all it declares starts", async (t) => {
  await start(t, activate(REGISTERS));
  await start(t, activate(""), {});
  const source = {
    id: "tasks",
    name: { en: "Tasks" },
    auth: { type: "fields", fields: { key: { type: "secret", label: { en: "Key" } } } },
    actions: [{ ...TOOL, name: "find", effect: "read" }],
  };
  const own = {
    engines: { athenaPluginApi: "^1.2.0" },
    contributes: { toolSummary: "Finds.", sources: [source] },
  };
  const register =
    'api.sources.register("tasks", { async identify() {}, actions: { find() {} } });';
  await start(t, activate(register), own);
  await assert.rejects(start(t, activate(""), own), /it declares tasks and does not register it/);
  await assert.rejects(
    start(t, "export const activate = process.exit.bind(null, 0);", own),
    /ended/,
  );
});

test("a package fails when it does not say itself that it started", async (t) => {
  for (const [code, words] of [
    [`process.exit(0);\n${activate(REGISTERS)}`, /it ended before it was done/],
    [activate(`${REGISTERS} process.exit(0);`), /it ended before it was done/],
    [activate(`${REGISTERS} process.disconnect(); await new Promise(() => {});`), /it ended/],
    [activate(""), /it declares send and does not register it/],
    [activate("throw new Error('no\\n::error::way');"), /"no\\n::error::way"/],
    [activate('api.tools.register("other", () => {});'), /tool_not_declared/],
    ["export const other = 1;", /it has no activate\(\)/],
    ["import 'not-there';", /not-there/],
  ] as const)
    await assert.rejects(start(t, code), words, code);
});

test("one that never returns is ended, with all it started", async (t) => {
  const pid = path.join(await workspace(t), "pid");
  const starts = `
    import { spawn } from "node:child_process";
    import { writeFileSync } from "node:fs";
    const { pid } = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    writeFileSync(${JSON.stringify(pid)}, String(pid));
  `;
  for (const code of [
    activate("await new Promise((done) => setTimeout(done, 1e9));"),
    activate("for (;;);"),
  ])
    await assert.rejects(start(t, `${starts}\n${code}`, SENDS, 5000), /not done after 5 seconds/);
  // Also when all is well.
  await start(t, `${starts}\n${activate(REGISTERS)}`);
  await hasEnded(pid);
});

test("a package ends with whoever started it", async (t) => {
  const root = await workspace(t);
  const [pid, file] = [path.join(root, "pid"), path.join(root, "one.athenapkg")];
  const code = `import { writeFileSync } from "node:fs";
    writeFileSync(${JSON.stringify(pid)}, String(process.pid));\n${activate("for (;;);")}`;
  await writeFile(file, packageOf(ID, "1.0.0", { "index.mjs": code }, { main: "index.mjs" }));
  const starts = path.join(root, "starts.mts");
  await writeFile(
    starts,
    `import { startPackage } from ${JSON.stringify(import.meta.resolve("./start.mts"))};
     await startPackage(${JSON.stringify(file)});`,
  );
  const command = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), starts], {
    stdio: "ignore",
    env: { ...process.env, TMPDIR: root },
  });
  const end = once(command, "exit");
  while (!existsSync(pid)) await sleep(50);
  command.kill("SIGTERM");
  assert.deepEqual(await end, [null, "SIGTERM"]);
  await hasEnded(pid);
});

test("what a package prints or sends is not taken for its result", async (t) => {
  const result = { providers: [], tools: ["send"], sources: [], channels: [] };
  const said = JSON.stringify({ result });
  for (const code of [
    `console.log(${JSON.stringify(said)}); process.exit(0);`,
    `process.send(${said}); process.exit(0);`,
    `process.send({ ...${said}, token: "" }); process.exit(0);`,
    `process.send(null); process.send("x"); process.send({ token: undefined }); process.exit(0);`,
    // It is given once, before this code is there.
    `process.on("message", (one) => process.send({ ...one, ...${said} }));
     await new Promise((done) => setTimeout(done, 200)); process.exit(0);`,
  ])
    await assert.rejects(start(t, activate(code)), /it ended before it was done/, code);
});

test("a package is told nothing of the process that starts it", async (t) => {
  process.env.HARMLESS_FOR_TESTS = "x";
  t.after(() => delete process.env.HARMLESS_FOR_TESTS);
  const out = path.join(await workspace(t), "env.json");
  await start(
    t,
    `import { writeFileSync } from "node:fs";
     import { homedir, tmpdir } from "node:os";
     ${activate(`${REGISTERS}
       const { env, argv, execArgv } = process;
       const seen = { env, argv, execArgv, home: homedir(), temporary: tmpdir() };
       writeFileSync(${JSON.stringify(out)}, JSON.stringify(seen));`)}`,
  );
  const { env, argv, execArgv, home, temporary } = JSON.parse(await readFile(out, "utf8"));
  // macOS adds one itself.
  const names = Object.keys(env).filter((name) => !/^(?:__CF|NODE_CHANNEL|TSX)/.test(name));
  assert.deepEqual(names.sort(), ["HOME", "PATH", "TMPDIR"]);
  assert.notEqual(home, process.env.HOME);
  assert.notEqual(temporary, process.env.TMPDIR);
  assert.doesNotMatch(JSON.stringify([argv, execArgv]), /[0-9a-f]{8}-[0-9a-f]{4}/);
});

test("the output of a package is shown when it fails, and gives a workflow no command", async (t) => {
  const code = activate(
    'console.log("one\\n::add-mask::x"); console.error("two"); throw new Error("no");',
  );
  await assert.rejects(start(t, code), (error: Error) => {
    assert.match(error.message, /^no\n/);
    assert.match(error.message, /^ {2}\| ::add-mask::x$/m);
    assert.match(error.message, /^ {2}\| two$/m);
    return true;
  });
  const long = activate(
    'console.log("x".repeat(5e6)); console.log("the end"); throw new Error("no");',
  );
  await assert.rejects(start(t, long), (error: Error) => {
    assert.ok(error.message.length < 100_000);
    return /the end/.test(error.message);
  });
});
