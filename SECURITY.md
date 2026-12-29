# Security

## Reporting a problem

Use **Report a vulnerability** on the
[Security tab](../../security) of this
repository. Do not open an issue or a pull request for it, and never send a real
API key.

Tell us the plugin and its version, what happens, and how to repeat it.

## What we can do

A plugin runs inside Athena and can do what Athena can do. When a published
version is harmful, we name it in `blocked.json`. Athena reads the list once a
day and when it starts, and stops a version that is blocked. A version that is blocked on
one of our two branches is not signed on the other either.

## What the signature says

Every package and the list are signed with Ed25519. A right signature says that
we published this package and that nobody changed it. It does not say that the
code has no faults; that is what the review is for.

There are two lists. The branch `main` is for everybody: only an administrator of this
repository can merge into it, and an administrator approves every release. The branch
`staging` is for test versions of Athena and is published without an approval. Each has
keys of its own, so an Athena that takes the list of `main` takes nothing that was signed
for `staging`.

The public keys are in `keys.json` and in Athena. The private `primary` keys are only in
the environments `publish` (for `main`) and `publish-staging` of this repository, each open
to its own branch alone, and the `backup` keys are not on GitHub at all. How they are used, and what happens when one is lost, is in
[docs/publishing.md](docs/publishing.md).
