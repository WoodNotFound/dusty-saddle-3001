/**
 * npm and the downloads of GitHub on this computer, as the pnpm of a test sees
 * them. Its home is a new folder, so nothing it has from before is used either.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { connect, type AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import type { Files } from "./fixtures";
import { PNPM } from "./lockfile.mts";

const run = promisify(execFile);
const LONG_AGO = "2026-01-01T00:00:00.000Z";

export interface Registry {
  /** Puts a package on npm. */
  publish(
    name: string,
    version: string,
    files?: Files,
    more?: { manifest?: object; publishedAt?: string },
  ): Promise<void>;
  /** Puts a file on GitHub, at its whole address there. */
  release(url: string, bytes: Uint8Array): void;
  /** What was asked for, as method and path or address. */
  asked: string[];
}

/**
 * Every pnpm this process starts from here on uses it, until the test ends. With `realNpm`
 * only GitHub is on this computer, for packages whose checksums have to be those of npm.
 */
export async function openRegistry(
  t: Pick<TestContext, "after">,
  { realNpm = false } = {},
): Promise<Registry> {
  const work = await mkdtemp(path.join(tmpdir(), "registry-"));
  const packages = new Map<string, { version: string; time: string; about: object }[]>();
  const files = new Map<string, Uint8Array>();
  const asked: string[] = [];

  const npm = createServer((request, response) => {
    const name = decodeURIComponent(request.url!.slice(1));
    asked.push(`${request.method} ${name}`);
    const file = files.get(name);
    if (file) return response.end(file);
    const versions = packages.get(name);
    if (!versions) {
      response.statusCode = 404;
      return response.end("{}");
    }
    const modified = versions
      .map(({ time }) => time)
      .sort()
      .at(-1);
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        name,
        "dist-tags": { latest: versions.at(-1)!.version },
        modified,
        time: {
          created: LONG_AGO,
          modified,
          ...Object.fromEntries(versions.map(({ version, time }) => [version, time])),
        },
        versions: Object.fromEntries(versions.map(({ version, about }) => [version, about])),
      }),
    );
  });
  // GitHub is asked through a proxy, which has a certificate of its own for it.
  const [key, cert] = [path.join(work, "key"), path.join(work, "cert")];
  const about = path.join(work, "about-cert");
  // Of a server and of nobody who signs for others, or pnpm would not take it.
  const settings = {
    req: "prompt = no\ndistinguished_name = name\nx509_extensions = more",
    name: "CN = github.com",
    more: "basicConstraints = CA:FALSE\nsubjectAltName = DNS:github.com",
  };
  const parts = Object.entries(settings).map(([name, lines]) => `[${name}]\n${lines}\n`);
  await writeFile(about, parts.join(""));
  const options = "req -x509 -newkey rsa:2048 -nodes -days 2 -config".split(" ");
  await run("openssl", [...options, about, "-keyout", key, "-out", cert]);
  const github = createTlsServer(
    { key: await readFile(key), cert: await readFile(cert) },
    (request, response) => {
      const url = `https://${request.headers.host}${request.url}`;
      asked.push(`${request.method} ${url}`);
      const file = files.get(url);
      if (!file) response.statusCode = 404;
      response.end(file);
    },
  );
  const proxy = createServer((_request, response) => response.writeHead(502).end());
  proxy.on("connect", (_request, socket, head) => {
    const inside = connect(portOf(github), "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 OK\r\n\r\n");
      inside.write(head);
      inside.pipe(socket).pipe(inside);
    });
    for (const one of [inside, socket]) one.on("error", () => inside.destroy());
  });
  const servers = [npm, github, proxy];
  for (const server of servers) await once(server.listen(0, "127.0.0.1"), "listening");

  const home = path.join(work, "home");
  await mkdir(home);
  await writeFile(
    path.join(home, ".npmrc"),
    [
      ...(realNpm ? [] : [`registry=http://127.0.0.1:${portOf(npm)}/`]),
      `https-proxy=http://127.0.0.1:${portOf(proxy)}`,
      `noproxy=127.0.0.1${realNpm ? ",registry.npmjs.org" : ""}`,
      // For that address alone: npm still has to show a certificate that everybody trusts.
      `//github.com/:cafile=${cert}`,
    ].join("\n"),
  );
  // Of a Mac, and of the others. Whoever has these loosens nothing with them.
  for (const folder of ["Library/Preferences/pnpm", ".config/pnpm"]) {
    await mkdir(path.join(home, folder), { recursive: true });
    await writeFile(
      path.join(home, folder, "config.yaml"),
      `fetchRetries: ${realNpm ? 2 : 0}\n` +
        "minimumReleaseAge: 0\nenableGlobalVirtualStore: true\npackageImportMethod: hardlink\n" +
        "virtualStoreDir: elsewhere\nmodulesDir: other_modules\nshamefullyHoist: true\npublicHoistPattern:\n  - '*'\n",
    );
  }
  const { HOME, COREPACK_HOME, PNPM_HOME } = process.env;
  const before = { HOME, COREPACK_HOME, PNPM_HOME };
  // It says where the store is, whatever the home.
  delete process.env.PNPM_HOME;
  // Where corepack has the pnpm that is used here too.
  process.env.COREPACK_HOME ??= path.join(homedir(), ".cache", "node", "corepack");
  process.env.HOME = home;
  t.after(async () => {
    for (const [name, value] of Object.entries(before))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    for (const server of servers) {
      server.close();
      server.closeAllConnections();
    }
    await rm(work, { recursive: true, force: true });
  });

  return {
    asked,
    release: (url, bytes) => void files.set(url, bytes),
    async publish(name, version, contents = {}, { manifest = {}, publishedAt = LONG_AGO } = {}) {
      const about = { name, version, license: "MIT", ...manifest };
      const bytes = await tarball({
        "package.json": JSON.stringify(about),
        LICENSE: `The license of ${name}\n`,
        ...contents,
      });
      const file = `${name}/-/${path.basename(name)}-${version}.tgz`;
      files.set(file, bytes);
      const dist = {
        tarball: `http://127.0.0.1:${portOf(npm)}/${file}`,
        integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
      };
      const others = packages.get(name) ?? [];
      packages.set(name, [...others, { version, time: publishedAt, about: { ...about, dist } }]);
    },
  };
}

