import { describe, expect, it } from "vitest";
import { makeIssue } from "../checks/issue.js";
import { RUN_SCHEMA_VERSION, type CheckResult, type Issue, type RunResult } from "../types.js";
import { diffRuns } from "./diff.js";

const base = { message: "m", stepsToReproduce: ["Open the page"], transcriptRefs: [] };
const headingIssue = (selector: string) =>
  makeIssue("heading-empty", { ...base, element: { selector, html: "<h2></h2>", name: "", role: "heading" } });
const noMain = makeIssue("landmark-no-main", base);
const a = headingIssue("#a");
const b = headingIssue("#b");
const c = headingIssue("#c");

function completed(checkId: CheckResult["checkId"], issues: Issue[]): CheckResult {
  return { checkId, status: "completed", transcript: [], issues };
}

function makeRun(startedAt: string, results: CheckResult[], url = "https://www.bell.ca/plans"): RunResult {
  return {
    schemaVersion: RUN_SCHEMA_VERSION,
    meta: {
      toolVersion: "0.1.0",
      url,
      checks: results.map((r) => r.checkId),
      screenReader: { name: "NVDA", version: "2026.2" },
      browser: { name: "chromium", version: "1" },
      startedAt,
      finishedAt: startedAt,
    },
    results,
  };
}

const EARLIER = "2026-10-01T00:00:00.000Z";
const LATER = "2026-10-02T00:00:00.000Z";

