import type { Page } from "playwright";
import { uniqueSelectorSource } from "../ax/selector.js";
import { snippetSource } from "../ax/snippet.js";
import { focusControlViaNvda } from "../runner/focusControl.js";
import type { ElementRef } from "../types.js";
import { makeIssue } from "./issue.js";
import { captureOpenBaseline, noteFocusVisibility, walkPopup } from "./widgetsKeyboard.js";
import {
  axName,
  type Ctx,
  firstLine,
  type Found,
  guardedProbe,
  OPEN_PAGE,
  poll,
  restoreOriginal,
  safe,
  SIDE_EFFECT_NAME,
  speech,
} from "./widgetsShared.js";

export const MAX_DIALOG_TRIGGERS = 5;
const MAX_TAB_PRESSES = 20;
// Window-level stash (Symbol.for key) holding the dialogs visible before Enter and the one that opened.
const STASH_KEY = "bell-a11y-dialog-probe";
const CLOSE_NAME = /^(?:close|fermer|cancel|annuler|dismiss|×|x|close dialog|fermer la boîte de dialogue|no thanks|non merci)$/i;
const CLOSE_LABEL = /^(?:close|fermer)(?: (?:the )?(?:dialog|modal|window|popup|panel)| la (?:boîte de dialogue|fenêtre))?$/i;

const IS_DIALOG_SOURCE = `function (el) {
  if (el === null) return false;
  var r = (el.getAttribute("role") || "").trim().split(/\\s+/)[0].toLowerCase();
  return r === "dialog" || r === "alertdialog" || el.localName === "dialog";
}`;

const SHOWN_SOURCE = `function (el) {
  if (el.closest('[aria-hidden="true"], [inert]') !== null) return false;
  if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: false })) return false;
  if (getComputedStyle(el).opacity === "0") return false;
  var r = el.getBoundingClientRect();
  return r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth;
}`;

const VISIBLE_DIALOGS_SOURCE = `function () {
  var isDialog = (${IS_DIALOG_SOURCE});
  var shown = (${SHOWN_SOURCE});
  return Array.prototype.slice.call(document.querySelectorAll("[role], dialog")).filter(function (el) { return isDialog(el) && shown(el); });
}`;

/** In-page predicate: a button or link that opens a dialog (also used to keep these out of the disclosure probe). */
export const DIALOG_TRIGGER_SOURCE = `function (el) {
  var isDialog = (${IS_DIALOG_SOURCE});
  function byId(v) { var id = (v || "").trim(); return id === "" ? null : document.getElementById(id); }
  function target(v) {
    var s = (v || "").trim();
    if (s.charAt(0) === "#") return byId(s.slice(1));
    try { return s === "" ? null : document.querySelector(s); } catch (e) { return null; }
  }
  var r = (el.getAttribute("role") || "").trim().split(/\\s+/)[0].toLowerCase();
  var implicit = el.localName === "button" || (el.localName === "input" && ["button", "submit", "reset"].indexOf(el.type) !== -1)
    ? "button"
    : el.localName === "a" && el.hasAttribute("href") ? "link" : "";
  var effective = r || implicit;
  if (effective !== "button" && effective !== "link") return false;
  if ((el.getAttribute("aria-haspopup") || "").trim().toLowerCase() === "dialog") return true;
  if ((el.getAttribute("aria-controls") || "").trim().split(/\\s+/).some(function (id) { return isDialog(byId(id)); })) return true;
  if (el.hasAttribute("commandfor") && (el.getAttribute("command") || "").trim().toLowerCase() === "show-modal") return true;
  if (/^modal$/i.test((el.getAttribute("data-bs-toggle") || "").trim()) || /^modal$/i.test((el.getAttribute("data-toggle") || "").trim())) return true;
  if (el.hasAttribute("data-a11y-dialog-show") || el.hasAttribute("data-micromodal-trigger")) return true;
  return isDialog(target(el.getAttribute("data-modal-target"))) || isDialog(target(el.getAttribute("data-target")));
}`;

