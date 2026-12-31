/** A small copy of the repository, and packages, for the tests of the tools. */
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { zipSync } from "fflate";
import {
  publicKeyText,
  type KeyName,
  type PublicKeys,
} from "@phi-ai/athena-plugin-sdk/package-format";

export const ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path d="M0 0h24v24H0z"/></svg>';
const text = (value: string) => ({ en: value });

export const manifestOf = (id: string, version = "1.0.0", more = {}) => ({
  manifestVersion: 1,
  id,
  version,
  engines: { athenaPluginApi: "^1.0.0" },
  meta: { name: text(id), summary: text("A fixture.") },
  main: "provider.js",
  contributes: { providers: [] },
  ...more,
});

/** A plugin with the shared code and a package from npm. */
export const MODEL_PLUGIN = `
  import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
  import type { AthenaPlugin } from "@phi-ai/athena-plugin-sdk/athena-plugin";
  import { createAiSdkProvider } from "@phi-ai/athena-plugin-shared/ai-sdk/provider";
  import { bearer } from "@phi-ai/athena-plugin-shared/bearer";
  import { bundledManifest } from "@phi-ai/athena-plugin-shared/manifest";
  import manifest from "../athena-plugin.json";

  export const plugin: AthenaPlugin = {
    manifest: bundledManifest(manifest),
    activate(api) {
      api.providers.register(
        createAiSdkProvider(api, {
          id: "example",
          address: () => "https://api.example.com/v1",
          language: (id, context) =>
            createOpenAICompatible({
              name: "example",
              baseURL: context.baseUrl,
              fetch: context.fetch(bearer),
            })(id),
          rules: {
            toolChoice: "any",
            structuredOutput: "schema",
            sampling: true,
            images: true,
            files: false,
            strictTools: false,
          },
          listModels: async () => [],
          check: async () => {},
        }),
      );
    },
  };
`;
export const MODEL_MANIFEST = manifestOf("community.me.model", "1.0.0", {
  settings: {
    apiKey: { type: "secret", label: { en: "Key" }, sendTo: "https://api.example.com" },
  },
  contributes: {
    providers: [{ id: "example", name: { en: "Example" }, supports: ["responses", "chat"] }],
  },
});

export type Files = Record<string, string | undefined>;

export async function workspace(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "plugin-tools-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Writes a plugin's folder; a file with the value undefined is left out. */
export async function writePlugin(
  root: string,
  folder: string,
  manifest: object,
  files: Files = {},
): Promise<void> {
  for (const [name, content] of Object.entries({
    "athena-plugin.json": JSON.stringify(manifest),
    "src/index.ts": "export const plugin = { manifest: {}, activate() {} };",
    "README.md": "# Fixture\n",
    "icon.svg": ICON,
    ...files,
  })) {
    if (content === undefined) continue;
    const file = path.join(root, folder, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
}

/** Puts our samples where the community's repository has the templates for its authors. */
export async function copyTemplates(root: string): Promise<void> {
  const samples = path.resolve(import.meta.dirname, "../test-support");
  for (const [name, sample] of [
    ["im-bot", "chat-bot"],
    ["source", "todoist-source"],
    ["tool", "word-tool"],
  ] as const)
    await cp(path.join(samples, sample), path.join(root, "templates", name), { recursive: true });
}

/** Runs git without the settings of whoever runs the tests. */
export const git = (root: string, ...args: string[]): string =>
  execFileSync("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@test", ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();

/** Commits a folder as it is, in a repository that is made when there is none. Returns the commit. */
export function commit(root: string, folder = "."): string {
  git(root, "init", "--quiet");
  git(root, "add", "--all", "--force", folder);
  git(root, "commit", "--quiet", "--allow-empty", "--message", "A commit");
  return git(root, "rev-parse", "HEAD");
}

/** A package as `packPlugin` would name it, made without building anything. */
export const packageOf = (
  id: string,
  version = "1.0.0",
  files: Record<string, string> = {},
  more = {},
): Uint8Array =>
  zipSync(
    Object.fromEntries(
      Object.entries({
        "athena-plugin.json": JSON.stringify(manifestOf(id, version, more)),
        "provider.js": "export function activate() {}",
        "README.md": `# ${id}\n`,
        ...files,
      }).map(([name, content]) => [name, Buffer.from(content)]),
    ),
    { mtime: new Date(2000, 0, 1) },
  );

/** Keys that exist for one test. */
export function testKeys(): {
  privateKeys: Record<KeyName, KeyObject>;
  publicKeys: PublicKeys;
} {
  const primary = generateKeyPairSync("ed25519");
  const backup = generateKeyPairSync("ed25519");
  return {
    privateKeys: { primary: primary.privateKey, backup: backup.privateKey },
    publicKeys: {
      primary: publicKeyText(primary.publicKey),
      backup: publicKeyText(backup.publicKey),
    },
  };
}
