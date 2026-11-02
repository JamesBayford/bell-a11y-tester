import { describe, expect, it } from "vitest";
import { CHECK_IDS, OUTCOMES, SEVERITIES } from "../types.js";
import { isWcag21AA } from "../standards/wcag21.js";
import { RULES, getRule } from "./rules.js";

describe("RULES registry", () => {
  it("has 54 rules: 21 fail, 23 advisory, 10 needs-review", () => {
    expect(RULES).toHaveLength(54);
    expect(RULES.filter((r) => r.outcome === "fail")).toHaveLength(21);
    expect(RULES.filter((r) => r.outcome === "advisory")).toHaveLength(23);
    expect(RULES.filter((r) => r.outcome === "needs-review")).toHaveLength(10);
  });

  it("has unique kebab-case ids", () => {
    const ids = RULES.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
  });

  it("only cites SCs from the WCAG 2.1 A/AA catalog", () => {
    for (const r of RULES) for (const sc of r.wcag) expect(isWcag21AA(sc), `${r.id} -> ${sc}`).toBe(true);
  });

  it("requires at least one SC for fail and needs-review rules", () => {
    for (const r of RULES.filter((x) => x.outcome !== "advisory")) expect(r.wcag.length, r.id).toBeGreaterThan(0);
  });

  it("uses valid checkId, outcome and severity with non-empty title and fix", () => {
    for (const r of RULES) {
      expect(CHECK_IDS).toContain(r.checkId);
      expect(OUTCOMES).toContain(r.outcome);
      expect(SEVERITIES).toContain(r.severity);
      expect(r.title.trim(), r.id).not.toBe("");
      expect(r.fix.trim(), r.id).not.toBe("");
    }
  });
});

describe("getRule", () => {
  it("returns a known rule", () => {
    expect(getRule("keyboard-trap").wcag).toEqual(["2.1.2"]);
  });

  it("splits radio arrow keys into a 2.1.1 fail and an advisory", () => {
    expect(getRule("radio-arrow-keys")).toMatchObject({ outcome: "fail", wcag: ["2.1.1"] });
    expect(getRule("radio-arrow-keys-missing")).toMatchObject({ outcome: "advisory", wcag: [], title: "Radio group does not support arrow keys" });
  });

  it("throws listing the unknown id", () => {
    expect(() => getRule("no-such-rule")).toThrow(/no-such-rule/);
  });
});
