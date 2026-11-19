import type { Page } from "playwright";
import { uniqueSelectorSource } from "../ax/selector.js";
import { snippetSource } from "../ax/snippet.js";
import type { ElementRef } from "../types.js";

export const WIDGET_ROLES: ReadonlySet<string> = new Set([
  "button",
  "link",
  "checkbox",
  "radio",
  "switch",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "slider",
  "spinbutton",
  "treeitem",
]);

export interface PositiveTabindex {
  element: ElementRef;
  tabindex: number;
}

export interface UnfocusableClickable {
  element: ElementRef;
  /** e.g. "onclick attribute", 'role "button"', "pointer cursor". */
  evidence: string[];
  /** A drag or swipe area (grab cursor or carousel library), not a click target. */
  drag: boolean;
}

const HELPERS = `
  var uniqueSelector = (${uniqueSelectorSource});
  var snippet = (${snippetSource});
  function composedParent(n) {
    return n.parentElement || n.getRootNode().host || null;
  }
  function hidden(el, checkOpacity) {
    for (var n = el; n; n = n.getRootNode().host) if (n.closest('[aria-hidden="true"], [inert]')) return true;
    if (typeof el.checkVisibility !== "function") return false;
    return !el.checkVisibility({ checkOpacity: checkOpacity === true, checkVisibilityCSS: true, visibilityProperty: true });
  }
  // Tree order, descending into open shadow roots.
  function descendants(node, out) {
    var all = node.querySelectorAll("*");
    for (var i = 0; i < all.length; i++) {
      out.push(all[i]);
      if (all[i].shadowRoot) descendants(all[i].shadowRoot, out);
    }
    return out;
  }
  function elementsIn(scopeSel) {
    var root = scopeSel === null ? document.documentElement : document.querySelector(scopeSel);
    return root === null ? [] : descendants(root, [root]);
  }
  function ref(el) {
    return { selector: uniqueSelector(el), html: snippet(el) };
  }
`;

// Called with (scopeSelector or null, limit).
const POSITIVE_TABINDEX_FN = `function (scopeSel, limit) {
  ${HELPERS}
  var found = [];
  var els = elementsIn(scopeSel);
  for (var i = 0; i < els.length && found.length < limit; i++) {
    var el = els[i];
    var attr = (el.getAttribute("tabindex") || "").trim();
    if (!/^[0-9]+$/.test(attr) || el.tabIndex <= 0 || el.matches(":disabled") || hidden(el)) continue;
    found.push({ element: ref(el), tabindex: el.tabIndex });
  }
  return found;
}`;

// Called with (scopeSelector or null, limit, widgetRoles).
const UNFOCUSABLE_CLICKABLE_FN = `function (scopeSel, limit, widgetRoles) {
  ${HELPERS}
  var ROVING = ["option", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "treeitem", "radio", "gridcell", "row"];
  var COMPOSITE = ["listbox", "menu", "menubar", "tablist", "tree", "treegrid", "grid", "radiogroup", "toolbar"]
    .map(function (r) { return '[role="' + r + '" i]'; }).join(", ");
  function disabled(el) { return el.matches(":disabled") || el.getAttribute("aria-disabled") === "true"; }
  function focusable(el) { return el.tabIndex >= 0 && !disabled(el); }
  function roleOf(el) { return ((el.getAttribute("role") || "").trim().split(/\\s+/)[0] || "").toLowerCase(); }
  function pointer(el) { return getComputedStyle(el).cursor === "pointer"; }
  function focusableAncestor(el) {
    for (var n = composedParent(el); n; n = composedParent(n)) if (focusable(n)) return true;
    return false;
  }
  // Arrow-key items whose composite widget is itself reachable by Tab; cached per widget for this scan.
  var rovingWidgets = new Map();
  function roving(el, role) {
    if (ROVING.indexOf(role) === -1) return false;
    var c = el.closest(COMPOSITE);
    if (c === null) return false;
    if (!rovingWidgets.has(c)) {
      rovingWidgets.set(c, c.hasAttribute("aria-activedescendant") || descendants(c, [c]).some(function (n) { return n.tabIndex >= 0; }));
    }
    return rovingWidgets.get(c);
  }
  var found = [];
  var els = elementsIn(scopeSel);
  for (var i = 0; i < els.length && found.length < limit; i++) {
    var el = els[i];
    if (el.localName === "html" || el.localName === "body") continue;
    if (el.tabIndex >= 0 || disabled(el)) continue;
    if (el.closest("label, select") || el.localName === "option") continue;
    // opacity: 0 covers inactive carousel slides.
    if (hidden(el, true)) continue;
    var role = roleOf(el);
    var evidence = [];
    if (el.hasAttribute("onclick")) evidence.push("onclick attribute");
    else if (typeof el.onclick === "function") evidence.push("onclick property");
    if (window.__bellA11yClickTargets && window.__bellA11yClickTargets.has(el)) evidence.push("click event listener");
    // React keeps props on the element (__reactProps$<id>); Vue and Angular use addEventListener, recorded above.
    if (Object.keys(el).some(function (k) { return k.indexOf("__reactProps$") === 0 && el[k] && typeof el[k].onClick === "function"; })) {
      evidence.push("React onClick handler");
    }
    if (widgetRoles.indexOf(role) !== -1) evidence.push('role "' + role + '"');
    // cursor inherits, so only the topmost pointer element counts.
    if (pointer(el)) {
      var parent = composedParent(el);
      if (parent === null || !pointer(parent)) evidence.push("pointer cursor");
    }
    if (evidence.length === 0) continue;
    var box = el.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) continue;
    if (focusableAncestor(el) || descendants(el, []).some(focusable) || roving(el, role)) continue;
    var grab = [el].concat(Array.prototype.slice.call(el.children)).some(function (n) { return /grab/.test(getComputedStyle(n).cursor); });
    var carousel = /(?:^|[\\s_-])(?:swiper|carousel|slider|slick|splide|glide|flickity)(?:$|[\\s_-])/i.test(el.getAttribute("class") || "");
    found.push({ element: ref(el), evidence: evidence, drag: grab || carousel });
  }
  return found;
}`;

async function evaluate<T>(page: Page, fn: string, args: unknown[]): Promise<T> {
  return (await page.evaluate(`(${fn}).apply(null, ${JSON.stringify(args)})`)) as T;
}

/** Elements with a positive tabindex, which Tab visits before everything else; hidden ones are skipped. */
export function findPositiveTabindex(page: Page, scope: string | undefined, limit: number): Promise<PositiveTabindex[]> {
  return evaluate(page, POSITIVE_TABINDEX_FN, [scope ?? null, limit]);
}

/** Visible elements that look clickable (onclick, widget role, pointer cursor) but are not in the Tab order. */
export function findUnfocusableClickables(page: Page, scope: string | undefined, limit: number): Promise<UnfocusableClickable[]> {
  return evaluate(page, UNFOCUSABLE_CLICKABLE_FN, [scope ?? null, limit, [...WIDGET_ROLES]]);
}
