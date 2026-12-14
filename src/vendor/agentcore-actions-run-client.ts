// The AgentCore platform's Actions run client: OIDC with the platform origin as audience, create,
// poll and validate a run, and map the platform's refusals. It reads no action inputs and touches no files, so another
// action (steward-run) vendors this file unchanged instead of writing a second client.

const REQUEST_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 2_000;
const INVOCATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ACTIVE_STATUSES = new Set(["queued", "running", "awaiting_input"]);
const TERMINAL_STATUSES = new Set(["succeeded", "failed", "cancelled"]);

export interface PlatformConfig {
  /** The platform's HTTPS origin; it is also the OIDC audience. */
  platform: URL;
  oidcUrl: URL;
  oidcRequestToken: string;
}

export interface PlatformRunRequest {
  agent: string;
  role: string;
  prompt: string;
  key: string;
  deliver?: string;
  reviewSourceRunId?: string;
  pullRequestNumber?: string;
  timeoutSeconds?: number;
  budgetUsd?: number;
}

export interface PlatformClientDependencies {
  fetch: typeof fetch;
  now: () => number;
  wait: (milliseconds: number) => Promise<void>;
  /** Called once with the created run, before polling. */
  onCreated?: (run: { id: string; runUrl: string }) => void | Promise<void>;
}

export interface RunView {
  id: string;
  status: string;
  deadline: number;
  runUrl: string;
  pollUrl?: string;
  result?: string;
  costUsd?: number;
  reason?: string;
}

/** A refusal or failure from the platform, with its refusal code and HTTP status when the platform gave them. */
export class PlatformRequestError extends Error {
  readonly code?: string;
  readonly httpStatus?: number;
  constructor(message: string, details: { code?: string; httpStatus?: number } = {}) {
    super(message);
    this.name = "PlatformRequestError";
    if (details.code) this.code = details.code;
    if (details.httpStatus !== undefined) this.httpStatus = details.httpStatus;
  }
}

const refusalMessages: Record<string, string> = {
  repository_not_enrolled: "repository is not enrolled with the AgentCore GitHub App",
  role_app_missing: "the role has no App; save one on the role's page",
  role_app_permission_missing: "the role's App lacks Actions read or Contents read; grant both in the App's settings, then save the App on the role again (or re-save the role's tools)",
  role_tools_missing: "the role's tools lack Actions read or Contents read; add both on the role's page",
  github_account_not_linked: "link your GitHub account in the portal → Connections",
  agent_not_found: "agent was not found for the linked portal owner",
  timeout_over_ceiling: "timeout exceeds the platform ceiling",
  budget_over_ceiling: "budget exceeds the platform ceiling",
  fork_not_allowed: "fork pull requests are not allowed",
  event_not_allowed: "workflow event is not allowed",
  actor_not_allowed: "workflow actor is not allowed",
  review_not_eligible: "pull request is not eligible for review",
  access_denied: "the selected agent is not authorized for this delivery",
  role_required: "Choose the role this run acts as.",
  invalid_request: "the platform refused the action request",
  invalid_timeout: "timeout must be a positive whole number",
  invalid_budget: "budget must be a positive number",
  run_not_yours: "this run was started by another workflow run",
};

export function required(value: string | undefined, message: string): string {
  const trimmed = value?.trim();
  if (!trimmed) throw new Error(message);
  return trimmed;
}

export function platformOrigin(raw: string | undefined): URL {
  let url: URL;
  try {
    url = new URL(required(raw, "platform-url is required"));
  } catch {
    throw new Error("platform-url must be an HTTPS origin");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/"
    || url.search || url.hash) {
    throw new Error("platform-url must be an HTTPS origin");
  }
  return url;
}

export function oidcConfiguration(env: NodeJS.ProcessEnv): { url: URL; requestToken: string } {
  const rawUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL?.trim();
  const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN?.trim();
  if (!rawUrl || !requestToken) {
    throw new Error("GitHub OIDC is unavailable; grant permissions: id-token: write");
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("GitHub OIDC is unavailable; grant permissions: id-token: write");
  }
  if (url.protocol !== "https:") {
    throw new Error("GitHub OIDC is unavailable; grant permissions: id-token: write");
  }
  return { url, requestToken };
}

async function responseObject(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch {
    throw new Error("platform returned invalid JSON");
  }
}