// Called with (scopeSelector or null); visible dialogs and enabled visible dialog triggers in scope, in document order.
const FIND_FN = `function (scopeSel) {
  var uniqueSelector = (${uniqueSelectorSource});
  var snippet = (${snippetSource});
  var isDialog = (${IS_DIALOG_SOURCE});
  var shown = (${SHOWN_SOURCE});
  var isTrigger = (${DIALOG_TRIGGER_SOURCE});
  var root = scopeSel === null ? document.documentElement : document.querySelector(scopeSel);
  if (root === null) return { open: [], triggers: [] };
  function all(sel) {
    var list = Array.prototype.slice.call(root.querySelectorAll(sel));
    if (root.matches(sel)) list.unshift(root);
    return list;
  }
  function found(el) {
    var label = (el.getAttribute("aria-label") || el.textContent || "").replace(/\\s+/g, " ").trim();
    return { selector: uniqueSelector(el), html: snippet(el), label: label };
  }
  var open = all("[role], dialog").filter(function (el) { return isDialog(el) && shown(el); }).map(found);
  var triggers = all("[aria-haspopup], [aria-controls], [commandfor], [data-bs-toggle], [data-toggle], [data-a11y-dialog-show], [data-micromodal-trigger], [data-modal-target], [data-target]")
    .filter(function (el) {
      return el.checkVisibility() && !el.matches(":disabled") && (el.getAttribute("aria-disabled") || "").toLowerCase() !== "true" && isTrigger(el);
    })
    .map(found);
  return { open: open, triggers: triggers };
}`;

// Called with (selectors); for each, the visible match count (-1: invalid selector) and the element when exactly one.
const EXPLICIT_FN = `function (sels) {
  var uniqueSelector = (${uniqueSelectorSource});
  var snippet = (${snippetSource});
  return sels.map(function (sel) {
    var list;
    try { list = Array.prototype.slice.call(document.querySelectorAll(sel)); } catch (e) { return { count: -1, found: null }; }
    var visible = list.filter(function (el) { return el.checkVisibility(); });
    if (visible.length !== 1) return { count: visible.length, found: null };
    var el = visible[0];
    if (el.matches(":disabled") || (el.getAttribute("aria-disabled") || "").trim().toLowerCase() === "true") {
      return { count: 1, disabled: true, found: null };
    }
    var label = (el.getAttribute("aria-label") || el.textContent || "").replace(/\\s+/g, " ").trim();
    return { count: 1, found: { selector: uniqueSelector(el), html: snippet(el), label: label } };
  });
}`;

// Called with (trigger selector); true while a modal dialog that does not contain the trigger is open.
const BEHIND_MODAL_FN = `function (sel) {
  var shown = (${SHOWN_SOURCE});
  var trigger = document.querySelector(sel);
  return Array.prototype.some.call(document.querySelectorAll('dialog, [aria-modal="true" i]'), function (d) {
    var nativeModal = false;
    try { nativeModal = d.localName === "dialog" && d.matches(":modal"); } catch (e) {}
    var modal = nativeModal || ((d.getAttribute("aria-modal") || "").trim().toLowerCase() === "true" && shown(d));
    return modal && (trigger === null || !d.contains(trigger));
  });
}`;

const SNAPSHOT_EXPR = `(function () {
  window[Symbol.for(${JSON.stringify(STASH_KEY)})] = { before: (${VISIBLE_DIALOGS_SOURCE})(), dialog: null, shown: (${SHOWN_SOURCE}) };
})()`;

// The last newly visible dialog in DOM order, remembered in the stash for later reads.
const OPENED_EXPR = `(function () {
  var uniqueSelector = (${uniqueSelectorSource});
  var snippet = (${snippetSource});
  var stash = window[Symbol.for(${JSON.stringify(STASH_KEY)})];
  if (!stash) return null;
  var fresh = (${VISIBLE_DIALOGS_SOURCE})().filter(function (d) { return stash.before.indexOf(d) === -1; });
  var d = fresh[fresh.length - 1];
  if (!d) return null;
  stash.dialog = d;
  var role = (d.getAttribute("role") || "").trim().split(/\\s+/)[0].toLowerCase();
  var nativeModal = false;
  try { nativeModal = d.localName === "dialog" && d.matches(":modal"); } catch (e) {}
  var tabbables = Array.prototype.filter.call(
    d.querySelectorAll("a[href], area[href], button, input, select, textarea, iframe, summary, [tabindex], [contenteditable]"),
    function (el) { return el.tabIndex >= 0 && !el.matches(":disabled") && el.checkVisibility(); }
  ).length;
  return {
    selector: uniqueSelector(d),
    html: snippet(d),
    label: "",
    modal: nativeModal || role === "alertdialog" || (d.getAttribute("aria-modal") || "").trim().toLowerCase() === "true",
    nativeModal: nativeModal,
    tabbables: tabbables
  };
})()`;

