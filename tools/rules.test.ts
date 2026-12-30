import assert from "node:assert/strict";
import { chmod, readFile, rename } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { git, ICON, manifestOf } from "./fixtures";
import {
  ADA,
  BOB,
  commitByHand,
  emptyTree,
  EVE,
  OUR_ICON,
  owners,
  setupRules,
  WE,
  type Rules,
  type Someone,
} from "./rules-fixtures";

// Who may change what in the community's repository, and what is looked at before.

const NOTES = "plugins/ada/notes";
const README = `${NOTES}/README.md`;
const BY_US = "it needs the approval of one of us";
const reason = { en: "It lost keys." };

/** The one problem there is. */
function only(result: { problems: string[] }, words: RegExp | string): void {
  assert.equal(result.problems.length, 1, result.problems.join("\n") || "it passed");
  if (typeof words === "string") assert.equal(result.problems[0], words);
  else assert.match(result.problems[0]!, words);
}
const passes = (result: { problems: string[] }) => assert.deepEqual(result.problems, []);

const update = (s: Rules, version = "1.0.1", files = {}, more = {}) =>
  s.change(() => s.add("ada/notes", version, { "README.md": "# Better\n", ...files }, more));

test("an owner changes a plugin, and one of us approves", async (t) => {
  const s = await setupRules(t);
  const head = await update(s);
  const result = await s.check(head, ADA, { reviews: [s.by(WE, head)] });
  assert.deepEqual(result, { head, problems: [], notes: [] });
  only(await s.check(head, ADA), BY_US);
  only(await s.check(head, ADA, { reviews: [s.by(EVE, head)] }), BY_US);
  only(await s.check(head, ADA, { reviews: [s.by(WE, head, { approves: false })] }), BY_US);
  // Nobody approves for himself, whatever GitHub lets through.
  only(await s.check(head, WE, { reviews: [s.by(WE, head), s.by(ADA, head)] }), BY_US);
});

test("an owner changes the list of owners alone", async (t) => {
  const s = await setupRules(t);
  const list = `plugins/ada/owners.json`;
  const head = await s.change(() => s.write({ [list]: owners(ADA, EVE) }));
  const reviews = [s.by(WE, head)];
  passes(await s.check(head, ADA, { reviews }));
  only(await s.check(head, ADA), BY_US);
  // Nothing of it needs our own list.
  passes(await s.check(head, ADA, { reviews, withoutOfficial: true }));
  // Not whoever puts himself on it, nor with a plugin beside it.
  only(
    await s.check(head, EVE, { reviews: [s.by(WE, head), s.by(ADA, head)] }),
    /only its owners .*owners\.json/,
  );
  const both = await s.change(async () => {
    await s.write({ [list]: owners(ADA, EVE) });
    await s.add("ada/notes", "1.0.1");
  });
  only(await s.check(both, ADA, { reviews: [s.by(WE, both)] }), /a plugin or owners\.json/);
  for (const [text, words] of [
    ["{}", /owners\.json must have owners/],
    [owners(), /needs a list of people/],
    [undefined, /owners\.json is missing/],
  ] as const) {
    const wrong = await s.change(() => s.write({ [list]: text }));
    only(await s.check(wrong, ADA, { reviews: [s.by(WE, wrong)] }), words);
  }
});

