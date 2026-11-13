import type { Page } from "playwright";
import { uniqueSelectorSource } from "../ax/selector.js";
import { snippetSource } from "../ax/snippet.js";
import { focusControlViaNvda } from "../runner/focusControl.js";
import { parseNvdaPhrase } from "../speech/parseNvda.js";
import type { ElementRef } from "../types.js";
import { makeIssue } from "./issue.js";
import { DIALOG_TRIGGER_SOURCE } from "./widgetsDialogs.js";
import { captureOpenBaseline, walkPopup } from "./widgetsKeyboard.js";
import {
  announced,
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
  withLateSpeech,
} from "./widgetsShared.js";

export const MAX_MENUS = 5;
export const MAX_COMBOBOXES = 5;
export const MAX_LISTBOX_BUTTONS = 5;

const ROLE_SOURCE = `function (el) {
  return el === null ? "" : (el.getAttribute("role") || "").trim().split(/\\s+/)[0].toLowerCase();
}`;

const SHOWN_SOURCE = `function (el) {
  if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
  var r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}`;

/** In-page predicate: a button or link that opens a menu (also used to keep these out of the disclosure probe). */
export const MENU_TRIGGER_SOURCE = `function (el) {
  var role = (${ROLE_SOURCE});
  var isDialogTrigger = (${DIALOG_TRIGGER_SOURCE});
  var implicit = el.localName === "button" || (el.localName === "input" && ["button", "submit", "reset"].indexOf(el.type) !== -1)
    ? "button"
    : el.localName === "a" && el.hasAttribute("href") ? "link" : "";
  var effective = role(el) || implicit;
  if (effective !== "button" && effective !== "link") return false;
  if (isDialogTrigger(el)) return false;
  var id = (el.getAttribute("aria-controls") || "").trim().split(/\\s+/)[0];
  var target = role(id ? document.getElementById(id) : null);
  var popup = (el.getAttribute("aria-haspopup") || "").trim().toLowerCase();
  if (popup === "menu") return true;
  if (popup === "true") return target !== "listbox" && target !== "dialog" && target !== "alertdialog";
  return target === "menu";
}`;

// Called with (scopeSelector or null); usable menu triggers, comboboxes and listbox buttons in scope, in document order.
const FIND_FN = `function (scopeSel) {
  var uniqueSelector = (${uniqueSelectorSource});
  var snippet = (${snippetSource});
  var role = (${ROLE_SOURCE});
  var isMenuTrigger = (${MENU_TRIGGER_SOURCE});
  var root = scopeSel === null ? document.documentElement : document.querySelector(scopeSel);
  if (root === null) return { menus: [], comboboxes: [], listboxButtons: [] };
  function all(sel) {
    var list = Array.prototype.slice.call(root.querySelectorAll(sel));
    if (root.matches(sel)) list.unshift(root);
    return list;
  }
  function clean(s) { return (s || "").replace(/\\s+/g, " ").trim(); }
  function usable(el) {
    return el.checkVisibility() && !el.matches(":disabled") && (el.getAttribute("aria-disabled") || "").toLowerCase() !== "true";
  }
  function found(el, label) { return { selector: uniqueSelector(el), html: snippet(el), label: label }; }
  function isItem(el) { var r = role(el); return r === "menuitem" || r === "menuitemcheckbox" || r === "menuitemradio"; }
  var menus = [];
  all("[aria-haspopup], [aria-controls], [role]").forEach(function (el) {
    if (role(el) === "menubar") {
      var item = Array.prototype.filter.call(el.querySelectorAll("[role]"), function (i) {
        if (!isItem(i) || !usable(i)) return false;
        var p = i.parentElement;
        while (p !== null && role(p) !== "menubar" && role(p) !== "menu") p = p.parentElement;
        var popup = (i.getAttribute("aria-haspopup") || "").trim().toLowerCase();
        return p === el && ((popup !== "" && popup !== "false") || i.hasAttribute("aria-expanded"));
      })[0];
      if (item) {
        var m = found(item, clean(item.getAttribute("aria-label") || item.textContent));
        m.bar = true;
        menus.push(m);
      }
      return;
    }
    if (!usable(el) || !isMenuTrigger(el)) return;
    var b = found(el, clean(el.getAttribute("aria-label") || el.textContent));
    b.bar = false;
    menus.push(b);
  });
  var comboboxes = [];
  all("[role]").forEach(function (box) {
    if (role(box) !== "combobox") return;
    // ARIA 1.1 wraps a textbox in the combobox; the focusable element is the one to probe.
    var own = box.localName === "input" || box.localName === "textarea" || box.isContentEditable || box.tabIndex >= 0;
    var target = own ? box : Array.prototype.filter.call(
      box.querySelectorAll('input, textarea, [contenteditable], [role="textbox"], [role="searchbox"], [tabindex]'),
      function (e) { return e.tabIndex >= 0; }
    )[0];
    if (!target || box.localName === "select" || target.localName === "select") return;
    if (target.localName === "input" && target.hasAttribute("list")) return;
    if (!usable(box) || !usable(target) || target.readOnly === true) return;
    if ((target.getAttribute("aria-readonly") || box.getAttribute("aria-readonly") || "").toLowerCase() === "true") return;
    var labelled = target.labels && target.labels.length > 0 ? target.labels[0].textContent : "";
    var c = found(target, clean(target.getAttribute("aria-label") || box.getAttribute("aria-label") || labelled || target.getAttribute("placeholder")));
    c.box = uniqueSelector(box);
    comboboxes.push(c);
  });
  var listboxButtons = [];
  function controlsListbox(el) {
    var id = (el.getAttribute("aria-controls") || "").trim().split(/\\s+/)[0];
    var home = el.getRootNode();
    return id !== "" && typeof home.getElementById === "function" && role(home.getElementById(id)) === "listbox";
  }
  all("[aria-haspopup]").forEach(function (el) {
    var popup = (el.getAttribute("aria-haspopup") || "").trim().toLowerCase();
    if (popup !== "listbox" && !(popup === "true" && controlsListbox(el))) return;
    var implicit = el.localName === "button" || (el.localName === "input" && ["button", "submit", "reset"].indexOf(el.type) !== -1);
    var r = role(el);
    if (r !== "button" && !(r === "" && implicit)) return;
    if (!usable(el) || isMenuTrigger(el)) return;
    listboxButtons.push(found(el, clean(el.getAttribute("aria-label") || el.textContent)));
  });
  return { menus: menus, comboboxes: comboboxes, listboxButtons: listboxButtons };
}`;

