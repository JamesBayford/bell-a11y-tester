import { request as playwrightRequest, type APIRequestContext } from "playwright";
import { uniqueSelectorSource } from "../ax/selector.js";
import { snippetSource } from "../ax/snippet.js";
import type { Session } from "../runner/session.js";
import type { CheckResult, Issue, TranscriptStep } from "../types.js";
import { redactUrl } from "../util/redactUrl.js";
import { makeIssue } from "./issue.js";

export interface LinksOptions {
  /** Default 500. */
  maxLinks?: number;
  /** Default 200. */
  maxUrls?: number;
  /** Default 6. */
  concurrency?: number;
  /** Per URL, across redirects and the GET retry. Default 10_000. */
  requestTimeoutMs?: number;
  /** No new requests start after this. Default 120_000. */
  totalTimeoutMs?: number;
  /** Default true. */
  checkHttp?: boolean;
  // Hook for a caller's SSRF policy; default allows http: and https:.
  allowUrl?: (url: URL) => boolean;
}

interface PageLink {
  selector: string;
  html: string;
  href: string;
  resolved: string;
  /** null when the resolved URL has no fragment. */
  targetFound: boolean | null;
}

interface PageScan {
  total: number;
  links: PageLink[];
}

type Classified =
  | { link: PageLink; kind: "javascript" }
  | { link: PageLink; kind: "fragment"; fragment: string }
  | { link: PageLink; kind: "signout" }
  | { link: PageLink; kind: "http"; key: string };

type HttpResult = { status: number } | { reason: string } | { disallowed: true };

// Failures of the checker's own connection (proxy, TLS inspection, DNS), not evidence that the link is broken.
const UNVERIFIED_REASONS = new Set(["timed out", "DNS lookup failed", "connection refused", "TLS error", "network error"]);

// Called with (urls, timeoutMs). Runs in the page so requests use the browser's own network stack (system proxy,
// Windows certificates). Same-origin only; redirects are not followed so a hop can never reach a sign-out URL.
const BROWSER_PROBE_FN = `async function (urls, timeoutMs) {
  async function probe(url, method) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, timeoutMs);
    try {
      var init = { method: method, redirect: "manual", credentials: "include", cache: "no-store", signal: ctrl.signal };
      if (method === "GET") init.headers = { Range: "bytes=0-0" };
      var res = await fetch(url, init);
      return res.type === "opaqueredirect" ? 200 : res.status;
    } catch (e) {
      return ctrl.signal.aborted ? -1 : -2;
    } finally {
      clearTimeout(timer);
    }
  }
  var out = {};
  for (var i = 0; i < urls.length; i += 6) {
    await Promise.all(urls.slice(i, i + 6).map(async function (url) {
      var status = await probe(url, "HEAD");
      if (status !== -1 && (status < 0 || status >= 400)) status = await probe(url, "GET");
      out[url] = status;
    }));
  }
  return out;
}`;

interface Limits {
  maxLinks: number;
  maxUrls: number;
  concurrency: number;
  requestTimeoutMs: number;
  totalTimeoutMs: number;
}

const MAX_LINKS = 500;
const MAX_URLS = 200;
const CONCURRENCY = 6;
const REQUEST_TIMEOUT_MS = 10_000;
const TOTAL_TIMEOUT_MS = 120_000;
const MAX_REDIRECTS = 10;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_PER_URL = 5;
const MAX_ISSUES = 100;
const MAX_FRAGMENT = 100;
const MAX_TEXT = 300;

const isHttp = (url: URL) => url.protocol === "http:" || url.protocol === "https:";
const defaultAllowUrl = isHttp;

const SIGN_OUT =
  /(?:^|[-./?&=])(?:log-?out|log-?off|sign-?out|sign-?off|end-?session|deconnexion|se-deconnecter|fermer-session)(?:$|[-./?&=])/;
// Joined keywords also count inside words (doLogout, ?logout=1); skipping a link like /blogoutreach is the safe mistake.
const SIGN_OUT_SOLID = /logout|logoff|signout|signoff/;

