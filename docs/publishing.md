# Packages, signatures and publishing

For those who publish, and for anybody who wants to check what we do.

## A package

An `.athenapkg` is a ZIP with another ending; renamed to `.zip` it opens anywhere.
Packing the same source gives the same bytes. `athena-plugin.json` is at the top,
beside `index.mjs`, the introductions, the icon and `LICENSES.txt`.

The ZIP's comment holds the signature:

```json
{ "format": 1, "key": "primary", "signature": "<base64>" }
```

It is an Ed25519 signature over the text `athenapkg-v1`, a zero byte, and the
whole ZIP with an empty comment. The name of the file is not part of it.

## The list

Each of the two published branches has a list: `v1/index.json` on this repository's site
is the one of `main`, and `staging/v1/index.json` the one of `staging`. A list has every
plugin with its newest versions and the SHA-256 of each package, and the blocked
versions. Its text is signed too:

```json
{ "key": "primary", "signature": "<base64>", "index": "<the list, as text>" }
```

`serial` is the time the list was made, in seconds, and Athena takes none that is
older than the one it has. Beside the list are the introductions and icons, which are shown
before a plugin is installed.

An entry says what the plugin brings (`kind`) and, for a service Athena connects or an
IM channel, which one (`service`, `channel`). These stay the same in every version.
A version names the keys the plugin is given itself (`givenToPlugin`); Athena puts
all other keys on the requests and the plugin never sees them. A package that is
given a key the list does not name is not installed.

## Publishing

Two branches are published. Everything else is work that nobody gets yet.

|              | `staging`                                      | `main`                                  |
| ------------ | ---------------------------------------------- | --------------------------------------- |
| For          | Test versions of Athena                        | Everybody                               |
| Merging      | Anybody who may write, when the check is green | Only an administrator                   |
| Publishing   | By itself, after every merge                   | After an administrator approved the run |
| Release tags | `staging/ai.phi.gmail-v1.0.1`                  | `ai.phi.gmail-v1.0.1`                   |
| Environment  | `publish-staging`                              | `publish`                               |
| Keys         | `staging` in `keys.json`                       | `main` in `keys.json`                   |

The keys differ, so what is signed without an approval never installs in the Athena of
everybody. The same version is therefore signed twice, and each branch is compared with
its own releases alone.

