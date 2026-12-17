import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";

import {
  BACKEND_CONFIG_PATH, BackendConfigurationError, agentCoreRunFor, backendForTask, cancelRecordedAgentCoreRun,
  recordedAgentCoreRun, runOnAgentCore, taskSource,
} from "../src/agentcore-backend.ts";
import { readActionConfig } from "../src/config.ts";
import { StewardRunFailure, publishFailureMetadata } from "../src/failure-metadata.ts";

const PLATFORM = "https://portal.example.test";
const TOKEN_URL = "https://token.actions.example.test/oidc?request=1";
const RUN_ID = "0f1e2d3c-4b5a-8697-8a9b-0c1d2e3f4a5b";
const RUN_URL = `${PLATFORM}/conversations/${RUN_ID}`;
const ORGANIZATION_AGENTCORE = { STEWARD_RUN_ORGANIZATION_BACKEND: "agentcore" };

async function workspace(config?: unknown): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "steward-run-agentcore-"));
  await mkdir(join(root, ".hypershell"));
  await writeFile(join(root, "task.md"), "Fix the failing check.\n");
  if (config !== undefined) {
    await writeFile(join(root, BACKEND_CONFIG_PATH), typeof config === "string" ? config : JSON.stringify(config));
  }
  return root;
}

const mapped = (overrides: Record<string, unknown> = {}) => ({
  "repository-backend": "agentcore",
  "platform-url": PLATFORM,
  runs: [{ workflow: "fix-check", agent: "developer-agent", role: "developer", "prompt-file": "task.md",
    "result-output": "out/result.md", ...overrides }],
});

const source = { kind: "workflow" as const, value: "fix-check" };

test("selects each Task's backend before repository, organization and Steward defaults", () => {
  const config = {
    "task-backends": {
      workflow: { "fix-check": "agentcore", "propose-fix": "steward" },
    },
    "repository-backend": "steward",
  };
  assert.equal(backendForTask(config, ORGANIZATION_AGENTCORE, source), "agentcore", "the exact Task entry wins");
  assert.equal(backendForTask(config, ORGANIZATION_AGENTCORE,
    { kind: "workflow", value: "propose-fix" }), "steward");
  assert.equal(backendForTask(config, ORGANIZATION_AGENTCORE,
    { kind: "workflow", value: "another-task" }), "steward",
    "the repository default wins over the organization default");
  assert.equal(backendForTask({}, ORGANIZATION_AGENTCORE, source), "agentcore");
  assert.equal(backendForTask({}, {}, source), "steward");

  const flipped = {
    ...config,
    "task-backends": {
      workflow: { "fix-check": "steward", "propose-fix": "steward" },
    },
  };
  assert.equal(backendForTask(flipped, ORGANIZATION_AGENTCORE, source), "steward",
    "one Task can be flipped back independently");
  assert.equal(backendForTask(flipped, ORGANIZATION_AGENTCORE,
    { kind: "workflow", value: "propose-fix" }), "steward");
});

test("refuses malformed or invalid selected backend settings with a plain reason", () => {
  const refused = (config: Record<string, unknown>, environment: NodeJS.ProcessEnv, reason: RegExp) => {
    assert.throws(() => backendForTask(config, environment, source),
      (error: unknown) => error instanceof BackendConfigurationError && reason.test(error.message));
  };
  refused({ "task-backends": { extra: {} } }, {}, /task-backends has unknown keys: extra/u);
  refused({ "task-backends": { workflow: { "fix-check": "" } } }, {},
    /selected Task backend must be "agentcore" or "steward"/u);
  refused({
    "task-backends": { workflow: { "fix-check": "agentcore" } },
    "repository-backend": "other",
  }, {},
    /repository-backend must be "agentcore" or "steward"/u);
  refused({ "task-backends": { workflow: { "fix-check": "agentcore" } } },
    { STEWARD_RUN_ORGANIZATION_BACKEND: "other" },
    /STEWARD_RUN_ORGANIZATION_BACKEND must be "agentcore" or "steward"/u);
});

