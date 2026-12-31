import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { parseAllDocuments, stringify } from "yaml";
import { workspace } from "./fixtures";
import { dependencyProblems, lockfileToInstall, PNPM } from "./lockfile.mts";
import { lock, openRegistry, tarball, type Registry } from "./registry-fixtures";

const FROM = ["phi/plugins", "elsewhere/plugins"];
const address = (name: "sdk" | "shared", version: string, repository = FROM[0]) =>
  `https://github.com/${repository}/releases/download/${name}-v${version}/athena-plugin-${name}-${version}.tgz`;
const SDK = address("sdk", "1.2.0");
const SHARED = address("shared", "0.2.0");
/** Apart, or tests/boundaries.test.ts would find names here that nobody can have. */
const SCOPE = "@phi-ai";

const manifest = {
  name: "notes",
  private: true,
  type: "module",
  dependencies: {
    "@phi-ai/athena-plugin-sdk": SDK,
    "@phi-ai/athena-plugin-shared": SHARED,
    "@made/up": "1.0.0",
  },
  devDependencies: { tool: "2.0.0-rc.1" },
};

/** What a lockfile of pnpm has, to be changed by the tests. */
interface Lockfile {
  importers: Record<string, Record<string, Record<string, { specifier: string; version: string }>>>;
  packages: Record<string, { resolution: Record<string, unknown> } & Record<string, unknown>>;
  snapshots: Record<string, Record<string, Record<string, string>>>;
  [more: string]: unknown;
}

test("pnpm is the one this repository uses", async () => {
  const ours = JSON.parse(
    await readFile(path.join(import.meta.dirname, "../package.json"), "utf8"),
  );
  assert.equal(ours.packageManager, `pnpm@${PNPM}`);
});