const CLOSE_CANDIDATES_EXPR = `(function () {
  var uniqueSelector = (${uniqueSelectorSource});
  var snippet = (${snippetSource});
  var stash = window[Symbol.for(${JSON.stringify(STASH_KEY)})];
  var d = stash ? stash.dialog : null;
  if (!d) return [];
  function clean(s) { return (s || "").replace(/\\s+/g, " ").trim(); }
  var controls = d.querySelectorAll('button, a[href], input[type="button"], input[type="submit"], input[type="reset"], [role="button"], [role="link"]');
  return Array.prototype.filter.call(controls, function (el) { return el.checkVisibility() && !el.matches(":disabled"); }).map(function (el) {
    var aria = clean(el.getAttribute("aria-label"));
    var labelled = clean((el.getAttribute("aria-labelledby") || "").trim().split(/\\s+/).map(function (id) {
      var t = id ? document.getElementById(id) : null;
      return t ? t.textContent : "";
    }).join(" "));
    var text = clean(el.localName === "input" ? el.value : el.textContent);
    return { selector: uniqueSelector(el), html: snippet(el), label: labelled || aria || text || clean(el.getAttribute("title")), aria: aria };
  });
})()`;

interface Opened extends Found {
  /** aria-modal="true", role=alertdialog, or a <dialog> opened with showModal(). */
  modal: boolean;
  nativeModal: boolean;
  tabbables: number;
}

interface DialogState {
  open: boolean;
  /** none: focus is on the body or nowhere. */
  focus: "inside" | "outside" | "none";
  /** Focus is on the trigger or inside it. */
  onTrigger: boolean;
  active: { role: string; name: string } | null;
}

export function findDialogs(page: Page, scope: string | null): Promise<{ open: Found[]; triggers: Found[] }> {
  return page.evaluate(`(${FIND_FN}).apply(null, ${JSON.stringify([scope])})`) as Promise<{ open: Found[]; triggers: Found[] }>;
}

/** User-named dialog triggers; each must match exactly one visible element, else a skip message is returned. */
export async function findExplicitDialogTriggers(page: Page, selectors: readonly string[]): Promise<{ triggers: Found[]; skipped: string[] }> {
  if (selectors.length === 0) return { triggers: [], skipped: [] };
  const results = (await page.evaluate(`(${EXPLICIT_FN}).apply(null, ${JSON.stringify([selectors])})`)) as {
    count: number;
    disabled?: boolean;
    found: Found | null;
  }[];
  const triggers: Found[] = [];
  const skipped: string[] = [];
  selectors.forEach((sel, k) => {
    const r = results[k];
    const label = `Dialog trigger "${safe(sel)}"`;
    if (r?.found) triggers.push(r.found);
    else if (r?.disabled === true) skipped.push(`${label} is disabled; skipped`);
    else if (r?.count === -1) skipped.push(`${label} is not a valid CSS selector; skipped`);
    else skipped.push(`${label} matched ${r?.count ?? 0} elements; skipped`);
  });
  return { triggers, skipped };
}

