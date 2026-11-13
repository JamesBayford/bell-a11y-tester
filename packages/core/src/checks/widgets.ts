import type { Page } from "playwright";
import { buildExpectations } from "../ax/buildExpectations.js";
import { uniqueSelectorSource } from "../ax/selector.js";
import { snippetSource } from "../ax/snippet.js";
import { isKeyboardOnly } from "../drivers/KeyboardDriver.js";
import { focusControlViaNvda, removeFocusSentinel } from "../runner/focusControl.js";
import { withInteractionGuard } from "../runner/interactionGuard.js";
import { restorePage } from "../runner/restorePage.js";
import type { Session } from "../runner/session.js";
import type { CheckResult, ElementRef, Issue, TranscriptStep } from "../types.js";
import { elementRef, makeIssue } from "./issue.js";
import {
  checkOpenDialogs,
  DIALOG_TRIGGER_SOURCE,
  findDialogs,
  findExplicitDialogTriggers,
  MAX_DIALOG_TRIGGERS,
  probeDialogs,
} from "./widgetsDialogs.js";
import {
  findMenusAndComboboxes,
  MAX_COMBOBOXES,
  MAX_LISTBOX_BUTTONS,
  MAX_MENUS,
  MENU_TRIGGER_SOURCE,
  probeComboboxes,
  probeListboxButtons,
  probeMenus,
} from "./widgetsMenus.js";
import {
  type Ctx,
  firstLine,
  type Found,
  guardedProbe,
  LATE_SPEECH_BUDGET_MS,
  OPEN_PAGE,
  safe,
  says,
  SETTLE_MS,
  SIDE_EFFECT_NAME,
  sleep,
  speech,
  withLateSpeech,
} from "./widgetsShared.js";
import { findTogglesAndRadios, MAX_RADIO_GROUPS, MAX_TOGGLES, probeRadioGroups, probeToggles } from "./widgetsToggles.js";
import { captureOpenBaseline, walkPopup } from "./widgetsKeyboard.js";
import { findSelects, MAX_SELECTS, probeSelects } from "./widgetsSelects.js";

const MAX_DISCLOSURES = 10;
const MAX_TABLISTS = 5;
const TAB_SELECTED_STATE = "selected=true";

interface Limits {
  disclosures: number;
  tablists: number;
  dialogs: number;
  menus: number;
  comboboxes: number;
  listboxButtons: number;
  toggles: number;
  radioGroups: number;
  selects: number;
}

const LIMITS: Limits = {
  disclosures: MAX_DISCLOSURES,
  tablists: MAX_TABLISTS,
  dialogs: MAX_DIALOG_TRIGGERS,
  menus: MAX_MENUS,
  comboboxes: MAX_COMBOBOXES,
  listboxButtons: MAX_LISTBOX_BUTTONS,
  toggles: MAX_TOGGLES,
  radioGroups: MAX_RADIO_GROUPS,
  selects: MAX_SELECTS,
};
// No speech to wait for, so keyboard-only runs can open more of each kind.
const KEYBOARD_LIMITS: Limits = {
  disclosures: 25,
  tablists: 10,
  dialogs: 15,
  menus: 15,
  comboboxes: 10,
  listboxButtons: 10,
  toggles: 10,
  radioGroups: 10,
  selects: 10,
};

interface Disclosure extends Found {
  /** aria: has aria-expanded; details: native <summary>; missing: enabled button with no aria-expanded whose aria-controls target starts hidden. */
  kind: "aria" | "details" | "missing";
  /** Selector of the first element named by aria-controls. */
  controls: string | null;
}

interface TabList extends Found {
  vertical: boolean;
  tabs: Found[];
  /** Index of the tab to focus; -1 when there are no tabs. */
  target: number;
  /** How the target tab shows it is selected; class = only a CSS class while no tab has aria-selected="true". */
  selectedBy: "aria" | "class" | null;
}

interface DisclosureState {
  expanded: string | null;
  open: boolean | null;
  visible: boolean | null;
  focused: boolean;
}

