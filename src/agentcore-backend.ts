// The AgentCore backend: .hypershell/steward-run.json selects a backend for each Task source the pipeline already
// passes (workflow, invocation-path or package-path), with an organization default inherited from the runner. The
// same file maps selected AgentCore Tasks to an agent and role. Without a selection the Steward path is unchanged.
// The pipeline YAML, the action's inputs and its outputs stay the same; the run client is vendored unchanged.
import { lstat, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { Readable } from "node:stream";

import { buffer } from "node:stream/consumers";

import {
  createInputArchive, parseWorkspacePaths, writeWorkspaceDirectory, writeWorkspaceFile,
} from "./archive.js";
import type { WorkflowConfig } from "./config.js";
import { StewardRunFailure, type FailureMetadata, FAILURE_METADATA_VERSION } from "./failure-metadata.js";
import {
  PlatformRequestError, cancelPlatformRun, oidcConfiguration, parseRunOutputArchive, platformOrigin, runOnPlatform,
  type PlatformRunFiles,
} from "./vendor/agentcore-actions-run-client.js";

/** The cancel state file's record of an AgentCore run (a Steward Task is recorded as its bare UID). */
const RECORD_PREFIX = "agentcore:";
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export const BACKEND_CONFIG_PATH = ".hypershell/steward-run.json";

const SOURCE_KEYS = ["workflow", "invocation-path", "package-path"] as const;
type SourceKey = (typeof SOURCE_KEYS)[number];
const RUN_KEYS = new Set<string>([
  ...SOURCE_KEYS, "agent", "role", "prompt-file", "deliver", "result-output", "timeout-seconds", "budget-usd",
]);

export interface TaskSource { kind: SourceKey; value: string }

export type TaskBackend = "agentcore" | "steward";

const ORGANIZATION_BACKEND_VARIABLE = "STEWARD_RUN_ORGANIZATION_BACKEND";

export interface AgentCoreRun {
  platform: URL;
  agent: string;
  role: string;
  promptFile: string;
  deliver?: string;
  resultOutput?: string;
  timeoutSeconds?: number;
  budgetUsd?: number;
}

/** A refusal of the repository's backend configuration or of the run it maps, with its plain reason. */
export class BackendConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackendConfigurationError";
  }
}

export function taskSource(config: WorkflowConfig): TaskSource {
  if (config.workflow !== undefined) return { kind: "workflow", value: config.workflow };
  if (config.invocationPath !== undefined) return { kind: "invocation-path", value: config.invocationPath };
  return { kind: "package-path", value: config.packagePath };
}

function backendValue(value: unknown, where: string, optional: boolean): TaskBackend | undefined {
  if (optional && (value === undefined || (typeof value === "string" && value.trim() === ""))) return undefined;
  if (value !== "agentcore" && value !== "steward") {
    throw new BackendConfigurationError(`${where} must be "agentcore" or "steward"`);
  }
  return value;
}

/** Resolves one Task independently: exact Task, repository default, organization runner default, then Steward. */
export function backendForTask(
  config: Record<string, unknown>, environment: NodeJS.ProcessEnv, source: TaskSource,
): TaskBackend {
  let selected: unknown;
  let hasSelection = false;
  const configured = config["task-backends"];
  if (configured !== undefined) {
    if (!configured || typeof configured !== "object" || Array.isArray(configured)) {
      throw new BackendConfigurationError(`${BACKEND_CONFIG_PATH}: task-backends must be a JSON object`);
    }
    const taskBackends = configured as Record<string, unknown>;
    const unknown = Object.keys(taskBackends).filter((key) => !(SOURCE_KEYS as readonly string[]).includes(key));
    if (unknown.length) {
      throw new BackendConfigurationError(`${BACKEND_CONFIG_PATH}: task-backends has unknown keys: ${unknown.join(", ")}`);
    }
    for (const [kind, values] of Object.entries(taskBackends)) {
      if (!values || typeof values !== "object" || Array.isArray(values)) {
        throw new BackendConfigurationError(`${BACKEND_CONFIG_PATH}: task-backends.${kind} must be a JSON object`);
      }
    }
    const values = taskBackends[source.kind] as Record<string, unknown> | undefined;
    if (values && Object.prototype.hasOwnProperty.call(values, source.value)) {
      hasSelection = true;
      selected = values[source.value];
    }
  }
  const repositoryDefault = backendValue(config["repository-backend"], "repository-backend", true);
  const organizationDefault = backendValue(
    environment[ORGANIZATION_BACKEND_VARIABLE], ORGANIZATION_BACKEND_VARIABLE, true,
  );
  return (hasSelection ? backendValue(selected, "selected Task backend", false) : undefined)
    ?? repositoryDefault
    ?? organizationDefault
    ?? "steward";
}

