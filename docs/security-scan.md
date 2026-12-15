# Shared security scan

`.github/workflows/security-scan.yml` is a reusable workflow that scans a repository's dependencies and keeps
one GitHub issue per advisory and package. It describes the workflow as of the first release that includes it.

- **Scanners**, each run only when its input is set:
  - `cargo deny check advisories` over the Cargo manifests listed in `cargo-manifests`, with `deny-config`;
  - `npm audit` over the lockfiles in `npm-lockfiles`;
  - `pnpm audit` over the lockfiles in `pnpm-lockfiles`, with the exact pnpm release in `pnpm-version` (default
    `11.20.0`). Corepack, which ships with the workflow's Node, downloads that release and checks its npm
    registry signature. The release runs even when the project's `packageManager` names another one, so set
    `pnpm-version` to match it;
  - `bun audit` over each lockfile in `bun-lockfile`, one per line (a repository can have several bun projects);
  - `govulncheck` over the modules in `go-modules`.
- **Issues**:
  - The title is `[security] <advisory id> <package>: <summary>`.
  - Labels are `security` and `severity:critical|high|medium|low|unknown`. Severity is the CVSS 3.x base score
    computed from the advisory's vector. Without one, npm advisories keep their own rating, and Rust and Go
    advisories are `unknown`; the Go database publishes no CVSS score.
  - A hidden marker holds the advisory and the package.
  - The scan opens an issue, keeps it current, and closes it when a scan no longer finds the advisory.
  - It edits or closes only issues its own bot account opened.
- **Ignored advisories:** advisories in deny.toml's `ignore` list are logged as ignored and get no issue.
- **Failed scans:** a scan that didn't finish fails the job instead of closing issues. That covers cargo deny
  output without its summary, npm or bun output that isn't an audit report, pnpm's error report (pnpm audit
  exits 1 both when it finds advisories and when it fails, so the report decides), and a govulncheck run that
  exits with an error, such as a module that doesn't build.

## Calling it

The caller splits write access into two jobs, and both call the workflow at the same steward-run commit:

- **plan** runs for pull requests and other refs, with a read-only token, and only prints the plan.
- **sync** runs only on `main`, and is the only job with `issues: write`.

The workflow declares no permissions of its own, refuses `mode: sync` off `main` or for a pull request, and runs
nothing outside `repository`. Mirrors and forks that copy the caller's workflows therefore don't scan or open
issues.

```yaml
name: Security scan

on:
  push:
    branches: [main]
  pull_request:
  schedule:
    - cron: "17 * * * *"
  workflow_dispatch:

permissions: {}

concurrency:
  group: security-scan-${{ github.event_name == 'pull_request' && github.ref || 'sync' }}
  cancel-in-progress: false

jobs:
  plan:
    if: >-
      github.repository == 'example-org/example'
      && (github.ref != 'refs/heads/main' || github.event_name == 'pull_request')
    permissions:
      contents: read
    uses: apelogic-ai/steward-run/.github/workflows/security-scan.yml@<steward-run commit SHA>
    with:
      repository: example-org/example
      mode: plan
      scan-ref: <the same steward-run commit SHA>
      cargo-manifests: Cargo.toml
      npm-lockfiles: ui/package-lock.json
      go-modules: |
        go.mod
        tools/go.mod

  sync:
    if: >-
      github.repository == 'example-org/example'
      && github.ref == 'refs/heads/main' && github.event_name != 'pull_request'
    permissions:
      contents: read
      issues: write
    uses: apelogic-ai/steward-run/.github/workflows/security-scan.yml@<steward-run commit SHA>
    with:
      repository: example-org/example
      mode: sync
      scan-ref: <the same steward-run commit SHA>
      cargo-manifests: Cargo.toml
      npm-lockfiles: ui/package-lock.json
      go-modules: |
        go.mod
        tools/go.mod
```

Pass the same commit SHA in `uses:` and in `scan-ref`. The workflow checks out its issue script from
steward-run at `scan-ref`, so the script and the workflow always come from the same commit. The repository needs
issues enabled.
