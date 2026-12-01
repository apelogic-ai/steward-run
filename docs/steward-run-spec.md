# steward-run — implementation spec (product repo)

Audience: maintainers and executing coding agents. Repo: `apelogic-ai/steward-run`.
Deliverables: a **composite GitHub Action**, **reusable workflow sources**, a
**runner container image**, and an **installable ARC scale-set adapter chart**.
Layer 2 (a product), and the **reference instance of the product-repo
convention** the other products (`steward`, `mcp-gw`, `observer`, `burble`)
follow.

**Visibility: public OSS.** The repository and source are MIT licensed. It
contains no secrets; operators supply external registration and endpoint
configuration. `main` is branch-protected.

**Purpose.** The thin runner shell + the `steward-run` action is **the translator**:
discover the trusted task issuer → exchange the job's GitHub OIDC token →
call Steward's REST API with the returned short-lived task token → materialise
inputs into the sandbox and collect outputs back via the workspace. It is a product: source +
tests + image + action, released **by version**, and **environment-agnostic**.

---

## 1. Scope

**In scope.**
- The **`steward-run` composite action** (`action.yml` + its scripts).
- The **runner image** (Dockerfile): `actions/runner` base + the action's prerequisites. Minimal,
  no baked secrets. Steward's immutable Workflow selects runtime configuration and skills.
- App CI: build + test. The portable release publishes the image and
  installable chart to public GHCR OCI.
- The **thin-shell CI check** (§4) as a first-class test.

**Out of scope.**
- The operator's org, cluster, namespace, registration credential values,
  endpoint values, and production capacity choices. The chart exposes these
  inputs without owning them.
- Operator-owned cloud and cluster infrastructure.
- Any secret value. The action receives config via inputs/env at runtime; it holds nothing.
- The Steward control-plane itself, and the `Principal::Service` arm it depends on — that's the
  `steward` repo (a hard dependency, §7).

---

## 2. The layer-2 product-repo convention (stated here; all products follow it)

1. **Chart/image/action live in-repo; the product owns how it is built.**
2. **CI publishes by version**: runner images and deployable charts are OCI
   artifacts. The public release uses GHCR; forks may publish to their own
   registries.
3. **The product never hard-codes a customer environment.** Example names and
   URLs are placeholders; the operator selects cluster, namespace, endpoints,
   runner labels, and capacity in its values and caller workflow.
4. **Consumers pin immutable artifacts.** Images use an OCI digest, charts use
   a reviewed package/version plus digest evidence, and workflows use an exact
   source commit.
5. **No secret values.** Runtime configuration uses action inputs, environment
   data, and references to operator-created Secrets; the chart never renders a
   registration key or registry credential.
6. **Version pins are explicit** (base image, agent runtime, dependencies); nothing floats.

---

## 3. What the action does

The action runs inside the ARC runner job and does exactly two categories of thing:

1. **GitHub-token-bound work** (only possible inside a live job): read/`download-artifact` the
   declared `inputs` from `$GITHUB_WORKSPACE`; at the end, write `outputs` back for a following
   `upload-artifact` step; obtain the job's OIDC id-token (`ACTIONS_ID_TOKEN_REQUEST_URL` +
   `ACTIONS_ID_TOKEN_REQUEST_TOKEN`; the workflow must grant `id-token: write`).
2. **Call Steward's REST API** as the translator: exchange the GitHub OIDC token server-side for a
   short-lived `steward-task-api` token, then submit a Steward `Task`. The exchange validates the
   calling workflow and resolves the actor. For direct packages, the action submits only the v2
   contract selector and a locally validated invocation path; Steward fetches that path from the
   Identity-ratified repository and exact trigger commit. The action never submits manifest or
   package bytes. Steward resolves the approved Envelope and returns the durable Task identity.
   For controller-owned creation, that first accepted response
   has `runtimeUid: null`; the action polls that exact Task until the controller binds the immutable
   runtime UID, and only then exposes `runtime-uid`, uploads inputs, or requests execution. The action
   polls Task status through any approval hold, collects
   outputs after success, and requests finalization. A provisioned runtime is terminated; an
   adopted runtime is detached (see D2). If cancellation happens before binding, Steward keeps
   `runtimeUid: null` while the cancelled Task reaches `finalized: true`; the action confirms that
   cleanup without inventing or publishing a runtime UID.

