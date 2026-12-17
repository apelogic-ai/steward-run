import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";

import {
  BACKEND_CONFIG_PATH, BackendConfigurationError, STEWARD_LOCATIONS_LINE, agentCoreRunFor, backendForTask, cancelRecordedAgentCoreRun,
  recordedAgentCoreRun, runOnAgentCore, taskSource,
} from "../src/agentcore-backend.ts";
import { readActionConfig } from "../src/config.ts";
import { StewardRunFailure, publishFailureMetadata } from "../src/failure-metadata.ts";

const exists = (path: string) => access(path).then(() => true, () => false);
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

// Declared outputs besides the result-output come back in the run's output bundle. The bundle is untrusted (the
// agent can upload its own), so the vendored client's strict reader checks it before anything is written.
function octal(value: number, width: number): Buffer {
  return Buffer.from(value.toString(8).padStart(width - 1, "0") + "\0", "ascii");
}

interface TarEntry { name: string; body?: string; type?: string; link?: string; mode?: number }

function tar(entries: TarEntry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, 100, "utf8");
    octal(entry.mode ?? 0o644, 8).copy(header, 100);
    octal(0, 8).copy(header, 108);
    octal(0, 8).copy(header, 116);
    const body = Buffer.from(entry.body ?? "");
    octal(body.length, 12).copy(header, 124);
    octal(0, 12).copy(header, 136);
    header.fill(0x20, 148, 156);
    header.write(entry.type ?? "0", 156, 1, "ascii");
    if (entry.link) header.write(entry.link, 157, 100, "utf8");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    octal([...header].reduce((sum, byte) => sum + byte, 0), 8).copy(header, 148);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

const UPLOAD_URL = "https://bucket.s3.us-east-1.amazonaws.com/input?X-Amz-Signature=one";
const DOWNLOAD_URL = "https://bucket.s3.us-east-1.amazonaws.com/output?X-Amz-Signature=two";

/** A platform that takes the input bundle and returns `output` as the run's output bundle. */
function filePlatform(status: string, output?: Buffer) {
  const requests: Array<{ url: string; body?: string }> = [];
  let inputArchive: Buffer | undefined;
  const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const json = (code: number, body: unknown) => new Response(JSON.stringify(body), { status: code });
  const view = { id: RUN_ID, deadline: 2_000_000_000, run_url: RUN_URL };
  const fetch: typeof globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith(TOKEN_URL)) return json(200, { value: "oidc-secret-token" });
    requests.push({ url, ...(typeof init?.body === "string" ? { body: init.body } : {}) });
    if (url === `${PLATFORM}/api/actions/runs/input`) {
      const { bundle } = JSON.parse(String(init?.body)) as { bundle: Record<string, unknown> };
      return json(200, { bundle: { id: "ab".repeat(32), ...bundle }, upload: {
        url: UPLOAD_URL,
        headers: { "content-length": String(bundle.size_bytes),
          "x-amz-checksum-sha256": Buffer.from(String(bundle.sha256), "hex").toString("base64") },
        expires_at: 1_900_000_000,
      } });
    }
    if (url === UPLOAD_URL) {
      inputArchive = Buffer.from(init?.body as Uint8Array);
      return new Response(null, { status: 200 });
    }
    if (url === `${PLATFORM}/api/actions/runs`) {
      return json(202, { ...view, status: "queued", poll_url: `${PLATFORM}/api/actions/runs/${RUN_ID}` });
    }
    if (url === `${PLATFORM}/api/actions/runs/${RUN_ID}`) {
      return json(200, { ...view, status, ...(status === "succeeded" ? { result: "All checks pass." } : {}),
        ...(output === undefined ? {} : { output_url: `${PLATFORM}/api/actions/runs/${RUN_ID}/output`,
          output: { size_bytes: output.length, sha256: sha(output) } }) });
    }
    if (url === `${PLATFORM}/api/actions/runs/${RUN_ID}/output` && output) {
      return json(200, { download_url: DOWNLOAD_URL, size_bytes: output.length, sha256: sha(output),
        expires_at: 1_900_000_000 });
    }
    if (url === DOWNLOAD_URL && output) {
      return new Response(output, { status: 200, headers: { "content-length": String(output.length) } });
    }
    throw new Error(`unexpected request ${url}`);
  };
  return { fetch, requests, input: () => inputArchive };
}

async function fileWorkspace(): Promise<string> {
  const root = await workspace(mapped());
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src/a.ts"), "export const a = 1;\n");
  await writeFile(join(root, "src/b.ts"), "export const b = 2;\n");
  return root;
}

const fileConfig = () => workflowConfig("out/result.md\nout/report.json");

