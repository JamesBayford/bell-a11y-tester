import axe from "axe-core";
import { describe, expect, it } from "vitest";
import { makeIssue, makeIssueFromRule } from "../checks/issue.js";
import type { RunDiff } from "../history/diff.js";
import { RULES } from "../rules/rules.js";
import { WCAG21_AA } from "../standards/wcag21.js";
import {
  RUN_SCHEMA_VERSION,
  type CheckResult,
  type Issue,
  type Outcome,
  type RuleDef,
  type RunResult,
  type ScId,
  type Severity,
  type TranscriptStep,
} from "../types.js";
import { AXE_COVERAGE, buildReportModel, EQUIVALENT_RULES } from "./model.js";

const base = { message: "m", stepsToReproduce: ["Open the page"], transcriptRefs: [] };
const el = (selector: string) => ({ selector, html: "<button></button>" });
const issue = (ruleId: string, selector?: string) =>
  makeIssue(ruleId, { ...base, ...(selector !== undefined && { element: el(selector) }) });

function axeIssue(id: string, opts: { outcome?: Outcome; severity?: Severity; wcag?: ScId[]; selector?: string } = {}): Issue {
  const rule: RuleDef = {
    id: `axe/${id}`,
    checkId: "axe",
    title: `axe ${id}`,
    outcome: opts.outcome ?? "fail",
    severity: opts.severity ?? "critical",
    wcag: opts.wcag ?? ["4.1.2"],
    fix: `fix ${id}`,
  };
  return makeIssueFromRule(rule, {
    message: `help ${id}`,
    expected: `description ${id}`,
    ...(opts.selector !== undefined && { element: el(opts.selector) }),
    stepsToReproduce: ["Open the page"],
    transcriptRefs: [],
  });
}

function result(checkId: CheckResult["checkId"], issues: Issue[], extra: Partial<CheckResult> = {}): CheckResult {
  return { checkId, status: "completed", transcript: [], issues, ...extra };
}

function makeRun(results: CheckResult[]): RunResult {
  return {
    schemaVersion: RUN_SCHEMA_VERSION,
    meta: {
      toolVersion: "0.1.0",
      url: "https://www.bell.ca/plans",
      checks: results.map((r) => r.checkId),
      screenReader: { name: "NVDA", version: "2026.2" },
      browser: { name: "chromium", version: "1" },
      startedAt: "2026-10-01T00:00:00.000Z",
      finishedAt: "2026-10-01T00:01:30.000Z",
    },
    results,
  };
}

function makeDiff(partial: Partial<RunDiff> = {}): RunDiff {
  return {
    compared: true,
    byFingerprint: {},
    fixed: [],
    notCompared: [],
    counts: { new: 0, stillOpen: 0, fixed: 0 },
    ...partial,
  };
}

const infoStep = (checkId: CheckResult["checkId"], action: string): TranscriptStep => ({
  index: 0,
  checkId,
  action,
  spoken: "",
  result: "info",
});

const noName = issue("focus-no-name", "#a");
const notVisible = issue("focus-not-visible", "#b");
const visualMismatch = issue("focus-order-visual-mismatch", "#c");
const headingEmpty = issue("heading-empty", "#h");
const headingDescriptive = issue("heading-descriptive");
const axeButtonName = axeIssue("button-name", { selector: "#a" });

