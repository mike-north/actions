# Set up a private repo

This guide makes a private repo run its CI on self-hosted runners, and adds a check that
fails when a workflow could use a GitHub-hosted runner. In a private repo, those use up your
account's included allowance and can cost money after that.

The check reads the workflow files and blocks merges into the branches you require it on. It
does not stop other workflows from starting, and someone who can edit a workflow can also
remove the check, so review changes under `.github/` before you merge them.

It also has a gap. For inputs to a manual run, the check tries every value only when the type
is `choice` or `boolean`. For any other type it works only from the default, so it can pass
while someone enters a value that picks a GitHub-hosted runner. Write the labels out, and do
not let other inputs affect the runner. If people must choose, use a `choice` input in a
workflow that only runs manually, with `runs-on: [self-hosted, "${{ inputs.runner }}"]`.

## 1. Set a spending limit

Set an Actions budget in your GitHub billing settings that stops usage at its limit. Do this
first, because a budget does not count what was spent before you created it. A pull request
that moves a job to a GitHub-hosted runner can start that job before the check fails, and
again on each push or re-run. The budget is what limits the cost of that.

## 2. Give the repo a runner

Install the GitHub App that starts your self-hosted runners on the repo. It starts a fresh
runner for each job, so there is nothing to register by hand.

Jobs ask for a runner with the labels `[self-hosted, pod-host]`. A job that asks for a label
no host has will wait in the queue and never start.

Keep the runner software up to date, because GitHub stops accepting old versions. The gate
workflow in step 3 also needs version 2.336.0 or newer. The version is in the first lines of
any job's log, under "Set up job".

Your hosts run whatever code a pull request contains, so this setup is for repos where you
trust everyone who can open one. In Settings > Actions > General, leave
**Run workflows from fork pull requests** off.

## 3. Add the gate

