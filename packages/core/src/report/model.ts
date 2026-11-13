import type { RunDiff } from "../history/diff.js";
import { RULES } from "../rules/rules.js";
import { WCAG21_AA } from "../standards/wcag21.js";
import { redactText } from "../util/redactText.js";
import {
  CHECK_IDS,
  SEVERITIES,
  type CheckId,
  type CheckResult,
  type HistoryStatus,
  type Issue,
  type Outcome,
  type RunMeta,
  type RunResult,
  type ScId,
  type Severity,
  type SuccessCriterion,
  type TranscriptStep,
  type WcagLevel,
} from "../types.js";

export type CriterionStatus = "fail" | "needs-review" | "no-issues-found" | "not-checked" | "always-satisfied";

export const NO_ISSUES_FOUND_LABEL = "No issues found by automated checks";
export const AUTOMATED_LIMITS_NOTE = "Automated checks cannot confirm conformance; criteria marked this way still need manual review.";

export interface ReportCheck {
  checkId: CheckId;
  status: CheckResult["status"];
  error?: string;
  issueCount: number;
  transcript: readonly TranscriptStep[];
}

export interface MergedRef {
  checkId: CheckId;
  ruleId: string;
  fingerprint: string;
}

export interface ReportIssue {
  issue: Issue;
  /** Most severe across the merged issues. */
  severity: Severity;
  alsoReportedBy: MergedRef[];
  ruleTitle: string;
  fix: string;
  history?: Exclude<HistoryStatus, "fixed">;
  criteria: SuccessCriterion[];
}

export interface FixedIssue {
  ruleId: string;
  checkId: string;
  ruleTitle: string;
  message: string;
  selector: string | undefined;
  alsoFixed: { checkId: string; ruleId: string }[];
}

type FixedEntry = Omit<FixedIssue, "alsoFixed">;

export interface CriterionRow {
  sc: ScId;
  name: string;
  level: WcagLevel;
  en301549: string;
  aodaRequired: boolean;
  understandingUrl: string;
  status: CriterionStatus;
  failCount: number;
  needsReviewCount: number;
  advisoryCount: number;
  /** Indexes into ReportModel.issues. */
  issueIndexes: number[];
}

export interface ReportSummary {
  byOutcome: { fail: number; needsReview: number; advisory: number };
  /** fail and needs-review issues only. */
  bySeverity: Record<Severity, number>;
  checksErrored: CheckId[];
  checksSkipped: CheckId[];
  history?: RunDiff["counts"];
}

export interface ReportModel {
  meta: RunMeta & { durationMs?: number };
  checks: ReportCheck[];
  summary: ReportSummary;
  issues: ReportIssue[];
  fixed: FixedIssue[];
  /** Issues from capped rules left uncompared (not fixed, not new); 0 without a compared diff. */
  cappedNotCompared: number;
  criteria: CriterionRow[];
  /** Indexes into ReportModel.issues with outcome needs-review. */
  needsReview: number[];
  notes: string[];
}

const OUTCOME_ORDER: readonly Outcome[] = ["fail", "needs-review", "advisory"];
const SCREEN_READER_CHECKS: ReadonlySet<CheckId> = new Set(["tabOrder", "headings", "landmarks", "forms", "quickNav", "widgets"]);
// WCAG 2.1 errata: 4.1.1 is always satisfied for HTML (removed in WCAG 2.2).
const ALWAYS_SATISFIED: ReadonlySet<string> = new Set(["4.1.1"]);

// Each set lists rules that report the same defect; issues merge only within one set.
export const EQUIVALENT_RULES: readonly (readonly string[])[] = [
  [
    "focus-no-name",
    "button-no-name",
    "link-no-name",
    "form-field-no-label",
    "axe/button-name",
    "axe/link-name",
    "axe/input-button-name",
    "axe/input-image-alt",
    "axe/select-name",
    "axe/label",
    "axe/summary-name",
    "axe/aria-command-name",
    "axe/aria-input-field-name",
    "axe/aria-toggle-field-name",
    "axe/aria-tab-name",
  ],
  ["image-no-alt", "axe/image-alt", "axe/role-img-alt", "axe/svg-img-alt"],
  ["focus-hidden-element", "axe/aria-hidden-focus"],
  ["focus-not-visible", "popup-focus-not-visible"],
  ["heading-empty", "axe/empty-heading"],
  ["heading-level-skipped", "axe/heading-order"],
  ["heading-no-h1", "axe/page-has-heading-one"],
  ["page-title-missing", "axe/document-title"],
  ["landmark-no-main", "axe/landmark-one-main"],
  ["landmark-duplicate-unlabelled", "axe/landmark-unique"],
  ["dialog-no-name", "axe/aria-dialog-name"],
];
const EQUIVALENCE_SETS: readonly ReadonlySet<string>[] = EQUIVALENT_RULES.map((ids) => new Set(ids));
// Page-level defects: ours have no element, axe reports them on <html>.
const PAGE_LEVEL_RULES: ReadonlySet<string> = new Set([
  "heading-no-h1",
  "axe/page-has-heading-one",
  "page-title-missing",
  "axe/document-title",
  "landmark-no-main",
  "axe/landmark-one-main",
]);

