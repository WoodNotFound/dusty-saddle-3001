import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import path from "node:path";
import * as runner from "node:test";
import { test, type TestContext } from "node:test";
import { manifestOf, workspace, writePlugin, type Files } from "./fixtures";
import { NO_DEPENDENCIES } from "./registry-fixtures";
import { testPlugin } from "./test.mts";

// The tests of a community plugin, each file in a process of its own.

const HEAD = 'import assert from "node:assert/strict";\nimport { test } from "node:test";\n';
const PASSES = 'test("one", () => assert.ok(true));\n';

async function run(t: TestContext, files: Files, timeout?: number): Promise<string[]> {
  const root = await workspace(t);
  await writePlugin(root, "notes", manifestOf("community.ada.notes"), {
    ...NO_DEPENDENCIES,
    ...files,
  });
  const folder = path.join(root, "notes");
  const before = await readdir(folder, { recursive: true });
  try {
    return await testPlugin([], folder, { cache: path.join(root, "cache"), timeout });
  } finally {
    assert.deepEqual(await readdir(folder, { recursive: true }), before);
  }
}

test("the tests of a plugin run from its TypeScript, wherever they are", async (t) => {
  const files = {
    "src/words.ts": 'export type Word = string;\nexport const word: Word = "yes";\n',
    "src/words.test.ts": `${HEAD}import { readFileSync } from "node:fs";
import { word, type Word } from "./words";
test("a word", () => assert.equal(word satisfies Word, "yes"));
test("a file beside it", () =>
  assert.equal(readFileSync(new URL("./fixture.txt", import.meta.url), "utf8"), "here"));
`,
    "src/fixture.txt": "here",
    "tests/more.test.mts": HEAD + PASSES,
    "tests/plain.test.js": HEAD + PASSES,
    // Run once: there would be a folder already.
    "tests/once.test.js": `${HEAD}import { mkdirSync } from "node:fs";\nmkdirSync("once");\n${PASSES}`,
    "tests/no-test.ts": "throw new Error('nobody asked for this');",
  };
  assert.deepEqual((await run(t, files)).sort(), [
    "src/words.test.ts: 2 passed",
    "tests/more.test.mts: 1 passed",
    "tests/once.test.js: 1 passed",
    "tests/plain.test.js: 1 passed",
  ]);
});

test("a plugin whose tests do not say themselves that they passed fails", async (t) => {
  const file = "src/index.test.ts";
  for (const [code, words] of [
    [undefined, /^Error: it has no test: /],
    ["", /src\/index\.test\.ts: no test passed/],
    ['test.skip("one", () => {});', /src\/index\.test\.ts: no test passed/],
    [
      'test("one", () => assert.ok(false, "it broke"));',
      /src\/index\.test\.ts: 1 of 1 .*it broke/s,
    ],
    [
      `${PASSES}setTimeout(() => { throw new Error("it was late"); }, 50);`,
      /src\/index\.test\.ts: an error came outside of a test.*it was late/s,
    ],
    [`${PASSES}throw new Error("at the end");`, /src\/index\.test\.ts: .*at the end/],
    [
      `${PASSES}await new Promise((done) => setTimeout(done, 20));\nthrow new Error("at the end");`,
      /src\/index\.test\.ts: .*at the end/,
    ],
    [
      `${PASSES}Promise.reject(new Error("nobody waits"));`,
      /src\/index\.test\.ts: an error came outside of a test.*nobody waits/s,
    ],
    [
      `import { after } from "node:test";\n${PASSES}after(() => { throw new Error("no end"); });`,
      /src\/index\.test\.ts: an error came outside of a test.*no end/s,
    ],
    [
      `${PASSES}test("two", () => process.exit(0));\n${PASSES}`,
      /src\/index\.test\.ts: it ended before/,
    ],
    [`${PASSES}test("two", () => process.exit(0));`, /src\/index\.test\.ts: it ended before/],
    [`${PASSES}process.exit(0);`, /src\/index\.test\.ts: it ended before/],
    [
      `${PASSES}test("two", async () => { console.log("# pass 2"); process.exit(0); });`,
      /it ended/,
    ],
    [`import "../../secret";`, /secret/],
    ["this is no code", /src\/index\.test\.ts/],
  ] as const)
    await assert.rejects(
      run(t, { [file]: code === undefined ? undefined : HEAD + code }),
      words,
      code,
    );
  const never = 'test("one", () => new Promise((done) => setTimeout(done, 1e9)));';
  await assert.rejects(run(t, { [file]: HEAD + never }, 5000), /not done after 5 seconds/);
});

