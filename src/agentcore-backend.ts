// The AgentCore backend: a repository opts in with .hypershell/steward-run.json, which maps each Task source the
// pipeline already passes (workflow, invocation-path or package-path) to an AgentCore agent and role. Without the file,
// or with "backend": "steward", nothing here runs and the Steward path is unchanged. The pipeline YAML, the action's
// inputs and its outputs stay the same; the AgentCore Actions run client is vendored unchanged (src/vendor/).
import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { Readable } from "node:stream";

import { parseWorkspacePaths, writeWorkspaceFile } from "./archive.js";
import type { WorkflowConfig } from "./config.js";
import { StewardRunFailure, type FailureMetadata, FAILURE_METADATA_VERSION } from "./failure-metadata.js";
import {
  PlatformRequestError, oidcConfiguration, platformOrigin, runOnPlatform,
} from "./vendor/agentcore-actions-run-client.js";

export const BACKEND_CONFIG_PATH = ".hypershell/steward-run.json";

const SOURCE_KEYS = ["workflow", "invocation-path", "package-path"] as const;
type SourceKey = (typeof SOURCE_KEYS)[number];
const RUN_KEYS = new Set<string>([
  ...SOURCE_KEYS, "agent", "role", "prompt-file", "deliver", "result-output", "timeout-seconds", "budget-usd",
]);

export interface TaskSource { kind: SourceKey; value: string }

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
  const agent = text(value.agent, "agent", where);
  if (Buffer.byteLength(agent, "utf8") > 80) throw new BackendConfigurationError(`${where}: agent must be at most 80 UTF-8 bytes`);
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
 * The AgentCore run this Task source maps to, or undefined for the Steward path: no configuration file, or one whose
 * backend is "steward". A file that selects AgentCore but is invalid, or maps no run for this source, is refused.
 */
export async function agentCoreRunFor(workspace: string, source: TaskSource): Promise<AgentCoreRun | undefined> {
  const raw = await workspaceFile(workspace, BACKEND_CONFIG_PATH, BACKEND_CONFIG_PATH, true);
  if (raw === undefined) return undefined;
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
  const unknown = Object.keys(config).filter((key) => !["backend", "platform-url", "runs"].includes(key));
  if (unknown.length) throw new BackendConfigurationError(`${BACKEND_CONFIG_PATH} has unknown keys: ${unknown.join(", ")}`);
  if (config.backend === "steward") return undefined;
  if (config.backend !== "agentcore") {
    throw new BackendConfigurationError(`${BACKEND_CONFIG_PATH}: backend must be "agentcore" or "steward"`);
  }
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
}

const requestCategory = (status: number | undefined): FailureMetadata["failureCategory"] => {
  if (status === 401) return "authentication";
  if (status === 403 || status === 404) return "authorization";
  if (status === 409) return "conflict";
  if (status === 400 || status === 422) return "validation";
  if (status !== undefined && status >= 500) return "dependency";
  return "transport";
};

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
    const declaredOutputs = parseWorkspacePaths(config.outputPaths);
    const unproduced = declaredOutputs.filter((path) => path !== run.resultOutput);
    if (unproduced.length) {
      throw new BackendConfigurationError(`AgentCore writes only the result-output ${run.resultOutput === undefined
        ? "(none is mapped)" : JSON.stringify(run.resultOutput)}; declared outputs it can't produce: ${unproduced.join(", ")}`);
    }
    const prompt = await workspaceFile(workspace, run.promptFile, `prompt-file ${JSON.stringify(run.promptFile)}`);
    if (!prompt?.trim()) throw new BackendConfigurationError(`prompt-file ${JSON.stringify(run.promptFile)} is empty`);
    const inputs = parseWorkspacePaths(config.inputPaths);
    const oidc = (() => {
      try {
        return oidcConfiguration(dependencies.environment);
      } catch (error) {
        throw new BackendConfigurationError((error as Error).message);
      }
    })();
    let created = false;
    let view;
    try {
      view = await runOnPlatform({ platform: run.platform, oidcUrl: oidc.url, oidcRequestToken: oidc.requestToken }, {
        agent: run.agent,
        role: run.role,
        // The runtime works on the repository's own checkout; the Task's declared inputs are named, not uploaded.
        prompt: inputs.length ? `${prompt.trimEnd()}\n\nInput paths in the repository:\n${inputs.map((path) => `- ${path}`).join("\n")}\n` : prompt,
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
          await dependencies.setOutput("task-uid", id);
          await dependencies.setOutput("runtime-uid", "");
          await dependencies.writeAnnotation("notice", "AgentCore run", runUrl);
        },
      });
    } catch (error) {
      const stage = created ? "poll" : "submit";
      if (error instanceof PlatformRequestError) {
        throw failure({
          phase: "unavailable", failureCategory: requestCategory(error.httpStatus), cleanupCategory: "not-required",
          requestStage: stage, ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }),
          ...(error.code === undefined ? {} : { errorCode: error.code }), failureReason: error.message,
        });
      }
      // The client's own refusals (an invalid response, the deadline) and transport errors name no secret.
      throw failure({
        phase: "unavailable", failureCategory: /deadline/u.test((error as Error).message) ? "timeout" : "transport",
        cleanupCategory: "not-required", requestStage: stage, failureReason: (error as Error).message,
      });
    }
    await dependencies.setOutput("status", view.status);
    if (view.status !== "succeeded") {
      if (view.reason) await dependencies.writeAnnotation("error", "AgentCore run did not succeed", view.reason);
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