describe("diffRuns", () => {
  it("is not compared when there is no previous run", () => {
    const diff = diffRuns(makeRun(LATER, [completed("headings", [a])]), undefined);
    expect(diff).toEqual({
      compared: false,
      byFingerprint: {},
      fixed: [],
      notCompared: [],
      counts: { new: 0, stillOpen: 0, fixed: 0 },
    });
  });

  it("marks new, still-open and fixed issues in a check completed in both runs", () => {
    const previous = makeRun(EARLIER, [completed("headings", [a, b])]);
    const current = makeRun(LATER, [completed("headings", [b, c])]);
    const diff = diffRuns(current, previous);
    expect(diff.compared).toBe(true);
    expect(diff.previousStartedAt).toBe(EARLIER);
    expect(diff.byFingerprint).toEqual({ [b.fingerprint]: "still-open", [c.fingerprint]: "new" });
    expect(diff.fixed).toEqual([a]);
    expect(diff.notCompared).toEqual([]);
    expect(diff.counts).toEqual({ new: 1, stillOpen: 1, fixed: 1 });
  });

  it("does not compare a check that errored in either run", () => {
    const errored: CheckResult = { checkId: "landmarks", status: "errored", error: "boom", transcript: [], issues: [] };
    const previous = makeRun(EARLIER, [completed("headings", [a]), completed("landmarks", [noMain])]);
    const current = makeRun(LATER, [completed("headings", [a]), errored]);
    const diff = diffRuns(current, previous);
    expect(diff.notCompared).toEqual(["landmarks"]);
    expect(diff.fixed).toEqual([]);
    expect(diff.byFingerprint).toEqual({ [a.fingerprint]: "still-open" });

    const reversed = diffRuns(makeRun(LATER, [completed("landmarks", [noMain])]), makeRun(EARLIER, [errored]));
    expect(reversed.notCompared).toEqual(["landmarks"]);
    expect(reversed.byFingerprint).toEqual({});
    expect(reversed.counts).toEqual({ new: 0, stillOpen: 0, fixed: 0 });
  });

  it("does not compare a check missing from the previous run", () => {
    const previous = makeRun(EARLIER, [completed("headings", [])]);
    const current = makeRun(LATER, [completed("headings", []), completed("landmarks", [noMain])]);
    const diff = diffRuns(current, previous);
    expect(diff.compared).toBe(true);
    expect(diff.notCompared).toEqual(["landmarks"]);
    expect(diff.byFingerprint).toEqual({});
    expect(diff.counts).toEqual({ new: 0, stillOpen: 0, fixed: 0 });
  });

  it("is not compared when the runs have different history keys", () => {
    const previous = makeRun(EARLIER, [completed("headings", [a])], "https://www.bell.ca/internet");
    const diff = diffRuns(makeRun(LATER, [completed("headings", [a])]), previous);
    expect(diff.compared).toBe(false);
    expect(diff.previousStartedAt).toBeUndefined();
    expect(diff.byFingerprint).toEqual({});
    expect(diff.fixed).toEqual([]);
    expect(diff.counts).toEqual({ new: 0, stillOpen: 0, fixed: 0 });
  });

  it("counts duplicate fingerprints within a check once", () => {
    const previous = makeRun(EARLIER, [completed("headings", [a, a, b, b])]);
    const current = makeRun(LATER, [completed("headings", [b, b, c, c])]);
    const diff = diffRuns(current, previous);
    expect(diff.fixed).toEqual([a]);
    expect(diff.counts).toEqual({ new: 1, stillOpen: 1, fixed: 1 });
  });

  it("does not count an issue as fixed when its rule is capped in the current run", () => {
    const capped = (issues: Issue[]): CheckResult => ({ ...completed("headings", issues), cappedRules: ["heading-empty"] });
    const previous = makeRun(EARLIER, [completed("headings", [a, b]), completed("landmarks", [noMain])]);
    const current = makeRun(LATER, [capped([b]), completed("landmarks", [])]);
    const diff = diffRuns(current, previous);
    expect(diff.fixed).toEqual([noMain]);
    expect(diff.cappedNotCompared).toBe(1);
    expect(diff.byFingerprint).toEqual({ [b.fingerprint]: "still-open" });
    expect(diff.counts).toEqual({ new: 0, stillOpen: 1, fixed: 1 });

    const cappedBefore = diffRuns(makeRun(LATER, [completed("headings", [])]), makeRun(EARLIER, [capped([a, a])]));
    expect(cappedBefore.fixed).toEqual([a]);
    expect(cappedBefore).not.toHaveProperty("cappedNotCompared");
  });

  it("does not mark an issue new when its rule was capped in the previous run", () => {
    const previous = makeRun(EARLIER, [{ ...completed("headings", [a]), cappedRules: ["heading-empty"] }, completed("landmarks", [])]);
    const current = makeRun(LATER, [completed("headings", [a, b, b]), completed("landmarks", [noMain])]);
    const diff = diffRuns(current, previous);
    expect(diff.byFingerprint).toEqual({ [a.fingerprint]: "still-open", [noMain.fingerprint]: "new" });
    expect(diff.cappedNotCompared).toBe(1);
    expect(diff.counts).toEqual({ new: 1, stillOpen: 1, fixed: 0 });
  });

  it("ignores malformed cappedRules from a previous run on disk and omits cappedNotCompared when zero", () => {
    const junk = { ...completed("headings", [a]), cappedRules: [7, null] } as unknown as CheckResult;
    const diff = diffRuns(makeRun(LATER, [completed("headings", [])]), makeRun(EARLIER, [junk]));
    expect(diff.fixed).toEqual([a]);
    expect(diff).not.toHaveProperty("cappedNotCompared");
    const notArray = { ...completed("headings", [a]), cappedRules: "heading-empty" } as unknown as CheckResult;
    expect(diffRuns(makeRun(LATER, [completed("headings", [])]), makeRun(EARLIER, [notArray])).fixed).toEqual([a]);
  });

  it("records a fingerprint named __proto__ as an own key", () => {
    const proto: Issue = { ...a, fingerprint: "__proto__" };
    const diff = diffRuns(makeRun(LATER, [completed("headings", [proto])]), makeRun(EARLIER, [completed("headings", [])]));
    expect(Object.keys(diff.byFingerprint)).toEqual(["__proto__"]);
    expect(diff.byFingerprint["__proto__"]).toBe("new");
    expect(diff.counts).toEqual({ new: 1, stillOpen: 0, fixed: 0 });
  });
});
