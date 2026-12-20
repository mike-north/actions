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
- `overflow-labels`: labels a private or internal repo may use besides self-hosted ones, exact or ending in `*` (for example `ubuntu-*`, `ubicloud-*`, `blacksmith-*`). It never loosens public repos, where only GitHub-hosted labels pass, and it cannot include `self-hosted`.
- `allow-unresolved`: exceptions as `file.yml:job-id` entries.
- `require-sha-pins` sets pin enforcement to `off`, `warn`, or `error`. The default is `warn`.

The workflows checked are those at the commit that triggered the run (`GITHUB_SHA`). Run the check on `pull_request`, because `pull_request_target` runs at the base branch and would not see the changes a pull request proposes.

There are no inputs for loosening policy. A changed workflow runs once before this check can fail it. Manual-run free text inputs are checked at their default values only.

## choose-runner

Turns "which provider?" into `runs-on` JSON, so every repo switches between GitHub-hosted, overflow (Ubicloud or Blacksmith) and self-hosted runners the same way. Order: override, then `overflow-active` (`true` picks overflow labels, `false` picks hosted labels), then `fallback`. All inputs are optional, and each is a label or a JSON label array.

```yaml
jobs:
  plan:
    runs-on: ubuntu-slim
    outputs:
      heavy_runner: ${{ steps.runner.outputs.heavy_runner }}
    steps:
      - id: runner
        uses: mike-north/actions/choose-runner@<40-char sha> # vX.Y.Z
        with:
          overflow-active: ${{ vars.CI_OVERFLOW_ACTIVE }}
          fallback: '["self-hosted","pod-host"]'
  test:
    needs: plan
    runs-on: ${{ fromJSON(needs.plan.outputs.heavy_runner) }}
```

Inputs: `light-override`, `heavy-override`, `overflow-active`, `hosted-light` (`ubuntu-slim`), `hosted-heavy` (`ubuntu-latest`), `overflow-light` (`ubicloud-standard-2`), `overflow-heavy` (`ubicloud-standard-8`), `fallback`. Outputs: `light_runner`, `heavy_runner`. To use Blacksmith, change the overflow label inputs only. The `plan` job itself needs a runner that policy allows, so keep it on a self-hosted label in private repos.

Do not use `choose-runner` in public repos: overrides come from repo variables the linter cannot see. The runtime check in `runner-policy` still requires private repos to run its gate job on a self-hosted runner, so keep the gate on the fallback labels. A private repo that uses hosted or overflow labels must opt in with `overflow-labels` in `.github/runner-policy.yml` (see runner-policy). The `plan` job's `fromJSON(...)` expression is unresolved to the linter, so list that job under `allow-unresolved`.

## overflow-router

Sets the organization variable `CI_OVERFLOW_ACTIVE` to `true` once this month's GitHub-hosted Actions usage reaches the included allowance, and to `false` otherwise (so it resets itself when the month changes). It reads `GET /organizations/{org}/settings/billing/usage/summary` for the current UTC month, filtered to the `actions` product. Usage counts as gross dollars (`unit: usd`) or gross minutes (`unit: minutes`), and overflow also starts if anything is billed (`netAmount > 0`). If the billing lookup or the write fails, the variable is left as it was and the run fails, which is the alert.

`.github/workflows/overflow-router.yml` runs it every 15 minutes on a GitHub-hosted runner. It does nothing until the repository variable `OVERFLOW_ORG` is set. Also set `OVERFLOW_ALLOWANCE` (and `OVERFLOW_UNIT` if you count minutes) as variables, and the secret `OVERFLOW_ROUTER_TOKEN`. Run it by hand with `dry-run` first. The token needs organization Administration (read) for billing and organization Variables (write). A GitHub App installation token is preferred; a fine-grained PAT also works. The secret lives only in this repo and is only used by scheduled and manual runs. Overshoot is at most one interval. Scheduled workflows on a public repo are disabled after 60 days without repository activity, so a commit or a manual run now and then keeps it going.

Not yet verified against a real billing account: the enterprise-level endpoint (`/enterprises/{ent}/settings/billing/usage`) is not used, only the organization one; whether `grossQuantity` already includes runner-size multipliers; and whether included minutes appear as discount lines. Run the workflow with `dry-run` and read the log before relying on it.

## ci-setup-ts-monorepo

A CI setup step in the style of `actions/setup-node`: it sets up pnpm from `packageManager`, Node.js, and caches before installing dependencies in a workflow. It does not create or scaffold a monorepo. Formerly `setup-ts-monorepo`; the old path now holds only a stub that fails with a pointer to the new name. Workflows pinned to an earlier commit SHA keep working, since that commit still has the old path; when you bump the pin, change the path to `ci-setup-ts-monorepo` too.