test("a first plugin comes with the list of its owners", async (t) => {
  const s = await setupRules(t);
  const first = (author: string, list?: string, more: () => Promise<unknown> = async () => {}) =>
    s.change(async () => {
      await s.add(`${author}/tasks`);
      if (list) await s.write({ [`plugins/${author}/owners.json`]: list });
      await more();
    });
  const check = (head: string, author: Someone, labels: string[] = []) =>
    s.check(head, author, { reviews: [s.by(WE, head)], labels });
  const right = await first("eve", owners(EVE));
  passes(await check(right, EVE));
  passes(await check(right, { ...EVE, login: "Eve" }));
  only(await s.check(right, EVE), BY_US);
  only(await check(await first("eve"), EVE), /comes with plugins\/eve\/owners\.json/);
  only(
    await check(await first("eve", owners(BOB)), EVE),
    /owners\.json does not name eve with the number 13/,
  );
  // The same name is not the same person.
  only(
    await check(await first("eve", owners({ ...EVE, id: 99 })), EVE),
    /does not name eve with the number 13/,
  );
  const two = await first("eve", owners(EVE), () => s.add("eve/more"));
  only(await check(two, EVE), /one plugin/);
  const list = await s.change(() => s.write({ "plugins/eve/owners.json": owners(EVE) }));
  only(await check(list, EVE), /comes with a plugin/);
  // Of an organization, which somebody of us has asked.
  const organization = await first("made-up", owners(EVE, BOB));
  only(await check(organization, EVE), /"organization confirmed"/);
  passes(await check(organization, EVE, ["organization confirmed"]));
});

test("a new author under a name that had plugins before is pointed out", async (t) => {
  const s = await setupRules(t);
  const published = s.released({ name: "ada/notes", version: "1.0.0" });
  const gone = new Map([...published.versions, ["community.eve.old", ["1.0.0"]]]);
  const head = await s.change(async () => {
    await s.add("eve/tasks");
    await s.write({ "plugins/eve/owners.json": owners(EVE) });
  });
  const reviews = [s.by(WE, head)];
  const result = await s.check(head, EVE, {
    reviews,
    published: { ...published, versions: gone },
  });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.notes, [
    "plugins/eve is new, and community.eve.old was published before: is this the same author?",
  ]);
});

test("a folder that leads elsewhere is refused before anything is written", async (t) => {
  const s = await setupRules(t);
  const sha = git(s.root, "rev-parse", "main:plugins/ada");
  const head = commitByHand(s.root, "main", "plugins", { mode: "040000", sha, name: ".." });
  // Also one that is a way to write .git on Windows.
  const blob = git(s.root, "rev-parse", "main:README.md");
  const other = commitByHand(s.root, "main", "plugins/ada/notes/src", {
    mode: "100644",
    sha: blob,
    name: "git~1",
  });
  only(
    await s.check(other, WE, { byUs: true }),
    /^plugins\/ada\/notes\/src is not as git makes it/,
  );
  only(
    await s.check(head, WE, { byUs: true }),
    /^plugins\/\.\.\/notes\/src is not as git makes it/,
  );
});

test("a plugin without an author stops every check, so not even we add one", async (t) => {
  const s = await setupRules(t);
  const text = JSON.stringify(manifestOf("community.eve.tasks"));
  const head = await s.change(() => s.write({ "plugins/eve/athena-plugin.json": text }));
  only(
    await s.check(head, WE, { byUs: true }),
    /^plugins\/eve: a plugin has its place at plugins\/<author>\/<name>$/,
  );
});

test("a version that cannot be the name of a release is refused", async (t) => {
  const s = await setupRules(t);
  for (const version of ["1.0.1-x.lock", "1.0.1-a..b", "1.0.1-a."]) {
    const head = await s.change(() => s.add("ada/notes", version));
    const result = await s.check(head, ADA, { reviews: [s.by(WE, head)] });
    only(result, /^plugins\/ada\/notes: 1\.0\.1-\S+ is no version for a plugin of the community/);
  }
});

