import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parse } from "yaml";

interface Step { name?: string; run?: string }
const workflow = parse(readFileSync(new URL("../.github/workflows/security-scan.yml", import.meta.url), "utf8")) as {
  jobs: { scan: { steps: Step[] } };
};
const stepScript = (name: string): string => {
  const step = workflow.jobs.scan.steps.find((candidate) => candidate.name === name);
  assert.ok(step?.run, `step ${name} has a script`);
  return step.run;
};

// Runs a step's own script the way GitHub runs `run:` (bash -e), with fake scanner commands defined as shell
// functions, so they win over anything on PATH. `fakes` is shell source; `env` adds the step's inputs.
function runStep(name: string, fakes: string, env: Record<string, string>, directories: string[] = []) {
  const root = mkdtempSync(join(tmpdir(), "security-scan-"));
  try {
    mkdirSync(join(root, "repo"), { recursive: true });
    for (const directory of directories) mkdirSync(join(root, "repo", directory), { recursive: true });
    const result = spawnSync("bash", ["-e", "-c", `${fakes}\n${stepScript(name)}`], {
      cwd: join(root, "repo"),
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", RUNNER_TEMP: root, ...env },
    });
    const args = (() => { try { return readFileSync(join(root, "scan-out", "args"), "utf8"); } catch { return ""; } })();
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, args };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("the shared security scan's scanner steps", () => {
  // Each scanner exits non-zero when it finds advisories. That is a result, not a failure: the step must go on and
  // hand the output to the issue script.
  it("passes cargo deny's output on when cargo deny exits 1 for advisories it found", () => {
    const fakes = 'cargo() { echo \'{"type":"summary","fields":{}}\' >&2; return 1; }';
    const { status, args, stderr } = runStep("Scan Cargo lockfiles with cargo deny", fakes,
      { MANIFESTS: "Cargo.toml\ne2e/Cargo.toml", DENY_CONFIG: "deny.toml" }, ["e2e"]);
    assert.equal(status, 0, stderr);
    assert.match(args, /--cargo-deny\nCargo\.lock=.*\n--cargo-deny\ne2e\/Cargo\.lock=/u);
  });

  it("passes npm audit's output on when npm audit exits 1 for advisories it found", () => {
    const fakes = 'npm() { echo \'{"auditReportVersion":2,"vulnerabilities":{}}\'; return 1; }';
    const { status, args, stderr } = runStep("Scan npm lockfiles with npm audit", fakes,
      { LOCKFILES: "ui/package-lock.json" }, ["ui"]);
    assert.equal(status, 0, stderr);
    assert.match(args, /--npm-audit\nui\/package-lock\.json=/u);
  });

  it("passes bun audit's output on when bun audit exits 1 for advisories it found", () => {
    const fakes = 'bun() { echo "{}"; return 1; }';
    const { status, args, stderr } = runStep("Scan bun lockfiles with bun audit", fakes, { LOCKFILES: "bun.lock" });
    assert.equal(status, 0, stderr);
    assert.match(args, /--bun-audit\nbun\.lock=/u);
  });

  // A repository can have more than one bun project, each with its own bun.lock (for example a root and a web app).
  it("runs bun audit in each lockfile's directory and passes each output on", () => {
    const fakes = 'bun() { echo "$(basename "$PWD")" >&2; echo "{}"; return 1; }';
    const { status, args, stderr } = runStep("Scan bun lockfiles with bun audit", fakes,
      { LOCKFILES: "bun.lock\napps/web/bun.lock" }, ["apps/web"]);
    assert.equal(status, 0, stderr);
    assert.match(stderr, /^repo\nweb$/mu);
    assert.match(args, /--bun-audit\nbun\.lock=.*bun-audit-0\.json\n--bun-audit\napps\/web\/bun\.lock=.*bun-audit-1\.json\n/u);
  });

  it("fails the job when bun audit itself fails", () => {
    const fakes = 'bun() { echo "registry unreachable" >&2; return 2; }';
    const { status, stdout, args } = runStep("Scan bun lockfiles with bun audit", fakes, { LOCKFILES: "bun.lock" });
    assert.equal(status, 2);
    assert.match(stdout, /::error::bun audit failed with exit code 2 for bun\.lock/u);
    assert.equal(args, "");
  });

  // pnpm audit exits 1 both for findings and for its own errors; the issue script reads the report to tell them apart.
  const pnpmEnv = { LOCKFILES: "ui/pnpm-lock.yaml\nweb/pnpm-lock.yaml", PNPM_VERSION: "11.20.0" };
  it("runs the pinned pnpm in each lockfile's directory and passes its output on when it exits 1", () => {
    const fakes = 'corepack() { echo "$1 $2 $3 $(basename "$PWD")" >&2; echo \'{"advisories":{}}\'; return 1; }';
    const { status, args, stderr } = runStep("Scan pnpm lockfiles with pnpm audit", fakes, pnpmEnv, ["ui", "web"]);
    assert.equal(status, 0, stderr);
    assert.match(stderr, /pnpm@11\.20\.0 audit --json ui\npnpm@11\.20\.0 audit --json web/u);
    assert.match(args, /--pnpm-audit\nui\/pnpm-lock\.yaml=.*\n--pnpm-audit\nweb\/pnpm-lock\.yaml=/u);
  });

  it("fails the job when pnpm can't start", () => {
    const fakes = 'corepack() { echo "signature mismatch" >&2; return 127; }';
    const { status, stdout, args } = runStep("Scan pnpm lockfiles with pnpm audit", fakes, pnpmEnv, ["ui", "web"]);
    assert.equal(status, 127);
    assert.match(stdout, /::error::pnpm audit failed with exit code 127 for ui\/pnpm-lock\.yaml/u);
    assert.equal(args, "");
  });

  it("refuses a pnpm version that isn't an exact release", () => {
    for (const version of ["latest", "11", "^11.20.0", "11.20.0 --registry=http://x.test"]) {
      const fakes = 'corepack() { echo \'{"advisories":{}}\'; }';
      const { status, stdout } = runStep("Scan pnpm lockfiles with pnpm audit", fakes, { ...pnpmEnv, PNPM_VERSION: version },
        ["ui", "web"]);
      assert.notEqual(status, 0, version);
      assert.match(stdout, /::error::pnpm-version must be an exact release/u);
    }
  });

  // govulncheck exits 0 in -json mode whatever it finds, so any other exit is a failed scan.
  const fakeGo = (failingModule: string) => [
    "go() {",
    `  if [ "$(basename "$PWD")" = "${failingModule}" ]; then echo "package not found" >&2; return 1; fi`,
    '  printf \'{"config":{"scanner_name":"govulncheck"}}\\n\'',
    "}",
  ].join("\n");
  const goEnv = { MODULES: "app/go.mod\ntools/go.mod", GOVULNCHECK_VERSION: "v1.10.0" };

  it("passes every Go module to the issue script when each govulncheck scan works", () => {
    const { status, args, stderr } = runStep("Scan Go modules with govulncheck", fakeGo(""), goEnv, ["app", "tools"]);
    assert.equal(status, 0, stderr);
    assert.match(args, /--govulncheck\napp\/go\.mod=.*\n--govulncheck\ntools\/go\.mod=/u);
  });

  it("fails the job when govulncheck can't scan a module, so the module never looks clean", () => {
    const { status, stdout } = runStep("Scan Go modules with govulncheck", fakeGo("app"), goEnv, ["app", "tools"]);
    assert.notEqual(status, 0);
    assert.match(stdout, /::error::govulncheck could not scan app\/go\.mod/u);
  });
});

// steward-run scans its own dependencies with the shared scan, at the same commit: the plan job can't write
// issues, and only main, never a pull request, syncs them.
describe("steward-run's own dependency scan", () => {
  interface Job { if: string; permissions: Record<string, string>; uses: string; with: Record<string, string> }
  const caller = parse(readFileSync(new URL("../.github/workflows/dependency-scan.yml", import.meta.url), "utf8")) as {
    permissions: Record<string, string>; jobs: { plan: Job; sync: Job };
  };

  it("calls the shared scan at this commit over its own npm lockfile", () => {
    for (const job of [caller.jobs.plan, caller.jobs.sync]) {
      assert.equal(job.uses, "./.github/workflows/security-scan.yml");
      assert.equal(job.with.repository, "apelogic-ai/steward-run");
      assert.equal(job.with["scan-ref"], "${{ github.sha }}");
      assert.equal(job.with["npm-lockfiles"], "package-lock.json");
    }
    assert.deepEqual(caller.permissions, {});
  });

  it("gives only the main-branch sync job write access to issues", () => {
    assert.deepEqual(caller.jobs.plan.permissions, { contents: "read" });
    assert.equal(caller.jobs.plan.with.mode, "plan");
    assert.deepEqual(caller.jobs.sync.permissions, { contents: "read", issues: "write" });
    assert.equal(caller.jobs.sync.with.mode, "sync");
    assert.match(caller.jobs.sync.if, /github\.ref == 'refs\/heads\/main' && github\.event_name != 'pull_request'/u);
    for (const job of [caller.jobs.plan, caller.jobs.sync]) {
      assert.match(job.if, /github\.repository == 'apelogic-ai\/steward-run'/u);
    }
  });
});