[`repository.json`](../repository.json) names the repository the packages are
released in, and the site and the tags of each branch. Its `publisher` is `phi`: the tools
take only plugins whose id starts with `ai.phi.` here. The plugins by other people have
[a repository of their own](../README.md#community-plugins), for which
[the tools](../tools/README.md) have other rules. No code and no workflow has the names,
addresses and tags of this file. `publish.yml` takes the branch it runs for, and `pnpm check` the one
a pull request is for; `--branch` names another one.

### From a change to everybody

1. Open the pull request for `staging`. Once it is merged, the new versions are published
   there.
2. When they have proved themselves, open a pull request from `staging` to `main`. An
   administrator merges it with a **merge commit**. Squashed, the two branches would
   drift apart, and every later merge would have conflicts.
3. The run waits at **Sign** for the approval of an administrator, for up to 30 days. A
   newer commit on `main` waits for that run to end, and only the newest one can be
   signed: when there is one, reject the old run and approve the new one.

A repair that cannot wait for `staging` goes to `main` by a pull request of its own.
Merge `main` back into `staging` right after, also with a merge commit, or `staging` keeps
the mistake and the two branches drift apart.

### What a run does

A merge into either branch runs [`publish.yml`](../.github/workflows/publish.yml):

1. **Test** runs the tests and loads every package. It runs the plugins' code, so
   nothing it makes is used.
2. **Build** downloads every package the branch has published and packs what is new. It
   runs code of our dependencies, so it has no key and may write nothing.
3. **Sign** has the private key of the branch. It installs nothing and runs no plugin.
   It signs only new versions of plugins in this repository, whose manifest,
   introductions and icon are the reviewed ones, and none that is blocked on either
   branch. It cannot compare the code itself.
4. **Upload** puts the packages into the releases.
5. **Site** puts the new list into the branch `site`, which has the whole site. It
   changes only the part of its own branch.
6. **Pages** puts the newest `site` online, with the lists of both branches, and waits
   until people get the new one.

The last four run only `tools/dist/sign.mjs` and `tools/dist/publish.mjs`, and
`.github/scripts/other-blocked.sh`, which reads what the other branch has blocked. All
three were reviewed and committed. After a change of `tools/sign.mts`,
`tools/publish.mts` or what they import, run `pnpm build:dist` and commit both.
The check of a pull request compares them, and **Test** does it again. `tools/dist/status.mjs` is for the community's
repository alone.

A job takes what another one made by the number that GitHub gave the artifact, never by
its name. The code that **Test** runs can put something else under the same name; the
number is gone then, and the run stops. No job keeps packages for another run either, and
none that has a key or may write installs any. `tools/workflows.test.ts` reads all
workflows for this.

Until the last step people have the list from before. When a step fails, start
the failed jobs again: a package that is there already is used again when it is
the same, and stops the run when it is not. When a download says that the number of an
artifact was not found, start all jobs again. Only the run of the newest commit on
its branch goes through, and no list replaces a newer one, so an old run that is
started again cannot free a blocked version.

The run on `staging` could write into the part of `main` on the site, since nobody
approves it. It cannot make a list there that Athena takes: it does not have the key,
and an Athena that has a list takes no older one. Two things remain possible until the
site is put right. The list of `main` cannot be loaded; then Athena keeps the one it has.
Or an older list that `main` really signed is there again; then an Athena that never had
one, such as a fresh install, takes it, and with it versions that were blocked since.

While the list of `main` that is online cannot be read, `main` cannot publish at all, not
even an urgent block: **Sign** stops, since it cannot tell which list may follow. To put
it right:

1. Restore the files of `main` in the branch `site`, which are `v1/`, as its last good commit
   had them. Do it with a new commit; the branch takes no force push.
2. In an earlier run of either branch, start the job **Pages** again. It puts the newest
   `site` online. GitHub allows that for 30 days; after that, run `publish.yml` on `staging`,
   which does the same.
3. Run `publish.yml` on `main`.

### What must not be deleted

- **The tag of a release.** Its version could no longer be downloaded, and the next run
  would sign the same version again. When old commits are to go, move the tags to new
  ones: the addresses have only the names of the tags.
- **The branch `site`.** A run that starts with an empty one would put a site online
  that has no list of the other branch, so it stops when that list is online. Restore the
  branch from its last commit, which the step **Put the list into the branch `site`** of the
  last run shows, and start the failed jobs again.

## Trying plugins in Athena first

```bash
pnpm local-store                            # every plugin
pnpm local-store plugins/groq               # only these
```

It packs the plugins as they are in the checkout, signs them with a key of this checkout,
and serves them with a list of their own, only to this computer. It prints
`PHI_PLUGIN_STORE_URL` and `PHI_PLUGIN_STORE_KEYS`: an Athena that runs from its
sources and is started with both takes its plugins from there. The packaged Athena has
its own two built in and does not read these.

So this is only for people who have the sources of Athena, which are not public. Everybody
else can try a plugin whose id starts with `community.`: Athena installs its package from the
file, after a warning that nobody signed it. The templates of
[the community's repository](../README.md#community-plugins) say how to make one. For a plugin
whose id starts with `ai.phi.` there is no such way: Athena takes it only with our signature.

The address and the key stay the same, so Athena's settings need them only once. The port is
28791; when that is in use, choose another with `--port`. The key is made at the first start
and stays in `.cache/local-store-key.pem`, which Git ignores. Without the file, or when it is
broken, the next start makes a new key, and Athena needs the new `PHI_PLUGIN_STORE_KEYS`.

Run it again after a change. Ctrl+C ends it, and only the key stays behind. It reads no
release and writes nothing else into the repository.

A program that starts it adds `--for-parent`, and `--port 0` for any free port. Once the
plugins are served, standard output gets one line, `{"url":"…","keys":{"primary":"…","backup":""}}`,
and all else goes to standard error. It ends when its standard input is closed, so it does
not outlive its parent. The code of a plugin runs once while it is packed. What it writes to
descriptor 1 itself, or a program it starts, still gets to standard output before that line,
so read until a line parses as `{url, keys}` and leave out the others.

## The packages for others

Here the plugins use the sources of `sdk/`, `shared/` and `tools/`. Others use them as
packages, which are releases of this repository and not on npm:

| Package                        | What it is for                                                                                                                      | Release             |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `@phi-ai/athena-plugin-sdk`    | The interface between Athena and a plugin: Athena and every plugin use it                                                           | `sdk-v<version>`    |
| `@phi-ai/athena-plugin-shared` | The code in `shared/`, for plugins in another repository. Every file is an entry, such as `/ai-sdk/provider`                        | `shared-v<version>` |
| `@phi-ai/athena-plugin-tools`  | The command `athena-plugin`, which checks, packs, signs and publishes the plugins of any repository. It has its own copy of the SDK | `tools-v<version>`  |

A `package.json` names the address of the `.tgz` in the release, and the lockfile keeps
its checksum. TypeScript finds the types only with `"moduleResolution": "bundler"`.

The package of the tools also has a folder `release/`: the committed `sign.mjs`,
`publish.mjs` and `status.mjs` of `tools/dist/`, for the workflows of the community's
repository, and `locked.json` with the checksums of all that the tools bring, from
`pnpm-lock.yaml`. The community takes new tools only when its own files and checksums are
the same ([Pull requests](../tools/README.md#pull-requests)). The address of the repository
in the three packages is the one in `repository.json` when they are made.

`pnpm build:packages` makes all three in `packages/`, or only those it is given:
`pnpm build:packages sdk`. The tests install them in an empty folder and pack plugins
there. They also make a repository like the community's, with the tools alone and a plugin
of each kind, and hold it to the community's rules. For that they need npm.

Their tags are the same on both branches, so the versions differ: `staging` releases only
prereleases, such as `1.2.0-beta.1`, and `main` only versions without a `-`. The run
stops at any other.

To release one, raise the version in its `package.json`, merge, and start
[`packages.yml`](../.github/workflows/packages.yml) for it on that branch:

1. **Test** runs all tests. Nothing it makes is used.
2. **Build** makes the package. It may write nothing.
3. **Release** makes the tag on the commit the run is for, then the release with the
   package. It installs nothing.

A tag that is there already ends the run, so the workflow never replaces a release.
Somebody who may write to the repository still can, by hand; do not, and raise the
version instead. When the run stops between the tag and the release, nobody could
download that version yet: delete this tag and start the run again.

No plugin of this repository contains the version of a package, so raising it changes
none. A change of the code in `sdk/` or `shared/` still does, as below.

## Versions

- A change of a plugin needs a higher version, also when only `shared/` or `sdk/`
  changed. The check names the plugins.
- An update inside a major version is installed without asking. So these need a new
  major version, and the check finds them:
  - **Fields** of settings, connections and bots: one that is gone, has another type or
    is newly required; another address for a key; another `default` of a `url`; an
    option of a `select` that is gone or has another address; a `number` that takes
    fewer numbers; a `modelChoice` that needs more of a model.
  - **Providers**: one that is gone, no longer has one of its abilities, or starts
    or stops having connections.
  - **Tools**: one that is gone, a new or old one that now changes things, one that
    may now be used in investigations, or an input that is newly required.
  - **Data sources with their own code**: an action that is gone, now changes things, no
    longer asks each time or may now be used in investigations; an input that is newly
    required; and whatever makes every account sign in again
    ([the list](source-plugins.md#when-a-new-major-version-is-needed)). In its form that
    is a field that is newly required or has another type, or an option that is gone.
    A field that is gone is not.
  - **Others**: a new host of an IM channel, a data source that now watches the
    accounts, and a key the plugin is newly given itself.
- Data the plugin saved itself in another form needs one too; no check sees that.
- The kind of a plugin, and the service or IM channel it is for, never change. No
  version may do that: it is another plugin.
- `sdk/` has two versions, for two things:
  - `PLUGIN_API_VERSION` in `sdk/src/athena-plugin.ts` is the version of the
    interface. Athena has one, and `engines.athenaPluginApi` of a plugin says which
    ones it works with. What only adds to the interface raises the minor version;
    what breaks a plugin raises the major one. A mere fix does not raise it.
  - `version` in `sdk/package.json` is the version of the package, and every release
    of it needs a higher one. A mere fix raises only this one, by its last number. A
    new version of the interface raises it too, by its minor or major number.
- No code compares the two, and they need not be equal. The range for the SDK in the
  `peerDependencies` of `shared/package.json` must take the version of the package.

## Blocking a version

Add it to `blocked.json` and merge. For a version that everybody has, do that on `main`
and merge `main` back into `staging`:

```json
[
  {
    "id": "ai.phi.example",
    "versions": ["1.0.0"],
    "reason": { "en": "It sends keys to a wrong address.", "zh_CN": "它会把 Key 发到错误的地址。" }
  }
]
```

Both branches have the same file, and an entry is for both lists. When only `staging` has
published the version, say so, or `main` could not publish any more:

```json
{
  "id": "ai.phi.example",
  "versions": ["1.0.1"],
  "reason": { "en": "It loses drafts.", "zh_CN": "它会丢失草稿。" },
  "branches": ["staging"]
}
```

`branches` only decides which lists have the entry. **No branch signs a version that is
blocked on any branch**, or what was found to be bad on `staging` would come to
everybody from `main`. Raise the version of the plugin before the merge. The check and
the run read the newest `blocked.json` of the other branch for that. The run does it before
it signs, before it uploads and before it changes the site, so also after it waited for
its approval or was started again.

When a run stops after the package was uploaded and before the site changed, the version has
a release, but nobody was offered it. If it is blocked for the other branch by then, in the
`blocked.json` of either one, that run and every later one stops and says so, since its list
would be the first to offer the version. So do both: raise the version of the plugin, and
block the uploaded version for this branch too, with an entry that names it in `branches`
or has no `branches`. The check of a pull request says the same, when it can load the list
people get.

Once **Site** has put the list into the branch `site`, only an entry for this branch helps:
the next **Pages** of either branch puts that list online.

A version that the list of `main` offers already stays there until an entry for `main` blocks
it. Only an online list of the same key counts. So the first list that is signed with another
key, such as `backup`, may have no version that is blocked for the other branch.

A version that has no release on the branch is taken for a typing error: `pnpm check` and
the release stop. The exception is a version somebody signed with a stolen key. It is
only on people's computers, or its release was deleted, and still has to be
blocked. Give it an entry of its own with `"unpublished": true`:

```json
{
  "id": "ai.phi.example",
  "versions": ["1.0.7"],
  "reason": { "en": "It was not made by us.", "zh_CN": "这个版本不是我们发布的。" },
  "unpublished": true
}
```

It concerns every version of its entry, and none of them is looked for any more, so
do not use it for a version that was released. It only changes this check: the
versions are in the list like any other blocked ones, and the list does not say
that they were unpublished.

Athena stops the blocked versions as soon as it has the new list, and installs a fixed
one if there is one. A blocked version is never published again: raise the version.

## The keys

Each branch has two keys of its own, `primary` and `backup`, and none in common with the
other. `node tools/generate-key.mts primary --out <file>` makes a key and prints its
public half, which goes to the part of the branch in `keys.json` and into Athena.
Whoever has only the package of the tools uses `athena-plugin generate-key`.
`primary` is the secret `PLUGIN_SIGNING_KEY` of the branch's environment; `backup` is only
in a password manager. Delete the files afterwards.

```json
{
  "staging": { "primary": "<public key>", "backup": "<public key>" },
  "main": { "primary": "<public key>", "backup": "<public key>" }
}
```

A branch without keys can be checked, and its run stops at **Sign**.

When a `primary` is lost or stolen, only its branch is concerned:

1. Take it out of the environment, `publish` or `publish-staging`, and find out how it got
   away.
2. Compare the branch's releases with the last list you know is good (the `signed` file of
   its run, or the history of the branch `site`), and delete every release that is not in
   it and that no run made. The text of a release names the commit it was made from, but a
   thief can write that too. A package signed with the stolen key looks like ours, so what
   stays here is listed again.
3. Put `backup` in its place, set the environment's variable
   `PLUGIN_SIGNING_KEY_NAME` to `backup`, and run the workflow on the branch.
4. Once Athena has seen a list signed with `backup`, it never takes one of
   `primary` again, whatever its `serial`.
5. Replace both keys of the branch, as below.

Between the theft and the new list we cannot protect anybody.

### Replacing both keys of a branch

1. Make two new keys. Publish an Athena that has the new public ones, and wait
   until most people have it: **an older Athena takes no list and no package from
   the new keys.** It keeps its plugins and its last list, and gets no update and
   no new block. The new Athena takes nothing from the old keys in turn, so weigh
   the two when you choose the day of the next steps.
2. In one pull request, put the new public keys into the branch's part of `keys.json`, move
   the old ones to its list `retired`, and raise the version of every plugin: a package
   with an old signature is no longer listed. `pnpm check --branch <branch>` names the
   plugins.
3. Put the new `primary` into the branch's environment, remove
   `PLUGIN_SIGNING_KEY_NAME` there, and merge.

```json
{
  "staging": { "primary": "<as before>", "backup": "<as before>" },
  "main": {
    "primary": "<new>",
    "backup": "<new>",
    "retired": ["<old primary>", "<old backup>"]
  }
}
```

## Setting up the repository

These settings are not in the files, and the keys are only as safe as they are. Make them
in this order. The repository is public first: only then can a release wait for an
approval.

1. **Security**: private vulnerability reporting is on; `SECURITY.md` points there.
2. **Branch `main`**, in two rules:
   - Only administrators may update it. The exception in the rule is for the role of the
     repository's administrators alone, and only for pull requests.
   - For everybody, administrators too: no force push, no deletion, changes only by pull
     request, the check **check** green, and only merge commits.

   No approval of a pull request is asked for: GitHub lets nobody approve their own, so an
   administrator could not merge one. Try the rules: somebody who may only write must not
   be able to merge into `main`, and an administrator must.

3. **Branch `staging`**: no force push, no deletion, changes only by pull request, and
   the check **check** green. No approval.
4. **Branch `site`**: no force push, no deletion. Nothing else: the runs push to it. It
   appears with the first release, and the rule can be there before.
5. **Environment `publish-staging`**: only the branch `staging` may use it. No approval.
6. **Environment `publish`**: only the branch `main` may use it, and the repository's
   administrators have to approve (GitHub takes up to six). They may approve a run they
   started themselves.
7. **Environment `github-pages`**: only the branches `main` and `staging`.
8. **Pages**: the source is **GitHub Actions**.
9. **Actions**: the token of a workflow may only read by default, and a pull
   request of somebody new waits for approval.
10. **Keys**: the `primary` of each branch goes into its environment as the secret
    `PLUGIN_SIGNING_KEY`. A secret of the repository would be open to every workflow. The one
    of `main` goes in only when `publish` asks for the approval.
11. **Variable** `PUBLISH_PLUGINS` of the repository: `true`. Without it nothing is
    published, as in a fork. Set it last, then start `publish.yml` by hand on `staging`.
