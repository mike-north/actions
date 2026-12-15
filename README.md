# mike-north/actions

Shared GitHub Actions and reusable workflows. Private repos consume them pinned to a
full commit SHA, with the version in a trailing comment:

```yaml
- uses: mike-north/actions/<name>@<40-char sha> # v0.1.0
```

## Status

`runner-policy` checks that private and internal repos run on self-hosted runners and public repos run on GitHub-hosted runners. See [docs/security.md](docs/security.md)
for the settings this public repo depends on.

## runner-policy

Use the action as a step with `contents: read` permission:

```yaml
- uses: mike-north/actions/runner-policy@<40-char sha> # v0.1.0
```

Or call the gate workflow. Its default runner labels are for private repositories; public callers must provide GitHub-hosted labels.

```yaml
jobs:
  gate:
    uses: mike-north/actions/.github/workflows/gate.yml@<40-char sha> # v0.1.0
    with:
      runner-labels: '["ubuntu-latest"]'
```

The action inputs are `mode` (auto, private, or public), `require-sha-pins` (off, warn, or error), and `token` (defaults to the GitHub token). The pin input can only tighten the policy. Outputs are `visibility`, `violations`, and `report` (JSON). The workflow accepts `runner-labels`, `mode`, and `require-sha-pins`.

Policy exceptions are configured only in `.github/runner-policy.yml` at the pull request or merge group base commit, or at the default branch for other events. Changes to this file take effect after merging. The keys are:

- `hosted-labels`: additional GitHub-hosted labels.
- `known-labels`: self-hosted labels, replacing the default list.
- `allow-unresolved`: exceptions as `file.yml:job-id` entries.
- `require-sha-pins`: off, warn, or error; defaults to warn.

There are no inputs for loosening policy. A changed workflow runs once before this check can fail it. Manual-run free text inputs are checked at their default values only.

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
```

This repo's own CI runs on GitHub-hosted runners only.
