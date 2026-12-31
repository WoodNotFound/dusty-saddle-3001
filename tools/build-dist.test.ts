import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { stepBundle, STEPS } from "./build-dist.mts";

for (const step of STEPS)
  test(`${step} is one file that needs nothing beside it`, async (t) => {
    const text = await stepBundle(step);
    assert.equal(await stepBundle(step), text);
    const imports = [...text.matchAll(/^import .*?from "([^"]+)";$/gm)].map(([, name]) =>
      name!.replace(/^node:/, ""),
    );
    assert.ok(imports.length);
    assert.deepEqual(
      imports.filter((name) => !builtinModules.includes(name)),
      [],
    );
    // The license of what is in it asks to be there too.
    if (step === "status")
      assert.ok(text.length < 20_000, "it needs none of the tools for packages");
    else assert.match(text, /^\/\/ fflate \d[^]*?^\/\/ Permission is hereby granted/m);

    const folder = await mkdtemp(path.join(tmpdir(), "step-"));
    t.after(() => rm(folder, { recursive: true, force: true }));
    const file = path.join(folder, `${step}.mjs`);
    await writeFile(file, text);
    const { PLUGIN_SIGNING_KEY: _, ...env } = process.env;
    // Only its own main part runs, not one of what it imports. One that did
    // nothing would end well, and a release with it.
    for (const args of [[], [folder]])
      await assert.rejects(promisify(execFile)(process.execPath, [file, ...args], { env }), {
        code: 2,
        stderr: {
          sign: /^Usage: PLUGIN_SIGNING_KEY=[^\n]*\n$/,
          publish: /^Usage: publish [^\n]*\n$/,
          status: /^Usage: status [^\n]*\n$/,
        }[step],
      });
  });

test("a step that stops says why, and not where in its file", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "step-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await writeFile(path.join(folder, "repository.json"), '{ "publisher": "nobody" }');
  const env = { PATH: process.env.PATH, PLUGIN_SIGNING_KEY: "made-up" };
  for (const [step, args, stderr] of [
    ["sign", ["work"], /^repository\.json[^\n]*\n$/],
    ["publish", ["upload", "work"], /^repository\.json[^\n]*\n$/],
    ["status", ["begin", "--commit", "a".repeat(40)], /^this is only for a workflow\n$/],
  ] as const) {
    const file = path.join(folder, `${step}.mjs`);
    await writeFile(file, await stepBundle(step));
    const run = promisify(execFile)(process.execPath, [file, ...args], { env, cwd: folder });
    await assert.rejects(run, { code: 1, stderr });
  }
});