function maySignOut(url: URL): boolean {
  let text = url.pathname + url.search;
  try {
    text = decodeURIComponent(text);
  } catch {
    // Malformed escapes: match the raw text.
  }
  const words = text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/_/g, "-");
  return SIGN_OUT.test(words) || SIGN_OUT_SOLID.test(words);
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

// Hidden containers Storybook adds to every story iframe; their links are not the story's content.
const TOOL_CHROME_SELECTOR = ".sb-nopreview, .sb-errordisplay, .sb-preparing-story, .sb-preparing-docs";

// Called with (scopeSelector or null, maxLinks); resolves to a PageScan.
const SCAN_FN = `function (scopeSel, maxLinks) {
  var uniqueSelector = (${uniqueSelectorSource});
  var snippet = (${snippetSource});
  var SEL = "a[href], area[href]";
  var root = scopeSel === null ? document : document.querySelector(scopeSel);
  if (root === null) throw new Error("links: scope element not found");
  var found = [];
  function walk(node) {
    var all = node.querySelectorAll("*");
    for (var i = 0; i < all.length; i++) {
      if (all[i].matches(SEL)) found.push(all[i]);
      if (all[i].shadowRoot) walk(all[i].shadowRoot);
    }
  }
  if (root !== document) {
    if (root.matches(SEL)) found.push(root);
    if (root.shadowRoot) walk(root.shadowRoot);
  }
  walk(root);
  found = found.filter(function (el) { return !el.closest(${JSON.stringify(TOOL_CHROME_SELECTOR)}); });
  // Browsers resolve fragments in the document only, never inside shadow roots.
  function hasTarget(frag) {
    var ids = [frag];
    try {
      var decoded = decodeURIComponent(frag);
      if (decoded !== frag) ids.push(decoded);
    } catch (e) {}
    for (var k = 0; k < ids.length; k++) {
      if (document.getElementById(ids[k])) return true;
      if (document.querySelector('a[name="' + CSS.escape(ids[k]) + '"]')) return true;
    }
    return false;
  }
  return {
    total: found.length,
    links: found.slice(0, maxLinks).map(function (el) {
      var href = el.getAttribute("href") || "";
      var resolved = "";
      var hash = "";
      try {
        var u = new URL(href, el.baseURI);
        resolved = u.href;
        hash = u.protocol === "javascript:" ? "" : u.hash;
      } catch (e) {}
      return {
        selector: uniqueSelector(el),
        html: snippet(el),
        href: href,
        resolved: resolved,
        targetFound: hash.length > 1 ? hasTarget(hash.slice(1)) : null
      };
    })
  };
}`;

const isLink = (l: unknown): l is PageLink => {
  const link = l as PageLink | null;
  return (
    typeof link === "object" &&
    link !== null &&
    typeof link.selector === "string" &&
    typeof link.html === "string" &&
    typeof link.href === "string" &&
    typeof link.resolved === "string" &&
    (link.targetFound === null || typeof link.targetFound === "boolean")
  );
};

function isJavascript(link: PageLink): boolean {
  let start = 0;
  while (start < link.href.length && link.href.charCodeAt(start) <= 0x20) start++;
  const href = link.href.slice(start).replace(/[\t\n\r]/g, "");
  return /^javascript:/i.test(href) || link.resolved.toLowerCase().startsWith("javascript:");
}