test("nothing is changed in another plugin that no list of files shows", async (t) => {
  const s = await setupRules(t);
  const raised = await update(s);
  const clock = "plugins/bob/clock";
  const readme = git(s.root, "rev-parse", `main:${clock}/README.md`);
  const empty = { mode: "040000", sha: emptyTree(s.root), name: "nothing" };
  for (const [head, where] of [
    [commitByHand(s.root, raised, clock, empty), `${clock}/nothing`],
    [
      commitByHand(s.root, raised, clock, { mode: "100664", sha: readme, name: "README.md" }),
      clock,
    ],
    [commitByHand(s.root, raised, "plugins", { ...empty, name: "eve" }), "plugins/eve"],
    [commitByHand(s.root, raised, "docs", empty), "docs/nothing"],
  ] as const) {
    // What the author changes for all to see is right.
    assert.equal(git(s.root, "diff", "--name-only", raised, head), "");
    for (const pull of [{ reviews: [s.by(WE, head)] }, { byUs: true }]) {
      const { problems } = await s.check(head, pull.byUs ? WE : ADA, pull);
      assert.equal(problems.length, 1, problems.join("\n") || `it passed: ${where}`);
      assert.match(problems[0]!, /is not as git makes it/);
      assert.ok(problems[0]!.includes(where), problems[0]);
    }
  }
});

test("a folder that is already wrong on main counts as changed once it is repaired", async (t) => {
  const s = await setupRules(t);
  const empty = { mode: "040000", sha: emptyTree(s.root), name: "nothing" };
  const good = s.main();
  for (const [folder, words] of [
    ["plugins/bob/clock", /approval of one of the owners of plugins\/bob|one plugin/],
    ["docs", /outside of a plugin: docs/],
  ] as const) {
    const wrong = commitByHand(s.root, good, folder, empty);
    // Its files are those of main, and git makes the folders anew.
    const tree = git(s.root, "rev-parse", `${good}^{tree}`);
    const head = git(s.root, "commit-tree", tree, "-p", wrong, "-m", "Repair");
    const { problems } = await s.check(head, ADA, { base: wrong, reviews: [s.by(WE, head)] });
    assert.match(problems.join("\n"), words);
  }
  // Nor does an empty folder keep an author from a first plugin.
  const taken = commitByHand(s.root, good, "plugins", { ...empty, name: "eve" });
  const first = await s.change(async () => {
    await s.add("eve/tasks");
    await s.write({ "plugins/eve/owners.json": owners(EVE) });
  }, taken);
  passes(await s.check(first, EVE, { base: taken, reviews: [s.by(WE, first)] }));
});

test("somebody else changes a plugin when one of its owners and one of us approve", async (t) => {
  const s = await setupRules(t);
  const head = await update(s);
  passes(await s.check(head, EVE, { reviews: [s.by(ADA, head), s.by(WE, head)] }));
  only(
    await s.check(head, EVE, { reviews: [s.by(WE, head)] }),
    /approval of one of the owners of plugins\/ada: Ada/,
  );
  only(await s.check(head, EVE, { reviews: [s.by(ADA, head)] }), BY_US);
  only(
    await s.check(head, EVE, { reviews: [s.by(BOB, head), s.by(WE, head)] }),
    /one of the owners/,
  );
  // Whoever took the name of an owner is somebody else.
  const thief = { login: "Ada", id: 99 };
  only(await s.check(head, thief, { reviews: [s.by(WE, head)] }), /one of the owners/);
  only(
    await s.check(head, EVE, { reviews: [s.by(thief, head), s.by(WE, head)] }),
    /one of the owners/,
  );
  // An author with a folder and no list is ours to sort out.
  await s.onMain(() => s.write({ "plugins/ada/owners.json": undefined }));
  const later = await update(s);
  for (const person of [ADA, EVE])
    only(
      await s.check(later, person, { reviews: [s.by(ADA, later), s.by(WE, later)] }),
      /plugins\/ada has no owners\.json on main: ask us/,
    );
});

