// The AgentCore platform's Actions run client: OIDC with the platform origin as audience, create,
// poll and validate a run, and map the platform's refusals. It reads no action inputs or filesystem paths, so another
// action (steward-run) vendors this file unchanged instead of writing a second client.

const REQUEST_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 2_000;
const INVOCATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ACTIVE_STATUSES = new Set(["queued", "running", "awaiting_input"]);
const TERMINAL_STATUSES = new Set(["succeeded", "failed", "cancelled"]);
const SHA256 = /^[0-9a-f]{64}$/;
const BUNDLE_ID = SHA256;
const MAX_ROOTS = 32;
const MAX_ROOT_BYTES = 255;

export interface PlatformRunFiles {
  inputRoots: string[];
  outputRoots: string[];
  archive: Uint8Array;
}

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
  files?: PlatformRunFiles;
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
  output?: { archive: Uint8Array; sizeBytes: number; sha256: string };
}

interface RunFileBundleDescriptor {
  id: string;
  input_roots: string[];
  output_roots: string[];
  size_bytes: number;
  sha256: string;
}

interface RunFileOutputDescriptor {
  url: string;
  sizeBytes: number;
  sha256: string;
}

interface ParsedRunView extends RunView {
  outputDescriptor?: RunFileOutputDescriptor;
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
  flow_source_missing: "the repository isn't a flow source; an administrator adds it in the portal → Connections",
  role_app_missing: "the role has no App; save one on the role's page",
  role_app_permission_missing: "the role's App lacks Actions read or Contents read; grant both in the App's settings, then save the App on the role again (or re-save the role's tools)",
  role_tools_missing: "the role's tools lack Actions read or Contents read; add both on the role's page",
  agent_not_found: "agent was not found for this tenant",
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
  run_files_unavailable: "run files are unavailable",
  input_bundle_unavailable: "the input bundle is unavailable",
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

function signedObjectUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    const trusted = host === "s3.amazonaws.com"
      || /^s3[.-][a-z0-9-]+\.amazonaws\.com(?:\.cn)?$/u.test(host)
      || /^[a-z0-9][a-z0-9.-]*\.s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com(?:\.cn)?$/u.test(host);
    if (url.protocol !== "https:" || url.username || url.password || url.hash || !trusted) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

function safeRelativePath(value: string): boolean {
  if (!value || value.includes("\\") || value.includes("\0") || value.startsWith("/")
    || new TextEncoder().encode(value).byteLength > MAX_ROOT_BYTES) return false;
  const parts = value.split("/");
  return parts.every((part) => part.length > 0 && part !== "." && part !== "..")
    && parts.join("/") === value;
}

function runFileRoots(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_ROOTS
    || value.some((root) => typeof root !== "string" || !safeRelativePath(root))) return undefined;
  const roots = value as string[];
  if (roots.some((root, index) => roots.some((other, otherIndex) => index !== otherIndex
    && (root === other || root.startsWith(`${other}/`) || other.startsWith(`${root}/`))))) return undefined;
  return [...roots];
}

/** One file or directory of an output bundle, validated by parseRunOutputArchive. */
export interface RunOutputEntry {
  path: string;
  type: "file" | "directory";
  /** Permission bits only (at most 0o777); setuid, setgid and sticky bits are refused. */
  mode: number;
  body?: Uint8Array;
}

const TAR_BLOCK = 512;

function tarText(block: Uint8Array, start: number, length: number): string {
  const field = block.subarray(start, start + length);
  const end = field.indexOf(0);
  return new TextDecoder("utf-8", { fatal: true }).decode(field.subarray(0, end < 0 ? field.length : end));
}

