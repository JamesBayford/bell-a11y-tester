import { buildExpectations, type ElementExpectation } from "../ax/buildExpectations.js";
import { isKeyboardOnly } from "../drivers/KeyboardDriver.js";
import type { FocusState, Session } from "../runner/session.js";
import { matchExpectation } from "../speech/matchExpectation.js";
import { NVDA_STATES } from "../speech/nvdaVocab.en.js";
import type { CheckResult, ElementRef, Issue, TranscriptStep } from "../types.js";
import { findPositiveTabindex, findUnfocusableClickables, WIDGET_ROLES } from "./focusScans.js";
import { elementRef, makeIssue } from "./issue.js";

export interface TabOrderOptions {
  /** Default 150. */
  maxStops?: number;
  /** Default true: retrace a complete Tab walk with Shift+Tab. */
  reverse?: boolean;
}

const CHECK_ID = "tabOrder" as const;
const DEFAULT_MAX_STOPS = 150;
const TRAP_PRESSES = 3;
const MAX_COMPOUND_STOPS = 20;
const MAX_REBUILDS = 5;
const LEFT_PAGE = "(left the page)";
const LEFT_SCOPE = "(left the section)";
const REVERSE_START = "Reverse walk with Shift+Tab";
const HIDDEN_EXPECTED = "not focusable (hidden from screen readers)";
const LOST_EXPECTED = "focus stays on the element";
const LOOP_END = "Tab cycles through a loop; the rest of the page was not reached";
const MODAL_RELEASED = "Focus contained in modal dialog; Escape released it";
const ESCAPE_PRESSES = 2;
const MAX_ORDER_ISSUES = 10;
const MAX_POSITIVE_TABINDEX = 10;
const MAX_UNFOCUSABLE = 20;
// Elements whose Chromium-internal AX roles mapRole drops; a missing expectation there is not a missing role.
const INTERNAL_TAGS = new Set(["iframe", "frame", "object", "embed", "video", "audio", "canvas"]);
// States that change and that users rely on; haspopup, current, required, invalid, readonly... are not checked.
const STATE_FAMILIES = new Set(["expanded", "checked", "pressed", "selected"]);
// NVDA speaks "not checked" only on checkable roles (processAndLabelStates._processNegativeStates).
const CHECKABLE_ROLES = new Set(["checkbox", "radio", "menuitemcheckbox", "menuitemradio", "switch"]);
// First NVDA label per state, e.g. "expanded=false" -> "collapsed" (reversed so the first label wins).
const STATE_LABELS = new Map(Object.entries(NVDA_STATES).reverse().map(([label, state]) => [state, label] as const));

type Rect = NonNullable<FocusState["rect"]>;

interface StateGap {
  families: string[];
  /** NVDA wording of the missing states. */
  expected: string;
  /** NVDA wording of the states that were spoken, or "no state". */
  actual: string;
}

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
  /** focus-state-not-announced. */
  states?: StateGap;
}

const firstLine = (error: unknown) => (error instanceof Error ? (error.message.split("\n")[0] ?? "") : "");
const hasName = (e: ElementExpectation) => e.name.trim() !== "";
const expectedText = (e: ElementExpectation) => `${e.role} ${e.name.trim()}`.trim();
const speechWant = (e: ElementExpectation) => (hasName(e) ? { name: e.name, role: e.role } : { role: e.role });
const announces = (phrases: string[], e: ElementExpectation) => phrases.some((p) => matchExpectation(p, speechWant(e)).ok);

const stateLabel = (state: string, role: string) => {
  if (role === "switch" && state === "checked=true") return "on";
  if (role === "switch" && state === "checked=false") return "off";
  return STATE_LABELS.get(state) ?? state;
};

// pressed only on toggle buttons, and not mixed until NVDA's wording is verified live;
// buildExpectations already drops the selected states NVDA does not speak.
function requiredStates(e: ElementExpectation): string[] {
  return e.states.filter((s) => {
    const [family = "", value] = s.split("=");
    if (!STATE_FAMILIES.has(family)) return false;
    if (family === "checked" && value === "false") return CHECKABLE_ROLES.has(e.role);
    if (family === "pressed") return e.role === "button" && value !== "mixed";
    return family !== "selected" || value === "true";
  });
}