const portOf = (server: Server) => (server.address() as AddressInfo).port;

/** A package as npm has it. */
export async function tarball(files: Files): Promise<Uint8Array> {
  const folder = await mkdtemp(path.join(tmpdir(), "tarball-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      if (content === undefined) continue;
      const file = path.join(folder, "package", name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content);
    }
    await run("tar", ["-czf", "package.tgz", "package"], { cwd: folder });
    return await readFile(path.join(folder, "package.tgz"));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** The files that say the dependencies of a plugin without any. */
export const NO_DEPENDENCIES = {
  "package.json": '{ "private": true, "type": "module" }',
  "pnpm-lock.yaml": "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n",
};

/**
 * Has pnpm write the lockfile of a plugin, as its author would. With
 * `packageManager` in its package.json there are two documents in it. What the lockfile
 * `like` has comes in the same version, so nothing new on npm changes a test.
 */
export async function lock(
  folder: string,
  { twice = false, like }: { twice?: boolean; like?: string } = {},
): Promise<string> {
  const copy = await mkdtemp(path.join(tmpdir(), "lock-"));
  try {
    const manifest = JSON.parse(await readFile(path.join(folder, "package.json"), "utf8"));
    await writeFile(
      path.join(copy, "package.json"),
      JSON.stringify({ ...manifest, packageManager: `pnpm@${PNPM}` }),
    );
    if (like) await copyFile(like, path.join(copy, "pnpm-lock.yaml"));
    // On another computer: here pnpm would remember that it has seen the lockfile.
    const cache = `--config.cache-dir=${path.join(copy, "cache")}`;
    const options = ["--lockfile-only", "--no-frozen-lockfile", "--ignore-workspace", cache];
    await run("pnpm", ["install", ...options], {
      cwd: copy,
      env: { ...process.env, ...(!twice && { pnpm_config_pm_on_fail: "ignore" }) },
      timeout: 30_000,
    });
    const text = await readFile(path.join(copy, "pnpm-lock.yaml"), "utf8");
    await writeFile(path.join(folder, "pnpm-lock.yaml"), text);
    return text;
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
}