test("we change what we like from a branch here, and from a fork we are like anybody", async (t) => {
  const s = await setupRules(t);
  const byUs = true;
  const head = await s.change(async () => {
    await s.add("ada/notes", "1.0.1");
    await s.add("bob/clock", "1.0.1");
    await s.write({ "README.md": "# More\n", ".github/workflows/run.yml": "on: push\n" });
  });
  passes(await s.check(head, WE, { byUs }));
  // It is still looked at.
  const wrong = await s.change(async () => {
    await s.add("ada/notes", "1.0.0", { "README.md": "# Other\n" });
    await s.add("carol/new");
  });
  const { problems } = await s.check(wrong, WE, { byUs });
  assert.equal(problems.length, 2, problems.join("\n"));
  assert.match(
    problems.join("\n"),
    /^plugins\/ada\/notes: .*1\.0\.0 is on main: raise the version/m,
  );
  assert.match(problems.join("\n"), /^plugins\/carol\/owners\.json is missing$/m);

  const plugin = await update(s);
  const { problems: missing } = await s.check(plugin, WE);
  assert.deepEqual(missing, [
    BY_US,
    "it needs the approval of one of the owners of plugins/ada: Ada",
  ]);
  passes(
    await s.check(plugin, WE, {
      reviews: [s.by(ADA, plugin), s.by({ login: "too", id: 2 }, plugin, { byUs: true })],
    }),
  );
});

test("what is marked as a high risk needs two of us", async (t) => {
  const s = await setupRules(t);
  const head = await update(s);
  const labels = ["high risk"];
  const two = /two of us, since it is marked "high risk"/;
  only(await s.check(head, ADA, { labels, reviews: [s.by(WE, head)] }), two);
  only(await s.check(head, ADA, { labels, reviews: [s.by(WE, head), s.by(WE, head)] }), two);
  const other = s.by({ login: "too", id: 2 }, head, { byUs: true });
  passes(await s.check(head, ADA, { labels, reviews: [s.by(WE, head), other] }));
  passes(await s.check(head, WE, { labels, byUs: true }));
});

test("an approval is for the files as they were, and for nothing that came later", async (t) => {
  const s = await setupRules(t);
  const approved = await update(s);
  const both = [s.by(ADA, approved), s.by(WE, approved)];
  const check = (head: string) => s.check(head, EVE, { reviews: both });
  passes(await check(approved));

  const changed = await s.change(() => s.write({ [README]: "# Worse\n" }), approved);
  const executable = await s.change(() => chmod(path.join(s.root, README), 0o755), approved);
  for (const head of [changed, executable]) {
    const { problems, notes } = await check(head);
    assert.equal(problems.length, 2);
    assert.match(problems[0]!, /one of us$/);
    assert.match(problems[1]!, /one of the owners/);
    assert.match(notes.join("\n"), /approval of 1 is for other files/);
    assert.match(notes.join("\n"), /approval of 11 is for other files/);
  }
  // Main went on, and nothing else changed.
  await s.onMain(() => s.add("bob/clock", "1.0.1"));
  only(await check(approved), /does not have the newest main/);
  const followed = await s.follow(approved);
  passes(await check(followed));
  // The list of owners is another one now.
  await s.onMain(() => s.write({ "plugins/ada/owners.json": owners(ADA, BOB) }));
  assert.equal((await check(await s.follow(approved))).problems.length, 2);
  // Nobody has the commit that was approved any more.
  const { problems, notes } = await s.check(followed, ADA, {
    base: git(s.root, "rev-parse", "main~1"),
    reviews: [s.by(WE, "0".repeat(40))],
  });
  assert.deepEqual(problems, [BY_US]);
  assert.match(notes.join(), /approval of 1 is for a commit that cannot be found/);
});