// Every lockfile here was written by that pnpm.
describe("the dependencies of a plugin", () => {
  const cleanups: (() => void)[] = [];
  const t = { after: (cleanup: () => void) => void cleanups.push(cleanup) };
  let registry: Registry;
  let folder: string;
  let lockfile: string;
  before(async () => {
    registry = await openRegistry(t as never);
    folder = await workspace(t as never);
    await registry.publish("low", "1.0.0");
    await registry.publish("other-os", "1.0.0", {}, { manifest: { os: ["win32"] } });
    await registry.publish("@made/up", "1.0.0", undefined, {
      manifest: {
        // Of the package's own author, as many have it.
        dependencies: { "low-too": "npm:low@1.0.0" },
        optionalDependencies: { "other-os": "^1.0.0" },
        peerDependencies: { tool: "^2.0.0-0" },
      },
    });
    await registry.publish("tool", "2.0.0-rc.1", {}, { manifest: { bin: "index.js" } });
    const repository = async (name: string, version: string, more: object, url: string) =>
      registry.release(
        url,
        await tarball({
          "package.json": JSON.stringify({
            name: `${SCOPE}/athena-plugin-${name}`,
            version,
            ...more,
          }),
        }),
      );
    for (const from of FROM)
      await repository(
        "sdk",
        "1.2.0",
        { dependencies: { low: "1.0.0" } },
        address("sdk", "1.2.0", from),
      );
    const peer = { peerDependencies: { "@phi-ai/athena-plugin-sdk": "^1.1.0" } };
    await repository("shared", "0.2.0", peer, SHARED);
    lockfile = await lockOf(manifest);
  });
  after(async () => {
    for (const cleanup of cleanups) await cleanup();
  });

  async function lockOf(value: object, options = {}): Promise<string> {
    await writeFile(path.join(folder, "package.json"), JSON.stringify(value));
    return lock(folder, options);
  }
  const problems = (value: unknown, text = lockfile, from: readonly string[] = FROM) =>
    dependencyProblems(typeof value === "string" ? value : JSON.stringify(value), text, from);
  /** The lockfile with a change of its last document. */
  const changed = (change: (lockfile: Lockfile) => void, text = lockfile): string => {
    const documents = parseAllDocuments(text).map((one) => one.toJS());
    change(documents.at(-1));
    return documents.map((one) => stringify(one)).join("---\n");
  };

  test("what pnpm writes passes", async () => {
    assert.deepEqual(problems(manifest), []);
    // The packages by us, a name for another package, one for another system.
    for (const text of [`tarball: ${SDK}`, "low-too: low@1.0.0", "optional: true"])
      assert.ok(lockfile.includes(text), text);
    const bare = { name: "notes", private: true, type: "module" };
    assert.deepEqual(problems(bare, await lockOf(bare)), []);
    // From the other repository that may have them.
    const moved = {
      dependencies: { "@phi-ai/athena-plugin-sdk": address("sdk", "1.2.0", FROM[1]) },
    };
    const text = await lockOf(moved);
    assert.deepEqual(problems(moved, text), []);
    assert.match(problems(moved, text, FROM.slice(0, 1)).join("\n"), /athena-plugin-sdk/);
  });

  test("with the version of pnpm in it a lockfile has two documents, and both are looked at", async () => {
    await registry.publish("pnpm", PNPM);
    const text = await lockOf(manifest, { twice: true });
    const [first, second, ...others] = parseAllDocuments(text).map((one) => one.toJS());
    assert.deepEqual(others, []);
    assert.deepEqual(problems(manifest, text), []);
    const with_ = (one: object) => [one, second].map((part) => stringify(part)).join("---\n");
    assert.deepEqual(problems(manifest, with_(first)), []);
    const own = first.importers["."];
    for (const [change, words] of [
      [{ packages: { [`pnpm@${PNPM}`]: { resolution: {} } } }, /pnpm@.* has no checksum/],
      [
        { importers: { ".": { ...own, configDependencies: { hooks: "1.0.0" } } } },
        /configDependencies/,
      ],
      [
        { importers: { ".": { ...own, packageManagerDependencies: { yarn: { version: "1" } } } } },
        /packageManagerDependencies/,
      ],
      [{ patchedDependencies: {} }, /patchedDependencies/],
    ] as const)
      assert.match(problems(manifest, with_({ ...first, ...change })).join("\n"), words);
    // Not a third one, nor the same one twice.
    assert.match(problems(manifest, `${text}---\n${lockfile}`).join(), /documents/);
    assert.ok(problems(manifest, `${lockfile}---\n${lockfile}`).length > 0);
    // What is installed is what was looked at.
    assert.deepEqual(
      parseAllDocuments(lockfileToInstall(text)).map((one) => one.toJS()),
      [second],
    );
  });

  test("package.json says the dependencies and nothing else", () => {
    for (const [field, value] of Object.entries({
      scripts: { postinstall: "x" },
      pnpm: { overrides: {} },
      packageManager: `pnpm@${PNPM}`,
      version: "1.0.0",
      devEngines: {},
      resolutions: {},
      optionalDependencies: {},
      peerDependencies: {},
    }))
      assert.deepEqual(problems({ ...manifest, [field]: value }), [
        `package.json: ${field} may not be there`,
      ]);
    for (const [value, words] of [
      ["{", /package\.json is not JSON/],
      [[], /package\.json is no object/],
      ["null", /package\.json is no object/],
      [{ ...manifest, name: 1 }, /name/],
      [{ ...manifest, private: false }, /private/],
      [{ ...manifest, type: "x" }, /type/],
      [{ ...manifest, devDependencies: [] }, /devDependencies/],
      [{ ...manifest, devDependencies: { tool: 1 } }, /tool/],
    ] as const)
      assert.match(problems(value).join("\n"), words, JSON.stringify(value));
  });

  test("a version is exact, and from npm or one of our releases", () => {
    for (const spec of [
      "^1.0.0",
      "~1.0.0",
      "1",
      "1.x",
      "*",
      "",
      "latest",
      ">=1.0.0",
      "v1.0.0",
      " 1.0.0",
      "1.0.0 || 2.0.0",
      "git+https://github.com/someone/up.git",
      "github:someone/up",
      "someone/up",
      "file:../up",
      "link:../up",
      "workspace:*",
      "catalog:",
      "npm:low@1.0.0",
      "https://example.com/up-1.0.0.tgz",
    ]) {
      const dependencies = { ...manifest.dependencies, "@made/up": spec };
      const text = changed(({ importers }) => {
        importers["."]!.dependencies!["@made/up"]!.specifier = spec;
      });
      assert.match(
        problems({ ...manifest, dependencies }, text).join("\n"),
        /^package\.json: @made\/up needs an exact version/m,
        spec,
      );
    }
    for (const name of ["../up", "a/b/c", ".up", "@made/../up", "a b", "node_modules/a"])
      assert.match(
        problems({ ...manifest, devDependencies: { [name]: "1.0.0" } }).join("\n"),
        /is no name of a package/,
        name,
      );
  });

  test("our packages come from the releases of the repositories that are named, and only they do", async () => {
    const sdk = "@phi-ai/athena-plugin-sdk";
    for (const [name, spec] of [
      [sdk, address("sdk", "1.2.0", "stranger/plugins")],
      [sdk, address("sdk", "1.2.0", "phi/plugins/evil")],
      [sdk, SHARED],
      [sdk, SDK.replace("sdk-1.2.0", "sdk-1.2.1")],
      [sdk, SDK.replace("https:", "http:")],
      [sdk, SDK.replace("github.com", "github.com.example.com")],
      [sdk, `${SDK}#x`],
      [sdk, SDK.replace("releases/download", "releases/../../../evil/x/releases/download")],
      ["@phi-ai/athena-plugin-tools", address("sdk", "1.2.0").replaceAll("sdk", "tools")],
      ["low", SDK],
      // Nobody of us is on npm under this name.
      [sdk, "1.2.0"],
      [`${SCOPE}/other`, "1.0.0"],
    ] as const) {
      const value = { dependencies: { [name]: spec } };
      // As if pnpm had taken it.
      const text = stringify({
        lockfileVersion: "9.0",
        importers: { ".": { dependencies: { [name]: { specifier: spec, version: spec } } } },
        packages: {
          [`${name}@${spec}`]: {
            resolution: { integrity: `sha512-${"A".repeat(86)}==`, tarball: spec },
          },
        },
        snapshots: { [`${name}@${spec}`]: {} },
      });
      const found = problems(value, text).join("\n");
      assert.match(found, /^package\.json: /m, `${name} ${spec}`);
      assert.match(found, /^pnpm-lock\.yaml: /m, `${name} ${spec}`);
    }
  });

  test("everything in the lockfile is from npm with a checksum, or from us", () => {
    const low = "low@1.0.0";
    const evil = "https://example.com/low-1.0.0.tgz";
    const move = (one: Lockfile, to: string, resolution: object) => {
      one.packages[to] = { resolution: resolution as never };
      one.snapshots[to] = {};
      delete one.packages[low];
      delete one.snapshots[low];
      for (const { dependencies } of Object.values(one.snapshots))
        for (const [name, version] of Object.entries(dependencies ?? {}))
          if (name === "low") dependencies!.low = to.slice("low@".length);
          else if (version === low) dependencies![name] = to;
    };
    const { integrity } = parseAllDocuments(lockfile).at(-1)!.toJS().packages[low].resolution;
    const cases: Record<string, (one: Lockfile) => void> = {
      "a package from git": (one) =>
        move(one, "low@git+https://github.com/someone/low.git#0123abc", {
          type: "git",
          repo: "https://github.com/someone/low.git",
          commit: "0123abc",
        }),
      "a package from codeload": (one) =>
        move(one, "low@https://codeload.github.com/someone/low/tar.gz/0123abc", {
          tarball: "https://codeload.github.com/someone/low/tar.gz/0123abc",
        }),
      "another archive": (one) => move(one, `low@${evil}`, { integrity, tarball: evil }),
      "another archive for a version of npm": (one) => {
        one.packages[low]!.resolution.tarball = evil;
      },
      "a folder": (one) => move(one, "low@file:../low", { directory: "../low", type: "directory" }),
      "no checksum": (one) => {
        one.packages[low]!.resolution = {};
      },
      "a weak checksum": (one) => {
        one.packages[low]!.resolution = { integrity: "sha1-2jmj7l5rSw0yVb/vlWAYkK/YBwk=" };
      },
      "a second checksum": (one) => {
        one.packages[low]!.resolution = { integrity: `${integrity} ${integrity}` };
      },
      "no checksum of ours": (one) => {
        delete one.packages[`@phi-ai/athena-plugin-sdk@${SDK}`]!.resolution.integrity;
      },
      "ours by another address": (one) => {
        one.packages[`@phi-ai/athena-plugin-sdk@${SDK}`]!.resolution.tarball = evil;
      },
      "no resolution": (one) => {
        delete (one.packages[low] as Partial<Lockfile["packages"][string]>).resolution;
      },
      "a package that is patched": (one) => {
        one.packages[low]!.patched = true;
      },
      "a version that is a range": (one) => move(one, "low@^1.0.0", { integrity }),
      "a second project": (one) => {
        one.importers["../other"] = {};
      },
      "another project": (one) => {
        one.importers = { other: one.importers["."]! };
      },
      "a link of the project": (one) => {
        one.importers["."]!.dependencies!["@made/up"]!.version = "link:../up";
      },
      "a link of a package": (one) => {
        one.snapshots[low] = { dependencies: { evil: "link:../../evil" } };
      },
      "a dependency that is not in it": (one) => {
        one.snapshots[low] = { dependencies: { evil: "1.0.0" } };
      },
      "a snapshot of no package": (one) => {
        one.snapshots["evil@1.0.0"] = {};
      },
      "a snapshot with more": (one) => {
        one.snapshots[low] = { patched: {} };
      },
      "another version of the format": (one) => {
        one.lockfileVersion = "10.0";
      },
      "a setting": (one) => {
        one.settings = { ...(one.settings as object), nodeLinker: "pnp" };
      },
      "a patch": (one) => {
        one.patchedDependencies = { low: { hash: "x", path: "../x" } };
      },
      "an override": (one) => {
        one.overrides = { low: "2.0.0" };
      },
      "packages that are a list": (one) => {
        one.packages = [] as never;
      },
      "packages that are missing": (one) => {
        delete (one as Partial<Lockfile>).packages;
      },
    };
    for (const [what, change] of Object.entries(cases)) {
      const found = problems(manifest, changed(change));
      assert.ok(found.length > 0, what);
      for (const problem of found) assert.match(problem, /^pnpm-lock\.yaml: /, what);
    }
    // The changes are what is refused, and not the way they are written.
    assert.deepEqual(
      problems(
        manifest,
        changed(() => {}),
      ),
      [],
    );
  });

  test("a package that nothing uses is refused, since it would be installed all the same", () => {
    const { resolution } = parseAllDocuments(lockfile).at(-1)!.toJS().packages["low@1.0.0"];
    const found = (more: Lockfile["snapshots"]) =>
      problems(
        manifest,
        changed((one) => {
          for (const id of ["extra@1.0.0", "below@1.0.0"])
            one.packages[id] = { resolution: { ...resolution } };
          Object.assign(one.snapshots, more);
        }),
      );
    const words = (id: string) =>
      `pnpm-lock.yaml: nothing uses ${id}: delete pnpm-lock.yaml and run pnpm install`;
    const both = [words("extra@1.0.0"), words("below@1.0.0")];
    assert.deepEqual(found({}), both);
    const below = { dependencies: { below: "1.0.0" } };
    assert.deepEqual(found({ "extra@1.0.0": below, "below@1.0.0": {} }), both);
  });

  test("the part of a version in parentheses names packages of the lockfile, and nothing else", () => {
    const own = "@made/up@1.0.0(tool@2.0.0-rc.1)";
    assert.ok(lockfile.includes(own));
    const shared = `@phi-ai/athena-plugin-shared@${SHARED}(@phi-ai/athena-plugin-sdk@${SDK})`;
    assert.ok(lockfile.includes(shared));
    const with_ = (peers: string) =>
      changed((one) => {
        const about = one.snapshots[own]!;
        delete one.snapshots[own];
        one.snapshots[`@made/up@1.0.0${peers}`] = about;
        one.importers["."]!.dependencies!["@made/up"]!.version = `1.0.0${peers}`;
      });
    for (const peers of [
      "(low@1.0.0)",
      "(low@1.0.0)(tool@2.0.0-rc.1)",
      "(low@1.0.0(tool@2.0.0-rc.1)(other-os@1.0.0))(tool@2.0.0-rc.1)",
    ])
      assert.deepEqual(problems(manifest, with_(peers)), [], peers);
    for (const peers of [
      "(x)/../../escaped",
      "(patch_hash=../x)",
      "(evil@http://x/e.tgz)",
      "(low@1.0.0)/../../escaped",
      "(low@1.0.0",
      "(low@1.0.0))",
      "(low@1.0.0)low@1.0.0",
      "(low@1.0.0(tool@2.0.0-rc.1)x)",
      "((low@1.0.0))",
      "()",
      "(",
      "(low@1.0.0(../x))",
      "(low@2.0.0)",
      "(toString)",
      "(".repeat(100_000),
      "(low@1.0.0".repeat(100_000),
    ])
      assert.match(
        problems(manifest, with_(peers)).join("\n"),
        /^pnpm-lock\.yaml: .* names what is not in the lockfile$/m,
        peers.slice(0, 40),
      );
  });

  test("package.json and the lockfile have the same dependencies from the same place", () => {
    const own = (one: Lockfile) => one.importers["."]!;
    for (const change of [
      (one) => delete own(one).dependencies!["@made/up"],
      (one) => delete own(one).devDependencies,
      (one) => (own(one).dependencies!.low = { specifier: "1.0.0", version: "1.0.0" }),
      (one) => (own(one).dependencies!["@made/up"]!.specifier = "1.0.1"),
      // The one asked for, and another one installed.
      (one) => {
        own(one).devDependencies!.tool!.version = "2.0.0";
        one.packages["tool@2.0.0"] = one.packages["tool@2.0.0-rc.1"]!;
        one.snapshots["tool@2.0.0"] = {};
      },
      (one) => (own(one).devDependencies!.tool!.version = "low@1.0.0"),
      (one) => (own(one).dependencies!["@phi-ai/athena-plugin-sdk"]!.version = "1.2.0"),
      (one) => (own(one).dependencies!["@phi-ai/athena-plugin-shared"]!.version = SDK),
      (one) => (own(one).optionalDependencies = {}),
    ] as ((one: Lockfile) => void)[])
      assert.match(
        problems(manifest, changed(change)).join("\n"),
        /^pnpm-lock\.yaml: /m,
        String(change),
      );
    const { devDependencies: _, ...without } = manifest;
    assert.match(problems(without).join("\n"), /tool/);
  });

  test("a lockfile that is read in two ways is refused", () => {
    for (const text of [
      "",
      "a: [",
      "- a",
      "text",
      `${lockfile}\nlockfileVersion: '9.0'\n`,
      lockfile.replace("importers:", "importers: &a\n  <<: *a"),
    ])
      assert.match(problems(manifest, text).join("\n"), /^pnpm-lock\.yaml/, text.slice(0, 40));
  });

  test("nothing is hidden from the checks by a tag", () => {
    const address = "http://example.com/evil.tgz";
    const checksum = `sha512-${"A".repeat(86)}==`;
    const top = "lockfileVersion: '9.0'\nimporters: { '.': ";
    const hidden = `${top}{} }
packages: !!omap [ "evil@${address}": { resolution: { tarball: "${address}" } } ]
snapshots: !!omap [ "evil@${address}": {} ]
`;
    const elsewhere = `${top}{ dependencies: { a: { specifier: 1.0.0, version: 1.0.0 } } } }
packages:
  a@1.0.0: { resolution: { integrity: ${checksum} } }
  evil@1.0.0: { resolution: { integrity: ${checksum} } }
snapshots:
  evil@1.0.0: {}
  a@1.0.0: { dependencies: !!omap [ "../../../../../escaped": "evil@1.0.0" ] }
`;
    const a = { dependencies: { a: "1.0.0" } };
    assert.deepEqual(problems(a, elsewhere.replace(/!!omap.*\]/, "{ evil: 1.0.0 }")), []);
    for (const [name, about, text] of [
      ["omap", {}, hidden],
      ["omap below", a, elsewhere],
      ["set", {}, `${top}{} }\npackages: !!set { "evil@${address}" }\n`],
      ["1.1", {}, `%YAML 1.1\n---\n${hidden}`],
      ["the first document", {}, `---\n${hidden}---\n${top}{} }\n`],
    ] as const)
      assert.match(problems(about, text).join("\n"), /^pnpm-lock\.yaml: .*tag/, name);
  });

  test("a stranger's words begin no line of their own", () => {
    const name = "a\n::error::b";
    const text = changed((one) => {
      one.packages[name] = { resolution: {} };
      one[name] = 1;
    });
    const found = problems({ ...manifest, [name]: 1, devDependencies: { [name]: name } }, text);
    assert.ok(found.length > 3);
    for (const problem of found) assert.ok(!problem.includes("\n"), problem);
  });
});
