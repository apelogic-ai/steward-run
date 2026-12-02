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

// Runs the govulncheck step's own script with a fake `go` (a shell function, so it wins over any go on PATH) that
// fails for one module.
function runGovulncheckStep(failingModule: string | undefined) {
  const root = mkdtempSync(join(tmpdir(), "security-scan-"));
  try {
    for (const module of ["app", "tools"]) mkdirSync(join(root, "repo", module), { recursive: true });
    const fakeGo = [
      "go() {",
      `  if [ "$(basename "$PWD")" = "${failingModule ?? ""}" ]; then echo "package not found" >&2; return 1; fi`,
      '  printf \'{"config":{"scanner_name":"govulncheck"}}\\n\'',
      "}",
    ].join("\n");
    const result = spawnSync("bash", ["-c", `${fakeGo}\n${stepScript("Scan Go modules with govulncheck")}`], {
      cwd: join(root, "repo"),
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", RUNNER_TEMP: root, MODULES: "app/go.mod\ntools/go.mod",
        GOVULNCHECK_VERSION: "v1.10.0" },
    });
    const args = (() => { try { return readFileSync(join(root, "scan-out", "args"), "utf8"); } catch { return ""; } })();
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, args };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("the shared security scan's govulncheck step", () => {
  it("passes every module to the issue script when each scan works", () => {
    const { status, args, stderr } = runGovulncheckStep(undefined);
    assert.equal(status, 0, stderr);
    assert.match(args, /--govulncheck\napp\/go\.mod=.*\n--govulncheck\ntools\/go\.mod=/u);
  });

  it("fails the job when govulncheck can't scan a module, so the module never looks clean", () => {
    const { status, stdout } = runGovulncheckStep("app");
    assert.notEqual(status, 0);
    assert.match(stdout, /::error::govulncheck could not scan app\/go\.mod/u);
  });
});
