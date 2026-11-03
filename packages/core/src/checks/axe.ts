import axe from "axe-core";
import { uniqueSelectorSource } from "../ax/selector.js";
import { snippetSource } from "../ax/snippet.js";
import type { Session } from "../runner/session.js";
import { isWcag21AA } from "../standards/wcag21.js";
import { SEVERITIES, type CheckResult, type Issue, type Outcome, type RuleDef, type ScId, type Severity, type TranscriptStep } from "../types.js";
import { makeIssueFromRule } from "./issue.js";

export interface AxeOptions {
  /** Default 20. */
  maxNodesPerRule?: number;
  /** Default 60_000. */
  timeoutMs?: number;
}

export interface AxeNode {
  selector: string;
  html: string;
  failureSummary: string;
}

export interface AxeRuleResult {
  id: string;
  impact: string | null;
  tags: string[];
  help: string;
  helpUrl: string;
  description: string;
  total: number;
  nodes: AxeNode[];
}

/** Serializable result of the in-page run; page-controlled, so validated in Node. */
export interface AxePageResult {
  hasFrames: boolean;
  violations: AxeRuleResult[];
  incomplete: AxeRuleResult[];
}

const MAX_NODES = 20;
const TIMEOUT_MS = 60_000;
const MAX_TEXT = 300;
const WCAG_TAG = /^wcag(\d)(\d)(\d+)$/;
const RULE_ID = /^[a-z0-9-]+$/;
const RUN_OPTIONS = {
  runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"] },
  // Covered by the landmarks check with screen-reader-aware exemptions.
  rules: { region: { enabled: false } },
  resultTypes: ["violations", "incomplete"],
  elementRef: true,
  iframes: false,
};

// Called with (scopeSelector or null, axe options, max nodes per rule); resolves to an AxePageResult.
const RUN_FN = `function (scopeSel, options, maxNodes) {
  var uniqueSelector = (${uniqueSelectorSource});
  var snippet = (${snippetSource});
  var root = scopeSel === null ? document : document.querySelector(scopeSel);
  var context = scopeSel === null ? document : { include: [scopeSel] };
  function hasFrames(node) {
    if (node.shadowRoot && hasFrames(node.shadowRoot)) return true;
    if (node.querySelector("iframe, frame") !== null) return true;
    var all = node.querySelectorAll("*");
    for (var i = 0; i < all.length; i++) {
      if (all[i].shadowRoot && hasFrames(all[i].shadowRoot)) return true;
    }
    return false;
  }
  function map(rules) {
    return rules.map(function (r) {
      return {
        id: r.id,
        impact: r.impact || null,
        tags: r.tags,
        help: r.help,
        helpUrl: r.helpUrl,
        description: r.description,
        total: r.nodes.length,
        nodes: r.nodes.slice(0, maxNodes).map(function (n) {
          var el = n.element;
          return {
            selector: uniqueSelector(el),
            html: snippet(el),
            failureSummary: n.failureSummary || ""
          };
        })
      };
    });
  }
  return window.axe.run(context, options).then(function (res) {
    return {
      hasFrames: hasFrames(root),
      violations: map(res.violations),
      incomplete: map(res.incomplete)
    };
  });
}`;

/** WCAG 2.1 A/AA success criteria named by axe tags such as "wcag143"; other tags (including 2.2-only SCs) are dropped. */
export function wcagFromTags(tags: readonly string[]): ScId[] {
  const out: ScId[] = [];
  for (const tag of tags) {
    const m = WCAG_TAG.exec(tag);
    if (m === null) continue;
    const sc = `${m[1]}.${m[2]}.${m[3]}`;
    if (isWcag21AA(sc) && !out.includes(sc)) out.push(sc);
  }
  return out;
}

const toSeverity = (impact: string | null): Severity => SEVERITIES.find((s) => s === impact) ?? "moderate";

const clip = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= MAX_TEXT ? flat : `${flat.slice(0, MAX_TEXT - 1)}\u2026`;
};

const safeHelpUrl = (raw: string): string | undefined => {
  if (!raw.startsWith("https://dequeuniversity.com/")) return undefined;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.hostname === "dequeuniversity.com" ? raw : undefined;
  } catch {
    return undefined;
  }
};

