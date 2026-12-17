# steward-run v0.8.13

v0.8.13 lets each Task choose Steward or AgentCore, and lets an AgentCore-selected Task declare input and output
files, so a Task written for Steward runs unchanged on AgentCore. The signed release manifest remains schema 3 and
binds the exact action and workflow commit, runner image, chart, checksums, SBOM, provenance, and signature bundles.

## Steward or AgentCore, per Task

- `.hypershell/steward-run.json` now selects the backend for each Task. An exact Task selection overrides the
  repository default, which overrides the organization runner's default. Without a selection, the Task stays on
  Steward. Pipelines and action inputs do not change. Merged in
  [#161](https://github.com/apelogic-ai/steward-run/pull/161).

## Declared inputs and outputs on AgentCore

- An AgentCore-selected Task can declare outputs besides `result-output`. Its declared inputs are sent to the run as
  files, and its declared outputs come back as the run's output files, for failed runs too.
- The output bundle is treated as untrusted. The vendored platform client's strict reader checks all of it before
  anything is written, and the files are written with the same safe writer as Steward's outputs.
- Such a Task can't also use `deliver`, and needs an AgentCore platform that serves Actions run files. Tasks that
  declare only `result-output` run as before. Merged in [#162](https://github.com/apelogic-ai/steward-run/pull/162).
- A Task written for Steward runs unchanged on AgentCore when it declares such outputs. Its prompt's Steward input
  and output locations (`/sandbox/steward-input`, `$STEWARD_OUTPUT_DIR`) are replaced with the AgentCore runtime's
  (`../inputs`, the checkout), and one first line states the same for input files that name them. Tasks that declare
  only `result-output`, and Tasks on Steward, are unchanged. Merged in
  [#164](https://github.com/apelogic-ai/steward-run/pull/164).

## Security

- The container vulnerability policy accepts CVE-2026-8926 in `libcurl3t64-gnutls` until 2026-12-31, or until Ubuntu
  24.04 ships a fix, whichever comes first. It has no fixed package and is unreachable for steward-run, which writes
  no `.netrc` and uses no URL with a user name; a test and the CI image check keep both true. The evidence is in
  [the vulnerability policy](security/vulnerability-policy.md). Merged in
  [#163](https://github.com/apelogic-ai/steward-run/pull/163).
- The scheduled security advisory flow ends quietly when an open pull request already covers every affected lockfile
  or the default branch is already fixed. Partial coverage continues to the existing fix step. Merged in
  [#159](https://github.com/apelogic-ai/steward-run/pull/159).

## Release integrity

The governed job-container image is bootstrapped and signed for v0.8.13 before tagging, then pinned by immutable
multi-platform digest in the container-based reusable workflow, in the order [docs/releasing.md](releasing.md) sets
out. The non-publishing release preflight verifies both platform images, their release labels, the default-branch
bootstrap signature, revision ancestry, and Dockerfile continuity. The self-hosted and vendored workflows do not
declare a job container and therefore have no image digest to pin.
