# Contributing

Thank you for helping. Repairs of our plugins and new vendors are welcome.

- **A mistake in a plugin**: open an issue with the plugin's version and what the
  vendor said, or a pull request. Leave out keys and conversations.
- **Your own plugin**: not here, please. Community plugins have a repository of their
  own, which is open for submissions: see [Community plugins](README.md#community-plugins).
- **`shared/`, `sdk/` and `tools/`**: open an issue first. A change here can
  concern every plugin and Athena itself.

## Before you open a pull request

It goes to the branch `staging`. From there we take it to `main`, which is for everybody:
[docs/publishing.md](docs/publishing.md).

```bash
pnpm install
pnpm format
pnpm lint
pnpm type-check
pnpm test
pnpm check
```

`pnpm check` packs every plugin and compares it with what is published. It says
which plugins need a higher version, and which change needs a new major one.

## Rules for the code

- A plugin uses its own folder, `shared/`, the SDK, `@ai-sdk/*`, `ws` and `node:util`.
  It never uses another plugin. Its tests may use all of Node's own modules.
- Dependencies have exact versions, and nothing they bring runs during the
  install.
- No model name in code outside `src/data/`, no `console`.
- A test uses no real key, no real vendor and no person's data.
- Code, comments and commit messages are in English.

Contributions are under the [Apache License 2.0](LICENSE).
