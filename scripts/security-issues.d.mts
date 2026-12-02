export type Severity = "critical" | "high" | "medium" | "low" | "unknown";

export interface Finding {
  id: string;
  aliases: string[];
  ecosystem: "crates.io" | "npm" | "go";
  packageName: string;
  installed: Array<{ lockfile: string; versions: string[] }>;
  severity: Severity;
  summary: string;
  fixedVersion: string;
  url: string;
}

export interface IgnoredAdvisory { id: string; packageName: string; lockfile: string }

export type IssueLabel = string | { name: string };

export interface OpenIssue {
  number: number;
  title: string;
  body: string | null;
  labels: IssueLabel[];
  user?: { login?: string; type?: string };
}

export interface IssueChanges {
  create: Array<{ id: string; title: string; body: string; labels: string[] }>;
  update: Array<{ number: number; id: string; title: string; body: string; labels: string[] }>;
  close: Array<{ number: number; id: string }>;
}

export function denyIgnores(text: string | undefined): Set<string>;
export function cvssBaseScore(vector: unknown): number | null;
export function severityLabel(score: number | null | undefined): Severity;
export function parseCargoDeny(text: string, lockfile: string, ignores: Set<string>):
{ findings: Finding[]; ignored: IgnoredAdvisory[] };
export function parseBunAudit(output: unknown, lockfile: string): Finding[];
export function parseNpmAudit(output: unknown, lockfile: string): Finding[];
export function parsePnpmAudit(output: unknown, lockfile: string): Finding[];
export function parseGovulncheck(text: string, gomod: string): Finding[];
export function mergeFindings(findings: Finding[]): Finding[];
export function issueTitle(finding: Finding): string;
export function issueBody(finding: Finding, sha: string): string;
export function markerOf(body: string | null | undefined): string | null;
export function plan(findings: Finding[], openIssues: OpenIssue[], sha: string): IssueChanges;
