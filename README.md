# mike-north/actions

Shared GitHub Actions and reusable workflows. Private repos consume them pinned to a
full commit SHA, with the version in a trailing comment:

```yaml
- uses: mike-north/actions/<name>@<40-char sha> # v0.1.0
```

## Status

Early scaffold. The first planned piece is `runner-policy`: private repos must run on
self-hosted runners, public repos must not. See [docs/security.md](docs/security.md)
for the settings this public repo depends on.

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
```

This repo's own CI runs on GitHub-hosted runners only.