This way works when the repo has the same owner as `mike-north/actions`, because GitHub lets
a shared workflow use your self-hosted runners only then. For any other owner, use the
[separate check](#the-separate-check) instead.

Create `.github/workflows/ci.yml` from the example below, and replace four things:

- The SHA after `gate.yml@`: the full 40-character commit SHA of a
  [release of this repo](https://github.com/mike-north/actions/releases).
- The SHA after `actions/checkout@`: the full commit SHA of a
  [release of checkout](https://github.com/actions/checkout/releases). It is a different SHA.
- `./run-your-tests`: your own test command.
- `main`: your default branch, if it has another name. Put it in single quotes. A name with a
  pattern character such as `+` also needs a backslash: `['release\+ci']`. Double any `'` in
  the name.

```yaml
name: ci
on:
  pull_request:
    types: [opened, synchronize, reopened, edited]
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
other than this one. A reusable workflow is checked when a workflow that can run on its own
calls it. Each call is checked with the inputs it passes. If this repo publishes a
workflow for other repos, write its runner labels out rather than taking them as an input, and
call it from a small workflow here so that this check covers it. Keep `timeout-minutes`
under 60, because the runner host stops any job at about an hour.

### If the repo already has CI

Move the existing jobs to your runners, or the check fails and they keep using GitHub-hosted
ones:

- A job with steps that runs on Linux: set `runs-on: [self-hosted, pod-host]`. Your runner may
  lack tools that GitHub's images include, so make sure the job still passes.
- A job that needs Windows, macOS or other hardware: it needs a self-hosted runner of that
  kind, with `self-hosted` and that runner's own labels.
- A job that calls a reusable workflow with `uses:`: it cannot have `runs-on`. Set the
  workflow's runner input if it has one. Otherwise change the called workflow itself. If it is
  in another repo, also update the SHA you call it by, or stop using it. A reusable workflow
  can use your runners only if it has the same owner as this repo, so copy in the jobs of any
  that does not. Call one in another repo by its full commit SHA, not a tag or branch, because
  its runner could otherwise change without a pull request here. Check that any workflow it
  calls in turn is pinned the same way, because the check warns only about pins in this repo's
  own files.

Then add the `gate` job to your workflow, or use the separate check. If the workflow sets
`permissions`, make sure the `gate` job gets `contents: read`:

```yaml
gate:
  permissions:
    contents: read
  uses: mike-north/actions/.github/workflows/gate.yml@<40-char sha> # v0.1.0
```

### The separate check

This does the same job without the shared workflow. Create
`.github/workflows/runner-policy.yml`, and replace the SHA and, if needed, `main` as above:

```yaml
name: runner-policy
on:
  pull_request:
    types: [opened, synchronize, reopened, edited]
  push:
    branches: [main]
permissions:
  contents: read
jobs:
  runner-policy:
    runs-on: [self-hosted, pod-host]
    timeout-minutes: 5
    steps:
      - uses: mike-north/actions/runner-policy@<40-char sha> # v0.1.0
```

Your tests stay in their own workflow. If the repo has none yet, create `ci.yml` from the
first example without the `gate` job and the `needs: gate` line.

### For either one

Run the check on `pull_request`, with the `types` shown above. The `edited` type runs it again
when someone points the pull request at another branch, which GitHub does not do by default.

The `pull_request` trigger must have no `paths`, `paths-ignore`, `branches` or
`branches-ignore` filter. A filtered-out check never reports, and a required check that never
reports blocks the merge. A commit message with `[skip ci]` has the same effect until you push
another commit. If your CI needs those filters, use the separate check.

Do not give the check's job `needs`, `if:` or `continue-on-error`, and do not reuse its name
for another job. The first two can skip the job, which GitHub counts as passing, and the third
hides a failure.

If the repo uses a merge queue, which GitHub offers only to organizations, add `merge_group:`
to the workflow's triggers.

## 4. Make the check required

1. Open a pull request with the workflow from step 3, from a branch in the same repo. An empty
   repo needs a first commit on its default branch before this. Wait
   until the check passes, then merge it. This shows you the check's exact name.
2. In Settings > Rules > Rulesets, create a ruleset that targets the default branch. Have it
   require a pull request and the status check `gate / gate`, or `runner-policy` if you used
   the separate check, with GitHub Actions as its source. Turn on **Require branches to be up
   to date before merging**, so that an old result cannot outlive a policy change. Set the
   enforcement to **Active**.
3. Open a second pull request that adds a job with `runs-on: ubuntu-latest` and the single
   step `run: "true"`. The required check should fail with "GitHub-hosted runner in a private
   repo", and GitHub should block the merge because of it. Then close the pull request.

Merges into other branches, such as a release branch, are not blocked yet. To cover one, merge
the workflow into it first, then add the branch to the ruleset.

Require the gate itself, not only the jobs that depend on it. When the gate fails, the
`test` job in the example is skipped, and GitHub counts a skipped job as passing.

GitHub offers rulesets and branch protection on private repos only with a paid plan. Without
one the check still runs and shows a failure, but nothing stops a merge.

## 5. Keep the pins fresh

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
off, as in step 2, the required check may not run on its pull requests. If you give the check a
`token` from a secret, it can also fail there, because those runs cannot read Actions secrets.
In either case, make the same change on a branch of your own and open the pull request from
there.

## When the gate fails

| Message                                                 | What to do                                                                                                                                                                                  |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub-hosted runner in a private repo                  | Move the job to your own runner, as described [above](#if-the-repo-already-has-ci). Use `[self-hosted, pod-host]` for a Linux job.                                                          |
| runner is unknown                                       | If it is one of your own runners, include the `self-hosted` label. A custom label on its own could be a paid GitHub runner. If the message shows an expression, treat it like the next row. |
| runs-on is unresolved                                   | The runner depends on something the check cannot read, such as a repository variable. Write the labels out. If you cannot, see [Exceptions](#exceptions) for what that gives up.            |
| could not be read; a token with contents read is needed | Check the path and the SHA of the reusable workflow first. If it is in another private repo, see [below](#workflows-in-another-private-repo).                                               |
| could not be read (temporarily unavailable)             | The read failed for now, for example because of an outage, a rate limit or a timeout. Wait, then run the job again. An exception does not cover this.                                       |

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

For pull request and merge queue events, this file is read from the base commit, so a new
exception takes effect only after it is merged. For a push or any other event, it is read from
the default branch. Merge the exception first. Then merge or rebase the base branch into
the pull request that needs it, and wait for the new check. Re-running the old check is not
enough. An exception never excuses a job that certainly uses the wrong runner.

An exception turns the "unresolved" failure into a warning, so a runner the check cannot work
out is no longer checked. If the runner comes from a repository variable, someone can set it
to a GitHub-hosted label later and the check will still pass. Use an exception only when you
know every value it can have and who can change it.

### Workflows in another private repo

The other repo must have the same owner as this one. Two separate things need access to it:

- GitHub, to run the workflow. In the other repo, go to Settings > Actions > General > Access
  and choose **Accessible from repositories owned by** your user.
- The check, to read it. Use the separate check and give its step a `token`. That token
  replaces the default one, so it needs contents read on this repo and on every private repo
  whose workflows are called, directly or through another workflow. The gate workflow has no
  token input.

If `gate / gate` is already required, switch before you add the call. Add the separate check,
see it pass and merge it on every branch the ruleset covers. Then change the required check in
the ruleset to `runner-policy`, and remove the gate together with every `needs: gate`.

If you would rather not create a token, an exception turns the "could not be read; a token
with contents read is needed" failure for that job into a warning, but then nothing checks the
jobs in that workflow. Read it yourself at the pinned SHA, with the inputs you pass, along
with every workflow it calls. A call to a workflow in another repo must be pinned to a full
SHA too, or its runner can change without you noticing. Do this again whenever the SHA
changes:

```yaml
allow-unresolved:
  - ci.yml:deploy
```

## Making the repo public

The rule reverses for public repos: every job must use a GitHub-hosted runner, because
outside contributors could otherwise run code on your hosts. Do these in order:

1. While the repo is still private, merge a pull request that removes every
   `pull_request_target` trigger. Do the same on every other branch you keep. If it is a
   workflow's only trigger, delete the workflow or give it another trigger. Where Actions
   settings allow that event, outside pull requests can start those workflows without your
   approval. If a ruleset requires a check from one of them, update the ruleset first.
2. In Settings > Actions > General, disable Actions for the repo, so that nothing new starts.
   The Actions tab disappears, so use the GitHub CLI for the next step.
3. Going public also publishes the logs and artifacts of past workflow runs, and lets
   workflows from outside pull requests read Actions caches.
   - Run `export GH_REPO=OWNER/REPO` with this repo's name first, so that the commands below
     cannot act on another repo.
   - List the runs that have not finished, and cancel each with `gh run cancel <id>`. If one
     does not stop, use `gh api -X POST 'repos/{owner}/{repo}/actions/runs/<id>/force-cancel'`.
     Go on only when the list is empty:

     ```sh
     gh api --paginate 'repos/{owner}/{repo}/actions/runs?per_page=100' \
       --jq '.workflow_runs[] | select(.status != "completed") | .id'
     ```

   - Then delete every run whose log or artifacts hold something private with
     `gh run delete <id>`, and all caches with `gh cache delete --all`. An
     error that there are no caches to delete is fine.
4. Delete the repo's secrets for reading other private repos, and revoke any of those tokens
   that nothing else uses. Jobs that used them fail until step 7. Remove the repo from the
   runner GitHub App. In Settings > Actions > Runners, check that no self-hosted runner is
   listed, and remove any that is.
5. Change the repo's visibility to public.
6. Enable Actions again. Before anything else, set the approval rule for fork pull requests
   to **Require approval for all external contributors**.
7. On the default branch, and on every other branch you keep that runs CI, open a pull request
   that moves everything to GitHub-hosted runners. Merge it once the required check passes:
   - Change every `runs-on` to a GitHub-hosted label such as `ubuntu-latest`.
   - For each reusable workflow you call, change its runner input, or move to a SHA whose jobs
     use GitHub-hosted runners.
   - Replace any action or reusable workflow that lives in a private repo, including ones used
     inside the reusable workflows you keep. A public repo cannot use them.
   - If a job reads anything else private, such as checking out another private repo, remove
     that or give it its own read-only token. Outside pull requests get no secrets, so a job
     they need to pass cannot depend on one.
   - If you gave the check a `token`, remove it.
   - Keep the names of required checks. If one has to change, update the ruleset to match.
   - If you use the gate workflow, pass it the same label:

   ```yaml
   gate:
     uses: mike-north/actions/.github/workflows/gate.yml@<40-char sha> # v0.1.0
     with:
       runner-labels: '["ubuntu-latest"]'
   ```

The workflow changes come last because the gate fails GitHub-hosted jobs for as long as the
repo is private. Until those pull requests are merged, runs from those branches fail or
wait for a runner that is no longer there. The check follows the new visibility from the next
event onwards.
