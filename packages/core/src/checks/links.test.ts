import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScreenReaderDriver } from "../drivers/ScreenReaderDriver.js";
import { withSession, type Session } from "../runner/session.js";
import type { CheckResult } from "../types.js";
import { runLinksCheck, type LinksOptions } from "./links.js";

const tracked = vi.hoisted(() => ({ fetched: [] as string[], created: 0, disposed: 0 }));

// Records every URL the links check requests through its own APIRequestContext.
vi.mock("playwright", async (importOriginal) => {
  const real = await importOriginal<typeof import("playwright")>();
  return {
    ...real,
    request: {
      ...real.request,
      newContext: async (...args: Parameters<typeof real.request.newContext>) => {
        const ctx = await real.request.newContext(...args);
        tracked.created++;
        const fetch = ctx.fetch.bind(ctx);
        const dispose = ctx.dispose.bind(ctx);
        ctx.fetch = (u, o) => {
          tracked.fetched.push(typeof u === "string" ? u : u.url());
          return fetch(u, o);
        };
        ctx.dispose = (o) => {
          tracked.disposed++;
          return dispose(o);
        };
        return ctx;
      },
    },
  };
});

// The links check is DOM and HTTP only; any screen reader navigation fails the test.
class NoSpeechDriver implements ScreenReaderDriver {
  readonly name = "NVDA" as const;
  readonly version = "fake-1";
  async start() {}
  async stop() {}
  async focusWebContent() {}
  async waitForFocus(): Promise<void> {
    throw new Error("unexpected waitForFocus");
  }
  async exitFocusMode(): Promise<void> {
    throw new Error("unexpected exitFocusMode");
  }
  async press(): Promise<string[]> {
    throw new Error("unexpected press");
  }
  async next(): Promise<string[]> {
    throw new Error("unexpected next");
  }
  async previous(): Promise<string[]> {
    throw new Error("unexpected previous");
  }
  async listen(): Promise<string[]> {
    return [];
  }
  async spokenLog() {
    return [];
  }
  async clearLog() {}
}

interface Logged {
  host: string | undefined;
  method: string;
  path: string;
  cookie: string | undefined;
  range: string | undefined;
}

let server: Server;
let base: string;
const pages = new Map<string, string>();
const requests: Logged[] = [];
let pageCount = 0;

const STATUS: Readonly<Record<string, number>> = {
  "/ok": 200,
  "/missing": 404,
  "/gone": 410,
  "/server-error": 500,
  "/rate": 429,
  "/forbidden": 403,
};

function handle(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? "/", "http://localhost");
  const html = pages.get(url.pathname);
  if (html !== undefined) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
    return;
  }
  requests.push({
    host: req.headers.host,
    method: req.method ?? "",
    path: url.pathname + url.search,
    cookie: req.headers.cookie,
    range: req.headers.range,
  });
  const send = (status: number, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "text/plain", ...headers });
    res.end(req.method === "HEAD" ? undefined : "x");
  };
  const redirect = (location: string, status = 301) => {
    res.writeHead(status, { location });
    res.end();
  };
  const isHead = req.method === "HEAD";
  switch (url.pathname) {
    case "/head-not-allowed":
      return send(isHead ? 405 : 200);
    case "/head-404":
      return send(isHead ? 404 : 200);
    case "/range":
      return send(isHead ? 405 : req.headers.range === "bytes=0-0" ? 206 : 500);
    case "/range-416":
      return send(isHead ? 405 : req.headers.range === "bytes=0-0" ? 416 : 500);
    case "/redirect":
      return redirect("/ok");
    case "/redirect-broken":
      return redirect("/missing");
    case "/loop":
      return redirect("/loop");
    case "/see-other":
      return redirect("/ok", 303);
    case "/to-private":
      return redirect("/private", 302);
    case "/to-account":
      return redirect("/account/logout", 307);
    case "/to-file":
      return redirect("file:///C:/Windows/win.ini", 308);
    case "/set-cookie":
      return send(200, { "set-cookie": "injected=1; Path=/" });
    case "/slow":
      return;
    // Like a corporate proxy: only the browser gets an answer, the checker's own client hangs.
    case "/browser-only-ok":
    case "/browser-only-missing":
      if (!/Chrome/.test(req.headers["user-agent"] ?? "")) return;
      return send(url.pathname.endsWith("missing") ? 404 : 200);
    case "/auth":
      return send(/(?:^|;\s*)session=yes(?:;|$)/.test(req.headers.cookie ?? "") ? 200 : 401);
    default:
      return send(STATUS[url.pathname] ?? 404);
  }
}

