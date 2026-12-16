import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parse } from "yaml";

// Docker Hub refuses hosted runners, so a CI job that builds images pulls Docker Hub images through Google's
// public mirror: the daemon for the buildx builder image and `docker run`, and buildkit for Dockerfile base
// images. References and digests stay as they are.

interface Step { name?: string; uses?: string; run?: string; with?: Record<string, string> }
interface Workflow { jobs: Record<string, { steps?: Step[] }> }

const MIRROR_STEP = "Pull Docker Hub images through mirror.gcr.io";
const BUILDKIT_MIRROR = '[registry."docker.io"]\n  mirrors = ["mirror.gcr.io"]\n';

const ci = (): Workflow =>
  parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8")) as Workflow;

const isBuildx = (step: Step): boolean => step.uses?.startsWith("docker/setup-buildx-action@") ?? false;
const usesDocker = (step: Step): boolean =>
  step.name !== MIRROR_STEP && ((step.uses?.startsWith("docker/") ?? false) || /\bdocker\b/u.test(step.run ?? ""));

// A job that builds images needs the mirror before its first Docker step, and every builder uses it.
const mirrorMissing = (workflow: Workflow): string[] =>
  Object.entries(workflow.jobs).flatMap(([name, job]) => {
    const steps = job.steps ?? [];
    if (!steps.some(isBuildx)) return [];
    const mirror = steps.findIndex((step) => step.name === MIRROR_STEP);
    const mirrored = mirror >= 0
      && mirror < steps.findIndex(usesDocker)
      && steps.filter(isBuildx).every((step) => step.with?.["buildkitd-config-inline"] === BUILDKIT_MIRROR);
    return mirrored ? [] : [name];
  });

function runMirrorStep(existing: string | undefined, reportedMirrors: string) {
  const directory = mkdtempSync(join(tmpdir(), "docker-mirror-"));
  try {
    const bin = join(directory, "bin");
    mkdirSync(bin);
    const config = join(directory, "daemon.json");
    if (existing !== undefined) writeFileSync(config, existing);
    const calls = join(directory, "calls");
    const stub = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    stub("sudo", 'exec "$@"');
    stub("systemctl", `printf '%s\\n' "$*" >> ${JSON.stringify(calls)}`);
    stub("docker", `printf '%s\\n' ${JSON.stringify(reportedMirrors)}`);
    const script = ci().jobs.image?.steps?.find((step) => step.name === MIRROR_STEP)?.run ?? "";
    assert.match(script, /\/etc\/docker\/daemon\.json/u);
    const result = spawnSync("bash", ["-c", script.replaceAll("/etc/docker/daemon.json", config)], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
    });
    return {
      status: result.status,
      config: existsSync(config) ? JSON.parse(readFileSync(config, "utf8")) as Record<string, unknown> : undefined,
      calls: existsSync(calls) ? readFileSync(calls, "utf8") : "",
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("CI Docker Hub mirror", () => {
  it("sets the mirror before the image job's first Docker step, and its builder uses it", () => {
    const workflow = ci();
    assert.ok(workflow.jobs.image?.steps?.some(isBuildx));
    assert.deepEqual(mirrorMissing(workflow), []);
  });

  it("refuses a building job without the mirror step, with it too late, or with an unmirrored builder", () => {
    const mirror: Step = { name: MIRROR_STEP, run: "true" };
    const buildx = (config?: string): Step => ({
      uses: "docker/setup-buildx-action@pinned",
      with: config === undefined ? {} : { "buildkitd-config-inline": config },
    });
    const build: Step = { run: "docker buildx build ." };
    assert.deepEqual(mirrorMissing({ jobs: { one: { steps: [buildx(BUILDKIT_MIRROR), build] } } }), ["one"]);
    assert.deepEqual(mirrorMissing({ jobs: { one: { steps: [buildx(BUILDKIT_MIRROR), mirror, build] } } }), ["one"]);
    assert.deepEqual(mirrorMissing({ jobs: { one: { steps: [mirror, buildx(), build] } } }), ["one"]);
    assert.deepEqual(mirrorMissing({ jobs: { one: { steps: [mirror, buildx(BUILDKIT_MIRROR), build] } } }), []);
  });

  it("keeps the runner's daemon settings, adds the mirror and restarts Docker once", () => {
    const result = runMirrorStep('{"exec-opts":["native.cgroupdriver=cgroupfs"]}', '["https://mirror.gcr.io/"]');
    assert.equal(result.status, 0);
    assert.deepEqual(result.config, {
      "exec-opts": ["native.cgroupdriver=cgroupfs"],
      "registry-mirrors": ["https://mirror.gcr.io"],
    });
    assert.equal(result.calls, "restart docker\n");
    assert.deepEqual(runMirrorStep(undefined, '["https://mirror.gcr.io/"]').config, {
      "registry-mirrors": ["https://mirror.gcr.io"],
    });
  });

  it("fails CI when Docker does not report the mirror after the restart", () => {
    assert.notEqual(runMirrorStep("{}", "[]").status, 0);
    assert.notEqual(runMirrorStep("{}", "null").status, 0);
  });
});
