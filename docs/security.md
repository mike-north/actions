# Security settings this repo relies on

`mike-north/actions` is public. Private repos consume it pinned to full commit SHAs.

## Rules

- Every job in this repo runs on GitHub-hosted runners. Never register a self-hosted
  runner on this repo and never use a self-hosted label in `.github/workflows/`.
  Outside contributors could otherwise run code on the host.
- No `pull_request_target` triggers, so fork PRs never get secrets or a write token.
- Workflows declare `permissions: contents: read` at the top level.

## Repository settings (set by the owner)

1. Settings > Actions > General > Fork pull request workflows from outside
   collaborators: **Require approval for all external contributors**.
2. Settings > Actions > Runners: no runners registered.
3. Branch protection (or a ruleset) on `main` requiring the `build`, `actionlint`, `runner-policy`, and `gate / gate` checks.
4. Billing: an Actions budget that stops usage at its limit. It is the only control
   a workflow file cannot bypass.