When the calling job is cancelled or times out after submission, the Task is cancelled too: the
cleanup request (`DELETE /v1/tasks/{taskUid}`) cancels a Task that has not finished. On SIGINT or
SIGTERM the action sends it at once and reports `outcome: cancelled`. A container job's
`docker exec` never forwards those signals, so the action records the submitted Task UID in a
per-invocation file under `RUNNER_TEMP` until its own cleanup request was accepted, and a final
`always()` step that the runner does not cancel sends the cleanup request for exactly that recorded
UID. That step sends nothing when no UID is recorded and never changes the step's outcome. Every
cancel attempt prints one line, `Cancelled Steward run <uid>` or
`Couldn't cancel Steward run <uid>: <reason>`, and a failed one is also a job error.

The controller-binding wait has a configurable wall-clock deadline of 1–360 minutes and defaults
to ten minutes. Cancellation and that deadline propagate through binding sleeps, token acquisition, and the
in-flight Task-status request; a stalled credential provider or HTTP fetch cannot extend the wait.

Direct-package flow: exact trigger checkout for local validation without persisted credentials →
`download-artifact` (regular step) → `steward-run` (materialise in → API provision → run
→ collect out) → `upload-artifact` (regular step). The agentic step is invisible to the
surrounding YAML; the workspace is the contract.

The customer reusable workflow runs directly in the digest-pinned ARC runner
image and pins its own action checkout to the reusable workflow's exact
repository and commit. It does not accept a caller-selected executable image
or action ref. The execution container must provide Bash, Node, Git, and tar
for JavaScript actions and the composite action.

---

## 4. The thin-shell discipline (a CI check, not a principle)

The image and the action carry **no tool credential, no LLM key, no data-plane egress
allowance**; the only Steward-facing capability is the REST API. `GITHUB_TOKEN` is **never**
passed to the agent (the sandbox does its own git via the gateway); the artifact runtime token
stays in the runner. A test asserts these — a violation fails the build. This is what keeps the
move to a trigger-only topology (plan Option A) a small change rather than a rewrite.

**Park/resume token rule.** Artifact publish needs the run-scoped token, which dies with the
job. If a walk parks, the collect-and-upload happens within a live job — before release, or on
the resumed invocation (a new job, new token).

---

## 5. The action contract (`action.yml`)

| Input | Meaning |
|---|---|
| `invocation-path` | Canonical repository-relative v2 invocation-manifest path; its bytes are never submitted |
| `package-path` | Canonical repository-relative `task-definition.json` path for an implicit same-repository package invocation |
| `execution-log` *(optional, default `off`)* | Compatibility value `off` or `full`; accepted only with `package-path` and sent as `diagnostics.executionLog`, but does not suppress Task log replay |
| `workflow` | Existing immutable Steward Workflow reference forwarded unchanged (e.g. `repository-review@1`) |
| `envelope-digest` *(optional)* | Exact `steward:sha256:<64 lowercase hex>` active-envelope selector for any Task source |
| `inputs` | Workspace path(s) materialised into the sandbox as its input directory |
| `outputs` | Sandbox output path(s) written back to the workspace |
| `steward-api-url` | The control-plane API base (env-supplied; not hardcoded) |
| `steward-ca-certificate-file` *(deprecated compatibility, default `""`)* | Filesystem path to a public PEM CA bundle extending process trust for Steward and Identity |
| `identity-exchange-url` *(deprecated compatibility, default `""`)* | Explicit HTTPS exchange endpoint; when absent, discover from Steward |
| `identity-exchange-audience` *(optional compatibility, default `""`)* | Exact GitHub OIDC audience for the explicit exchange URL only; omission retains a deprecated default |
| `oidc-audience` *(test authentication choice)* | Direct GitHub OIDC audience; allowed only with a loopback Steward API |
| `bearer-token-file` *(authentication choice)* | Filesystem path to a rotating JWT with a maximum one-hour lifetime |
| `agent-runtime` *(optional)* | Adopt an existing `AgentRuntime` id for the existing Workflow path only (D2) |
| `runtime-binding-timeout-minutes` *(optional)* | Whole-minute controller-binding deadline from 1 through 360; default `10` |
| `idempotency-key` *(optional, default `""`)* | Task submission idempotency key, 1 to 128 characters from `A-Z`, `a-z`, `0-9`, `.`, `_`, `:` and `-`; overrides the derived key |

Exactly one of `invocation-path`, `package-path`, and `workflow` is required.
The runner verifies that either direct path is canonical, exists at the clean
exact trigger checkout, contains no symlink component, and names a regular
file. `invocation-path` retains its existing request byte-for-byte.
`package-path` sends exactly `{contractVersion:"steward.task/v2", packagePath,
diagnostics:{executionLog}}`. This is an early local failure only: Steward's
authenticated exact-commit source retrieval is authoritative.