function tarOctal(block: Uint8Array, start: number, length: number): number | undefined {
  const value = tarText(block, start, length).trim();
  if (!/^[0-7]+$/u.test(value)) return undefined;
  const parsed = Number.parseInt(value, 8);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function tarChecksumMatches(block: Uint8Array): boolean {
  const expected = tarOctal(block, 148, 8);
  if (expected === undefined) return false;
  let sum = 0;
  for (let index = 0; index < TAR_BLOCK; index += 1) sum += index >= 148 && index < 156 ? 0x20 : block[index]!;
  return sum === expected;
}

function allZero(bytes: Uint8Array): boolean {
  return bytes.every((byte) => byte === 0);
}

/**
 * The files and directories of an output bundle, read as untrusted: the agent holds the run's handle and
 * can upload its own archive on any terminal run. Only regular files and directories under the declared output roots
 * pass; a link, device, FIFO, extended header, traversal, absolute or duplicate path, a file used as a parent, a
 * special mode bit, a bad header checksum or anything after the end marker refuses the whole archive. It writes
 * nothing, so a consumer writes the returned entries only after the archive passed.
 */
export function parseRunOutputArchive(
  archive: Uint8Array, outputRoots: readonly string[], maxBytes: number,
): RunOutputEntry[] {
  const unsafe = (): never => { throw new Error("output bundle is unsafe"); };
  const roots = runFileRoots([...outputRoots]) ?? unsafe();
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || archive.byteLength > maxBytes) {
    throw new Error("output bundle exceeds the size limit");
  }
  if (archive.byteLength < TAR_BLOCK * 2 || archive.byteLength % TAR_BLOCK !== 0) unsafe();
  const entries: RunOutputEntry[] = [];
  const paths = new Set<string>();
  const files = new Set<string>();
  let offset = 0;
  try {
    while (true) {
      if (offset + TAR_BLOCK > archive.byteLength) unsafe();
      const header = archive.subarray(offset, offset + TAR_BLOCK);
      if (allZero(header)) {
        // The end marker is two zero blocks, and nothing but zeros may follow it.
        if (offset + TAR_BLOCK * 2 > archive.byteLength || !allZero(archive.subarray(offset))) unsafe();
        return entries;
      }
      if (!tarChecksumMatches(header)) unsafe();
      const name = tarText(header, 0, 100);
      const prefix = tarText(header, 345, 155);
      const path = prefix ? `${prefix}/${name}` : name;
      const size = tarOctal(header, 124, 12);
      const mode = tarOctal(header, 100, 8);
      const flag = String.fromCharCode(header[156]!);
      const type = flag === "0" || flag === "\0" ? "file" : flag === "5" ? "directory" : unsafe();
      if (size === undefined || mode === undefined || mode > 0o777 || (type === "directory" && size !== 0)
        || !safeRelativePath(path) || !roots.some((root) => path === root || path.startsWith(`${root}/`))
        || paths.has(path)) unsafe();
      const parts = path.split("/");
      for (let index = 1; index < parts.length; index += 1) {
        if (files.has(parts.slice(0, index).join("/"))) unsafe();
      }
      if (type === "file" && [...paths].some((other) => other.startsWith(`${path}/`))) unsafe();
      const bodyStart = offset + TAR_BLOCK;
      const next = bodyStart + Math.ceil(size! / TAR_BLOCK) * TAR_BLOCK;
      if (next > archive.byteLength) unsafe();
      paths.add(path);
      if (type === "file") files.add(path);
      entries.push({
        path, type, mode: mode!,
        ...(type === "file" ? { body: archive.slice(bodyStart, bodyStart + size!) } : {}),
      });
      offset = next;
    }
  } catch (error: unknown) {
    // A malformed text field (invalid UTF-8) is as unsafe as any other bad header.
    if (error instanceof Error && error.message === "output bundle is unsafe") throw error;
    return unsafe();
  }
}

function sameStrings(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes).buffer);
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

