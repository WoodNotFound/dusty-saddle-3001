# Athena plugin tools

The command `athena-plugin` checks, packs, signs and publishes the plugins of a
repository:

```bash
athena-plugin package plugins/example     # one plugin, into dist/
athena-plugin package --all               # every plugin
athena-plugin check                       # packs all and compares them with the releases
athena-plugin release build <work>        # collects what is published, packs what is new
athena-plugin sign <work> --other-blocked <file>   # with the private key in PLUGIN_SIGNING_KEY
athena-plugin publish <upload|ready> <work> --other-blocked <file>
athena-plugin publish confirm <work>
athena-plugin publish place <work> <site> # puts the list into a checkout of the branch `site`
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

## Packing

Packing the same source with the same version of the tools gives the same bytes. The
tools have an SDK of their own to read manifests with. A plugin is packed with the
`@phi-ai/athena-plugin-sdk` that is installed for it, whose types and those of
`@phi-ai/athena-plugin-shared` need `"moduleResolution": "bundler"` in its
`tsconfig.json`.