Steward resolves `envelope-digest` within the authenticated owner's active envelopes for either a
versioned Workflow or direct-package invocation, so the selector cannot cross an ownership
boundary. When it is omitted, submission succeeds only if exactly one active envelope is
available; zero or multiple active envelopes are explicit admission errors.

Without `idempotency-key`, the submission key is the SHA-256 of `GITHUB_REPOSITORY`,
`GITHUB_RUN_ID`, `GITHUB_RUN_ATTEMPT`, `GITHUB_JOB`, and the exact Task submission request. A retry
of the same Task in the same job attempt reuses the key; different Tasks from one job, such as a
reusable workflow called twice, do not collide. An invalid explicit key is refused before any
network request.

With no explicit authentication choice, production uses discovery. The action
derives `/.well-known/oauth-protected-resource` from the exact Steward resource,
requires that document to identify the same resource and exactly one issuer,
then derives `/.well-known/oauth-authorization-server` from that issuer. The
Identity document must repeat the exact issuer and provide `token_endpoint`.
The GitHub audience is its non-empty, bounded `github_oidc_audience`, or the
exact issuer URL when the field is absent. The action never derives an exchange
endpoint from a hostname convention.

Before any token exchange, `package-path` also requires the protected-resource
metadata boolean `steward_package_path_supported: true`. Missing or false
fails with a fixed Steward 0.3.10-or-later compatibility message. The existing
`steward_direct_packages_supported` flag continues to describe
`invocation-path`; it is not sufficient for implicit invocation. A non-boolean
capability makes the discovery document incompatible. Other Task-source modes
do not require the package-path field.

Discovery allows no redirects, caps each JSON document at 64 KiB, permits at
most two metadata requests, limits each request to five seconds and the total
to ten seconds, and caches only a successful result for the action process.
Every URL is bounded to 2,048 characters, rejects credentials/fragments, and
requires HTTPS except for loopback tests. The returned token must retain the
existing sole `steward-task-api` audience and lifetime checks.

An explicit `identity-exchange-url` takes precedence and bypasses discovery;
`identity-exchange-audience` is rejected without it. A CA is supplied only as
a file path, never inline PEM, and extends rather than replaces system trust.
An explicit URL with an empty audience retains the historical
`apelogic-github-identity-exchange` audience and emits a sanitized deprecation
warning. An explicit audience is accepted and is not required yet. The URL and
CA-file compatibility inputs remain deprecated; removing the audience default
or requiring the input needs a separately reviewed major-version contract and
migration. `oidc-audience` and
`bearer-token-file` remain test/internal modes and are not public reusable-
workflow inputs. Tokens are never action inputs.

All HTTP clients honor upper- and lowercase `HTTP_PROXY`, `HTTPS_PROXY`, and
`NO_PROXY` environment variables. This includes GitHub OIDC, protected-resource
and authorization-server discovery, explicit or discovered Identity exchange,
and the Steward lifecycle. Proxy routing does not disable hostname or
certificate verification, and the optional public CA bundle extends trust for
both direct and proxied TLS connections.

| Output | Meaning |
|---|---|
| `outcome` | Action result: exactly `success`, `failure`, or `cancelled` when the job was stopped |
| `failure-category` | Bounded failure category; empty on success |
| `http-status` | Numeric Steward or Identity exchange request status when available; empty otherwise |
| `error-code` | Stable Steward `error` code from a JSON non-2xx response; empty otherwise |
| `status` | Terminal phase of the Task |
| `task-uid` | The Steward Task UID (for audit correlation) |
| `runtime-uid` | The provisioned/adopted `AgentRuntime` UID (for audit correlation) |

On failure, the action writes one GitHub error annotation and one step-summary entry using the
versioned `steward-run.failure/v1` diagnostic contract. It contains exactly:

- terminal phase: `succeeded`, `failed`, `cancelled`, or `unavailable`;
- a bounded failure category;
- an independent finalization category.