// Only called when name and role are announced, so that phrase's remaining mismatches are states.
function stateGap(phrases: string[], e: ElementExpectation): StateGap | undefined {
  const states = requiredStates(e);
  if (states.length === 0) return undefined;
  const want = speechWant(e);
  // NVDA can split one announcement across utterances, e.g. a state spoken after the name and role.
  const candidates = phrases.length > 1 ? [...phrases, phrases.join(", ")] : phrases;
  if (candidates.some((p) => matchExpectation(p, { ...want, states }).ok)) return undefined;
  const phrase = candidates.find((p) => matchExpectation(p, want).ok) ?? "";
  const missing = matchExpectation(phrase, { ...want, states }).mismatches.filter((m) => m.field === "state");
  const said = missing[0]?.actual ?? "(none)";
  return {
    families: [...new Set(missing.map((m) => m.expected.split("=")[0] ?? m.expected))],
    expected: missing.map((m) => stateLabel(m.expected, e.role)).join(", "),
    actual: said === "(none)" ? "no state" : said.split(", ").map((s) => stateLabel(s, e.role)).join(", "),
  };
}

function reverseMismatch(where: string, from: string, actual: string, expected: string, element: ElementRef, index: number): Issue {
  const moved =
    actual === LEFT_PAGE
      ? `leaves the page instead of going to ${expected}`
      : actual === LEFT_SCOPE
        ? `leaves the section instead of going to ${expected}`
        : `goes to ${actual} instead of ${expected}`;
  return makeIssue("focus-reverse-mismatch", {
    message: `Shift+Tab from ${from} ${moved}.`,
    element,
    expected,
    actual,
    stepsToReproduce: [
      "Open the page in Chrome with NVDA running",
      `Press Control+Home, then Tab from the start of ${where} until focus reaches ${from}`,
      `Press Shift+Tab: focus ${moved}`,
    ],
    transcriptRefs: [index],
  });
}

// Entirely above the previous stop (1px tolerance for touching, sub-pixel boxes) while sharing part of its horizontal range.
const isAbove = (cur: Rect, prev: Rect) =>
  cur.y + cur.height <= prev.y + 1 && cur.x < prev.x + prev.width && prev.x < cur.x + cur.width;