describe("buildReportModel", () => {
  it("copies meta with duration and summarises checks and counts", () => {
    const model = buildReportModel(
      makeRun([
        result("tabOrder", [noName, notVisible, visualMismatch]),
        result("headings", [headingEmpty, headingDescriptive]),
        result("axe", [axeButtonName]),
      ]),
    );
    expect(model.meta.durationMs).toBe(90_000);
    expect(model.meta.url).toBe("https://www.bell.ca/plans");
    expect(model.checks.map((c) => [c.checkId, c.status, c.issueCount])).toEqual([
      ["tabOrder", "completed", 3],
      ["headings", "completed", 2],
      ["axe", "completed", 1],
    ]);
    expect(model.summary.byOutcome).toEqual({ fail: 2, needsReview: 2, advisory: 1 });
    expect(model.summary.bySeverity).toEqual({ critical: 1, serious: 1, moderate: 2, minor: 0 });
    expect(model.summary.history).toBeUndefined();
    expect(model.needsReview.map((i) => model.issues[i]?.issue.ruleId)).toEqual(["focus-order-visual-mismatch", "heading-descriptive"]);
  });

  it("sorts by outcome, severity, check order, then selector", () => {
    const model = buildReportModel(
      makeRun([
        result("headings", [issue("heading-empty", "#z"), headingDescriptive, issue("heading-empty", "#y")]),
        result("tabOrder", [visualMismatch, notVisible, noName]),
      ]),
    );
    expect(model.issues.map((r) => [r.issue.ruleId, r.issue.element?.selector])).toEqual([
      ["focus-no-name", "#a"],
      ["focus-not-visible", "#b"],
      ["focus-order-visual-mismatch", "#c"],
      ["heading-descriptive", undefined],
      ["heading-empty", "#y"],
      ["heading-empty", "#z"],
    ]);
  });

  describe("merging", () => {
    it("merges a screen-reader issue with an equivalent axe issue on the same element", () => {
      const model = buildReportModel(makeRun([result("axe", [axeButtonName]), result("tabOrder", [noName])]));
      expect(model.issues).toHaveLength(1);
      expect(model.issues[0]?.issue).toBe(noName);
      expect(model.issues[0]?.alsoReportedBy).toEqual([
        { checkId: "axe", ruleId: "axe/button-name", fingerprint: axeButtonName.fingerprint },
      ]);
      expect(model.summary.byOutcome).toEqual({ fail: 1, needsReview: 0, advisory: 0 });
    });

    it("does not merge different selectors", () => {
      const model = buildReportModel(makeRun([result("tabOrder", [noName]), result("axe", [axeIssue("button-name", { selector: "#other" })])]));
      expect(model.issues).toHaveLength(2);
      expect(model.issues.every((r) => r.alsoReportedBy.length === 0)).toBe(true);
    });

    it("does not merge different outcomes", () => {
      const review = axeIssue("button-name", { selector: "#a", outcome: "needs-review" });
      const model = buildReportModel(makeRun([result("tabOrder", [noName]), result("axe", [review])]));
      expect(model.issues).toHaveLength(2);
    });

    it("does not merge rules that are not listed as equivalent", () => {
      const contrast = axeIssue("color-contrast", { selector: "#a", wcag: ["1.4.3"] });
      const model = buildReportModel(makeRun([result("tabOrder", [noName]), result("axe", [contrast])]));
      expect(model.issues).toHaveLength(2);
    });

    it("merges only the equivalent pair among three issues on one element and takes the highest severity", () => {
      const seriousNoName = { ...noName, severity: "serious" as const };
      const nested = axeIssue("nested-interactive", { selector: "#a", severity: "serious" });
      const model = buildReportModel(makeRun([result("tabOrder", [seriousNoName]), result("axe", [axeButtonName, nested])]));
      expect(model.issues).toHaveLength(2);
      const merged = model.issues.find((r) => r.issue.ruleId === "focus-no-name");
      expect(merged?.issue).toBe(seriousNoName);
      expect(merged?.severity).toBe("critical");
      expect(merged?.alsoReportedBy.map((r) => r.ruleId)).toEqual(["axe/button-name"]);
      const alone = model.issues.find((r) => r.issue.ruleId === "axe/nested-interactive");
      expect(alone).toMatchObject({ severity: "serious", alsoReportedBy: [] });
      expect(model.summary.bySeverity).toEqual({ critical: 1, serious: 1, moderate: 0, minor: 0 });
    });

    it("never merges issues from the same check", () => {
      const linkName = axeIssue("link-name", { selector: "#a" });
      const model = buildReportModel(makeRun([result("tabOrder", [noName]), result("axe", [axeButtonName, linkName])]));
      expect(model.issues).toHaveLength(2);
      expect(model.issues.find((r) => r.issue.ruleId === "focus-no-name")?.alsoReportedBy).toHaveLength(1);
      expect(buildReportModel(makeRun([result("axe", [axeButtonName, linkName])])).issues).toHaveLength(2);
    });

    it("does not merge issues without an element unless both rules are page-level equivalents", () => {
      const pageLevel = axeIssue("page-review", { outcome: "needs-review", severity: "moderate", wcag: ["2.4.6"] });
      const model = buildReportModel(makeRun([result("headings", [headingDescriptive]), result("axe", [pageLevel])]));
      expect(model.issues).toHaveLength(2);

      const noMain = issue("landmark-no-main");
      const oneMain = axeIssue("landmark-one-main", { outcome: "advisory", severity: "moderate", wcag: [], selector: "html" });
      const pageModel = buildReportModel(makeRun([result("axe", [oneMain]), result("landmarks", [noMain])]));
      expect(pageModel.issues).toHaveLength(1);
      expect(pageModel.issues[0]?.issue).toBe(noMain);
      expect(pageModel.issues[0]?.alsoReportedBy.map((r) => r.ruleId)).toEqual(["axe/landmark-one-main"]);
    });

    it("merges page-title-missing with axe/document-title into one page-level issue", () => {
      const missing = issue("page-title-missing");
      const docTitle = axeIssue("document-title", { severity: "serious", wcag: ["2.4.2"], selector: "html" });
      const model = buildReportModel(makeRun([result("axe", [docTitle]), result("headings", [missing])]));
      expect(model.issues).toHaveLength(1);
      expect(model.issues[0]?.issue).toBe(missing);
      expect(model.issues[0]?.alsoReportedBy.map((r) => r.ruleId)).toEqual(["axe/document-title"]);
      expect(model.summary.byOutcome).toEqual({ fail: 1, needsReview: 0, advisory: 0 });
    });

    it("prefers the screen-reader check as primary even when the other issue is more severe", () => {
      const axeEmpty = axeIssue("empty-heading", { selector: "#h", outcome: "advisory", severity: "critical", wcag: [] });
      const model = buildReportModel(makeRun([result("axe", [axeEmpty]), result("headings", [headingEmpty])]));
      expect(model.issues).toHaveLength(1);
      expect(model.issues[0]?.issue).toBe(headingEmpty);
      expect(model.issues[0]?.severity).toBe("critical");
      expect(model.summary.bySeverity).toEqual({ critical: 0, serious: 0, moderate: 0, minor: 0 });
    });

    it("lists only known catalogue rules or enabled axe rules we run as equivalents", () => {
      const runTags = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
      const axeIds = axe
        .getRules()
        .filter((r) => r.tags.some((t) => runTags.includes(t)) && !r.tags.some((t) => t === "experimental" || t === "deprecated"))
        .map((r) => `axe/${r.ruleId}`);
      const known = new Set([...RULES.map((r) => r.id), ...axeIds]);
      for (const id of EQUIVALENT_RULES.flat()) expect(known.has(id), id).toBe(true);
    });
  });

  it("maps history status, preferring still-open across merged fingerprints", () => {
    const run = makeRun([result("tabOrder", [noName, notVisible, visualMismatch]), result("axe", [axeButtonName])]);
    const diff = makeDiff({
      byFingerprint: { [noName.fingerprint]: "new", [axeButtonName.fingerprint]: "still-open", [notVisible.fingerprint]: "new" },
      counts: { new: 2, stillOpen: 1, fixed: 0 },
    });
    const model = buildReportModel(run, diff);
    const byRule = new Map(model.issues.map((r) => [r.issue.ruleId, r]));
    expect(byRule.get("focus-no-name")?.history).toBe("still-open");
    expect(byRule.get("focus-not-visible")?.history).toBe("new");
    expect(byRule.get("focus-order-visual-mismatch")?.history).toBeUndefined();
    expect(model.summary.history).toEqual({ new: 1, stillOpen: 1, fixed: 0 });

    const notCompared = buildReportModel(run, makeDiff({ compared: false, byFingerprint: { [noName.fingerprint]: "new" } }));
    expect(notCompared.issues.every((r) => r.history === undefined)).toBe(true);
    expect(notCompared.summary.history).toBeUndefined();
  });

  it("counts merged duplicates once in history totals and counts kept fixed entries", () => {
    const run = makeRun([result("tabOrder", [noName]), result("axe", [axeButtonName])]);
    const diff = makeDiff({
      byFingerprint: { [noName.fingerprint]: "new", [axeButtonName.fingerprint]: "new" },
      fixed: [headingEmpty, { ruleId: 7 } as unknown as Issue],
      counts: { new: 2, stillOpen: 0, fixed: 2 },
    });
    const model = buildReportModel(run, diff);
    expect(model.issues).toHaveLength(1);
    expect(model.summary.history).toEqual({ new: 1, stillOpen: 0, fixed: 1 });
  });

  it("type-guards malformed fixed entries and drops those without a rule id", () => {
    const fixed = [
      headingEmpty,
      { ruleId: "axe/x", checkId: "axe", message: 42, element: { selector: 7 } },
      null,
      "junk",
      { ruleId: 5, message: "gone" },
      { ruleId: "", message: "blank" },
    ] as unknown as Issue[];
    const model = buildReportModel(makeRun([result("headings", [])]), makeDiff({ fixed }));
    expect(model.fixed).toEqual([
      { ruleId: "heading-empty", checkId: "headings", ruleTitle: "Heading has no text", message: "m", selector: "#h", alsoFixed: [] },
      { ruleId: "axe/x", checkId: "axe", ruleTitle: "", message: "", selector: undefined, alsoFixed: [] },
    ]);
  });

  it("groups fixed entries that would have merged and counts each group once", () => {
    const run = makeRun([result("tabOrder", []), result("axe", [])]);
    const model = buildReportModel(run, makeDiff({ fixed: [axeButtonName, noName], counts: { new: 0, stillOpen: 0, fixed: 2 } }));
    expect(model.fixed).toHaveLength(1);
    expect(model.fixed[0]).toMatchObject({
      ruleId: "focus-no-name",
      checkId: "tabOrder",
      selector: "#a",
      alsoFixed: [{ checkId: "axe", ruleId: "axe/button-name" }],
    });
    expect(model.summary.history).toEqual({ new: 0, stillOpen: 0, fixed: 1 });
  });

  it("groups fixed entries regardless of outcome but not across selectors", () => {
    const review = axeIssue("button-name", { selector: "#a", outcome: "needs-review" });
    const other = axeIssue("button-name", { selector: "#other" });
    const model = buildReportModel(makeRun([result("axe", [])]), makeDiff({ fixed: [noName, review, other] }));
    expect(model.fixed.map((f) => [f.ruleId, f.selector, f.alsoFixed.length])).toEqual([
      ["focus-no-name", "#a", 1],
      ["axe/button-name", "#other", 0],
    ]);
    expect(model.summary.history?.fixed).toBe(2);
  });

  it("carries the capped-not-compared count only when history was compared", () => {
    const run = makeRun([result("axe", [])]);
    expect(buildReportModel(run, makeDiff({ cappedNotCompared: 2 })).cappedNotCompared).toBe(2);
    expect(buildReportModel(run, makeDiff()).cappedNotCompared).toBe(0);
    expect(buildReportModel(run, makeDiff({ compared: false, cappedNotCompared: 2 })).cappedNotCompared).toBe(0);
    expect(buildReportModel(run).cappedNotCompared).toBe(0);
  });

  describe("criteria", () => {
    const row = (model: ReturnType<typeof buildReportModel>, sc: string) => model.criteria.find((c) => c.sc === sc);

    it("lists every WCAG 2.1 A/AA criterion in order with statuses from completed checks", () => {
      const model = buildReportModel(
        makeRun([result("tabOrder", [noName, visualMismatch]), result("headings", [headingEmpty])]),
      );
      expect(model.criteria.map((c) => c.sc)).toEqual(WCAG21_AA.map((c) => c.sc));
      const nameRoleValue = row(model, "4.1.2");
      expect(nameRoleValue).toMatchObject({ status: "fail", failCount: 1, needsReviewCount: 0, advisoryCount: 0 });
      expect(nameRoleValue?.issueIndexes.map((i) => model.issues[i]?.issue.ruleId)).toEqual(["focus-no-name"]);
      expect(nameRoleValue).toMatchObject({ name: "Name, Role, Value", level: "A", en301549: "9.4.1.2", aodaRequired: true });
      expect(row(model, "2.4.3")).toMatchObject({ status: "needs-review", needsReviewCount: 1 });
      expect(row(model, "1.3.1")).toMatchObject({ status: "not-checked", advisoryCount: 1, failCount: 0 });
      expect(row(model, "2.4.7")?.status).toBe("no-issues-found");
      expect(row(model, "2.1.2")?.status).toBe("no-issues-found");
      expect(row(model, "2.1.1")?.status).toBe("not-checked");
      expect(row(model, "1.4.3")).toMatchObject({ status: "not-checked", issueIndexes: [] });
    });

    it("uses the explicit axe coverage list and treats 4.1.1 as always satisfied", () => {
      const parsing = axeIssue("duplicate-id", { selector: "#d", wcag: ["4.1.1"] });
      const model = buildReportModel(makeRun([result("axe", [parsing])]));
      expect(row(model, "4.1.1")).toMatchObject({ status: "always-satisfied", failCount: 1 });
      expect(row(model, "1.4.3")?.status).toBe("no-issues-found");
      expect(row(model, "4.1.2")?.status).toBe("no-issues-found");
      expect(row(model, "1.2.2")?.status).toBe("not-checked");
      expect(row(model, "3.3.4")?.status).toBe("not-checked");
    });

    it("marks 1.3.1, 1.3.4 and other axe-tagged criteria outside the coverage list not-checked when only axe completed", () => {
      const model = buildReportModel(makeRun([result("axe", [])]));
      for (const sc of ["1.3.1", "1.3.4", "1.3.5", "1.4.4", "1.4.12", "2.1.1", "3.1.2", "3.3.2"]) {
        expect(row(model, sc)?.status, sc).toBe("not-checked");
      }
    });

    it("does not count page-level criteria as axe coverage for a scoped run", () => {
      const unscoped = makeRun([result("axe", [])]);
      for (const sc of ["2.4.1", "2.4.2", "3.1.1"]) expect(row(buildReportModel(unscoped), sc)?.status, sc).toBe("no-issues-found");
      const scoped = buildReportModel({ ...unscoped, meta: { ...unscoped.meta, scope: "#main" } });
      for (const sc of ["2.4.1", "2.4.2", "3.1.1"]) expect(row(scoped, sc)?.status, sc).toBe("not-checked");
      expect(row(scoped, "4.1.2")?.status).toBe("no-issues-found");
    });

    it("keeps criteria covered only by advisory rules not-checked, even with an advisory issue", () => {
      const clean = buildReportModel(makeRun([result("landmarks", []), result("links", [])]));
      expect(row(clean, "2.4.1")?.status).toBe("not-checked");
      const withAdvisory = buildReportModel(makeRun([result("landmarks", [issue("landmark-no-main")])]));
      expect(row(withAdvisory, "2.4.1")).toMatchObject({ status: "not-checked", advisoryCount: 1 });
    });

    it("backs every axe-covered criterion with an enabled axe rule tagged for it", () => {
      const rules = axe
        .getRules(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
        .filter((r) => !r.tags.some((t) => t.includes("experimental") || t.includes("deprecated")));
      for (const sc of AXE_COVERAGE) {
        const tag = `wcag${sc.replaceAll(".", "")}`;
        expect(rules.some((r) => r.tags.includes(tag)), sc).toBe(true);
      }
      for (const sc of ["1.3.1", "1.3.4", "1.3.5", "1.4.4", "1.4.12", "2.1.1", "2.4.3", "2.4.7", "3.1.2", "3.3.2", "4.1.3"]) {
        expect(AXE_COVERAGE, sc).not.toContain(sc);
      }
    });

    it("does not count errored or skipped checks as coverage", () => {
      const model = buildReportModel(
        makeRun([result("axe", [], { status: "errored", error: "boom" }), result("tabOrder", [], { status: "skipped" })]),
      );
      expect(row(model, "1.4.3")?.status).toBe("not-checked");
      expect(row(model, "2.4.7")?.status).toBe("not-checked");
    });
  });

  it("lists errored and skipped checks", () => {
    const model = buildReportModel(
      makeRun([
        result("headings", []),
        result("landmarks", [], { status: "errored", error: "boom" }),
        result("forms", [], { status: "skipped" }),
      ]),
    );
    expect(model.summary.checksErrored).toEqual(["landmarks"]);
    expect(model.summary.checksSkipped).toEqual(["forms"]);
    expect(model.checks.find((c) => c.checkId === "landmarks")?.error).toBe("boom");
    expect(model.checks.find((c) => c.checkId === "headings")).not.toHaveProperty("error");
  });

  it("redacts URLs quoted in check errors", () => {
    const model = buildReportModel(
      makeRun([result("axe", [], { status: "errored", error: "page.goto: net::ERR_FAILED at https://u:p@bell.example/x?token=s3cr3t#f" })]),
    );
    const error = model.checks.find((c) => c.checkId === "axe")?.error ?? "";
    expect(error).toContain("https://bell.example/x");
    expect(error).not.toMatch(/s3cr3t|token|u:p@/);
  });

  it("falls back for unknown rule ids, uses axe text for axe rules, and drops unknown criteria", () => {
    const unknownRule: RuleDef = {
      id: "custom-unknown",
      checkId: "widgets",
      title: "t",
      outcome: "fail",
      severity: "serious",
      wcag: ["4.1.2", "9.9.9"],
      fix: "f",
    };
    const unknown = makeIssueFromRule(unknownRule, { ...base, element: el("#u") });
    const contrast = axeIssue("color-contrast", { selector: "#c", wcag: ["1.4.3"] });
    const model = buildReportModel(makeRun([result("widgets", [unknown]), result("axe", [contrast])]));
    const byRule = new Map(model.issues.map((r) => [r.issue.ruleId, r]));
    expect(byRule.get("custom-unknown")).toMatchObject({ ruleTitle: "custom-unknown", fix: "" });
    expect(byRule.get("custom-unknown")?.criteria.map((c) => c.sc)).toEqual(["4.1.2"]);
    expect(byRule.get("axe/color-contrast")).toMatchObject({ ruleTitle: "help color-contrast", fix: "description color-contrast" });
    expect(model.criteria.some((c) => c.sc === "9.9.9")).toBe(false);
  });

  describe("notes", () => {
    const historyNote = "History not compared: no previous run for this URL and scope";
    const capNote = "Some checks cap results (axe 20 elements per rule), so new/fixed counts for capped rules may be approximate";

    it("notes a missing previous run with or without a diff", () => {
      const run = makeRun([result("headings", [])]);
      expect(buildReportModel(run).notes).toEqual([historyNote]);
      expect(buildReportModel(run, makeDiff({ compared: false })).notes).toEqual([historyNote]);
      expect(buildReportModel(run, makeDiff()).notes).toEqual([]);
    });

    it("notes checks not compared with the previous run", () => {
      const model = buildReportModel(makeRun([result("headings", [])]), makeDiff({ notCompared: ["links", "axe"] }));
      expect(model.notes).toEqual(["Checks not compared with the previous run: links, axe"]);
    });

    it("notes capped axe or links results", () => {
      const axeCapped = result("axe", [], { transcript: [infoStep("axe", "axe rule color-contrast: 3 more elements not listed")] });
      expect(buildReportModel(makeRun([axeCapped]), makeDiff()).notes).toEqual([capNote]);
      const linksCapped = result("links", [], { transcript: [infoStep("links", "12 more links not checked (limit 200)")] });
      expect(buildReportModel(makeRun([linksCapped]), makeDiff()).notes).toEqual([capNote]);
      const linksStopped = result("links", [], { transcript: [infoStep("links", "Stopped checking links after 60 s; 4 URLs not checked")] });
      expect(buildReportModel(makeRun([linksStopped]), makeDiff()).notes).toEqual([capNote]);
      const uncapped = result("axe", [], { transcript: [infoStep("axe", "0 violations, 0 needing review")] });
      expect(buildReportModel(makeRun([uncapped]), makeDiff()).notes).toEqual([]);
    });
  });
});
