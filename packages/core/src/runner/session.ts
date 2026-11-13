import { readFile } from "node:fs/promises";
import { platform } from "node:os";
import path from "node:path";
import { chromium, type Browser, type BrowserContextOptions, type Page } from "playwright";
import { uniqueSelectorSource } from "../ax/selector.js";
import { snippetSource } from "../ax/snippet.js";
import { activateWindow, type ActivateResult } from "../drivers/foregroundWindow.js";
import { isKeyboardOnly } from "../drivers/KeyboardDriver.js";
import type { ScreenReaderDriver } from "../drivers/ScreenReaderDriver.js";
import type { RunMeta } from "../types.js";
import { uniqueMarker } from "../util/marker.js";
import { withEscapeShield } from "../util/escapeShield.js";
import { withMarkerTitle } from "../util/markerTitle.js";
import { redactUrl } from "../util/redactUrl.js";

export interface SessionOptions {
  /** http:, https:, or file: only. */
  url: string;
  /** CSS selector; must match exactly one element. */
  scope?: string;
  /** Playwright storageState JSON (saved login). */
  storageStatePath?: string;
  /** In-memory login (e.g. copied from the tester's browser); never written to disk. Not with storageStatePath. */
  storageState?: BrowserStorageState;
  driver: ScreenReaderDriver;
  /** Default false: NVDA needs a visible window. */
  headless?: boolean;
  /** Default 30000. */
  navigationTimeoutMs?: number;
}

export interface FocusState {
  /** Stable per-element token for this page load; omitted when atStart. */
  id?: number;
  /** Same format as ElementExpectation.selector; omitted when atStart. */
  selector?: string;
  html?: string;
  /** Lowercase local name; omitted when atStart. */
  tagName?: string;
  inScope: boolean;
  /** Focus is on nothing, the body/document, or the enterScope sentinel (e.g. after Tab left the page). */
  atStart: boolean;
  /** Inside aria-hidden="true" or inert content, crossing shadow hosts. */
  hidden: boolean;
  /** Inside [aria-modal="true"] or a modal <dialog>, crossing shadow hosts. */
  inModal: boolean;
  /** Element with its own internal Tab stops (iframe, media controls, date/time inputs, ...). */
  compound: boolean;
  hasTabindexAttr: boolean;
  /** Document coordinates; omitted when atStart. */
  rect?: { x: number; y: number; width: number; height: number };
  /** The element or a composed ancestor is position: fixed or sticky. */
  pinned: boolean;
  /**
   * Style difference from captureFocusBaseline; omitted when atStart, hidden or compound.
   * "unknown": visually hidden or transparent, not in the baseline, moved to a new parent, a compared element's hover
   * state changed, or no difference while a transition or animation is pending or running or the pointer hovers a
   * compared element.
   */
  indicator?: "visible" | "none" | "unknown";
  /** Current document rect of the element named by focusState(prevId), if it is still rendered with a size. */
  prevRect?: { x: number; y: number; width: number; height: number };
  /** Focus reached this element during the last action but the page removed it at once; the body has focus now. */
  lost?: boolean;
}

export interface Session {
  readonly page: Page;
  readonly driver: ScreenReaderDriver;
  readonly scope?: string;
  readonly meta: Pick<RunMeta, "url" | "scope" | "screenReader" | "browser" | "startedAt" | "authProfile">;
  /** Puts DOM focus and the screen reader cursor immediately before the scope (or at the top of the page). */
  enterScope(): Promise<void>;
  /** True when the element matched by selector is the scope or inside it (always true without a scope). */
  inScope(selector: string): Promise<boolean>;
  /** Records the resting look of focusable elements in scope; call before focus moves so focusState can report the indicator. */
  captureFocusBaseline(): Promise<void>;
  /** The deep (shadow-piercing) focused element; prevId is an earlier FocusState id to re-measure. */
  focusState(prevId?: number): Promise<FocusState>;
  /** Moves DOM focus to the element of an earlier FocusState id; false if it is gone or did not take focus. */
  focusStop(id: number): Promise<boolean>;
}

type StorageState = Exclude<BrowserContextOptions["storageState"], string | undefined>;
export type BrowserStorageState = StorageState;

