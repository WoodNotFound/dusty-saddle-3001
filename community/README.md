# Community plugins

A plugin by somebody else than us has its folder at `community/<author>/<name>/`, where
`<author>` is your GitHub user name in lower case. It has the same files as one in
`plugins/`, the id `community.<author>.<name>`, and is checked and packed in the same way.

**Not open yet.** Community plugins get a repository of their own. We say here when it takes
them; until then please open no pull request with one, here or there. You can already
write a plugin with our guides, and install its package from the file:

- [Writing a model provider](../docs/model-providers.md)
- [Writing a tool plugin](../docs/tool-plugins.md)
- [Writing a data source plugin](../docs/source-plugins.md)
- [Writing an IM bot plugin](../docs/im-bot-plugins.md)

## What the review will look at

1. It sends requests only to the addresses its introduction names, and a key only
   to the service it belongs to.
2. It does not read the person's files, conversations or other plugins' data. If
   it has to, the introduction says so.
3. No code is made unreadable, downloaded and then run, or changes itself.
4. Every new dependency is needed and comes from where it says.
5. The introduction says what it costs and where the data goes.
6. Large files are in `assets.json`, with where they come from. A plugin with a
   program in it is reviewed by two people.

Athena marks a community plugin with its author's name, and the person decides on
each update.
