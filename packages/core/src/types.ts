export const CHECK_IDS = ["tabOrder", "headings", "landmarks", "forms", "quickNav", "widgets", "axe", "links"] as const;
export type CheckId = (typeof CHECK_IDS)[number];

// Ordered most to least severe; used for sorting.
export const SEVERITIES = ["critical", "serious", "moderate", "minor"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const OUTCOMES = ["fail", "advisory", "needs-review"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export type WcagLevel = "A" | "AA";
export type WcagVersion = "2.0" | "2.1";

export type ScId = `${number}.${number}.${number}`;

export const RUN_SCHEMA_VERSION = 1 as const;

export interface SuccessCriterion {
  sc: ScId;
  name: string;
  level: WcagLevel;
  introducedIn: WcagVersion;
  /** CAN/ASC-EN 301 549 clause, e.g. "9.1.3.1" */
  en301549: string;
  aodaRequired: boolean;
  understandingUrl: string;
}

export interface RuleDef {
  id: string;
  checkId: CheckId;
  title: string;
  outcome: Outcome;
  severity: Severity;
  wcag: readonly ScId[];
  fix: string;
}

export interface ElementRef {
  selector: string;
  /** Truncated outerHTML snippet. */
  html: string;
  name?: string;
  role?: string;
}

export interface TranscriptStep {
  index: number;
  checkId: CheckId;
  /** e.g. "Tab", "H (next heading)" */
  action: string;
  spoken: string;
  element?: ElementRef;
  expected?: string;
  result: "pass" | "fail" | "info";
}

export interface Issue {
  ruleId: string;
  checkId: CheckId;
  outcome: Outcome;
  severity: Severity;
  wcag: readonly ScId[];
  fingerprint: string;
  message: string;
  /** Omitted for page-level needs-review prompts. */
  element?: ElementRef;
  expected?: string;
  actual?: string;
  stepsToReproduce: readonly string[];
  /** Indexes into the same check's transcript. */
  transcriptRefs: readonly number[];
  /** Relative to the report directory. */
  screenshotPath?: string;
  /** Deque rule documentation; axe issues only. */
  helpUrl?: string;
}

export interface CheckResult {
  checkId: CheckId;
  status: "completed" | "errored" | "skipped";
  error?: string;
  transcript: readonly TranscriptStep[];
  issues: readonly Issue[];
  /** Rule ids with more results than were listed (e.g. axe maxNodesPerRule). */
  cappedRules?: readonly string[];
}

export interface RunMeta {
  toolVersion: string;
  url: string;
  scope?: string;
  /** Storybook story tested through its iframe page. */
  storyId?: string;
  /** Hash of the story URL's args and globals; the raw values are never stored. */
  storyVariant?: string;
  /** Hash of the page URL's query minus tracking params (non-Storybook pages); the raw query is never stored. */
  queryHash?: string;
  /** Page-level rules were not reported. */
  component?: boolean;
  checks: readonly CheckId[];
  screenReader: { name: "NVDA" | "VoiceOver" | "None"; version: string };
  /** No screen reader ran; rules about announcements were not reported. */
  keyboardOnly?: boolean;
  /** Quick check with only headings, axe and tabOrder. */
  lite?: boolean;
  browser: { name: string; version: string };
  /** ISO 8601 */
  startedAt: string;
  /** ISO 8601 */
  finishedAt: string;
  tester?: string;
  authProfile?: string;
}

export interface RunResult {
  schemaVersion: typeof RUN_SCHEMA_VERSION;
  meta: RunMeta;
  results: readonly CheckResult[];
}

export type HistoryStatus = "new" | "still-open" | "fixed";