function platform(responses: Response[]) {
  const requests: Array<{ url: string; body?: string; audience?: string | null }> = [];
  const fetch: typeof globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith(TOKEN_URL)) {
      requests.push({ url, audience: new URL(url).searchParams.get("audience") });
      return new Response(JSON.stringify({ value: "oidc-secret-token" }), { status: 200 });
    }
    requests.push({ url, ...(typeof init?.body === "string" ? { body: init.body } : {}) });
    const response = responses.shift();
    if (!response) throw new Error(`unexpected request ${url}`);
    return response;
  };
  return { fetch, requests };
}

const created = () => new Response(JSON.stringify({
  id: RUN_ID, status: "queued", deadline: 2_000_000_000, run_url: RUN_URL, poll_url: `${PLATFORM}/api/actions/runs/${RUN_ID}`,
}), { status: 202 });
const finished = (status: string, extra: Record<string, unknown> = {}) => new Response(JSON.stringify({
  id: RUN_ID, status, deadline: 2_000_000_000, run_url: RUN_URL, ...extra,
}), { status: 200 });

function dependencies(fetch: typeof globalThis.fetch) {
  const outputs: Record<string, string> = {};
  const annotations: string[] = [];
  return {
    outputs,
    annotations,
    value: {
      environment: {
        ACTIONS_ID_TOKEN_REQUEST_URL: TOKEN_URL,
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-secret",
      },
      fetch,
      now: () => 0,
      wait: async () => undefined,
      idempotencyKey: "job-1:fix-check",
      setOutput: async (name: string, value: string) => { outputs[name] = value; },
      writeAnnotation: async (level: string, title: string, value: string) => { annotations.push(`${level} ${title}: ${value}`); },
      stopped: () => false,
    },
  };
}

const workflowConfig = (outputs = "out/result.md") => ({
  workflow: "fix-check", inputPaths: "src/a.ts\nsrc/b.ts", outputPaths: outputs, apiUrl: "https://steward.example.test",
});

test("the Steward default does not require or read an AgentCore mapping file", async () => {
  assert.equal(await agentCoreRunFor(await workspace(), source, {}), undefined);
  assert.equal(await agentCoreRunFor(await workspace({
    "repository-backend": "steward",
    runs: "AgentCore mapping data is ignored for a Steward Task",
  }), source, ORGANIZATION_AGENTCORE), undefined);
});

test("an AgentCore selection without a mapping file is refused plainly", async () => {
  await assert.rejects(agentCoreRunFor(await workspace(), source, ORGANIZATION_AGENTCORE),
    (error: unknown) => error instanceof BackendConfigurationError
      && /\.hypershell\/steward-run\.json must be a readable regular file/u.test(error.message));
});

test("an invalid or incomplete configuration is refused with a plain reason", async () => {
  const refused = async (config: unknown, reason: RegExp) => {
    await assert.rejects(agentCoreRunFor(await workspace(config), source, {}),
      (error: unknown) => error instanceof BackendConfigurationError && reason.test(error.message));
  };
  await refused("{not json", /is not valid JSON/u);
  await refused({ backend: "agentcore" }, /unknown keys: backend/u);
  await refused({ ...mapped(), extra: true }, /unknown keys: extra/u);
  await refused({ ...mapped(), "platform-url": "http://portal.example.test" }, /platform-url must be an HTTPS origin/u);
  await refused({ ...mapped(), runs: [] }, /runs must list at least one run/u);
  await refused(mapped({ role: "" }), /role must be a non-empty string/u);
  await refused(mapped({ workflow: undefined, "package-path": "p.json", "invocation-path": "i.json" }), /exactly one of/u);
  await refused(mapped({ workflow: "another" }), /maps no run for workflow "fix-check"/u);
});

test("the configuration must be a regular file in the workspace, never a link", async () => {
  const root = await workspace();
  const elsewhere = await mkdtemp(join(tmpdir(), "steward-run-elsewhere-"));
  await writeFile(join(elsewhere, "steward-run.json"), JSON.stringify(mapped()));
  await symlink(join(elsewhere, "steward-run.json"), join(root, BACKEND_CONFIG_PATH));
  await assert.rejects(agentCoreRunFor(root, source, {}), BackendConfigurationError);
});

