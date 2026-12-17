# Changelog

Notable user-facing changes to `steward-run` are recorded here. Release tags
and published artifacts remain authoritative.

This project follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.8.13] - 2026-12-17

### Added

- A Task written for Steward now runs unchanged on AgentCore when it declares outputs besides `result-output`: its
  prompt's Steward input and output locations (`/sandbox/steward-input`, `$STEWARD_OUTPUT_DIR`) are replaced with the
  AgentCore runtime's (`../inputs`, the checkout), and one first line states the same for input files that name them.
  Tasks that declare only `result-output`, and Tasks on Steward, are unchanged.

- An AgentCore-selected Task can declare outputs besides `result-output`. Its declared inputs are sent to the run as
  files, and its declared outputs come back as the run's output files, for failed runs too. The output bundle is
  treated as untrusted: the vendored platform client's strict reader checks all of it before anything is written, and
  the files are written with the same safe writer as Steward's outputs. Such a Task can't also use `deliver` and needs
  an AgentCore platform that serves Actions run files. Tasks that declare only `result-output` run as before.

### Security

- The container vulnerability policy accepts CVE-2026-8926 in `libcurl3t64-gnutls` until 2026-12-31, or until Ubuntu
  24.04 ships a fix, whichever comes first. It has no fixed package and is unreachable for steward-run, which writes no
  `.netrc` and uses no URL with a user name; a test and the CI image check keep both true. The evidence is in
  `docs/security/vulnerability-policy.md`.

### Changed

- Steward and AgentCore can now be selected independently for each Task in `.hypershell/steward-run.json`. An exact
  Task selection overrides the repository default, which overrides the organization runner's default; without a
  selection, the Task stays on Steward. Pipelines and action inputs do not change.

- The scheduled security advisory flow now ends quietly when an open pull request already covers every affected
  lockfile or the default branch is already fixed, while partial coverage continues to the existing fix step.

## [0.8.12] - 2026-12-15

The v0.8.10 and v0.8.11 tags are incomplete publications and must not be used. v0.8.10 was tagged before its release
surfaces carried its version, and v0.8.11 before its governed job container was bootstrapped and pinned; neither
release workflow published anything. v0.8.12 carries the same changes.

### Added

- `docs/releasing.md`, the maintainer release runbook in order: version pull request, bootstrap, pin pull request with
  the preflight, then the tag.

- The shared security scan runs bun audit over several bun lockfiles: `bun-lockfile` takes one path per line, for a
  repository with more than one bun project. A single path works as before.
- steward-run scans its own dependencies (npm audit, with the shared scan) and runs a security fix flow on them.

- An AgentCore backend, chosen per repository with no pipeline edit.
  - A repository opts in with `.hypershell/steward-run.json`, which maps each Task source the pipeline already passes
    (`workflow`, `invocation-path` or `package-path`) to an AgentCore agent and role, a prompt file and an optional
    result output.
  - steward-run then creates and follows the run through the AgentCore platform's Actions run API, authenticating with
    the job's GitHub OIDC token (audience: the platform origin). It reports the same outputs (`outcome`,
    `failure-category`, `http-status`, `error-code`, `status`, `task-uid`).
  - Without the file, or with `"backend": "steward"`, the Steward path is unchanged. That's the default, and flipping
    the field back is the rollback.
  - An invalid file, a source with no mapping, or a declared output the run can't produce is refused before any run
    starts, with a plain reason. A platform refusal, such as a repository whose App isn't installed, keeps its code in
    `error-code`.
  - The platform's run client is vendored unchanged (`src/vendor/`), and `npm run check` verifies it.
