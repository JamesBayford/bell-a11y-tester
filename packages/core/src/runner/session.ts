import { readFile } from "node:fs/promises";
import { platform } from "node:os";
import path from "node:path";
import { chromium, type BrowserContextOptions, type Page } from "playwright";
import { uniqueSelectorSource } from "../ax/selector.js";
import { snippetSource } from "../ax/snippet.js";
import { activateWindow, type ActivateResult } from "../drivers/foregroundWindow.js";
import type { ScreenReaderDriver } from "../drivers/ScreenReaderDriver.js";
import type { RunMeta } from "../types.js";
import { uniqueMarker } from "../util/marker.js";
import { withMarkerTitle } from "../util/markerTitle.js";
import { redactUrl } from "../util/redactUrl.js";

export interface SessionOptions {
  /** http:, https:, or file: only. */
  url: string;
  /** CSS selector; must match exactly one element. */
  scope?: string;
  /** Playwright storageState JSON (saved login). */
  storageStatePath?: string;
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
  /** The deep (shadow-piercing) focused element. */
  focusState(): Promise<FocusState>;
}

type StorageState = Exclude<BrowserContextOptions["storageState"], string | undefined>;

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

// Called with (scopeSelector or null, sentinelTag); returns a FocusState.
const FOCUS_STATE_FN = `function (scopeSel, sentinelTag) {
  var uniqueSelector = (${uniqueSelectorSource});
  var snippet = (${snippetSource});
  var el = document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  if (!el || el === document.body || el === document.documentElement || el.localName === sentinelTag) {
    return { inScope: false, atStart: true, hidden: false, inModal: false, compound: false, hasTabindexAttr: false };
  }
  function composedSome(test) {
    for (var n = el; n; n = n.getRootNode().host) if (test(n)) return true;
    return false;
  }
  var ids = window.__bellA11yIds || (window.__bellA11yIds = new WeakMap());
  if (!ids.has(el)) {
    window.__bellA11yNextId = (window.__bellA11yNextId || 0) + 1;
    ids.set(el, window.__bellA11yNextId);
  }
  var scope = scopeSel === null ? null : document.querySelector(scopeSel);
  return {
    id: ids.get(el),
    selector: uniqueSelector(el),
    html: snippet(el),
    tagName: el.localName,
    inScope: scopeSel === null || (scope !== null && composedSome(function (n) { return scope.contains(n); })),
    atStart: false,
    hidden: composedSome(function (n) { return n.closest('[aria-hidden="true"], [inert]') !== null; }),
    inModal: composedSome(function (n) { return n.closest('[aria-modal="true" i], dialog:modal') !== null; }),
    compound: el.matches(${JSON.stringify(COMPOUND_SELECTOR)}),
    hasTabindexAttr: el.hasAttribute("tabindex")
  };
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

// Best effort: only throws if the marker title is left on the page; focusWebContent recovers a missed activation.
async function activateBrowserWindow(page: Page, headless: boolean): Promise<void> {
  // A headless browser has no OS window.
  if (headless || platform() !== "win32") return;
  let result = "not-found" as ActivateResult | "error";
  let attempts = 0;
  const marker = uniqueMarker();
  try {
    await withMarkerTitle(
      page,
      async (m) => {
        for (const delay of [0, ...ACTIVATE_RETRY_MS]) {
          if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
          attempts++;
          result = await activateWindow(m);
          if (result !== "not-found") return;
        }
      },
      marker,
    );
  } catch {
    result = "error";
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
          else document.body.prepend(sentinel);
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
    async focusState() {
      const args = JSON.stringify([scope ?? null, SENTINEL_TAG]);
      return (await page.evaluate(`(${FOCUS_STATE_FN}).apply(null, ${args})`)) as FocusState;
    },
  };
}

export async function withSession<T>(opts: SessionOptions, fn: (s: Session) => Promise<T>): Promise<T> {
  const url = validateUrl(opts.url);
  const storageState = opts.storageStatePath === undefined ? undefined : await loadStorageState(opts.storageStatePath);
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
  });
  let driverStartAttempted = false;
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    const context = await browser.newContext({ viewport: VIEWPORT, ...(storageState && { storageState }) });
    const page = await context.newPage();
    await navigate(page, url, timeoutMs);
    if (scope !== undefined) await assertSingleScope(page, scope);
    await activateBrowserWindow(page, headless);
    driverStartAttempted = true;
    await driver.start();
    await driver.focusWebContent(page);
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
