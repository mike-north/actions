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

To adopt it in a private repo, follow [Set up a private repo](docs/private-repo-setup.md). The rest of this section is reference.

Use the action as a step with `contents: read` permission:

```yaml
- uses: mike-north/actions/runner-policy@<40-char sha> # v0.1.0
```

Or call the gate workflow. Its default runner labels are `["self-hosted","pod-host"]` for private repositories. Public callers must provide GitHub-hosted labels.

```yaml
jobs:
  gate:
    uses: mike-north/actions/.github/workflows/gate.yml@<40-char sha> # v0.1.0
    with:
      runner-labels: '["ubuntu-latest"]'
```

The action accepts three optional inputs.

- `mode` defaults to `auto`. Use `private` or `public` to assert visibility. If GitHub visibility cannot be verified, the action uses the supplied mode and emits a warning.
- `require-sha-pins` accepts `off`, `warn`, or `error`. Leave it empty to use the configured policy. The input can only tighten that policy.
- `token` defaults to `${{ github.token }}` and needs `contents: read`.

Outputs are `visibility`, the lint violation count in `violations`, and a compact JSON `report` with the visibility source, runtime result, violations, and warnings. Large reports set `truncated` when findings are omitted; an early failure after visibility and runtime are known includes an `error` string in the report. The gate workflow accepts `runner-labels`, `mode`, and `require-sha-pins`.

Policy exceptions are configured only in `.github/runner-policy.yml` at the pull request or merge group base commit, or on the repository’s default branch for other events. Changes to this file take effect after merging. The default branch is a trusted source, so anyone who can push directly to it can change the policy, and it should be protected. The keys are:

- `hosted-labels`: additional GitHub-hosted labels.
- `known-labels`: self-hosted labels, replacing the default list.
- `allow-unresolved`: exceptions as `file.yml:job-id` entries.
- `require-sha-pins` sets pin enforcement to `off`, `warn`, or `error`. The default is `warn`.

The workflows checked are those at the commit that triggered the run (`GITHUB_SHA`). Run the check on `pull_request`, because `pull_request_target` runs at the base branch and would not see the changes a pull request proposes.

There are no inputs for loosening policy. A changed workflow runs once before this check can fail it. Manual-run free text inputs are checked at their default values only.

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
```

This repo's own CI runs on GitHub-hosted runners only.
