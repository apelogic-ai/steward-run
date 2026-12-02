import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  cvssBaseScore,
  denyIgnores,
  issueBody,
  issueTitle,
  markerOf,
  mergeFindings,
  parseBunAudit,
  parseCargoDeny,
  parseGovulncheck,
  parseNpmAudit,
  parsePnpmAudit,
  plan,
  severityLabel,
  type Finding,
  type OpenIssue,
} from "../scripts/security-issues.mjs";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/security-scan/${name}`, import.meta.url), "utf8");
const IGNORES = new Set(["RUSTSEC-2026-0387", "RUSTSEC-2026-0543", "RUSTSEC-2026-0620"]);
const SHA = "a".repeat(40);
const BOT = { login: "github-actions[bot]", type: "Bot" };

function only<T>(values: T[], predicate: (value: T) => boolean): T {
  const matches = values.filter(predicate);
  assert.equal(matches.length, 1, "exactly one match");
  return matches[0] as T;
}
const scan = (): Finding[] => mergeFindings([
  ...parseCargoDeny(fixture("cargo-deny.jsonl"), "Cargo.lock", IGNORES).findings,
  ...parseCargoDeny(fixture("cargo-deny-e2e.jsonl"), "e2e/Cargo.lock", IGNORES).findings,
  ...parseBunAudit(JSON.parse(fixture("bun-audit.json")), "bun.lock"),
  ...parseNpmAudit(JSON.parse(fixture("npm-audit.json")), "ui/package-lock.json"),
  ...parseGovulncheck(fixture("govulncheck.json"), "go.mod"),
]);
const findingById = (id: string) => only(scan(), (finding) => finding.id === id);
const issueFor = (finding: Finding, number: number, overrides: Partial<OpenIssue> = {}): OpenIssue => ({
  number, title: issueTitle(finding), body: issueBody(finding, SHA),
  labels: ["security", `severity:${finding.severity}`], user: BOT, ...overrides,
});

describe("reading deny.toml", () => {
  it("reads the advisory IDs of the ignore list, as strings and as tables", () => {
    const config = [
      "[advisories]",
      "version = 2",
      "# RUSTSEC-2000-0001 is only mentioned in a comment.",
      "ignore = [",
      '  "RUSTSEC-2026-0387", # reason',
      '  { id = "RUSTSEC-2026-0543", reason = "unmaintained" },',
      "  'GHSA-aaaa-bbbb-cccc',",
      "]",
      "[bans]",
      'skip = ["RUSTSEC-2999-0001"]',
    ].join("\n");
    assert.deepEqual([...denyIgnores(config)].sort(), ["GHSA-aaaa-bbbb-cccc", "RUSTSEC-2026-0387", "RUSTSEC-2026-0543"]);
  });

  it("finds nothing ignored without an ignore list or a deny.toml", () => {
    assert.equal(denyIgnores("[advisories]\nversion = 2\n").size, 0);
    assert.equal(denyIgnores("").size, 0);
  });
});

describe("reading cargo deny", () => {
  it("makes one finding per failing advisory, with its lockfile, version and fixed version", () => {
    const { findings } = parseCargoDeny(fixture("cargo-deny-e2e.jsonl"), "e2e/Cargo.lock", IGNORES);
    assert.deepEqual(findings.map(({ id }) => id), ["RUSTSEC-2026-0285", "RUSTSEC-2026-0346", "RUSTSEC-2026-0414"]);
    const rustls = only(findings, ({ id }) => id === "RUSTSEC-2026-0285");
    assert.equal(rustls.packageName, "rustls");
    assert.deepEqual(rustls.installed, [{ lockfile: "e2e/Cargo.lock", versions: ["0.23.43"] }]);
    assert.equal(rustls.fixedVersion, "0.23.45");
    assert.deepEqual(rustls.aliases, ["CVE-2026-123613", "GHSA-2mjx-qc3c-rqvc"]);
    assert.equal(rustls.severity, "medium");
    assert.equal(rustls.url, "https://rustsec.org/advisories/RUSTSEC-2026-0285");
  });

  it("reports advisories ignored in deny.toml as ignored and makes no finding for them", () => {
    const { findings, ignored } = parseCargoDeny(fixture("cargo-deny.jsonl"), "Cargo.lock", IGNORES);
    assert.deepEqual(findings, []);
    assert.deepEqual(ignored.map(({ id, packageName }) => [id, packageName]),
      [["RUSTSEC-2026-0387", "crypto-bigint"], ["RUSTSEC-2026-0543", "chrono"], ["RUSTSEC-2026-0620", "curve25519-dalek"]]);
  });

  it("makes no finding for an advisory cargo deny reports only as a note", () => {
    const { findings, ignored } = parseCargoDeny(fixture("cargo-deny.jsonl"), "Cargo.lock", new Set());
    assert.deepEqual(findings, []);
    assert.deepEqual(ignored, []);
  });

  it("refuses output from a cargo deny run that didn't finish", () => {
    const partial = fixture("cargo-deny-e2e.jsonl").split("\n").filter((line) => !line.includes('"type":"summary"')).join("\n");
    assert.throws(() => parseCargoDeny(partial, "e2e/Cargo.lock", IGNORES), /no summary/u);
  });

  it("reads the fixed version from cargo deny's solution note", () => {
    const withNote = (note: string) => JSON.stringify({ type: "diagnostic", fields: {
      code: "vulnerability", severity: "error", notes: [note], graphs: [{ Krate: { name: "acme", version: "1.0.0" } }],
      advisory: { id: "RUSTSEC-2026-9999", package: "acme", title: "t", aliases: [], cvss: null },
    } });
    const fixed = (note: string) => only(parseCargoDeny(`${withNote(note)}\n{"type":"summary","fields":{}}`, "Cargo.lock",
      new Set()).findings, () => true).fixedVersion;
    assert.equal(fixed("Solution: Upgrade to >=1.2.3 (try `cargo update -p acme`)"), "1.2.3");
    assert.equal(fixed("Solution: Upgrade to >=1.2.3, <2.0.0 OR >=2.0.1 (try `cargo update -p acme`)"), ">=1.2.3, <2.0.0 OR >=2.0.1");
    assert.equal(fixed("Solution: No safe upgrade is available!"), "");
  });
});

describe("reading bun audit", () => {
  it("makes one finding per advisory and package, joining its vulnerable ranges", () => {
    const findings = parseBunAudit(JSON.parse(fixture("bun-audit.json")), "bun.lock");
    const brace = only(findings, ({ id }) => id === "GHSA-6j4f-fj2g-mc7p");
    assert.equal(brace.severity, "high");
    assert.equal(brace.fixedVersion, "1.1.19, 5.0.10");
    assert.deepEqual(brace.installed, [{ lockfile: "bun.lock", versions: ["<1.1.19", ">=4.0.0 <5.0.10"] }]);
    assert.equal(only(findings, ({ packageName }) => packageName === "cross-spawn").severity, "critical");
    assert.equal(only(findings, ({ packageName }) => packageName === "next").fixedVersion, "a release after 16.4.4");
  });

  it("refuses an answer that isn't advisories, so a registry error can't close every issue", () => {
    for (const output of [null, [], "text", { error: "weird" }, { acme: [{ title: "no url or id" }] }]) {
      assert.throws(() => parseBunAudit(output, "bun.lock"), /not audit advisories/u, JSON.stringify(output));
    }
  });
});

describe("reading npm audit", () => {
  it("makes one finding per advisory and package from the advisories npm lists under via", () => {
    const findings = parseNpmAudit(JSON.parse(fixture("npm-audit.json")), "ui/package-lock.json");
    const ids = findings.filter(({ packageName }) => packageName === "fast-uri").map(({ id }) => id);
    assert.equal(ids.length, 11);
    const uri = only(findings, ({ id }) => id === "GHSA-v2hh-gcrm-f6hx");
    assert.equal(uri.ecosystem, "npm");
    assert.equal(uri.severity, "high");
    assert.equal(uri.fixedVersion, "a release after 3.1.3");
    assert.deepEqual(uri.installed, [{ lockfile: "ui/package-lock.json", versions: [">=3.0.0 <=3.1.3"] }]);
    assert.equal(uri.url, "https://github.com/advisories/GHSA-v2hh-gcrm-f6hx");
    // No CVSS score: the advisory's own rating.
    assert.equal(only(findings, ({ id }) => id === "GHSA-w5vr-8v7q-w6rv").severity, "medium");
  });

  it("skips a package that is vulnerable only through another listed package", () => {
    const output = { auditReportVersion: 2, vulnerabilities: {
      wrapper: { name: "wrapper", severity: "high", via: ["fast-uri"], range: "*", fixAvailable: true } } };
    assert.deepEqual(parseNpmAudit(output, "package-lock.json"), []);
  });

  it("reads a clean audit, and refuses an answer that isn't an npm audit report", () => {
    assert.deepEqual(parseNpmAudit({ auditReportVersion: 2, vulnerabilities: {} }, "package-lock.json"), []);
    for (const output of [null, [], { error: { code: "ENOLOCK" } }, { vulnerabilities: [] },
      { vulnerabilities: { acme: { via: "not a list" } } }]) {
      assert.throws(() => parseNpmAudit(output, "package-lock.json"), /not an npm audit report/u, JSON.stringify(output));
    }
  });
});

describe("reading pnpm audit", () => {
  it("makes one finding per advisory and package, the same as npm audit", () => {
    const findings = parsePnpmAudit(JSON.parse(fixture("pnpm-audit.json")), "ui/pnpm-lock.yaml");
    assert.equal(findings.filter(({ packageName }) => packageName === "lodash").length, 4);
    const minimist = only(findings, ({ id }) => id === "GHSA-xvch-5gv4-984h");
    assert.equal(minimist.ecosystem, "npm");
    assert.equal(minimist.packageName, "minimist");
    assert.equal(minimist.severity, "critical");
    assert.equal(minimist.fixedVersion, "1.2.6");
    assert.deepEqual(minimist.installed, [{ lockfile: "ui/pnpm-lock.yaml", versions: [">=1.0.0 <1.2.6"] }]);
    assert.equal(minimist.url, "https://github.com/advisories/GHSA-xvch-5gv4-984h");
    assert.equal(only(findings, ({ id }) => id === "GHSA-r5fr-rjxr-66jc").fixedVersion, "a release after 4.17.23");
    assert.equal(only(findings, ({ packageName }) => packageName === "@babel/traverse").id, "GHSA-67hx-6x53-jw92");
  });

  it("files a pnpm finding under the same issue as the npm audit finding for that advisory and package", () => {
    const [fromPnpm] = parsePnpmAudit({ advisories: { 1: { id: 1, module_name: "fast-uri", severity: "high",
      title: "t", vulnerable_versions: ">=3.0.0 <=3.1.3", url: "https://github.com/advisories/GHSA-v2hh-gcrm-f6hx" } },
    metadata: { vulnerabilities: {} } }, "ui/pnpm-lock.yaml");
    const fromNpm = only(parseNpmAudit(JSON.parse(fixture("npm-audit.json")), "ui/package-lock.json"),
      ({ id }) => id === "GHSA-v2hh-gcrm-f6hx");
    assert.equal(markerOf(issueBody(fromPnpm as Finding, SHA)), markerOf(issueBody(fromNpm, SHA)));
  });

  it("reads a clean audit", () => {
    const clean = { advisories: {}, metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 } } };
    assert.deepEqual(parsePnpmAudit(clean, "pnpm-lock.yaml"), []);
  });

  // pnpm audit exits 1 both when it finds advisories and when it fails, so the report itself decides.
  it("refuses pnpm's error report, so an unreachable registry can't close every issue", () => {
    const failed = { error: { code: "ERR_PNPM_AUDIT_NO_LOCKFILE", message: "No pnpm-lock.yaml found" } };
    assert.throws(() => parsePnpmAudit(failed, "ui/pnpm-lock.yaml"),
      /pnpm audit for ui\/pnpm-lock\.yaml failed: No pnpm-lock\.yaml found/u);
  });

  it("refuses an answer that isn't a pnpm audit report", () => {
    for (const output of [null, [], "text", { advisories: {} }, { advisories: [], metadata: { vulnerabilities: {} } },
      { advisories: { 1: { title: "no module" } }, metadata: { vulnerabilities: {} } }]) {
      assert.throws(() => parsePnpmAudit(output, "pnpm-lock.yaml"), /not a pnpm audit report/u, JSON.stringify(output));
    }
  });
});

describe("reading govulncheck", () => {
  it("makes one finding per Go advisory and module, with its version, fixed version and aliases", () => {
    const findings = parseGovulncheck(fixture("govulncheck.json"), "api/go.mod");
    const flood = only(findings, ({ id }) => id === "GO-2024-2687");
    assert.equal(flood.ecosystem, "go");
    assert.equal(flood.packageName, "golang.org/x/net");
    assert.deepEqual(flood.installed, [{ lockfile: "api/go.mod", versions: ["v0.17.0"] }]);
    assert.equal(flood.fixedVersion, "v0.23.0");
    assert.deepEqual(flood.aliases, ["CVE-2023-45288", "GHSA-4v7x-pqxf-cx7m"]);
    assert.equal(flood.summary, "HTTP/2 CONTINUATION flood in net/http");
    assert.equal(flood.url, "https://pkg.go.dev/vuln/GO-2024-2687");
    // The Go database publishes no CVSS score.
    assert.equal(flood.severity, "unknown");
  });

  it("refuses output from a govulncheck run that didn't start", () => {
    assert.throws(() => parseGovulncheck("", "go.mod"), /no config/u);
    assert.throws(() => parseGovulncheck('{"progress":{"message":"x"}}', "go.mod"), /no config/u);
  });
});

describe("severity", () => {
  it("computes the CVSS 3.x base score of published vectors", () => {
    const published: Array<[string, number]> = [
      ["CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H", 9.8],
      ["CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H", 10.0],
      ["CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:C/C:H/I:H/A:H", 9.0],
      ["CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:H", 8.8],
      ["CVSS:3.1/AV:L/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:H", 7.8],
      ["CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H", 7.5],
      ["CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N", 6.1],
      ["CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:H/I:N/A:N", 5.9],
      ["CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:L", 5.3],
      ["CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:L/I:N/A:N", 3.7],
      ["CVSS:3.0/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H", 9.8],
      ["CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N", 0],
    ];
    for (const [vector, score] of published) assert.equal(cvssBaseScore(vector), score, vector);
  });

  it("matches every score npm and bun published with a vector", () => {
    const vectors: Array<{ score: number; vectorString: string }> = [];
    for (const advisories of Object.values(JSON.parse(fixture("bun-audit.json")) as Record<string, Array<{ cvss?: { score: number; vectorString: string | null } }>>)) {
      for (const { cvss } of advisories) if (cvss?.vectorString) vectors.push({ score: cvss.score, vectorString: cvss.vectorString });
    }
    const npm = JSON.parse(fixture("npm-audit.json")) as { vulnerabilities: Record<string, { via: unknown[] }> };
    for (const { via } of Object.values(npm.vulnerabilities)) {
      for (const entry of via) {
        const cvss = (entry as { cvss?: { score: number; vectorString: string | null } }).cvss;
        if (cvss?.vectorString) vectors.push({ score: cvss.score, vectorString: cvss.vectorString });
      }
    }
    assert.ok(vectors.length > 5);
    for (const { score, vectorString } of vectors) assert.equal(cvssBaseScore(vectorString), score, vectorString);
  });

  it("has no score for a missing, CVSS 4.0 or incomplete vector", () => {
    for (const vector of [null, undefined, "", "CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N",
      "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H"]) {
      assert.equal(cvssBaseScore(vector), null, String(vector));
    }
  });

  it("labels severity from the score, and unknown when there is none", () => {
    assert.deepEqual([9.8, 9.0, 8.9, 7.0, 6.9, 4.0, 3.9, 0.1, 0, null].map((score) => severityLabel(score)),
      ["critical", "critical", "high", "high", "medium", "medium", "low", "low", "unknown", "unknown"]);
  });
});

describe("issue text", () => {
  it("names the advisory and package in the title, and keeps advisory and package in a hidden marker", () => {
    const finding = findingById("GO-2024-2687");
    assert.equal(issueTitle(finding), "[security] GO-2024-2687 golang.org/x/net: HTTP/2 CONTINUATION flood in net/http");
    const body = issueBody(finding, SHA);
    assert.equal(markerOf(body), "GO-2024-2687 golang.org/x/net");
    for (const text of ["Severity: unknown", "Fixed in: v0.23.0", "`go.mod`: v0.17.0", "CVE-2023-45288", SHA]) {
      assert.ok(body.includes(text), `body includes ${text}`);
    }
  });

  it("keeps a scoped npm package in the marker", () => {
    const finding = { ...findingById("GHSA-v2hh-gcrm-f6hx"), packageName: "@acme/web-kit.js" };
    assert.equal(markerOf(issueBody(finding, SHA)), "GHSA-v2hh-gcrm-f6hx @acme/web-kit.js");
  });
});

describe("planning issue changes", () => {
  it("opens one issue per advisory and package, then changes nothing on the next run", () => {
    const findings = scan();
    const first = plan(findings, [], SHA);
    assert.equal(first.create.length, findings.length);
    const open = first.create.map(({ title, body, labels }, index) => ({ number: index + 1, title, body, labels, user: BOT }));
    assert.deepEqual(plan(findings, open, SHA), { create: [], update: [], close: [] });
  });

  it("doesn't edit an issue whose labels only come back in another order", () => {
    const finding = findingById("GO-2024-2687");
    const issue = issueFor(finding, 3, { labels: ["bug", { name: `severity:${finding.severity}` }, "security"] });
    assert.deepEqual(plan([finding], [issue], SHA), { create: [], update: [], close: [] });
  });

  it("closes the scan's issues whose advisory is gone, and never touches a person's issue", () => {
    const flood = findingById("GO-2024-2687");
    const uri = findingById("GHSA-v2hh-gcrm-f6hx");
    const copied = issueFor(uri, 9, { user: { login: "alice", type: "User" } });
    const changes = plan([flood], [issueFor(flood, 7), issueFor(uri, 8), copied], SHA);
    assert.deepEqual(changes.close.map(({ number }) => number), [8]);
    assert.deepEqual(changes.create, []);
    assert.deepEqual(changes.update, []);
  });
});