// Called with (scopeSelector or null); visible disclosure triggers and tab lists in scope, in document order.
const FIND_FN = `function (scopeSel) {
  var uniqueSelector = (${uniqueSelectorSource});
  var snippet = (${snippetSource});
  var isDialogTrigger = (${DIALOG_TRIGGER_SOURCE});
  var isMenuTrigger = (${MENU_TRIGGER_SOURCE});
  var root = scopeSel === null ? document.documentElement : document.querySelector(scopeSel);
  if (root === null) return { disclosures: [], tablists: [] };
  function all(sel) {
    var list = Array.prototype.slice.call(root.querySelectorAll(sel));
    if (root.matches(sel)) list.unshift(root);
    return list;
  }
  function role(el) { return (el.getAttribute("role") || "").trim().split(/\\s+/)[0].toLowerCase(); }
  function shown(el) { return el.checkVisibility({ visibilityProperty: true, opacityProperty: false }) && el.getBoundingClientRect().height > 0; }
  function found(el) {
    var label = (el.getAttribute("aria-label") || el.textContent || "").replace(/\\s+/g, " ").trim();
    return { selector: uniqueSelector(el), html: snippet(el), label: label };
  }
  function controlTarget(el) {
    var id = (el.getAttribute("aria-controls") || "").trim().split(/\\s+/)[0];
    return id ? document.getElementById(id) : null;
  }
  function controlled(el) {
    var t = controlTarget(el);
    return t === null ? null : uniqueSelector(t);
  }
  function kind(el) {
    var r = role(el);
    var parent = el.parentElement;
    if (el.localName === "summary" && r === "" && parent && parent.localName === "details" && parent.querySelector(":scope > summary") === el) return "details";
    var implicit = el.localName === "button" || (el.localName === "input" && ["button", "submit", "reset"].indexOf(el.type) !== -1)
      ? "button"
      : el.localName === "a" && el.hasAttribute("href") ? "link" : "";
    var effective = r || implicit;
    if (effective !== "button" && effective !== "link") return null;
    if (isDialogTrigger(el) || isMenuTrigger(el)) return null;
    // Menu buttons and listbox triggers belong to the menu and combobox probes.
    if (/^(?:menu|listbox|true)$/i.test((el.getAttribute("aria-haspopup") || "").trim())) return null;
    if (el.hasAttribute("aria-expanded")) return "aria";
    if (effective !== "button" || (el.getAttribute("aria-disabled") || "").toLowerCase() === "true") return null;
    // Only a hidden target suggests a disclosure; aria-controls alone is common on other buttons.
    var t = controlTarget(el);
    return t !== null && !shown(t) ? "missing" : null;
  }
  var disclosures = [];
  all("[aria-expanded], [aria-controls], summary").forEach(function (el) {
    if (!el.checkVisibility() || el.matches(":disabled")) return;
    var k = kind(el);
    if (k === null) return;
    var d = found(el);
    d.kind = k;
    d.controls = k === "details" ? null : controlled(el);
    disclosures.push(d);
  });
  function selected(t) { return (t.getAttribute("aria-selected") || "").toLowerCase() === "true"; }
  function styled(t) { return /(?:^|\\s)(?:active|selected|current|is-active|is-selected)(?:\\s|$)/.test(t.getAttribute("class") || ""); }
  var tablists = all("[role]").filter(function (el) { return role(el) === "tablist" && el.checkVisibility(); }).map(function (list) {
    var tabs = Array.prototype.slice.call(list.querySelectorAll("[role]")).filter(function (t) {
      if (role(t) !== "tab" || !t.checkVisibility()) return false;
      var p = t.parentElement;
      while (p !== null && role(p) !== "tablist") p = p.parentElement;
      return p === list;
    });
    var aria = tabs.filter(selected)[0];
    var styledTabs = aria ? [] : tabs.filter(styled);
    var css = styledTabs.length === 1 ? styledTabs[0] : undefined;
    var target = aria || css || tabs.filter(function (t) { return t.getAttribute("tabindex") === "0"; })[0] || tabs[0];
    var l = found(list);
    l.vertical = (list.getAttribute("aria-orientation") || "").toLowerCase() === "vertical";
    l.tabs = tabs.map(found);
    l.target = target ? tabs.indexOf(target) : -1;
    l.selectedBy = aria ? "aria" : css ? "class" : null;
    return l;
  });
  return { disclosures: disclosures, tablists: tablists };
}`;