const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "file:"]);
const VIEWPORT = { width: 1280, height: 800 };
const NETWORK_IDLE_CAP_MS = 5_000;
// Chromium can take a moment to copy document.title onto its OS window.
const ACTIVATE_RETRY_MS = [300, 600, 900];
// A custom element so sibling :nth-of-type selectors and page CSS for spans are unaffected.
const SENTINEL_TAG = "bell-a11y-sentinel";
const SENTINEL_STYLE = "position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)";
const COMPOUND_SELECTOR = [
  "iframe",
  "frame",
  "object",
  "embed",
  "video[controls]",
  "audio[controls]",
  ...["date", "time", "datetime-local", "month", "week"].map((t) => `input[type="${t}" i]`),
].join(", ");
// Computed properties compared between the resting snapshot and the focused state.
const VISUAL_PROPS = [
  "outline-style",
  "outline-width",
  "outline-color",
  "outline-offset",
  "box-shadow",
  "background-color",
  "background-image",
  "color",
  ...["top", "right", "bottom", "left"].flatMap((side) => ["color", "width", "style"].map((p) => `border-${side}-${p}`)),
  "text-decoration-line",
  "text-decoration-color",
  "text-decoration-thickness",
  "opacity",
  "filter",
  "transform",
  "scale",
  "translate",
  "rotate",
  "text-shadow",
  "background-size",
  "background-position",
  "font-weight",
  "fill",
  "stroke",
];
const PSEUDO_PROPS = [...VISUAL_PROPS, "content", "display"];
// Compared on the focused element only, for skip links that move or unclip on focus.
const LAYOUT_PROPS = ["position", "top", "right", "bottom", "left", "clip", "clip-path", "visibility"];
const BASELINE_LIMIT = 3000;
// Remembers the last element that received focus, so focusState can tell focus removed on arrival from Tab leaving the page.
// Capture-phase "focus" runs before the element's own handlers; focusin is skipped when onfocus already blurred it.
// Also records elements given click listeners by script, so clickable elements Tab cannot reach can be found.
const FOCUS_TRACKER_SOURCE = `(function () {
  var clickTargets = new WeakSet();
  window.__bellA11yClickTargets = clickTargets;
  var add = EventTarget.prototype.addEventListener;
  var wrapped = function addEventListener(type) {
    try { if (type === "click" && this instanceof Element) clickTargets.add(this); } catch (e) {}
    return add.apply(this, arguments);
  };
  // Look native to scripts that inspect it (e.g. bot detection).
  Object.defineProperty(wrapped, "toString", { value: function () { return add.toString(); } });
  EventTarget.prototype.addEventListener = wrapped;
})();
window.addEventListener("focus", function (e) {
  if (!e.isTrusted) return;
  var t = e.composedPath()[0];
  if (t instanceof Element) window.__bellA11yFocusin = t;
}, true);`;
const DESCENDANT_LIMIT = 5;
// Offset within the composed parent's scrolled content; the root scroller's box already moves with the page.
const PARENT_OFFSET_SOURCE = `function parentOffset(n, parent) {
    var box = n.getBoundingClientRect();
    var pbox = parent.getBoundingClientRect();
    var root = parent === document.documentElement || parent === document.scrollingElement;
    return {
      x: box.left - pbox.left + (root ? 0 : parent.scrollLeft),
      y: box.top - pbox.top + (root ? 0 : parent.scrollTop),
      width: box.width,
      height: box.height
    };
  }`;