function fragmentOf(url: URL): string {
  const raw = url.hash.slice(1);
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function classify(link: PageLink, pageUrl: URL, allowUrl: (url: URL) => boolean): Classified | undefined {
  if (isJavascript(link)) return { link, kind: "javascript" };
  let url: URL;
  try {
    url = new URL(link.resolved);
  } catch {
    return undefined;
  }
  if (url.origin === pageUrl.origin && url.pathname === pageUrl.pathname && url.search === pageUrl.search) {
    const fragment = fragmentOf(url);
    if (fragment === "" || fragment.toLowerCase() === "top" || link.targetFound !== false) return undefined;
    return { link, kind: "fragment", fragment };
  }
  // file:, data: and other schemes are never fetched, whatever allowUrl says.
  if (!isHttp(url)) return undefined;
  if (maySignOut(url)) return { link, kind: "signout" };
  if (!allowUrl(new URL(url.href))) return undefined;
  url.hash = "";
  return { link, kind: "http", key: url.href };
}

// Short categories only: raw error text can quote the full URL (the call log after line one does).
function errorReason(error: unknown): string {
  const message = error instanceof Error ? (error.message.split("\n")[0] ?? "") : "";
  if (/timeout|timed out/i.test(message)) return "timed out";
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/.test(message)) return "DNS lookup failed";
  if (/ECONNREFUSED/.test(message)) return "connection refused";
  if (/certificate|SSL|TLS|CERT_/i.test(message)) return "TLS error";
  return "network error";
}

// Redirects are followed by hand so every hop goes through hopAllowed.
async function follow(
  api: APIRequestContext,
  method: "HEAD" | "GET",
  start: string,
  deadline: number,
  hopAllowed: (url: URL) => boolean,
): Promise<HttpResult> {
  let verb = method;
  let url = start;
  for (let hop = 0; ; hop++) {
    const res = await api.fetch(url, {
      method: verb,
      failOnStatusCode: false,
      maxRedirects: 0,
      timeout: Math.max(1, deadline - Date.now()),
      ...(verb === "GET" && { headers: { Range: "bytes=0-0" } }),
    });
    const status = res.status();
    const location = res.headers()["location"];
    await res.dispose().catch(() => undefined);
    if (!REDIRECT_STATUSES.has(status) || location === undefined) return { status };
    if (hop === MAX_REDIRECTS) return { reason: "too many redirects" };
    let next: URL;
    try {
      next = new URL(location, url);
    } catch {
      return { reason: "invalid redirect" };
    }
    if (!hopAllowed(next)) return { disallowed: true };
    next.hash = "";
    url = next.href;
    if (status === 303) verb = "GET";
  }
}

async function fetchStatus(
  api: APIRequestContext,
  url: string,
  timeoutMs: number,
  hopAllowed: (url: URL) => boolean,
): Promise<HttpResult> {
  const deadline = Date.now() + timeoutMs;
  try {
    const head = await follow(api, "HEAD", url, deadline, hopAllowed);
    if (!("status" in head) || head.status < 400 || head.status === 429) return head;
  } catch (error) {
    if (errorReason(error) === "timed out") return { reason: "timed out" };
  }
  // Some servers reject or drop HEAD; Range keeps large bodies from downloading.
  try {
    return await follow(api, "GET", url, deadline, hopAllowed);
  } catch (error) {
    return { reason: errorReason(error) };
  }
}

async function pool<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++] as T);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
}