test("any change needs a version above main and above what is published", async (t) => {
  const s = await setupRules(t);
  const reviews = (head: string) => ({ reviews: [s.by(WE, head)] });
  const first = await s.main();
  const published = s.released({ name: "ada/notes", version: "1.0.0" });
  const same = await update(s, "1.0.0");
  const onMain = /1\.0\.0 is on main: raise the version above it/;
  only(await s.check(same, ADA, reviews(same)), onMain);
  // Another one was merged, and nobody has released it yet.
  await s.onMain(() => s.add("ada/notes", "1.0.1", { "README.md": "# First\n" }));
  const second = await update(s, "1.0.1");
  only(await s.check(second, ADA, { ...reviews(second), published }), /1\.0\.1 is on main/);
  const third = await update(s, "1.0.2");
  passes(await s.check(third, ADA, { ...reviews(third), published }));
  // It has to be main as it is now, whatever GitHub calls the base.
  const old = await s.change(
    () => s.add("ada/notes", "1.0.1", { "README.md": "# Second\n" }),
    first,
  );
  only(await s.check(old, ADA, reviews(old)), /does not have the newest main/);
  // Higher than main, and not than what was released.
  const higher = s.released({ name: "ada/notes", version: "1.5.0", commit: first });
  only(
    await s.check(third, ADA, { ...reviews(third), published: higher }),
    /1\.0\.2 is not above 1\.5\.0/,
  );
});

test("a change that people have to be asked about needs a new major version", async (t) => {
  const s = await setupRules(t);
  const required = { settings: { name: { type: "text", label: { en: "Name" }, required: true } } };
  const words = /field name is new and required: this needs a new major version/;
  const check = (head: string, more = {}) =>
    s.check(head, ADA, { reviews: [s.by(WE, head)], ...more });
  // Against what is published, and against main, which may have more.
  const published = s.released({ name: "ada/notes", version: "1.0.0" });
  const minor = await update(s, "1.1.0", {}, required);
  only(await check(minor, { published }), words);
  only(await check(minor), words);
  passes(await check(await update(s, "2.0.0", {}, required), { published }));
});

test("what is blocked is not published again", async (t) => {
  const s = await setupRules(t);
  const published = s.released({ name: "ada/notes", version: "1.0.0" });
  const entry = { id: "community.ada.notes", versions: ["1.0.1"], reason, unpublished: true };
  await s.onMain(() => s.write({ "blocked.json": JSON.stringify([entry]) }));
  const head = await update(s, "1.0.1");
  only(
    await s.check(head, ADA, { reviews: [s.by(WE, head)], published }),
    /1\.0\.1 is blocked: raise its version/,
  );
});

test("other people delete and rename nothing, and stay in one folder", async (t) => {
  const s = await setupRules(t);
  const reviews = (head: string) => ({ reviews: [s.by(WE, head)] });
  for (const [work, words] of [
    [() => s.write({ [NOTES]: undefined }), /only we delete or rename a plugin/],
    [
      () => s.write({ [`${NOTES}/athena-plugin.json`]: undefined }),
      /only we delete or rename a plugin/,
    ],
    [() => rename(path.join(s.root, NOTES), path.join(s.root, "plugins/ada/words")), /one plugin/],
    [() => s.write({ "plugins/ada/owners.json": undefined }), /owners\.json is missing/],
    ...[
      "README.md",
      "blocked.json",
      "maintainers.json",
      ".github/workflows/rules.yml",
      ".gitattributes",
      "release/sign.mjs",
      "package.json",
      "pnpm-lock.yaml",
      "plugin/ada/notes/README.md",
      "plugins/README.md",
      "plugins/ada/README.md",
      "templates/tool/README.md",
    ].map((name) => [
      () => s.write({ [name]: "mine" }),
      new RegExp(`outside of a plugin: ${name.replaceAll(".", "\\.")}$`),
    ]),
    [() => s.add("bob/clock", "1.0.1"), /approval of one of the owners of plugins\/bob/],
    [
      async () => {
        await s.add("ada/notes", "1.0.1");
        await s.add("ada/words");
      },
      /one plugin/,
    ],
    [async () => {}, /changes nothing/],
  ] as [() => Promise<unknown>, RegExp][]) {
    const head = await s.change(work);
    only(await s.check(head, ADA, reviews(head)), words);
  }
});

