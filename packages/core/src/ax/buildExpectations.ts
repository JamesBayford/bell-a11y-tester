import type { CDPSession, Page } from "playwright";
import { uniqueSelectorSource } from "./selector.js";
import { snippetSource } from "./snippet.js";

export interface ElementExpectation {
  selector: string;
  html: string;
  /** ARIA role as Chromium computes it; "none" for aria-hidden/inert content Chromium prunes. */
  role: string;
  name: string;
  level?: number;
  /** matchExpectation vocabulary, e.g. "expanded=false", "checked=mixed", "required". */
  states: string[];
  focusable: boolean;
  tabbable: boolean;
  hidden: boolean;
  rect: { x: number; y: number; width: number; height: number };
}

export interface BuildExpectationsOptions {
  /** CSS selector of the single element whose subtree is collected. */
  scope?: string;
}

/**
 * Chromium AX role → ARIA role; null = excluded. Unlisted lowercase roles pass through;
 * unlisted PascalCase (Chromium-internal, e.g. LayoutTable, Canvas) are excluded.
 */
export const CHROMIUM_ROLE_TO_ARIA: Readonly<Record<string, string | null>> = {
  DisclosureTriangle: "button",
  generic: null,
  none: null,
  presentation: null,
  image: "img",
};

// Chromium also exposes an implicit level on listitems, which NVDA does not speak.
const LEVEL_ROLES = new Set(["heading", "treeitem"]);
const HASPOPUP_VALUES = new Set(["menu", "listbox", "tree", "grid", "dialog"]);
const TRISTATE_VALUES = new Set(["true", "false", "mixed"]);
const CURRENT_VALUES = new Set(["page", "step", "location", "date", "time", "true"]);
// Roles where NVDA suppresses these states; see NVDA controlTypes/processAndLabelStates.py.
const READONLY_ROLES = new Set(["textbox", "searchbox", "checkbox"]);
const SILENT_SELECTED_ROLES = new Set(["option", "treeitem", "menuitem", "row"]);
const HIDDEN_ROOTS = '[aria-hidden="true"], [inert]';

interface DomInfo {
  index: number;
  selector: string;
  html: string;
  focusable: boolean;
  tabbable: boolean;
  hidden: boolean;
  current: string | null;
  rect: ElementExpectation["rect"];
}

// Limitations: shadow DOM selectors are relative to their shadow root; iframes are not collected;
// closest() does not cross shadow boundaries, so shadow content under aria-hidden/inert hosts is not marked hidden;
// all elements go in one callFunctionOn argument list (~100k elements works, 200k fails).
// Called with (scope, axFocusable, ...elements); axFocusable[i] is the AX focusable flag, or null for hidden
// elements with no AX node. Returns DomInfo for in-scope elements in document order, deduplicated.
const DOM_INFO_FN = `function (scope, axFocusable) {
  var uniqueSelector = (${uniqueSelectorSource});
  var snippet = (${snippetSource});
  var items = Array.prototype.slice.call(arguments, 2).map(function (el, i) { return { el: el, i: i }; });
  items.sort(function (a, b) {
    if (a.el === b.el) return a.i - b.i;
    return a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
  });
  var out = [];
  for (var k = 0; k < items.length; k++) {
    var el = items[k].el;
    if (k > 0 && items[k - 1].el === el) continue;
    if (el.nodeType !== 1 || (scope && !scope.contains(el))) continue;
    var focusable = axFocusable[items[k].i];
    if (focusable === null) {
      var visible = el.checkVisibility({ checkVisibilityCSS: true, visibilityProperty: true });
      // tabIndex is -1 both for tabindex="-1" and an unparseable tabindex, so check the attribute parses as an integer.
      var validTabindex = /^[\\t\\n\\f\\r ]*[-+]?[0-9]/.test(el.getAttribute("tabindex") || "");
      focusable = (el.tabIndex >= 0 || validTabindex) && !el.matches(":disabled") && !el.closest("[inert]") && visible;
    }
    var current = (el.getAttribute("aria-current") || "").toLowerCase();
    var r = el.getBoundingClientRect();
    out.push({
      index: items[k].i,
      selector: uniqueSelector(el),
      html: snippet(el),
      focusable: focusable,
      tabbable: focusable && (el.tabIndex >= 0 || (el.isContentEditable && !el.hasAttribute("tabindex"))),
      // Chromium still exposes the hidden="until-found" element itself, with an empty name.
      hidden: !!el.closest(${JSON.stringify(HIDDEN_ROOTS)}) || !!el.closest('[hidden="until-found" i]'),
      current: current === "" || current === "false" ? null : ${JSON.stringify([...CURRENT_VALUES])}.indexOf(current) >= 0 ? current : "true",
      rect: { x: r.x, y: r.y, width: r.width, height: r.height }
    });
  }
  return out;
}`;