- A reusable security scan workflow, `.github/workflows/security-scan.yml` (`workflow_call`), and its issue
  script `scripts/security-issues.mjs`.
  - A repository calls it to scan its dependencies with cargo deny, npm audit, pnpm audit, bun audit and
    govulncheck, each selected by an input. It keeps one GitHub issue per advisory and package, labelled `security` and
    `severity:<level>`, and closes the issue when the advisory is gone.
  - Advisories in deny.toml's ignore list get no issue.
  - A scan that fails fails the job instead of closing issues, including a govulncheck run that can't build a
    module.
  - A bun audit that finds advisories (exit 1) is a result: the scan goes on and files them. Only another exit
    code fails the job.
  - pnpm audit scans the lockfiles in `pnpm-lockfiles` with the exact pnpm release in `pnpm-version` (default
    `11.20.0`, run through corepack). Its advisories file issues the same way as npm audit's, so an advisory
    keeps its issue when a project moves from npm to pnpm. pnpm exits 1 both for findings and for its own
    errors, so its error report fails the job and a findings report is filed.
  - The caller passes `mode: plan` from a read-only job and `mode: sync` from a main-only job with
    `issues: write`. The workflow refuses a sync off main and runs nothing outside the `repository` it names.
  - See `docs/security-scan.md` for a caller.
  - No change to the action or its release artifacts.

### Fixed

- Steward's bounded runtime failure reasons now map to specific `failure-category` values instead
  of falling back to `unknown`, including unreachable inference, rejected inference credentials,
  exhausted inference budgets, and agent network failures.

## [0.8.9] - 2026-11-20

### Fixed

- A cancelled or timed-out caller job now cancels its Steward Task instead of leaving it running.
  This includes jobs that run in a container, where `docker exec` never delivers the runner's
  SIGINT or SIGTERM: a final step of the action cancels the Task this step submitted if the step
  did not finish its own cleanup. Each cancel attempt logs `Cancelled Steward run <uid>` or
  `Couldn't cancel Steward run <uid>: <reason>`; a failure never replaces the primary result.

### Changed

- `outcome` is `cancelled` when the job was stopped (a cancel or a timeout), instead of `failure`.

## [0.8.8] - 2026-11-09

### Fixed

- Different Tasks submitted from the same job attempt, such as a reusable workflow called twice,
  no longer share one idempotency key and get refused with `TaskIdempotencyConflict`. The derived
  key now also covers the Task request (source path or Workflow, `envelope-digest`,
  `agent-runtime`); retrying the same Task in the same job attempt still reuses its key.

### Added

- Optional `idempotency-key` action input (`STEWARD_RUN_IDEMPOTENCY_KEY`) overrides the derived
  key. It and `--idempotency-key` must be 1 to 128 characters from `A-Z`, `a-z`, `0-9`, `.`, `_`,
  `:` and `-`, and an invalid key is refused before any network request.

## [0.8.7] - 2026-11-06

### Fixed

- Steward API refusals now show the stable `error` code and plain `failureReason` sentence in one
  bounded, single-line job error, and expose the code as `error-code`. Other response fields,
  headers, non-JSON bodies, and credentials remain excluded.

## [0.8.6] - 2026-11-05

### Changed

- Every governed Task now replays bounded agent stdout and stderr into separate GitHub Actions log
  groups after it succeeds, fails, or is cancelled, for workflow and both direct-package source
  modes. Workflow-command processing remains disabled during replay. Older Steward versions without
  the Task log route produce one notice and continue; `execution-log` remains accepted as a
  compatibility input but no longer suppresses log visibility. Log retrieval and replay remain
  best effort and never change the Task outcome.

## [0.8.5] - 2026-11-05

### Fixed

- Direct-package Tasks (`invocation-path`, `package-path`) no longer fail at
  submit with `malformed-response` against Steward 0.3.16 and later. Response
  parsing now validates only the fields this client knows; unknown fields,
  evidence entries and admission-delta kinds are ignored.

### Security

- The governed job image picks up Ubuntu's fixed `libbrotli1`
  (`1.1.0-2ubuntu0.1`, CVE-2026-111497) from the 2026-10-27 package snapshot,
  with the curl (`8.5.0-2ubuntu10.16`) and OpenSSL (`3.0.13-0ubuntu3.16`)
  versions current at that snapshot.