// Each fails under `node --test`. What the runner itself says of them depends on its version.
test("an error counts until the process of a test file has ended", async (t) => {
  const late = (code: string) => `setTimeout(() => { ${code} }, 50);`;
  const outside = "an error came outside of a test";
  for (const [code, words] of [
    [late('throw new Error("in a timer");'), `${outside}.*in a timer`],
    [late('Promise.reject(new Error("in a promise"));'), `${outside}.*in a promise`],
    [late(late('throw new Error("much later");')), `${outside}.*much later`],
    [late("throw undefined;"), outside],
    [
      `process.once("beforeExit", () => { ${late('throw new Error("nearly over");')} });`,
      "nearly over",
    ],
    [
      'process.on("exit", () => { throw new Error("at the exit"); });',
      "it ended with .*at the exit",
    ],
    ["process.exitCode = 3;", "it ended with 3"],
    [
      'test("two", () => { setTimeout(() => { throw new Error("of two"); }, 50); });',
      `${outside}.*of two`,
    ],
  ] as const)
    await assert.rejects(
      run(t, { "src/index.test.ts": HEAD + PASSES + code }),
      new RegExp(`src/index\\.test\\.ts: .*${words}`, "s"),
      code,
    );
});

test("an error in a test that may fail is not one outside of a test", async (t) => {
  const code = `test.todo("two", async () => {
  setTimeout(() => { throw new Error("not yet"); }, 5);
  await new Promise((done) => setTimeout(done, 50));
});
test("three", async () => { await new Promise((done) => setTimeout(done, 100)); });`;
  assert.deepEqual(await run(t, { "src/index.test.ts": `${HEAD}${PASSES}${code}` }), [
    "src/index.test.ts: 2 passed",
  ]);
});

test("what a file has replaced and left so changes nothing", async (t) => {
  const mocking = 'import { mock } from "node:test";\n';
  // Taken before it is replaced, so that it still comes.
  const late =
    'const { setTimeout: later } = globalThis;\nlater(() => { throw new Error("late"); }, 50);\n';
  for (const code of [
    'test("two", () => { mock.timers.enable(); });',
    "mock.timers.enable();",
    'mock.timers.enable({ apis: ["setImmediate"] });',
    "globalThis.setImmediate = () => {};",
    'mock.method(process, "once", () => process);\nmock.method(process, "on", () => process);',
    'mock.method(process, "exit", () => {});',
    'mock.method(console, "error", () => { throw new Error("nobody writes"); });',
    'test("two", () => { mock.method(process.stdout, "write", () => { throw new Error("no"); }); });',
  ]) {
    const file = (more: string) => ({ "src/index.test.ts": HEAD + mocking + more + PASSES + code });
    const passed = code.startsWith("test") ? 2 : 1;
    assert.deepEqual(await run(t, file("")), [`src/index.test.ts: ${passed} passed`], code);
    await assert.rejects(run(t, file(late)), /an error came outside of a test.*late/s, code);
  }
});

// Node 24.14 does not say which test an error came in; 24.22 does.
const saysWhere = "getTestContext" in runner;

test("a test that is expected to fail may do so late", { skip: !saysWhere }, async (t) => {
  const wait = "await new Promise((done) => setTimeout(done, 100));";
  const wanted = (code: string) =>
    `test("two", { expectFailure: true }, async () => { ${code} });\n`;
  const inTimer = 'setTimeout(() => { throw new Error("in a timer"); }, 5);';
  for (const code of [inTimer, 'Promise.reject(new Error("in a promise"));'])
    assert.deepEqual(await run(t, { "src/index.test.ts": HEAD + PASSES + wanted(code + wait) }), [
      "src/index.test.ts: 2 passed",
    ]);
  // One of the file is none of that test, though it comes while it runs.
  await assert.rejects(
    run(t, { "src/index.test.ts": HEAD + PASSES + inTimer + wanted(`${wait} throw new Error();`) }),
    /an error came outside of a test.*in a timer/s,
  );
});

test("the package has to start too, whatever its tests say", async (t) => {
  await assert.rejects(
    run(t, {
      "tests/a.test.ts": HEAD + PASSES,
      "src/index.ts": "export const plugin = { manifest: {}, activate() { process.exit(0); } };",
    }),
    /it ended before it was done/,
  );
});
