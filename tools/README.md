# Athena plugin tools

The command `athena-plugin` checks, tests, packs, signs and publishes the plugins of a
repository:

```bash
athena-plugin package plugins/example     # one plugin, into dist/
athena-plugin package --all               # every plugin
athena-plugin test plugins/ada/example    # of the community: installs it alone, runs its tests
athena-plugin test --all
athena-plugin check                       # packs all and compares them with the releases
athena-plugin check --static              # of the community: reads the files alone
athena-plugin rules --pr <number> --commit <commit> [--result <file>]   # may it be merged?
athena-plugin merge --pr <number> --commit <commit>   # with your own `gh`
athena-plugin release build <work>        # collects what is published, packs what is new
athena-plugin sign <work> --other-blocked <file>   # with the private key in PLUGIN_SIGNING_KEY
athena-plugin publish <upload|ready> <work> --other-blocked <file>
athena-plugin publish confirm <work>
athena-plugin publish place <work> <site> # puts the list into a checkout of the branch `site`
athena-plugin local-store [<plugin folder>...]     # serves them to an Athena on this computer
athena-plugin generate-key <primary|backup> --out <file>   # prints the public half
```

It works on the repository in the current folder, or on the one after `--root`. Other
paths are from the current folder. Beside its plugins the repository has
`repository.json`, `keys.json` and `blocked.json`; `package` needs none of them, and
`package --all` only the first. Its `publisher` says whose plugins these are:

|                       | `"phi"`              | `"community"`               |
| --------------------- | -------------------- | --------------------------- |
| A plugin's folder     | `plugins/<name>`     | `plugins/<author>/<name>`   |
| Its id                | `ai.phi.<name>`      | `community.<author>.<name>` |
| Published branches    | `staging` and `main` | `main`                      |
| The order in the list | `order.json`         | by id                       |
| One file more         |                      | `approved-packages.json`    |

## Our repository

Two branches are published, `staging` and `main`, each with a list, tags and keys of its
own. All commands but `package` are for one of them:

- `--branch staging|main` names it.
- Without it, `check` and `release build` take the branch that `GITHUB_BASE_REF` or
  `GITHUB_REF_NAME` has, and otherwise `staging`.
- `sign` and `publish` take only the one in `GITHUB_REF_NAME`, and stop on any other branch.

`--other-blocked <file>` is the `blocked.json` that the other branch has now, or `[]` when
there is no such branch. A version that is blocked in it or in the own one is not signed,
and not listed for the first time either; its entries do not go into the list. `sign`,
`publish upload` and `publish ready` need it, and `check` looks only at the own file without
it.

## The community's repository

There is only `main`, with one list for every Athena. So `--branch` can be left out,
though `sign` and `publish` still stop in a run of another branch. `--other-blocked` and
`publish place` are refused: `site/` in the work folder is the whole site.

`repository.json` also has `packagesFrom`, the repositories whose releases have our SDK and
shared code, and `official`, the address and the public keys of each of our own lists.
`blocked.json` takes only plugins of the community, and no `branches`. A plugin whose source
is deleted needs every released version blocked.

An old package that the tools of today cannot read is left out of the list with a
warning. Its version still counts: it can be blocked, and a new one has to be above it, by
a major version when it is the highest.

`approved-packages.json` is `[]`, until a key is replaced. Then it names each old package
that stays, with the SHA-256 of the whole file:

```json
[{ "id": "community.ada.notes", "version": "1.0.1", "sha256": "<64 hex digits>" }]
```

Only these and what the keys in use signed are listed. A lost key goes to `retired` in
`keys.json`, which is for the list that is online alone. As long as one is there, `primary`
may be empty, and `--key backup` signs. A release that the lost key signed and that is not
named is left out with a warning, whatever its id.

### A plugin and its dependencies

Each plugin has its own `package.json`, with nothing but `name`, `private`, `type`,
`dependencies` and `devDependencies`, and its own `pnpm-lock.yaml`. Every version is exact
and from npm, except our SDK and shared code, which come as a `.tgz` from a release of one
of `packagesFrom`. Files that begin with a dot, `node_modules`, `dist`,
`pnpm-workspace.yaml`, `tsconfig.json`, `jsconfig.json`, links and submodules may not be in
the folder.

`package`, `test`, `check`, `release build` and `local-store` copy the folder and
install there with pnpm 12.15.0, which has to be the `pnpm` in `PATH`. No script of a
package runs, and a package that is less than a day old on npm stops the install; a day
later the same lockfile passes. A package is made only from the copy and what is installed
in it. A dependency without a license file needs one in `licenses/<package>.txt` of the
plugin. The tools write `LICENSES.txt` and `SOURCE.json`, so nothing else at the top of a
package may have one of these names, in capitals or not.

A line of the lockfile decides which package another one gets for a name, so the lockfile is
code. After the install each package has to have got what its own `package.json` asks for,
under that name or as its own `npm:` alias, and all its `dependencies`; otherwise the command
stops, as it does over a package in the lockfile that nothing uses. That is read from the disk,
folder by folder, so nothing is left out that code can find. pnpm hoists nothing: a package
finds what it names itself, and besides that only what the plugin's own `package.json` names. Whether a version is in
the range that is asked for is not checked. What pnpm adds to packages that forgot to name
something is in `pnpm-adds.mts`: look again when the version of pnpm changes. `rules` has a
note with every package that is new in a lockfile.