// Called with (scopeSelector or null); open shadow roots in scope (nested too) whose own tree holds controls the finders cannot see.
const SHADOW_CONTROLS_FN = `function (scopeSel) {
  var controls = 'input[type="checkbox"], input[type="radio"], [role="checkbox"], [role="switch"], [role="radio"], [aria-pressed], [aria-expanded], [aria-haspopup], [role="tab"], dialog';
  var root = scopeSel === null ? document.documentElement : document.querySelector(scopeSel);
  if (root === null) return 0;
  var count = 0;
  function visit(els) {
    els.forEach(function (el) {
      var sr = el.shadowRoot;
      if (!sr) return;
      if (sr.querySelector(controls) !== null) count++;
      visit(Array.prototype.slice.call(sr.querySelectorAll("*")));
    });
  }
  visit([root].concat(Array.prototype.slice.call(root.querySelectorAll("*"))));
  return count;
}`;

function disclosureState(page: Page, d: Disclosure): Promise<DisclosureState> {
  return page.evaluate(
    ({ sel, regionSel }) => {
      const el = document.querySelector(sel);
      const region = regionSel === null ? null : document.querySelector(regionSel);
      let active = document.activeElement;
      while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
      const details = el?.localName === "summary" ? el.parentElement : null;
      return {
        expanded: el?.getAttribute("aria-expanded") ?? null,
        open: details instanceof HTMLDetailsElement ? details.open : null,
        // Height too, so max-height:0 accordions count as hidden.
        visible:
          region === null
            ? null
            : region.checkVisibility({ visibilityProperty: true, opacityProperty: false }) && region.getBoundingClientRect().height > 0,
        focused: el !== null && active === el,
      };
    },
    { sel: d.selector, regionSel: d.controls },
  );
}

// Index of the focused tab in selectors (-1 when focus is elsewhere) and each tab's aria-selected.
function tabState(page: Page, selectors: string[]): Promise<{ index: number; selected: boolean[] }> {
  return page.evaluate((sels) => {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    const tabs = sels.map((s) => document.querySelector(s));
    return {
      index: active === null ? -1 : tabs.indexOf(active),
      selected: tabs.map((t) => (t?.getAttribute("aria-selected") ?? "").toLowerCase() === "true"),
    };
  }, selectors);
}

const expandedOf = (s: DisclosureState) => (s.open !== null ? String(s.open) : (s.expanded?.trim().toLowerCase() ?? null));
const stateChanged = (a: DisclosureState, b: DisclosureState) => expandedOf(a) !== expandedOf(b);
const visibilityChanged = (a: DisclosureState, b: DisclosureState) => a.visible !== null && b.visible !== null && a.visible !== b.visible;
const changed = (a: DisclosureState, b: DisclosureState) => stateChanged(a, b) || visibilityChanged(a, b);

