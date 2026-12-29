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
paths are from the current folder. The repository has its plugins in `plugins/*` and
`community/*/*`, and beside them `repository.json`, `keys.json`, `blocked.json` and
`order.json`; `package` needs none of these four.

Two branches are published, `staging` and `main`, each with a list, tags and keys of its
own. All commands but `package` are for one of them:

- `--branch staging|main` names it.
- Without it, `check` and `release build` take the branch that `GITHUB_BASE_REF` or
  `GITHUB_REF_NAME` has, and otherwise `staging`.
- `sign` and `publish` take only the one in `GITHUB_REF_NAME`, and stop on any other branch.

`--other-blocked <file>` is the `blocked.json` that the other branch has now, or `[]` when
there is no such branch. A version that is blocked in it or in the own one is not signed,
and one that is blocked in it is not listed for the first time either; its entries do not go
into the list. `sign`, `publish upload` and `publish ready` need it, and `check` looks only at
the own file without it.

Packing the same source with the same version of the tools gives the same bytes. The
tools have an SDK of their own to read manifests with. A plugin is packed with the
`@phi-ai/athena-plugin-sdk` that is installed for it, whose types and those of
`@phi-ai/athena-plugin-shared` need `"moduleResolution": "bundler"` in its
`tsconfig.json`.
