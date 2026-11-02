import type { CDPSession, Page } from "playwright";
import { buildExpectations, type ElementExpectation } from "../ax/buildExpectations.js";
import type { Session } from "../runner/session.js";
import { matchExpectation, type SpeechExpectation } from "../speech/matchExpectation.js";
import { ARIA_ROLE_TO_NVDA_LABELS } from "../speech/nvdaVocab.en.js";
import { parseNvdaPhrase } from "../speech/parseNvda.js";
import type { CheckResult, Issue, TranscriptStep } from "../types.js";
import { runSubmitProbe } from "./formsSubmit.js";
import { elementRef, makeIssue } from "./issue.js";

export interface FormsOptions {
  /** Default false: press each form's submit button (non-GET requests and page navigations are blocked). */
  submitForms?: boolean;
}

const ACTION = "F (next form field)";
const NO_NEXT_FIELD = /^no next form field/;
const EXTRA_STEPS = 5;
const FIELD_ROLES = new Set(["textbox", "searchbox", "combobox", "listbox", "checkbox", "radio", "switch", "spinbutton", "slider"]);
const LOOKS_REQUIRED = /\*|\b(?:required|requise?s?|obligatoires?)\b/i;
const SKIPPED = "Skipped (enable with --submit-forms)";
const NO_NAME_SOURCES = "Name sources not available; placeholder-only labels not checked";
const PLACEHOLDER_ATTRIBUTES = new Set(["placeholder", "aria-placeholder"]);

interface Match {
  step: number;
  phrase: string;
}

const isVisibleField = (e: ElementExpectation) => FIELD_ROLES.has(e.role) && !e.hidden;
const hasName = (e: ElementExpectation) => e.name.trim() !== "";
const isRequired = (e: ElementExpectation) => e.states.includes("required");
const identity = (e: ElementExpectation): SpeechExpectation => (hasName(e) ? { name: e.name, role: e.role } : { role: e.role });
const announces = (phrase: string, e: ElementExpectation) => matchExpectation(phrase, identity(e)).ok;
const saysRequired = (phrase: string, e: ElementExpectation) => matchExpectation(phrase, { ...identity(e), states: ["required"] }).ok;
const spokenRole = (e: ElementExpectation) => ARIA_ROLE_TO_NVDA_LABELS[e.role]?.[0] ?? e.role;
const describeField = (e: ElementExpectation) =>
  `${e.role} ${hasName(e) ? `"${e.name}"` : "with no name"}${isRequired(e) ? ", required" : ""}`;

const hasText = (value: unknown) => typeof value === "string" && value.trim() !== "";

// undefined when Chromium does not say which source produced the name.
async function nameFromPlaceholder(cdp: CDPSession, rootId: number, field: ElementExpectation): Promise<boolean | undefined> {
  const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: rootId, selector: field.selector });
  if (nodeId === 0) return undefined;
  const { node } = await cdp.send("DOM.describeNode", { nodeId });
  const { nodes } = await cdp.send("Accessibility.getPartialAXTree", { backendNodeId: node.backendNodeId, fetchRelatives: false });
  const ax = nodes.find((n) => n.backendDOMNodeId === node.backendNodeId);
  // Shadow DOM selectors are relative to their root and can hit a different document element; don't judge that one.
  if (ax?.name?.value !== field.name) return undefined;
  // Chromium marks sources after the one it used as superseded.
  const used = ax?.name?.sources?.find((s) => !s.superseded && !s.invalid && hasText(s.value?.value));
  if (used === undefined) return undefined;
  return used.type === "placeholder" || PLACEHOLDER_ATTRIBUTES.has(used.attribute ?? "");
}

/** Selector of each named field -> whether its name comes only from placeholder/aria-placeholder (undefined: unknown). */
async function placeholderNames(page: Page, fields: readonly ElementExpectation[]): Promise<Map<string, boolean | undefined>> {
  const named = fields.filter(hasName);
  const out = new Map<string, boolean | undefined>(named.map((e) => [e.selector, undefined]));
  if (named.length === 0) return out;
  let cdp: CDPSession | undefined;
  try {
    cdp = await page.context().newCDPSession(page);
    const { root } = await cdp.send("DOM.getDocument", { depth: 0 });
    for (const e of named) {
      out.set(e.selector, await nameFromPlaceholder(cdp, root.nodeId, e).catch(() => undefined));
    }
  } catch {
    // Leave every field unknown.
  } finally {
    await cdp?.detach().catch(() => undefined);
  }
  return out;
}

