# steward-run v0.8.12

v0.8.12 adds a second backend that a repository chooses for itself with no pipeline edit, and a reusable security
scan with a fix flow for steward-run's own dependencies. The signed release manifest remains schema 3 and binds the
exact action and workflow commit, runner image, chart, checksums, SBOM, provenance, and signature bundles.

The v0.8.10 and v0.8.11 tags are incomplete publications and must not be used. v0.8.10 was tagged before its release
surfaces carried its version, and v0.8.11 before its governed job container was bootstrapped and pinned; neither
release workflow published anything. v0.8.12 carries the same changes, released in the order
[docs/releasing.md](releasing.md) sets out.

## An AgentCore backend, chosen per repository

- A repository opts in with `.hypershell/steward-run.json`, which maps each Task source the pipeline already passes
  (`workflow`, `invocation-path` or `package-path`) to an AgentCore agent and role, a prompt file and an optional
  result output. Without the file, or with `"backend": "steward"`, the Steward path is unchanged; that is the default
  and the rollback.
- steward-run creates and follows the run through the platform's Actions run API, authenticating with the job's
  GitHub OIDC token (audience: the platform origin), and reports the same outputs: `outcome`, `failure-category`,
  `http-status`, `error-code`, `status` and `task-uid`.
- The AgentCore path takes part in the action's cancellation contract through the platform's
  `DELETE /api/actions/runs/{id}`, which accepts only the workflow run and attempt that started the run. The created
  run is recorded in the same per-invocation file the Steward path uses; SIGINT and SIGTERM cancel it at once, and the
  `always()` final step cancels a recorded run the same way. `outcome` is `cancelled` when the job was stopped.
- An invalid file, a source with no mapping, or a declared output the run can't produce is refused before any run
  starts, with a plain reason. A platform refusal keeps its code in `error-code`.
- The platform's run client is vendored unchanged in `src/vendor/`, and `npm run check` verifies it against its
  recorded source commit and checksum.
- Merged in [#153](https://github.com/apelogic-ai/steward-run/pull/153).

## A reusable security scan

- `.github/workflows/security-scan.yml` (`workflow_call`) scans a repository's dependencies with cargo deny, npm
  audit, pnpm audit, bun audit and govulncheck, each selected by an input. It keeps one GitHub issue per advisory and
  package, labelled `security` and `severity:<level>`, and closes the issue when the advisory is gone. A caller
  passes `mode: plan` from a read-only job and `mode: sync` from a main-only job with `issues: write`; see
  [the scan guide](security-scan.md).
- `bun-lockfile` takes one path per line, for a repository with more than one bun project; a single path works as
  before.
- steward-run scans its own `package-lock.json` with it, and a security fix flow works the issues it files. When only
  a code change can fix an advisory, the flow explains why on the issue, labels it `needs-code-change` and ends for a
  person, and the next run moves on to another advisory. Merged in
  [#154](https://github.com/apelogic-ai/steward-run/pull/154).
- No change to the action or its release artifacts.

## Fixed

- Steward's bounded runtime failure reasons map to specific `failure-category` values instead of falling back to
  `unknown`, including unreachable inference, rejected inference credentials, exhausted inference budgets, and agent
  network failures.

## Release integrity

The governed job-container image is bootstrapped and signed for v0.8.12 before tagging, then pinned by immutable
multi-platform digest in the container-based reusable workflow. The non-publishing release preflight verifies both
platform images, their release labels, the default-branch bootstrap signature, revision ancestry, and Dockerfile
continuity. The self-hosted and vendored workflows do not declare a job container and therefore have no image digest
to pin.
