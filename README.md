# Athena plugins

English | [简体中文](README.zh_CN.md)

The plugins of [Athena](https://phibrowser.com), an agent for the Mac. Most are
model providers: each one connects Athena to one vendor or to a server of your
own, with your own key. Others give Athena tools, such as searching the web.

## Using a plugin

In Athena, open **Settings → Plugins**, choose a plugin and enter your key. Athena
gets the list from this repository, checks our signature on it and keeps our
plugins up to date.

A package can also be downloaded from the
[releases](../../releases) and installed
from its file. It may be renamed: Athena reads what it is from its content. Releases
whose tag starts with `staging/` are for test versions of Athena only: their packages
have the same file names, but any other Athena refuses them as tampered with.

## Community plugins

Plugins by other people have
[a repository of their own](https://github.com/WoodNotFound/olive-walnut-4432). It has a
template for each kind of plugin, says how to contribute one, and what we look at in a
review.

**Not open yet.** Please do not send pull requests for now. Its README will say when it
opens.

You can write one for yourself already: start from a template there, and install the package
you make from its file. Athena warns that nobody signed it.

## What is here

```text
├── plugins/<name>/             our plugins
├── community/<author>/<name>/  plugins by others
├── templates/                  plugins to copy and rename
├── shared/                     code more than one plugin uses
├── sdk/                        the interface between Athena and a plugin
├── tools/                      checks, packs, signs and publishes
├── test-support/, tests/       what the tests share, an example of a data source, and
│                               tests of every plugin
├── order.json                  the order in which our plugins are shown
├── blocked.json                versions Athena must stop running
└── keys.json                   the public keys of our signature
```

## Working on it

You need Node.js 24 and pnpm.

```bash
pnpm install
pnpm test
pnpm package plugins/deepseek
```

The last one writes `dist/ai.phi.deepseek-<version>.athenapkg`. It has no signature,
so Athena does not install it: only we publish ids that start with `ai.phi.`.

`pnpm local-store` is for people who have the sources of Athena, which are not public. It
serves the plugins of your checkout, signed, to an Athena that runs from them on the same
computer:
[Trying plugins in Athena first](docs/publishing.md#trying-plugins-in-athena-first).

- [Writing a model provider](docs/model-providers.md)
- [Writing a tool plugin](docs/tool-plugins.md)
- [Writing a data source plugin](docs/source-plugins.md)
- [Writing an IM bot plugin](docs/im-bot-plugins.md)
- [How packages are made, signed and published](docs/publishing.md)
- [Contributing](CONTRIBUTING.md)
- [Reporting a security problem](SECURITY.md)

## License

[Apache License 2.0](LICENSE). The names and icons of the services belong to
their owners; see [NOTICE](NOTICE).
