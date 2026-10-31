import { createHash } from "node:crypto";
import type { ElementExpectation } from "../ax/buildExpectations.js";
import { getRule } from "../rules/rules.js";
import type { ElementRef, Issue, RuleDef } from "../types.js";

export interface IssueFields {
  message: string;
  element?: ElementRef;
  expected?: string;
  actual?: string;
  stepsToReproduce: readonly string[];
  transcriptRefs: readonly number[];
}

const normalize = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

// Changing this formula changes every fingerprint and breaks comparison with earlier runs.
// Page-level issues use the rule id only; history is already keyed by URL and scope.
function fingerprint(ruleId: string, element: ElementRef | undefined): string {
  const parts = element === undefined ? [ruleId] : [ruleId, element.selector, normalize(element.name ?? "")];
  return createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 16);
}

export function makeIssue(ruleId: string, fields: IssueFields): Issue {
  return makeIssueFromRule(getRule(ruleId), fields);
}

/** For rules built at run time (e.g. axe) that are not in the static catalogue. */
export function makeIssueFromRule(rule: RuleDef, fields: IssueFields): Issue {
  return {
    ruleId: rule.id,
    checkId: rule.checkId,
    outcome: rule.outcome,
    severity: rule.severity,
    wcag: rule.wcag,
    fingerprint: fingerprint(rule.id, fields.element),
    ...fields,
  };
}

export function elementRef(e: ElementExpectation): ElementRef {
  return { selector: e.selector, html: e.html, name: e.name, role: e.role };
}