async function check(session: Session, transcript: TranscriptStep[], opts: LinksOptions, limits: Limits): Promise<Issue[]> {
  const info = (action: string) => transcript.push({ index: transcript.length, checkId: "links", action, spoken: "", result: "info" });
  const { maxLinks, maxUrls } = limits;

  const args = JSON.stringify([session.scope ?? null, maxLinks]);
  const scan = (await session.page.evaluate(`(${SCAN_FN}).apply(null, ${args})`)) as PageScan;
  if (typeof scan !== "object" || scan === null || typeof scan.total !== "number" || !Array.isArray(scan.links)) {
    throw new Error("links: unexpected page scan result");
  }
  const links = scan.links.filter(isLink);
  const pageUrl = new URL(session.page.url());
  const allowUrl = opts.allowUrl ?? defaultAllowUrl;
  const classified = links.map((l) => classify(l, pageUrl, allowUrl)).filter((c): c is Classified => c !== undefined);
  const unique = [...new Set(classified.flatMap((c) => (c.kind === "http" ? [c.key] : [])))];

  info(`Checking ${plural(links.length, "link")} (${plural(unique.length, "unique URL")})`);
  if (scan.total > links.length) info(`${plural(scan.total - links.length, "more link")} not checked (limit ${maxLinks})`);

  const results = new Map<string, HttpResult>();
  if (opts.checkHttp === false) {
    info("HTTP status checks turned off");
  } else {
    const toFetch = unique.slice(0, maxUrls);
    if (unique.length > toFetch.length) info(`${plural(unique.length - toFetch.length, "URL")} not checked (limit ${maxUrls})`);
    if (toFetch.length > 0) {
      // Full SSRF protection also needs DNS-rebinding defence; allowUrl only sees URLs.
      const hopAllowed = (u: URL) => isHttp(u) && !maySignOut(u) && allowUrl(new URL(u.href));
      let notStarted = 0;
      // Separate context so Set-Cookie on link responses never reaches the browser session.
      const api = await playwrightRequest.newContext({ storageState: await session.page.context().storageState() });
      const budgetEnd = Date.now() + limits.totalTimeoutMs;
      try {
        await pool(toFetch, limits.concurrency, async (url) => {
          if (Date.now() >= budgetEnd) {
            notStarted++;
            return;
          }
          results.set(url, await fetchStatus(api, url, limits.requestTimeoutMs, hopAllowed));
        });
      } finally {
        await api.dispose().catch(() => undefined);
      }
      if (notStarted > 0) {
        info(`Stopped checking links after ${limits.totalTimeoutMs / 1000} s; ${plural(notStarted, "URL")} not checked`);
      }
      // Corporate proxies often block the checker but not the browser: re-check same-site links in the page.
      const retry = [...results]
        .filter(([url, r]) => "reason" in r && UNVERIFIED_REASONS.has(r.reason) && new URL(url).origin === pageUrl.origin)
        .map(([url]) => url)
        .slice(0, 60);
      if (retry.length > 0 && Date.now() < budgetEnd) {
        const probed = (await session.page.evaluate(
          `(${BROWSER_PROBE_FN}).apply(null, ${JSON.stringify([retry, limits.requestTimeoutMs])})`,
        )) as Record<string, unknown>;
        for (const url of retry) {
          const status = probed[url];
          if (typeof status === "number" && status > 0) results.set(url, { status });
        }
      }
    }
  }

  const issues: Issue[] = [];
  const counts = { broken: 0, missing: 0, javascript: 0, rateLimited: 0, blocked: 0, signOut: 0, disallowed: 0, overflow: 0 };
  const unverified = new Map<string, number>();
  const perUrl = new Map<string, number>();
  const add = (issue: Issue) => {
    if (issues.length < MAX_ISSUES) issues.push(issue);
    else counts.overflow++;
  };
  for (const c of classified) {
    const element = { selector: c.link.selector, html: c.link.html };
    const find = `Find the link ${c.link.selector}`;
    if (c.kind === "javascript") {
      counts.javascript++;
      add(
        makeIssue("link-javascript-href", {
          message: "Link uses a javascript: URL instead of a real destination.",
          element,
          expected: "A real destination URL",
          actual: "javascript: URL",
          stepsToReproduce: ["Open the page", find, "Check its href attribute"],
          transcriptRefs: [],
        }),
      );
      continue;
    }
    if (c.kind === "fragment") {
      counts.missing++;
      const fragment = c.fragment.slice(0, MAX_FRAGMENT);
      add(
        makeIssue("link-fragment-target-missing", {
          message: `In-page link to "#${fragment}" has no matching target.`,
          element,
          expected: `An element with id or name "${fragment}"`,
          actual: "No matching element",
          stepsToReproduce: ["Open the page", find, `Activate the link and check that focus/scroll moves to #${fragment}`],
          transcriptRefs: [],
        }),
      );
      continue;
    }
    if (c.kind === "signout") {
      counts.signOut++;
      continue;
    }
    const result = results.get(c.key);
    if (result === undefined) continue;
    if ("disallowed" in result) {
      counts.disallowed++;
      continue;
    }
    if ("status" in result) {
      if (result.status === 429) {
        counts.rateLimited++;
        continue;
      }
      if (result.status === 401 || result.status === 403) {
        counts.blocked++;
        continue;
      }
      // 206/416 are answers to the Range header, so the target exists.
      if (result.status < 400 || result.status === 416) continue;
    } else if (UNVERIFIED_REASONS.has(result.reason)) {
      unverified.set(result.reason, (unverified.get(result.reason) ?? 0) + 1);
      continue;
    }
    counts.broken++;
    const seen = (perUrl.get(c.key) ?? 0) + 1;
    perUrl.set(c.key, seen);
    if (seen > MAX_PER_URL) continue;
    const actual = "status" in result ? `HTTP ${result.status}` : result.reason;
    add(
      makeIssue("link-broken", {
        message: "status" in result ? `Link target returns HTTP ${result.status}.` : `Link target could not be reached (${result.reason}).`,
        element,
        expected: "HTTP status below 400",
        actual,
        stepsToReproduce: ["Open the page", find, `Request ${redactUrl(c.key)}`],
        transcriptRefs: [],
      }),
    );
  }

  for (const [key, seen] of perUrl) {
    if (seen > MAX_PER_URL) info(`${plural(seen - MAX_PER_URL, "more link")} to ${redactUrl(key)} not listed`);
  }
  if (counts.overflow > 0) info(`${plural(counts.overflow, "more link issue")} not listed`);
  if (counts.signOut > 0) info(`${plural(counts.signOut, "link")} skipped (may sign out)`);
  if (counts.disallowed > 0) info(`${plural(counts.disallowed, "link")} not checked (redirect to a disallowed address)`);
  if (counts.rateLimited > 0) info(`${plural(counts.rateLimited, "link")} not checked (rate limited)`);
  if (counts.blocked > 0) {
    const verb = counts.blocked === 1 ? "needs sign-in or was blocked" : "need sign-in or were blocked";
    info(`${plural(counts.blocked, "link")} ${verb} (HTTP 401/403)`);
  }
  if (unverified.size > 0) {
    const total = [...unverified.values()].reduce((a, b) => a + b, 0);
    const why = [...unverified].map(([reason, count]) => `${count} ${reason}`).join(", ");
    info(`${plural(total, "link")} could not be checked from this computer (${why}); not reported as broken, check manually if needed`);
  }
  info(
    `${counts.broken} broken, ${plural(counts.missing, "missing in-page target")}, ${plural(counts.javascript, "javascript: link")}`,
  );
  return issues;
}