beforeAll(async () => {
  server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  requests.length = 0;
  tracked.fetched.length = 0;
  tracked.created = 0;
  tracked.disposed = 0;
});

// "{self}" in the body is replaced with the page's own URL.
function page(body: string): string {
  const path = `/page/${pageCount++}`;
  const url = `${base}${path}`;
  pages.set(path, `<!doctype html><html lang="en"><head><title>t</title></head><body>${body.replaceAll("{self}", url)}</body></html>`);
  return url;
}

interface Run {
  result: CheckResult;
  /** Distinct URLs requested through the check's own request context, in first-request order. */
  fetched: string[];
  /** Browser context cookie names after the check. */
  cookies: string[];
}

function run(url: string, opts?: LinksOptions, extra: { scope?: string; setup?: (s: Session) => Promise<void> } = {}): Promise<Run> {
  const { scope, setup } = extra;
  return withSession({ url, driver: new NoSpeechDriver(), headless: true, ...(scope !== undefined && { scope }) }, async (s) => {
    await setup?.(s);
    const result = await runLinksCheck(s, opts);
    const cookies = (await s.page.context().cookies()).map((c) => c.name);
    return { result, fetched: [...new Set(tracked.fetched)], cookies };
  });
}

const n = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const actions = (result: CheckResult) => result.transcript.map((s) => s.action);
const selectors = (result: CheckResult) => result.issues.map((i) => i.element?.selector);
const requestsTo = (path: string) => requests.filter((r) => r.path === path);
const summary = (broken: number, missing: number, js: number) =>
  `${broken} broken, ${n(missing, "missing in-page target")}, ${n(js, "javascript: link")}`;

