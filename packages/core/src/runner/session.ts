import { readFile } from "node:fs/promises";
import path from "node:path";
import { chromium, type BrowserContextOptions, type Page } from "playwright";
import type { ScreenReaderDriver } from "../drivers/ScreenReaderDriver.js";
import type { RunMeta } from "../types.js";
import { uniqueMarker } from "../util/marker.js";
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

export interface Session {
  readonly page: Page;
  readonly driver: ScreenReaderDriver;
  readonly scope?: string;
  readonly meta: Pick<RunMeta, "url" | "scope" | "screenReader" | "browser" | "startedAt" | "authProfile">;
  /** Puts DOM focus and the screen reader cursor immediately before the scope (or at the top of the page). */
  enterScope(): Promise<void>;
  /** True when the element matched by selector is the scope or inside it (always true without a scope). */
  inScope(selector: string): Promise<boolean>;
}

type StorageState = Exclude<BrowserContextOptions["storageState"], string | undefined>;

const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "file:"]);
const VIEWPORT = { width: 1280, height: 800 };
const NETWORK_IDLE_CAP_MS = 5_000;
// A custom element so sibling :nth-of-type selectors and page CSS for spans are unaffected.
const SENTINEL_TAG = "bell-a11y-sentinel";
const SENTINEL_STYLE = "position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)";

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

  const browser = await chromium.launch({
    headless: opts.headless ?? false,
    args: ["--force-renderer-accessibility"],
  });
  let driverStartAttempted = false;
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    const context = await browser.newContext({ viewport: VIEWPORT, ...(storageState && { storageState }) });
    const page = await context.newPage();
    await navigate(page, url, timeoutMs);
    if (scope !== undefined) await assertSingleScope(page, scope);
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