function positiveInteger(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`runLinksCheck: ${name} must be a positive integer (got ${String(value)}).`);
  }
  return value;
}

function limitsFor(opts: LinksOptions): Limits {
  return {
    maxLinks: positiveInteger("maxLinks", opts.maxLinks ?? MAX_LINKS),
    maxUrls: positiveInteger("maxUrls", opts.maxUrls ?? MAX_URLS),
    concurrency: positiveInteger("concurrency", opts.concurrency ?? CONCURRENCY),
    requestTimeoutMs: positiveInteger("requestTimeoutMs", opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS),
    totalTimeoutMs: positiveInteger("totalTimeoutMs", opts.totalTimeoutMs ?? TOTAL_TIMEOUT_MS),
  };
}

/** Throws on invalid options. */
export function validateLinksOptions(opts: LinksOptions = {}): void {
  limitsFor(opts);
}

export async function runLinksCheck(session: Session, opts: LinksOptions = {}): Promise<CheckResult> {
  const limits = limitsFor(opts);
  const transcript: TranscriptStep[] = [];
  try {
    const issues = await check(session, transcript, opts, limits);
    return { checkId: "links", status: "completed", transcript, issues };
  } catch (error) {
    // First line only, so stacks or quoted page text never reach the report.
    const message = error instanceof Error ? (error.message.split("\n")[0] ?? "").slice(0, MAX_TEXT) : "";
    return { checkId: "links", status: "errored", error: message || "links check failed.", transcript, issues: [] };
  }
}