// Called with (triggerSelector); whether the menu is open, focus is on the trigger, and the focused/active menu item.
const MENU_STATE_FN = `function (sel) {
  var role = (${ROLE_SOURCE});
  var shown = (${SHOWN_SOURCE});
  function isItem(e) { var r = role(e); return r === "menuitem" || r === "menuitemcheckbox" || r === "menuitemradio"; }
  var t = document.querySelector(sel);
  if (t === null) return { open: false, onTrigger: false, item: null, tabbable: null, inMenu: false };
  var menu = null;
  (t.getAttribute("aria-controls") || "").trim().split(/\\s+/).forEach(function (id) {
    var m = id ? document.getElementById(id) : null;
    if (menu === null && m !== null && role(m) === "menu") menu = m;
  });
  if (menu === null && t.id) {
    menu = Array.prototype.filter.call(document.querySelectorAll("[aria-labelledby]"), function (m) {
      return role(m) === "menu" && (m.getAttribute("aria-labelledby") || "").trim().split(/\\s+/).indexOf(t.id) !== -1;
    })[0] || null;
  }
  if (menu === null) {
    menu = Array.prototype.filter.call((t.parentElement || document.body).querySelectorAll("[role]"), function (m) {
      return role(m) === "menu" && (t.contains(m) || (t.compareDocumentPosition(m) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
    })[0] || null;
  }
  var active = document.activeElement;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
  var item = null;
  if (active && active !== t && isItem(active) && (menu === null || menu.contains(active))) item = active;
  [active, t, menu].forEach(function (e) {
    if (item !== null || !e) return;
    var d = document.getElementById(e.getAttribute("aria-activedescendant") || "");
    if (d !== null && d !== t && isItem(d) && (menu === null || menu.contains(d))) item = d;
  });
  var expanded = (t.getAttribute("aria-expanded") || "").trim().toLowerCase() === "true";
  return {
    open: (menu !== null && shown(menu)) || expanded || item !== null,
    onTrigger: active === t,
    item: item === null ? null : (item.getAttribute("aria-label") || item.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 200),
    tabbable: menu === null ? null : Array.prototype.some.call(menu.querySelectorAll("[role]"), function (i) { return isItem(i) && i.tabIndex >= 0; }),
    inMenu: menu !== null && !!active && menu.contains(active)
  };
}`;

// Called with (exemptSelector or null): a non-item trigger whose own clicks are allowed. Re-run after every reload.
const ACTIVATION_BLOCKER_FN = `function (exemptSel) {
  window.__bellA11yExempt = exemptSel;
  if (window.__bellA11yActivationBlocker) return;
  window.__bellA11yActivationBlocker = true;
  window.__bellA11yBlockedActivations = 0;
  var role = (${ROLE_SOURCE});
  function isItem(el) { return el instanceof Element && /^(?:menuitem|menuitemcheckbox|menuitemradio|option)$/.test(role(el)); }
  function hit(node) {
    var t = node instanceof Element ? node : node && node.parentElement;
    if (!t) return false;
    if (isItem(t)) return true;
    var id = t.getAttribute("aria-activedescendant");
    var root = t.getRootNode();
    if (id && isItem(root.getElementById ? root.getElementById(id) : document.getElementById(id))) return true;
    var exempt = window.__bellA11yExempt ? document.querySelector(window.__bellA11yExempt) : null;
    if (exempt !== null && !isItem(exempt) && exempt.contains(t)) return false;
    return isItem(t.closest('[role^="menuitem"], [role="option"]'));
  }
  function block(e) {
    if (e.type !== "click" && e.key !== "Enter" && e.key !== " ") return;
    if (!hit(e.composedPath()[0])) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    // keyup Enter activates nothing; it reaches an item whenever a click on the trigger moved focus there.
    if (e.type !== "keyup" || e.key !== "Enter") window.__bellA11yBlockedActivations++;
  }
  ["keydown", "keypress", "keyup", "click"].forEach(function (type) { window.addEventListener(type, block, true); });
}`;

