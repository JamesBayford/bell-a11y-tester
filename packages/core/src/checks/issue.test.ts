import { describe, expect, it } from "vitest";
import type { ElementExpectation } from "../ax/buildExpectations.js";
import { getRule } from "../rules/rules.js";
import { elementRef, makeIssue, makeIssueFromRule } from "./issue.js";

const base = { stepsToReproduce: ["Open the page"], transcriptRefs: [0] };
const element = { selector: "#plans", html: "<h2 id=\"plans\">", name: "Our  Plans", role: "heading" };

describe("makeIssue", () => {
  it("copies outcome, severity, wcag and checkId from the rule", () => {
    const issue = makeIssue("heading-not-announced", { ...base, message: "m", element });
    expect(issue).toMatchObject({
      ruleId: "heading-not-announced",
      checkId: "headings",
      outcome: "fail",
      severity: "serious",
      wcag: ["1.3.1"],
      message: "m",
      element,
      stepsToReproduce: base.stepsToReproduce,
      transcriptRefs: [0],
    });
    expect(issue.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  });

  it("rejects unknown rule ids", () => {
    expect(() => makeIssue("nope", { ...base, message: "m" })).toThrow(/Unknown rule id/);
  });

  it("fingerprint is stable across calls", () => {
    const a = makeIssue("heading-empty", { ...base, message: "m", element });
    const b = makeIssue("heading-empty", { ...base, message: "m", element });
    expect(a.fingerprint).toBe(b.fingerprint);
  });

  it("fingerprint differs by rule, selector and name", () => {
    const fp = (ruleId: string, el: typeof element) => makeIssue(ruleId, { ...base, message: "m", element: el }).fingerprint;
    const original = fp("heading-empty", element);
    expect(fp("heading-level-skipped", element)).not.toBe(original);
    expect(fp("heading-empty", { ...element, selector: "#other" })).not.toBe(original);
    expect(fp("heading-empty", { ...element, name: "Other plans" })).not.toBe(original);
  });

  it("fingerprint ignores message wording, name case and whitespace when an element is present", () => {
    const a = makeIssue("heading-empty", { ...base, message: "first wording", element });
    const b = makeIssue("heading-empty", { ...base, message: "second wording", element: { ...element, name: " our plans " } });
    expect(a.fingerprint).toBe(b.fingerprint);
  });

  it("page-level fingerprint uses the rule id only", () => {
    const a = makeIssue("heading-no-h1", { ...base, message: "one" });
    const b = makeIssue("heading-no-h1", { ...base, message: "two" });
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(makeIssue("heading-descriptive", { ...base, message: "one" }).fingerprint).not.toBe(a.fingerprint);
  });
});

describe("makeIssueFromRule", () => {
  it("produces the same issue as makeIssue for a catalogued rule", () => {
    const fields = { ...base, message: "m", element };
    expect(makeIssueFromRule(getRule("heading-empty"), fields)).toEqual(makeIssue("heading-empty", fields));
  });

  it("uses the given rule for run-time rules not in the catalogue", () => {
    const rule = {
      id: "axe/image-alt",
      checkId: "axe" as const,
      title: "Images must have alternative text",
      outcome: "fail" as const,
      severity: "critical" as const,
      wcag: ["1.1.1" as const],
      fix: "Add alt text",
    };
    const issue = makeIssueFromRule(rule, { ...base, message: "m", element });
    expect(issue).toMatchObject({ ruleId: "axe/image-alt", checkId: "axe", outcome: "fail", severity: "critical", wcag: ["1.1.1"] });
    expect(issue.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(issue.fingerprint).not.toBe(makeIssue("heading-empty", { ...base, message: "m", element }).fingerprint);
  });
});

describe("elementRef", () => {
  it("keeps selector, html, name and role only", () => {
    const e: ElementExpectation = {
      ...element,
      level: 2,
      states: [],
      focusable: false,
      tabbable: false,
      hidden: false,
      rect: { x: 0, y: 0, width: 1, height: 1 },
    };
    expect(elementRef(e)).toEqual(element);
  });
});