function within(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

/** A regular, non-symlink file inside the workspace; undefined when it doesn't exist and `optional`. */
async function workspaceFile(workspace: string, path: string, what: string, optional = false): Promise<string | undefined> {
  const candidate = resolve(workspace, path);
  if (!within(workspace, candidate)) throw new BackendConfigurationError(`${what} must be inside the workspace`);
  let metadata;
  try {
    metadata = await lstat(candidate);
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new BackendConfigurationError(`${what} must be a readable regular file`);
  }
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new BackendConfigurationError(`${what} must be a regular file, not a link or a directory`);
  }
  const [workspaceReal, candidateReal] = await Promise.all([realpath(workspace), realpath(candidate)]);
  if (!within(workspaceReal, candidateReal)) throw new BackendConfigurationError(`${what} must be inside the workspace`);
  return readFile(candidateReal, "utf8");
}

const text = (value: unknown, name: string, where: string): string => {
  if (typeof value !== "string" || !value.trim()) throw new BackendConfigurationError(`${where}: ${name} must be a non-empty string`);
  return value.trim();
};

function mappedRun(entry: unknown, index: number, platform: URL): { source: TaskSource; run: AgentCoreRun } {
  const where = `${BACKEND_CONFIG_PATH} runs[${index}]`;
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new BackendConfigurationError(`${where} must be an object`);
  const value = entry as Record<string, unknown>;
  const unknown = Object.keys(value).filter((key) => !RUN_KEYS.has(key));
  if (unknown.length) throw new BackendConfigurationError(`${where} has unknown keys: ${unknown.join(", ")}`);
  const sources = SOURCE_KEYS.filter((key) => value[key] !== undefined);
  if (sources.length !== 1) {
    throw new BackendConfigurationError(`${where} must name exactly one of workflow, invocation-path or package-path`);
  }
  const kind = sources[0]!;
  // The platform owns the agent name's limits and reports them; the declared value is sent as is.
  const agent = text(value.agent, "agent", where);
  const timeout = value["timeout-seconds"];
  if (timeout !== undefined && (!Number.isSafeInteger(timeout) || (timeout as number) < 1)) {
    throw new BackendConfigurationError(`${where}: timeout-seconds must be a positive whole number`);
  }
  const budget = value["budget-usd"];
  if (budget !== undefined && (typeof budget !== "number" || !Number.isFinite(budget) || budget <= 0)) {
    throw new BackendConfigurationError(`${where}: budget-usd must be a positive number`);
  }
  return {
    source: { kind, value: text(value[kind], kind, where) },
    run: {
      platform,
      agent,
      role: text(value.role, "role", where),
      promptFile: text(value["prompt-file"], "prompt-file", where),
      ...(value.deliver === undefined ? {} : { deliver: text(value.deliver, "deliver", where) }),
      ...(value["result-output"] === undefined ? {} : { resultOutput: text(value["result-output"], "result-output", where) }),
      ...(timeout === undefined ? {} : { timeoutSeconds: timeout as number }),
      ...(budget === undefined ? {} : { budgetUsd: budget as number }),
    },
  };
}

/**
 * The AgentCore run this Task source maps to, or undefined for the Steward path. A Task selected for AgentCore without
 * a valid mapping file or exactly one matching run is refused.
 */