function rulesFor(state: FocusState, e: ElementExpectation | undefined): string[] {
  if (state.lost === true) return ["focus-lost"];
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
  if (f.states !== undefined) {
    const { families, expected, actual } = f.states;
    return {
      message: `${at} is a ${f.expectation?.role ?? "control"} whose ${families.join(" and ")} ${families.length > 1 ? "states are" : "state is"} not announced.`,
      expected,
      actual,
      line: `NVDA does not say '${expected}'`,
    };
  }
  switch (f.ruleId) {
    case "focus-lost":
      return {
        message: `${at} receives focus, but the page removes it at once, so nothing shows focus and Enter cannot activate it.`,
        expected: LOST_EXPECTED,
        actual: "focus moves to the page body as soon as it arrives",
        line: `Focus disappears when it reaches ${f.element.selector}`,
      };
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

async function check(session: Session, transcript: TranscriptStep[], maxStops: number, reverse: boolean): Promise<Issue[]> {
  const { page, driver, scope } = session;
  const speechOn = !isKeyboardOnly(driver);
  const expectations = async () =>
    new Map((await buildExpectations(page, scope === undefined ? {} : { scope })).map((e) => [e.selector, e] as const));
  let bySelector = await expectations();
  let rebuilds = 0;
  const lookup = async (selector: string) => {
    let e = bySelector.get(selector);
    if (e === undefined && rebuilds < MAX_REBUILDS) {
      rebuilds++;
      bySelector = await expectations();
      e = bySelector.get(selector);
    }
    return e;
  };
  const where = scope === undefined ? "the page" : `the section matching "${scope}"`;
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
    // A resting pointer would hover page elements in the baseline.
    await page.mouse.move(0, 0).catch(() => undefined);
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
  // Stops walked when Tab left the page or scope; undefined if the walk ended any other way.
  let walked: number | undefined;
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
      walked = stop - 1;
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

    const e = await lookup(selector);
    const element = e === undefined ? { selector, html: state.html ?? "" } : elementRef(e);
    const hidden = state.hidden || e?.hidden === true;
    const spokenOk = e !== undefined && !hidden && announces(phrases, e);
    const index = push(
      state.lost === true
        ? { action: "Tab", spoken, element, expected: LOST_EXPECTED, result: "info" }
        : hidden
          ? { action: "Tab", spoken, element, expected: HIDDEN_EXPECTED, result: "info" }
          : e === undefined
            ? { action: "Tab", spoken, result: "info" }
            : !speechOn
              ? { action: "Tab", spoken, element, result: "info" }
              : { action: "Tab", spoken, element, expected: expectedText(e), result: spokenOk ? "pass" : "fail" },
    );
    for (const ruleId of rulesFor(state, e)) note(ruleId, id, { element, expectation: e, stop }, [index]);
    // A missing name or role is already a failed step; the state is only judged once both are spoken.
    let gap = e !== undefined && spokenOk && state.lost !== true ? stateGap(phrases, e) : undefined;
    if (gap !== undefined) {
      // States can change on focus (menus, tabs selected on focus, hydration), so also judge the current states.
      bySelector = await expectations();
      const current = bySelector.get(selector);
      if (current !== undefined) gap = stateGap(phrases, current);
    }
    if (gap !== undefined) note("focus-state-not-announced", id, { element, expectation: e, stop, states: gap }, [index]);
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

  // Retraces the forward order from its last stop; returns the first mismatch, if any.
  const reverseWalk = async (stops: number): Promise<Issue | undefined> => {
    end(REVERSE_START);
    // Leaves NVDA in browse mode at the top, so its Shift+Tab override defers to the focus set below.
    await driver.focusWebContent(page);
    leftPage = false;
    const forward = order.flatMap((stopId) => {
      const visit = firstVisit.get(stopId);
      return visit === undefined ? [] : [{ id: stopId, element: visit.finding.element }];
    });
    let from = forward.at(-1);
    if (from === undefined || !(await session.focusStop(from.id))) {
      throw new Error("the last Tab stop is no longer on the page");
    }
    const cap = Math.min(stops + 2, maxStops);
    let presses = 0;
    for (const expected of forward.slice(0, -1).reverse()) {
      const target = expected.element.selector;
      for (;;) {
        if (presses++ >= cap) {
          end(`Reverse walk stopped after ${cap} Shift+Tab presses`);
          return undefined;
        }
        const spoken = (await driver.press("Shift+Tab")).join(" | ");
        const state = await session.focusState();
        const { id, selector } = state;
        if (state.atStart || !state.inScope || id === undefined || selector === undefined) {
          leftPage = state.atStart;
          const actual = state.atStart ? LEFT_PAGE : LEFT_SCOPE;
          const index = push({ action: "Shift+Tab", spoken: state.atStart ? LEFT_PAGE : spoken, expected: target, result: "info" });
          return reverseMismatch(where, from.element.selector, actual, target, from.element, index);
        }
        if (state.compound) {
          push({ action: "Shift+Tab", spoken, result: "info" });
          continue;
        }
        if (id === expected.id) {
          push({ action: "Shift+Tab", spoken, element: expected.element, expected: target, result: "pass" });
          break;
        }
        const e = await lookup(selector);
        const element = e === undefined ? { selector, html: state.html ?? "" } : elementRef(e);
        const index = push({ action: "Shift+Tab", spoken, element, expected: target, result: "info" });
        return reverseMismatch(where, from.element.selector, selector, target, element, index);
      }
      from = expected;
    }
    return undefined;
  };
  const reverseIssues: Issue[] = [];
  if (reverse && walked !== undefined && order.length >= 2) {
    try {
      const issue = await reverseWalk(walked);
      if (issue !== undefined) reverseIssues.push(issue);
    } catch (error) {
      const reason = firstLine(error);
      end(reason === "" ? "Reverse walk stopped" : `Reverse walk stopped: ${reason}`);
    }
  }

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
        f.expectation === undefined || !speechOn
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
      message: c.drag
        ? "This area can be dragged or swiped with a mouse (the cursor changes over it), but cannot be reached with Tab."
        : "This element looks clickable but cannot be reached with Tab.",
      element: c.element,
      expected: c.drag
        ? "keyboard controls that do the same, e.g. Previous/Next buttons reachable with Tab"
        : "reachable with Tab and operable with Enter/Space",
      actual: `${c.evidence.join(", ")}; not in the Tab order`,
      stepsToReproduce: [
        "Open the page in Chrome",
        `Press Tab through ${where}`,
        `Focus never reaches ${c.element.selector}`,
        ...(c.drag ? ["Check whether another control lets keyboard users move through the content"] : []),
      ],
      transcriptRefs: [],
    }),
  );
  const issues = [...walkIssues, ...reverseIssues, ...positiveIssues, ...clickableIssues];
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

/** Throws on invalid options; returns maxStops. */
export function validateTabOrderOptions(opts: TabOrderOptions = {}): number {
  const maxStops = opts.maxStops ?? DEFAULT_MAX_STOPS;
  if (!Number.isInteger(maxStops) || maxStops < 1) {
    throw new Error(`runTabOrderCheck: maxStops must be a positive integer (got ${String(maxStops)}).`);
  }
  return maxStops;
}

export async function runTabOrderCheck(session: Session, opts: TabOrderOptions = {}): Promise<CheckResult> {
  const maxStops = validateTabOrderOptions(opts);
  const transcript: TranscriptStep[] = [];
  try {
    const issues = await check(session, transcript, maxStops, opts.reverse ?? true);
    return { checkId: CHECK_ID, status: "completed", transcript, issues };
  } catch (error) {
    // First line only, so stacks or quoted page text never reach the report.
    const message = firstLine(error);
    return { checkId: CHECK_ID, status: "errored", error: message || "Tab order check failed.", transcript, issues: [] };
  }
}