test("runs the mapped agent with the platform origin as the OIDC audience and writes the result output", async () => {
  const root = await workspace(mapped());
  const run = await agentCoreRunFor(root, source, {});
  assert.ok(run);
  const { fetch, requests } = platform([created(), finished("succeeded", { result: "All checks pass." })]);
  const deps = dependencies(fetch);
  await runOnAgentCore(workflowConfig(), root, run, deps.value);
  assert.deepEqual(requests.filter(({ audience }) => audience !== undefined).map(({ audience }) => audience), [PLATFORM, PLATFORM]);
  const body = JSON.parse(requests.find(({ body: sent }) => sent)!.body!) as Record<string, string>;
  assert.equal(body.agent, "developer-agent");
  assert.equal(body.role, "developer");
  assert.equal(body.key, "job-1:fix-check");
  // The declared inputs are named in the prompt; the runtime has the repository's checkout.
  assert.match(body.prompt!, /^Fix the failing check\.\n\nInput paths in the repository:\n- src\/a\.ts\n- src\/b\.ts\n$/u);
  assert.deepEqual(deps.outputs, { "task-uid": RUN_ID, "runtime-uid": "", status: "succeeded" });
  assert.equal(await readFile(join(root, "out/result.md"), "utf8"), "All checks pass.");
  // No token reaches the log.
  assert.doesNotMatch(deps.annotations.join("\n"), /secret/u);
  assert.deepEqual(deps.annotations, [`notice AgentCore run: ${RUN_URL}`]);
});