// Page-structure rules that make no sense for an isolated component; not reported in component mode.
export const COMPONENT_EXCLUDED_RULES: ReadonlySet<string> = new Set([
  "heading-no-h1",
  "heading-multiple-h1",
  "page-title-descriptive",
  "page-title-missing",
  "landmark-no-main",
  "content-outside-landmark",
  "axe/landmark-one-main",
  "axe/page-has-heading-one",
  "axe/bypass",
  "axe/region",
  "axe/document-title",
  "axe/html-has-lang",
  "axe/html-lang-valid",
  "axe/html-xml-lang-mismatch",
  "axe/meta-viewport",
]);

// Rules about what a screen reader announces (or is exposed to it); not reported in keyboard-only runs.
export const KEYBOARD_EXCLUDED_RULES: ReadonlySet<string> = new Set([
  "focus-no-name",
  "focus-no-role",
  "focus-state-not-announced",
  "focus-hidden-element",
  "widget-expanded-not-announced",
  "dialog-no-name",
  "tabs-selected-not-announced",
  "combobox-option-not-announced",
  "toggle-state-not-announced",
]);

// Criteria where "no axe violation" is a reasonable automated signal; everything else needs manual judgement.
export const AXE_COVERAGE: readonly ScId[] = [
  "1.1.1", // image-alt, input-image-alt, svg-img-alt, role-img-alt, object-alt: presence of a text alternative
  "1.4.3", // color-contrast (undeterminable backgrounds come back as needs-review)
  "2.4.1", // bypass: skip link, heading or landmark present
  "2.4.2", // document-title: page has a title
  "2.4.4", // link-name, area-alt: every link has a name
  "3.1.1", // html-has-lang, html-lang-valid, html-xml-lang-mismatch
  "4.1.2", // button-name, label, aria-* name/role/attr rules, nested-interactive, aria-hidden-focus
];

// Axe checks these on the document, so a scoped or component run does not cover them.
export const PAGE_LEVEL_CRITERIA: readonly ScId[] = ["2.4.1", "2.4.2", "3.1.1"];

// Criteria our own checks test fully enough for an honest "no-issues-found"; advisory rules never count.
export const CHECK_COVERAGE: Partial<Record<CheckId, readonly ScId[]>> = {
  // keyboard-trap and focus-not-visible are fail rules evaluated at every Tab stop; every stop is checked for name, role and state.
  tabOrder: ["2.1.2", "2.4.7", "4.1.2"],
  // Fail/needs-review rules cover only heading markup (part of 1.3.1) and heading text (part of 2.4.6, not labels).
  headings: [],
  // Every landmark rule is advisory.
  landmarks: [],
  // Every links rule is advisory with no criteria.
  links: [],
};
// Without speech, tabOrder no longer checks name, role and state at each stop.
const KEYBOARD_CHECK_COVERAGE: Partial<Record<CheckId, readonly ScId[]>> = { ...CHECK_COVERAGE, tabOrder: ["2.1.2", "2.4.7"] };

const CAP_PATTERN = /not listed|\(limit \d+\)|^Stopped checking/;
const CATALOGUE = new Map(RULES.map((r) => [r.id, r]));

const outcomeRank = (issue: Issue) => OUTCOME_ORDER.indexOf(issue.outcome);
const severityRank = (item: { severity: Severity }) => SEVERITIES.indexOf(item.severity);
const checkRank = (issue: Issue) => CHECK_IDS.indexOf(issue.checkId);
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function ruleText(ruleId: string, message: string, expected: string | undefined): { title: string; fix: string } {
  const rule = CATALOGUE.get(ruleId);
  if (rule !== undefined) return { title: rule.title, fix: rule.fix };
  if (ruleId.startsWith("axe/")) return { title: message, fix: expected ?? "" };
  return { title: ruleId, fix: "" };
}

function mergeKey(ruleId: string, selector: string | undefined): string | undefined {
  if (PAGE_LEVEL_RULES.has(ruleId)) return "page";
  return selector === undefined ? undefined : `element:${selector}`;
}

const isScreenReaderCheck = (checkId: string) => (SCREEN_READER_CHECKS as ReadonlySet<string>).has(checkId);