/** Blocks Enter, Space and clicks on menu items and options in the page (capture phase on window); lost on reload. */
export function installActivationBlocker(page: Page, exemptSelector: string | null): Promise<unknown> {
  return page.evaluate(`(${ACTIVATION_BLOCKER_FN}).apply(null, ${JSON.stringify([exemptSelector])})`);
}

const takeBlockedActivations = (page: Page) =>
  page
    .evaluate("(function () { var n = window.__bellA11yBlockedActivations || 0; window.__bellA11yBlockedActivations = 0; return n; })()")
    .then((n) => (typeof n === "number" ? n : 0))
    .catch(() => 0);

// Runs probe with the blocker installed; reload() restores the page and reinstalls it, keeping the count.
async function withActivationBlocker(
  ctx: Ctx,
  element: ElementRef,
  exempt: string | null,
  probe: (reload: () => Promise<void>) => Promise<boolean>,
): Promise<boolean> {
  let blocked = 0;
  await installActivationBlocker(ctx.session.page, exempt);
  const reload = async () => {
    blocked += await takeBlockedActivations(ctx.session.page);
    await restoreOriginal(ctx);
    await installActivationBlocker(ctx.session.page, exempt);
  };
  try {
    return await probe(reload);
  } finally {
    blocked += await takeBlockedActivations(ctx.session.page);
    if (blocked > 0) ctx.push({ action: `Blocked an item activation (${blocked})`, spoken: "", element, result: "info" });
  }
}

// Called with (targetSelector, boxSelector); whether the list is open, focus is on the target, and the active option.
const COMBO_STATE_FN = `function (sel, boxSel) {
  var uniqueSelector = (${uniqueSelectorSource});
  var role = (${ROLE_SOURCE});
  var shown = (${SHOWN_SOURCE});
  var t = document.querySelector(sel);
  if (t === null) return { open: false, onTarget: false, option: null };
  var box = document.querySelector(boxSel) || t;
  function byIds(v) {
    return (v || "").trim().split(/\\s+/).map(function (id) { return id ? document.getElementById(id) : null; }).filter(Boolean);
  }
  var refs = byIds(t.getAttribute("aria-controls")).concat(
    byIds(box.getAttribute("aria-controls")), byIds(box.getAttribute("aria-owns")), byIds(t.getAttribute("aria-owns"))
  );
  var list = refs.filter(function (e) { return role(e) === "listbox"; })[0] || null;
  if (list === null) {
    list = Array.prototype.filter.call((box.parentElement || document.body).querySelectorAll("[role]"), function (m) {
      return role(m) === "listbox" && (box.contains(m) || (box.compareDocumentPosition(m) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
    })[0] || null;
  }
  var options = list === null ? [] : Array.prototype.filter.call(list.querySelectorAll("[role]"), function (o) { return role(o) === "option" && shown(o); });
  var expanded = (box.getAttribute("aria-expanded") || t.getAttribute("aria-expanded") || "").trim().toLowerCase() === "true";
  var active = document.activeElement;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
  var option = null;
  [active, t, box].forEach(function (e) {
    if (option !== null || !e) return;
    var d = document.getElementById(e.getAttribute("aria-activedescendant") || "");
    if (d !== null && role(d) === "option") option = d;
  });
  if (option === null && active && role(active) === "option") option = active;
  return {
    open: (list !== null && shown(list) && options.length > 0) || expanded,
    onTarget: active === t,
    option: option === null ? null : { selector: uniqueSelector(option), text: (option.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 200) }
  };
}`;