## [0.8.4] - 2026-10-26

### Added

- Added an optional ARC runner-group value that is passed to the runner scale
  set while leaving the existing default-group render unchanged when unset.

## [0.8.3] - 2026-10-25

### Added

- Added an optional repository-and-tag runner image source to the ARC chart for
  delivery platforms that promote images by tag, while retaining digest pinning
  as the default and preserving the existing direct digest source.

### Fixed

- Updated the bundled HTTP client to the lowest version that fixes
  GHSA-4qv8-2p9j-2685.

## [0.8.2] - 2026-10-22

### Added

- Added explicit idempotency-key, workspace, and outputs-file flags for bundled
  callers outside GitHub Actions while retaining the GitHub environment defaults.

### Fixed

- Removed an unused JWT package chain from the governed job-container image.
- Accepted successful idempotent Task submission replays and aligned the API
  contract with the server's non-empty idempotency-key rule.

## [0.8.1] - 2026-10-06

### Fixed

- Recovered the complete v0.8.0 `package-path` change set unchanged after the
  v0.8.0 release workflow stopped before publishing any release or OCI
  artifact. The v0.8.0 tag is an incomplete publication and must not be used.
- Refreshed the signed governed job-container image for v0.8.1 and pinned its
  immutable digest in the container-based reusable workflow before tagging.
- Added a non-publishing pre-tag release gate that compares both platforms' pinned
  `org.opencontainers.image.version` labels with the repository release
  version, preventing a stale job-container pin from reaching a release tag.
- Updated package-path compatibility guidance to the first Steward release
  that ships `steward_package_path_supported`, Steward v0.3.10.

## [0.8.0] - 2026-10-06

**Publication status:** incomplete. The release workflow failed before
publishing the GitHub release, runner image, or chart. Do not use v0.8.0; use
v0.8.1, which carries these changes unchanged.

### Added

- Added `package-path` to the composite action, all reusable workflows, and
  the vendored workflow for same-repository direct packages with implicit
  invocation.
- Added `execution-log` (`off` by default or `full`) for `package-path`, sent
  in the exact Steward Task v2 diagnostics request.
- Added a pre-exchange discovery gate for Steward's distinct package-path
  capability and clear Steward 0.3.9-or-later guidance when it is absent.

### Changed

- Updated the action, workflow, OpenAPI, installation, and integration
  contracts so exactly one of `workflow`, `invocation-path`, or `package-path`
  is accepted. Existing `invocation-path` requests remain unchanged.
- Declared steward-run 0.8.0 as the client floor for Steward's
  `packagePathInvocation` compatibility capability.

## [0.7.6] - 2026-09-29

### Added

- Added an official manifest-rendered, checksum-bound
  `steward-task-vendored.yml` reusable
  workflow for cross-repository consumers of private forks, with a structural
  equivalence gate, an explicit empty-output diagnostic, and no PAT or
  checkout-token input.
- Added signed governed job-container publication. The pre-tag digest is
  promoted unchanged to the release version, so the schema-3 handoff's
  existing `image` field is the exact wrapper image and remains Steward's
  `governedJobContainerImage` source.

### Changed

- Identity exchange 400, 401, and 403 responses now fail after one attempt at
  the bounded `exchange` stage with their HTTP status and correct category.
  Exchange 429, 5xx, and network failures remain retryable.
- Runner builds resolve exact Ubuntu packages from a dated immutable snapshot,
  keeping reviewed source rebuildable after moving archive packages are
  superseded.
- Pre-tag job-container images use durable `job-container-*` tags and are
  keyless-signed by immutable digest only after their exact native inputs are
  verified. Release promotion binds the image version, repository, revision,
  and Dockerfile to the tag. A guarded maintenance operation uses a distinct
  non-release signature while promoting and removing the legacy public
  `bootstrap-*` tag.