function runFileBundle(raw: unknown, expected: Omit<RunFileBundleDescriptor, "id">): RunFileBundleDescriptor {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("platform returned an invalid input bundle");
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).sort().join(",") !== "id,input_roots,output_roots,sha256,size_bytes") {
    throw new Error("platform returned an invalid input bundle");
  }
  const inputRoots = runFileRoots(value.input_roots);
  const outputRoots = runFileRoots(value.output_roots);
  if (typeof value.id !== "string" || !BUNDLE_ID.test(value.id) || !inputRoots || !outputRoots
    || value.size_bytes !== expected.size_bytes || value.sha256 !== expected.sha256
    || !sameStrings(inputRoots, expected.input_roots) || !sameStrings(outputRoots, expected.output_roots)) {
    throw new Error("platform returned an invalid input bundle");
  }
  return { id: value.id, input_roots: inputRoots, output_roots: outputRoots,
    size_bytes: expected.size_bytes, sha256: expected.sha256 };
}

function signedTransfer(raw: unknown, purpose: "upload" | "download"): {
  url: string; headers: Record<string, string>; expiresAt: number;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`platform returned an invalid ${purpose} descriptor`);
  }
  const value = raw as Record<string, unknown>;
  const expectedKeys = purpose === "upload" ? "expires_at,headers,url" : "expires_at,url";
  if (Object.keys(value).sort().join(",") !== expectedKeys) {
    throw new Error(`platform returned an invalid ${purpose} descriptor`);
  }
  const url = signedObjectUrl(value.url);
  if (!url) throw new Error(`platform returned an untrusted ${purpose} URL`);
  if (!Number.isSafeInteger(value.expires_at) || Number(value.expires_at) < 1) {
    throw new Error(`platform returned an invalid ${purpose} descriptor`);
  }
  if (purpose === "download") return { url, headers: {}, expiresAt: Number(value.expires_at) };
  if (!value.headers || typeof value.headers !== "object" || Array.isArray(value.headers)) {
    throw new Error("platform returned an invalid upload descriptor");
  }
  const headers: Record<string, string> = {};
  for (const [name, headerValue] of Object.entries(value.headers as Record<string, unknown>)) {
    const normalizedName = name.toLowerCase();
    if (typeof headerValue !== "string" || !name || /[\r\n]/u.test(name + headerValue)
      || normalizedName === "authorization" || normalizedName === "cookie" || normalizedName === "proxy-authorization") {
      throw new Error("platform returned an invalid upload descriptor");
    }
    headers[name] = headerValue;
  }
  return { url, headers, expiresAt: Number(value.expires_at) };
}