The failure allowlist is `provider-connection`, `provider-token-grant`, `provider-grant`,
`provider-protocol`,
`provider-authorization`, `provider-upstream`, `assertion-mismatch`, `workflow-cleanup`,
`authentication`, `authorization`, `validation`, `conflict`, `configuration`, `dependency`,
`transport`, `malformed-response`, `input-output`, `runtime`, `timeout`, `execution`,
`inference-unreachable`, `inference-key-rejected`, `inference-budget-exhausted`, `network`,
`cancelled`, and `unknown`. `inference-unreachable` identifies a model gateway that Steward could
not reach, `inference-key-rejected` identifies a rejected inference credential,
`inference-budget-exhausted` identifies an exhausted inference budget, and `network` identifies a
network failure reported by the agent runtime. Exact agent exit codes 70 through 75 map to
`provider-connection`, `provider-token-grant`, `provider-authorization`, `provider-upstream`,
`assertion-mismatch`, and `workflow-cleanup`, respectively. Exact agent exit 76 maps to
`provider-grant`; exact agent exit 77 maps to `provider-protocol`. Except for the staged assertion
exits described below, every other numeric agent exit maps to `execution`. `provider-protocol` is
limited to a local MCP framing, JSON-RPC, or session-contract failure after provider
authentication; response data never becomes metadata.
Finalization categories are `confirmed`, `not-required`, `request-failed`,
`confirmation-timeout`, `identity-mismatch`, and `unknown`.

Exact agent exits 78 through 81 are the sole exception to the generic numeric-exit rule. They all
retain `assertion-mismatch` and add one independently versioned, allowlisted
`steward-run.assertion-stage/v1` signal: 78 is `input-request`, 79 is `runtime-toolchain`, 80 is
`model-result`, and 81 is `mcp-tool-event`. The original `steward-run.failure/v1` annotation and
summary row remain byte-for-byte compatible; a staged assertion adds a second bounded annotation
and a second summary table. Legacy exact exit 74 remains `assertion-mismatch` with no stage.
Malformed or decorated reasons, unknown codes, and runtime-supplied text cannot select a stage.

A Steward HTTP/request failure adds a separately versioned
`steward-run.request-failure/v1` annotation and summary row while retaining the original v1
failure record. The request signal contains only an allowlisted stage, its bounded category, an
optional integer HTTP status, and an optional correlation identifier accepted only from
`X-Correlation-ID` or `X-Request-ID` after strict length and character validation. Validation
(400/422), authentication (401), authorization (403), conflict (409), dependency (including 503),
timeout, transport, and malformed-response remain distinct. For Steward non-2xx responses only,
a JSON object may contribute string `error` and `failureReason` fields to one additional error
annotation. Both values have control and line-separator characters removed and are length-bounded;
the stable `error` also becomes the `error-code` output. Every other body field, non-JSON body, and
arbitrary header remains excluded.

An Identity exchange HTTP failure uses the same bounded request signal with
stage `exchange`. HTTP 400, 401, and 403 are attempted once and retain their
validation, authentication, or authorization category and numeric status.
HTTP 429, 5xx, and network failures retain the bounded retry policy. A denied
exchange also emits only the fixed `steward-run.identity-exchange/v1`
operator action to check the repository, subject, event, and ref selectors;
OAuth descriptions and response bodies are never rendered.

Only those literals and the bounded Steward refusal fields above are rendered on failure. Arbitrary
Task failure reasons, command output, other HTTP body fields or headers, JWTs, assertions, provider
tokens, API keys, cookies, credentials, and Kubernetes Secret values are neither rendered nor
persisted by failure reporting. A finalization failure never
replaces the primary failure category. Successful runs retain their existing outputs and publish no
annotation or summary failure metadata. Both success and failure publish the bounded action outputs
above; a direct caller uses `continue-on-error: true` when it needs to branch on outputs after a
failed action step.

After any Task reaches a terminal state, the action reads its server-bounded stdout and stderr from
`GET /v1/tasks/{taskUid}/logs/{stream}`. This applies to every Task source and to success, failure,
and cancellation. The action emits a sensitive-output warning, disables GitHub workflow-command
interpretation with an unpredictable per-run command token, replays the original streams in
separate groups, restores command processing, and then finalizes. A 404 or 405 from the stdout
route identifies an older Steward: the action emits one notice and continues without log replay.
Any other log retrieval or replay error also emits one bounded notice and does not change the Task
outcome or prevent output extraction and finalization.

For compatibility, a successful authenticated v2 Task with snapshotted
`diagnostics.executionLog: full` may also carry exact server-owned stdout and stderr entries beneath
`.steward/diagnostics` in its output archive. Each is limited to 4 MiB. The action validates these
reserved entries but does not replay the duplicate archive copy. Missing, extra, malformed, or
over-limit diagnostic entries fail the action and still finalize the Task.

`action.yml` is `runs: composite`. It probes for Node 24, uses the signed
runner image's existing runtime without network access when present, and
invokes a Node-24-based, commit-pinned `actions/setup-node` fallback only when
Node 24 is absent. No `<form>`-style ambient config; everything is an input or
env. Verify current GitHub Actions OIDC + artifact APIs when implementing.