// Chromium prunes aria-hidden/inert subtrees from the AX tree, so collect them from the DOM:
// outermost roots with text or focusables (skips decorative icons) plus their focusable descendants.
const HIDDEN_ELEMENTS_FN = `function () {
  var sel = ${JSON.stringify(HIDDEN_ROOTS)};
  var out = [];
  var roots = this.querySelectorAll(sel);
  for (var i = 0; i < roots.length; i++) {
    var r = roots[i];
    if (r.parentElement && r.parentElement.closest(sel)) continue;
    if (!r.checkVisibility()) continue;
    var focusables = Array.prototype.filter.call(r.querySelectorAll("*"), function (e) {
      return e.tabIndex >= 0 && !e.matches(":disabled");
    });
    if (r.textContent.trim() === "" && focusables.length === 0) continue;
    out.push(r);
    out.push.apply(out, focusables);
  }
  return out;
}`;

interface AXNode {
  ignored: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  properties?: { name: string; value: { value?: unknown } }[];
  backendDOMNodeId?: number;
}

interface Candidate {
  objectId: string;
  role: string;
  name: string;
  level?: number;
  states: string[];
  /** null for hidden elements Chromium prunes from the AX tree. */
  focusable: boolean | null;
}

function mapRole(chromiumRole: string): string | null {
  if (chromiumRole in CHROMIUM_ROLE_TO_ARIA) return CHROMIUM_ROLE_TO_ARIA[chromiumRole] ?? null;
  return /^[A-Z]/.test(chromiumRole) ? null : chromiumRole;
}

function axStates(node: AXNode, role: string): { states: string[]; level?: number } {
  const states: string[] = [];
  let level: number | undefined;
  for (const prop of node.properties ?? []) {
    const value = String(prop.value.value);
    switch (prop.name) {
      case "expanded":
        states.push(`expanded=${value}`);
        break;
      case "checked":
      case "pressed":
        if (TRISTATE_VALUES.has(value)) states.push(`${prop.name}=${value}`);
        break;
      case "selected":
        // NVDA says "not selected" only on focus (list/tree items, rows, cells, headers); a browse/focus-mode-aware
        // expectation can restore selected=false later.
        if (value === "true" && !SILENT_SELECTED_ROLES.has(role)) states.push("selected=true");
        break;
      case "readonly":
        if (value === "true" && READONLY_ROLES.has(role)) states.push("readonly");
        break;
      case "required":
      case "disabled":
        if (value === "true") states.push(prop.name);
        break;
      case "invalid":
        if (value !== "false") states.push("invalid");
        break;
      case "hasPopup": {
        const popup = value === "true" ? "menu" : value;
        if (HASPOPUP_VALUES.has(popup) && role !== "combobox") states.push(`haspopup=${popup}`);
        break;
      }
      case "level":
        level = Number(prop.value.value);
        break;
    }
  }
  if (role === "menuitem" && states.some((s) => s.startsWith("haspopup="))) {
    return { states: states.filter((s) => !s.startsWith("expanded=")), level };
  }
  return { states, level };
}