// Items must already be ordered with the preferred primary first.
function mergeBy<T extends { checkId: string; ruleId: string }>(
  ordered: readonly T[],
  keyOf: (item: T) => string | undefined,
  compatible: (a: T, b: T) => boolean,
): T[][] {
  const groups: T[][] = [];
  const byKey = new Map<string, T[][]>();
  for (const item of ordered) {
    const key = keyOf(item);
    const candidates = key === undefined ? [] : (byKey.get(key) ?? []);
    const group = candidates.find((g) => {
      if (g.some((m) => m.checkId === item.checkId || !compatible(m, item))) return false;
      const ids = [item.ruleId, ...g.map((m) => m.ruleId)];
      return EQUIVALENCE_SETS.some((set) => ids.every((id) => set.has(id)));
    });
    if (group !== undefined) {
      group.push(item);
      continue;
    }
    const created = [item];
    groups.push(created);
    if (key !== undefined) byKey.set(key, [...candidates, created]);
  }
  return groups;
}

function mergeIssues(all: readonly Issue[]): Issue[][] {
  const ordered = all
    .map((issue, index) => ({ issue, index }))
    .sort(
      (a, b) =>
        Number(!isScreenReaderCheck(a.issue.checkId)) - Number(!isScreenReaderCheck(b.issue.checkId)) ||
        severityRank(a.issue) - severityRank(b.issue) ||
        a.index - b.index,
    )
    .map(({ issue }) => issue);
  return mergeBy(ordered, (i) => mergeKey(i.ruleId, i.element?.selector), (a, b) => a.outcome === b.outcome);
}

// Outcome is not reliable in entries loaded from disk, so fixed entries group without it.
function mergeFixed(all: readonly FixedEntry[]): FixedIssue[] {
  const ordered = all
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => Number(!isScreenReaderCheck(a.entry.checkId)) - Number(!isScreenReaderCheck(b.entry.checkId)) || a.index - b.index)
    .map(({ entry }) => entry);
  return mergeBy(ordered, (f) => mergeKey(f.ruleId, f.selector), () => true)
    .filter((g): g is [FixedEntry, ...FixedEntry[]] => g.length > 0)
    .map(([primary, ...rest]) => ({ ...primary, alsoFixed: rest.map(({ checkId, ruleId }) => ({ checkId, ruleId })) }));
}

function historyFor(group: readonly Issue[], diff: RunDiff | undefined): Exclude<HistoryStatus, "fixed"> | undefined {
  if (diff?.compared !== true) return undefined;
  const statuses = group.map((issue) => diff.byFingerprint[issue.fingerprint]);
  if (statuses.includes("still-open")) return "still-open";
  if (statuses.includes("new")) return "new";
  return undefined;
}

function toReportIssue(group: readonly [Issue, ...Issue[]], diff: RunDiff | undefined): ReportIssue {
  const [primary, ...rest] = group;
  const scs = new Set<string>(group.flatMap((issue) => issue.wcag));
  const { title, fix } = ruleText(primary.ruleId, primary.message, primary.expected);
  const history = historyFor(group, diff);
  return {
    issue: primary,
    severity: SEVERITIES[Math.min(...group.map(severityRank))] ?? primary.severity,
    alsoReportedBy: rest.map(({ checkId, ruleId, fingerprint }) => ({ checkId, ruleId, fingerprint })),
    ruleTitle: title,
    fix,
    ...(history !== undefined && { history }),
    criteria: WCAG21_AA.filter((c) => scs.has(c.sc)),
  };
}

function compareReportIssues(a: ReportIssue, b: ReportIssue): number {
  return (
    outcomeRank(a.issue) - outcomeRank(b.issue) ||
    severityRank(a) - severityRank(b) ||
    checkRank(a.issue) - checkRank(b.issue) ||
    cmp(a.issue.element?.selector ?? "", b.issue.element?.selector ?? "") ||
    cmp(a.issue.ruleId, b.issue.ruleId) ||
    cmp(a.issue.fingerprint, b.issue.fingerprint)
  );
}

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

// Entries come from a previous run on disk and may be malformed.
function toFixed(entry: unknown): FixedEntry | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const raw = entry as Record<string, unknown>;
  const ruleId = str(raw.ruleId);
  if (ruleId === undefined || ruleId === "") return undefined;
  const message = str(raw.message) ?? "";
  const element = raw.element;
  const selector = typeof element === "object" && element !== null ? str((element as Record<string, unknown>).selector) : undefined;
  return { ruleId, checkId: str(raw.checkId) ?? "", ruleTitle: ruleText(ruleId, message, undefined).title, message, selector };
}