// Called with (buttonSelector); the button's aria-expanded, whether its listbox is shown, and the active and selected options.
const LISTBOX_STATE_FN = `function (sel) {
  var uniqueSelector = (${uniqueSelectorSource});
  var role = (${ROLE_SOURCE});
  var shown = (${SHOWN_SOURCE});
  var t = document.querySelector(sel);
  if (t === null) return { expanded: null, shown: false, onTrigger: false, option: null, selected: null };
  function byIds(v) {
    return (v || "").trim().split(/\\s+/).map(function (id) { return id ? document.getElementById(id) : null; }).filter(Boolean);
  }
  var list = byIds(t.getAttribute("aria-controls")).concat(byIds(t.getAttribute("aria-owns"))).filter(function (e) { return role(e) === "listbox"; })[0] || null;
  if (list === null) {
    list = Array.prototype.filter.call((t.parentElement || document.body).querySelectorAll("[role]"), function (m) {
      return role(m) === "listbox" && (t.compareDocumentPosition(m) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    })[0] || null;
  }
  var active = document.activeElement;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
  var option = null;
  [active, t, list].forEach(function (e) {
    if (option !== null || !e) return;
    var d = document.getElementById(e.getAttribute("aria-activedescendant") || "");
    if (d !== null && role(d) === "option") option = d;
  });
  if (option === null && active && role(active) === "option") option = active;
  var selected = list === null ? null : Array.prototype.filter.call(list.querySelectorAll("[role]"), function (o) {
    return role(o) === "option" && (o.getAttribute("aria-selected") || "").trim().toLowerCase() === "true";
  })[0] || null;
  function ref(o) { return o === null ? null : { selector: uniqueSelector(o), text: (o.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 200) }; }
  var expanded = t.getAttribute("aria-expanded");
  return {
    expanded: expanded === null ? null : expanded.trim().toLowerCase(),
    shown: list !== null && shown(list),
    onTrigger: active === t,
    option: ref(option),
    selected: ref(selected)
  };
}`;

export interface Menu extends Found {
  /** First menu bar item with a submenu; opened with Down Arrow only, since it is itself a menu item. */
  bar: boolean;
}

export interface Combobox extends Found {
  /** The role=combobox element; differs from selector for the ARIA 1.1 wrapper pattern. */
  box: string;
}

interface MenuState {
  open: boolean;
  onTrigger: boolean;
  /** Name of the focused or aria-activedescendant menu item. */
  item: string | null;
  /** Whether any item in the menu has tabIndex >= 0; null when the menu element was not found. */
  tabbable: boolean | null;
  /** DOM focus is inside the menu element. */
  inMenu: boolean;
}

interface ComboState {
  open: boolean;
  onTarget: boolean;
  option: { selector: string; text: string } | null;
}

interface ListboxState {
  /** Lowercased aria-expanded of the button; null when absent. */
  expanded: string | null;
  shown: boolean;
  onTrigger: boolean;
  /** Focused or aria-activedescendant option. */
  option: { selector: string; text: string } | null;
  /** First option with aria-selected="true". */
  selected: { selector: string; text: string } | null;
}

type Candidates = { menus: Menu[]; comboboxes: Combobox[]; listboxButtons: Found[] };

export function findMenusAndComboboxes(page: Page, scope: string | null): Promise<Candidates> {
  return page.evaluate(`(${FIND_FN}).apply(null, ${JSON.stringify([scope])})`) as Promise<Candidates>;
}

const menuState = (page: Page, sel: string) => page.evaluate(`(${MENU_STATE_FN}).apply(null, ${JSON.stringify([sel])})`) as Promise<MenuState>;
const comboState = (page: Page, c: Combobox) =>
  page.evaluate(`(${COMBO_STATE_FN}).apply(null, ${JSON.stringify([c.selector, c.box])})`) as Promise<ComboState>;
const comboChanged = (a: ComboState, b: ComboState) =>
  a.open !== b.open || a.onTarget !== b.onTarget || a.option?.selector !== b.option?.selector;
const listboxState = (page: Page, sel: string) =>
  page.evaluate(`(${LISTBOX_STATE_FN}).apply(null, ${JSON.stringify([sel])})`) as Promise<ListboxState>;

// After Enter on a listbox button: "expanded", or the list or its active option (option is null while focus stays on the button).
function listAnnounced(phrases: string[], option: string | null): boolean {
  const p = parseNvdaPhrase(phrases.join(", "));
  if (p.states.includes("expanded=true") || p.states.includes("selected=true")) return true;
  if (p.roles.includes("list") || p.roles.includes("list item")) return true;
  return option !== null && option !== "" && announced(phrases, option);
}

// NVDA consumes Escape in focus mode and leaving it may send one, so Escape is pressed only if still open.
async function closeViaNvda(ctx: Ctx, isOpen: () => Promise<boolean>, element: ElementRef): Promise<boolean> {
  const { session, push } = ctx;
  await session.driver.exitFocusMode();
  if (!(await poll(isOpen, (open) => !open))) {
    push({ action: "Escape (leaving focus mode)", spoken: "", element, result: "info" });
    return true;
  }
  const spoken = await session.driver.press("Escape");
  const open = await poll(isOpen, (o) => !o);
  push({ action: "Escape", spoken: speech(spoken), element, result: "info" });
  return !open;
}

