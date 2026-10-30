import { buildExpectations, type ElementExpectation } from "../ax/buildExpectations.js";
import type { FocusState, Session } from "../runner/session.js";
import { matchExpectation } from "../speech/matchExpectation.js";
import type { CheckResult, ElementRef, Issue, TranscriptStep } from "../types.js";
import { findPositiveTabindex, findUnfocusableClickables, WIDGET_ROLES } from "./focusScans.js";
import { elementRef, makeIssue } from "./issue.js";

export interface TabOrderOptions {
  /** Default 150. */
  maxStops?: number;
}

const CHECK_ID = "tabOrder" as const;
const DEFAULT_MAX_STOPS = 150;
const TRAP_PRESSES = 3;
const MAX_COMPOUND_STOPS = 20;
const MAX_REBUILDS = 5;
const LEFT_PAGE = "(left the page)";
const HIDDEN_EXPECTED = "not focusable (hidden from screen readers)";
const LOOP_END = "Tab cycles through a loop; the rest of the page was not reached";
const MODAL_RELEASED = "Focus contained in modal dialog; Escape released it";
const ESCAPE_PRESSES = 2;
const MAX_ORDER_ISSUES = 10;
const MAX_POSITIVE_TABINDEX = 10;
const MAX_UNFOCUSABLE = 20;
// Elements whose Chromium-internal AX roles mapRole drops; a missing expectation there is not a missing role.
const INTERNAL_TAGS = new Set(["iframe", "frame", "object", "embed", "video", "audio", "canvas"]);
// focus-state-not-announced and focus-reverse-mismatch: 1.7c-2b.

type Rect = NonNullable<FocusState["rect"]>;

interface Finding {
  ruleId: string;
  element: ElementRef;
  expectation: ElementExpectation | undefined;
  stop: number;
  refs: number[];
  /** keyboard-trap: number of elements focus cycles through (absent for a single stuck element). */
  loopSize?: number;
  /** keyboard-trap: Escape was pressed inside a modal and did not release focus. */
  escapeTried?: boolean;
  /** focus-order-visual-mismatch: selector of the stop focus came from. */
  previous?: string;
}

const firstLine = (error: unknown) => (error instanceof Error ? (error.message.split("\n")[0] ?? "") : "");
const hasName = (e: ElementExpectation) => e.name.trim() !== "";
const expectedText = (e: ElementExpectation) => `${e.role} ${e.name.trim()}`.trim();
const announces = (phrases: string[], e: ElementExpectation) =>
  phrases.some((p) => matchExpectation(p, hasName(e) ? { name: e.name, role: e.role } : { role: e.role }).ok);

// Entirely above the previous stop (1px tolerance for touching, sub-pixel boxes) while sharing part of its horizontal range.
const isAbove = (cur: Rect, prev: Rect) =>
  cur.y + cur.height <= prev.y + 1 && cur.x < prev.x + prev.width && prev.x < cur.x + cur.width;

function rulesFor(state: FocusState, e: ElementExpectation | undefined): string[] {
  if (state.hidden || e?.hidden) return ["focus-hidden-element"];
  const rules: string[] = [];
  // Without a tabindex attribute Chromium made it focusable itself (e.g. a scroll container).
  if (e === undefined) {
    if (state.hasTabindexAttr && !INTERNAL_TAGS.has(state.tagName ?? "")) rules.push("focus-no-role");
  } else if (WIDGET_ROLES.has(e.role) && !hasName(e)) {
    rules.push("focus-no-name");
  }
  if (state.indicator === "none") rules.push("focus-not-visible");
  return rules;
}