test("an owner adds another plugin, in a folder and under an id that say the same", async (t) => {
  const s = await setupRules(t);
  const check = (head: string) => s.check(head, ADA, { reviews: [s.by(WE, head)] });
  passes(await check(await s.change(() => s.add("ada/words"))));
  const capital = await check(await s.change(() => s.add("ada/Words")));
  assert.match(capital.problems.join("\n"), /the folder Words may have only a-z/);
  const wrong = await s.change(async () => {
    await s.add("ada/words");
    await rename(path.join(s.root, "plugins/ada/words"), path.join(s.root, "plugins/ada/other"));
  });
  only(await check(wrong), /^plugins\/ada\/other: its id must be community\.ada\.other$/);
  only(
    await check(await s.change(() => s.write({ "plugins/ada/words/README.md": "a" }))),
    /athena-plugin\.json is missing/,
  );
});

test("nothing takes the name or the icon of one of ours", async (t) => {
  const s = await setupRules(t);
  const text = { en: "A" };
  const named = (name: object) => ({ meta: { name, summary: text } });
  const check = async (files: object, more: object) => {
    const head = await update(s, "1.0.1", files, more);
    return s.check(head, ADA, { reviews: [s.by(WE, head)] });
  };
  for (const name of [
    { en: "gmail" },
    { en: "G Mail" },
    { en: "Ｇｍａｉｌ" },
    { en: "ɢmail" },
    { en: "Mail", ja: "GMAIL" },
    { en: "Mail", zh_CN: "谷歌邮箱" },
  ])
    only(await check({}, named(name)), /its name .* looks like .* of ai\.phi\.gmail/);
  // Whether it is like one of ours or not.
  for (const name of [{ en: "Ꮐmail" }, { en: "Words", ru: "Слoво" }])
    only(
      await check({}, named(name)),
      /meta\.name .* has letters .* in one word: put a space or a hyphen between them/,
    );
  only(await check({ "icon.svg": OUR_ICON }, {}), /its icon is that of ai\.phi\.gmail/);
  const close = await check({}, named({ en: "Gmail Tools" }));
  passes(close);
  assert.equal(close.notes.length, 1);
  assert.match(close.notes[0]!, /its name Gmail Tools is close to Gmail of ai\.phi\.gmail/);
  only(await check({ "icon.png": "png" }, {}), /a plugin has one icon/);
  only(
    await check({}, { meta: { name: text, summary: text, icon: "icon.png" } }),
    /meta\.icon names icon\.png/,
  );
  // Nobody can say when our list is not there.
  const head = await update(s);
  only(
    await s.check(head, ADA, { reviews: [s.by(WE, head)], withoutOfficial: true }),
    /cannot be compared with our own plugins/,
  );
});

test("a plugin is looked at as `check --static` does", async (t) => {
  const s = await setupRules(t);
  const key = `sk-${"aB3".repeat(12)}`;
  for (const [files, words] of [
    [{ ".npmrc": "" }, /\.npmrc may not be in the folder/],
    [{ "package.json": '{ "scripts": {} }' }, /scripts may not be there/],
    [{ "pnpm-lock.yaml": undefined }, /pnpm-lock\.yaml is missing/],
    [{ "src/index.ts": "console.log(1);" }, /src\/index\.ts: it uses console/],
    [{ "notes.txt": key }, /notes\.txt: it has what looks like an OpenAI/],
    [{ "icon.svg": ICON.replace("<path", "<script/><path") }, /icon\.svg has a script/],
    [{ "README.md": undefined }, /README\.md is missing/],
    [{ "athena-plugin.json": "{" }, /athena-plugin\.json is not JSON/],
    [
      {
        "athena-plugin.json":
          JSON.stringify(manifestOf("community.ada.notes", "1.0.1")) + " ".repeat(64 * 1024),
      },
      /over 64 KB/,
    ],
  ] as const) {
    const head = await s.change(async () => {
      await s.add("ada/notes", "1.0.1");
      await s.write(
        Object.fromEntries(Object.entries(files).map(([name, text]) => [`${NOTES}/${name}`, text])),
      );
    });
    only(await s.check(head, ADA, { reviews: [s.by(WE, head)] }), words);
  }
  // A link is seen, and not followed.
  const link = await s.change(async () => {
    const blob = git(s.root, "hash-object", "-w", "/etc/hosts");
    await s.add("ada/notes", "1.0.1");
    git(s.root, "update-index", "--add", "--cacheinfo", `120000,${blob},${NOTES}/src/hosts`);
    git(s.root, "checkout-index", "--force", "--all");
  });
  only(await s.check(link, ADA, { reviews: [s.by(WE, link)] }), /src\/hosts is a link/);
});

