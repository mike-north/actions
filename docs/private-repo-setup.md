# Set up a private repo

This guide makes a private repo run its CI on self-hosted runners, and adds a check that
fails when a workflow could use a GitHub-hosted runner. In a private repo, those use up your
account's included allowance and can cost money after that.

The check reads the workflow files and blocks the merge. It does not stop other workflows
from starting, and someone who can edit a workflow can also remove the check, so review
changes under `.github/` before you merge them.

## 1. Give the repo a runner

Install the GitHub App that starts your self-hosted runners on the repo. It starts a fresh
runner for each job, so there is nothing to register by hand.

Jobs ask for a runner with the labels `[self-hosted, pod-host]`. A job that asks for a label
no host has will wait in the queue and never start.

Your hosts run whatever code a pull request contains, so this setup is for repos where you
trust everyone who can open one. In Settings > Actions > General, leave
**Run workflows from fork pull requests** off.

## 2. Add the gate

This way works when the repo has the same owner as `mike-north/actions`, because GitHub lets
a shared workflow use your self-hosted runners only then. For any other owner, use the
separate job described under [If the repo already has CI](#if-the-repo-already-has-ci).

Create `.github/workflows/ci.yml` from the example below, and replace four things:

- The SHA after `gate.yml@`: the full 40-character commit SHA of a
  [release of this repo](https://github.com/mike-north/actions/releases).
- The SHA after `actions/checkout@`: the full commit SHA of a
  [release of checkout](https://github.com/actions/checkout/releases). It is a different SHA.
- `./run-your-tests`: your own test command.
- `main`: your default branch, if it has another name.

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

First change every existing job to `runs-on: [self-hosted, pod-host]`, including the jobs in
any reusable workflow the repo calls. Until then those jobs keep using GitHub-hosted runners
and the check fails.

Then add a job of its own to a workflow that runs on every `pull_request`, without a `paths` or
`branches` filter. It needs no checkout:

```yaml
runner-policy:
  runs-on: [self-hosted, pod-host]
  timeout-minutes: 5
  permissions:
    contents: read
  steps:
    - uses: mike-north/actions/runner-policy@<40-char sha> # v0.1.0
```

Do not give the job `needs`, `if:` or `continue-on-error`, and do not reuse its name for
another job. The first two can skip the job, which GitHub counts as passing, and the third
hides a failure.

If the repo uses a merge queue, add `merge_group:` to the workflow's triggers in either case.

## 3. Make the check required

Let the workflow run once, so that GitHub knows the check. Then, in Settings > Rules >
Rulesets, create a ruleset for the default branch that requires a pull request and requires
the status check `gate / gate`, with GitHub Actions as its source. If you added the separate
job instead, require `runner-policy`. Turn on **Require branches to be up to date before
merging**, so that an old result cannot outlive a policy change. Set the ruleset's
enforcement to **Active**.

Test it with two pull requests from branches in the same repo:

1. A harmless change. The required check should pass.
2. A job set to `runs-on: ubuntu-latest`. The required check itself should fail with
   "GitHub-hosted runner in a private repo", and the merge box should list it as required.
   Close this one afterwards.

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

GitHub treats workflow runs started by Dependabot like runs from a fork. With fork workflows
off, as in step 1, the required check may not run on its pull requests. If that happens, make
the same change on a branch of your own and open the pull request from there.

## 5. Set a spending limit

Set an Actions budget in your GitHub billing settings that stops usage at its limit. A pull
request that moves a job to a GitHub-hosted runner can start that job before the gate fails,
and again on each push or re-run. The budget is what limits the cost of that.

## When the gate fails

| Message | What to do |
| --- | --- |
| GitHub-hosted runner in a private repo | Change the job's `runs-on` to `[self-hosted, pod-host]`. |
| runner is unknown | If it is one of your own runners, include the `self-hosted` label. A custom label on its own could be a paid GitHub runner. |
| runs-on is unresolved | The runner depends on something the check cannot read, such as a repository variable. Write the labels out, or add an exception. |
| could not be read; a token with contents read is needed | Check the path and the SHA of the reusable workflow first. If it is in another private repo, add an exception, or use the separate `runner-policy` job and give its step a `token`. That token replaces the default one, so it needs contents read on both this repo and the other one. The gate workflow has no token input. |
| could not be read (temporarily unavailable) | The read failed for now, for example because of an outage, a rate limit or a timeout. Wait, then run the job again. An exception does not cover this. |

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

For a pull request, this file is read from the base commit, so a new exception takes effect
only after it is merged. Merge the exception first. Then merge or rebase the base branch into
the pull request that needs it, and wait for the new check. Re-running the old check is not
enough. An exception never excuses a job that certainly uses the wrong runner.

## Making the repo public

The rule reverses for public repos: every job must use a GitHub-hosted runner, because
outside contributors could otherwise run code on your hosts. Do these in order:

1. In Settings > Actions > General, disable Actions for the repo, and cancel any runs that
   are still going.
2. Remove the repo from the runner GitHub App. In Settings > Actions > Runners, check that
   no self-hosted runner is available to the repo.
3. Change the repo's visibility to public.
4. Enable Actions again. Before anything else, set the approval rule for fork pull requests
   to **Require approval for all external contributors**.
5. Open a pull request that changes every `runs-on` to a GitHub-hosted label such as
   `ubuntu-latest`. In the same pull request, replace any action or reusable workflow that
   lives in a private repo, because a public repo cannot use it. Check the reusable workflows
   you keep for the same thing. If you use the gate workflow, pass it
   the same label:

   ```yaml
   gate:
     uses: mike-north/actions/.github/workflows/gate.yml@<40-char sha> # v0.1.0
     with:
       runner-labels: '["ubuntu-latest"]'
   ```

The workflow changes come last because the gate fails GitHub-hosted jobs for as long as the
repo is private. The check follows the new visibility from the next event onwards.
