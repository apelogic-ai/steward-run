import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parse } from "yaml";

test("the composite action exposes the versioned steward-run contract", async () => {
  const source = await readFile(new URL("../action.yml", import.meta.url), "utf8");
  const action = parse(source) as {
    inputs: Record<string, { required?: boolean; default?: string; description?: string }>;
    outputs: Record<string, unknown>;
    runs: { using: string; steps: Array<{ shell?: string; run?: string; uses?: string; with?: Record<string, unknown>; id?: string; if?: string }> };
  };

  assert.equal(action.runs.using, "composite");
  assert.deepEqual(
    Object.keys(action.inputs).sort(),
    [
      "agent-runtime",
      "bearer-token-file",
      "envelope-digest",
      "execution-log",
      "identity-exchange-url",
      "identity-exchange-audience",
      "idempotency-key",
      "invocation-path",
      "package-path",
      "inputs",
      "oidc-audience",
      "outputs",
      "runtime-binding-timeout-minutes",
      "steward-ca-certificate-file",
      "steward-api-url",
      "workflow",
    ].sort(),
  );
  for (const name of ["inputs", "outputs", "steward-api-url"]) {
    assert.equal(action.inputs[name]?.required, true, `${name} must be required`);
  }
  assert.notEqual(action.inputs.workflow?.required, true);
  assert.notEqual(action.inputs["invocation-path"]?.required, true);
  assert.notEqual(action.inputs["package-path"]?.required, true);
  assert.equal(action.inputs["execution-log"]?.default, "off");
  assert.notEqual(action.inputs["oidc-audience"]?.required, true);
  assert.notEqual(action.inputs["identity-exchange-url"]?.required, true);
  assert.notEqual(action.inputs["bearer-token-file"]?.required, true);
  assert.notEqual(action.inputs["steward-ca-certificate-file"]?.required, true);
  assert.notEqual(action.inputs["envelope-digest"]?.required, true);
  assert.equal(action.inputs["runtime-binding-timeout-minutes"]?.default, "10");
  assert.notEqual(action.inputs["idempotency-key"]?.required, true);
  assert.equal(action.inputs["idempotency-key"]?.default, "");
  assert.match(source, /STEWARD_RUN_IDEMPOTENCY_KEY:\s*\$\{\{ inputs\.idempotency-key \}\}/u);
  assert.match(source, /STEWARD_RUN_RUNTIME_BINDING_TIMEOUT_MINUTES:\s*\$\{\{ inputs\.runtime-binding-timeout-minutes \}\}/u);
  for (const name of [
    "identity-exchange-url",
    "steward-ca-certificate-file",
  ]) {
    assert.equal(action.inputs[name]?.default, "", `${name} must default to empty`);
    assert.match(action.inputs[name]?.description ?? "", /Deprecated compatibility/u);
  }
  assert.equal(action.inputs["identity-exchange-audience"]?.default, "");
  assert.notEqual(action.inputs["identity-exchange-audience"]?.required, true);
  assert.match(action.inputs["identity-exchange-audience"]?.description ?? "", /Exact GitHub OIDC audience/u);
  assert.match(action.inputs["identity-exchange-audience"]?.description ?? "", /deprecated compatibility default/u);
  assert.equal(action.inputs["coding-agent-runtime"], undefined);
  assert.deepEqual(
    Object.keys(action.outputs).sort(),
    ["error-code", "failure-category", "http-status", "outcome", "runtime-uid", "status", "task-uid"],
  );
  const nodeProbe = action.runs.steps.find((step) => step.id === "node24");
  assert.match(nodeProbe?.run ?? "", /command -v node/u);
  assert.match(nodeProbe?.run ?? "", /\^v24\\\./u);
  assert.match(nodeProbe?.run ?? "", /available=true/u);
  assert.match(nodeProbe?.run ?? "", /available=false/u);
  const setupNode = action.runs.steps.find((step) => step.uses?.startsWith("actions/setup-node@"));
  assert.equal(setupNode?.if, "steps.node24.outputs.available != 'true'");
  assert.equal(setupNode?.uses, "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020");
  assert.equal(setupNode?.with?.["node-version"], "24.21.0");
  assert.equal(setupNode?.with?.["package-manager-cache"], false);
  assert.match(action.runs.steps.find((step) => step.id === "steward-run")?.run ?? "", /dist\/index\.cjs/);

  // A container job never forwards the runner's stop signals, so the last step cancels the Task.
  const steps = action.runs.steps as Array<(typeof action.runs.steps)[number] & {
    env?: Record<string, string>;
  }>;
  const record = steps.findIndex((step) => step.id === "cancel-state");
  const run = steps.findIndex((step) => step.id === "steward-run");
  assert.ok(record >= 0 && record < run);
  assert.match(steps[record]?.run ?? "", /mktemp -d "\$\{RUNNER_TEMP:\?\}\/steward-run\.XXXXXX"/u);
  const cancelStep = steps.at(-1);
  assert.equal(steps.length - 1, run + 1);
  assert.equal(
    cancelStep?.if,
    "always() && steps.cancel-state.outputs.file != '' && steps.steward-run.outcome != 'skipped'",
  );
  assert.equal(cancelStep?.run, 'exec node "$GITHUB_ACTION_PATH/dist/index.cjs" --cancel-recorded-task');
  assert.deepEqual(cancelStep?.env, steps[run]?.env);
  assert.equal(
    steps[run]?.env?.STEWARD_RUN_CANCEL_STATE_FILE,
    "${{ steps.cancel-state.outputs.file }}",
  );
  assert.equal(steps[run]?.env?.STEWARD_RUN_TASK_BACKENDS, "${{ vars.STEWARD_RUN_TASK_BACKENDS }}");
  assert.equal(steps[run]?.env?.STEWARD_RUN_REPOSITORY_BACKEND, "${{ vars.STEWARD_RUN_REPOSITORY_BACKEND }}");
  assert.equal(steps[run]?.env?.STEWARD_RUN_ORGANIZATION_BACKEND, "${{ vars.STEWARD_RUN_ORGANIZATION_BACKEND }}");
});