function readState(page: Page, triggerSel: string): Promise<DialogState> {
  return page.evaluate(
    ({ key, sel }) => {
      const stash = Reflect.get(window, Symbol.for(key)) as { dialog: Element | null; shown: (el: Element) => boolean } | undefined;
      const dialog = stash?.dialog ?? null;
      const open = stash !== undefined && dialog !== null && dialog.isConnected && stash.shown(dialog);
      const host = document.activeElement;
      let active = host;
      while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
      if (active === null || active === document.body || active === document.documentElement) {
        return { open, focus: "none" as const, onTrigger: false, active: null };
      }
      const inside = dialog !== null && (dialog.contains(active) || (host !== null && dialog.contains(host)));
      const trigger = document.querySelector(sel);
      const onTrigger = trigger !== null && (trigger === active || trigger.contains(active));
      const tags: Record<string, string> = { a: "link", button: "button", input: "edit", select: "combo box", textarea: "edit", dialog: "dialog" };
      const role = active.getAttribute("role")?.trim().split(/\s+/)[0] || tags[active.localName] || active.localName;
      const name = (active.getAttribute("aria-label") ?? active.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
      return { open, focus: inside ? ("inside" as const) : ("outside" as const), onTrigger, active: { role, name } };
    },
    { key: STASH_KEY, sel: triggerSel },
  );
}

const focusedOn = (s: DialogState) =>
  s.active === null ? "the page body" : s.active.name === "" ? `a ${s.active.role}` : `${s.active.role} "${safe(s.active.name)}"`;

/** Name check only for dialogs already open at load (e.g. cookie banners); no keyboard probing. */
export function checkOpenDialogs(ctx: Pick<Ctx, "push" | "issues" | "ref">, open: Found[]): void {
  if (open.length === 0) return;
  const { push, issues } = ctx;
  push({ action: `${open.length} dialog${open.length === 1 ? "" : "s"} open at load (name checked only)`, spoken: "", result: "info" });
  for (const d of open) {
    const element = ctx.ref(d);
    if (element.name === undefined) {
      push({ action: "Dialog name could not be read", spoken: "", element, result: "info" });
      continue;
    }
    const named = element.name.trim() !== "";
    const index = push({ action: "Dialog open at load", spoken: "", element, expected: "an accessible name", result: named ? "pass" : "fail" });
    if (named) continue;
    issues.push(
      makeIssue("dialog-no-name", {
        message: "A dialog open at load has no accessible name.",
        element,
        expected: "an accessible name, e.g. aria-labelledby pointing at its title",
        actual: "no accessible name",
        stepsToReproduce: [OPEN_PAGE, "Move into the dialog that is open when the page loads", 'NVDA says "dialog" without a name', `Inspect the element: ${d.selector}`],
        transcriptRefs: [index],
      }),
    );
  }
}

async function probeTrigger(ctx: Ctx, trigger: Found): Promise<void> {
  const { session, push, issues } = ctx;
  const { page, driver } = session;
  const element = ctx.ref(trigger);
  const name = ctx.name(trigger);
  const info = (action: string, spoken = "", el: ElementRef = element) => push({ action, spoken, element: el, result: "info" });
  if (SIDE_EFFECT_NAME.test(name)) {
    info("Skipped: name suggests a side effect");
    return;
  }
  const steps = [OPEN_PAGE, `Tab to "${name}"`, "Press Enter"];
  const report = (ruleId: string, f: { message: string; expected: string; actual: string; more: string[] }, refs: number[]) =>
    issues.push(
      makeIssue(ruleId, {
        message: f.message,
        element,
        expected: f.expected,
        actual: f.actual,
        stepsToReproduce: [...steps, ...f.more],
        transcriptRefs: refs,
      }),
    );

  // The background of a modal open at load is inert; checked before every trigger because restores reopen it.
  const behindModal = () => page.evaluate(`(${BEHIND_MODAL_FN}).apply(null, ${JSON.stringify([trigger.selector])})`) as Promise<boolean>;
  const atLoad = { closed: false };
  await guardedProbe(ctx, element, `"${name}" tried to navigate (blocked)`, async () => {
    if (await behindModal()) {
      await page.keyboard.press("Escape");
      if (await poll(behindModal, (blocked) => !blocked)) {
        info("Trigger is behind an open dialog that could not be closed; skipped");
        return true;
      }
      info("Closed the dialog open at load to reach the trigger");
      atLoad.closed = true;
    }
    const focus = await focusControlViaNvda(session, trigger.selector);
    if (!focus.ok) {
      info(`"${name}" could not be reached with Tab`);
      return atLoad.closed;
    }
    await page.evaluate(SNAPSHOT_EXPR);
    const enter = await driver.press("Enter");
    const dialog = await poll(() => page.evaluate(OPENED_EXPR) as Promise<Opened | null>, (d) => d !== null);
    const enterAction = `Enter on "${name}"`;
    if (dialog === null) {
      info(enterAction, speech(enter));
      info("No dialog opened");
      return true;
    }
    // A portal-rendered dialog may have appeared after the guard last retargeted forms.
    await ctx.guard.retarget();
    const untilClosed = () => poll(() => readState(page, trigger.selector), (s) => !s.open);

    const title = await axName(page, dialog.selector);
    const label = title ? `dialog "${safe(title)}"` : "the dialog";
    let state = await readState(page, trigger.selector);
    const inside = state.focus === "inside";
    const enterIndex = push({
      action: enterAction,
      spoken: speech(enter),
      element,
      expected: "focus moves into the dialog",
      result: inside ? "pass" : dialog.modal ? "fail" : "info",
    });
    if (title === undefined) info("Dialog name could not be read");
    else if (title.trim() === "") {
      report(
        "dialog-no-name",
        {
          message: `Dialog opened by "${name}" has no accessible name.`,
          expected: "an accessible name, e.g. aria-labelledby pointing at its title",
          actual: "no accessible name",
          more: ['NVDA says "dialog" without a name'],
        },
        [enterIndex],
      );
    }
    if (inside) {
      info(/\bdialog\b/i.test(enter.join(" ")) ? 'NVDA said "dialog"' : 'NVDA did not say "dialog"');
    } else if (dialog.modal) {
      report(
        "dialog-focus-not-moved",
        {
          message: `Enter on "${name}" opened ${label}, but focus did not move into it.`,
          expected: "focus moves into the dialog",
          actual: `focus is on ${focusedOn(state)}`,
          more: ["Focus stays outside the dialog"],
        },
        [enterIndex],
      );
    } else {
      info("Focus stayed outside a non-modal dialog");
    }

    if (!dialog.modal) info("Dialog is not modal; Tab containment not checked");
    else if (!inside) info("Focus is not in the dialog; Tab containment not checked");
    else {
      if (ctx.keyboard !== undefined) await captureOpenBaseline(ctx, { blur: true });
      const presses = Math.min(dialog.tabbables + 2, MAX_TAB_PRESSES);
      // A native modal's inert background means body focus is the browser UI, not the page behind.
      const contained = (s: DialogState) => s.focus === "inside" || (dialog.nativeModal && s.focus === "none");
      const walk = async (key: "Tab" | "Shift+Tab") => {
        let spoken: string[] = [];
        for (let i = 1; i <= presses; i++) {
          spoken = await driver.press(key);
          const s = await readState(page, trigger.selector);
          if (!s.open || !contained(s)) return { key, count: i, spoken, state: s };
          if (s.focus === "inside") await noteFocusVisibility(ctx, `${key} in ${label}`, label, steps);
        }
        return { key, count: 0, spoken, state: null };
      };
      const forward = await walk("Tab");
      const left = forward.state !== null ? forward : await walk("Shift+Tab");
      if (left.state !== null && !left.state.open) {
        info("Dialog closed during Tab", speech(left.spoken));
        return true;
      }
      if (left.state === null) {
        push({
          action: `Tab ${presses} times and Shift+Tab ${presses} times in ${label}`,
          spoken: speech(left.spoken),
          element,
          expected: "focus stays in the dialog",
          result: "pass",
        });
      } else {
        const index = push({
          action: `${left.key} ${left.count} time${left.count === 1 ? "" : "s"} in ${label}`,
          spoken: speech(left.spoken),
          element,
          expected: "focus stays in the dialog",
          result: "fail",
        });
        report(
          "dialog-focus-escapes",
          {
            message: `Focus left modal ${label} after ${left.key} was pressed ${left.count} time${left.count === 1 ? "" : "s"}.`,
            expected: `${left.key} keeps focus inside the dialog`,
            actual: `focus moved to ${focusedOn(left.state)}`,
            more: [`Press ${left.key} ${left.count} time${left.count === 1 ? "" : "s"}`, "Focus leaves the dialog while it is still open"],
          },
          [enterIndex, index],
        );
      }
    }

    // Only judged with focus in the dialog; body focus counts for a native modal, as in the Tab walk.
    const before = await readState(page, trigger.selector);
    const judgeEscape = before.focus === "inside" || (dialog.nativeModal && before.focus === "none");
    // NVDA consumes Escape in focus mode; leaving it sends a real Escape that may already close the dialog.
    await driver.exitFocusMode();
    state = await untilClosed();
    let escapeAction = "Escape (leaving focus mode)";
    let escape: string[] = [];
    if (state.open) {
      escapeAction = "Escape";
      escape = await driver.press("Escape");
      state = await untilClosed();
    }
    let viaPage = false;
    if (state.open) {
      await page.keyboard.press("Escape");
      state = await untilClosed();
      viaPage = !state.open;
    }
    let closedBy: "Escape" | "the close control" | null = state.open ? null : "Escape";
    // Keyboard-only runs: with focus held in the dialog, no Escape and no close control may leave the user stuck.
    const noExit = (reason: string) => {
      info("Dialog could not be closed");
      if (ctx.keyboard === undefined || !judgeEscape) return;
      report(
        "dialog-no-keyboard-exit",
        {
          message: `Escape did not close ${label} opened by "${name}", and ${reason}.`,
          expected: "Escape or a keyboard-reachable Close button closes the dialog",
          actual: reason,
          more: ["Press Escape: the dialog stays open", "Look for another keyboard way out of the dialog"],
        },
        [enterIndex],
      );
    };
    if (!judgeEscape) {
      info(escapeAction, speech(escape));
      info("Escape not judged: focus was outside the dialog");
    } else if (closedBy !== null && !viaPage) {
      push({ action: escapeAction, spoken: speech(escape), element, expected: "the dialog closes", result: "pass" });
    } else if (closedBy !== null) {
      info(escapeAction, speech(escape));
      info("Escape did not reach the page through NVDA");
    } else {
      const index = push({ action: escapeAction, spoken: speech(escape), element, expected: "the dialog closes", result: "fail" });
      report(
        "dialog-escape-not-closing",
        {
          message: `Escape did not close ${label} opened by "${name}".`,
          expected: "Escape closes the dialog",
          actual: "the dialog stays open",
          more: ["Press Escape", "The dialog stays open"],
        },
        [enterIndex, index],
      );
    }

    if (closedBy === null) {
      const candidates = (await page.evaluate(CLOSE_CANDIDATES_EXPR)) as (Found & { aria: string })[];
      const close = candidates.find(
        (c) => !SIDE_EFFECT_NAME.test(c.label) && !SIDE_EFFECT_NAME.test(c.aria) && (CLOSE_NAME.test(c.label) || CLOSE_LABEL.test(c.aria)),
      );
      if (close === undefined) {
        noExit("no Close button was found");
        return true;
      }
      const closeRef: ElementRef = { selector: close.selector, html: close.html };
      const closeName = safe(close.label) || "unnamed";
      const reached = await focusControlViaNvda(session, close.selector);
      if (!reached.ok) {
        info(`"${closeName}" could not be reached with Tab`, "", closeRef);
        noExit(`the "${closeName}" button could not be reached with Tab`);
        return true;
      }
      const spoken = await driver.press("Enter");
      state = await untilClosed();
      info(`Enter on "${closeName}"`, speech(spoken), closeRef);
      if (state.open) {
        noExit(`Enter on "${closeName}" did not close it`);
        return true;
      }
      closedBy = "the close control";
    }

    const returned = state.onTrigger;
    const index = push({
      action: `Focus after closing with ${closedBy}`,
      spoken: "",
      element,
      expected: `focus returns to "${name}"`,
      result: returned ? "pass" : "fail",
    });
    if (!returned) {
      report(
        "dialog-focus-not-returned",
        {
          message: `After ${label} closed, focus went to ${focusedOn(state)} instead of "${name}".`,
          expected: `focus returns to "${name}"`,
          actual: `focus is on ${focusedOn(state)}`,
          more: [closedBy === "Escape" ? "Press Escape" : "Activate the dialog's close button", `Focus does not return to "${name}"`],
        },
        [enterIndex, index],
      );
    }
    // Keyboard-only runs: a non-modal dialog must not hold Tab focus; reopened because the checks above closed it.
    if (ctx.keyboard !== undefined && !dialog.modal && returned) {
      await page.evaluate(SNAPSHOT_EXPR);
      await driver.press("Enter");
      const again = await poll(() => page.evaluate(OPENED_EXPR) as Promise<Opened | null>, (d) => d !== null);
      if (again === null) info("Dialog did not open again for the Tab walk");
      else {
        await captureOpenBaseline(ctx, { blur: (await readState(page, trigger.selector)).focus === "inside" });
        await walkPopup(ctx, {
          element,
          label,
          steps,
          inside: async () => {
            const s = await readState(page, trigger.selector);
            return s.open && s.focus === "inside";
          },
          enter: true,
          // Its Close button already got focus out, so a Tab cycle is not a trap (2.1.2).
          exitKnown: closedBy === "the close control",
        });
      }
    }
    return true;
  });
  // guardedProbe has reloaded the page; a dismissal the page remembers keeps the modal closed.
  if (atLoad.closed && !(await poll(behindModal, (open) => open))) {
    info("The dialog open at load did not reopen after reload; later checks see the page without it");
  }
}

/** Opens each dialog trigger through NVDA and checks name, focus move, containment, Escape and focus return; errors stop only this probe. */
export async function probeDialogs(ctx: Ctx, triggers: Found[]): Promise<void> {
  try {
    for (const t of triggers) await probeTrigger(ctx, t);
  } catch (error) {
    const reason = firstLine(error);
    ctx.push({ action: reason === "" ? "Dialog probe stopped" : `Dialog probe stopped: ${reason}`, spoken: "", result: "info" });
    // The menu probe runs next and must not start under an open modal.
    await restoreOriginal(ctx);
  }
}