// Plain-language corrections for common rules; others fall back to axe's own description.
const AXE_FIXES: Readonly<Record<string, string>> = {
  "button-name":
    "Give the button a name screen readers can announce: visible text, aria-label or aria-labelledby. Icon-only buttons need an aria-label that describes the action.",
  "link-name":
    "Give the link a name: visible text, alt text on its image, or aria-label. The name should say where the link goes.",
  "image-alt": 'Add an alt attribute that describes the image, or alt="" if the image is decorative.',
  label: "Connect a visible label to the field (<label for> or aria-labelledby). Placeholder text alone is not a label.",
  "aria-hidden-focus":
    'Content inside aria-hidden="true" must not be focusable: remove aria-hidden, or make the controls inside unfocusable (tabindex="-1" or inert).',
  "nested-interactive":
    "Do not put a focusable control inside another control; screen readers announce only the outer one. Move the inner control outside.",
  "duplicate-id-aria": "Give each element a unique id so aria-labelledby, aria-describedby and <label for> point at one element.",
  list: "A <ul> or <ol> may only contain <li> elements (and <script>/<template>) as direct children.",
  listitem: "Put each <li> directly inside a <ul> or <ol> (or an element with role=\"list\").",
  "heading-order": "Do not skip heading levels: use a level at most one deeper than the heading before it.",
  "scrollable-region-focusable":
    'Make the scrolling area reachable by keyboard: add tabindex="0" and an accessible name, or make sure it contains a focusable element.',
  "html-has-lang": 'Add a lang attribute to <html>, for example lang="en" or lang="fr".',
  "frame-title": "Add a title attribute to the iframe that describes its content.",
  "aria-valid-attr-value": "Correct the ARIA attribute value; ID references must point at elements that exist on the page.",
};

const CONTRAST_REVIEW =
  "Check the text against what is behind it with a contrast checker: at least 4.5:1, or 3:1 for large text (24 px, or 18.66 px bold). axe could not determine the background (image, gradient or overlapping element).";
const CONTRAST_FAIL = "Change the text or background colour so the contrast is at least 4.5:1, or 3:1 for large text (24 px, or 18.66 px bold).";

// Roles a <button> may open; the button keeps its own role and points at the popup.
const POPUP_ROLES: Readonly<Record<string, string>> = { menu: "menu", menubar: "menu", listbox: "listbox", tree: "tree", grid: "grid" };

/** The reasons axe lists, without its "Fix any of the following:" headers. */
export function axeReasons(failureSummary: string): string[] {
  return failureSummary
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !/^Fix (?:any|all) of the following:?$/i.test(line));
}

/** Why the element fails and how to correct it, specific to the element where possible. */
export function axeGuidance(ruleId: string, html: string, reasons: readonly string[], incomplete: boolean, description: string): { why: string; fix: string } {
  const why = reasons.join("; ");
  const tag = /^<([a-z][a-z0-9-]*)/i.exec(html)?.[1]?.toLowerCase();
  if (ruleId === "aria-allowed-role" && tag !== undefined) {
    const role = reasons.map((r) => /^ARIA role (\S+) is not allowed/i.exec(r)?.[1]).find((r) => r !== undefined);
    if (role !== undefined) {
      const popup = POPUP_ROLES[role];
      const an = /^[aeiou]/.test(tag) ? "an" : "a";
      const fix =
        tag === "button" && popup !== undefined
          ? `A <button> that opens a ${role} must keep its button role. Remove role="${role}" from the button, add aria-haspopup="${popup}" and aria-expanded to it, and put role="${role}" on the list it opens.`
          : `Remove role="${role}" from the <${tag}>. ${an === "an" ? "An" : "A"} <${tag}> has its own role, and "${role}" changes how screen readers announce it. If it must act as a ${role}, use an element that allows that role (such as a <div> or <ul>) with the matching keyboard behaviour.`;
      return { why: `role="${role}" is not allowed on ${an} <${tag}> element`, fix };
    }
  }
  if (ruleId === "color-contrast") return { why, fix: incomplete ? CONTRAST_REVIEW : CONTRAST_FAIL };
  return { why, fix: AXE_FIXES[ruleId] ?? description };
}

