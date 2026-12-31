import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ManifestError,
  ownSourceOf,
  parseManifest,
  type AthenaPlugin,
} from "@phi-ai/athena-plugin-sdk/athena-plugin";
import { createTestApi } from "@phi-ai/athena-plugin-sdk/testing";
import { unzipSync } from "fflate";
import { checkPlugins } from "../tools/check.mts";
import { buildPackage } from "../tools/build-packages.mts";
import { commit } from "../tools/fixtures";
import { packFor } from "../tools/pack.mts";
import { pluginFolders } from "../tools/plugins.mts";
import { lock, openRegistry } from "../tools/registry-fixtures";
import { testPlugin } from "../tools/test.mts";

// The example of docs/source-plugins.md. Its own tests are beside its code.

const root = fileURLToPath(new URL("../", import.meta.url));
const example = path.join(root, "test-support", "todoist-source");

const COMMUNITY = { publisher: "community", packagesFrom: ["phi/plugins"] } as const;

const work = mkdtempSync(path.join(tmpdir(), "source-example-"));
// Those of a `before` would run right after it.
const closing: (() => unknown)[] = [];
after(async () => {
  for (const close of closing) await close();
  rmSync(work, { recursive: true, force: true });
});
/** Where an author has it, with what it needs. */
const own = path.join(work, "plugins", "your-name", "todoist");

before(async () => {
  const sdk = await buildPackage("sdk", path.join(work, "sdk"));
  const registry = await openRegistry({
    after: (close) => void closing.push(close as () => unknown),
  });
  await registry.publish("marked", "17.0.1", { "index.js": "" });
  const version = /-(\d[^/]*)\.tgz$/.exec(sdk)![1];
  const address = `https://github.com/phi/plugins/releases/download/sdk-v${version}/${path.basename(sdk)}`;
  registry.release(address, readFileSync(sdk));
  cpSync(example, own, { recursive: true });
  await writeFile(
    path.join(own, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: { "@phi-ai/athena-plugin-sdk": address },
    }),
  );
  await lock(own);
  commit(work, "plugins");
});

test("the example is none of the plugins that are checked and published", () => {
  const folders = pluginFolders(root, "phi");
  assert.ok(folders.includes(path.join(root, "plugins", "gmail")));
  assert.ok(!folders.includes(example));
});

test("the example passes the check of plugins where an author would have it", async () => {
  assert.deepEqual(pluginFolders(work, "community"), [own]);
  assert.deepEqual(await checkPlugins(work, COMMUNITY, { versions: new Map(), plugins: [] }), []);
});

test("the tests of the example pass with what it has installed itself", async () => {
  const passed = await testPlugin(COMMUNITY.packagesFrom, own, { cache: path.join(work, "cache") });
  assert.match(passed.join(), /^src\/index\.test\.ts: [1-9]\d* passed$/);
});

test("the package of the example is installed and starts", async (t) => {
  const packed = await packFor(COMMUNITY, own, path.join(work, "packages"), {
    cache: path.join(work, "cache"),
  });
  assert.equal(path.basename(packed.file), "community.your-name.todoist-1.0.0.athenapkg");
  const files = unzipSync(readFileSync(packed.file));
  assert.deepEqual(Object.keys(files).sort(), [
    "LICENSES.txt",
    "README.md",
    "README.zh_CN.md",
    "athena-plugin.json",
    "icon.svg",
    "index.mjs",
  ]);

  // As a package of somebody else than us, with nothing left out that it says.
  const parsed = parseManifest(JSON.parse(Buffer.from(files["athena-plugin.json"]!).toString()), {
    mode: "install",
  });
  if (parsed instanceof ManifestError) assert.fail(parsed.message);
  const { manifest, warnings } = parsed;
  assert.deepEqual(warnings, []);
  assert.deepEqual(
    ownSourceOf(manifest)?.actions.map(({ name, effect, reachesOthers, investigation }) => ({
      name,
      effect,
      reachesOthers,
      investigation,
    })),
    [
      {
        name: "find_tasks",
        effect: "read",
        reachesOthers: undefined,
        // Todoist has both a project and a person for each task, so nothing is `absent`.
        investigation: {
          records: "tasks",
          objectId: ["id"],
          link: ["url"],
          thread: ["projectId"],
          actor: ["addedBy"],
        },
      },
      { name: "add_task", effect: "write", reachesOthers: false, investigation: undefined },
      {
        name: "complete_task",
        effect: "write",
        reachesOthers: undefined,
        investigation: undefined,
      },
    ],
  );

  const code = path.join(work, "index.mjs");
  await writeFile(code, files["index.mjs"]!);
  assert.doesNotMatch(readFileSync(code, "utf8"), /\bparseManifest\b|\bconsole\b/);
  const { activate } = (await import(pathToFileURL(code).href)) as Pick<AthenaPlugin, "activate">;
  const { api, sources } = createTestApi({
    manifest,
    fetch: async () => assert.fail("starting asks nobody"),
  });
  await activate(api);
  const account = {
    id: "acct_1",
    name: "Me",
    fields: { apiToken: "a-token-for-tests" },
    token: async () => assert.fail("this account has no token of a web page"),
  };
  const { signal } = new AbortController();
  const answers = [
    Response.json({ id: "7", email: "me@example.com" }),
    new Response("", { status: 401 }),
  ];
  t.mock.method(globalThis, "fetch", async () => answers.shift()!);
  const source = sources.get("todoist")!;
  assert.deepEqual(await source.identify(account, { signal }), { id: "7", name: "me@example.com" });
  // The class is the package's own copy, so Athena goes by its name.
  await assert.rejects(source.identify(account, { signal }), { name: "SourceSignInNeeded" });
});
