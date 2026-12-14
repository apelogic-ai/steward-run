#!/usr/bin/env node
// The AgentCore Actions run client is vendored unchanged from the platform repository (one client, not a second):
// src/vendor/agentcore-actions-run-client.ts must match the sha256 recorded with its source commit. To update it,
// copy the file from that repository at the new commit and record the commit and its sha256.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const file = resolve(repository, "src/vendor/agentcore-actions-run-client.ts");
const source = JSON.parse(await readFile(resolve(repository, "src/vendor/agentcore-actions-run-client.source.json"), "utf8"));
for (const key of ["repository", "path", "commit", "sha256"]) {
  if (typeof source[key] !== "string" || !source[key]) throw new Error(`vendored client source has no ${key}`);
}
if (!/^[0-9a-f]{40}$/u.test(source.commit)) throw new Error("vendored client source commit must be a full commit SHA");
const actual = createHash("sha256").update(await readFile(file)).digest("hex");
if (actual !== source.sha256) {
  throw new Error(`vendored AgentCore client changed: sha256 ${actual}, recorded ${source.sha256} for ${source.commit}`);
}
process.stdout.write(`vendored AgentCore client matches ${source.repository}@${source.commit.slice(0, 12)}\n`);
