# Set up a private repo

This guide makes a private repo run all of its CI on self-hosted runners, and adds a check
that fails when a workflow could use a GitHub-hosted runner, which costs money.

It takes one workflow file, one Dependabot entry and one repo setting.

## 1. Give the repo a runner

Install the GitHub App that starts your self-hosted runners on the repo. It starts a fresh
runner for each job, so there is nothing to register by hand.

Jobs ask for a runner with the labels `[self-hosted, pod-host]`. A job that asks for a label
no host has will wait in the queue and never start.

## 2. Add the gate

Find the release you want under
[Releases](https://github.com/mike-north/actions/releases) and copy the full 40-character
commit SHA of its tag. Then create `.github/workflows/ci.yml`:

```yaml
name: ci
on:
  pull_request:
  push:
    branches: [main]
permissions:
  contents: read
jobs:
  gate:
    uses: mike-north/actions/.github/workflows/gate.yml@<40-char sha> # v0.1.0
  test:
    needs: gate
    runs-on: [self-hosted, pod-host]
    timeout-minutes: 45
    steps:
      - uses: actions/checkout@<40-char sha> # v7.0.1
      - run: ./run-your-tests
```

The gate reads every workflow in the repo at the commit being tested, so it covers workflows
other than this one. Keep `timeout-minutes` under 60, because the runner host stops any job
at about an hour.

### If the repo already has CI

Add one step to any job that already runs on a self-hosted runner. The step needs no
checkout, only `contents: read`:

```yaml
- uses: mike-north/actions/runner-policy@<40-char sha> # v0.1.0
```

The workflow must run on `pull_request`, so that proposed changes are checked before they
are merged.

## 3. Make the check required

In Settings > Rules > Rulesets, add a rule for the default branch that requires a pull
request and requires the status check `gate / gate`. If you used the single step instead,
require the job that contains it.

Require the gate itself, not only the jobs that depend on it. When the gate fails, those
jobs are skipped, and GitHub counts a skipped job as passing.

GitHub offers rulesets and branch protection on private repos only with a paid plan. Without
one the check still runs and shows a failure, but nothing stops a merge.

## 4. Keep the pins fresh

Dependabot can update the SHA and the version comment together. Add
`.github/dependabot.yml`:

```yaml
version: 2
updates:
  - package-ecosystem: github-actions
    directory: /
    schedule:
      interval: weekly
```

## 5. Set a spending limit

Set an Actions budget in your GitHub billing settings that stops usage at its limit. A pull
request that moves a job to a GitHub-hosted runner can run that job once before the gate
fails it, and the budget is the only thing that limits that.

## When the gate fails

| Message | What to do |
| --- | --- |
| GitHub-hosted runner in a private repo | Change the job's `runs-on` to `[self-hosted, pod-host]`. |
| runner is unknown | Include the `self-hosted` label. A custom label on its own could be a paid GitHub runner. |
| runs-on is unresolved | The runner depends on something the check cannot read, such as a repository variable. Write the labels out, or add an exception. |
| could not be read; a token with contents read is needed | The job calls a reusable workflow in another private repo. Pass a `token` that can read it to the `runner-policy` step, or add an exception. |
| could not be read (temporarily unavailable) | GitHub did not answer. Run the job again. |

Warnings do not fail the check. The most common one is an action that is not pinned to a
full commit SHA.

### Exceptions

Exceptions live in `.github/runner-policy.yml`:

```yaml
# Jobs whose runner the check cannot work out, as file.yml:job-id
allow-unresolved:
  - ci.yml:plan
# off, warn or error
require-sha-pins: warn
```

For a pull request, this file is read from the base branch, so a new exception takes effect
only after it is merged. Merge the exception first, then the workflow that needs it. An
exception never excuses a job that certainly uses the wrong runner.

## Making the repo public

The rule reverses for public repos: every job must use a GitHub-hosted runner, because
outside contributors could otherwise run code on your hosts. Do these in order:

1. Remove the repo from the runner GitHub App, so that no host starts a runner for it. Jobs
   that ask for a self-hosted runner now wait in the queue, which is safe.
2. Change the repo's visibility to public.
3. In Settings > Actions > General, set the approval rule for fork pull requests to
   **Require approval for all external contributors**.
4. Open a pull request that changes every `runs-on` to a GitHub-hosted label such as
   `ubuntu-latest`, and passes the same label to the gate:

   ```yaml
   gate:
     uses: mike-north/actions/.github/workflows/gate.yml@<40-char sha> # v0.1.0
     with:
       runner-labels: '["ubuntu-latest"]'
   ```

Step 4 comes last because the gate fails GitHub-hosted jobs for as long as the repo is
private. The check follows the new visibility from the next event onwards.