async function walk(session: Session, transcript: TranscriptStep[]): Promise<Issue[]> {
  const { page, driver, scope } = session;
  const fields = (await buildExpectations(page, scope === undefined ? {} : { scope })).filter(isVisibleField);
  if (fields.length === 0) {
    transcript.push({ index: 0, checkId: "forms", action: "No form fields found", spoken: "", result: "info" });
    return [];
  }
  const inScope = new Set(fields.map((e) => e.selector));
  const outside =
    scope === undefined
      ? []
      : (await buildExpectations(page)).filter((e) => isVisibleField(e) && hasName(e) && !inScope.has(e.selector));

  const where = scope === undefined ? "the page" : `the section matching "${scope}"`;
  const steps = (...more: string[]) => [
    "Open the page in Chrome with NVDA running",
    "Press Escape to ensure browse mode",
    "Press Control+Home",
    `Press F repeatedly from the start of ${where}`,
    ...more,
  ];
  const placeholderOnly = await placeholderNames(page, fields);

  await session.enterScope();
  const matched = new Map<ElementExpectation, Match>();
  let cursor = 0;
  for (let n = 0; n < fields.length + EXTRA_STEPS; n++) {
    const phrases = await driver.next("formField");
    const phrase = phrases.join(", ");
    const step = { index: transcript.length, checkId: "forms" as const, action: ACTION, spoken: phrases.join(" | ") };
    if (parseNvdaPhrase(phrase).messages.some((m) => NO_NEXT_FIELD.test(m))) {
      transcript.push({ ...step, result: "info" });
      break;
    }
    let hit = fields.findIndex((e, k) => k >= cursor && hasName(e) && announces(phrase, e));
    if (hit < 0 && outside.some((e) => announces(phrase, e))) {
      transcript.push({ ...step, result: "info" });
      break;
    }
    // Unnamed fields can only be matched by role; named matches win so they are never stolen.
    if (hit < 0) hit = fields.findIndex((e, k) => k >= cursor && !hasName(e) && announces(phrase, e));
    const field = fields[hit];
    if (field === undefined) {
      // Buttons and other non-field stops of NVDA's F key.
      transcript.push({ ...step, result: "info" });
      continue;
    }
    cursor = hit + 1;
    const ok = hasName(field) && (!isRequired(field) || saysRequired(phrase, field));
    transcript.push({ ...step, element: elementRef(field), expected: describeField(field), result: ok ? "pass" : "fail" });
    matched.set(field, { step: step.index, phrase });
  }
  if ([...placeholderOnly.values()].includes(undefined)) {
    transcript.push({ index: transcript.length, checkId: "forms", action: NO_NAME_SOURCES, spoken: "", result: "info" });
  }

  const issues: Issue[] = [];
  for (const e of fields) {
    const element = elementRef(e);
    const match = matched.get(e);
    const transcriptRefs = match === undefined ? [] : [match.step];
    const notReached = steps("Not reached with F", `Inspect the element: ${e.selector}`);

    if (!hasName(e)) {
      issues.push(
        makeIssue("form-field-no-label", {
          message: `Form field (${e.role}) has no accessible name.`,
          element,
          expected: "a visible label associated with the field",
          actual: "no name",
          stepsToReproduce:
            match === undefined
              ? notReached
              : steps(`Listen for a field announced as "${spokenRole(e)}" with no name`, `Inspect the element: ${e.selector}`),
          transcriptRefs,
        }),
      );
    }

    if (placeholderOnly.get(e.selector) === true) {
      issues.push(
        makeIssue("form-field-placeholder-label", {
          message: `Field "${e.name}" is labelled only by its placeholder.`,
          element,
          expected: "a visible label associated with the field",
          actual: "name from the placeholder only",
          stepsToReproduce:
            match === undefined
              ? notReached
              : steps(
                  `Listen for ${describeField(e)}; the name NVDA reads is the placeholder text`,
                  `Inspect the element: ${e.selector} has no <label>, aria-label or aria-labelledby`,
                ),
          transcriptRefs,
        }),
      );
    }

    if (isRequired(e)) {
      if (match !== undefined && saysRequired(match.phrase, e)) continue;
      issues.push(
        makeIssue("form-required-not-announced", {
          message: `Field "${e.name}" is required but NVDA did not say "required".`,
          element,
          expected: '"required" announced',
          actual: match === undefined ? "not reached with F" : "not announced",
          stepsToReproduce: match === undefined ? notReached : steps(`Listen for ${describeField(e)}; NVDA does not say "required"`),
          transcriptRefs,
        }),
      );
    } else if (LOOKS_REQUIRED.test(e.name)) {
      issues.push(
        makeIssue("form-required-not-announced", {
          message: `Field "${e.name}" looks required ("*" or "required" in its label) but is not marked as required.`,
          element,
          expected: 'required attribute or aria-required="true"',
          actual: "not marked as required",
          stepsToReproduce:
            match === undefined
              ? notReached
              : steps(
                  `Listen for ${describeField(e)}; NVDA does not say "required"`,
                  `Inspect the element: ${e.selector} has no required or aria-required attribute`,
                ),
          transcriptRefs,
        }),
      );
    }
  }
  return issues;
}

async function check(session: Session, transcript: TranscriptStep[], submitForms: boolean): Promise<Issue[]> {
  const issues = await walk(session, transcript);
  if (submitForms) return [...issues, ...(await runSubmitProbe(session, transcript))];
  transcript.push({ index: transcript.length, checkId: "forms", action: "Submit probe", spoken: "", expected: SKIPPED, result: "info" });
  return issues;
}

export async function runFormsCheck(session: Session, opts: FormsOptions = {}): Promise<CheckResult> {
  const transcript: TranscriptStep[] = [];
  try {
    const issues = await check(session, transcript, opts.submitForms === true);
    return { checkId: "forms", status: "completed", transcript, issues };
  } catch (error) {
    // First line only, so stacks or quoted page text never reach the report.
    const message = error instanceof Error ? (error.message.split("\n")[0] ?? "") : "";
    return { checkId: "forms", status: "errored", error: message || "Forms check failed.", transcript, issues: [] };
  }
}