// Keyboard-only runs: reopens the menu from its button with the key that opened it, then Tabs through it.
async function walkMenu(ctx: Ctx, menu: Menu, element: ElementRef, name: string, openKey: string): Promise<void> {
  const { page } = ctx.session;
  const read = () => menuState(page, menu.selector);
  let state = await read();
  if (!state.open) {
    const focused = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!(el instanceof HTMLElement)) return false;
      el.focus();
      return document.activeElement === el;
    }, menu.selector);
    if (!focused) return;
    await page.keyboard.press(openKey);
    state = await poll(read, (s) => s.open);
  }
  if (!state.open) {
    ctx.push({ action: "Menu did not open again for the Tab walk", spoken: "", element, result: "info" });
    return;
  }
  const arrowed = state.onTrigger;
  if (arrowed) {
    await captureOpenBaseline(ctx, { blur: false });
    await page.keyboard.press("ArrowDown");
    await poll(read, (s) => s.inMenu);
  }
  const label = `menu "${name}"`;
  await walkPopup(ctx, {
    element,
    label,
    steps: [OPEN_PAGE, `Tab to "${name}"`, arrowed ? `Press ${openKey}, then Down Arrow` : `Press ${openKey}`],
    inside: async () => (await read()).inMenu,
    enter: true,
  });
}

async function probeMenu(ctx: Ctx, menu: Menu): Promise<void> {
  const { session, push, issues } = ctx;
  const { page, driver } = session;
  const element = ctx.ref(menu);
  const name = ctx.name(menu);
  const info = (action: string, spoken = "") => push({ action, spoken, element, result: "info" });
  if (SIDE_EFFECT_NAME.test(name)) {
    info("Skipped: name suggests a side effect");
    return;
  }
  const read = () => menuState(page, menu.selector);
  const isOpen = async () => (await read()).open;
  // Enter or Space is only ever pressed on a menu button, never on a menu item.
  const nvdaKey = menu.bar ? "ArrowDown" : "Enter";
  const keys = menu.bar ? ["ArrowDown"] : ["Enter", "Space", "ArrowDown"];

  const probe = async (reload: () => Promise<void>): Promise<boolean> => {
    if ((await read()).open) {
      info("Menu was already open; not probed");
      return false;
    }
    // Speech only: NVDA's browse-mode Enter is a click, so it does not prove keyboard support.
    const focus = await focusControlViaNvda(session, menu.selector);
    if (!focus.ok) info(`"${name}" could not be reached with Tab`);
    else {
      const spoken = await driver.press(nvdaKey);
      const opened = (await poll(read, (s) => s.open)).open;
      info(`${nvdaKey} on "${name}"`, speech(spoken));
      if (!opened) info(`Menu did not open with NVDA ${nvdaKey}`);
      else if (!(await closeViaNvda(ctx, isOpen, element))) {
        info("Menu stayed open; page reloaded");
        await reload();
        await ctx.guard.retarget();
      }
    }

    // Keyboard alone, sent straight to the page (2.1.1).
    const focused = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!(el instanceof HTMLElement)) return false;
      el.focus();
      return document.activeElement === el;
    }, menu.selector);
    if (!focused) {
      info(`"${name}" could not be focused`);
      return true;
    }
    const tried: string[] = [];
    let state = await read();
    for (const key of keys) {
      if (state.open || !state.onTrigger) break;
      tried.push(key);
      await page.keyboard.press(key);
      state = await poll(read, (s) => s.open);
    }
    const openedWith = tried.at(-1);
    if (openedWith === undefined) {
      info(state.open ? "Menu was already open" : `"${name}" lost focus`);
      return true;
    }
    const keyAction = `Keyboard ${tried.join(", ")} on "${name}"`;
    if (!state.open && tried.length < keys.length) {
      info(keyAction);
      info(`Focus moved away after ${openedWith}`);
      return true;
    }
    if (!state.open) {
      const index = push({ action: keyAction, spoken: "", element, expected: "the menu opens", result: "fail" });
      issues.push(
        makeIssue("menu-not-keyboard-operable", {
          message: menu.bar
            ? `Menu bar item "${name}" did not open with Down Arrow.`
            : `Menu button "${name}" did not open with Enter, Space or Down Arrow.`,
          element,
          expected: menu.bar ? "Down Arrow opens the submenu" : "Enter, Space or Down Arrow opens the menu",
          actual: "the menu does not open",
          stepsToReproduce: [OPEN_PAGE, `Tab to "${name}"`, menu.bar ? "Press Down Arrow" : "Press Enter, then Space, then Down Arrow", "The menu does not open"],
          transcriptRefs: [index],
        }),
      );
      return true;
    }
    push({ action: keyAction, spoken: "", element, expected: "the menu opens", result: "pass" });

    // Some menus focus the first item on open, so a second Down Arrow only when focus is still on the button.
    await page.keyboard.press("ArrowDown");
    state = await poll(read, (s) => s.item !== null);
    let arrows = "ArrowDown";
    if (state.item === null && state.onTrigger) {
      await page.keyboard.press("ArrowDown");
      state = await poll(read, (s) => s.item !== null);
      arrows = "ArrowDown twice";
    }
    const arrowIndex = push({
      action: `Keyboard ${arrows} in menu "${name}"`,
      spoken: "",
      element,
      expected: "focus moves to a menu item",
      result: state.item === null ? "fail" : "pass",
    });
    if (state.item === null) {
      // Items reachable with Tab keep the menu operable, so arrow-key support is then best practice only.
      const unreachable = state.tabbable === false;
      issues.push(
        makeIssue(unreachable ? "menu-not-keyboard-operable" : "menu-arrow-keys", {
          message: unreachable
            ? `Menu "${name}" opened, but its items cannot be reached with the keyboard.`
            : `Menu "${name}" opened, but Down Arrow did not move to a menu item.`,
          element,
          expected: "Down Arrow moves focus (or aria-activedescendant) to a menu item",
          actual: state.onTrigger ? "focus stays on the menu button" : "no menu item is focused or active",
          stepsToReproduce: [OPEN_PAGE, `Tab to "${name}"`, `Press ${openedWith}`, "Press Down Arrow", "No menu item gets focus"],
          transcriptRefs: [arrowIndex],
        }),
      );
    } else info(`Menu item "${safe(state.item)}" highlighted`);

    await page.keyboard.press("Escape");
    state = await poll(read, (s) => !s.open);
    info(
      state.open
        ? "Keyboard Escape: the menu stayed open"
        : state.onTrigger
          ? "Keyboard Escape: the menu closed and focus returned to the button"
          : "Keyboard Escape: the menu closed but focus did not return to the button",
    );
    if (ctx.keyboard !== undefined) await walkMenu(ctx, menu, element, name, openedWith);
    return true;
  };
  await guardedProbe(ctx, element, `"${name}" tried to navigate (blocked)`, () => withActivationBlocker(ctx, element, menu.selector, probe));
}