/** Turns the in-page axe result into issues plus info transcript lines, dropping or capping untrusted fields. */
export function issuesFromAxeResults(
  raw: AxePageResult,
  opts: { scope?: string | undefined } = {},
): { issues: Issue[]; info: string[]; capped: string[] } {
  const { scope } = opts;
  const issues: Issue[] = [];
  const info: string[] = [];
  const capped: string[] = [];
  const totals = { violations: 0, incomplete: 0 };
  let ignored = 0;
  const add = (r: AxeRuleResult, incomplete: boolean) => {
    if (typeof r.id !== "string" || !RULE_ID.test(r.id)) {
      ignored++;
      return;
    }
    const wcag = wcagFromTags(r.tags);
    const outcome: Outcome = incomplete ? "needs-review" : wcag.length > 0 ? "fail" : "advisory";
    const help = clip(r.help);
    const description = clip(r.description);
    const helpUrl = safeHelpUrl(r.helpUrl);
    const rule: RuleDef = {
      id: `axe/${r.id}`,
      checkId: "axe",
      title: help,
      outcome,
      severity: toSeverity(r.impact),
      wcag,
      fix: description,
    };
    for (const n of r.nodes) {
      const guidance = axeGuidance(r.id, n.html, axeReasons(n.failureSummary), incomplete, description);
      const actual = clip(guidance.why);
      issues.push({
        ...makeIssueFromRule(rule, {
          message: help,
          element: { selector: n.selector, html: n.html },
          expected: clip(guidance.fix),
          ...(actual !== "" && { actual }),
          stepsToReproduce: [
            "Open the page",
            `Run axe-core ${axe.version} rule ${r.id}${scope !== undefined ? ` within ${scope}` : ""}`,
            `Inspect ${n.selector}`,
          ],
          transcriptRefs: [],
        }),
        ...(helpUrl !== undefined && { helpUrl }),
      });
    }
    if (r.total > r.nodes.length) {
      info.push(`axe rule ${r.id}: ${r.total - r.nodes.length} more elements not listed`);
      if (!capped.includes(rule.id)) capped.push(rule.id);
    }
    totals[incomplete ? "incomplete" : "violations"] += r.total;
  };
  for (const r of raw.violations) add(r, false);
  for (const r of raw.incomplete) add(r, true);

  if (ignored > 0) info.push(`${ignored} axe results ignored (unexpected rule id)`);
  info.push(`${totals.violations} violations, ${totals.incomplete} needing review`);
  if (raw.hasFrames) info.push("Content inside iframes was not checked by axe");
  return { issues, info, capped };
}

async function check(
  session: Session,
  transcript: TranscriptStep[],
  maxNodes: number,
  timeoutMs: number,
): Promise<{ issues: Issue[]; capped: string[] }> {
  const { page, scope } = session;
  const info = (action: string) => transcript.push({ index: transcript.length, checkId: "axe", action, spoken: "", result: "info" });
  info(`axe-core ${axe.version} (WCAG 2.1 A/AA + best practice; region rule handled by the landmarks check)`);

  // Always inject so a page's own configured axe cannot change our run; a hostile page can still patch built-ins (accepted: Bell tests its own pages).
  await page.evaluate(axe.source);
  const args = JSON.stringify([scope ?? null, RUN_OPTIONS, maxNodes]);
  const run = page.evaluate(`(${RUN_FN}).apply(null, ${args})`) as Promise<AxePageResult>;
  // The page call may still settle after a timeout or page close.
  run.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`axe timed out after ${timeoutMs / 1000} s`)), timeoutMs);
  });
  const result = await Promise.race([run, timeout]).finally(() => clearTimeout(timer));

  const out = issuesFromAxeResults(result, { scope });
  for (const line of out.info) info(line);
  return { issues: out.issues, capped: out.capped };
}

function positiveInteger(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`runAxeCheck: ${name} must be a positive integer (got ${String(value)}).`);
  }
  return value;
}

/** Throws on invalid options; returns the options with defaults applied. */
export function validateAxeOptions(opts: AxeOptions = {}): Required<AxeOptions> {
  return {
    maxNodesPerRule: positiveInteger("maxNodesPerRule", opts.maxNodesPerRule ?? MAX_NODES),
    timeoutMs: positiveInteger("timeoutMs", opts.timeoutMs ?? TIMEOUT_MS),
  };
}

export async function runAxeCheck(session: Session, opts: AxeOptions = {}): Promise<CheckResult> {
  const { maxNodesPerRule, timeoutMs } = validateAxeOptions(opts);
  const transcript: TranscriptStep[] = [];
  try {
    const { issues, capped } = await check(session, transcript, maxNodesPerRule, timeoutMs);
    return { checkId: "axe", status: "completed", transcript, issues, ...(capped.length > 0 && { cappedRules: capped }) };
  } catch (error) {
    // First line only, so stacks or quoted page text never reach the report.
    const message = error instanceof Error ? (error.message.split("\n")[0] ?? "").slice(0, MAX_TEXT) : "";
    return { checkId: "axe", status: "errored", error: message || "axe check failed.", transcript, issues: [] };
  }
}