// Called with (scopeSelector or null); stores entries for each focusable element in window.__bellA11yFocusBaseline.
const FOCUS_BASELINE_FN = `function (scopeSel) {
  var PROPS = ${JSON.stringify(VISUAL_PROPS)};
  var PSEUDO_PROPS = ${JSON.stringify(PSEUDO_PROPS)};
  var LAYOUT_PROPS = ${JSON.stringify(LAYOUT_PROPS)};
  var baseline = (window.__bellA11yFocusBaseline = new WeakMap());
  // One snapshot per node and pseudo, shared by every entry that compares it.
  var snapshots = new Map();
  var active = document.activeElement;
  // A sentinel left focused by an earlier check would make body and html match :focus-within.
  if (active && active.localName === ${JSON.stringify(SENTINEL_TAG)}) active.blur();
  var root = scopeSel === null ? document.documentElement : document.querySelector(scopeSel);
  var count = 0;
  function composedParent(n) {
    return n.parentElement || n.getRootNode().host || null;
  }
  ${PARENT_OFFSET_SOURCE}
  function snapshot(node, pseudo) {
    var byPseudo = snapshots.get(node);
    if (!byPseudo) snapshots.set(node, (byPseudo = {}));
    var key = pseudo || "";
    if (!byPseudo[key]) {
      var cs = getComputedStyle(node, pseudo);
      var props = pseudo === null ? PROPS : PSEUDO_PROPS;
      byPseudo[key] = {
        node: node,
        pseudo: pseudo,
        hover: pseudo === null ? node.matches(":hover") : null,
        values: props.map(function (p) { return cs.getPropertyValue(p); })
      };
    }
    return byPseudo[key];
  }
  // Light DOM, document order.
  function firstDescendants(el) {
    var out = [];
    var n = el.firstElementChild;
    while (n && out.length < ${DESCENDANT_LIMIT}) {
      out.push(n);
      if (n.firstElementChild) {
        n = n.firstElementChild;
        continue;
      }
      while (n !== el && !n.nextElementSibling) n = n.parentElement;
      n = n === el ? null : n.nextElementSibling;
    }
    return out;
  }
  function record(el) {
    if (count >= ${BASELINE_LIMIT} || el.tabIndex < 0 || el.matches(":disabled")) return;
    var parent = composedParent(el);
    var withPseudos = [el].concat(Array.prototype.slice.call(el.labels || []), [parent, el.previousElementSibling, el.nextElementSibling]).filter(Boolean);
    var plain = [parent && composedParent(parent)].concat(firstDescendants(el)).filter(Boolean);
    // Styles recorded while focus is already there would look like the focused state.
    if (withPseudos.concat(plain).some(function (n) { return n.matches(":focus-within"); })) return;
    var snaps = [];
    function add(s) { if (snaps.indexOf(s) === -1) snaps.push(s); }
    withPseudos.forEach(function (n) { add(snapshot(n, null)); add(snapshot(n, "::before")); add(snapshot(n, "::after")); });
    plain.forEach(function (n) { add(snapshot(n, null)); });
    var cs = getComputedStyle(el);
    baseline.set(el, {
      parent: parent,
      layout: LAYOUT_PROPS.map(function (p) { return cs.getPropertyValue(p); }),
      offset: parent ? parentOffset(el, parent) : null,
      snaps: snaps
    });
    count++;
  }
  function walk(node) {
    var all = node.querySelectorAll("*");
    for (var i = 0; i < all.length && count < ${BASELINE_LIMIT}; i++) {
      record(all[i]);
      if (all[i].shadowRoot) walk(all[i].shadowRoot);
    }
  }
  if (root !== null) {
    record(root);
    if (root.shadowRoot) walk(root.shadowRoot);
    walk(root);
  }
}`;

