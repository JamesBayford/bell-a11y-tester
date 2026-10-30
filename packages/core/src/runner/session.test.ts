import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FocusRecovery, NavKind, ScreenReaderDriver } from "../drivers/ScreenReaderDriver.js";
import { withSession, type SessionOptions } from "./session.js";

const TILE_HTML = `<!doctype html><html lang="en"><head><title>Tile</title></head><body>
<h1>Page heading</h1>
<nav><a href="#home" id="outside">Home</a></nav>
<div id="tile"><h2>Fibe TV tile</h2><p>Text</p><a href="#watch" id="inside">Watch now</a><button>Add</button></div>
</body></html>`;
const TWO_HTML = `<!doctype html><html lang="en"><body><div class="x"></div><div class="x"></div></body></html>`;

class FakeDriver implements ScreenReaderDriver {
  readonly name = "NVDA" as const;
  readonly version = "fake-1";
  recovery: FocusRecovery | undefined;
  constructor(
    readonly log: string[],
    private readonly fail: { start?: Error; stop?: Error } = {},
  ) {}
  async start() {
    this.log.push("start");
    if (this.fail.start) throw this.fail.start;
  }
  async stop() {
    this.log.push("stop");
    if (this.fail.stop) throw this.fail.stop;
  }
  async focusWebContent() {
    this.log.push("focusWebContent");
  }
  async waitForFocus(marker: string, recovery?: FocusRecovery) {
    this.log.push(`waitForFocus:${marker}`);
    this.recovery = recovery;
  }
  async press(key: string) {
    this.log.push(`press:${key}`);
    return [];
  }
  async next(kind: NavKind) {
    this.log.push(`next:${kind}`);
    return [];
  }
  async previous(kind: NavKind) {
    this.log.push(`previous:${kind}`);
    return [];
  }
  async spokenLog() {
    return [];
  }
  async clearLog() {}
}

let server: Server;
let base: string;
let tmp: string;
let log: string[];
let browsers: Browser[];