All but `release build` then start the package in a process of its own: `activate()` has to
return, and everything that the manifest declares has to be registered. `test` also runs
each `*.test.ts` in such a process. Types are not checked. These processes get no variable
but `PATH` and an empty `HOME` and `TMPDIR`, yet **they are no jail**: a plugin has the
rights of whoever starts them. So let nothing secret be there, and hand on no file from a
run that started a plugin.

`release build` starts none. It writes `SOURCE.json` into each package, with the git tree of
the plugin's folder and the kind of the plugin. So it needs a commit without changes in that
folder. A version that is published is compared by that tree: it is neither read, installed
nor packed again, also when the tools have changed. `package --all` and `test --all` leave
it out too, when its release is signed with a key in use.

`check --static` reads the files of the plugins that are not published as they are, and
asks GitHub for the releases of this repository. It installs, packs and starts nothing, so
no plugin can change what the same job makes of another one. The rest of what `check` finds
has to have been found before.

An `athena-plugin.json` is at most 64 KB, and a plugin has one icon. `assets.json` may not
list a README or an icon: the list shows these, so they have to be in the folder itself.

`check` packs a plugin with its `SOURCE.json` too, and makes the list with it and the newest
published versions, so that it finds what would stop a release: a package or a list that is
too long.

### Pull requests

`rules` says whether a pull request may be merged. It is started in a checkout of `main` as
it is now, asks GitHub for the pull request, and only reads it out of git: nothing of it is
checked out, installed or run. `main` decides who may do what, never the pull request:

- `maintainers.json` has us: `[{ "login": "someone", "id": 1234567 }]`.
- `plugins/<author>/owners.json` has the owners of the plugins there:
  `{ "owners": [{ "login": "someone", "id": 1234567 }] }`.

Only the number counts, which `https://api.github.com/users/<login>` has. A login can become
somebody else's. When an `owners.json` has the login of one of us or of the author with
another number, a note says so.

| Who                                         | May change                                                                                            | Needs the approval of        |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------- |
| An owner                                    | one plugin of theirs, or `owners.json` alone                                                          | one of us                    |
| A new author                                | a new folder `plugins/<their login in small letters>`, with one plugin and an `owners.json` with them | one of us                    |
| Anybody else                                | one plugin                                                                                            | one of its owners, one of us |
| One of us, from a branch of this repository | everything                                                                                            | nobody                       |

With the label `organization confirmed` a new folder may have another name, and with
`high risk` two of us have to approve. An approval counts as long as the plugin and the list
of its owners are the same as in the commit it was given for. The owner of a plugin is known
as the author of the pull request: when its branch is in a fork of somebody else, who can add
to it, a note says so.

A plugin needs a higher version than on `main` and than any that is published. It is like
`1.2.3` or `1.2.3-beta.1`, since it is in the name of a tag and of a file. It may not
have the name or the icon of one of ours; a name that is only close is a note for whoever
reviews it. No word of a name may mix Latin with a script whose letters look like it, such as Cyrillic or Greek: put a space or a hyphen between them. A plugin that is deleted needs every released version in `blocked.json`.

A path has at most 180 characters, since git on Windows stops at about 260. Code may have no
character that nobody sees or that changes the order of what is shown, but for the ones that
emoji and some scripts need: write it as an escape.

`keys.json` may have no key of the lists in `official`. When keys are replaced, a note names
each published version that is then left out of the list, because only a replaced key signed
it and it is not in `approved-packages.json`.

A plugin on `main` that cannot be packed stops every release, also one that blocks another
plugin. Then one of us opens a pull request that puts its folder back to exactly what is
published, although that version is lower, or removes it when it was never published; what
has to be blocked can go into the same one.

New tools come in a pull request of their own. `package.json` and `pnpm-lock.yaml` at the top
have `@phi-ai/athena-plugin-tools` and nothing else, from a stable release of one of
`packagesFrom`. `release/` has the files of that package's `release/`, to the byte, without
`locked.json`, which has the checksums of all that the tools bring with them. So copy
`node_modules/@phi-ai/athena-plugin-tools/release/*.mjs` after the install:

```json
{ "packages": { "esbuild@0.28.2": "sha512-…" }, "pnpm": { "pnpm@12.15.0": "sha512-…" } }
```

`pnpm-workspace.yaml` has `allowBuilds: { esbuild: false }`, without which pnpm does not
install them, and nothing else. No other file at the top may tell pnpm anything: no `.npmrc`,
no `.pnpmfile.cjs`, no `node_modules`. Tools that are older than those on `main` are a note.

`release/status.mjs` writes the result to the commit as the status `rules`, together with a
digest of all that the rules went by. An approval can be withdrawn after that, and nothing
starts the rules then. So merge only with `merge`: it starts `rules.yml` once more, waits for
that run, compares the digest with what there is now, and merges that one commit.

## Packing

Packing the same source with the same version of the tools gives the same bytes. The
tools have an SDK of their own to read manifests with. A plugin is packed with the
`@phi-ai/athena-plugin-sdk` that is installed for it, whose types and those of
`@phi-ai/athena-plugin-shared` need `"moduleResolution": "bundler"` in its
`tsconfig.json`.