- The release publisher installs its vendored-chart validator dependencies
  before packaging, closing the recovery-only gap observed during v0.7.5.

## [0.7.5] - 2026-09-28

### Added

- Added a complete fork-owned rebuild and publication runbook, configurable
  native release-runner labels, self-pinned reusable action sources, and
  release preflights that reject an upstream job-container or chart identity
  in a fork.
- Vendored and checksum-locked ARC chart 0.14.2 so chart linting, rendering,
  and release packaging do not resolve the subchart from GHCR.

### Changed

- Expanded the public workflow boundary gate to every YAML workflow and
  decoded Sigstore payloads, narrowed release permissions to publishing jobs,
  and disabled Docker build-record uploads.
- Clarified the v0.7.4 proxy upgrade boundary: lowercase variables take
  precedence, direct Steward/Identity hosts belong in `NO_PROXY`, and the
  private-CA path follows redirects under the same validation rules.
- The schema-3 release manifest now records the tag commit as both
  `workflowCommit` and `actionCommit`, matching the self-pinned reusable
  workflow source.
- Added a native pre-tag runner-image bootstrap operation and made deliberate
  governed job-container review/re-pinning part of every release. CI verifies
  the wrapper's immutable digest on both supported architectures.

### Security

- Fixed the two v0.4.1 ECR critical occurrences of CVE-2026-75803 by pinning
  `openssl` and `libssl3t64` to Canonical's fixed `3.0.13-0ubuntu3.15` package
  version, verifying it in both native image jobs and the pinned governed
  job-container image, and adding the CVE to the registry-critical baseline.
  v0.7.4 remains affected, so operators must upgrade to v0.7.5; no
  vulnerability acceptance is used.

## [0.7.4] - 2026-09-28

### Added

- Added standard HTTP(S) proxy and `NO_PROXY` support across GitHub OIDC,
  authentication discovery, Identity exchange, and Steward API traffic,
  including the private-CA compatibility path; documented the complete egress
  destination inventory.
- Added an explicit optional Identity exchange audience contract. Omitting it
  remains backward compatible with the historical audience and now emits a
  targeted deprecation warning.

### Changed

- Removed the obsolete AWS/ECR release workflow and its role assumption,
  registry variables, promotion, scan handoff, and dead release helpers. Public
  tag releases now stage a fixed asset set and reject deployment-specific
  references before GitHub publication.
- Tightened the ARC chart to reject unsupported GitHub Enterprise account URLs
  and documented its deliberate scale-to-zero, direct-mode, single-container,
  and GitHub App-only registration boundaries.

## [0.7.3] - 2026-09-28

### Added

- Added bounded action outputs for overall outcome, failure category, and HTTP
  status; every supported reusable workflow exposes the same fields.
- Added Artifact Hub repository publication and organization-level chart
  metadata.
- Added tag-triggered release publication from reviewed `main` commits so
  keyless signatures bind the exact release tag.

### Changed

- The composite action uses an existing Node 24 runtime when present and
  otherwise installs a pinned Node 24 fallback, avoiding downloads in the
  signed runner image while remaining self-contained on hosted runners.
- Clarified that BuildKit provenance/SPDX predicates are embedded OCI
  attestations rather than GitHub artifact attestations, and parameterized
  Cosign verification for the selected release repository.
- Corrected Identity guidance to its actual numeric repository/owner and
  subject/event/ref selectors, removed the stale fork-publication claim, and
  documented the pre-v0.6 discovery migration order.
- Aligned the internal library chart with the application chart's breaking
  Kubernetes 1.32–1.36 support window.

### Fixed

- Closed application-chart runner-pod values to the documented hardened pod,
  template, container, pull-secret, and ConfigMap-volume fields; rejected
  listener-pod and namespace overrides, pinned seccomp, disabled
  ServiceAccount-token automounting, required non-root groups, and documented
  Pod Security Admission `restricted` as a second boundary.