export async function agentCoreRunFor(
  workspace: string, source: TaskSource, environment: NodeJS.ProcessEnv,
): Promise<AgentCoreRun | undefined> {
  const raw = await workspaceFile(workspace, BACKEND_CONFIG_PATH, BACKEND_CONFIG_PATH, true);
  if (raw === undefined) {
    if (backendForTask({}, environment, source) === "steward") return undefined;
    throw new BackendConfigurationError(`${BACKEND_CONFIG_PATH} must be a readable regular file`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BackendConfigurationError(`${BACKEND_CONFIG_PATH} is not valid JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new BackendConfigurationError(`${BACKEND_CONFIG_PATH} must be a JSON object`);
  }
  const config = parsed as Record<string, unknown>;
  const unknown = Object.keys(config)
    .filter((key) => !["task-backends", "repository-backend", "platform-url", "runs"].includes(key));
  if (unknown.length) throw new BackendConfigurationError(`${BACKEND_CONFIG_PATH} has unknown keys: ${unknown.join(", ")}`);
  if (backendForTask(config, environment, source) === "steward") return undefined;
  let platform: URL;
  try {
    platform = platformOrigin(typeof config["platform-url"] === "string" ? config["platform-url"] : undefined);
  } catch (error) {
    throw new BackendConfigurationError(`${BACKEND_CONFIG_PATH}: ${(error as Error).message}`);
  }
  if (!Array.isArray(config.runs) || config.runs.length === 0) {
    throw new BackendConfigurationError(`${BACKEND_CONFIG_PATH}: runs must list at least one run`);
  }
  const runs = config.runs.map((entry, index) => mappedRun(entry, index, platform));
  const match = runs.filter(({ source: candidate }) => candidate.kind === source.kind && candidate.value === source.value);
  if (match.length !== 1) {
    throw new BackendConfigurationError(match.length === 0
      ? `${BACKEND_CONFIG_PATH} maps no run for ${source.kind} ${JSON.stringify(source.value)}`
      : `${BACKEND_CONFIG_PATH} maps ${source.kind} ${JSON.stringify(source.value)} more than once`);
  }
  return match[0]!.run;
}

export interface AgentCoreDependencies {
  environment: NodeJS.ProcessEnv;
  fetch: typeof fetch;
  now: () => number;
  wait: (milliseconds: number) => Promise<void>;
  idempotencyKey: string;
  setOutput: (name: "task-uid" | "runtime-uid" | "status", value: string) => Promise<void>;
  writeAnnotation: (level: "error" | "notice", title: string, value: string) => Promise<void>;
  /** The action's cancel state file: the created run is recorded there for the final step, and cleared when it ends. */
  cancelStateFile?: string;
  /** Whether the job is being stopped (SIGINT or SIGTERM); the wait between polls ends early then. */
  stopped: () => boolean;
}

const requestCategory = (status: number | undefined): FailureMetadata["failureCategory"] => {
  if (status === 401) return "authentication";
  if (status === 403 || status === 404) return "authorization";
  if (status === 409) return "conflict";
  if (status === 400 || status === 422) return "validation";
  if (status !== undefined && status >= 500) return "dependency";
  return "transport";
};

// The client's own texts for an answer it doesn't recognize: a code alongside one of these isn't one it knows.
const UNRECOGNIZED = [/^GitHub Actions identity was refused by the platform$/u, /^run is unavailable to this workflow$/u,
  /^platform request failed \(HTTP \d+\)$/u];

/**
 * A platform refusal code worth reporting: one the vendored client recognized (it gave that code's fixed text) and
 * shaped like the platform's codes (lower-case words joined by underscores). Anything else, such as a value echoing
 * the bearer or the prompt, is omitted.
 */
function recognizedCode(error: PlatformRequestError): string | undefined {
  if (error.code === undefined || !/^[a-z]+(?:_[a-z]+)*$/u.test(error.code)) return undefined;
  return UNRECOGNIZED.some((pattern) => pattern.test(error.message)) ? undefined : error.code;
}

function failure(metadata: Omit<FailureMetadata, "version">): StewardRunFailure {
  return new StewardRunFailure({ version: FAILURE_METADATA_VERSION, ...metadata });
}

/**
 * Runs the mapped AgentCore agent for this Task. Outputs keep their Steward meaning: task-uid is the AgentCore run,
 * status its terminal state, and the run's result is written to the mapped result-output path. Declared outputs the
 * run can't produce are refused before any run is created.
 */
export async function runOnAgentCore(
  config: WorkflowConfig, workspace: string, run: AgentCoreRun, dependencies: AgentCoreDependencies,
): Promise<void> {
  try {
    // Declared outputs besides the result-output come back in the run's output bundle, with the inputs sent as files.
    const outputRoots = parseWorkspacePaths(config.outputPaths).filter((path) => path !== run.resultOutput);
    const prompt = await workspaceFile(workspace, run.promptFile, `prompt-file ${JSON.stringify(run.promptFile)}`);
    if (!prompt?.trim()) throw new BackendConfigurationError(`prompt-file ${JSON.stringify(run.promptFile)} is empty`);
    const inputs = parseWorkspacePaths(config.inputPaths);
    const files = outputRoots.length ? await runFiles(workspace, inputs, outputRoots, run) : undefined;
    const oidc = (() => {
      try {
        return oidcConfiguration(dependencies.environment);
      } catch (error) {
        throw new BackendConfigurationError((error as Error).message);
      }
    })();
    let created = false;
    let runId: string | undefined;
    const platformConfig = { platform: run.platform, oidcUrl: oidc.url, oidcRequestToken: oidc.requestToken };
    let view;
    try {
      view = await runOnPlatform(platformConfig, {
        agent: run.agent,
        role: run.role,
        // Without files the runtime works on the repository's own checkout and the declared inputs are named here;
        // with files it says itself where the input files are and which outputs it collects.
        prompt: files ? withRuntimeLocations(prompt) : !inputs.length ? prompt
          : `${prompt.trimEnd()}\n\nInput paths in the repository:\n${inputs.map((path) => `- ${path}`).join("\n")}\n`,
        ...(files === undefined ? {} : { files }),
        key: dependencies.idempotencyKey,
        ...(run.deliver === undefined ? {} : { deliver: run.deliver }),
        ...(run.timeoutSeconds === undefined ? {} : { timeoutSeconds: run.timeoutSeconds }),
        ...(run.budgetUsd === undefined ? {} : { budgetUsd: run.budgetUsd }),
      }, {
        fetch: dependencies.fetch,
        now: dependencies.now,
        wait: dependencies.wait,
        onCreated: async ({ id, runUrl }) => {
          created = true;
          runId = id;
          if (dependencies.cancelStateFile !== undefined) {
            await writeFile(dependencies.cancelStateFile, `${RECORD_PREFIX}${id}\n`, { encoding: "utf8", flag: "wx" })
              .catch(() => dependencies.writeAnnotation("notice", "AgentCore run cancel unavailable",
                "The run could not be recorded for cancellation if this job is stopped."));
          }
          await dependencies.setOutput("task-uid", id);
          await dependencies.setOutput("runtime-uid", "");
          await dependencies.writeAnnotation("notice", "AgentCore run", runUrl);
        },
      });
    } catch (error) {
      // A stopped job cancels its run here; the action's final step retries from the record if this fails.
      if (dependencies.stopped() && runId !== undefined) {
        await cancelRecordedRun(platformConfig, runId, dependencies);
        await dependencies.setOutput("status", "cancelled");
        throw failure({ phase: "cancelled", failureCategory: "cancelled", cleanupCategory: "not-required" });
      }
      const stage = created ? "poll" : "submit";
      if (error instanceof PlatformRequestError) {
        const code = recognizedCode(error);
        // The client's text is fixed (its own message for a recognized code, or a generic one), never the platform's.
        throw failure({
          phase: "unavailable", failureCategory: requestCategory(error.httpStatus), cleanupCategory: "not-required",
          requestStage: stage, ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }),
          ...(code === undefined ? {} : { errorCode: code }), failureReason: error.message,
        });
      }
      // Only fixed text: a transport error's or an invalid answer's own message isn't shown.
      const deadline = /deadline/u.test((error as Error).message);
      throw failure({
        phase: "unavailable", failureCategory: deadline ? "timeout" : "transport", cleanupCategory: "not-required",
        requestStage: stage, failureReason: deadline ? "The AgentCore run didn't finish by its deadline."
          : "The AgentCore platform couldn't be reached or answered unexpectedly.",
      });
    }
    if (dependencies.cancelStateFile !== undefined) await rm(dependencies.cancelStateFile, { force: true }).catch(() => undefined);
    await dependencies.setOutput("status", view.status);
    // Output is written for every terminal run, a failed one too: it's what the pipeline needs to see what happened.
    if (files) await writeRunOutput(view, files.outputRoots, workspace, dependencies);
    if (view.status !== "succeeded") {
      // Fixed text only: the run's own reason can carry anything the run produced. Its details are on the run's page.
      await dependencies.writeAnnotation("error", "AgentCore run did not succeed", view.status === "cancelled"
        ? "The AgentCore run was cancelled. Its page has the details." : "The AgentCore run failed. Its page has the details.");
      throw failure({
        phase: view.status === "cancelled" ? "cancelled" : "failed",
        failureCategory: view.status === "cancelled" ? "cancelled" : "execution", cleanupCategory: "not-required",
      });
    }
    if (run.resultOutput !== undefined) {
      await writeWorkspaceFile(Readable.from([view.result ?? ""]), workspace, run.resultOutput);
    }
  } catch (error) {
    if (error instanceof BackendConfigurationError) {
      await dependencies.writeAnnotation("error", "steward-run AgentCore configuration", error.message);
      throw failure({ phase: "unavailable", failureCategory: "configuration", cleanupCategory: "not-required" });
    }
    throw error;
  }
}

/**
 * The one line a file run's prompt starts with: a Task written for Steward names Steward's input and output
 * locations, in its prompt and in the input files it reads, and on AgentCore those are the runtime's.
 */
export const STEWARD_LOCATIONS_LINE = "In this run, `/sandbox/steward-input` is `../inputs` and `$STEWARD_OUTPUT_DIR` is the "
  + "current directory, wherever the prompt or the input files name them.";

/**
 * A file run's prompt with Steward's locations replaced by the AgentCore runtime's. Steward extracts the inputs to
 * /sandbox/steward-input and collects ./out as $STEWARD_OUTPUT_DIR/out; the runtime puts the inputs read-only at
 * ../inputs beside the checkout it runs in, and collects ./out from that checkout. Only these exact names change: a
 * longer name, or a file name such as steward-input.tar, is left as written.
 */
function withRuntimeLocations(prompt: string): string {
  const mapped = prompt
    .replace(/\/sandbox\/steward-input(?![\w-]|\.\w)/gu, "../inputs")
    .replace(/\$\{STEWARD_OUTPUT_DIR\}|\$STEWARD_OUTPUT_DIR(?!\w)/gu, ".");
  return `${STEWARD_LOCATIONS_LINE}\n\n${mapped}`;
}

function overlapping(roots: readonly string[]): boolean {
  return roots.some((root, index) => roots.some((other, otherIndex) =>
    index !== otherIndex && (root === other || root.startsWith(`${other}/`))));
}

/** The run's file bundle: the declared inputs packed for the platform, checked here with the platform's own reader. */
async function runFiles(
  workspace: string, inputs: string[], outputRoots: string[], run: AgentCoreRun,
): Promise<PlatformRunFiles> {
  if (run.deliver !== undefined) {
    throw new BackendConfigurationError(`declared outputs come back as files, which can't be combined with deliver ${
      JSON.stringify(run.deliver)}; declare only the result-output, or drop deliver`);
  }
  if (overlapping(inputs) || overlapping(outputRoots)) {
    throw new BackendConfigurationError("declared input paths, and declared output paths, must not contain one another");
  }
  let archive: Uint8Array;
  try {
    archive = new Uint8Array(await buffer(await createInputArchive(workspace, inputs)));
  } catch {
    throw new BackendConfigurationError("declared inputs must be regular files or directories inside the workspace");
  }
  try {
    parseRunOutputArchive(archive, inputs, archive.byteLength);
  } catch {
    throw new BackendConfigurationError(
      "declared inputs can't be sent to AgentCore: each path segment must be at most 100 bytes and each path at most 255");
  }
  return { inputRoots: inputs, outputRoots, archive };
}

/**
 * Writes the run's output bundle into the declared outputs. The bundle is untrusted (the agent can upload its own), so
 * the platform client's strict reader checks all of it before anything is written, and each entry then goes through
 * the same safe writer the Steward backend uses (no links followed, no directory replaced).
 */
async function writeRunOutput(
  view: Awaited<ReturnType<typeof runOnPlatform>>, outputRoots: readonly string[], workspace: string,
  dependencies: Pick<AgentCoreDependencies, "writeAnnotation">,
): Promise<void> {
  const refuse = async (title: string, text: string): Promise<never> => {
    await dependencies.writeAnnotation("error", title, text);
    throw failure({ phase: "failed", failureCategory: "input-output", cleanupCategory: "not-required" });
  };
  if (!view.output) {
    if (view.status === "succeeded") {
      await refuse("AgentCore output files missing", "The AgentCore run finished without its declared output files.");
    }
    return;
  }
  let entries: ReturnType<typeof parseRunOutputArchive>;
  try {
    entries = parseRunOutputArchive(view.output.archive, outputRoots, view.output.archive.byteLength);
  } catch {
    return refuse("AgentCore output files refused",
      "The AgentCore run's output files were not written because they are unsafe.");
  }
  try {
    for (const entry of entries) {
      if (entry.type === "directory") await writeWorkspaceDirectory(workspace, entry.path);
      else await writeWorkspaceFile(Readable.from([Buffer.from(entry.body ?? new Uint8Array())]), workspace, entry.path,
        entry.mode);
    }
  } catch {
    await refuse("AgentCore output files refused",
      "The AgentCore run's output files were not written because they are unsafe.");
  }
}

/** Cancels a run this job created; on success its record is removed. Never throws: the run's own outcome stands. */
async function cancelRecordedRun(
  config: { platform: URL; oidcUrl: URL; oidcRequestToken: string },
  runId: string,
  dependencies: Pick<AgentCoreDependencies, "fetch" | "cancelStateFile" | "writeAnnotation">,
): Promise<boolean> {
  try {
    await cancelPlatformRun(config, runId, { fetch: dependencies.fetch });
    if (dependencies.cancelStateFile !== undefined) await rm(dependencies.cancelStateFile, { force: true }).catch(() => undefined);
    await dependencies.writeAnnotation("notice", "AgentCore run cancelled", `Cancelled AgentCore run ${runId}.`);
    return true;
  } catch {
    await dependencies.writeAnnotation("notice", "AgentCore run cancel failed",
      `The AgentCore run ${runId} could not be cancelled; it ends at its deadline.`);
    return false;
  }
}

/** Whether the cancel state file's record is an AgentCore run's, and which. */
export function recordedAgentCoreRun(recorded: string): string | undefined {
  const value = recorded.endsWith("\n") ? recorded.slice(0, -1) : recorded;
  if (!value.startsWith(RECORD_PREFIX)) return undefined;
  const runId = value.slice(RECORD_PREFIX.length);
  return RUN_ID.test(runId) ? runId : undefined;
}

/**
 * The action's final step for an AgentCore run: cancels the run this job recorded (the job was stopped before the run
 * ended), with the repository's own configuration for the platform. Never fails the step.
 */
export async function cancelRecordedAgentCoreRun(
  runId: string, config: WorkflowConfig, workspace: string,
  dependencies: Pick<AgentCoreDependencies, "environment" | "fetch" | "cancelStateFile" | "writeAnnotation">,
): Promise<void> {
  let run: AgentCoreRun | undefined;
  let oidc: { url: URL; requestToken: string };
  try {
    run = await agentCoreRunFor(workspace, taskSource(config), dependencies.environment);
    oidc = oidcConfiguration(dependencies.environment);
  } catch {
    run = undefined;
    oidc = undefined as never;
  }
  if (!run) {
    await dependencies.writeAnnotation("notice", "AgentCore run cancel failed",
      `The AgentCore run ${runId} could not be cancelled; it ends at its deadline.`);
    return;
  }
  await cancelRecordedRun({ platform: run.platform, oidcUrl: oidc.url, oidcRequestToken: oidc.requestToken }, runId, dependencies);
}