test("declared outputs besides the result-output come back through the run's output bundle", async () => {
  const root = await fileWorkspace();
  const run = await agentCoreRunFor(root, source, {});
  const { fetch, requests, input } = filePlatform("succeeded", tar([{ name: "out/report.json", body: "{\"ok\":true}" }]));
  const deps = dependencies(fetch);
  await runOnAgentCore(fileConfig(), root, run!, deps.value);

  assert.deepEqual(requests.map(({ url }) => url), [
    `${PLATFORM}/api/actions/runs/input`, UPLOAD_URL, `${PLATFORM}/api/actions/runs`,
    `${PLATFORM}/api/actions/runs/${RUN_ID}`, `${PLATFORM}/api/actions/runs/${RUN_ID}/output`, DOWNLOAD_URL,
  ]);
  const prepared = JSON.parse(requests[0]!.body!) as { bundle: { input_roots: string[]; output_roots: string[] } };
  assert.deepEqual(prepared.bundle.input_roots, ["src/a.ts", "src/b.ts"]);
  assert.deepEqual(prepared.bundle.output_roots, ["out/report.json"]);
  assert.ok(input()!.includes(Buffer.from("export const a = 1;")));
  // The runtime describes where the input files are; the prompt doesn't repeat the repository paths. It starts with the
  // line that maps Steward's locations for anything in the input files that names them.
  const body = JSON.parse(requests[2]!.body!) as { prompt: string };
  assert.equal(body.prompt, `${STEWARD_LOCATIONS_LINE}\n\nFix the failing check.\n`);
  assert.equal(await readFile(join(root, "out/report.json"), "utf8"), "{\"ok\":true}");
  assert.equal(await readFile(join(root, "out/result.md"), "utf8"), "All checks pass.");
});

// A Task's prompt names Steward's locations; on AgentCore they are the runtime's: the input files are read-only at
// ../inputs beside the checkout, and the declared outputs are collected from the checkout itself.
test("a file run's prompt gets the runtime's locations for Steward's input and output locations", async () => {
  const root = await fileWorkspace();
  await writeFile(join(root, "task.md"), [
    "Inputs: `/sandbox/steward-input/in/` (`request.json`). Read **`/sandbox/steward-input/in/skills/x/SKILL.md`**.",
    "Write all output under `$STEWARD_OUTPUT_DIR/out/` (create it first): mkdir -p \"$STEWARD_OUTPUT_DIR/out\".",
    "Then write ${STEWARD_OUTPUT_DIR}/out/report.md; the bare forms are /sandbox/steward-input and $STEWARD_OUTPUT_DIR.",
    "Unchanged: $STEWARD_OUTPUT_DIRS, ${STEWARD_OUTPUT_DIR_X}, /sandbox/steward-inputs and /sandbox/steward-input.tar.",
    "",
  ].join("\n"));
  const run = await agentCoreRunFor(root, source, {});
  const { fetch, requests } = filePlatform("succeeded", tar([{ name: "out/report.json", body: "{}" }]));
  await runOnAgentCore(fileConfig(), root, run!, dependencies(fetch).value);
  const body = JSON.parse(requests.find(({ url }) => url === `${PLATFORM}/api/actions/runs`)!.body!) as { prompt: string };
  assert.equal(body.prompt, [
    STEWARD_LOCATIONS_LINE,
    "",
    "Inputs: `../inputs/in/` (`request.json`). Read **`../inputs/in/skills/x/SKILL.md`**.",
    "Write all output under `./out/` (create it first): mkdir -p \"./out\".",
    "Then write ./out/report.md; the bare forms are ../inputs and ..",
    "Unchanged: $STEWARD_OUTPUT_DIRS, ${STEWARD_OUTPUT_DIR_X}, /sandbox/steward-inputs and /sandbox/steward-input.tar.",
    "",
  ].join("\n"));
});

test("a result-only run's prompt is sent as written, Steward locations included", async () => {
  const root = await workspace(mapped());
  await writeFile(join(root, "task.md"), "Write $STEWARD_OUTPUT_DIR/out/x from /sandbox/steward-input/in.\n");
  const run = await agentCoreRunFor(root, source, {});
  const { fetch, requests } = platform([created(), finished("succeeded", { result: "ok" })]);
  await runOnAgentCore(workflowConfig(), root, run!, dependencies(fetch).value);
  const body = JSON.parse(requests.find(({ body: sent }) => sent)!.body!) as { prompt: string };
  assert.match(body.prompt, /^Write \$STEWARD_OUTPUT_DIR\/out\/x from \/sandbox\/steward-input\/in\.\n/u);
  assert.doesNotMatch(body.prompt, /\.\.\/inputs/u);
});