function runView(raw: Record<string, unknown>, platform: URL, create: boolean, expectedId?: string): ParsedRunView {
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
  let output: RunFileOutputDescriptor | undefined;
  if (raw.output_url !== undefined || raw.output !== undefined) {
    const url = safeUrl(raw.output_url, platform, `/api/actions/runs/${id}/output`);
    const descriptor = raw.output;
    if (!url || !descriptor || typeof descriptor !== "object" || Array.isArray(descriptor)
      || Object.keys(descriptor).sort().join(",") !== "sha256,size_bytes") {
      throw new Error("platform returned an invalid poll response");
    }
    const metadata = descriptor as Record<string, unknown>;
    if (!Number.isSafeInteger(metadata.size_bytes) || Number(metadata.size_bytes) < 1
      || typeof metadata.sha256 !== "string" || !SHA256.test(metadata.sha256)) {
      throw new Error("platform returned an invalid poll response");
    }
    output = { url, sizeBytes: Number(metadata.size_bytes), sha256: metadata.sha256 };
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
    ...(output === undefined ? {} : { outputDescriptor: output }),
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

function checksumBase64(digest: string): string {
  let binary = "";
  for (let index = 0; index < digest.length; index += 2) {
    binary += String.fromCharCode(Number.parseInt(digest.slice(index, index + 2), 16));
  }
  return btoa(binary);
}

async function prepareRunFiles(
  config: PlatformConfig,
  run: PlatformRunRequest,
  request: typeof fetch,
): Promise<RunFileBundleDescriptor | undefined> {
  if (!run.files) return undefined;
  const inputRoots = runFileRoots(run.files.inputRoots);
  const outputRoots = runFileRoots(run.files.outputRoots);
  if (!inputRoots || !outputRoots || !(run.files.archive instanceof Uint8Array)
    || run.files.archive.byteLength < 1) {
    throw new Error("run files are invalid");
  }
  const expected = {
    input_roots: inputRoots,
    output_roots: outputRoots,
    size_bytes: run.files.archive.byteLength,
    sha256: await sha256(run.files.archive),
  };
  const prepared = await platformRequest(
    config,
    request,
    new URL("/api/actions/runs/input", config.platform).toString(),
    { method: "POST", body: JSON.stringify({ key: run.key, role: run.role, bundle: expected }) },
  );
  if (Object.keys(prepared).sort().join(",") !== "bundle,upload") {
    throw new Error("platform returned an invalid input bundle");
  }
  const bundle = runFileBundle(prepared.bundle, expected);
  const upload = signedTransfer(prepared.upload, "upload");
  const contentLength = Object.entries(upload.headers)
    .find(([name]) => name.toLowerCase() === "content-length")?.[1];
  const checksum = Object.entries(upload.headers)
    .find(([name]) => name.toLowerCase() === "x-amz-checksum-sha256")?.[1];
  if (contentLength !== String(expected.size_bytes) || checksum !== checksumBase64(expected.sha256)) {
    throw new Error("platform returned an invalid upload descriptor");
  }
  const response = await request(upload.url, {
    method: "PUT",
    headers: upload.headers,
    body: run.files.archive as unknown as BodyInit,
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`could not upload input bundle (HTTP ${response.status})`);
  return bundle;
}

async function readExactResponse(response: Response, expectedBytes: number): Promise<Uint8Array> {
  if (!response.body) throw new Error("platform returned an empty output bundle");
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null && declaredLength !== String(expectedBytes)) {
    throw new Error("output bundle size does not match");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > expectedBytes) {
      await reader.cancel();
      throw new Error("output bundle size does not match");
    }
    chunks.push(value);
  }
  if (total !== expectedBytes) throw new Error("output bundle size does not match");
  const archive = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    archive.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return archive;
}

async function downloadRunFiles(
  config: PlatformConfig,
  descriptor: RunFileOutputDescriptor,
  request: typeof fetch,
): Promise<NonNullable<RunView["output"]>> {
  const raw = await platformRequest(config, request, descriptor.url, { method: "GET" });
  if (Object.keys(raw).sort().join(",") !== "download_url,expires_at,sha256,size_bytes"
    || raw.size_bytes !== descriptor.sizeBytes || raw.sha256 !== descriptor.sha256) {
    throw new Error("platform returned an invalid output descriptor");
  }
  const download = signedTransfer({
    url: raw.download_url,
    expires_at: raw.expires_at,
  }, "download");
  const response = await request(download.url, {
    method: "GET",
    headers: {},
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`could not download output bundle (HTTP ${response.status})`);
  const archive = await readExactResponse(response, descriptor.sizeBytes);
  if (await sha256(archive) !== descriptor.sha256) throw new Error("output bundle checksum does not match");
  return { archive, sizeBytes: descriptor.sizeBytes, sha256: descriptor.sha256 };
}


/** Creates the run, polls it to a terminal status by its deadline, and returns its last view. */
export async function runOnPlatform(
  config: PlatformConfig,
  run: PlatformRunRequest,
  dependencies: PlatformClientDependencies,
): Promise<RunView> {
  const { fetch: request, now, wait } = dependencies;
  const files = await prepareRunFiles(config, run, request);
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
    ...(files === undefined ? {} : { files }),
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
  if (!current.outputDescriptor) return current;
  const { outputDescriptor, ...view } = current;
  const output = await downloadRunFiles(config, outputDescriptor, request);
  return { ...view, output };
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