async function probeCombobox(ctx: Ctx, combo: Combobox): Promise<void> {
  const { session, push, issues } = ctx;
  const { page, driver } = session;
  const element = ctx.ref(combo);
  const name = ctx.name(combo);
  const info = (action: string, spoken = "") => push({ action, spoken, element, result: "info" });
  const read = () => comboState(page, combo);
  const isOpen = async () => (await read()).open;
  const close = async () => {
    if (!(await closeViaNvda(ctx, isOpen, element))) info("The list could not be closed");
  };

  // Only arrow keys and Escape: Enter or typing could commit a value or start a search.
  const probe = async (): Promise<boolean> => {
    const focus = await focusControlViaNvda(session, combo.selector);
    if (!focus.ok) {
      info(`"${name}" could not be reached with Tab`);
      return false;
    }
    info(`Tab to combobox "${name}"`, speech(focus.spoken));
    const before = await read();
    const pressed: string[] = ["ArrowDown"];
    let spoken = await driver.press("ArrowDown");
    let state = await poll(read, (s) => s.open);
    let pressIndex = info(`ArrowDown on "${name}"`, speech(spoken));
    if (!state.open && !comboChanged(before, state)) {
      // Browse mode keeps arrows for NVDA; the same key sent to the page tells that apart from a list that needs typing.
      await page.keyboard.press("ArrowDown");
      if (comboChanged(before, await poll(read, (s) => s.open))) {
        info("Down Arrow did not reach the page through NVDA");
        await close();
        return true;
      }
    }
    if (!state.open) {
      if (!(await read()).onTarget) {
        info("Focus moved away after Down Arrow");
        return true;
      }
      pressed.push("Alt+ArrowDown");
      spoken = await driver.press("Alt+ArrowDown");
      state = await poll(read, (s) => s.open);
      pressIndex = info(`Alt+ArrowDown on "${name}"`, speech(spoken));
    }
    if (!state.open) {
      info("No options appeared without typing");
      return true;
    }

    if (state.option === null) {
      const opened = state;
      pressed.push("ArrowDown");
      spoken = await driver.press("ArrowDown");
      state = await poll(read, (s) => s.option !== null);
      pressIndex = info(`ArrowDown on "${name}"`, speech(spoken));
      if (state.option === null && !comboChanged(opened, state)) {
        await page.keyboard.press("ArrowDown");
        if ((await poll(read, (s) => s.option !== null)).option !== null) {
          info("Down Arrow did not reach the page through NVDA");
          await close();
          return true;
        }
      }
    }
    const option = state.option;
    if (option === null) {
      // Not an issue: select-only patterns may need another key, and a CSS-only highlight cannot be detected.
      info("Down Arrow did not highlight an option");
      await close();
      return true;
    }

    const optionName = await axName(page, option.selector);
    if (optionName === undefined) {
      info("Option name could not be read");
      await close();
      return true;
    }
    const shown = safe(optionName.trim() || option.text) || "unnamed";
    if (optionName.trim() !== "") spoken = await withLateSpeech(ctx, spoken, (p) => announced(p, optionName));
    const ok = optionName.trim() !== "" && announced(spoken, optionName);
    const spokenText = speech(spoken);
    const index = push({
      action: `Option "${shown}" highlighted in "${name}"`,
      spoken: spokenText,
      element,
      expected: `"${shown}" announced`,
      result: ok ? "pass" : "fail",
    });
    if (!ok) {
      issues.push(
        makeIssue("combobox-option-not-announced", {
          message: `Combobox "${name}" highlighted "${shown}", but NVDA did not announce it.`,
          element,
          expected: `NVDA says "${shown}" when the option is highlighted`,
          actual:
            optionName.trim() === "" ? "the option has no accessible name" : spokenText === "" ? "nothing spoken" : `NVDA said "${spokenText}"`,
          stepsToReproduce: [OPEN_PAGE, `Tab to "${name}"`, `Press ${pressed.join(", then ")}`, `NVDA does not say "${shown}"`],
          transcriptRefs: [pressIndex, index],
        }),
      );
    }
    await close();
    return true;
  };
  await guardedProbe(ctx, element, `"${name}" tried to navigate (blocked)`, () => withActivationBlocker(ctx, element, null, probe));
}