test("a run with declared outputs that also asks for delivery is refused before any request", async () => {
  const root = await fileWorkspace();
  const run = await agentCoreRunFor(root, source, {});
  const { fetch, requests } = filePlatform("succeeded");
  const deps = dependencies(fetch);
  await assert.rejects(runOnAgentCore(fileConfig(), root, { ...run!, deliver: "pull-request" }, deps.value),
    (error: unknown) => error instanceof StewardRunFailure && error.metadata.failureCategory === "configuration");
  assert.equal(requests.length, 0);
  assert.match(deps.annotations[0]!, /can't be combined with deliver "pull-request"/u);
});

const hostileOutputs: Array<[string, TarEntry[]]> = [
  ["a traversal entry", [{ name: "out/../escape", body: "x" }]],
  ["an absolute path", [{ name: "/out/report.json", body: "x" }]],
  ["a symlink", [{ name: "out/report.json", type: "2", link: "../../escape" }]],
  ["a hard link", [{ name: "out/report.json", type: "1", link: "task.md" }]],
  ["a device", [{ name: "out/report.json", type: "3" }]],
  ["an entry outside the declared outputs", [{ name: "task.md", body: "overwritten" }]],
  ["a duplicate entry", [{ name: "out/report.json", body: "x" }, { name: "out/report.json", body: "y" }]],
  ["a file used as a parent", [{ name: "out/report.json", body: "x" }, { name: "out/report.json/inner", body: "y" }]],
];

for (const [label, entries] of hostileOutputs) {
  test(`an output bundle with ${label} is refused and nothing is written`, async () => {
    const root = await fileWorkspace();
    const run = await agentCoreRunFor(root, source, {});
    const { fetch } = filePlatform("succeeded", tar(entries));
    const deps = dependencies(fetch);
    await assert.rejects(runOnAgentCore(fileConfig(), root, run!, deps.value),
      (error: unknown) => error instanceof StewardRunFailure && error.metadata.failureCategory === "input-output");
    assert.equal(await exists(join(root, "out/report.json")), false);
    assert.equal(await exists(join(root, "out/result.md")), false);
    assert.equal(await exists(join(root, "..", "escape")), false);
    assert.equal(await readFile(join(root, "task.md"), "utf8"), "Fix the failing check.\n");
    assert.ok(deps.annotations.includes(
      "error AgentCore output files refused: The AgentCore run's output files were not written because they are unsafe."));
  });
}

test("a symlinked output parent in the workspace is not followed", async () => {
  const root = await fileWorkspace();
  const outside = await mkdtemp(join(tmpdir(), "steward-run-outside-"));
  await symlink(outside, join(root, "out"));
  const run = await agentCoreRunFor(root, source, {});
  const { fetch } = filePlatform("succeeded", tar([{ name: "out/report.json", body: "x" }]));
  const deps = dependencies(fetch);
  await assert.rejects(runOnAgentCore(fileConfig(), root, run!, deps.value),
    (error: unknown) => error instanceof StewardRunFailure && error.metadata.failureCategory === "input-output");
  assert.equal(await exists(join(outside, "report.json")), false);
});

test("a failed run's output files are still written, then the Task fails", async () => {
  const root = await fileWorkspace();
  const run = await agentCoreRunFor(root, source, {});
  const { fetch } = filePlatform("failed", tar([{ name: "out/report.json", body: "partial" }]));
  const deps = dependencies(fetch);
  await assert.rejects(runOnAgentCore(fileConfig(), root, run!, deps.value),
    (error: unknown) => error instanceof StewardRunFailure && error.metadata.phase === "failed");
  assert.equal(await readFile(join(root, "out/report.json"), "utf8"), "partial");
});

test("an existing declared output is replaced, as the Steward backend does", async () => {
  const root = await fileWorkspace();
  await mkdir(join(root, "out"));
  await writeFile(join(root, "out/report.json"), "old");
  const run = await agentCoreRunFor(root, source, {});
  const { fetch } = filePlatform("succeeded", tar([{ name: "out/report.json", body: "new" }]));
  await runOnAgentCore(fileConfig(), root, run!, dependencies(fetch).value);
  assert.equal(await readFile(join(root, "out/report.json"), "utf8"), "new");
});

test("a succeeded run that returns no output bundle for declared outputs fails the Task", async () => {
  const root = await fileWorkspace();
  const run = await agentCoreRunFor(root, source, {});
  const { fetch } = filePlatform("succeeded");
  const deps = dependencies(fetch);
  await assert.rejects(runOnAgentCore(fileConfig(), root, run!, deps.value),
    (error: unknown) => error instanceof StewardRunFailure && error.metadata.failureCategory === "input-output");
  assert.equal(await exists(join(root, "out/result.md")), false);
});

test("an input path the platform's bundle can't carry is refused before any request", async () => {
  const root = await fileWorkspace();
  const long = `src/${"n".repeat(120)}.ts`;
  await writeFile(join(root, long), "x");
  const run = await agentCoreRunFor(root, source, {});
  const { fetch, requests } = filePlatform("succeeded");
  const deps = dependencies(fetch);
  await assert.rejects(runOnAgentCore({ ...fileConfig(), inputPaths: long }, root, run!, deps.value),
    (error: unknown) => error instanceof StewardRunFailure && error.metadata.failureCategory === "configuration");
  assert.equal(requests.length, 0);
  assert.match(deps.annotations[0]!, /each path segment must be at most 100 bytes/u);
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