async function resolveScope(cdp: CDPSession, scope: string): Promise<string> {
  const expression = `(function (sel) { var l = document.querySelectorAll(sel); return l.length === 1 ? l[0] : l.length; })(${JSON.stringify(scope)})`;
  const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", { expression });
  if (exceptionDetails) throw new Error(`buildExpectations: invalid scope selector "${scope}"`);
  if (result.type !== "object" || result.objectId === undefined) {
    throw new Error(`buildExpectations: scope "${scope}" matched ${String(result.value)} elements; expected exactly 1`);
  }
  return result.objectId;
}

async function callFunctionOn(
  cdp: CDPSession,
  step: string,
  params: {
    objectId?: string;
    functionDeclaration: string;
    arguments?: { objectId?: string; value?: unknown }[];
    returnByValue?: boolean;
  },
) {
  const { result, exceptionDetails } = await cdp.send("Runtime.callFunctionOn", params);
  if (exceptionDetails) {
    const message = exceptionDetails.exception?.description?.split("\n")[0] ?? exceptionDetails.text;
    throw new Error(`buildExpectations: ${step} failed: ${message}`);
  }
  return result;
}

async function arrayItems(cdp: CDPSession, objectId: string): Promise<string[]> {
  const { result } = await cdp.send("Runtime.getProperties", { objectId, ownProperties: true });
  return result
    .filter((p) => /^\d+$/.test(p.name) && p.value?.objectId !== undefined)
    .sort((a, b) => Number(a.name) - Number(b.name))
    .map((p) => p.value?.objectId as string);
}

export async function buildExpectations(page: Page, opts: BuildExpectationsOptions = {}): Promise<ElementExpectation[]> {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Accessibility.enable");
    await cdp.send("DOM.enable");
    const scopeId = opts.scope === undefined ? undefined : await resolveScope(cdp, opts.scope);
    const scopeArg = scopeId === undefined ? { value: null } : { objectId: scopeId };

    const nodes: AXNode[] = (await cdp.send("Accessibility.getFullAXTree")).nodes;
    const resolved = await Promise.all(
      nodes.map(async (node): Promise<Candidate | null> => {
        if (node.ignored || node.backendDOMNodeId === undefined) return null;
        const role = mapRole(String(node.role?.value ?? ""));
        if (role === null || role === "") return null;
        const { object } = await cdp.send("DOM.resolveNode", { backendNodeId: node.backendDOMNodeId });
        if (object.objectId === undefined) return null;
        const { states, level } = axStates(node, role);
        return {
          objectId: object.objectId,
          role,
          name: String(node.name?.value ?? ""),
          level: LEVEL_ROLES.has(role) ? level : undefined,
          states,
          focusable: node.properties?.some((p) => p.name === "focusable" && p.value.value === true) ?? false,
        };
      }),
    );
    const candidates = resolved.filter((c): c is Candidate => c !== null);

    const { result: doc } = await cdp.send("Runtime.evaluate", { expression: "document" });
    const hiddenList = await callFunctionOn(cdp, "hidden element scan", {
      objectId: doc.objectId,
      functionDeclaration: HIDDEN_ELEMENTS_FN,
    });
    for (const objectId of await arrayItems(cdp, hiddenList.objectId as string)) {
      candidates.push({ objectId, role: "none", name: "", states: [], focusable: null });
    }
    if (candidates.length === 0) return [];

    const infos = await callFunctionOn(cdp, "DOM info", {
      objectId: doc.objectId,
      functionDeclaration: DOM_INFO_FN,
      arguments: [
        scopeArg,
        { value: candidates.map((c) => c.focusable) },
        ...candidates.map((c) => ({ objectId: c.objectId })),
      ],
      returnByValue: true,
    });

    const out: ElementExpectation[] = [];
    for (const info of infos.value as DomInfo[]) {
      const c = candidates[info.index];
      if (c === undefined) continue;
      const states = info.current === null ? c.states : [...c.states, `current=${info.current}`];
      out.push({
        selector: info.selector,
        html: info.html,
        role: c.role,
        name: c.name,
        ...(c.level === undefined ? {} : { level: c.level }),
        states,
        focusable: info.focusable,
        tabbable: info.tabbable,
        hidden: info.hidden,
        rect: info.rect,
      });
    }
    return out;
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}