```yaml
- uses: actions/checkout@v4
- uses: mike-north/actions/ci-setup-ts-monorepo@<40-char sha> # vX.Y.Z
  with:
    cache-key-prefix: node-22
```

Inputs are optional:

- `node-version`: Node.js version. If empty, the action uses `.node-version`, then `.nvmrc`, or fails if neither exists.
- `cache-dependency-path`: lockfile path passed to setup-node's pnpm cache.
- `install`: defaults to `true`; set to `false` to skip installation.
- `install-args`: extra whitespace-separated words passed to `pnpm install --frozen-lockfile`.
- `nx-db-name`: Nx database name, default `ci`.
- `cache-key-prefix`: manual version for the Nx cache.
- `ts-versions-path`: path to cache TypeScript versions; empty disables this cache.
- `ts-versions-range`: range hashed into the TypeScript versions cache key.

The Nx cache stores artifacts and database files under `runner.temp/nx`. Some Nx versions, including 22, ignore `NX_DB_NAME` and use a machine ID, so on Linux the action links that name to the portable database. Cross-runner reuse is supported on Linux; on other systems Nx versions that ignore `NX_DB_NAME` start cold. If restored databases map to the same name, the action warns and starts with a cold Nx cache; an unusable machine ID skips the link with a warning.

The Nx key separates operating systems, architectures, workflow files, jobs and matrix legs automatically, and includes the commit and run attempt so each successful job can save its results; the cache is saved only when the job succeeds. Restore keys reuse earlier results from the same workflow, job, matrix and `cache-key-prefix`; change the prefix to start a new cache version. TypeScript versions use an OS, architecture and range hash key, with an OS and architecture prefix fallback.

## skill-secrets-audit

Scans `.claude/skills` for secrets and fails the job if it finds any. It is a thin wrapper: the work is done by `mike-north-tools skill-audit` from [mike-north/tools](https://github.com/mike-north/tools), run through `npx` at the exact version pinned in `action.yml`, so the same check runs locally (`npx mike-north-tools skill-audit`), in a pre-commit hook, and here. The runner needs Node 22.18 or later on `PATH`. The patterns come from [mazen160/secrets-patterns-db](https://github.com/mazen160/secrets-patterns-db) (`db/rules-stable.yml`). They are fetched at run time from a pinned commit and are never copied into this repo, because the database's license is unclear (CC BY / CC BY-SA, with AGPL-derived parts). The CLI caches them in the runner's user cache directory. Findings show the file, line and rule name, never the matched text. The step exits 1 when it finds a possible secret and 2 when it cannot run (bad input, or the patterns cannot be fetched); both fail the job.

```yaml
on:
  pull_request:
    paths: ['.claude/skills/**']
permissions:
  contents: read
jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@<sha>
      - uses: mike-north/actions/skill-secrets-audit@<40-char sha> # vX.Y.Z
```

Inputs: `path` (`.claude/skills`), `patterns-ref` (full commit SHA of the pattern database; empty by default, which uses the commit pinned in the CLI release, so bump the pin by bumping the CLI version in `action.yml`), `min-confidence` (`high`; `medium` and `low` add noisier patterns).

Optional and off by default: set `transient-check: 'true'` and pass `anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}` to have a small model (`transient-model`, default `claude-haiku-5-5`) warn about task lists, dated status and "this week" wording in `.md` files. It only warns and never fails the job. Files with a possible secret are not sent. It sends the other skill Markdown to the Anthropic API, so do not enable it where that is not acceptable. Do not pass the key to workflows triggered by fork PRs.

## check-first-stable

Fails the job when a change would take a package from 0.x to 1.0 or later by accident. It is a thin wrapper: the work is done by `mike-north-tools release check-first-stable` from [mike-north/tools](https://github.com/mike-north/tools), run through `npx` at the exact version pinned in `action.yml`, so the same check runs locally (`npx mike-north-tools release check-first-stable`) and here. It fails when a workspace package's version crosses 1.0 against the base, when a new package starts at 1.0 or later, and when a changeset in `.changeset/` asks for a `major` bump on a package still on 0.x. The runner needs Node 22.18 or later on `PATH`, and the checkout needs full history (`fetch-depth: 0`) so the base commit exists.

```yaml
on:
  pull_request:
  push:
    branches: [main]
permissions:
  contents: read
jobs:
  first-stable:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@<sha>
        with:
          fetch-depth: 0
      - uses: mike-north/actions/check-first-stable@<40-char sha> # vX.Y.Z
```

Inputs: `allow` (packages that may go stable in this change, one per line; empty allows none) and `base` (git ref or commit to compare against; empty uses the pull request base, then the commit before the push, then the default branch). To gate a release, make the publishing job `needs` this job. Going to 1.0 on purpose means adding the package to `allow` in that change, so the decision is visible in review.

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
```

This repo's own CI runs on GitHub-hosted runners only.
