import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildExpectations } from "../ax/buildExpectations.js";
import type { ActivateResult } from "../drivers/foregroundWindow.js";
import type { FocusRecovery, NavKind, ScreenReaderDriver } from "../drivers/ScreenReaderDriver.js";
import { emergencyStop, withSession, type SessionOptions } from "./session.js";

const mocks = vi.hoisted(() => ({
  activate: vi.fn<(title: string, timeoutMs?: number) => Promise<ActivateResult>>(),
  platform: vi.fn<() => NodeJS.Platform>(),
}));

vi.mock("../drivers/foregroundWindow.js", () => ({ activateWindow: mocks.activate }));
// Only session.ts sees this; Playwright is external and keeps the real platform.
vi.mock("node:os", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:os")>()), platform: mocks.platform }));

const TILE_HTML = `<!doctype html><html lang="en"><head><title>Tile</title></head><body>
<h1>Page heading</h1>
<nav><a href="#home" id="outside">Home</a></nav>
<div id="tile"><h2>Fibe TV tile</h2><p>Text</p><a href="#watch" id="inside">Watch now</a><button>Add</button></div>
</body></html>`;
const TWO_HTML = `<!doctype html><html lang="en"><body><div class="x"></div><div class="x"></div></body></html>`;
// Reading document.title throws while the marker is set, so withMarkerTitle's wait fails at once instead of timing out.
const TITLE_TRAP_HTML = `<!doctype html><html lang="en"><head><title>Trap</title><script>
const real = Object.getOwnPropertyDescriptor(Document.prototype, "title");
Object.defineProperty(document, "title", {
  configurable: true,
  get() {
    const value = real.get.call(this);
    if (value.startsWith("Bell Tester ")) throw new Error("title trap");
    return value;
  },
  set(value) {
    real.set.call(this, value);
  },
});
</script></head><body><p>Trap</p></body></html>`;
// Like TITLE_TRAP_HTML, but the failing wait also breaks getElementsByTagName so the title restore fails too.
const TITLE_TRAP_NO_RESTORE_HTML = TITLE_TRAP_HTML.replace(
  'throw new Error("title trap");',
  'Object.defineProperty(document, "getElementsByTagName", { value: () => { throw new Error("broken page"); } }); throw new Error("title trap");',
);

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
  async exitFocusMode() {
    this.log.push("exitFocusMode");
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
  async listen(): Promise<string[]> {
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
    if (pathname === "/title-trap") return send(200, TITLE_TRAP_HTML);
    if (pathname === "/title-trap-no-restore") return send(200, TITLE_TRAP_NO_RESTORE_HTML);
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
  mocks.activate.mockReset().mockResolvedValue("activated");
  mocks.platform.mockReset().mockReturnValue("win32");
  const launch = chromium.launch.bind(chromium);
  // Always headless, so headed-mode sessions can be tested without opening windows.
  vi.spyOn(chromium, "launch").mockImplementation(async (options) => {
    const browser = await launch({ ...options, headless: true });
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

const breakTitleRestore = () => {
  Object.defineProperty(document, "getElementsByTagName", {
    value: () => {
      throw new Error("broken page");
    },
  });
};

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
  it("launches the browser without Playwright's own Ctrl+C handler, so cleanup can stop the screen reader", async () => {
    await withSession(opts(), async () => undefined);
    expect(vi.mocked(chromium.launch).mock.calls[0]?.[0]).toMatchObject({ handleSIGINT: false, handleSIGHUP: false });
  });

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

  it("applies an in-memory storageState without a file and rejects using both", async () => {
    const cookie = { name: "copied", value: "xyz", domain: "127.0.0.1", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" as const };
    const storageState = { cookies: [cookie], origins: [] };
    const echoed = await withSession(opts({ url: `${base}/cookie`, storageState }), async (s) => s.page.textContent("#cookie"));
    expect(echoed).toBe("copied=xyz");
    await expect(
      withSession(opts({ storageState, storageStatePath: path.join(tmp, "x.json") }), async () => undefined),
    ).rejects.toThrow(/not both/);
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
    // Another test file's server may grab the freed port, so accept any network error.
    expect(String(error)).toMatch(new RegExp(`http://127\\.0\\.0\\.1:${port}/ failed \\(net::ERR_[A-Z_]+\\)`));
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
    expect(mocks.activate).not.toHaveBeenCalled();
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

  it("enterScope without a scope puts the sentinel inside an open modal dialog", async () => {
    await withSession(opts(), async (s) => {
      await s.page.setContent(
        '<!doctype html><html lang="en"><body><button id="outside">Out</button>' +
          '<dialog id="d" aria-modal="true" closedby="any" aria-label="D"><button id="in">In</button></dialog>' +
          '<script>document.getElementById("d").showModal();</script></body></html>',
      );
      await s.enterScope();
      const state = await s.page.evaluate(() => {
        const sentinel = document.querySelector("bell-a11y-sentinel");
        return {
          count: document.querySelectorAll("bell-a11y-sentinel").length,
          firstInDialog: document.getElementById("d")?.firstChild === sentinel,
          activeIsSentinel: sentinel !== null && document.activeElement === sentinel,
          dialogOpen: (document.getElementById("d") as HTMLDialogElement | null)?.open ?? null,
          label: sentinel?.getAttribute("aria-label") ?? null,
        };
      });
      expect(state).toMatchObject({ count: 1, firstInDialog: true, activeIsSentinel: true, dialogOpen: true });
      expect(log.at(-1)).toBe(`waitForFocus:${state.label}`);
      await s.page.keyboard.press("Tab");
      expect(await activeId(s.page)).toBe("in");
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

  it("focusState reports start, the expectation selector, and scope containment", async () => {
    const start = { inScope: false, atStart: true, hidden: false, inModal: false, compound: false, hasTabindexAttr: false, pinned: false };
    await withSession(opts({ scope: "#tile" }), async (s) => {
      expect(await s.focusState()).toEqual(start);
      await s.enterScope();
      expect(await s.focusState()).toEqual(start);
      await s.captureFocusBaseline();

      await s.page.focus("#tile button");
      const state = await s.focusState();
      const button = (await buildExpectations(s.page)).find((e) => e.role === "button");
      expect(state).toEqual({
        id: expect.any(Number),
        selector: button?.selector,
        html: "<button>Add</button>",
        tagName: "button",
        inScope: true,
        atStart: false,
        hidden: false,
        inModal: false,
        compound: false,
        hasTabindexAttr: false,
        rect: { x: expect.any(Number), y: expect.any(Number), width: expect.any(Number), height: expect.any(Number) },
        pinned: false,
        // Whether a programmatic focus() shows the UA ring is up to Chromium's :focus-visible heuristics.
        indicator: expect.stringMatching(/^(visible|none)$/),
      });

      await s.page.focus("#outside");
      expect(await s.focusState()).toMatchObject({ selector: "#outside", inScope: false, atStart: false });
    });
    await withSession(opts(), async (s) => {
      await s.page.focus("#outside");
      expect(await s.focusState()).toMatchObject({ selector: "#outside", inScope: true, atStart: false, hidden: false });
    });
  });

  it("focusState follows shadow roots and detects aria-hidden across shadow hosts", async () => {
    await withSession(opts({ scope: "#tile" }), async (s) => {
      await s.page.evaluate(() => {
        const tile = document.getElementById("tile");
        const host = document.createElement("div");
        host.id = "host";
        host.attachShadow({ mode: "open" }).innerHTML = '<button id="deep">Deep</button>';
        const hiddenHost = document.createElement("div");
        hiddenHost.setAttribute("aria-hidden", "true");
        hiddenHost.attachShadow({ mode: "open" }).innerHTML = '<button id="ghost">Ghost</button>';
        const outsideHost = document.createElement("div");
        outsideHost.attachShadow({ mode: "open" }).innerHTML = '<button id="far">Far</button>';
        tile?.append(host, hiddenHost);
        document.body.append(outsideHost);
        const hiddenLink = document.createElement("div");
        hiddenLink.setAttribute("aria-hidden", "true");
        hiddenLink.innerHTML = '<a href="#x" id="hid">Hidden</a>';
        tile?.append(hiddenLink);
      });
      const focusDeep = (id: string) =>
        s.page.evaluate((target) => {
          document.querySelectorAll("div").forEach((div) => div.shadowRoot?.getElementById(target)?.focus());
        }, id);

      await focusDeep("deep");
      expect(await s.focusState()).toMatchObject({ selector: "#deep", inScope: true, atStart: false, hidden: false });
      await focusDeep("ghost");
      expect(await s.focusState()).toMatchObject({ selector: "#ghost", inScope: true, hidden: true });
      await focusDeep("far");
      expect(await s.focusState()).toMatchObject({ selector: "#far", inScope: false, hidden: false });
      await s.page.focus("#hid");
      expect(await s.focusState()).toMatchObject({ selector: "#hid", inScope: true, hidden: true });
    });
  });

  it("focusState gives stable per-element ids and flags tabindex, compound stops and modals", async () => {
    await withSession(opts(), async (s) => {
      await s.page.evaluate(() => {
        document.body.insertAdjacentHTML(
          "beforeend",
          '<div id="h1"></div><div id="h2"></div><div id="d" tabindex="0">D</div>' +
            '<input id="date" type="date" aria-label="Date"><iframe id="f" title="F"></iframe>' +
            '<div role="dialog" aria-modal="TRUE" aria-label="M"><button id="m">M</button></div>' +
            '<dialog id="dlg"><button id="n">N</button></dialog>',
        );
        for (const id of ["h1", "h2"]) {
          document.getElementById(id)?.attachShadow({ mode: "open" }).append(Object.assign(document.createElement("button"), { id: "cta" }));
        }
      });
      const focusCta = (host: string) => s.page.evaluate((h) => document.getElementById(h)?.shadowRoot?.getElementById("cta")?.focus(), host);

      await s.page.focus("#outside");
      const outside = (await s.focusState()).id;
      await s.page.focus("#inside");
      const inside = (await s.focusState()).id;
      await s.page.focus("#outside");
      expect((await s.focusState()).id).toBe(outside);
      expect(inside).not.toBe(outside);

      await focusCta("h1");
      const cta1 = await s.focusState();
      await focusCta("h2");
      const cta2 = await s.focusState();
      expect(cta2.selector).toBe(cta1.selector);
      expect(cta2.id).not.toBe(cta1.id);

      await s.page.focus("#d");
      expect(await s.focusState()).toMatchObject({ tagName: "div", hasTabindexAttr: true, compound: false, inModal: false });
      await s.page.focus("#date");
      expect(await s.focusState()).toMatchObject({ tagName: "input", compound: true });
      await s.page.focus("#f");
      expect(await s.focusState()).toMatchObject({ tagName: "iframe", compound: true });
      await s.page.focus("#m");
      expect(await s.focusState()).toMatchObject({ selector: "#m", inModal: true });
      await s.page.evaluate(() => (document.getElementById("dlg") as HTMLDialogElement).showModal());
      expect(await s.focusState()).toMatchObject({ selector: "#n", inModal: true });
    });
  });

  it("focusState reports the document rect, pinned ancestors and the focus indicator", async () => {
    await withSession(opts(), async (s) => {
      await s.page.evaluate(() => {
        document.body.insertAdjacentHTML(
          "beforeend",
          "<style>.plain { outline: none; } #rule:focus { background: yellow; } #only-outline:focus { outline: none; }</style>" +
            '<div id="abs" tabindex="0" class="plain" style="position:absolute;left:30px;top:1500px;width:100px;height:20px">A</div>' +
            '<div style="position:sticky;top:0"><button id="stuck">S</button></div>' +
            '<div id="host" style="position:fixed;bottom:0"></div>' +
            '<button id="rule" class="plain">R</button><button id="only-outline" class="plain">O</button>' +
            '<button id="shadowed" class="plain" style="box-shadow:0 0 0 2px blue">B</button>' +
            '<div id="zero" tabindex="0" class="plain" style="width:0;height:0;overflow:hidden"></div>' +
            '<div aria-hidden="true"><button id="ghost" class="plain">G</button></div>',
        );
        document.getElementById("host")?.attachShadow({ mode: "open" }).append(Object.assign(document.createElement("button"), { id: "deep" }));
      });
      await s.captureFocusBaseline();
      const at = async (id: string) => {
        await s.page.focus(`#${id}`);
        return s.focusState();
      };

      expect(await at("abs")).toMatchObject({ rect: { x: 30, y: 1500, width: 100, height: 20 }, pinned: false, indicator: "none" });
      expect(await s.page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
      expect(await at("stuck")).toMatchObject({ pinned: true });
      await s.page.evaluate(() => document.getElementById("host")?.shadowRoot?.getElementById("deep")?.focus());
      expect(await s.focusState()).toMatchObject({ selector: "#deep", pinned: true });
      expect(await at("rule")).toMatchObject({ indicator: "visible" });
      expect(await at("only-outline")).toMatchObject({ indicator: "none" });
      // The same shadow at rest and on focus shows nothing new.
      expect(await at("shadowed")).toMatchObject({ indicator: "none" });
      expect(await at("zero")).toMatchObject({ rect: { width: 0, height: 0 }, indicator: "unknown" });
      expect((await at("ghost")).indicator).toBeUndefined();
    });
  });

  const onFocus = (add: string, remove: string) =>
    "<script>var t = document.getElementById('t');" +
    ` t.addEventListener('focus', function () { t.${add}; }); t.addEventListener('blur', function () { t.${remove}; });</script>`;
  const BTN = '<button id="t" class="btn">Go</button>';

  it.each<[string, string, "visible" | "none" | "unknown"]>([
    ["the UA focus ring", BTN, "visible"],
    [
      "a polyfill .focus-visible class",
      `<style>.btn { outline: none; } .btn.focus-visible { background: #ff0; }</style>${BTN}` +
        onFocus("classList.add('focus-visible')", "classList.remove('focus-visible')"),
      "visible",
    ],
    [
      "a [data-focus-visible-added] attribute",
      `<style>.btn { outline: none; } .btn[data-focus-visible-added] { background: #ff0; }</style>${BTN}` +
        onFocus("setAttribute('data-focus-visible-added', '')", "removeAttribute('data-focus-visible-added')"),
      "visible",
    ],
    [
      "a sibling label::before shadow",
      '<style>.custom { outline: none; } label::before { content: ""; } .custom:focus ~ label::before { box-shadow: 0 0 0 3px blue; }</style>' +
        '<input type="checkbox" id="t" class="custom"><label for="t">Agree</label>',
      "visible",
    ],
    ["native CSS nesting", `<style>.btn { outline: none; &:focus-visible { background: #ff0; } }</style>${BTN}`, "visible"],
    [
      "a ::after border",
      `<style>.btn { outline: none; } .btn::after { content: ""; } .btn:focus::after { border-bottom: 3px solid; }</style>${BTN}`,
      "visible",
    ],
    [
      "a parent :focus-within background",
      `<style>.btn { outline: none; } .wrap:focus-within { background: #ff0; }</style><div class="wrap">${BTN}</div>`,
      "visible",
    ],
    ["a selector list that keeps the colour", '<style>a, a:focus { color: inherit; outline: none; }</style><a id="t" href="#x">Link</a>', "none"],
    ["only a cursor change", `<style>button:focus { cursor: pointer; outline: none; }</style>${BTN}`, "none"],
    ["a transparent outline", `<style>button:focus { outline: 2px solid transparent; }</style>${BTN}`, "none"],
    [
      "a transparent zero shadow",
      `<style>button { outline: none; } button:focus { box-shadow: 0 0 0 0 rgba(0, 0, 0, 0); }</style>${BTN}`,
      "none",
    ],
    ["an unchanged resting card shadow", `<style>button { outline: none; box-shadow: 0 2px 4px #0003; }</style>${BTN}`, "none"],
    [
      "a visually hidden (sr-only) input",
      '<input id="t" aria-label="S" style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);outline:none">',
      "unknown",
    ],
    [
      "a delayed transition with no difference yet",
      `<style>button { outline: none; transition: background-color 0.5s 2s; } button:focus { background-color: red; }</style>${BTN}`,
      "unknown",
    ],
    ["a declared transition with no focus change", `<style>button { outline: none; transition: background-color 0.2s; }</style>${BTN}`, "none"],
    [
      "a Bootstrap .visually-hidden-focusable skip link",
      "<style>a { outline: none; } .visually-hidden-focusable:not(:focus):not(:focus-within) { position: absolute; width: 1px;" +
        " height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }</style>" +
        '<a id="t" class="visually-hidden-focusable" href="#main">Skip to main content</a>',
      "visible",
    ],
    [
      "a skip link moved from left:-9999px to left:0",
      '<style>a { outline: none; } .skip { position: absolute; top: 0; left: -9999px; } .skip:focus { left: 0; }</style><a id="t" class="skip" href="#main">Skip</a>',
      "visible",
    ],
    [
      "a skip link moved from top:-40px to top:0",
      '<style>a { outline: none; } .skip { position: absolute; left: 0; top: -40px; } .skip:focus { top: 0; }</style><a id="t" class="skip" href="#main">Skip</a>',
      "visible",
    ],
    [
      "a transparent toggle input with a sibling .slider shadow",
      "<style>.switch { position: relative; display: inline-block; width: 60px; height: 30px; }" +
        " .switch input { position: absolute; inset: 0; margin: 0; opacity: 0; outline: none; }" +
        " .slider { display: block; width: 60px; height: 30px; background: #ccc; } input:focus + .slider { box-shadow: 0 0 0 3px blue; }</style>" +
        '<label class="switch"><input id="t" type="checkbox" aria-label="Wifi"><span class="slider"></span></label>',
      "visible",
    ],
    [
      "a transparent toggle input with no indicator anywhere",
      "<style>.switch { position: relative; display: inline-block; width: 60px; height: 30px; }" +
        " .switch input { position: absolute; inset: 0; margin: 0; opacity: 0; outline: none; }" +
        " .slider { display: block; width: 60px; height: 30px; background: #ccc; }</style>" +
        '<label class="switch"><input id="t" type="checkbox" aria-label="Wifi"><span class="slider"></span></label>',
      "unknown",
    ],
    ["a scale on focus", `<style>button { outline: none; } button:focus { scale: 1.1; }</style>${BTN}`, "visible"],
    [
      "a background-size underline without a transition",
      "<style>a { outline: none; background-image: linear-gradient(currentColor, currentColor); background-repeat: no-repeat;" +
        ' background-position: 0 100%; background-size: 0 2px; } a:focus { background-size: 100% 2px; }</style><a id="t" href="#x">Link</a>',
      "visible",
    ],
    [
      "a parent ::after underline from :focus-within",
      '<style>.btn { outline: none; } .root::after { content: ""; display: block; } .root:focus-within::after { border-bottom: 2px solid; }</style>' +
        `<div class="root">${BTN}</div>`,
      "visible",
    ],
    [
      "a descendant underline",
      "<style>.card { outline: none; } .card:focus .title { text-decoration: underline; }</style>" +
        '<div id="t" class="card" tabindex="0"><h3 class="title">Title</h3><p>Body</p></div>',
      "visible",
    ],
  ])("focus indicator for %s", async (_, html, expected) => {
    await withSession(opts(), async (s) => {
      await s.page.setContent(`<!doctype html><html lang="en"><body>${html}</body></html>`);
      await s.captureFocusBaseline();
      await s.page.keyboard.press("Tab");
      expect(await s.focusState()).toMatchObject({ selector: "#t", indicator: expected });
    });
  });

  it("an element added after captureFocusBaseline has an unknown focus indicator", async () => {
    await withSession(opts(), async (s) => {
      await s.page.setContent('<!doctype html><html lang="en"><body><div id="slot"></div></body></html>');
      await s.captureFocusBaseline();
      await s.page.evaluate(() => document.getElementById("slot")?.insertAdjacentHTML("beforeend", '<button id="t">Late</button>'));
      await s.page.keyboard.press("Tab");
      expect(await s.focusState()).toMatchObject({ selector: "#t", indicator: "unknown" });
    });
  });

  it("no difference while the pointer hovers the element is an unknown focus indicator", async () => {
    await withSession(opts(), async (s) => {
      await s.page.setContent(
        `<!doctype html><html lang="en"><body><style>button:hover, button:focus { background: yellow; outline: none; }</style>${BTN}</body></html>`,
      );
      await s.page.hover("#t");
      await s.captureFocusBaseline();
      await s.page.keyboard.press("Tab");
      expect(await s.focusState()).toMatchObject({ selector: "#t", indicator: "unknown" });
    });
  });

  it("a pointer resting over an ancestor wrapper does not hide a missing focus indicator", async () => {
    await withSession(opts(), async (s) => {
      await s.page.setContent(
        `<!doctype html><html lang="en"><body><style>button { outline: none; }</style><main id="m" style="padding:40px">${BTN}</main></body></html>`,
      );
      await s.page.mouse.move(20, 20);
      expect(await s.page.evaluate(() => document.getElementById("m")?.matches(":hover"))).toBe(true);
      await s.captureFocusBaseline();
      await s.page.keyboard.press("Tab");
      expect(await s.focusState()).toMatchObject({ selector: "#t", indicator: "none" });
    });
  });

  it("a pointer that moved onto an ancestor :hover style after the baseline is an unknown focus indicator", async () => {
    await withSession(opts(), async (s) => {
      await s.page.setContent(
        '<!doctype html><html lang="en"><body><style>button { outline: none; } .card:hover { box-shadow: 0 0 0 3px red; }</style>' +
          `<div id="card" class="card" style="margin-top:200px;padding:40px">${BTN}</div></body></html>`,
      );
      await s.page.mouse.move(600, 20);
      expect(await s.page.evaluate(() => document.getElementById("card")?.matches(":hover"))).toBe(false);
      await s.captureFocusBaseline();
      await s.page.mouse.move(20, 230);
      expect(await s.page.evaluate(() => document.getElementById("card")?.matches(":hover"))).toBe(true);
      await s.page.keyboard.press("Tab");
      expect(await s.focusState()).toMatchObject({ selector: "#t", indicator: "unknown" });
    });
  });

  it("a button inside a Storybook pseudo-states focus card is an unknown focus indicator, not none", async () => {
    await withSession(opts(), async (s) => {
      await s.page.setContent(
        '<!doctype html><html lang="en"><body><style>.pseudo-focus-visible-all button { outline: none; box-shadow: 0 0 0 2px #000; }</style>' +
          `<div class="stateCard pseudo-focus-visible-all">${BTN}</div></body></html>`,
      );
      await s.captureFocusBaseline();
      await s.page.keyboard.press("Tab");
      expect(await s.focusState()).toMatchObject({ selector: "#t", indicator: "unknown" });
    });
  });

  it("a block inserted above the element after captureFocusBaseline does not read as a focus indicator", async () => {
    await withSession(opts(), async (s) => {
      await s.page.setContent(
        `<!doctype html><html lang="en"><body><style>button { outline: none; }</style><div id="wrap">${BTN}</div></body></html>`,
      );
      await s.captureFocusBaseline();
      await s.page.evaluate(() => document.getElementById("wrap")?.insertAdjacentHTML("beforebegin", '<div style="height:300px"></div>'));
      await s.page.keyboard.press("Tab");
      expect(await s.focusState()).toMatchObject({ selector: "#t", indicator: "none" });
    });
  });

  it("an element in an overflow box scrolled after captureFocusBaseline does not read as a focus indicator", async () => {
    await withSession(opts(), async (s) => {
      await s.page.setContent(
        '<!doctype html><html lang="en"><body><style>button { outline: none; }</style>' +
          `<div id="box" style="height:100px;overflow:auto"><div style="height:400px"></div>${BTN}</div></body></html>`,
      );
      await s.captureFocusBaseline();
      await s.page.evaluate(() => {
        const box = document.getElementById("box");
        if (box) box.scrollTop = 200;
      });
      await s.page.keyboard.press("Tab");
      expect(await s.page.evaluate(() => document.getElementById("box")?.scrollTop)).toBeGreaterThan(0);
      expect(await s.focusState()).toMatchObject({ selector: "#t", indicator: "none" });
    });
  });

  it("captureFocusBaseline after enterScope records a direct child of body despite the focused sentinel", async () => {
    await withSession(opts(), async (s) => {
      await s.page.setContent(`<!doctype html><html lang="en"><body>${BTN}</body></html>`);
      await s.enterScope();
      await s.captureFocusBaseline();
      await s.page.keyboard.press("Tab");
      expect(await s.focusState()).toMatchObject({ selector: "#t", indicator: "visible" });
    });
  });

  it("an element moved to a new parent after captureFocusBaseline has an unknown focus indicator", async () => {
    await withSession(opts(), async (s) => {
      await s.page.setContent(`<!doctype html><html lang="en"><body><div id="a">${BTN}</div><div id="b"></div></body></html>`);
      await s.captureFocusBaseline();
      await s.page.evaluate(() => {
        const t = document.getElementById("t");
        if (t) document.getElementById("b")?.append(t);
      });
      await s.page.focus("#t");
      expect(await s.focusState()).toMatchObject({ selector: "#t", indicator: "unknown" });
    });
  });

  it("captureFocusBaseline records at most 3000 elements", async () => {
    await withSession(opts(), async (s) => {
      const buttons = Array.from({ length: 3005 }, (_, i) => `<button id="b${i}">B</button>`).join("");
      await s.page.setContent(`<!doctype html><html lang="en"><body>${buttons}</body></html>`);
      await s.captureFocusBaseline();
      await s.page.focus("#b2999");
      expect((await s.focusState()).indicator).toMatch(/^(visible|none)$/);
      await s.page.focus("#b3000");
      expect((await s.focusState()).indicator).toBe("unknown");
    });
  });

  it("focusState(prevId) re-measures the earlier stop, and omits prevRect once it is gone", async () => {
    await withSession(opts(), async (s) => {
      await s.page.setContent(
        '<!doctype html><html lang="en"><body style="margin:0"><div id="gap" style="height:0"></div>' +
          '<button id="a" style="display:block;height:20px">A</button><button id="b" style="display:block">B</button></body></html>',
      );
      await s.page.focus("#a");
      const a = await s.focusState();
      expect(a.rect).toMatchObject({ y: 0, height: 20 });
      await s.page.evaluate(() => document.getElementById("gap")?.setAttribute("style", "height:300px"));
      await s.page.focus("#b");
      expect((await s.focusState(a.id)).prevRect).toMatchObject({ y: 300, height: 20 });
      expect((await s.focusState()).prevRect).toBeUndefined();
      await s.page.evaluate(() => document.getElementById("a")?.remove());
      expect((await s.focusState(a.id)).prevRect).toBeUndefined();
    });
  });

  it("focusStop focuses the element of an earlier FocusState id, and is false for an unknown or removed one", async () => {
    await withSession(opts(), async (s) => {
      await s.page.setContent('<!doctype html><html lang="en"><body><button id="a">A</button><button id="b">B</button></body></html>');
      await s.page.focus("#a");
      const { id } = await s.focusState();
      await s.page.focus("#b");
      expect(await s.focusStop(id ?? -1)).toBe(true);
      expect((await s.focusState()).selector).toBe("#a");
      expect(await s.focusStop(-1)).toBe(false);
      await s.page.evaluate(() => document.getElementById("a")?.remove());
      expect(await s.focusStop(id ?? -1)).toBe(false);
    });
  });

  it("focusState reports focus removed on arrival as lost, once, and ignores synthetic focus events", async () => {
    await withSession(opts(), async (s) => {
      const html =
        '<!doctype html><html lang="en"><body><a id="a" href="#a">A</a><a id="gone" href="#g" onfocus="blur()">Gone</a>' +
        '<button id="fake">Fake</button><a id="removed" href="#r" onfocus="this.remove()">Removed</a></body></html>';
      await s.page.goto(`data:text/html,${encodeURIComponent(html)}`);
      await s.page.focus("#a");
      await s.focusState();
      await s.page.keyboard.press("Tab");
      const lost = await s.focusState();
      expect(lost).toMatchObject({ selector: "#gone", lost: true, atStart: false });
      expect(lost.indicator).toBeUndefined();
      // Consumed: a second read without a new focus is the page start.
      expect((await s.focusState()).atStart).toBe(true);
      // A script-dispatched focus event is not real focus.
      await s.page.evaluate(() => document.getElementById("fake")?.dispatchEvent(new FocusEvent("focus")));
      expect((await s.focusState()).atStart).toBe(true);
      // An element removed on focus is gone, not lost.
      await s.page.evaluate(() => document.getElementById("removed")?.focus());
      expect((await s.focusState()).atStart).toBe(true);
    });
  });
});

describe("withSession window activation", () => {
  const headed = (overrides: Partial<SessionOptions> = {}) => opts({ headless: false, ...overrides });
  const currentTitle = () => browsers[0]!.contexts()[0]!.pages()[0]!.title();

  it("activates the browser under a temporary marker title before starting the driver, then restores the title", async () => {
    const seen: string[] = [];
    mocks.activate.mockImplementation(async (title) => {
      log.push("activate");
      seen.push(title, await currentTitle());
      return "activated";
    });
    const title = await withSession(headed({ scope: "#tile" }), async (s) => s.page.title());
    expect(log).toEqual(["activate", "start", "focusWebContent", "stop", "browserClosed"]);
    expect(seen[0]).toMatch(/^Bell Tester [a-z]+ [a-z]+ [a-z]+$/);
    expect(seen[1]).toBe(seen[0]);
    expect(title).toBe("Tile");
  });

  it("retries not-found after 300/600/900ms with the same marker, then proceeds", async () => {
    mocks.activate.mockResolvedValue("not-found");
    const started = Date.now();
    const title = await withSession(headed(), async (s) => s.page.title());
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_750);
    expect(mocks.activate).toHaveBeenCalledTimes(4);
    expect(new Set(mocks.activate.mock.calls.map(([marker]) => marker)).size).toBe(1);
    expect(log).toEqual(["start", "focusWebContent", "stop", "browserClosed"]);
    expect(title).toBe("Tile");
  }, 15_000);

  it("stops retrying once the window is found", async () => {
    mocks.activate.mockResolvedValueOnce("not-found").mockResolvedValueOnce("not-found").mockResolvedValue("activated");
    await withSession(headed(), async () => undefined);
    expect(mocks.activate).toHaveBeenCalledTimes(3);
  });

  it.each<ActivateResult>(["failed", "multiple"])("proceeds without retrying when activation returns %s", async (result) => {
    mocks.activate.mockResolvedValue(result);
    const title = await withSession(headed(), async (s) => s.page.title());
    expect(mocks.activate).toHaveBeenCalledTimes(1);
    expect(log).toEqual(["start", "focusWebContent", "stop", "browserClosed"]);
    expect(title).toBe("Tile");
  });

  it("fails clearly without retrying or starting the driver when a shell flyout keeps the foreground, after restoring the title", async () => {
    let titleAtClose: string | undefined;
    mocks.activate.mockImplementation(async () => {
      const browser = browsers[0]!;
      const page = browser.contexts()[0]!.pages()[0]!;
      const close = browser.close.bind(browser);
      vi.spyOn(browser, "close").mockImplementation(async (options) => {
        titleAtClose = await page.title();
        return close(options);
      });
      return "shell-flyout";
    });
    const error = await withSession(headed(), async () => "ok").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      "withSession: Windows Search, Start or another system panel is open and keeps the browser from coming to the front. Close it and try again.",
    );
    expect(mocks.activate).toHaveBeenCalledTimes(1);
    expect(log).toEqual(["browserClosed"]);
    expect(titleAtClose).toBe("Tile");
    expect(String(error)).not.toContain(mocks.activate.mock.calls[0]![0]);
  });

  it("is skipped on non-Windows platforms", async () => {
    mocks.platform.mockReturnValue("linux");
    await withSession(headed(), async () => undefined);
    expect(mocks.activate).not.toHaveBeenCalled();
    expect(log).toEqual(["start", "focusWebContent", "stop", "browserClosed"]);
  });

  it("is skipped for headless sessions", async () => {
    await withSession(opts(), async () => undefined);
    expect(mocks.activate).not.toHaveBeenCalled();
  });

  it("continues the session and restores the original title when the marker title wait fails", async () => {
    const title = await withSession(headed({ url: `${base}/title-trap` }), async (s) => s.page.title());
    expect(mocks.activate).not.toHaveBeenCalled();
    expect(log).toEqual(["start", "focusWebContent", "stop", "browserClosed"]);
    expect(title).toBe("Trap");
  });

  it("fails the session without leaking the marker when the title cannot be restored", async () => {
    mocks.activate.mockImplementation(async () => {
      // Breaks the title restore inside withMarkerTitle.
      await browsers[0]!.contexts()[0]!.pages()[0]!.evaluate(breakTitleRestore);
      return "activated";
    });
    const error = await withSession(headed(), async () => "ok").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("withSession: could not restore the page title after window activation.");
    expect(String(error)).not.toContain(mocks.activate.mock.calls[0]![0]);
    expect(log).toEqual(["browserClosed"]);
  });

  it("fails the session without leaking the marker when the marker title wait and the restore both fail", async () => {
    const error = await withSession(headed({ url: `${base}/title-trap-no-restore` }), async () => "ok").catch(
      (e: unknown) => e,
    );
    expect(mocks.activate).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(AggregateError);
    expect((error as Error).message).toBe("withSession: could not restore the page title after window activation.");
    expect(String(error)).not.toContain("Bell Tester");
    expect(log).toEqual(["browserClosed"]);
  });

  describe("debug output", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("with BELL_A11Y_DEBUG_FOCUS=1 prints the result and attempts but never the marker title", async () => {
      vi.stubEnv("BELL_A11Y_DEBUG_FOCUS", "1");
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      mocks.activate.mockResolvedValueOnce("not-found").mockResolvedValue("activated");
      await withSession(headed(), async () => undefined);
      const lines = error.mock.calls.map((args) => args.join(" "));
      expect(lines).toEqual(["withSession activateBrowserWindow result=activated attempts=2"]);
      const marker = mocks.activate.mock.calls[0]![0];
      expect(lines.join("\n")).not.toContain(marker);
    });

    it("with BELL_A11Y_DEBUG_FOCUS=1 reports result=error when the marker title wait fails, without the marker", async () => {
      vi.stubEnv("BELL_A11Y_DEBUG_FOCUS", "1");
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      await withSession(headed({ url: `${base}/title-trap` }), async () => undefined);
      const lines = error.mock.calls.map((args) => args.join(" "));
      expect(lines).toEqual(["withSession activateBrowserWindow result=error attempts=0"]);
      expect(lines.join("\n")).not.toContain("Bell Tester");
    });

    it("with BELL_A11Y_DEBUG_FOCUS=1 reports result=error before failing on an unrestored title, without the marker", async () => {
      vi.stubEnv("BELL_A11Y_DEBUG_FOCUS", "1");
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      mocks.activate.mockImplementation(async () => {
        await browsers[0]!.contexts()[0]!.pages()[0]!.evaluate(breakTitleRestore);
        return "activated";
      });
      await expect(withSession(headed(), async () => undefined)).rejects.toThrow(/could not restore the page title/);
      const lines = error.mock.calls.map((args) => args.join(" "));
      expect(lines).toEqual(["withSession activateBrowserWindow result=error attempts=1"]);
      expect(lines.join("\n")).not.toContain(mocks.activate.mock.calls[0]![0]);
    });

    it("with BELL_A11Y_DEBUG_FOCUS=1 reports result=shell-flyout before failing on an open system panel", async () => {
      vi.stubEnv("BELL_A11Y_DEBUG_FOCUS", "1");
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      mocks.activate.mockResolvedValue("shell-flyout");
      await expect(withSession(headed(), async () => undefined)).rejects.toThrow(/system panel is open/);
      const lines = error.mock.calls.map((args) => args.join(" "));
      expect(lines).toEqual(["withSession activateBrowserWindow result=shell-flyout attempts=1"]);
      expect(lines.join("\n")).not.toContain(mocks.activate.mock.calls[0]![0]);
    });

    it("prints nothing when BELL_A11Y_DEBUG_FOCUS is unset", async () => {
      vi.stubEnv("BELL_A11Y_DEBUG_FOCUS", undefined);
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      await withSession(headed(), async () => undefined);
      expect(mocks.activate).toHaveBeenCalledTimes(1);
      expect(error).not.toHaveBeenCalled();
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

describe("emergencyStop", () => {
  it("stops the active session's driver and closes its browser", async () => {
    await withSession(opts(), async () => {
      await emergencyStop();
      expect(log).toEqual(["start", "focusWebContent", "stop", "browserClosed"]);
      expect(browsers[0]?.isConnected()).toBe(false);
    });
  });

  it("does nothing when no session is active", async () => {
    await emergencyStop();
    expect(log).toEqual([]);
    await withSession(opts(), async () => undefined);
    log.length = 0;
    await emergencyStop();
    expect(log).toEqual([]);
  });
});
