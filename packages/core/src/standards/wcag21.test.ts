import { describe, expect, it } from "vitest";
import { WCAG21_AA, getCriterion, isWcag21AA } from "./wcag21.js";

const ADDED_IN_21 = ["1.3.4", "1.3.5", "1.4.10", "1.4.11", "1.4.12", "1.4.13", "2.1.4", "2.5.1", "2.5.2", "2.5.3", "2.5.4", "4.1.3"];

function compareSc(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

describe("WCAG21_AA catalog", () => {
  it("has 50 criteria: 30 A and 20 AA", () => {
    expect(WCAG21_AA).toHaveLength(50);
    expect(WCAG21_AA.filter((c) => c.level === "A")).toHaveLength(30);
    expect(WCAG21_AA.filter((c) => c.level === "AA")).toHaveLength(20);
  });

  it("has unique SCs in ascending numeric order", () => {
    const ids = WCAG21_AA.map((c) => c.sc);
    expect(new Set(ids).size).toBe(ids.length);
    for (let i = 1; i < ids.length; i++) {
      expect(compareSc(ids[i - 1] as string, ids[i] as string), `${ids[i - 1]} < ${ids[i]}`).toBeLessThan(0);
    }
  });

  it("marks exactly the 12 SCs added in 2.1", () => {
    const added = WCAG21_AA.filter((c) => c.introducedIn === "2.1").map((c) => c.sc);
    expect(added).toEqual(ADDED_IN_21);
  });

  it("marks 36 AODA-required SCs and exempts 1.2.4/1.2.5", () => {
    expect(WCAG21_AA.filter((c) => c.aodaRequired)).toHaveLength(36);
    expect(getCriterion("1.2.4")?.aodaRequired).toBe(false);
    expect(getCriterion("1.2.5")?.aodaRequired).toBe(false);
  });

  it.each([
    ["1.4.10", "9.1.4.10"],
    ["4.1.3", "9.4.1.3"],
    ["4.1.1", "9.4.1.1"],
    ["1.1.1", "9.1.1.1"],
  ])("maps %s to EN 301 549 clause %s", (sc, clause) => {
    expect(getCriterion(sc)?.en301549).toBe(clause);
  });

  it("has well-formed Understanding URLs", () => {
    for (const c of WCAG21_AA) {
      expect(c.understandingUrl).toMatch(/^https:\/\/www\.w3\.org\/WAI\/WCAG21\/Understanding\/[a-z0-9-]+\.html$/);
    }
  });

  it.each([
    ["1.1.1", "Non-text Content", "non-text-content"],
    ["1.4.3", "Contrast (Minimum)", "contrast-minimum"],
    ["2.4.7", "Focus Visible", "focus-visible"],
    ["4.1.3", "Status Messages", "status-messages"],
  ])("%s is %s (%s)", (sc, name, slug) => {
    const c = getCriterion(sc);
    expect(c?.name).toBe(name);
    expect(c?.understandingUrl).toBe(`https://www.w3.org/WAI/WCAG21/Understanding/${slug}.html`);
  });
});

describe("lookup helpers", () => {
  it("getCriterion returns undefined for unknown or AAA SCs", () => {
    expect(getCriterion("9.9.9")).toBeUndefined();
    expect(getCriterion("1.4.6")).toBeUndefined();
  });

  it("isWcag21AA accepts A/AA SCs only", () => {
    expect(isWcag21AA("4.1.1")).toBe(true);
    expect(isWcag21AA("2.5.5")).toBe(false);
    expect(isWcag21AA("nope")).toBe(false);
  });
});