describe("runLinksCheck", { timeout: 30_000 }, () => {
  it("reports 4xx and 5xx targets as link-broken and passes 2xx", async () => {
    const url = page(
      '<a id="ok" href="/ok">a</a><a id="missing" href="/missing">b</a><a id="gone" href="/gone">c</a><a id="err" href="/server-error">d</a>',
    );
    const { result } = await run(url);
    expect(result).toMatchObject({ checkId: "links", status: "completed" });
    expect(result.issues.map((i) => [i.element?.selector, i.ruleId, i.outcome, i.message, i.actual])).toEqual([
      ["#missing", "link-broken", "advisory", "Link target returns HTTP 404.", "HTTP 404"],
      ["#gone", "link-broken", "advisory", "Link target returns HTTP 410.", "HTTP 410"],
      ["#err", "link-broken", "advisory", "Link target returns HTTP 500.", "HTTP 500"],
    ]);
    expect(result.issues[0]).toMatchObject({
      checkId: "links",
      expected: "HTTP status below 400",
      stepsToReproduce: ["Open the page", "Find the link #missing", `Request ${base}/missing`],
      transcriptRefs: [],
    });
    expect(result.issues[0]?.element?.html).toContain('href="/missing"');
    expect(result.transcript).toEqual([
      { index: 0, checkId: "links", action: "Checking 4 links (4 unique URLs)", spoken: "", result: "info" },
      { index: 1, checkId: "links", action: summary(3, 0, 0), spoken: "", result: "info" },
    ]);
  });

  it("retries with GET when HEAD returns 405", async () => {
    const { result } = await run(page('<a id="h" href="/head-not-allowed">a</a>'));
    expect(result.issues).toEqual([]);
    expect(requestsTo("/head-not-allowed").map((r) => r.method)).toEqual(["HEAD", "GET"]);
  });

  it("follows redirects and reports the final status against the original URL", async () => {
    const { result } = await run(page('<a id="r1" href="/redirect">a</a><a id="r2" href="/redirect-broken">b</a>'));
    expect(result.issues.map((i) => [i.element?.selector, i.actual, i.stepsToReproduce[2]])).toEqual([
      ["#r2", "HTTP 404", `Request ${base}/redirect-broken`],
    ]);
  });

  it("does not report a target it cannot reach as broken, and lists it in an info step", async () => {
    const { result } = await run(page('<a id="s" href="/slow">a</a>'), { requestTimeoutMs: 300 });
    expect(result.issues).toEqual([]);
    expect(actions(result)).toEqual([
      "Checking 1 link (1 unique URL)",
      "1 link could not be checked from this computer (1 timed out); not reported as broken, check manually if needed",
      summary(0, 0, 0),
    ]);
    // The checker gives up after HEAD; the browser re-check also stops at the timeout.
    expect(requestsTo("/slow").map((r) => r.method)).toEqual(["HEAD", "HEAD"]);
  });

  it("re-checks same-site links through the browser when the checker cannot reach them (feedback: proxy timeouts)", async () => {
    const url = page('<a id="ok" href="/browser-only-ok">a</a><a id="bad" href="/browser-only-missing">b</a>');
    const { result } = await run(url, { requestTimeoutMs: 500 });
    expect(result.issues.map((i) => [i.element?.selector, i.actual])).toEqual([["#bad", "HTTP 404"]]);
    expect(actions(result)).toEqual(["Checking 2 links (2 unique URLs)", summary(1, 0, 0)]);
  });

  it("does not report 429 as broken and records it in an info step", async () => {
    const { result } = await run(page('<a id="a" href="/rate">a</a><a id="b" href="/rate">b</a>'));
    expect(result.issues).toEqual([]);
    expect(actions(result)).toEqual(["Checking 2 links (1 unique URL)", "2 links not checked (rate limited)", summary(0, 0, 0)]);
  });

  it("requests each URL once (ignoring the fragment) and reports every linking element", async () => {
    const url = page('<a id="a" href="/missing">a</a><a id="b" href="/missing">b</a><a id="c" href="/missing#part">c</a>');
    const { result } = await run(url);
    expect(selectors(result)).toEqual(["#a", "#b", "#c"]);
    expect(requestsTo("/missing").map((r) => r.method)).toEqual(["HEAD", "GET"]);
    expect(actions(result)[0]).toBe("Checking 3 links (1 unique URL)");
  });

  it("lists at most 5 elements per broken URL", async () => {
    const links = Array.from({ length: 7 }, (_, i) => `<a id="g${i}" href="/gone">${i}</a>`).join("");
    const { result } = await run(page(links));
    expect(selectors(result)).toEqual(["#g0", "#g1", "#g2", "#g3", "#g4"]);
    expect(actions(result)).toEqual(["Checking 7 links (1 unique URL)", `2 more links to ${base}/gone not listed`, summary(7, 0, 0)]);
  });

  it("caps link issues at 100", async () => {
    const links = Array.from({ length: 101 }, (_, i) => `<a id="j${i}" href="javascript:void(0)">${i}</a>`).join("");
    const { result } = await run(page(links));
    expect(result.issues).toHaveLength(100);
    expect(actions(result)).toEqual(["Checking 101 links (0 unique URLs)", "1 more link issue not listed", summary(0, 0, 101)]);
  });

  it("caps unique URLs at maxUrls", async () => {
    const { result, fetched } = await run(page('<a href="/ok?n=1">1</a><a href="/ok?n=2">2</a><a href="/ok?n=3">3</a>'), { maxUrls: 2 });
    expect(fetched).toEqual([`${base}/ok?n=1`, `${base}/ok?n=2`]);
    expect(actions(result)).toEqual(["Checking 3 links (3 unique URLs)", "1 URL not checked (limit 2)", summary(0, 0, 0)]);
  });

  it("caps scanned links at maxLinks", async () => {
    const { result, fetched } = await run(page('<a href="/ok">1</a><a href="/missing">2</a><a href="/gone">3</a>'), { maxLinks: 2 });
    expect(fetched).toEqual([`${base}/ok`, `${base}/missing`]);
    expect(actions(result)).toEqual(["Checking 2 links (2 unique URLs)", "1 more link not checked (limit 2)", summary(1, 0, 0)]);
  });

  it("scope limits the links checked", async () => {
    const url = page('<main id="m"><a id="in" href="/missing">a</a></main><a id="out" href="/gone">b</a>');
    const { result, fetched } = await run(url, {}, { scope: "#m" });
    expect(selectors(result)).toEqual(["#in"]);
    expect(fetched).toEqual([`${base}/missing`]);
  });

  it("skips links inside Storybook's hidden boilerplate containers", async () => {
    const url = page('<div class="sb-nopreview" style="display:none"><p><a id="sb" href="/gone">docs</a></p></div><a id="real" href="/missing">a</a>');
    const { result, fetched } = await run(url);
    expect(selectors(result)).toEqual(["#real"]);
    expect(fetched).toEqual([`${base}/missing`]);
    expect(actions(result)[0]).toBe("Checking 1 link (1 unique URL)");
  });

  it("finds links in open shadow roots and area elements but not in templates", async () => {
    const shadow =
      '<script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = \'<a id="sh" href="/missing">s</a>\';</script>';
    const map = '<map name="m"><area id="ar" href="/server-error" alt="Area" shape="rect" coords="0,0,1,1"></map>';
    const url = page(`<div id="host"></div>${map}<template><a id="tp" href="/gone">t</a></template>${shadow}`);
    const { result, fetched } = await run(url);
    expect(selectors(result)).toEqual(["#sh", "#ar"]);
    expect(fetched).not.toContain(`${base}/gone`);
  });

  it("checks in-page fragment targets by id and a[name] in the document only, accepting # and #top", async () => {
    const shadow =
      '<script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = ' +
      '\'<a id="s1" href="#inner">i</a><span id="inner"></span><a id="s2" href="#ghost">g</a>\';</script>';
    const url = page(
      '<main><h2 id="sec">S</h2><a name="old">Old</a><h2 id="café">C</h2>' +
        '<a id="l1" href="#sec">1</a><a id="l2" href="#nope">2</a><a id="l3" href="#">3</a><a id="l4" href="#top">4</a>' +
        '<a id="l5" href="#TOP">5</a><a id="l6" href="#caf%C3%A9">6</a><a id="l7" href="#café">7</a><a id="l8" href="#old">8</a>' +
        `<a id="l9" href="{self}#nope2">9</a><div id="host"></div></main>${shadow}`,
    );
    const { result, fetched } = await run(url);
    expect(result.issues.map((i) => [i.element?.selector, i.ruleId, i.message])).toEqual([
      ["#l2", "link-fragment-target-missing", 'In-page link to "#nope" has no matching target.'],
      ["#l9", "link-fragment-target-missing", 'In-page link to "#nope2" has no matching target.'],
      ["#s1", "link-fragment-target-missing", 'In-page link to "#inner" has no matching target.'],
      ["#s2", "link-fragment-target-missing", 'In-page link to "#ghost" has no matching target.'],
    ]);
    expect(result.issues[0]?.stepsToReproduce).toEqual([
      "Open the page",
      "Find the link #l2",
      "Activate the link and check that focus/scroll moves to #nope",
    ]);
    expect(result.issues[0]?.outcome).toBe("advisory");
    expect(fetched).toEqual([]);
    expect(actions(result).at(-1)).toBe(summary(0, 4, 0));
  });

  it("truncates long fragments to 100 characters", async () => {
    const { result } = await run(page(`<a id="f" href="#${"x".repeat(150)}">f</a>`));
    expect(result.issues[0]?.message).toBe(`In-page link to "#${"x".repeat(100)}" has no matching target.`);
  });

  it("flags javascript: hrefs without echoing the code", async () => {
    const url = page(
      '<a id="j1" href="javascript:alert(\'s3cr3t\')">1</a><a id="j2" href=" JavaScript:void(0)">2</a>' +
        '<a id="j3" href="&#10;  javascript:void(0)">3</a><a id="j4" href="java&#9;script:void(0)">4</a><a id="ok" href="#">ok</a>',
    );
    const { result, fetched } = await run(url);
    expect(result.issues.map((i) => [i.element?.selector, i.ruleId, i.message, i.actual])).toEqual(
      ["#j1", "#j2", "#j3", "#j4"].map((sel) => [
        sel,
        "link-javascript-href",
        "Link uses a javascript: URL instead of a real destination.",
        "javascript: URL",
      ]),
    );
    const text = JSON.stringify(result.issues.map((i) => [i.message, i.expected, i.actual, i.stepsToReproduce]));
    expect(text).not.toContain("s3cr3t");
    expect(text).not.toContain("alert");
    expect(fetched).toEqual([]);
    expect(actions(result).at(-1)).toBe(summary(0, 0, 4));
  });

  it("never fetches mailto:, tel:, sms:, file:, data:, blob: or browser URLs", async () => {
    const url = page(
      '<a href="mailto:a@example.com">1</a><a href="tel:+15555550100">2</a><a href="sms:123">3</a>' +
        '<a href="file:///C:/Windows/win.ini">4</a><a href="data:text/html,hi">5</a>' +
        '<a href="blob:http://127.0.0.1/x">6</a><a href="chrome://settings">7</a>',
    );
    const { result, fetched } = await run(url);
    expect(result.issues).toEqual([]);
    expect(fetched).toEqual([]);
    expect(tracked.created).toBe(0);
    expect(actions(result)).toEqual(["Checking 7 links (0 unique URLs)", summary(0, 0, 0)]);
  });

  it("keeps query strings and fragments out of messages, steps and the transcript", async () => {
    const gone = Array.from({ length: 6 }, (_, i) => `<a id="g${i}" href="/gone?token=s3cr3t">${i}</a>`).join("");
    const url = page(`<a id="q" href="/missing?token=s3cr3t#frag-s3cr3t">q</a>${gone}`);
    const { result } = await run(url);
    expect(result.issues[0]?.stepsToReproduce[2]).toBe(`Request ${base}/missing`);
    expect(actions(result)).toContain(`1 more link to ${base}/gone not listed`);
    const text = JSON.stringify([
      result.transcript,
      result.issues.map((i) => [i.message, i.expected, i.actual, i.stepsToReproduce, i.element?.selector]),
    ]);
    expect(text).not.toContain("s3cr3t");
    expect(text).not.toContain("token");
  });

  it("checkHttp: false skips all requests but still checks fragments", async () => {
    const { result, fetched } = await run(page('<a id="m" href="/missing">m</a><a id="f" href="#nope">f</a>'), { checkHttp: false });
    expect(fetched).toEqual([]);
    expect(requestsTo("/missing")).toEqual([]);
    expect(selectors(result)).toEqual(["#f"]);
    expect(actions(result)).toEqual(["Checking 2 links (1 unique URL)", "HTTP status checks turned off", summary(0, 1, 0)]);
  });

  it("allowUrl can skip URLs and only sees http(s) URLs", async () => {
    const seen: string[] = [];
    const allowUrl = (u: URL) => {
      seen.push(u.protocol);
      return u.pathname !== "/missing";
    };
    const url = page('<a id="m" href="/missing">m</a><a id="g" href="/gone">g</a><a href="mailto:a@example.com">x</a>');
    const { result, fetched } = await run(url, { allowUrl });
    expect(selectors(result)).toEqual(["#g"]);
    expect(fetched).toEqual([`${base}/gone`]);
    expect(seen).toEqual(["http:", "http:"]);
  });

  it("sends the browser context's cookies with link requests and lists 401/403 separately", async () => {
    const url = page('<a id="a" href="/auth">a</a><a id="f" href="/forbidden">f</a>');
    const anonymous = await run(url);
    expect(anonymous.result.issues).toEqual([]);
    expect(actions(anonymous.result)).toEqual([
      "Checking 2 links (2 unique URLs)",
      "2 links need sign-in or were blocked (HTTP 401/403)",
      summary(0, 0, 0),
    ]);

    requests.length = 0;
    const signedIn = await run(url, {}, {
      setup: (s) => s.page.context().addCookies([{ name: "session", value: "yes", url: base }]),
    });
    expect(signedIn.result.issues).toEqual([]);
    expect(requestsTo("/auth")[0]?.cookie).toContain("session=yes");
    expect(actions(signedIn.result)).toContain("1 link needs sign-in or was blocked (HTTP 401/403)");
  });

  it("sends only the cookies that belong to the requested host", async () => {
    const url = page(`<a id="a" href="/auth">a</a><a id="o" href="/ok">o</a>`);
    const { result } = await run(url, {}, {
      setup: (s) =>
        s.page.context().addCookies([
          { name: "session", value: "yes", url: base },
          { name: "other", value: "1", url: "http://other.invalid/" },
        ]),
    });
    expect(result.issues).toEqual([]);
    expect(requestsTo("/auth").length).toBeGreaterThan(0);
    expect(requestsTo("/ok").length).toBeGreaterThan(0);
    for (const r of [...requestsTo("/auth"), ...requestsTo("/ok")]) {
      expect(r.cookie).toContain("session=yes");
      expect(r.cookie).not.toContain("other=1");
    }
  });

  it("keeps link response cookies out of the browser context and disposes its request context", async () => {
    const { result, cookies } = await run(page('<a href="/set-cookie">c</a>'), {}, {
      setup: (s) => s.page.context().addCookies([{ name: "session", value: "yes", url: base }]),
    });
    expect(result.issues).toEqual([]);
    expect(requestsTo("/set-cookie").map((r) => r.method)).toEqual(["HEAD"]);
    expect(cookies).toEqual(["session"]);
    expect(tracked).toMatchObject({ created: 1, disposed: 1 });
  });

  it("skips links that may sign out before allowUrl and never requests them", async () => {
    const seen: string[] = [];
    const allowUrl = (u: URL) => {
      seen.push(u.pathname);
      return true;
    };
    const signOut = [
      "/logout",
      "/account/Sign-Out",
      "/user_log_out.php",
      "/D%C3%A9connexion",
      "/fr/se-deconnecter",
      "/auth/end-session?x=1",
      "/SIGNOFF",
      "/fermer-session/",
      "/account?action=logout",
      "/index.php?logout=1",
      "/doLogout",
      "/api/logoutUser",
    ];
    const links = signOut.map((h, i) => `<a id="o${i}" href="${h}">${i}</a>`).join("");
    const url = page(`${links}<a id="c" href="/catalog-outlet">c</a><a id="s" href="/signage/outdoor">s</a>`);
    const { result } = await run(url, { allowUrl });
    expect([...new Set(requests.map((r) => r.path))].sort()).toEqual(["/catalog-outlet", "/signage/outdoor"]);
    expect(seen).toEqual(["/catalog-outlet", "/signage/outdoor"]);
    expect(selectors(result)).toEqual(["#c", "#s"]);
    expect(actions(result)).toEqual(["Checking 14 links (2 unique URLs)", "12 links skipped (may sign out)", summary(2, 0, 0)]);
  });

  it("retries with GET when HEAD returns 404 and uses the GET result", async () => {
    const { result } = await run(page('<a href="/head-404">a</a>'));
    expect(result.issues).toEqual([]);
    expect(requestsTo("/head-404").map((r) => [r.method, r.range])).toEqual([
      ["HEAD", undefined],
      ["GET", "bytes=0-0"],
    ]);
  });

  it("sends Range on the GET fallback and counts 206 and 416 as reachable", async () => {
    const { result } = await run(page('<a href="/range">a</a><a href="/range-416">b</a>'));
    expect(result.issues).toEqual([]);
    expect(requestsTo("/range").map((r) => [r.method, r.range])).toEqual([
      ["HEAD", undefined],
      ["GET", "bytes=0-0"],
    ]);
    expect(requestsTo("/range-416").map((r) => r.method)).toEqual(["HEAD", "GET"]);
  });

  it("reports a redirect loop as too many redirects after 10 hops", async () => {
    const { result } = await run(page('<a id="l" href="/loop">l</a>'));
    expect(result.issues.map((i) => [i.element?.selector, i.message, i.actual])).toEqual([
      ["#l", "Link target could not be reached (too many redirects).", "too many redirects"],
    ]);
    expect(requestsTo("/loop").map((r) => r.method)).toEqual(Array.from({ length: 11 }, () => "HEAD"));
  });

  it("re-checks every redirect hop and treats a disallowed hop as not checked", async () => {
    const allowUrl = (u: URL) => u.pathname !== "/private";
    const url = page(
      '<a id="p" href="/to-private">p</a><a id="o" href="/to-account">o</a><a id="f" href="/to-file">f</a><a id="r" href="/redirect">r</a>',
    );
    const { result } = await run(url, { allowUrl });
    expect(result.issues).toEqual([]);
    expect(requestsTo("/to-private").map((r) => r.method)).toEqual(["HEAD"]);
    expect(requestsTo("/private")).toEqual([]);
    expect(requestsTo("/account/logout")).toEqual([]);
    expect(requestsTo("/ok").map((r) => r.method)).toEqual(["HEAD"]);
    expect(actions(result)).toEqual([
      "Checking 4 links (4 unique URLs)",
      "3 links not checked (redirect to a disallowed address)",
      summary(0, 0, 0),
    ]);
  });

  it("switches to GET after a 303 redirect", async () => {
    const { result } = await run(page('<a href="/see-other">s</a>'));
    expect(result.issues).toEqual([]);
    expect(requests.map((r) => [r.method, r.path, r.range])).toEqual([
      ["HEAD", "/see-other", undefined],
      ["GET", "/ok", "bytes=0-0"],
    ]);
  });

  it("stops starting requests once totalTimeoutMs is spent", async () => {
    const url = page('<a href="/slow?n=1">1</a><a href="/slow?n=2">2</a><a href="/slow?n=3">3</a>');
    const { result } = await run(url, { concurrency: 1, requestTimeoutMs: 500, totalTimeoutMs: 200 });
    expect(requests.map((r) => r.path)).toEqual(["/slow?n=1"]);
    expect(result.issues).toEqual([]);
    expect(actions(result)).toEqual([
      "Checking 3 links (3 unique URLs)",
      "Stopped checking links after 0.2 s; 2 URLs not checked",
      "1 link could not be checked from this computer (1 timed out); not reported as broken, check manually if needed",
      summary(0, 0, 0),
    ]);
  });

  it.each([
    ["maxLinks", 0],
    ["maxUrls", -1],
    ["concurrency", 1.5],
    ["requestTimeoutMs", Number.NaN],
    ["totalTimeoutMs", 0],
  ] as const)("rejects %s = %s", async (name, value) => {
    const promise = run(page('<a href="/ok">a</a>'), { [name]: value } as LinksOptions);
    await expect(promise).rejects.toThrow(`runLinksCheck: ${name} must be a positive integer (got ${String(value)}).`);
    expect(requests).toEqual([]);
  });

  it("returns errored with the first error line capped at 300 chars", async () => {
    const url = page('<main id="m"><a href="/missing">a</a></main>');
    const { result, fetched } = await run(url, {}, {
      scope: "#m",
      setup: async (s) => {
        await s.page.evaluate('document.getElementById("m").remove()');
      },
    });
    expect(result).toMatchObject({ checkId: "links", status: "errored", issues: [] });
    expect(result.error).toContain("scope element not found");
    expect(result.error?.length).toBeLessThanOrEqual(300);
    expect(result.error).not.toContain("\n");
    expect(result.transcript).toEqual([]);
    expect(fetched).toEqual([]);
  });
});