function describeFinding(f: Finding): { message: string; expected: string; actual: string; line: string } {
  const at = `Tab stop ${f.stop}`;
  switch (f.ruleId) {
    case "focus-hidden-element":
      return {
        message: `${at} lands on content hidden from screen readers (aria-hidden or inert).`,
        expected: "focus only on content exposed to screen readers",
        actual: "focused element is hidden from screen readers",
        line: "Focus lands on content hidden from screen readers (aria-hidden/inert)",
      };
    case "focus-no-role":
      return {
        message: `${at} is focusable but has no role.`,
        expected: "a role such as button or link",
        actual: f.expectation === undefined ? "no role" : `role "${f.expectation.role}"`,
        line: "No role is announced, so the element's purpose is unclear",
      };
    case "focus-no-name":
      return {
        message: `${at} is a ${f.expectation?.role ?? "control"} with no accessible name.`,
        expected: "an accessible name",
        actual: "no name",
        line: "The control is announced without a name",
      };
    case "focus-not-visible":
      return {
        message: `${at} has no visible focus indicator.`,
        expected: "a visible focus outline or style change",
        actual: "no outline, shadow or other style change when focused",
        line: "No outline or other style change shows which element has focus",
      };
    case "focus-order-visual-mismatch":
      return {
        message: `${at} appears above the previous stop in the same column.`,
        expected: "the next Tab stop below or beside the previous one",
        actual: "focus moves up the page within the same column",
        line: `Focus moves up from ${f.previous ?? "the previous stop"} to ${f.element.selector}`,
      };
    default: {
      const escape = f.escapeTried === true ? " or Escape" : "";
      if (f.loopSize !== undefined) {
        return {
          message: `${at} starts a loop of ${f.loopSize} elements that Tab and Shift+Tab${escape} cannot leave.`,
          expected: "Tab or Shift+Tab moves focus out of the loop",
          actual: "focus keeps cycling through the same elements",
          line: `Tab and Shift+Tab keep cycling focus through ${f.loopSize} elements starting at ${f.element.selector}`,
        };
      }
      return {
        message: `Focus stays on this element after ${TRAP_PRESSES} Tab presses and a Shift+Tab${escape}.`,
        expected: "Tab or Shift+Tab moves focus away",
        actual: "focus does not move",
        line: `Tab and Shift+Tab no longer move focus away from ${f.element.selector}`,
      };
    }
  }
}