## [0.7.2] - 2026-09-28

### Added

- Added configurable, whole-minute GitHub job and Steward runtime-binding
  timeouts bounded from 1 through 360 while preserving the existing 15-minute
  and 10-minute defaults.
- Added a complete current installation, verification, integration, upgrade,
  rollback, and uninstall runbook. The v0.7.3 correction removes its inaccurate
  private-fork and Identity `job_workflow_ref` policy claims.
- Enabled GitHub private vulnerability reporting and linked the advisory
  channel from the security policy.

### Changed

- **Breaking:** raised the supported Kubernetes window to 1.32–1.36 with
  boundary tests.

### Fixed

- Rejected Helm list overlays that silently remove the runner command,
  security hardening, or resource bounds; pod-level `runAsNonRoot: true` is
  required and container `capabilities.add` is forbidden.
- Removed private cloud registry and account coordinates from public workflow
  and historical security surfaces.

## [0.7.1] - 2026-09-27

### Added

- Added weekly Dependabot checks for Docker base-image updates.

### Fixed

- Updated the runner base to GitHub Actions Runner 2.337.0 and documented the
  30-day rebuild and rollout obligation for fork and mirror operators.
- Corrected installation examples to use Steward's origin URL and Identity's
  exact issuer without a trailing slash, matching the endpoints the services
  publish.
- Documented Steward's existing projection from the schema-3 release
  manifest's signed `image` field to `governedJobContainerImage`.

## [0.7.0] - 2026-09-26

### Added

- Added the optional `envelope-digest` action and reusable-workflow input for
  both versioned Workflow and direct-package Task sources. The value must use
  the public `steward:sha256:<64 lowercase hex>` format and is forwarded
  unchanged to `POST /v1/tasks`. Sending it requires Steward 0.3.0 or newer;
  omitting it remains compatible with older Steward servers when one active
  Envelope is available.
- Added both submission shapes to the checked-in OpenAPI contract and tests for
  action metadata, configuration validation, workflow forwarding, direct-package
  forwarding, and the bundled action.

### Changed

- Callers with multiple active User Envelopes can now select one exact
  owner-scoped authority digest. Existing callers that omit the input remain
  compatible when Steward resolves exactly one active Envelope.
- Updated every supported reusable workflow, the installation guide, action
  specification, checked-in bundle, chart/application metadata, and release
  documentation together for the 0.7.0 contract.

## [0.6.0] - 2026-09-25

### Added

- Secure RFC 9728/RFC 8414 task-authentication discovery rooted at the exact
  Steward API resource, with bounded metadata, zero redirects, exact issuer
  validation, deterministic GitHub OIDC audience selection, and successful-
  result caching.
- Optional, operator-owned public CA ConfigMap support for ARC and library-
  chart runners without placing certificate content in Helm values.

### Changed

- `identity-exchange-url`, `identity-exchange-audience`, and
  `steward-ca-certificate-file` are optional empty-default compatibility inputs
  in every supported workflow. Existing explicit callers remain deterministic
  and receive sanitized deprecation notices; removal requires a separately
  reviewed major-version migration.
- System/process trust and discovery are now the default. See the
  [v0.6.0 release notes](docs/release-notes-v0.6.0.md) for activation order and
  rollback.

## [0.5.0] - 2026-09-24

### Changed

- The application chart now requires an explicit ARC controller namespace and
  ServiceAccount. A release-name resolver follows the pinned ARC 0.14.2 naming
  contract and supports exact ServiceAccount overrides.
- Runner image validation now rejects the all-zero SHA-256 sentinel in both
  the application and library chart paths before reconciliation.
- Promoted the installation guide to v0.5.0 with executable public-release and
  customer-fork paths plus one common install, upgrade, and rollback flow.

### Added