test("a key is found in any file, and the console only in a plugin", async (t) => {
  const s = await setupRules(t);
  const key = `sk-${"aB3".repeat(12)}`;
  const check = async (files: Record<string, string>) =>
    s.check(await s.change(() => s.write(files)), WE, { byUs: true });
  // Beside the scripts of a release, the templates and the plugins, which have none.
  passes(await check({ "scripts/run.mjs": "console.log(1);" }));
  only(await check({ "docs/more.md": key }), /^docs\/more\.md: it has what looks like/);
});

test("a plugin that we delete has every version blocked", async (t) => {
  const s = await setupRules(t);
  const published = s.released(
    { name: "ada/notes", version: "1.0.0" },
    { name: "ada/notes", version: "1.1.0" },
    { name: "bob/clock", version: "1.0.0" },
  );
  const id = "community.ada.notes";
  const gone = (versions?: string[]) =>
    s.change(() =>
      s.write({
        [NOTES]: undefined,
        ...(versions && { "blocked.json": JSON.stringify([{ id, versions, reason }]) }),
      }),
    );
  // Also while our own list cannot be read: a bad plugin has to go at once.
  const check = async (head: string) =>
    s.check(head, WE, { byUs: true, published, withoutOfficial: true });
  assert.equal((await check(await gone())).problems.length, 2);
  only(
    await check(await gone(["1.0.0"])),
    `blocked.json: ${id} 1.1.0 has to be blocked, since its source is gone`,
  );
  passes(await check(await gone(["1.0.0", "1.1.0"])));
  only(await check(await gone(["1.0.0", "1.1.0", "1.2.0"])), /1\.2\.0 was never published/);
  const manifestOnly = await s.change(() =>
    s.write({ [`${NOTES}/athena-plugin.json`]: undefined }),
  );
  assert.match((await check(manifestOnly)).problems.join("\n"), /athena-plugin\.json is missing/);
});

test("the files that say how all is published are read before they count", async (t) => {
  const s = await setupRules(t);
  const check = async (name: string, content: string | undefined) => {
    const head = await s.change(() => s.write({ [name]: content }));
    return s.check(head, WE, { byUs: true, withoutOfficial: true });
  };
  const { publicKeys: keys } = s;
  passes(
    await check(
      "keys.json",
      JSON.stringify({ main: { primary: "", backup: keys.backup, retired: [keys.primary] } }),
    ),
  );
  passes(await check("maintainers.json", JSON.stringify([WE, BOB])));
  // Also when it is our list that is new.
  const settings = JSON.parse(await readFile(path.join(s.root, "repository.json"), "utf8"));
  settings.official[0].keys.backup = keys.backup;
  only(await check("repository.json", JSON.stringify(settings)), /a key of main is one of our own/);
  for (const [name, content, words] of [
    ["keys.json", "{}", /no keys for main/],
    ["keys.json", JSON.stringify({ main: keys, staging: keys }), /only main is published/],
    // Those of FROM_OURS: whoever has one could sign for both.
    [
      "keys.json",
      JSON.stringify({ main: { primary: keys.primary, backup: "two" } }),
      /^keys\.json: a key of main is one of our own lists/,
    ],
    ["blocked.json", '[{ "id": "ai.phi.gmail" }]', /ai\.phi\.gmail/],
    ["approved-packages.json", "[{}]", /approved-packages\.json/],
    ["repository.json", "{}", /publisher/],
    ["maintainers.json", "[]", /maintainers\.json needs a list of people/],
    ["maintainers.json", undefined, /maintainers\.json is missing/],
    ["keys.json", undefined, /keys\.json is missing/],
  ] as const)
    only(await check(name, content), words);
});