// Called with (scopeSelector or null, sentinelTag, previous stop id or null); returns a FocusState.
const FOCUS_STATE_FN = `function (scopeSel, sentinelTag, prevId) {
  var PROPS = ${JSON.stringify(VISUAL_PROPS)};
  var PSEUDO_PROPS = ${JSON.stringify(PSEUDO_PROPS)};
  var LAYOUT_PROPS = ${JSON.stringify(LAYOUT_PROPS)};
  var uniqueSelector = (${uniqueSelectorSource});
  var snippet = (${snippetSource});
  var arrived = window.__bellA11yFocusin || null;
  window.__bellA11yFocusin = null;
  var el = document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  var lost = false;
  // Focus reached an element since the last call but the page took it away again (e.g. onfocus="blur()").
  if ((!el || el === document.body || el === document.documentElement) && arrived instanceof Element && arrived.isConnected &&
      arrived !== document.body && arrived !== document.documentElement && arrived.localName !== sentinelTag) {
    el = arrived;
    lost = true;
  }
  if (!el || el === document.body || el === document.documentElement || el.localName === sentinelTag) {
    return { inScope: false, atStart: true, hidden: false, inModal: false, compound: false, hasTabindexAttr: false, pinned: false };
  }
  function composedSome(test) {
    for (var n = el; n; n = n.getRootNode().host) if (test(n)) return true;
    return false;
  }
  function composedParent(n) {
    return n.parentElement || n.getRootNode().host || null;
  }
  ${PARENT_OFFSET_SOURCE}
  function alpha(color) {
    if (color === "transparent") return 0;
    var m = /^rgba\\(.*,\\s*([\\d.]+)\\)$/.exec(color) || /\\/\\s*([\\d.]+%?)\\s*\\)$/.exec(color);
    return m ? parseFloat(m[1]) : 1;
  }
  function visibleOutline(cs) {
    return cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0 && alpha(cs.outlineColor) > 0;
  }
  // At least one non-transparent shadow with an offset, blur or spread.
  function visibleShadow(value) {
    if (value === "none") return false;
    return value.split(/,(?![^(]*\\))/).some(function (shadow) {
      var color = /[a-z-]+\\([^)]*\\)/.exec(shadow);
      var lengths = (color ? shadow.replace(color[0], "") : shadow).match(/-?[\\d.]+px/g) || [];
      return (color ? alpha(color[0]) : 1) > 0 && lengths.some(function (l) { return parseFloat(l) !== 0; });
    });
  }
  function focusIndicator(rect, pinned) {
    function composedAncestor(node) {
      for (var n = composedParent(el); n; n = composedParent(n)) if (n === node) return true;
      return false;
    }
    // A CSS transition or animation that is pending or running (including in its delay) on the snapshot's node or pseudo.
    function animating(snap) {
      var node = snap.node;
      if (typeof node.getAnimations !== "function") return false;
      var list = snap.pseudo === null && node !== el ? node.getAnimations() : node.getAnimations({ subtree: true });
      return list.some(function (a) {
        if (snap.pseudo !== null && !(a.effect && a.effect.target === node && a.effect.pseudoElement === snap.pseudo)) return false;
        return (a instanceof CSSTransition || a instanceof CSSAnimation) && (a.pending || a.playState === "running");
      });
    }
    var entry = window.__bellA11yFocusBaseline && window.__bellA11yFocusBaseline.get(el);
    if (!entry || composedParent(el) !== entry.parent) return "unknown";
    var cs = getComputedStyle(el);
    var transparent = typeof el.checkVisibility === "function" && !el.checkVisibility({ checkOpacity: true, visibilityProperty: true });
    // Visually hidden or transparent: only changes on other nodes can show focus.
    var hidden = rect.width <= 1 || rect.height <= 1 || cs.clip !== "auto" || cs.clipPath !== "none" || transparent;
    if (!hidden) {
      for (var k = 0; k < LAYOUT_PROPS.length; k++) if (cs.getPropertyValue(LAYOUT_PROPS[k]) !== entry.layout[k]) return "visible";
      // Pinned elements move against their parent when the page scrolls.
      if (!pinned && entry.offset) {
        var offset = parentOffset(el, entry.parent);
        if (["x", "y", "width", "height"].some(function (key) { return Math.abs(offset[key] - entry.offset[key]) > 0.5; })) return "visible";
      }
    }
    var hovered = false;
    for (var h = 0; h < entry.snaps.length; h++) {
      var hs = entry.snaps[h];
      if (hs.pseudo !== null || !hs.node.isConnected) continue;
      var hoverNow = hs.node.matches(":hover");
      // Hover styles that came or went since the baseline cannot be told apart from focus styles.
      if (hoverNow !== hs.hover) return "unknown";
      // Ancestors match :hover whenever the pointer merely rests over the surrounding layout.
      if (hoverNow && !composedAncestor(hs.node)) hovered = true;
    }
    var moving = false;
    for (var i = 0; i < entry.snaps.length; i++) {
      var snap = entry.snaps[i];
      if (!snap.node.isConnected || (hidden && snap.node === el)) continue;
      var now = getComputedStyle(snap.node, snap.pseudo);
      if (!moving && animating(snap)) moving = true;
      var props = snap.pseudo === null ? PROPS : PSEUDO_PROPS;
      for (var j = 0; j < props.length; j++) {
        var prop = props[j];
        if (now.getPropertyValue(prop) === snap.values[j]) continue;
        if (prop.indexOf("outline") === 0 ? visibleOutline(now) : prop === "box-shadow" ? visibleShadow(now.boxShadow) : true) {
          return "visible";
        }
      }
    }
    // A transition may not have reached the focused value, and a hover style may match it.
    // Storybook's pseudo-states addon (pseudo-focus*, pseudo-focus-visible-all) forces focus styles at rest.
    var forcedFocus = el.closest('[class*="pseudo-focus"]') !== null;
    return hidden || moving || hovered || forcedFocus ? "unknown" : "none";
  }
  function docRect(n) {
    var box = n.getBoundingClientRect();
    return { x: box.left + window.scrollX, y: box.top + window.scrollY, width: box.width, height: box.height };
  }
  var ids = window.__bellA11yIds || (window.__bellA11yIds = new WeakMap());
  var elements = window.__bellA11yElements || (window.__bellA11yElements = new Map());
  if (!ids.has(el)) {
    window.__bellA11yNextId = (window.__bellA11yNextId || 0) + 1;
    ids.set(el, window.__bellA11yNextId);
    elements.set(window.__bellA11yNextId, new WeakRef(el));
  }
  var scope = scopeSel === null ? null : document.querySelector(scopeSel);
  var rect = docRect(el);
  var pinned = false;
  for (var p = el; p && !pinned; p = composedParent(p)) {
    var position = getComputedStyle(p).position;
    pinned = position === "fixed" || position === "sticky";
  }
  var state = {
    id: ids.get(el),
    selector: uniqueSelector(el),
    html: snippet(el),
    tagName: el.localName,
    inScope: scopeSel === null || (scope !== null && composedSome(function (n) { return scope.contains(n); })),
    atStart: false,
    hidden: composedSome(function (n) { return n.closest('[aria-hidden="true"], [inert]') !== null; }),
    inModal: composedSome(function (n) { return n.closest('[aria-modal="true" i], dialog:modal') !== null; }),
    compound: el.matches(${JSON.stringify(COMPOUND_SELECTOR)}),
    hasTabindexAttr: el.hasAttribute("tabindex"),
    rect: rect,
    pinned: pinned
  };
  if (lost) state.lost = true;
  else if (!state.hidden && !state.compound) state.indicator = focusIndicator(rect, pinned);
  var prevRef = prevId === null ? undefined : elements.get(prevId);
  var prev = prevRef && prevRef.deref();
  if (prev && prev.isConnected) {
    var prevRect = docRect(prev);
    if (prevRect.width > 0 && prevRect.height > 0) state.prevRect = prevRect;
  }
  return state;
}`;

function validateUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("withSession: url is not a valid absolute URL.");
  }
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    throw new Error(`withSession: url protocol "${url.protocol}" is not allowed; use http:, https:, or file:.`);
  }
  return url.href;
}

// Error messages never include the file contents (JSON.parse messages quote the input).
async function loadStorageState(file: string): Promise<StorageState> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    throw new Error(`withSession: storageState file "${file}" does not exist or cannot be read.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`withSession: storageState file "${file}" is not valid JSON.`);
  }
  const state = parsed as { cookies?: unknown; origins?: unknown } | null;
  if (typeof state !== "object" || state === null || !Array.isArray(state.cookies) || !Array.isArray(state.origins)) {
    throw new Error(`withSession: storageState file "${file}" must be an object with "cookies" and "origins" arrays.`);
  }
  return parsed as StorageState;
}

// Playwright errors quote the full URL, so only known reason codes are kept.
function navigationReason(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  return /net::ERR_[A-Z_]+|Timeout \d+ms exceeded/.exec(message)?.[0] ?? "navigation error";
}

async function navigate(page: Page, url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let response;
  try {
    response = await page.goto(url, { waitUntil: "load", timeout: timeoutMs });
  } catch (error) {
    // eslint-disable-next-line preserve-caught-error -- the cause's message quotes the unredacted URL.
    throw new Error(`withSession: navigation to ${redactUrl(url)} failed (${navigationReason(error)}).`);
  }
  if (response && response.status() >= 400) {
    throw new Error(`withSession: navigation to ${redactUrl(url)} failed with HTTP ${response.status()}.`);
  }
  const idleCap = Math.min(NETWORK_IDLE_CAP_MS, deadline - Date.now());
  if (idleCap > 0) await page.waitForLoadState("networkidle", { timeout: idleCap }).catch(() => undefined);
}

// -1 for an invalid selector.
function countMatches(page: Page, selector: string): Promise<number> {
  return page.evaluate((sel) => {
    try {
      return document.querySelectorAll(sel).length;
    } catch {
      return -1;
    }
  }, selector);
}

// Best effort, except for an open shell flyout (NVDA cannot work then) or a marker title left on the page.
async function activateBrowserWindow(page: Page, headless: boolean): Promise<void> {
  // A headless browser has no OS window.
  if (headless || platform() !== "win32") return;
  let result = "not-found" as ActivateResult | "error";
  let attempts = 0;
  let shellFlyout = false;
  const marker = uniqueMarker();
  try {
    await withMarkerTitle(
      page,
      async (m) => {
        for (const delay of [0, ...ACTIVATE_RETRY_MS]) {
          if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
          attempts++;
          result = await activateWindow(m);
          shellFlyout = result === "shell-flyout";
          if (result !== "not-found") return;
        }
      },
      marker,
    );
  } catch {
    if (!shellFlyout) result = "error";
    // A dead page is surfaced later by focusWebContent.
    if ((await page.title().catch(() => undefined)) === marker) {
      throw new Error("withSession: could not restore the page title after window activation.");
    }
  } finally {
    // Never log the marker: it is a window title.
    if (process.env.BELL_A11Y_DEBUG_FOCUS === "1") {
      console.error(`withSession activateBrowserWindow result=${result} attempts=${attempts}`);
    }
  }
  if (shellFlyout) {
    throw new Error(
      "withSession: Windows Search, Start or another system panel is open and keeps the browser from coming to the front. Close it and try again.",
    );
  }
}

async function assertSingleScope(page: Page, scope: string): Promise<void> {
  const count = await countMatches(page, scope);
  if (count === -1) throw new Error(`withSession: scope "${scope}" is not a valid CSS selector.`);
  if (count !== 1) throw new Error(`withSession: scope "${scope}" matched ${count} elements; expected exactly 1.`);
}

function createSession(page: Page, driver: ScreenReaderDriver, scope: string | undefined, meta: Session["meta"]): Session {
  return {
    page,
    driver,
    scope,
    meta,
    async enterScope() {
      if (scope !== undefined) await assertSingleScope(page, scope);
      const marker = uniqueMarker();
      await page.evaluate(
        ({ sel, tag, style, label }) => {
          const scopeEl = sel === null ? null : document.querySelector(sel);
          const target = scopeEl === document.documentElement || scopeEl === document.body ? null : scopeEl;
          // A fresh element guarantees a focus event even if the old sentinel still had focus.
          document.querySelector(tag)?.remove();
          const sentinel = document.createElement(tag);
          sentinel.tabIndex = -1;
          sentinel.setAttribute("role", "group");
          sentinel.setAttribute("aria-label", label);
          sentinel.setAttribute("style", style);
          if (target) target.before(sentinel);
          // Everything outside an open modal dialog is inert, so the sentinel could not take focus there.
          else (document.querySelector("dialog:modal") ?? document.body).prepend(sentinel);
          sentinel.focus();
        },
        { sel: scope ?? null, tag: SENTINEL_TAG, style: SENTINEL_STYLE, label: marker },
      );
      const refocus = async () => {
        const focused = await page.evaluate((tag) => {
          const sentinel = document.querySelector(tag);
          if (!(sentinel instanceof HTMLElement)) return false;
          // focus() on the already-focused element fires no event for NVDA to follow.
          sentinel.blur();
          sentinel.focus();
          return document.activeElement === sentinel;
        }, SENTINEL_TAG);
        if (!focused) throw new Error("enterScope: the focus sentinel could not be re-focused.");
      };
      await driver.waitForFocus(marker, { page, refocus });
    },
    async inScope(selector: string) {
      if (scope === undefined) return true;
      return page.evaluate(
        ({ sel, scopeSel }) => {
          const el = document.querySelector(sel);
          const root = document.querySelector(scopeSel);
          return el !== null && root !== null && root.contains(el);
        },
        { sel: selector, scopeSel: scope },
      );
    },
    async captureFocusBaseline() {
      await page.evaluate(`(${FOCUS_BASELINE_FN}).apply(null, ${JSON.stringify([scope ?? null])})`);
    },
    async focusState(prevId?: number) {
      const args = JSON.stringify([scope ?? null, SENTINEL_TAG, prevId ?? null]);
      return (await page.evaluate(`(${FOCUS_STATE_FN}).apply(null, ${args})`)) as FocusState;
    },
    async focusStop(id: number) {
      return page.evaluate((stopId) => {
        const registry = (window as unknown as { __bellA11yElements?: Map<number, { deref(): Element | undefined }> })
          .__bellA11yElements;
        const el = registry?.get(stopId)?.deref();
        if (!(el instanceof HTMLElement || el instanceof SVGElement) || !el.isConnected) return false;
        el.focus();
        let active = document.activeElement;
        while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
        return active === el;
      }, id);
    },
  };
}

interface ActiveSession {
  driver: ScreenReaderDriver;
  browser: Browser;
  driverStartAttempted: () => boolean;
}

const activeSessions = new Set<ActiveSession>();
const EMERGENCY_STOP_TIMEOUT_MS = 3000;

/** Stops the screen reader and closes the browser of every open session; settles within 3 s and never rejects. */
export async function emergencyStop(): Promise<void> {
  const stops = [...activeSessions].map(async ({ driver, browser, driverStartAttempted }) => {
    if (driverStartAttempted()) await driver.stop().catch(() => undefined);
    await browser.close().catch(() => undefined);
  });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, EMERGENCY_STOP_TIMEOUT_MS);
  });
  await Promise.race([Promise.all(stops), timeout]);
  clearTimeout(timer);
}

export async function withSession<T>(opts: SessionOptions, fn: (s: Session) => Promise<T>): Promise<T> {
  const url = validateUrl(opts.url);
  if (opts.storageState !== undefined && opts.storageStatePath !== undefined) {
    throw new Error("withSession: use storageState or storageStatePath, not both.");
  }
  const storageState =
    opts.storageState ?? (opts.storageStatePath === undefined ? undefined : await loadStorageState(opts.storageStatePath));
  const authProfile =
    opts.storageStatePath === undefined
      ? undefined
      : path.basename(opts.storageStatePath, path.extname(opts.storageStatePath));
  const timeoutMs = opts.navigationTimeoutMs ?? 30_000;
  const { driver, scope } = opts;
  const startedAt = new Date().toISOString();
  const headless = opts.headless ?? false;

  const browser = await chromium.launch({
    headless,
    args: ["--force-renderer-accessibility"],
    // Playwright would close the browser and exit on the first Ctrl+C or a closed terminal, before NVDA is stopped.
    handleSIGINT: false,
    handleSIGHUP: false,
  });
  let driverStartAttempted = false;
  const active: ActiveSession = { driver, browser, driverStartAttempted: () => driverStartAttempted };
  activeSessions.add(active);
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    // Service worker requests bypass Playwright routing (the --submit-forms guard relies on it).
    const context = await browser.newContext({ viewport: VIEWPORT, serviceWorkers: "block", ...(storageState && { storageState }) });
    await context.addInitScript(FOCUS_TRACKER_SOURCE);
    const page = await context.newPage();
    await navigate(page, url, timeoutMs);
    if (scope !== undefined) await assertSingleScope(page, scope);
    // Window activation and NVDA start-up send Escape-like keys that would close dialogs open at load.
    await withEscapeShield(page, async () => {
      // Keyboard-only runs press keys through Playwright, which needs no foreground window.
      if (!isKeyboardOnly(driver)) await activateBrowserWindow(page, headless);
      driverStartAttempted = true;
      await driver.start();
      await driver.focusWebContent(page);
    });
    const meta: Session["meta"] = {
      url: redactUrl(url),
      ...(scope !== undefined && { scope }),
      screenReader: { name: driver.name, version: driver.version },
      browser: { name: "Chromium", version: browser.version() },
      startedAt,
      ...(authProfile !== undefined && { authProfile }),
    };
    outcome = { ok: true, value: await fn(createSession(page, driver, scope, meta)) };
  } catch (error) {
    outcome = { ok: false, error };
  }

  const cleanupErrors: unknown[] = [];
  if (driverStartAttempted) await driver.stop().catch((error: unknown) => cleanupErrors.push(error));
  await browser.close().catch((error: unknown) => cleanupErrors.push(error));
  activeSessions.delete(active);

  if (!outcome.ok) {
    if (cleanupErrors.length > 0) {
      throw new AggregateError([outcome.error, ...cleanupErrors], "withSession failed and cleanup also failed", {
        cause: outcome.error,
      });
    }
    throw outcome.error;
  }
  if (cleanupErrors.length === 1) throw cleanupErrors[0];
  if (cleanupErrors.length > 1) throw new AggregateError(cleanupErrors, "withSession cleanup failed");
  return outcome.value;
}