async function check(session: Session, transcript: TranscriptStep[], maxStops: number): Promise<Issue[]> {
  const { page, driver, scope } = session;
  const expectations = async () =>
    new Map((await buildExpectations(page, scope === undefined ? {} : { scope })).map((e) => [e.selector, e] as const));
  let bySelector = await expectations();
  let rebuilds = 0;
  const findings = new Map<string, Finding>();
  const note = (ruleId: string, id: number, finding: Omit<Finding, "ruleId" | "refs">, refs: number[]) => {
    const key = `${ruleId}\n${id}`;
    const existing = findings.get(key);
    if (existing) existing.refs.push(...refs);
    else findings.set(key, { ruleId, ...finding, refs });
  };
  const push = (step: Omit<TranscriptStep, "index" | "checkId">) => {
    const index = transcript.length;
    transcript.push({ index, checkId: CHECK_ID, ...step });
    return index;
  };
  const end = (action: string) => push({ action, spoken: "", result: "info" });
  const shiftTab = async () => {
    const back = await driver.press("Shift+Tab");
    const after = await session.focusState();
    return { after, index: push({ action: "Shift+Tab", spoken: back.join(" | "), result: "info" }) };
  };
  // Inside a modal, Escape is the documented way out; only report a trap if it fails too.
  const trapped = async (state: FocusState, id: number, finding: Omit<Finding, "ruleId" | "refs">, refs: number[]) => {
    if (state.inModal) {
      // NVDA swallows Escape in focus mode, so leave it first; in browse mode this Escape already reaches the page.
      await driver.exitFocusMode();
      let released = !(await session.focusState()).inModal;
      for (let i = 0; i < ESCAPE_PRESSES && !released; i++) {
        const spoken = await driver.press("Escape");
        released = !(await session.focusState()).inModal;
        refs.push(push({ action: "Escape", spoken: spoken.join(" | "), result: "info" }));
      }
      if (released) {
        end(MODAL_RELEASED);
        return;
      }
    }
    note("keyboard-trap", id, { ...finding, escapeTried: state.inModal }, refs);
  };
  const scanned = async <T>(what: string, find: () => Promise<T[]>): Promise<T[]> => {
    try {
      return await find();
    } catch (error) {
      const reason = firstLine(error);
      end(reason === "" ? `Could not scan for ${what}` : `Could not scan for ${what}: ${reason}`);
      return [];
    }
  };
  const positives = await scanned("positive tabindex values", () => findPositiveTabindex(page, scope, MAX_POSITIVE_TABINDEX));
  const clickables = await scanned("clickable elements that Tab cannot reach", () =>
    findUnfocusableClickables(page, scope, MAX_UNFOCUSABLE),
  );
  await scanned("resting focus styles", async () => {
    await session.captureFocusBaseline();
    return [];
  });

  await session.enterScope();
  let previousId: number | undefined;
  // Last non-pinned stop with a size, for the visual order comparison.
  let placed: { id: number; selector: string } | undefined;
  let orderIssues = 0;
  // focus-order-visual-mismatch selectors, so the walk and the positive tabindex scan never repeat a fingerprint.
  const orderSelectors = new Set<string>();
  const unknownIndicators = new Set<number>();
  let run: number[] = [];
  let compoundRun = 0;
  let leftPage = false;
  const order: number[] = [];
  const firstVisit = new Map<number, { index: number; order: number; finding: Omit<Finding, "ruleId" | "refs"> }>();
  for (let stop = 1; ; stop++) {
    if (stop > maxStops) {
      end(`Stopped at maxStops (${maxStops})`);
      break;
    }
    const phrases = await driver.press("Tab");
    const state = await session.focusState(placed?.id);
    const spoken = phrases.join(" | ");
    const { id, selector } = state;
    if (state.atStart || !state.inScope || id === undefined || selector === undefined) {
      leftPage = state.atStart;
      push({ action: "Tab", spoken: state.atStart ? LEFT_PAGE : spoken, result: "info" });
      break;
    }
    if (state.compound) {
      push({ action: "Tab", spoken, result: "info" });
      previousId = undefined;
      placed = undefined;
      run = [];
      if (++compoundRun >= MAX_COMPOUND_STOPS) {
        end(`Stopped after ${MAX_COMPOUND_STOPS} Tab stops inside embedded content`);
        break;
      }
      continue;
    }
    compoundRun = 0;

    const seen = firstVisit.get(id);
    if (seen !== undefined && id !== previousId) {
      push({ action: "Tab", spoken, result: "info" });
      const loopIds = new Set(order.slice(seen.order));
      let left = false;
      for (let i = 0; i <= loopIds.size && !left; i++) {
        const { after } = await shiftTab();
        left = after.atStart || !after.inScope || after.id === undefined || !loopIds.has(after.id);
        leftPage = after.atStart;
      }
      if (left) end(LOOP_END);
      else {
        const refs = Array.from({ length: transcript.length - seen.index }, (_, i) => seen.index + i);
        await trapped(state, id, { ...seen.finding, loopSize: loopIds.size }, refs);
      }
      break;
    }

    let e = bySelector.get(selector);
    if (e === undefined && rebuilds < MAX_REBUILDS) {
      rebuilds++;
      bySelector = await expectations();
      e = bySelector.get(selector);
    }
    const element = e === undefined ? { selector, html: state.html ?? "" } : elementRef(e);
    const index = push(
      state.hidden || e?.hidden === true
        ? { action: "Tab", spoken, element, expected: HIDDEN_EXPECTED, result: "info" }
        : e === undefined
          ? { action: "Tab", spoken, result: "info" }
          : { action: "Tab", spoken, element, expected: expectedText(e), result: announces(phrases, e) ? "pass" : "fail" },
    );
    for (const ruleId of rulesFor(state, e)) note(ruleId, id, { element, expectation: e, stop }, [index]);
    if (state.indicator === "unknown") unknownIndicators.add(id);
    const { rect } = state;
    if (!state.pinned && rect !== undefined && rect.width > 0 && rect.height > 0) {
      // Re-measured now, since layout may have shifted; skipped once that stop is gone (e.g. a submenu closed on focusout).
      const { prevRect } = state;
      if (
        placed !== undefined &&
        prevRect !== undefined &&
        placed.id !== id &&
        !orderSelectors.has(selector) &&
        isAbove(rect, prevRect) &&
        orderIssues < MAX_ORDER_ISSUES
      ) {
        orderIssues++;
        orderSelectors.add(selector);
        note("focus-order-visual-mismatch", id, { element, expectation: e, stop, previous: placed.selector }, [index]);
      }
      placed = { id, selector };
    }
    if (seen === undefined) {
      firstVisit.set(id, { index, order: order.length, finding: { element, expectation: e, stop } });
      order.push(id);
    }
    run = id === previousId ? [...run, index] : [index];
    previousId = id;

    if (run.length < TRAP_PRESSES) continue;
    const { after, index: backIndex } = await shiftTab();
    if (!after.atStart && after.id === id) {
      await trapped(state, id, { element, expectation: e, stop: stop - run.length + 1 }, [...run, backIndex]);
    } else {
      leftPage = after.atStart;
      end(LOOP_END);
    }
    break;
  }
  if (unknownIndicators.size > 0) {
    const n = unknownIndicators.size;
    end(`Focus visibility could not be determined for ${n} ${n === 1 ? "stop" : "stops"} (needs manual review)`);
  }

  const where = scope === undefined ? "the page" : `the section matching "${scope}"`;
  const walkIssues = [...findings.values()].map((f) => {
    const { message, expected, actual, line } = describeFinding(f);
    return makeIssue(f.ruleId, {
      message,
      element: f.element,
      expected,
      actual,
      stepsToReproduce: [
        "Open the page in Chrome with NVDA running",
        `Press Control+Home, then Tab from the start of ${where}`,
        f.expectation === undefined
          ? `Stop ${f.stop}: focus is on ${f.element.selector}`
          : `Stop ${f.stop}: listen for '${expectedText(f.expectation)}'`,
        line,
        ...(f.escapeTried === true ? [`Press Escape ${ESCAPE_PRESSES} times: focus stays in the dialog`] : []),
      ],
      transcriptRefs: f.refs,
    });
  });
  const positiveIssues = positives
    .filter((p) => {
      if (orderSelectors.has(p.element.selector)) return false;
      orderSelectors.add(p.element.selector);
      return true;
    })
    .map((p) =>
      makeIssue("focus-order-visual-mismatch", {
        message: `Element has tabindex="${p.tabindex}", which moves it ahead of the normal Tab order.`,
        element: p.element,
        expected: 'tabindex="0" or "-1", so Tab follows the page order',
        actual: `tabindex="${p.tabindex}"`,
        stepsToReproduce: [
          "Open the page in Chrome",
          "Click the address bar, then press Tab until focus enters the page",
          `Focus reaches ${p.element.selector} before content that comes earlier on the page`,
        ],
        transcriptRefs: [],
      }),
    );
  const clickableIssues = clickables.map((c) =>
    makeIssue("interactive-not-focusable", {
      message: "This element looks clickable but cannot be reached with Tab.",
      element: c.element,
      expected: "reachable with Tab and operable with Enter/Space",
      actual: `${c.evidence.join(", ")}; not in the Tab order`,
      stepsToReproduce: ["Open the page in Chrome", `Press Tab through ${where}`, `Focus never reaches ${c.element.selector}`],
      transcriptRefs: [],
    }),
  );
  const issues = [...walkIssues, ...positiveIssues, ...clickableIssues];
  for (const issue of issues) {
    if (issue.outcome !== "fail") continue;
    for (const ref of issue.transcriptRefs) {
      const step = transcript[ref];
      if (step) step.result = "fail";
    }
  }
  if (leftPage) {
    try {
      await driver.focusWebContent(page);
    } catch (error) {
      const reason = firstLine(error);
      end(reason === "" ? "Could not return focus to the page" : `Could not return focus to the page: ${reason}`);
    }
  }
  return issues;
}

export async function runTabOrderCheck(session: Session, opts: TabOrderOptions = {}): Promise<CheckResult> {
  const maxStops = opts.maxStops ?? DEFAULT_MAX_STOPS;
  if (!Number.isInteger(maxStops) || maxStops < 1) {
    throw new Error(`runTabOrderCheck: maxStops must be a positive integer (got ${String(maxStops)}).`);
  }
  const transcript: TranscriptStep[] = [];
  try {
    const issues = await check(session, transcript, maxStops);
    return { checkId: CHECK_ID, status: "completed", transcript, issues };
  } catch (error) {
    // First line only, so stacks or quoted page text never reach the report.
    const message = firstLine(error);
    return { checkId: CHECK_ID, status: "errored", error: message || "Tab order check failed.", transcript, issues: [] };
  }
}