test("what strangers wrote begins no line, whatever they call a file", async (t) => {
  const s = await setupRules(t);
  const name = "x\n::add-mask::y";
  const head = await s.change(async () => {
    await s.write({ [`plugins/ada/${name}/${name}`]: "a", [name]: "b" });
  });
  const { problems } = await s.check(head, ADA);
  assert.ok(problems.length);
  for (const problem of problems) assert.doesNotMatch(problem, /\n/);
});

test("each package that a lockfile has more than main is named", async (t) => {
  const s = await setupRules(t);
  /** One plugin that uses these, one below the other. */
  const files = (...ids: string[]) => {
    const [name, version] = ids[0]!.split("@") as [string, string];
    const resolution = { integrity: `sha512-${"A".repeat(86)}==` };
    return {
      "package.json": JSON.stringify({ private: true, dependencies: { [name]: version } }),
      "pnpm-lock.yaml": JSON.stringify({
        lockfileVersion: "9.0",
        importers: { ".": { dependencies: { [name]: { specifier: version, version } } } },
        packages: Object.fromEntries(ids.map((id) => [id, { resolution }])),
        snapshots: Object.fromEntries(
          ids.map((id, at) => {
            const below = ids[at + 1]?.split("@");
            return [id, below ? { dependencies: { [below[0]!]: below[1] } } : {}];
          }),
        ),
      }),
    };
  };
  const check = async (head: string) => {
    const result = await s.check(head, ADA, { reviews: [s.by(WE, head)] });
    passes(result);
    return result.notes;
  };
  const first = await s.change(() =>
    s.add("ada/tasks", "1.0.0", files("good@1.0.0", "leaf@1.0.0")),
  );
  assert.deepEqual(await check(first), [
    "plugins/ada/tasks: pnpm-lock.yaml brings 2 packages: good, leaf",
  ]);
  await s.onMain(() => s.add("ada/notes", "1.0.0", files("good@1.0.0", "leaf@1.0.0")));
  const add = (version: string, ...ids: string[]) =>
    s.change(() => s.add("ada/notes", version, files(...ids)));
  assert.deepEqual(await check(await add("1.0.1", "good@1.0.0", "leaf@1.0.0")), []);
  assert.deepEqual(await check(await add("1.0.1", "good@1.0.0", "leaf@1.0.1", "more@2.0.0")), [
    "plugins/ada/notes: new in pnpm-lock.yaml: leaf@1.0.1, more@2.0.0",
  ]);
});

test("a list of owners with the login of somebody else is pointed out", async (t) => {
  const s = await setupRules(t);
  const notes = async (...people: Someone[]) => {
    const head = await s.change(() => s.write({ "plugins/ada/owners.json": owners(...people) }));
    const result = await s.check(head, ADA, { reviews: [s.by(WE, head)] });
    passes(result);
    return result.notes;
  };
  assert.deepEqual(await notes(ADA, WE, BOB), []);
  assert.deepEqual(await notes(ADA, { login: "We", id: 99 }), [
    "plugins/ada/owners.json: We has the number 99 there, and the one we know has 1",
  ]);
  assert.deepEqual(await notes({ ...ADA, id: 98 }, ADA), [
    "plugins/ada/owners.json: Ada has the number 98 there, and the one we know has 11",
  ]);
});