---

## 6. The runner image

- Base: pinned `actions/runner`.
- Ubuntu packages are exact-version pinned and resolved from a timestamped
  Ubuntu snapshot. Operators refresh the snapshot and pins together after
  verifying both architectures; vulnerability-driven exceptions are explicit
  reviewed source changes, never an unpinned rebuild.
- Plus the `steward-run` prerequisites; agent runtime configuration and skills belong to the
  immutable Steward Workflow and are not caller inputs or image contents.
- **No secrets, minimal packages** (the modern runner image ships lean on purpose; add only what
  the agent needs). Multi-stage build; pinned digests.
- Published publicly to GHCR as a multi-platform OCI index by version. The
  public release manifest's schema-3 `image` field identifies this signed image
  both as the ARC runner and as the exact public governed job-container image
  embedded in the reusable workflow. The pre-tag image is signed on the default
  branch and promoted unchanged to the release version tag.
  Environment config pins the image by digest. Independently built forks are
  separate distributions and are not covered by the public installation
  guide or release manifest.

---

## 7. Dependencies & seams

- **Hard dependency: Steward's Task API and identity exchange boundary.** The
  six-operation Task lifecycle and service groups are implemented. GitHub.com
  callers use the public `.github/workflows/steward-task-customer.yml` at the
  release manifest's exact `workflowCommit`; the workflow checks out its
  action from that same exact repository and commit. Identity v6 admits
  configured numeric owner and repository IDs plus subject/event/ref
  selectors; it does not currently select `job_workflow_ref` or workflow SHA.
  The exchange emits a short-lived `steward-task-api` token.
- **Consumed by ARC/operator configuration** (the scale set pins the image)
  and **by customer workflows** (the reusable workflow is pinned to the exact
  public release commit).
- **Private-fork composition:** the release ships a generated, vendorable
  self-hosted reusable workflow whose action reference is the manifest's exact
  `workflowRepository` and `actionCommit`. A caller repository copies that
  workflow locally and grants the private fork Actions access; runtime PATs
  and hand-edited upstream workflow files are not part of the contract.
- **Verified contract:** `contracts/steward-run-v1.openapi.yaml` records Steward's `/v1/tasks`
  submission, input, execute, status, output, and finalization operations. Workspace-relative
  input and output tar archives are limited to 64 MiB each.

---

## 8. Acceptance criteria (falsifiable)

1. `action.yml` used in a test workflow provisions an `AgentRuntime` via a test Steward API and
   reaches a terminal `status`.
2. A **governed tool call executes as the resolved user** (through `mcp-gw`), and inference runs
   on the per-runtime LiteLLM key — the agent holding neither credential.
3. **Composability:** a pipeline `download-artifact` → `steward-run` → `upload-artifact`
   round-trips a file with no workflow-author awareness of the sandbox.
4. **Thin-shell check passes:** no tool cred, no LLM key, no data-plane egress, REST API the
   only Steward capability; `GITHUB_TOKEN` never reaches the agent.
5. The image builds, passes the check, and the standalone release publishes
   the multi-platform image and application chart to public GHCR OCI by
   version with tag-bound signatures and embedded BuildKit provenance/SBOM
   predicates.
6. `gitleaks` is green; no secret in history.

---

## 9. Open decisions

| # | Decision | Recommendation | Cost of deferring |
|---|---|---|---|
| D1 | Repo name | `steward-run` (matches the `uses:` line). `arc-runner` if a Steward-agnostic name is wanted | Low |
| D2 | Provision-per-job vs adopt a standing `AgentRuntime` | Resolved: provision and terminate by default; explicit `agent-runtime` adopts and detaches an existing runtime | — |
| D3 | Coding-agent runtime | Resolved by Steward from the immutable Workflow reference | — |
| D4 | Visibility | Resolved: public MIT-licensed OSS | — |
| D5 | `containerMode` coupling | Resolved for the customer chart: run directly in the hardened runner container with `containerMode.type: ""`; alternate modes require separate operator validation | — |

---

## 10. Agent execution notes

- Keep GitHub Actions OIDC and artifact usage aligned with their current APIs, and keep the
  checked-in Task contract aligned with Steward's generated OpenAPI before each release.
- **Pin** the base runner image, the agent runtime, and every dependency by digest/version.
- **The thin-shell check is a build gate**, not documentation.
- **Stop at the boundary (§1).** Do not hard-code customer environment names,
  endpoints, credential values, or private registry coordinates. Expose
  operator-owned configuration through the documented values and workflow
  interfaces.