function durationOf(meta: RunMeta): number | undefined {
  const ms = Date.parse(meta.finishedAt) - Date.parse(meta.startedAt);
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

function criterionStatus(sc: string, related: readonly ReportIssue[], covered: ReadonlySet<string>): CriterionStatus {
  if (ALWAYS_SATISFIED.has(sc)) return "always-satisfied";
  if (related.some((r) => r.issue.outcome === "fail")) return "fail";
  if (related.some((r) => r.issue.outcome === "needs-review")) return "needs-review";
  return covered.has(sc) ? "no-issues-found" : "not-checked";
}

export function buildReportModel(run: RunResult, diff?: RunDiff): ReportModel {
  const durationMs = durationOf(run.meta);
  const checks: ReportCheck[] = run.results.map((r) => ({
    checkId: r.checkId,
    status: r.status,
    ...(r.error !== undefined && { error: redactText(r.error) }),
    issueCount: r.issues.length,
    transcript: r.transcript,
  }));

  const issues = mergeIssues(run.results.flatMap((r) => r.issues))
    .filter((g): g is [Issue, ...Issue[]] => g.length > 0)
    .map((g) => toReportIssue(g, diff))
    .sort(compareReportIssues);

  const byOutcome = { fail: 0, needsReview: 0, advisory: 0 };
  const bySeverity: Record<Severity, number> = { critical: 0, serious: 0, moderate: 0, minor: 0 };
  for (const { issue, severity } of issues) {
    if (issue.outcome === "advisory") {
      byOutcome.advisory++;
      continue;
    }
    if (issue.outcome === "fail") byOutcome.fail++;
    else byOutcome.needsReview++;
    bySeverity[severity]++;
  }

  const pageLevel = run.meta.scope === undefined && run.meta.component !== true;
  const axeCoverage = pageLevel ? AXE_COVERAGE : AXE_COVERAGE.filter((sc) => !PAGE_LEVEL_CRITERIA.includes(sc));
  const covered = new Set<string>();
  const coverage = run.meta.keyboardOnly === true ? KEYBOARD_CHECK_COVERAGE : CHECK_COVERAGE;
  for (const r of run.results) {
    if (r.status !== "completed") continue;
    if (r.checkId === "axe") for (const sc of axeCoverage) covered.add(sc);
    for (const sc of coverage[r.checkId] ?? []) covered.add(sc);
  }

  const criteria: CriterionRow[] = WCAG21_AA.map((c) => {
    const issueIndexes: number[] = [];
    issues.forEach((r, i) => {
      if (r.criteria.some((rc) => rc.sc === c.sc)) issueIndexes.push(i);
    });
    const related = issueIndexes.map((i) => issues[i]).filter((r): r is ReportIssue => r !== undefined);
    const count = (outcome: Outcome) => related.filter((r) => r.issue.outcome === outcome).length;
    return {
      sc: c.sc,
      name: c.name,
      level: c.level,
      en301549: c.en301549,
      aodaRequired: c.aodaRequired,
      understandingUrl: c.understandingUrl,
      status: criterionStatus(c.sc, related, covered),
      failCount: count("fail"),
      needsReviewCount: count("needs-review"),
      advisoryCount: count("advisory"),
      issueIndexes,
    };
  });

  const needsReview: number[] = [];
  issues.forEach((r, i) => {
    if (r.issue.outcome === "needs-review") needsReview.push(i);
  });

  const notes: string[] = [];
  if (diff?.compared !== true) notes.push("History not compared: no previous run for this URL and scope");
  else if (diff.notCompared.length > 0) notes.push(`Checks not compared with the previous run: ${diff.notCompared.join(", ")}`);
  const capped = run.results.some(
    (r) => (r.checkId === "axe" || r.checkId === "links") && r.transcript.some((s) => s.result === "info" && CAP_PATTERN.test(s.action)),
  );
  if (capped) notes.push("Some checks cap results (axe 20 elements per rule), so new/fixed counts for capped rules may be approximate");

  const fixed =
    diff?.compared === true ? mergeFixed((diff.fixed as readonly unknown[]).map(toFixed).filter((f): f is FixedEntry => f !== undefined)) : [];

  return {
    meta: { ...run.meta, ...(durationMs !== undefined && { durationMs }) },
    checks,
    summary: {
      byOutcome,
      bySeverity,
      checksErrored: run.results.filter((r) => r.status === "errored").map((r) => r.checkId),
      checksSkipped: run.results.filter((r) => r.status === "skipped").map((r) => r.checkId),
      ...(diff?.compared === true && {
        history: {
          new: issues.filter((r) => r.history === "new").length,
          stillOpen: issues.filter((r) => r.history === "still-open").length,
          fixed: fixed.length,
        },
      }),
    },
    issues,
    fixed,
    cappedNotCompared: diff?.compared === true ? (diff.cappedNotCompared ?? 0) : 0,
    criteria,
    needsReview,
    notes,
  };
}