async function probeListboxButton(ctx: Ctx, button: Found): Promise<void> {
  const { session, push, issues } = ctx;
  const { page, driver } = session;
  const element = ctx.ref(button);
  const name = ctx.name(button);
  const info = (action: string, spoken = "") => push({ action, spoken, element, result: "info" });
  if (SIDE_EFFECT_NAME.test(name)) {
    info("Skipped: name suggests a side effect");
    return;
  }
  const read = () => listboxState(page, button.selector);
  const isOpen = async () => {
    const s = await read();
    return s.shown || s.expanded === "true";
  };

  // Enter only on the button, then arrow keys and Escape; the blocker stops Enter or Space reaching an option.
  const probe = async (): Promise<boolean> => {
    if ((await read()).shown) {
      info("List was already open; not probed");
      return false;
    }
    const focus = await focusControlViaNvda(session, button.selector);
    if (!focus.ok) {
      info(`"${name}" could not be reached with Tab`);
      return false;
    }
    info(`Tab to "${name}"`, speech(focus.spoken));
    let spoken = await driver.press("Enter");
    let state = await poll(read, (s) => s.shown);
    let viaNvda = true;
    if (!state.shown) {
      if (!state.onTrigger) {
        info(`Enter on "${name}"`, speech(spoken));
        info("Focus moved away after Enter");
        return true;
      }
      // NVDA's browse-mode Enter is a click; the same key sent to the page reaches keydown-only buttons.
      await page.keyboard.press("Enter");
      state = await poll(read, (s) => s.shown);
      viaNvda = false;
    }
    const action = `Enter on "${name}"`;
    if (!state.shown) {
      info(action, speech(spoken));
      // Not an issue here, as for disclosures: keyboard operability is covered by tabOrder.
      info("The list did not open with Enter");
      return true;
    }

    const listText = state.onTrigger ? null : ((state.option ?? state.selected)?.text ?? null);
    if (viaNvda && state.expanded === "true") spoken = await withLateSpeech(ctx, spoken, (p) => listAnnounced(p, listText));
    const spokenText = speech(spoken);
    let finding: { message: string; expected: string; actual: string; heard: string } | undefined;
    if (state.expanded === null) {
      finding = {
        message: `"${name}" opened its list but has no aria-expanded, so its state is not announced.`,
        expected: "aria-expanded on the button, updated whenever the list opens or closes",
        actual: "no aria-expanded",
        heard: 'The list appears; NVDA does not say "expanded"',
      };
    } else if (state.expanded !== "true") {
      finding = {
        message: `After Enter on "${name}", its list was shown but aria-expanded stayed "${state.expanded}".`,
        expected: 'aria-expanded="true"',
        actual: `aria-expanded="${state.expanded}"`,
        heard: 'The list appears but NVDA still says "collapsed"',
      };
    } else if (viaNvda && !listAnnounced(spoken, listText)) {
      finding = {
        message: `NVDA did not say "expanded" or read the list after Enter on "${name}".`,
        expected: '"expanded" or the list announced',
        actual: spokenText === "" ? "nothing spoken" : `NVDA said "${spokenText}"`,
        heard: 'NVDA does not say "expanded" or read the list',
      };
    }
    const index = push({
      action,
      spoken: spokenText,
      element,
      expected: '"expanded" announced',
      result: finding !== undefined ? "fail" : viaNvda ? "pass" : "info",
    });
    if (!viaNvda) info("Enter did not reach the page through NVDA");
    if (finding !== undefined) {
      issues.push(
        makeIssue("widget-expanded-not-announced", {
          message: finding.message,
          element,
          expected: finding.expected,
          actual: finding.actual,
          stepsToReproduce: [OPEN_PAGE, `Tab to "${name}"`, "Press Enter", finding.heard],
          transcriptRefs: [index],
        }),
      );
    }

    const opened = state;
    const moved = (s: ListboxState) => s.option?.selector !== opened.option?.selector || s.selected?.selector !== opened.selected?.selector;
    let arrowSpoken = await driver.press("ArrowDown");
    state = await poll(read, moved);
    let arrowViaNvda = true;
    if (!moved(state)) {
      await page.keyboard.press("ArrowDown");
      state = await poll(read, moved);
      arrowViaNvda = false;
    }
    const arrowAction = `ArrowDown in the list of "${name}"`;
    const current = state.option ?? state.selected;
    if (!moved(state) || current === null) {
      info(arrowAction, speech(arrowSpoken));
      // As for comboboxes: a CSS-only highlight cannot be detected.
      info("Down Arrow did not highlight an option");
    } else if (!arrowViaNvda) {
      info(arrowAction, speech(arrowSpoken));
      info("Down Arrow did not reach the page through NVDA");
    } else {
      const optionName = await axName(page, current.selector);
      if (optionName === undefined) info("Option name could not be read");
      else {
        const shown = safe(optionName.trim() || current.text) || "unnamed";
        if (optionName.trim() !== "") arrowSpoken = await withLateSpeech(ctx, arrowSpoken, (p) => announced(p, optionName));
        const ok = optionName.trim() !== "" && announced(arrowSpoken, optionName);
        const arrowText = speech(arrowSpoken);
        const optionIndex = push({
          action: `Option "${shown}" highlighted in "${name}"`,
          spoken: arrowText,
          element,
          expected: `"${shown}" announced`,
          result: ok ? "pass" : "fail",
        });
        if (!ok) {
          issues.push(
            makeIssue("combobox-option-not-announced", {
              message: `Listbox button "${name}" highlighted "${shown}", but NVDA did not announce it.`,
              element,
              expected: `NVDA says "${shown}" when the option is highlighted`,
              actual:
                optionName.trim() === "" ? "the option has no accessible name" : arrowText === "" ? "nothing spoken" : `NVDA said "${arrowText}"`,
              stepsToReproduce: [OPEN_PAGE, `Tab to "${name}"`, "Press Enter, then ArrowDown", `NVDA does not say "${shown}"`],
              transcriptRefs: [optionIndex],
            }),
          );
        }
      }
    }

    const closed = await closeViaNvda(ctx, isOpen, element);
    const after = await read();
    info(
      !closed
        ? "Escape: the list stayed open"
        : after.onTrigger
          ? "Escape: the list closed and focus returned to the button"
          : "Escape: the list closed but focus did not return to the button",
    );
    // Reload: Down Arrow may have changed the selection.
    return true;
  };
  await guardedProbe(ctx, element, `"${name}" tried to navigate (blocked)`, () =>
    withActivationBlocker(ctx, element, button.selector, probe),
  );
}