- A released, read-only ARC controller preflight with stable text/JSON failure
  classifications, exact 0.14.2 compatibility checks, optional scale-set
  linkage verification, and documented least-privilege reads.
- A signed public handoff with asset checksums and verified per-platform SLSA
  provenance and SPDX SBOM attestations.
- A third-party license inventory for the bundled action, runner image, and
  application-chart dependency.
- This changelog.

## [0.4.2] - 2026-09-22

### Added

- Published the standalone multi-platform runner image and installable
  `steward-run-arc` chart to public GHCR.
- Attached `oss-release-manifest.json` with immutable image, chart, and source
  identities to the GitHub release.

### Changed

- Made the public release independent of AWS, ApeLogic ECR, and private
  ApeLogic repositories.

## [0.4.1] - 2026-09-21

### Added

- Added the installable ARC scale-set adapter chart and customer-owned
  reusable workflow.
- Added native `linux/amd64` and `linux/arm64` runner publication.
- Added direct-package Task transport and customer installation guidance.

### Changed

- Hardened resumable multi-architecture release assembly and attestation
  validation.
- Removed build-only packages from the runner image and preserved public TLS
  roots when a private CA is configured.

## [0.4.0] - 2026-08-26

### Added

- Added the self-hosted reusable workflow alongside the ARC workflow.
- Added immutable Steward Workflow-reference submission.

### Changed

- Separated the identity-exchange audience from the Steward token audience.
- Added private-CA support to identity exchange without replacing default
  public trust roots.

## Earlier releases

Releases v0.1.0 through v0.3.9 and their immutable tags are available in the
[GitHub release history](https://github.com/apelogic-ai/steward-run/releases).

[Unreleased]: https://github.com/apelogic-ai/steward-run/compare/v0.8.13...HEAD
[0.8.13]: https://github.com/apelogic-ai/steward-run/compare/v0.8.12...v0.8.13
[0.8.12]: https://github.com/apelogic-ai/steward-run/compare/v0.8.9...v0.8.12
[0.8.9]: https://github.com/apelogic-ai/steward-run/compare/v0.8.8...v0.8.9
[0.8.8]: https://github.com/apelogic-ai/steward-run/compare/v0.8.7...v0.8.8
[0.8.7]: https://github.com/apelogic-ai/steward-run/compare/v0.8.6...v0.8.7
[0.8.6]: https://github.com/apelogic-ai/steward-run/compare/v0.8.5...v0.8.6
[0.8.5]: https://github.com/apelogic-ai/steward-run/compare/v0.8.4...v0.8.5
[0.8.4]: https://github.com/apelogic-ai/steward-run/compare/v0.8.3...v0.8.4
[0.8.3]: https://github.com/apelogic-ai/steward-run/compare/v0.8.2...v0.8.3
[0.8.2]: https://github.com/apelogic-ai/steward-run/compare/v0.8.1...v0.8.2
[0.8.1]: https://github.com/apelogic-ai/steward-run/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/apelogic-ai/steward-run/compare/v0.7.6...v0.8.0
[0.7.6]: https://github.com/apelogic-ai/steward-run/compare/v0.7.5...v0.7.6
[0.7.5]: https://github.com/apelogic-ai/steward-run/compare/v0.7.4...v0.7.5
[0.7.4]: https://github.com/apelogic-ai/steward-run/compare/v0.7.3...v0.7.4
[0.7.3]: https://github.com/apelogic-ai/steward-run/compare/v0.7.2...v0.7.3
[0.7.2]: https://github.com/apelogic-ai/steward-run/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/apelogic-ai/steward-run/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/apelogic-ai/steward-run/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/apelogic-ai/steward-run/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/apelogic-ai/steward-run/compare/v0.4.2...v0.5.0
[0.4.2]: https://github.com/apelogic-ai/steward-run/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/apelogic-ai/steward-run/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/apelogic-ai/steward-run/compare/v0.3.9...v0.4.0