test("a declared output the run can't produce is refused before any run is created", async () => {
  const root = await workspace(mapped());
  const run = await agentCoreRunFor(root, source, {});
  const { fetch, requests } = platform([]);
  const deps = dependencies(fetch);
  await assert.rejects(runOnAgentCore(workflowConfig("out/result.md\nout/report.json"), root, run!, deps.value),
    (error: unknown) => error instanceof StewardRunFailure && error.metadata.failureCategory === "configuration");
  assert.equal(requests.length, 0);
  assert.match(deps.annotations[0]!, /declared outputs it can't produce: out\/report\.json/u);
});

// Refusal: a repository whose role App isn't installed is refused by AgentCore; the failure carries its code.
test("a repository the platform doesn't enroll is refused with the platform's code and status", async () => {
  const root = await workspace(mapped());
  const run = await agentCoreRunFor(root, source, {});
  const { fetch } = platform([new Response(JSON.stringify({ code: "repository_not_enrolled" }), { status: 403 })]);
  const deps = dependencies(fetch);
  await assert.rejects(runOnAgentCore(workflowConfig(), root, run!, deps.value), (error: unknown) => {
    assert.ok(error instanceof StewardRunFailure);
    assert.equal(error.metadata.failureCategory, "authorization");
    assert.equal(error.metadata.requestStage, "submit");
    assert.equal(error.metadata.httpStatus, 403);
    assert.equal(error.metadata.errorCode, "repository_not_enrolled");
    return true;
  });
  assert.deepEqual(deps.outputs, {});
});

test("a run that doesn't succeed fails the Task with its status and reason", async () => {
  const root = await workspace(mapped());
  const run = await agentCoreRunFor(root, source, {});
  const { fetch } = platform([created(), finished("failed", { reason: "The agent stopped." })]);
  const deps = dependencies(fetch);
  await assert.rejects(runOnAgentCore(workflowConfig(), root, run!, deps.value),
    (error: unknown) => error instanceof StewardRunFailure && error.metadata.phase === "failed");
  assert.equal(deps.outputs.status, "failed");
  // Fixed text only, never the run's own reason.
  assert.ok(deps.annotations.includes("error AgentCore run did not succeed: The AgentCore run failed. Its page has the details."));
  assert.doesNotMatch(deps.annotations.join("\n"), /The agent stopped/u);
});

// The same pipeline YAML on both backends: the customer pipeline's steward-run inputs, mapped to the action's
// environment exactly as action.yml maps them, configure a Task that the repository file then sends to AgentCore.
test("the customer pipeline's unchanged inputs run on AgentCore when its Task setting selects it", async () => {
  const pipeline = parse(await readFile(new URL("../.github/workflows/steward-task-customer.yml", import.meta.url), "utf8"));
  const action = parse(await readFile(new URL("../action.yml", import.meta.url), "utf8"));
  const step = Object.values(pipeline.jobs as Record<string, { steps: Array<{ id?: string; with?: Record<string, string> }> }>)
    .flatMap(({ steps }) => steps).find((candidate) => candidate.id === "task")!;
  const environmentMap = (action.runs.steps as Array<{ id?: string; env?: Record<string, string> }>)
    .find((candidate) => candidate.id === "steward-run")!.env!;
  const sample: Record<string, string> = {
    workflow: "fix-check", inputs: "src/a.ts", outputs: "out/result.md", "steward-api-url": "https://steward.example.test",
  };
  const environment: NodeJS.ProcessEnv = {};
  for (const [name, expression] of Object.entries(environmentMap)) {
    const input = /^\$\{\{ inputs\.([a-z-]+) \}\}$/u.exec(expression)?.[1];
    if (input && step.with && input in step.with) environment[name] = sample[input] ?? "";
  }
  assert.ok(step.with && "workflow" in step.with, "the customer pipeline passes a workflow");
  const config = readActionConfig({ ...environment, STEWARD_RUN_WORKFLOW: "fix-check", STEWARD_RUN_INPUTS: "src/a.ts",
    STEWARD_RUN_OUTPUTS: "out/result.md", STEWARD_RUN_API_URL: "https://steward.example.test" });
  const root = await workspace(mapped());
  const run = await agentCoreRunFor(root, taskSource(config), {});
  assert.ok(run, "the Task variable selects AgentCore and the repository file supplies its mapping");
  const { fetch } = platform([created(), finished("succeeded", { result: "done" })]);
  await runOnAgentCore(config, root, run, dependencies(fetch).value);
  assert.equal(await readFile(join(root, "out/result.md"), "utf8"), "done");
  // Without the file, the same configuration takes the Steward path.
  assert.equal(await agentCoreRunFor(await workspace(), taskSource(config), {}), undefined);
});

// Review of d48908e9: nothing the platform sends back (a code, a reason) carries the bearer or the prompt into the
// job's log. Checked through the action's own failure publication.
async function published(error: unknown): Promise<string> {
  assert.ok(error instanceof StewardRunFailure);
  const written: string[] = [];
  await publishFailureMetadata(error.metadata, {
    writeAnnotation: async (value, title) => { written.push(`${title ?? ""} ${value}`); },
    writeStepSummary: async (value) => { written.push(value); },
  });
  return written.join("\n");
}

test("a platform code or reason that echoes the bearer or the prompt never reaches the log", async () => {
  const root = await workspace(mapped());
  const run = await agentCoreRunFor(root, source, {});
  const echoes = [
    new Response(JSON.stringify({ code: "oidc-secret-token" }), { status: 403 }),
    new Response(JSON.stringify({ code: "fix_the_failing_check" }), { status: 403 }),
  ];
  for (const echo of echoes) {
    const { fetch } = platform([echo]);
    const deps = dependencies(fetch);
    const error = await runOnAgentCore(workflowConfig(), root, run!, deps.value).catch((caught: unknown) => caught);
    assert.ok(error instanceof StewardRunFailure);
    assert.equal(error.metadata.errorCode, undefined);
    const log = `${await published(error)}\n${deps.annotations.join("\n")}`;
    assert.doesNotMatch(log, /oidc-secret-token|request-secret|fix_the_failing_check|Fix the failing check/u);
  }
  const { fetch } = platform([created(), finished("failed", { reason: "oidc-secret-token Fix the failing check." })]);
  const deps = dependencies(fetch);
  const error = await runOnAgentCore(workflowConfig(), root, run!, deps.value).catch((caught: unknown) => caught);
  const log = `${await published(error)}\n${deps.annotations.join("\n")}`;
  assert.doesNotMatch(log, /oidc-secret-token|Fix the failing check/u);
});

test("an agent name of any length reaches the platform, which reports its own limit", async () => {
  const agent = "a".repeat(120);
  const root = await workspace(mapped({ agent }));
  const run = await agentCoreRunFor(root, source, {});
  assert.equal(run?.agent, agent);
  const { fetch, requests } = platform([new Response(JSON.stringify({ code: "invalid_request" }), { status: 400 })]);
  const error = await runOnAgentCore(workflowConfig(), root, run!, dependencies(fetch).value).catch((caught: unknown) => caught);
  assert.equal((JSON.parse(requests.find(({ body }) => body)!.body!) as { agent: string }).agent, agent);
  assert.ok(error instanceof StewardRunFailure);
  assert.equal(error.metadata.errorCode, "invalid_request");
  assert.equal(error.metadata.httpStatus, 400);
});

// Review of d48908e9: the AgentCore path takes part in the action's cancellation contract.
const exists = (path: string) => access(path).then(() => true, () => false);

test("records the created run for the final step and clears the record when the run ends", async () => {
  const root = await workspace(mapped());
  const run = await agentCoreRunFor(root, source, {});
  const stateFile = join(root, "cancel-state");
  let recordedDuringRun = "";
  const { fetch } = platform([created(), finished("succeeded", { result: "done" })]);
  const deps = dependencies(async (input, init) => {
    if (String(input).endsWith(`/api/actions/runs/${RUN_ID}`)) recordedDuringRun = await readFile(stateFile, "utf8");
    return fetch(input, init);
  });
  await runOnAgentCore(workflowConfig(), root, run!, { ...deps.value, cancelStateFile: stateFile });
  assert.equal(recordedDuringRun, `agentcore:${RUN_ID}\n`);
  assert.equal(await exists(stateFile), false);
});

test("a stopped job cancels its run at once and reports it cancelled", async () => {
  const root = await workspace(mapped());
  const run = await agentCoreRunFor(root, source, {});
  const stateFile = join(root, "cancel-state");
  let stopped = false;
  const { fetch, requests } = platform([created(), finished("running"),
    finished("failed", { reason: "stopped_by_person" })]);
  const deps = dependencies(fetch);
  const error = await runOnAgentCore(workflowConfig(), root, run!, {
    ...deps.value, cancelStateFile: stateFile, stopped: () => stopped,
    // The job is stopped while the run is polled: the wait ends at once.
    wait: async () => { stopped = true; throw new Error("stopped"); },
  }).catch((caught: unknown) => caught);
  assert.ok(error instanceof StewardRunFailure);
  assert.equal(error.metadata.phase, "cancelled");
  assert.equal(deps.outputs.status, "cancelled");
  const cancel = requests.filter(({ url }) => url === `${PLATFORM}/api/actions/runs/${RUN_ID}`);
  assert.ok(cancel.length >= 1, "the run is cancelled on its own URL");
  assert.equal(await exists(stateFile), false);
  assert.ok(deps.annotations.some((line) => line.includes(`Cancelled AgentCore run ${RUN_ID}`)));
});

test("the final step uses the organization runner default for a recorded AgentCore run", async () => {
  assert.equal(recordedAgentCoreRun(`agentcore:${RUN_ID}\n`), RUN_ID);
  assert.equal(recordedAgentCoreRun("11111111-2222-4333-8444-555555555555\n"), undefined);
  assert.equal(recordedAgentCoreRun("agentcore:../other\n"), undefined);
  const config: Record<string, unknown> = mapped();
  delete config["repository-backend"];
  const root = await workspace(config);
  const stateFile = join(root, "cancel-state");
  await writeFile(stateFile, `agentcore:${RUN_ID}\n`);
  const methods: string[] = [];
  const { fetch } = platform([finished("failed", { reason: "stopped_by_person" })]);
  const deps = dependencies(async (input, init) => {
    if (String(input).includes("/api/actions/runs/")) methods.push(`${init?.method} ${String(input)}`);
    return fetch(input, init);
  });
  await cancelRecordedAgentCoreRun(RUN_ID, workflowConfig() as Parameters<typeof cancelRecordedAgentCoreRun>[1], root,
    {
      ...deps.value,
      environment: { ...deps.value.environment, ...ORGANIZATION_AGENTCORE },
      cancelStateFile: stateFile,
    });
  assert.deepEqual(methods, [`DELETE ${PLATFORM}/api/actions/runs/${RUN_ID}`]);
  assert.equal(await exists(stateFile), false);
  const main = await readFile(new URL("../src/main.ts", import.meta.url), "utf8");
  assert.match(main, /recordedAgentCoreRun\(recorded\)[\s\S]*cancelRecordedAgentCoreRun\(/u);
});