function safeUrl(raw: unknown, platform: URL, expectedPath: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const url = new URL(raw);
    if (url.origin !== platform.origin || url.pathname !== expectedPath || url.search || url.hash) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

function runView(raw: Record<string, unknown>, platform: URL, create: boolean, expectedId?: string): RunView {
  const id = raw.id;
  const status = raw.status;
  const deadline = raw.deadline;
  if (typeof id !== "string" || !INVOCATION_ID.test(id) || (expectedId && id !== expectedId)
    || typeof status !== "string" || (!ACTIVE_STATUSES.has(status) && !TERMINAL_STATUSES.has(status))
    || !Number.isSafeInteger(deadline) || Number(deadline) < 1) {
    throw new Error(`platform returned an invalid ${create ? "create" : "poll"} response`);
  }
  const runUrl = safeUrl(raw.run_url, platform, `/conversations/${id}`);
  const pollUrl = create ? safeUrl(raw.poll_url, platform, `/api/actions/runs/${id}`) : undefined;
  if (!runUrl || (create && !pollUrl)) {
    if (create && typeof raw.poll_url === "string") throw new Error("platform returned an untrusted poll URL");
    throw new Error(`platform returned an invalid ${create ? "create" : "poll"} response`);
  }
  if (raw.result !== undefined && typeof raw.result !== "string") {
    throw new Error("platform returned an invalid poll response");
  }
  if (raw.cost_usd !== undefined
    && (typeof raw.cost_usd !== "number" || !Number.isFinite(raw.cost_usd) || raw.cost_usd < 0)) {
    throw new Error("platform returned an invalid poll response");
  }
  if (raw.reason !== undefined && typeof raw.reason !== "string") {
    throw new Error("platform returned an invalid poll response");
  }
  return {
    id,
    status,
    deadline: Number(deadline),
    runUrl,
    ...(pollUrl === undefined ? {} : { pollUrl }),
    ...(raw.result === undefined ? {} : { result: raw.result as string }),
    ...(raw.cost_usd === undefined ? {} : { costUsd: raw.cost_usd as number }),
    ...(raw.reason === undefined ? {} : { reason: raw.reason as string }),
  };
}

async function oidcToken(config: PlatformConfig, request: typeof fetch): Promise<string> {
  const url = new URL(config.oidcUrl);
  url.searchParams.set("audience", config.platform.origin);
  const response = await request(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${config.oidcRequestToken}` },
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`could not obtain GitHub OIDC token (HTTP ${response.status})`);
  const body = await responseObject(response);
  if (typeof body.value !== "string" || !body.value || body.value.length > 16_384) {
    throw new Error("GitHub OIDC service returned an invalid token response");
  }
  return body.value;
}

async function platformRequest(
  config: PlatformConfig,
  request: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<Record<string, unknown>> {
  const token = await oidcToken(config, request);
  const response = await request(url, {
    ...init,
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
      ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = await responseObject(response);
  if (!response.ok) {
    const code = typeof body.code === "string" ? body.code : "";
    const details = { ...(code ? { code } : {}), httpStatus: response.status };
    if (refusalMessages[code]) throw new PlatformRequestError(refusalMessages[code], details);
    if (response.status === 401) throw new PlatformRequestError("GitHub Actions identity was refused by the platform", details);
    if (response.status === 404) throw new PlatformRequestError("run is unavailable to this workflow", details);
    throw new PlatformRequestError(`platform request failed (HTTP ${response.status})`, details);
  }
  return body;
}


/** Creates the run, polls it to a terminal status by its deadline, and returns its last view. */
export async function runOnPlatform(
  config: PlatformConfig,
  run: PlatformRunRequest,
  dependencies: PlatformClientDependencies,
): Promise<RunView> {
  const { fetch: request, now, wait } = dependencies;
  const requestBody = {
    agent: run.agent,
    role: run.role,
    prompt: run.prompt,
    key: run.key,
    ...(run.deliver === undefined ? {} : { deliver: run.deliver }),
    ...(run.reviewSourceRunId === undefined ? {} : {
      review_source_run_id: run.reviewSourceRunId,
    }),
    ...(run.pullRequestNumber === undefined ? {} : {
      pull_request_number: run.pullRequestNumber,
    }),
    ...(run.timeoutSeconds === undefined ? {} : { timeout_seconds: run.timeoutSeconds }),
    ...(run.budgetUsd === undefined ? {} : { budget_usd: run.budgetUsd }),
  };
  const created = runView(await platformRequest(
    config,
    request,
    new URL("/api/actions/runs", config.platform).toString(),
    { method: "POST", body: JSON.stringify(requestBody) },
  ), config.platform, true);
  await dependencies.onCreated?.({ id: created.id, runUrl: created.runUrl });
  let atOrAfterDeadline = false;
  let current = created;
  while (!TERMINAL_STATUSES.has(current.status)) {
    if (current.deadline !== created.deadline || current.runUrl !== created.runUrl) {
      throw new Error("platform returned an invalid poll response");
    }
    if (atOrAfterDeadline) throw new Error("agent run did not reach a terminal state by its deadline");
    const remaining = created.deadline * 1_000 - now();
    if (remaining > 0 && current !== created) await wait(Math.min(POLL_INTERVAL_MS, remaining));
    atOrAfterDeadline = now() >= created.deadline * 1_000;
    const polled = runView(await platformRequest(
      config,
      request,
      created.pollUrl!,
      { method: "GET" },
    ), config.platform, false, created.id);
    if (polled.deadline !== created.deadline || polled.runUrl !== created.runUrl) {
      throw new Error("platform returned an invalid poll response");
    }
    current = polled;
  }
  return current;
}

/**
 * Cancels a run this workflow started (DELETE on its own URL), as when the job is stopped. The platform stops it as any
 * stopped run, or answers a finished run with its final state; another workflow is refused. Returns the run's view.
 */
export async function cancelPlatformRun(
  config: PlatformConfig,
  runId: string,
  dependencies: Pick<PlatformClientDependencies, "fetch">,
): Promise<RunView> {
  if (!INVOCATION_ID.test(runId)) throw new PlatformRequestError("run id is not a platform run id");
  const url = new URL(`/api/actions/runs/${runId}`, config.platform).toString();
  return runView(await platformRequest(config, dependencies.fetch, url, { method: "DELETE" }), config.platform, false, runId);
}