beforeAll(async () => {
  server = createServer((req, res) => {
    const { pathname } = new URL(req.url ?? "/", "http://127.0.0.1");
    const send = (status: number, body: string) => {
      res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
      res.end(body);
    };
    if (pathname === "/") return send(200, TILE_HTML);
    if (pathname === "/two") return send(200, TWO_HTML);
    if (pathname === "/cookie") {
      const cookie = (req.headers.cookie ?? "").replace(/[<&]/g, "");
      return send(200, `<!doctype html><pre id="cookie">${cookie}</pre>`);
    }
    send(404, "<!doctype html><p>Not found</p>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  tmp = await mkdtemp(path.join(tmpdir(), "bell-session-"));
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  log = [];
  browsers = [];
  const launch = chromium.launch.bind(chromium);
  vi.spyOn(chromium, "launch").mockImplementation(async (options) => {
    const browser = await launch(options);
    browser.on("disconnected", () => log.push("browserClosed"));
    browsers.push(browser);
    return browser;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function opts(overrides: Partial<SessionOptions> = {}): SessionOptions {
  return { url: `${base}/`, driver: new FakeDriver(log), headless: true, ...overrides };
}

const activeId = (page: Page) => page.evaluate(() => document.activeElement?.id ?? null);

const sentinelState = (page: Page) =>
  page.evaluate(() => {
    const sentinels = document.querySelectorAll("bell-a11y-sentinel");
    const active = document.activeElement;
    return {
      count: sentinels.length,
      activeIsSentinel: active === sentinels[0],
      next: active?.nextElementSibling?.id,
      firstInBody: document.body.firstChild === active,
      text: active?.textContent,
      role: active?.getAttribute("role") ?? null,
      label: active?.getAttribute("aria-label") ?? null,
      tabIndex: (active as HTMLElement | null)?.tabIndex,
    };
  });

describe("withSession input validation", () => {
  it.each(["javascript:alert(1)", "data:text/html,<p>x</p>", "ftp://127.0.0.1/", "not a url"])(
    "rejects %s before launching a browser",
    async (url) => {
      await expect(withSession(opts({ url }), async () => undefined)).rejects.toThrow(/url/);
      expect(browsers).toHaveLength(0);
      expect(log).toEqual([]);
    },
  );

  it("rejects a missing storageState file", async () => {
    const storageStatePath = path.join(tmp, "missing.json");
    await expect(withSession(opts({ storageStatePath }), async () => undefined)).rejects.toThrow(/does not exist/);
    expect(browsers).toHaveLength(0);
  });

  it("rejects invalid JSON without echoing the contents", async () => {
    const storageStatePath = path.join(tmp, "broken.json");
    await writeFile(storageStatePath, "{ secret-token-xyz");
    const error = await withSession(opts({ storageStatePath }), async () => undefined).catch((e: unknown) => e);
    expect(String(error)).toMatch(/not valid JSON/);
    expect(String(error)).not.toContain("secret-token-xyz");
  });

  it("rejects JSON without cookies/origins arrays", async () => {
    const storageStatePath = path.join(tmp, "shape.json");
    await writeFile(storageStatePath, JSON.stringify({ cookies: [] }));
    await expect(withSession(opts({ storageStatePath }), async () => undefined)).rejects.toThrow(/"origins" arrays/);
  });
});

describe("withSession navigation", () => {
  it("applies storageState cookies and reports authProfile as the basename only", async () => {
    const storageStatePath = path.join(tmp, "bell-qa.profile.json");
    const cookie = { name: "session", value: "abc123", domain: "127.0.0.1", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" };
    await writeFile(storageStatePath, JSON.stringify({ cookies: [cookie], origins: [] }));
    const { echoed, authProfile } = await withSession(opts({ url: `${base}/cookie`, storageStatePath }), async (s) => ({
      echoed: await s.page.textContent("#cookie"),
      authProfile: s.meta.authProfile,
    }));
    expect(echoed).toBe("session=abc123");
    expect(authProfile).toBe("bell-qa.profile");
  });

  it("fails on HTTP 404 with a redacted URL", async () => {
    const error = await withSession(opts({ url: `${base}/missing?token=secret#frag` }), async () => undefined).catch(
      (e: unknown) => e,
    );
    expect(String(error)).toContain(`${base}/missing failed with HTTP 404`);
    expect(String(error)).not.toContain("secret");
    expect(log).not.toContain("start");
    expect(log).toContain("browserClosed");
  });

  it("fails on a refused connection without leaking the query", async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const { port } = closed.address() as AddressInfo;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const error = await withSession(opts({ url: `http://127.0.0.1:${port}/?token=secret` }), async () => undefined).catch(
      (e: unknown) => e,
    );
    expect(String(error)).toContain(`http://127.0.0.1:${port}/ failed (net::ERR_CONNECTION_REFUSED)`);
    expect(String(error)).not.toContain("secret");
  });

  it("loads a file: URL and reports it in meta", async () => {
    const file = path.join(tmp, "tile.html");
    await writeFile(file, TILE_HTML);
    const { title, metaUrl } = await withSession(opts({ url: pathToFileURL(file).href }), async (s) => ({
      title: await s.page.title(),
      metaUrl: s.meta.url,
    }));
    expect(title).toBe("Tile");
    expect(metaUrl).toBe(`file://${pathToFileURL(file).pathname}`);
    expect(metaUrl).toMatch(/^file:\/\/.*tile\.html$/);
  });

  it("fails on a missing file without leaking the query", async () => {
    const missing = `${pathToFileURL(path.join(tmp, "nope.html")).href}?token=secret`;
    const error = await withSession(opts({ url: missing }), async () => undefined).catch((e: unknown) => e);
    expect(String(error)).toContain("net::ERR_FILE_NOT_FOUND");
    expect(String(error)).not.toContain("secret");
    expect(log).not.toContain("start");
  });

  it.each([
    ["#nope", "/", 0],
    [".x", "/two", 2],
  ])("rejects scope %s on route %s matching %i elements", async (scope, route, count) => {
    await expect(withSession(opts({ url: `${base}${route}`, scope }), async () => undefined)).rejects.toThrow(
      `matched ${count} elements; expected exactly 1`,
    );
    expect(log).not.toContain("start");
  });

  it("rejects an invalid scope selector", async () => {
    await expect(withSession(opts({ scope: "##" }), async () => undefined)).rejects.toThrow(/not a valid CSS selector/);
  });
});

describe("Session", () => {
  it("exposes redacted meta", async () => {
    const meta = await withSession(opts({ url: `${base}/?q=secret#frag`, scope: "#tile" }), async (s) => s.meta);
    expect(meta).toEqual({
      url: `${base}/`,
      scope: "#tile",
      screenReader: { name: "NVDA", version: "fake-1" },
      browser: { name: "Chromium", version: expect.stringMatching(/^\d+\./) },
      startedAt: expect.any(String),
    });
    expect(new Date(meta.startedAt).toISOString()).toBe(meta.startedAt);
  });

  it("uses a 1280x800 viewport and starts the driver before focusing web content", async () => {
    const viewport = await withSession(opts(), async (s) => s.page.viewportSize());
    expect(viewport).toEqual({ width: 1280, height: 800 });
    expect(log).toEqual(["start", "focusWebContent", "stop", "browserClosed"]);
  });

  it("enterScope with a scope focuses a labelled sentinel before it, waits for it, and Tab enters the scope", async () => {
    await withSession(opts({ scope: "#tile" }), async (s) => {
      const labels = new Set<string>();
      for (let round = 0; round < 2; round++) {
        await s.enterScope();
        const state = await sentinelState(s.page);
        expect(state).toEqual({
          count: 1,
          activeIsSentinel: true,
          next: "tile",
          firstInBody: false,
          text: "",
          role: "group",
          label: expect.stringMatching(/^[A-Za-z ]+$/),
          tabIndex: -1,
        });
        expect(log.at(-1)).toBe(`waitForFocus:${state.label}`);
        labels.add(String(state.label));
        await s.page.keyboard.press("Tab");
        expect(await activeId(s.page)).toBe("inside");
      }
      expect(labels.size).toBe(2);
      expect(log.filter((entry) => entry.startsWith("press:"))).toEqual([]);
    });
  });

  it.each([undefined, "body", "html"])("enterScope with scope %s focuses a sentinel at the top of body", async (scope) => {
    await withSession(opts({ ...(scope !== undefined && { scope }) }), async (s) => {
      await s.page.focus("#outside");
      await s.enterScope();
      const state = await sentinelState(s.page);
      expect(state).toMatchObject({ count: 1, activeIsSentinel: true, firstInBody: true, role: "group" });
      expect(log.at(-1)).toBe(`waitForFocus:${state.label}`);
      await s.page.keyboard.press("Tab");
      expect(await activeId(s.page)).toBe("outside");
      expect(log.filter((entry) => entry.startsWith("press:"))).toEqual([]);
    });
  });

  it("enterScope gives waitForFocus the page and a refocus that fires a fresh focus event on the sentinel", async () => {
    const driver = new FakeDriver(log);
    await withSession(opts({ driver, scope: "#tile" }), async (s) => {
      await s.enterScope();
      expect(driver.recovery?.page).toBe(s.page);
      await s.page.evaluate(() => {
        const sentinel = document.querySelector("bell-a11y-sentinel");
        if (sentinel) sentinel.addEventListener("focus", () => sentinel.setAttribute("data-refocused", "yes"));
      });
      await driver.recovery?.refocus();
      const state = await sentinelState(s.page);
      expect(state).toMatchObject({ count: 1, activeIsSentinel: true, next: "tile" });
      expect(await s.page.getAttribute("bell-a11y-sentinel", "data-refocused")).toBe("yes");
    });
  });

  it("refocus fails clearly when the page removed the sentinel", async () => {
    const driver = new FakeDriver(log);
    await withSession(opts({ driver }), async (s) => {
      await s.enterScope();
      await s.page.evaluate(() => document.querySelector("bell-a11y-sentinel")?.remove());
      await expect(driver.recovery?.refocus()).rejects.toThrow("enterScope: the focus sentinel could not be re-focused.");
    });
  });

  it("inScope reports containment, and is always true without a scope", async () => {
    await withSession(opts({ scope: "#tile" }), async (s) => {
      expect(await s.inScope("#tile")).toBe(true);
      expect(await s.inScope("#inside")).toBe(true);
      expect(await s.inScope("#outside")).toBe(false);
      expect(await s.inScope("#nope")).toBe(false);
    });
    await withSession(opts(), async (s) => {
      expect(await s.inScope("#outside")).toBe(true);
    });
  });
});

describe("withSession cleanup", () => {
  it("stops the driver before closing the browser and rethrows fn errors", async () => {
    await expect(
      withSession(opts(), async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(log).toEqual(["start", "focusWebContent", "stop", "browserClosed"]);
    expect(browsers[0]?.isConnected()).toBe(false);
  });

  it("closes the browser when driver.start fails", async () => {
    const driver = new FakeDriver(log, { start: new Error("start failed") });
    await expect(withSession(opts({ driver }), async () => undefined)).rejects.toThrow("start failed");
    expect(log).toEqual(["start", "stop", "browserClosed"]);
    expect(browsers[0]?.isConnected()).toBe(false);
  });

  it("combines fn and cleanup errors in an AggregateError", async () => {
    const driver = new FakeDriver(log, { stop: new Error("stop failed") });
    const error = await withSession(opts({ driver }), async () => {
      throw new Error("boom");
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors.map((e: Error) => e.message)).toEqual(["boom", "stop failed"]);
    expect(log.at(-1)).toBe("browserClosed");
  });

  it("throws a cleanup error even when fn succeeds", async () => {
    const driver = new FakeDriver(log, { stop: new Error("stop failed") });
    await expect(withSession(opts({ driver }), async () => "ok")).rejects.toThrow("stop failed");
  });
});