async function probeDisclosure(ctx: Ctx, d: Disclosure): Promise<void> {
  const { session, push, issues } = ctx;
  const { page, driver } = session;
  const element = ctx.ref(d);
  const name = ctx.name(d);
  const info = (action: string, spoken = "") => push({ action, spoken, element, result: "info" });
  if (SIDE_EFFECT_NAME.test(name)) {
    info("Skipped: name suggests a side effect");
    return;
  }
  // The controlled region, else the details element or the trigger's parent (nav menus often omit aria-controls); never the trigger itself.
  const insideContent = () =>
    page.evaluate(
      ({ sel, regionSel }) => {
        let active = document.activeElement;
        while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
        const trigger = document.querySelector(sel);
        const box = regionSel === null ? (trigger?.parentElement ?? null) : document.querySelector(regionSel);
        if (active === null || active === trigger || box === null || box === document.body || box === document.documentElement) return false;
        return box.contains(active);
      },
      { sel: d.selector, regionSel: d.kind === "details" ? null : d.controls },
    );

  await guardedProbe(ctx, element, `"${name}" tried to navigate (blocked)`, async () => {
    const focus = await focusControlViaNvda(session, d.selector);
    if (!focus.ok) {
      info(`"${name}" could not be reached with Tab`);
      return false;
    }
    const before = await disclosureState(page, d);
    let key = "Enter";
    let phrases = await driver.press(key);
    await sleep(SETTLE_MS);
    let after = await disclosureState(page, d);
    if (!changed(before, after)) {
      info(`Enter on "${name}"`, speech(phrases));
      if (!after.focused) {
        info("Focus moved away after Enter");
        return true;
      }
      key = "Space";
      phrases = await driver.press(key);
      await sleep(SETTLE_MS);
      after = await disclosureState(page, d);
    }
    if (!changed(before, after)) {
      info(`Space on "${name}"`, speech(phrases));
      // Not an issue here: keyboard operability is covered by tabOrder and other rules.
      info("No change after Enter or Space");
      return !after.focused;
    }

    let spoken = speech(phrases);
    if (stateChanged(before, after) && !after.focused) {
      // NVDA reads the newly focused element, not the control's state.
      push({ action: `${key} on "${name}"`, spoken, element, result: "info" });
      info("Focus moved into the content");
      await walkPopup(ctx, { element, label: `the content of "${name}"`, steps: [OPEN_PAGE, `Tab to "${name}"`, `Press ${key}`], inside: insideContent, enter: false });
      return true;
    }
    const now = expandedOf(after);
    const want = now === "true" ? "expanded=true" : now === "false" ? "expanded=false" : null;
    const word = want === "expanded=true" ? "expanded" : "collapsed";
    const shown = after.visible === true;
    let expected: string;
    let finding: { message: string; expected: string; actual: string; heard: string } | undefined;
    if (stateChanged(before, after)) {
      expected = `"${word}" announced`;
      if (want !== null) {
        phrases = await withLateSpeech(ctx, phrases, (p) => says(p, want));
        spoken = speech(phrases);
      }
      if (want !== null && !says(phrases, want)) {
        finding = {
          message: `NVDA did not say "${word}" after ${key} on "${name}".`,
          expected,
          actual: spoken === "" ? "nothing spoken" : `NVDA said "${spoken}"`,
          heard: `NVDA does not say "${word}"`,
        };
      }
    } else if (d.kind === "missing") {
      expected = "aria-expanded on the control";
      finding = {
        message: `"${name}" ${shown ? "shows" : "hides"} the content it controls but has no aria-expanded, so its state is not announced.`,
        expected: "aria-expanded on the control, updated whenever the content opens or closes",
        actual: "no aria-expanded",
        heard: `The content ${shown ? "appears" : "disappears"}; NVDA does not say "expanded" or "collapsed"`,
      };
    } else {
      expected = "aria-expanded updated";
      finding = {
        message: `After ${key} on "${name}", the content it controls was ${shown ? "shown" : "hidden"} but aria-expanded stayed "${now ?? ""}".`,
        expected: `aria-expanded="${shown}"`,
        actual: `aria-expanded="${now ?? ""}"`,
        heard: `The content ${shown ? "appears" : "disappears"} but NVDA still says "${now === "true" ? "expanded" : "collapsed"}"`,
      };
    }
    const index = push({ action: `${key} on "${name}"`, spoken, element, expected, result: finding === undefined ? "pass" : "fail" });
    if (finding !== undefined) {
      issues.push(
        makeIssue("widget-expanded-not-announced", {
          message: finding.message,
          element,
          expected: finding.expected,
          actual: finding.actual,
          stepsToReproduce: [OPEN_PAGE, `Tab to "${name}"`, `Press ${key}`, finding.heard],
          transcriptRefs: [index],
        }),
      );
    }
    // Put the disclosure back; focus that moved elsewhere is left to the page reload.
    const opened = now === "true" || after.open === true || (now === null && after.visible === true);
    if (ctx.keyboard !== undefined && opened && after.focused) {
      await captureOpenBaseline(ctx, { blur: false });
      await walkPopup(ctx, { element, label: `the content of "${name}"`, steps: [OPEN_PAGE, `Tab to "${name}"`, `Press ${key}`], inside: insideContent, enter: true });
      return true;
    }
    if (after.focused) info(`${key} on "${name}" (restore)`, speech(await driver.press(key)));
    return !after.focused;
  });
}

