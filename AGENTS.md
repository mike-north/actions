# Agent guide for mike-north/actions

## What this repo is

Reusable GitHub Actions and workflows shared across Mike North's repos. This repository is public: its own CI runs on GitHub-hosted runners only, and workflows keep `contents: read` unless a job needs more. See `docs/security.md`.

## Prefer thin wrappers around a CLI

It is often desirable for an action to be a thin wrapper around a CLI tool, so the action's behavior can be run and evaluated locally and not only in CI.

- Put the logic in a command, for example one in [mike-north/tools](https://github.com/mike-north/tools) (`mike-north-tools`), and have the action install it at an exact version and call it. The same command then works in a terminal, in a hook, in another tool, and in Actions.
- Keep the action to glue: map inputs to flags, choose the output format (`--format github`), and pass secrets through `env`.
- Pass inputs through `env` and a bash array, never by interpolating `${{ inputs.* }}` into the script, so inputs cannot inject shell.
- Pin the CLI to an exact version, and bump it deliberately. Consumers pin the action by SHA.
- Do not duplicate defaults the CLI already owns (for example a pinned data commit); leave the input empty and let the CLI decide.
- Actions that must run before any install, or that only talk to the GitHub API, can stay as bundled TypeScript (`pnpm bundle`).

`skill-secrets-audit` is the example: it runs `mike-north-tools skill-audit`.