/** Opens each menu (NVDA Enter for speech, then page keys for 2.1.1) without activating items; errors stop only this probe. */
export async function probeMenus(ctx: Ctx, menus: Menu[]): Promise<void> {
  try {
    for (const m of menus) await probeMenu(ctx, m);
  } catch (error) {
    const reason = firstLine(error);
    ctx.push({ action: reason === "" ? "Menu probe stopped" : `Menu probe stopped: ${reason}`, spoken: "", result: "info" });
    // The combobox probe runs next and needs the original page.
    await restoreOriginal(ctx);
  }
}

/** Opens each combobox list with arrow keys through NVDA and checks the highlighted option is announced; errors stop only this probe. */
export async function probeComboboxes(ctx: Ctx, comboboxes: Combobox[]): Promise<void> {
  try {
    for (const c of comboboxes) await probeCombobox(ctx, c);
  } catch (error) {
    const reason = firstLine(error);
    ctx.push({ action: reason === "" ? "Combobox probe stopped" : `Combobox probe stopped: ${reason}`, spoken: "", result: "info" });
    // Later probes need the original page.
    await restoreOriginal(ctx);
  }
}

/** Opens each listbox button (aria-haspopup="listbox", or "true" controlling a listbox) with Enter through NVDA, moves with Down Arrow, closes with Escape; never selects an option. */
export async function probeListboxButtons(ctx: Ctx, buttons: Found[]): Promise<void> {
  try {
    for (const b of buttons) await probeListboxButton(ctx, b);
  } catch (error) {
    const reason = firstLine(error);
    ctx.push({ action: reason === "" ? "Listbox button probe stopped" : `Listbox button probe stopped: ${reason}`, spoken: "", result: "info" });
    await restoreOriginal(ctx);
  }
}