async function probeTablist(ctx: Ctx, list: TabList): Promise<void> {
  const { session, push, issues } = ctx;
  const { page, driver } = session;
  const listRef = ctx.ref(list);
  const target = list.tabs[list.target];
  if (target === undefined) {
    push({ action: "Tab list has no visible tabs", spoken: "", element: listRef, result: "info" });
    return;
  }
  const tabRef = ctx.ref(target);
  const tabName = ctx.name(target);
  const info = (action: string, element = tabRef) => push({ action, spoken: "", element, result: "info" });

  await guardedProbe(ctx, listRef, "A navigation was blocked", async () => {
    const focus = await focusControlViaNvda(session, target.selector);
    if (!focus.ok) {
      info(`Tab "${tabName}" could not be reached with Tab`);
      return false;
    }
    const focusAction = `Tab to tab "${tabName}"`;
    if (list.selectedBy === null) {
      push({ action: focusAction, spoken: speech(focus.spoken), element: tabRef, result: "info" });
    } else {
      const byClass = list.selectedBy === "class";
      // A class-only selection has no state for NVDA to say late.
      const heard = byClass ? focus.spoken : await withLateSpeech(ctx, focus.spoken, (p) => says(p, TAB_SELECTED_STATE));
      const ok = says(heard, TAB_SELECTED_STATE);
      const spoken = speech(heard);
      const index = push({ action: focusAction, spoken, element: tabRef, expected: '"selected" announced', result: ok ? "pass" : "fail" });
      if (!ok) {
        issues.push(
          makeIssue("tabs-selected-not-announced", {
            message: byClass
              ? `Tab "${tabName}" looks selected but has no aria-selected="true", so NVDA cannot say "selected".`
              : `Tab "${tabName}" is selected but NVDA did not say "selected".`,
            element: tabRef,
            expected: byClass ? 'aria-selected="true" on the selected tab' : '"selected" announced',
            actual: byClass ? "selection shown only by a CSS class" : spoken === "" ? "nothing spoken" : `NVDA said "${spoken}"`,
            stepsToReproduce: [OPEN_PAGE, `Tab to the tab "${tabName}"`, 'NVDA does not say "selected"', `Inspect the element: ${target.selector}`],
            transcriptRefs: [index],
          }),
        );
      }
    }
    if (list.tabs.length < 2) {
      info("Only one tab; arrow keys not tested");
      return false;
    }

    const [next, prev] = list.vertical ? (["ArrowDown", "ArrowUp"] as const) : (["ArrowRight", "ArrowLeft"] as const);
    // From the last tab go backwards, so tab lists that do not wrap still move.
    const forward = list.target < list.tabs.length - 1;
    const key = forward ? next : prev;
    const back = forward ? prev : next;
    const selectors = list.tabs.map((t) => t.selector);
    const action = `${key} on tab "${tabName}"`;
    const expected = "focus moves to another tab";
    const phrases = await driver.press(key);
    await sleep(SETTLE_MS);
    const now = await tabState(page, selectors);

    if (now.index === list.target) {
      // Browse mode keeps arrows for NVDA; a key sent straight to the page tells that apart from a widget that ignores it.
      await page.keyboard.press(key);
      await sleep(SETTLE_MS);
      const direct = await tabState(page, selectors);
      if (direct.index >= 0 && direct.index !== list.target) {
        push({ action, spoken: speech(phrases), element: tabRef, expected, result: "info" });
        info("Arrow key did not reach the page through NVDA (browse mode)");
        await page.keyboard.press(back);
        return false;
      }
      const index = push({ action, spoken: speech(phrases), element: tabRef, expected, result: "fail" });
      issues.push(
        makeIssue("tabs-arrow-keys", {
          message: `${key} did not move focus from tab "${tabName}" to another tab.`,
          element: listRef,
          expected: `${key} moves focus to the ${forward ? "next" : "previous"} tab`,
          actual: "focus stays on the same tab",
          stepsToReproduce: [OPEN_PAGE, `Tab to the tab "${tabName}"`, `Press ${key}`, "Focus stays on the same tab"],
          transcriptRefs: [index],
        }),
      );
      return false;
    }
    const moved = list.tabs[now.index];
    if (moved === undefined) {
      push({ action, spoken: speech(phrases), element: tabRef, expected, result: "info" });
      info(`Focus left the tab list after ${key}`);
      return true;
    }

    const movedRef = ctx.ref(moved);
    const movedName = ctx.name(moved);
    const autoSelected = now.selected[now.index] === true;
    const heard = autoSelected ? await withLateSpeech(ctx, phrases, (p) => says(p, TAB_SELECTED_STATE)) : phrases;
    const ok = !autoSelected || says(heard, TAB_SELECTED_STATE);
    const spoken = speech(heard);
    const index = push({
      action,
      spoken,
      element: movedRef,
      expected: autoSelected ? `${expected} and "selected" announced` : expected,
      result: ok ? "pass" : "fail",
    });
    if (!ok) {
      issues.push(
        makeIssue("tabs-selected-not-announced", {
          message: `${key} selected tab "${movedName}" but NVDA did not say "selected".`,
          element: movedRef,
          expected: '"selected" announced',
          actual: spoken === "" ? "nothing spoken" : `NVDA said "${spoken}"`,
          stepsToReproduce: [OPEN_PAGE, `Tab to the tab "${tabName}"`, `Press ${key}`, 'NVDA does not say "selected"'],
          transcriptRefs: [index],
        }),
      );
    }
    if (!autoSelected) info("Arrow key moved focus without selecting the tab (manual activation)", movedRef);
    push({ action: `${back} (restore)`, spoken: speech(await driver.press(back)), element: movedRef, result: "info" });
    return false;
  });
}