test("the Steward Task API contract covers the complete lifecycle", async () => {
  const source = await readFile(
    new URL("../contracts/steward-run-v1.openapi.yaml", import.meta.url),
    "utf8",
  );
  const api = parse(source) as {
    openapi: string;
    paths: Record<string, Record<string, unknown>>;
    components: {
      parameters: {
        IdempotencyKey: {
          schema: { type: string; minLength: number; maxLength?: number };
        };
      };
      schemas: {
        TaskSubmissionRequest: {
          oneOf: Array<{ $ref: string }>;
        };
        WorkflowTaskSubmissionRequest: {
          required: string[];
          properties: Record<string, unknown>;
          additionalProperties: boolean;
        };
        DirectTaskSubmissionRequest: {
          required: string[];
          properties: Record<string, unknown>;
          oneOf: Array<Record<string, unknown>>;
          additionalProperties: boolean;
        };
        TaskStatusResponse: {
          properties: { runtimeUid: { oneOf: Array<{ type: string; minLength?: number }> } };
        };
      };
    };
  };

  assert.match(api.openapi, /^3\.1\./);
  assert.ok(api.paths["/v1/tasks"]?.post);
  assert.ok(api.paths["/v1/tasks/{taskUid}/inputs"]?.put);
  assert.ok(api.paths["/v1/tasks/{taskUid}/execute"]?.post);
  assert.ok(api.paths["/v1/tasks/{taskUid}"]?.get);
  assert.ok(api.paths["/v1/tasks/{taskUid}/outputs"]?.get);
  assert.ok(api.paths["/v1/tasks/{taskUid}"]?.delete);
  assert.doesNotMatch(source, /\/v1\/runs|runUid/u);
  assert.match(source, /steward-task-api/);
  assert.match(source, /67108864/);
  assert.match(source, /Task accepted for controller-owned runtime binding/u);
  const submit = api.paths["/v1/tasks"]?.post as {
    responses: Record<string, unknown>;
  };
  assert.deepEqual(Object.keys(submit.responses).sort(), [
    "200",
    "201",
    "202",
    "400",
    "401",
    "409",
    "422",
  ]);
  assert.deepEqual(api.components.parameters.IdempotencyKey.schema, {
    type: "string",
    minLength: 1,
  });
  assert.deepEqual(api.components.schemas.TaskSubmissionRequest.oneOf, [
    { $ref: "#/components/schemas/WorkflowTaskSubmissionRequest" },
    { $ref: "#/components/schemas/DirectTaskSubmissionRequest" },
  ]);
  assert.deepEqual(api.components.schemas.WorkflowTaskSubmissionRequest.required, ["workflow"]);
  assert.deepEqual(Object.keys(api.components.schemas.WorkflowTaskSubmissionRequest.properties), [
    "workflow",
    "envelopeDigest",
    "agentRuntimeUid",
  ]);
  assert.equal(api.components.schemas.WorkflowTaskSubmissionRequest.additionalProperties, false);
  assert.deepEqual(api.components.schemas.DirectTaskSubmissionRequest.required, ["contractVersion"]);
  assert.deepEqual(Object.keys(api.components.schemas.DirectTaskSubmissionRequest.properties), [
    "contractVersion",
    "invocationPath",
    "packagePath",
    "diagnostics",
    "envelopeDigest",
  ]);
  assert.deepEqual(api.components.schemas.DirectTaskSubmissionRequest.oneOf, [
    {
      required: ["invocationPath"],
      properties: { packagePath: false, diagnostics: false },
    },
    {
      required: ["packagePath", "diagnostics"],
      properties: { invocationPath: false },
    },
  ]);
  assert.equal(api.components.schemas.DirectTaskSubmissionRequest.additionalProperties, false);
  assert.deepEqual(api.components.schemas.TaskStatusResponse.properties.runtimeUid.oneOf, [
    { type: "string", minLength: 1 },
    { type: "null" },
  ]);
});
