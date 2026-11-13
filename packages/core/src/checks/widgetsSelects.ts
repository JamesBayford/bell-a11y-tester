import { uniqueSelectorSource } from "../ax/selector.js";
import { snippetSource } from "../ax/snippet.js";
import type { Page } from "playwright";
import { makeIssue } from "./issue.js";
import { type Ctx, firstLine, type Found, guardedProbe, OPEN_PAGE, restoreOriginal, SETTLE_MS, SIDE_EFFECT_NAME, sleep } from "./widgetsShared.js";

export const MAX_SELECTS = 5;

// Called with (scopeSelector or null); visible, enabled single-choice native selects in scope, in document order.
const FIND_FN = `function (scopeSel) {
  var uniqueSelector = (${uniqueSelectorSource});
  var snippet = (${snippetSource});
  var root = scopeSel === null ? document.documentElement : document.querySelector(scopeSel);
  if (root === null) return [];
  function clean(s) { return (s || "").replace(/\\s+/g, " ").trim(); }
  return Array.prototype.filter.call(root.querySelectorAll("select"), function (s) {
    return !s.multiple && s.size <= 1 && s.options.length > 1 && !s.matches(":disabled") && s.checkVisibility();
  }).map(function (s) {
    var label = clean(s.getAttribute("aria-label")) || (s.labels && s.labels[0] ? clean(s.labels[0].textContent) : "") || clean(s.options[s.selectedIndex] ? s.options[s.selectedIndex].text : "");
    return { selector: uniqueSelector(s), html: snippet(s), label: label };
  });
}`;

export function findSelects(page: Page, scope: string | null): Promise<Found[]> {
  return page.evaluate(`(${FIND_FN}).apply(null, ${JSON.stringify([scope])})`) as Promise<Found[]>;
}

async function probeSelect(ctx: Ctx, select: Found): Promise<void> {
  const { session, push, issues, guard } = ctx;
  const { page } = session;
  const element = ctx.ref(select);
  const name = ctx.name(select);
  const info = (action: string) => push({ action, spoken: "", element, result: "info" });
  if (SIDE_EFFECT_NAME.test(name)) {
    info("Skipped: name suggests a side effect");
    return;
  }
  // Sent straight to the page: a closed native select changes its value on an arrow key, as a keyboard user browsing the options would.
  await guardedProbe(ctx, element, `"${name}" tried to navigate (blocked)`, async () => {
    const before = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!(el instanceof HTMLSelectElement)) return null;
      el.focus();
      return document.activeElement === el ? { index: el.selectedIndex, last: el.options.length - 1 } : null;
    }, select.selector);
    if (before === null) {
      info(`"${name}" could not be focused`);
      return false;
    }
    // From the last option Down Arrow cannot move, so go up instead.
    const up = before.index >= before.last;
    await page.keyboard.press(up ? "ArrowUp" : "ArrowDown");
    await sleep(SETTLE_MS);
    const action = `${up ? "Up" : "Down"} Arrow on select "${name}"`;
    const expected = "the option changes; nothing else happens until the user confirms";
    if (guard.navigationBlocked) {
      const index = push({ action, spoken: "", element, expected, result: "fail" });
      issues.push(
        makeIssue("select-change-navigates", {
          message: `${up ? "Up" : "Down"} Arrow on "${name}" started loading another page before the user could choose an option.`,
          element,
          expected: "browsing the options with the arrow keys stays on the page; a Go button or Enter confirms the choice",
          actual: "the page navigates as soon as the selected option changes",
          stepsToReproduce: [OPEN_PAGE, `Tab to "${name}"`, `Press ${up ? "Up" : "Down"} Arrow`, "The browser goes to another page"],
          transcriptRefs: [index],
        }),
      );
      return true;
    }
    const after = await page.evaluate((sel) => (document.querySelector(sel) as HTMLSelectElement | null)?.selectedIndex ?? null, select.selector);
    if (after === before.index) {
      info(`${action}: the option did not change; not judged`);
      return false;
    }
    push({ action, spoken: "", element, expected, result: "pass" });
    // A changed value may have filtered or updated the page.
    return true;
  });
}

/** Presses Down Arrow on each native select and reports one that navigates on change (3.2.2); errors stop only this probe. */
export async function probeSelects(ctx: Ctx, selects: Found[]): Promise<void> {
  try {
    for (const s of selects) await probeSelect(ctx, s);
  } catch (error) {
    const reason = firstLine(error);
    ctx.push({ action: reason === "" ? "Select probe stopped" : `Select probe stopped: ${reason}`, spoken: "", result: "info" });
    await restoreOriginal(ctx);
  }
}