async function check(
  session: Session,
  transcript: TranscriptStep[],
  dialogTriggers: readonly string[],
  lateSpeechBudgetMs: number,
): Promise<Issue[]> {
  const { page, scope } = session;
  const push = (step: Omit<TranscriptStep, "index" | "checkId">) => {
    const index = transcript.length;
    transcript.push({ index, checkId: "widgets", ...step });
    return index;
  };
  const found = (await page.evaluate(`(${FIND_FN}).apply(null, ${JSON.stringify([scope ?? null])})`)) as {
    disclosures: Disclosure[];
    tablists: TabList[];
  };
  const dialogs = await findDialogs(page, scope ?? null);
  // Stories often render dialogs in portals, so explicit triggers are looked up outside the scope too.
  if (scope !== undefined && dialogTriggers.length > 0) {
    push({ action: "Dialog triggers from --dialog-trigger are searched in the whole page, not only the scope", spoken: "", result: "info" });
  }
  const explicit = await findExplicitDialogTriggers(page, dialogTriggers);
  for (const action of explicit.skipped) push({ action, spoken: "", result: "info" });
  // Explicit triggers first; side-effect names are still skipped by the probe.
  const triggers: Found[] = [];
  for (const t of [...explicit.triggers, ...dialogs.triggers]) {
    if (!triggers.some((x) => x.selector === t.selector)) triggers.push(t);
  }
  const explicitSelectors = new Set(explicit.triggers.map((t) => t.selector));
  const candidates = await findMenusAndComboboxes(page, scope ?? null);
  const menus = candidates.menus.filter((m) => !explicitSelectors.has(m.selector));
  const { comboboxes } = candidates;
  const listboxButtons = candidates.listboxButtons.filter((b) => !explicitSelectors.has(b.selector));
  const toggleCandidates = await findTogglesAndRadios(page, scope ?? null);
  const toggles = toggleCandidates.toggles.filter((t) => !explicitSelectors.has(t.selector));
  const { radioGroups } = toggleCandidates;
  const disclosures = found.disclosures.filter((d) => !explicitSelectors.has(d.selector));
  const { tablists } = found;
  const selects = (await findSelects(page, scope ?? null)).filter((s) => !explicitSelectors.has(s.selector));
  const probes =
    disclosures.length +
    tablists.length +
    triggers.length +
    menus.length +
    comboboxes.length +
    listboxButtons.length +
    toggles.length +
    radioGroups.length +
    selects.length;
  const shadowHosts = (await page.evaluate(`(${SHADOW_CONTROLS_FN}).apply(null, ${JSON.stringify([scope ?? null])})`)) as number;
  if (shadowHosts > 0) {
    push({ action: `${shadowHosts} shadow DOM component(s) contain controls that were not probed`, spoken: "", result: "info" });
  }
  if (probes === 0 && dialogs.open.length === 0) {
    push({ action: "No disclosures, tabs, dialogs, menus, comboboxes, listbox buttons, toggles, radio groups or selects found", spoken: "", result: "info" });
    return [];
  }
  const bySelector = new Map((await buildExpectations(page, scope === undefined ? {} : { scope })).map((e) => [e.selector, e] as const));
  const issues: Issue[] = [];
  const ref = (f: Found): ElementRef => {
    const e = bySelector.get(f.selector);
    return e === undefined ? { selector: f.selector, html: f.html } : elementRef(e);
  };
  const name = (f: Found) => safe(bySelector.get(f.selector)?.name.trim() || f.label) || "unnamed";
  checkOpenDialogs({ push, issues, ref }, dialogs.open);
  if (probes === 0) return issues;
  const keyboardOnly = isKeyboardOnly(session.driver);
  const limit = keyboardOnly ? KEYBOARD_LIMITS : LIMITS;
  const capped: [number, number, string][] = [
    [disclosures.length, limit.disclosures, "disclosures"],
    [tablists.length, limit.tablists, "tab lists"],
    [triggers.length, limit.dialogs, "dialog triggers"],
    [menus.length, limit.menus, "menus"],
    [comboboxes.length, limit.comboboxes, "comboboxes"],
    [listboxButtons.length, limit.listboxButtons, "listbox buttons"],
    [toggles.length, limit.toggles, "toggles"],
    [radioGroups.length, limit.radioGroups, "radio groups"],
    [selects.length, limit.selects, "selects"],
  ];
  for (const [count, max, what] of capped) {
    if (count > max) push({ action: `Checked the first ${max} of ${count} ${what}`, spoken: "", result: "info" });
  }

  const original = page.url();
  try {
    // One guard for probes and the final reload, so delayed requests from the last probe stay blocked.
    await withInteractionGuard(page, async (guard) => {
      const ctx: Ctx = {
        session,
        guard,
        original,
        push,
        issues,
        ref,
        name,
        lateBudget: { leftMs: lateSpeechBudgetMs, noted: false },
        ...(keyboardOnly && { keyboard: { notVisible: new Set<string>() } }),
      };
      try {
        for (const d of disclosures.slice(0, limit.disclosures)) await probeDisclosure(ctx, d);
        for (const l of tablists.slice(0, limit.tablists)) await probeTablist(ctx, l);
        await probeDialogs(ctx, triggers.slice(0, limit.dialogs));
        await probeMenus(ctx, menus.slice(0, limit.menus));
        await probeComboboxes(ctx, comboboxes.slice(0, limit.comboboxes));
        await probeListboxButtons(ctx, listboxButtons.slice(0, limit.listboxButtons));
        await probeToggles(ctx, toggles.slice(0, limit.toggles));
        await probeRadioGroups(ctx, radioGroups.slice(0, limit.radioGroups));
        await probeSelects(ctx, selects.slice(0, limit.selects));
      } finally {
        await removeFocusSentinel(page);
        guard.allowNavigation = true;
        // Later checks (axe, tabOrder, links) need the original page.
        await restorePage(session, original, "testing widgets");
      }
    });
  } catch (error) {
    const reason = firstLine(error);
    push({ action: reason === "" ? "Widget probe stopped" : `Widget probe stopped: ${reason}`, spoken: "", result: "info" });
  }
  return issues;
}

/**
 * Presses Enter/Space on disclosures (max 10), arrow keys in tab lists (max 5), opens dialogs, menus, comboboxes and listbox buttons,
 * toggles checkboxes, switches and toggle buttons and moves radio selections (max 5 each), changes native selects (max 5)
 * to catch ones that navigate on change, then reloads the page.
 */
export async function runWidgetsCheck(
  session: Session,
  opts: { dialogTriggers?: readonly string[]; /** Tests only. */ lateSpeechBudgetMs?: number } = {},
): Promise<CheckResult> {
  const transcript: TranscriptStep[] = [];
  try {
    const issues = await check(session, transcript, opts.dialogTriggers ?? [], opts.lateSpeechBudgetMs ?? LATE_SPEECH_BUDGET_MS);
    return { checkId: "widgets", status: "completed", transcript, issues };
  } catch (error) {
    // First line only, so stacks or quoted page text never reach the report.
    const message = firstLine(error);
    return { checkId: "widgets", status: "errored", error: message || "Widgets check failed.", transcript, issues: [] };
  }
}
