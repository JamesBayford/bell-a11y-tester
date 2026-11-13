import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withSession } from "../runner/session.js";
import { startFixtureServer, type FixtureServer } from "../testing/fixtureServer.js";
import { WidgetDriver } from "../testing/widgetDriver.js";
import type { CheckResult } from "../types.js";
import { runWidgetsCheck } from "./widgets.js";

const FIXTURES = fileURLToPath(new URL("../../test-fixtures/", import.meta.url));

let server: FixtureServer;
beforeAll(async () => {
  server = await startFixtureServer(FIXTURES);
});
afterAll(async () => {
  await server.close();
});
beforeEach(() => {
  server.requests.length = 0;
});

interface Run {
  result: CheckResult;
  driver: WidgetDriver;
  /** Items or options activated, and Enter/Space pressed on an item or option, as counted by the page (0 when it has no hooks). */
  activated: number;
  forbiddenKeys: number;
  restored: boolean;
}

async function run(name: string, opts: { scope?: string; driver?: WidgetDriver } = {}): Promise<Run> {
  const driver = opts.driver ?? new WidgetDriver();
  return withSession({ url: server.url(name), driver, headless: true, ...(opts.scope !== undefined && { scope: opts.scope }) }, async (s) => {
    const original = await s.page.content();
    const result = await runWidgetsCheck(s);
    const counts = await s.page.evaluate(() => [Number(sessionStorage.getItem("activated") ?? 0), Number(sessionStorage.getItem("forbidden-keys") ?? 0)]);
    return { result, driver, activated: counts[0] ?? -1, forbiddenKeys: counts[1] ?? -1, restored: (await s.page.content()) === original };
  });
}

function menusPage(name: string, body: string): void {
  server.pages.set(name, `<!doctype html><html lang="en"><head><title>Menus</title></head><body><main>${body}</main></body></html>`);
}

const bySelector = (result: CheckResult) =>
  result.issues.map((i) => [i.ruleId, i.element?.selector]).sort((a, b) => String(a).localeCompare(String(b)));
const actions = (result: CheckResult) => result.transcript.map((s) => s.action);
const judged = (result: CheckResult) => result.transcript.filter((s) => s.result !== "info").map((s) => [s.action, s.result]);
const message = (result: CheckResult, ruleId: string, selector: string) =>
  result.issues.find((i) => i.ruleId === ruleId && i.element?.selector === selector)?.message;
const ITEM_ROLES = /^(?:menuitem|menuitemcheckbox|menuitemradio|option)$/;
// No Enter or Space while a menu item or option had focus or was the active descendant.
const unsafePresses = (driver: WidgetDriver) =>
  driver.pressLog.filter((p) => (p.key === "Enter" || p.key === "Space") && (ITEM_ROLES.test(p.role) || ITEM_ROLES.test(p.activeRole)));

// Same test hooks as the fixtures, kept across reloads: item/option activations and Enter/Space on an item or option.
const HOOKS_SCRIPT =
  "<script>(function () { var bump = function (k) { sessionStorage.setItem(k, String(Number(sessionStorage.getItem(k) || 0) + 1)); };" +
  " var isItem = function (el) { return el !== null && /^(?:menuitem|menuitemcheckbox|menuitemradio|option)$/.test(el.getAttribute('role') || ''); };" +
  " document.addEventListener('keydown', function (e) { if (e.key !== 'Enter' && e.key !== ' ') return;" +
  " var t = e.target instanceof Element ? e.target : null; var d = t === null ? null : document.getElementById(t.getAttribute('aria-activedescendant') || '');" +
  " if (isItem(t) || isItem(d)) bump('forbidden-keys'); }, true);" +
  " document.addEventListener('click', function (e) { var item = e.target instanceof Element ? e.target.closest('[role^=\"menuitem\"], [role=\"option\"]') : null;" +
  " if (item !== null) bump('activated'); }, true); })();</script>";

// Wires every button whose aria-controls is a role=menu: click or Down Arrow opens and focuses the first item; Down Arrow moves; Escape closes.
const MENU_SCRIPT =
  HOOKS_SCRIPT +
  "<script>document.querySelectorAll('button[aria-controls]').forEach(function (b) {" +
  " var m = document.getElementById(b.getAttribute('aria-controls')); if (!m || m.getAttribute('role') !== 'menu') return;" +
  " var items = function () { return Array.prototype.slice.call(m.querySelectorAll('[role=menuitem]')); };" +
  " var open = function () { m.hidden = false; b.setAttribute('aria-expanded', 'true'); items()[0].focus(); };" +
  " var close = function () { m.hidden = true; b.setAttribute('aria-expanded', 'false'); b.focus(); };" +
  " b.addEventListener('click', function () { if (m.hidden) open(); else close(); });" +
  " b.addEventListener('keydown', function (e) { if (e.key === 'ArrowDown') { e.preventDefault(); open(); } });" +
  " m.addEventListener('keydown', function (e) { var l = items(), i = l.indexOf(document.activeElement);" +
  " if (e.key === 'ArrowDown') { e.preventDefault(); l[(i + 1) % l.length].focus(); }" +
  " if (e.key === 'Escape') { e.preventDefault(); close(); } });" +
  "});</script>";

// Wires every role=combobox with aria-controls: Down Arrow opens and moves aria-activedescendant through the options; Escape closes.
const COMBO_SCRIPT =
  "<script>document.querySelectorAll('[role=combobox][aria-controls]').forEach(function (c) {" +
  " var l = document.getElementById(c.getAttribute('aria-controls')), i = -1;" +
  " c.addEventListener('keydown', function (e) { var o = l.querySelectorAll('[role=option]');" +
  " if (e.key === 'ArrowDown' && o.length > 0) { e.preventDefault(); l.hidden = false; c.setAttribute('aria-expanded', 'true'); i = (i + 1) % o.length; c.setAttribute('aria-activedescendant', o[i].id); }" +
  " if (e.key === 'Escape') { l.hidden = true; c.setAttribute('aria-expanded', 'false'); c.removeAttribute('aria-activedescendant'); i = -1; } });" +
  "});</script>";

const menuButton = (id: string, label: string, extra = "") =>
  `<button id="${id}" type="button" aria-haspopup="menu" aria-expanded="false" aria-controls="${id}-menu"${extra}>${label}</button>` +
  `<div id="${id}-menu" role="menu" aria-label="${label}" hidden><button type="button" role="menuitem" tabindex="-1">One</button>` +
  '<button type="button" role="menuitem" tabindex="-1">Two</button></div>';
const combo = (id: string, label: string) =>
  `<input id="${id}" role="combobox" aria-label="${label}" aria-expanded="false" aria-controls="${id}-list">` +
  `<ul id="${id}-list" role="listbox" aria-label="${label} options" hidden><li id="${id}-1" role="option">First ${label}</li></ul>`;

describe("runWidgetsCheck: menus and comboboxes", { timeout: 90_000 }, () => {
  it("good page: menu button and both comboboxes pass, nothing is activated", async () => {
    const { result, driver, activated, forbiddenKeys, restored } = await run("menus-good.html");
    expect(result.status).toBe("completed");
    expect(result.issues).toEqual([]);
    expect(judged(result)).toEqual([
      ['Keyboard Enter on "Account actions"', "pass"],
      ['Keyboard ArrowDown in menu "Account actions"', "pass"],
      ['Option "Halifax" highlighted in "City"', "pass"],
      ['Option "Basic" highlighted in "Plan"', "pass"],
    ]);
    expect(actions(result)).toContain('Enter on "Account actions"');
    expect(actions(result)).toContain('Menu item "Edit settings" highlighted');
    expect(actions(result)).toContain("Keyboard Escape: the menu closed and focus returned to the button");
    // NVDA: menu Tab, Enter, Escape; each combobox Tab, ArrowDown, Escape.
    expect(driver.presses).toEqual(["Tab", "Enter", "Escape", "Tab", "ArrowDown", "Escape", "Tab", "ArrowDown", "Escape"]);
    expect(unsafePresses(driver)).toEqual([]);
    expect(activated).toBe(0);
    expect(forbiddenKeys).toBe(0);
    expect(restored).toBe(true);
  });

  it("bad page: the exact rule ids per element, nothing is activated", async () => {
    const { result, driver, activated, forbiddenKeys, restored } = await run("menus-bad.html");
    expect(result.status).toBe("completed");
    expect(bySelector(result)).toEqual([
      ["combobox-option-not-announced", "#dest"],
      ["menu-not-keyboard-operable", "#share"],
      ["menu-not-keyboard-operable", "#sort"],
    ]);
    expect(message(result, "menu-not-keyboard-operable", "#share")).toBe('Menu button "Share" did not open with Enter, Space or Down Arrow.');
    expect(message(result, "menu-not-keyboard-operable", "#sort")).toBe('Menu "Sort by" opened, but its items cannot be reached with the keyboard.');
    expect(message(result, "combobox-option-not-announced", "#dest")).toBe(
      'Combobox "Destination" highlighted "Calgary", but NVDA did not announce it.',
    );
    expect(result.issues.find((i) => i.ruleId === "combobox-option-not-announced")).toMatchObject({
      outcome: "fail",
      actual: "the option has no accessible name",
    });
    expect(result.issues.find((i) => i.element?.selector === "#share")).toMatchObject({ outcome: "fail", wcag: ["2.1.1"] });
    expect(actions(result)).toContain("Menu did not open with NVDA Enter");
    expect(actions(result)).toContain("Menu stayed open; page reloaded");
    expect(actions(result)).toContain("Keyboard Escape: the menu stayed open");
    // CSS-only highlight: no active option can be found, so info only.
    expect(result.transcript).toContainEqual(
      expect.objectContaining({ action: "Down Arrow did not highlight an option", element: expect.objectContaining({ selector: "#store" }) }),
    );
    for (const issue of result.issues) expect(issue.transcriptRefs.length).toBeGreaterThan(0);
    expect(new Set(result.issues.map((i) => i.fingerprint)).size).toBe(result.issues.length);
    expect(unsafePresses(driver)).toEqual([]);
    expect(activated).toBe(0);
    expect(forbiddenKeys).toBe(0);
    expect(restored).toBe(true);
  });

  it("NVDA keeps Down Arrow but the page handles it: info only; in focus mode it reaches the page and is judged", async () => {
    const swallow = new Set(["ArrowDown", "Alt+ArrowDown"]);
    const browse = await run("menus-good.html", { scope: "#city", driver: new WidgetDriver({ swallow }) });
    expect(browse.result.issues).toEqual([]);
    expect(judged(browse.result)).toEqual([]);
    expect(actions(browse.result)).toContain("Down Arrow did not reach the page through NVDA");
    expect(browse.driver.presses).toEqual(["Tab", "ArrowDown", "Escape"]);

    const focusMode = await run("menus-good.html", { scope: "#city", driver: new WidgetDriver({ swallow, focusModeRoles: new Set(["combobox"]) }) });
    expect(focusMode.result.issues).toEqual([]);
    expect(judged(focusMode.result)).toEqual([['Option "Halifax" highlighted in "City"', "pass"]]);
    expect(actions(focusMode.result)).not.toContain("Down Arrow did not reach the page through NVDA");
  });

  it("option highlighted but NVDA says something else: combobox-option-not-announced", async () => {
    const driver = new WidgetDriver({ speech: (key) => (key === "ArrowDown" ? ["City, combo box, expanded"] : undefined) });
    const { result } = await run("menus-good.html", { scope: "#city", driver });
    expect(bySelector(result)).toEqual([["combobox-option-not-announced", "#city"]]);
    expect(result.issues[0]).toMatchObject({
      message: 'Combobox "City" highlighted "Halifax", but NVDA did not announce it.',
      actual: 'NVDA said "City, combo box, expanded"',
      stepsToReproduce: ["Open the page in Chrome with NVDA running", 'Tab to "City"', "Press ArrowDown", 'NVDA does not say "Halifax"'],
    });
  });

  it("option spoken only after the press returned (aria-activedescendant): heard by listen, no issue, shown in the transcript", async () => {
    const driver = new WidgetDriver({
      speech: (key) => (key === "ArrowDown" ? ["City, combo box, expanded"] : undefined),
      late: (key) => (key === "ArrowDown" ? ["Halifax, option"] : undefined),
    });
    const { result } = await run("menus-good.html", { scope: "#city", driver });
    expect(result.issues).toEqual([]);
    expect(judged(result)).toEqual([['Option "Halifax" highlighted in "City"', "pass"]]);
    expect(result.transcript.find((s) => s.action === 'Option "Halifax" highlighted in "City"')?.spoken).toBe(
      "City, combo box, expanded | Halifax, option",
    );
    expect(driver.listens).toBe(1);
  });

  it("late speech without the option still raises combobox-option-not-announced", async () => {
    const driver = new WidgetDriver({
      speech: (key) => (key === "ArrowDown" ? ["City, combo box, expanded"] : undefined),
      late: (key) => (key === "ArrowDown" ? ["1 of 4"] : undefined),
    });
    const { result } = await run("menus-good.html", { scope: "#city", driver });
    expect(bySelector(result)).toEqual([["combobox-option-not-announced", "#city"]]);
    expect(result.issues[0]).toMatchObject({ actual: 'NVDA said "City, combo box, expanded | 1 of 4"' });
    expect(driver.listens).toBe(1);
  });

  it.each([
    { late: ["expanded"], issues: [] },
    { late: ["Language"], issues: [["widget-expanded-not-announced", "#lang"]] },
  ])("listbox button: 'expanded' missing after Enter, late speech $late", async ({ late, issues }) => {
    const driver = new WidgetDriver({
      speech: (key) => (key === "Enter" ? ["Language, button"] : undefined),
      late: (key) => (key === "Enter" ? late : undefined),
    });
    const { result } = await run("widgets-toggles.html", { scope: "#good", driver });
    expect(bySelector(result)).toEqual(issues);
    expect(driver.listens).toBe(1);
  });

  it.each([
    { late: ["French, option"], issues: [] },
    { late: ["1 of 2"], issues: [["combobox-option-not-announced", "#lang"]] },
  ])("listbox button: option missing after Down Arrow, late speech $late", async ({ late, issues }) => {
    // Only the listbox's Down Arrow lands on an option; the radio group's does not.
    const inList = (key: string, simulated: string) => key === "ArrowDown" && /\boption\b/.test(simulated);
    const driver = new WidgetDriver({
      speech: (key, simulated) => (inList(key, simulated) ? [] : undefined),
      late: (key, simulated) => (inList(key, simulated) ? late : undefined),
    });
    const { result } = await run("widgets-toggles.html", { scope: "#good", driver });
    expect(bySelector(result)).toEqual(issues);
    expect(driver.listens).toBe(1);
  });

  it("options only after typing: info, no issue, no Enter and no typing", async () => {
    menusPage(
      "typing.html",
      '<input id="q" role="combobox" aria-label="Search products" aria-expanded="false" aria-controls="q-list"><ul id="q-list" role="listbox" aria-label="Suggestions" hidden></ul>' +
        COMBO_SCRIPT,
    );
    const { result, driver } = await run("typing.html");
    expect(result.issues).toEqual([]);
    expect(actions(result)).toEqual([
      'Tab to combobox "Search products"',
      'ArrowDown on "Search products"',
      'Alt+ArrowDown on "Search products"',
      "No options appeared without typing",
    ]);
    expect(driver.presses).toEqual(["Tab", "ArrowDown", "Alt+ArrowDown"]);
  });

  it("caps at 5 menus and 5 comboboxes; side-effect menu names are skipped", async () => {
    const range = Array.from({ length: 6 }, (_, k) => k + 1);
    menusPage(
      "many.html",
      range.map((n) => menuButton(`m${n}`, `Delete list ${n}`)).join("") + range.map((n) => combo(`c${n}`, `Combo ${n}`)).join("") + COMBO_SCRIPT,
    );
    const { result } = await run("many.html", { driver: new WidgetDriver({ exitFocusModeSendsEscape: true }) });
    expect(actions(result).slice(0, 2)).toEqual(["Checked the first 5 of 6 menus", "Checked the first 5 of 6 comboboxes"]);
    expect(actions(result).filter((a) => a === "Skipped: name suggests a side effect")).toHaveLength(5);
    expect(judged(result)).toEqual(range.slice(0, 5).map((n) => [`Option "First Combo ${n}" highlighted in "Combo ${n}"`, "pass"]));
    expect(result.issues).toEqual([]);
  });

  it("respects the scope", async () => {
    const { result, driver } = await run("menus-bad.html", { scope: "#sort" });
    expect(bySelector(result)).toEqual([["menu-not-keyboard-operable", "#sort"]]);
    expect(actions(result).some((a) => a.includes("Share") || a.includes("Destination"))).toBe(false);
    expect(driver.presses).toEqual(["Tab", "Enter", "Escape"]);
  });

  it("a button whose aria-controls is a role=menu is probed as a menu, not as a disclosure", async () => {
    menusPage(
      "controls-menu.html",
      '<button id="more" type="button" aria-expanded="false" aria-controls="more-menu">More</button>' +
        '<div id="more-menu" role="menu" aria-label="More" hidden><button type="button" role="menuitem" tabindex="-1">Help</button>' +
        '<button type="button" role="menuitem" tabindex="-1">About</button></div>' +
        MENU_SCRIPT,
    );
    const { result, activated, forbiddenKeys } = await run("controls-menu.html");
    expect(result.issues).toEqual([]);
    expect(actions(result).some((a) => a.endsWith("(restore)"))).toBe(false);
    expect(judged(result)).toEqual([
      ['Keyboard Enter on "More"', "pass"],
      ['Keyboard ArrowDown in menu "More"', "pass"],
    ]);
    expect(activated).toBe(0);
    expect(forbiddenKeys).toBe(0);
  });

  it('aria-haspopup="true": probed as a listbox button when aria-controls is a listbox, as a menu when it is a menu, never twice', async () => {
    menusPage(
      "haspopup-true.html",
      '<button id="acct" type="button" aria-haspopup="true" aria-expanded="false" aria-controls="acct-menu">Account</button>' +
        '<div id="acct-menu" role="menu" aria-label="Account" hidden><button type="button" role="menuitem" tabindex="-1">Profile</button>' +
        '<button type="button" role="menuitem" tabindex="-1">Billing</button></div>' +
        '<button id="lang" type="button" aria-haspopup="true" aria-expanded="false" aria-controls="lang-list" aria-label="Language">English</button>' +
        '<ul id="lang-list" role="listbox" tabindex="-1" aria-label="Languages" hidden>' +
        '<li id="lang-en" role="option" aria-selected="true">English</li><li id="lang-fr" role="option" aria-selected="false">French</li></ul>' +
        "<script>(function () { var b = document.getElementById('lang'), l = document.getElementById('lang-list');" +
        " var opts = function () { return Array.prototype.slice.call(l.querySelectorAll('[role=option]')); };" +
        " var select = function (o) { opts().forEach(function (x) { x.setAttribute('aria-selected', String(x === o)); }); l.setAttribute('aria-activedescendant', o.id); };" +
        " var close = function (refocus) { l.hidden = true; b.setAttribute('aria-expanded', 'false'); if (refocus) b.focus(); };" +
        " b.addEventListener('click', function () { if (!l.hidden) { close(true); return; } l.hidden = false; b.setAttribute('aria-expanded', 'true');" +
        " select(opts().filter(function (o) { return o.getAttribute('aria-selected') === 'true'; })[0] || opts()[0]); l.focus(); });" +
        " l.addEventListener('keydown', function (e) { var a = opts(), i = a.indexOf(document.getElementById(l.getAttribute('aria-activedescendant') || ''));" +
        " if (e.key === 'ArrowDown') { e.preventDefault(); select(a[Math.min(a.length - 1, i + 1)]); }" +
        " if (e.key === 'Escape') { e.preventDefault(); close(true); } });" +
        " l.addEventListener('blur', function () { close(false); }); })();</script>" +
        MENU_SCRIPT,
    );
    const { result, driver, activated, forbiddenKeys } = await run("haspopup-true.html");
    expect(result.issues).toEqual([]);
    expect(judged(result)).toEqual([
      ['Keyboard Enter on "Account"', "pass"],
      ['Keyboard ArrowDown in menu "Account"', "pass"],
      ['Enter on "Language"', "pass"],
      ['Option "French" highlighted in "Language"', "pass"],
    ]);
    expect(actions(result).some((a) => a.includes('"Language"') && a.startsWith("Keyboard"))).toBe(false);
    expect(actions(result).some((a) => a.endsWith("(restore)"))).toBe(false);
    // Menu: Tab, Enter, Escape; listbox button: Tab, Enter, ArrowDown, Escape.
    expect(driver.presses).toEqual(["Tab", "Enter", "Escape", "Tab", "Enter", "ArrowDown", "Escape"]);
    expect(activated).toBe(0);
    expect(forbiddenKeys).toBe(0);
  });

  it("menu bar: its first item with a submenu is opened with Down Arrow only, never Enter or Space", async () => {
    menusPage(
      "menubar.html",
      '<ul id="bar" role="menubar" aria-label="Main" style="list-style: none">' +
        '<li role="none"><a id="shop" role="menuitem" href="#shop" aria-label="Shop" aria-haspopup="true" aria-expanded="false">Shop</a>' +
        '<ul id="shop-menu" role="menu" aria-label="Shop" hidden><li role="none"><a role="menuitem" href="#phones" tabindex="-1">Phones</a></li>' +
        '<li role="none"><a role="menuitem" href="#tv" tabindex="-1">TV</a></li></ul></li>' +
        '<li role="none"><a role="menuitem" href="#support" tabindex="-1">Support</a></li></ul>' +
        "<script>var shop = document.getElementById('shop'), sm = document.getElementById('shop-menu');" +
        " var its = function () { return Array.prototype.slice.call(sm.querySelectorAll('[role=menuitem]')); };" +
        " shop.addEventListener('keydown', function (e) { if (e.key === 'ArrowDown') { e.preventDefault(); sm.hidden = false; shop.setAttribute('aria-expanded', 'true'); its()[0].focus(); }" +
        " if (e.key === 'Enter' || e.key === ' ') sessionStorage.setItem('forbidden-keys', '1'); });" +
        " sm.addEventListener('keydown', function (e) { var l = its(), i = l.indexOf(document.activeElement);" +
        " if (e.key === 'ArrowDown') { e.preventDefault(); l[(i + 1) % l.length].focus(); }" +
        " if (e.key === 'Escape') { e.preventDefault(); sm.hidden = true; shop.setAttribute('aria-expanded', 'false'); shop.focus(); } });</script>",
    );
    const { result, driver, forbiddenKeys } = await run("menubar.html");
    expect(result.issues).toEqual([]);
    expect(judged(result)).toEqual([
      ['Keyboard ArrowDown on "Shop"', "pass"],
      ['Keyboard ArrowDown in menu "Shop"', "pass"],
    ]);
    expect(actions(result)).toContain('Menu item "TV" highlighted');
    expect(driver.presses).toEqual(["Tab", "ArrowDown", "Escape"]);
    expect(unsafePresses(driver)).toEqual([]);
    expect(forbiddenKeys).toBe(0);
  });

  it("blocks a POST sent by a menu's open handler", async () => {
    menusPage(
      "post.html",
      menuButton("acct", "Account", " onclick=\"fetch('/save', { method: 'POST' }).catch(function () {})\"") + MENU_SCRIPT,
    );
    const { result } = await run("post.html");
    expect(result.status).toBe("completed");
    expect(judged(result)[0]).toEqual(['Keyboard Enter on "Account"', "pass"]);
    expect(server.requests.filter((r) => r.method !== "GET" && r.method !== "HEAD")).toEqual([]);
  });

  it("native select and input list are not probed as comboboxes", async () => {
    menusPage(
      "native.html",
      '<label>Province <select id="prov" role="combobox"><option>ON</option><option>QC</option></select></label>' +
        '<label>Colour <input id="colour" role="combobox" list="colours"></label><datalist id="colours"><option value="Red"></option></datalist>',
    );
    const { result, driver } = await run("native.html");
    // The native select gets only the select probe (Down Arrow sent to the page), not the combobox probe.
    expect(actions(result)).toEqual(['Down Arrow on select "Province"']);
    expect(driver.presses).toEqual([]);
  });

  it("an error stops only the menu probe; combobox issues are still found, the guard is removed and the page restored", async () => {
    const driver = new WidgetDriver({ failOn: "Enter" });
    const result = await withSession({ url: server.url("menus-bad.html"), driver, headless: true }, async (s) => {
      const original = await s.page.content();
      const out = await runWidgetsCheck(s);
      expect(await s.page.content()).toBe(original);
      const status = await s.page.evaluate(() => fetch("/save", { method: "POST" }).then((r) => r.status));
      expect(status).toBe(200);
      return out;
    });
    expect(result.status).toBe("completed");
    expect(actions(result)).toContain("Menu probe stopped: NVDA went away");
    expect(bySelector(result)).toEqual([["combobox-option-not-announced", "#dest"]]);
  });

  it("an error stops only the combobox probe; menu issues are kept", async () => {
    const driver = new WidgetDriver({ failOn: "ArrowDown" });
    const result = await withSession({ url: server.url("menus-bad.html"), driver, headless: true }, async (s) => {
      const original = await s.page.content();
      const out = await runWidgetsCheck(s);
      expect(await s.page.content()).toBe(original);
      return out;
    });
    expect(result.status).toBe("completed");
    expect(result.transcript.at(-1)).toMatchObject({ action: "Combobox probe stopped: NVDA went away", result: "info" });
    expect(bySelector(result)).toEqual([
      ["menu-not-keyboard-operable", "#share"],
      ["menu-not-keyboard-operable", "#sort"],
    ]);
  });

  it("an item activated by the page's own Enter handling is blocked and reported, with or without NVDA passing Enter", async () => {
    menusPage(
      "activate.html",
      '<button id="go" type="button" aria-haspopup="menu" aria-expanded="false" aria-controls="go-menu">Go to</button>' +
        '<div id="go-menu" role="menu" aria-label="Go to" hidden><button type="button" role="menuitem">Home</button>' +
        '<button type="button" role="menuitem">Help</button></div>' +
        "<script>var go = document.getElementById('go'), gm = document.getElementById('go-menu'), its = gm.querySelectorAll('[role=menuitem]');" +
        " go.addEventListener('keydown', function (e) { if (e.key === 'Enter') { gm.hidden = false; go.setAttribute('aria-expanded', 'true'); its[0].focus(); } });" +
        " its.forEach(function (i) { i.addEventListener('click', function () {" +
        " sessionStorage.setItem('activated', String(Number(sessionStorage.getItem('activated') || 0) + 1)); }); });</script>",
    );
    for (const driver of [new WidgetDriver(), new WidgetDriver({ swallow: new Set(["Enter"]) })]) {
      const { result, activated } = await run("activate.html", { driver });
      expect(result.status).toBe("completed");
      expect(activated).toBe(0);
      expect(actions(result).some((a) => a.startsWith("Blocked an item activation"))).toBe(true);
    }
  });

  it("combobox whose Down Arrow moves focus away: info and stop, no Alt+Down Arrow", async () => {
    menusPage(
      "jump.html",
      '<input id="jump" role="combobox" aria-label="Jump to" aria-expanded="false" aria-controls="jump-list">' +
        '<ul id="jump-list" role="listbox" aria-label="Pages" hidden><li id="jump-1" role="option">Home</li></ul>' +
        '<button id="next" type="button">Next</button>' +
        "<script>document.getElementById('jump').addEventListener('keydown', function (e) {" +
        " if (e.key === 'ArrowDown') { e.preventDefault(); document.getElementById('next').focus(); } });</script>",
    );
    const { result, driver } = await run("jump.html");
    expect(result.issues).toEqual([]);
    expect(actions(result)).toEqual(['Tab to combobox "Jump to"', 'ArrowDown on "Jump to"', "Focus moved away after Down Arrow"]);
    expect(driver.presses).toEqual(["Tab", "ArrowDown"]);
  });

  it("menu opens but arrows do nothing while its items are tabbable: menu-arrow-keys advisory, not a 2.1.1 fail", async () => {
    menusPage(
      "tabbable-items.html",
      '<button id="view" type="button" aria-haspopup="menu" aria-expanded="false" aria-controls="view-menu">View</button>' +
        '<div id="view-menu" role="menu" aria-label="View" hidden><button type="button" role="menuitem">List</button>' +
        '<button type="button" role="menuitem">Grid</button></div>' +
        "<script>var v = document.getElementById('view'), vm = document.getElementById('view-menu');" +
        " v.addEventListener('click', function () { vm.hidden = !vm.hidden; v.setAttribute('aria-expanded', String(!vm.hidden)); });</script>" +
        HOOKS_SCRIPT,
    );
    const { result, activated } = await run("tabbable-items.html");
    expect(bySelector(result)).toEqual([["menu-arrow-keys", "#view"]]);
    expect(result.issues[0]).toMatchObject({
      outcome: "advisory",
      wcag: [],
      message: 'Menu "View" opened, but Down Arrow did not move to a menu item.',
    });
    expect(judged(result)).toContainEqual(['Keyboard ArrowDown twice in menu "View"', "fail"]);
    expect(activated).toBe(0);
  });

  it("an error in the dialog probe restores the page, so the menu probe still runs", async () => {
    menusPage(
      "dialog-and-menu.html",
      '<button id="help" type="button" aria-haspopup="dialog" onclick="document.getElementById(\'help-dlg\').showModal()">Help</button>' +
        '<dialog id="help-dlg" aria-label="Help"><button type="button">OK</button></dialog>' +
        menuButton("acct", "Account") +
        MENU_SCRIPT,
    );
    const { result } = await run("dialog-and-menu.html", { driver: new WidgetDriver({ failOn: "Escape", failOnce: true }) });
    expect(result.status).toBe("completed");
    expect(actions(result)).toContain("Dialog probe stopped: NVDA went away");
    expect(judged(result)).toContainEqual(['Keyboard Enter on "Account"', "pass"]);
    expect(judged(result)).toContainEqual(['Keyboard ArrowDown in menu "Account"', "pass"]);
  });

  it("a menu already open before NVDA Enter is not probed", async () => {
    menusPage(
      "open-nav.html",
      '<button id="sections" type="button" aria-haspopup="menu" aria-controls="sections-menu">Sections</button>' +
        '<div id="sections-menu" role="menu" aria-label="Sections"><button type="button" role="menuitem" tabindex="-1">News</button>' +
        '<button type="button" role="menuitem" tabindex="-1">Sports</button></div>',
    );
    const { result, driver } = await run("open-nav.html");
    expect(result.issues).toEqual([]);
    expect(actions(result)).toEqual(["Menu was already open; not probed"]);
    expect(driver.presses).toEqual([]);
  });

  it("finds a portalled menu by aria-labelledby before the next menu in the document", async () => {
    server.pages.set(
      "portals.html",
      '<!doctype html><html lang="en"><head><title>Portals</title></head><body>' +
        '<button id="view" type="button" aria-haspopup="menu">View</button><button id="filter" type="button" aria-haspopup="menu">Filter</button>' +
        "<p>Results</p>" +
        '<div role="menu" aria-labelledby="view" hidden><button type="button" role="menuitem" tabindex="-1">List</button>' +
        '<button type="button" role="menuitem" tabindex="-1">Grid</button></div>' +
        '<div role="menu" aria-labelledby="filter" hidden><button type="button" role="menuitem" tabindex="-1">New</button>' +
        '<button type="button" role="menuitem" tabindex="-1">Used</button></div>' +
        "<script>['view', 'filter'].forEach(function (id) {" +
        " var b = document.getElementById(id), m = document.querySelector('[aria-labelledby=' + id + ']');" +
        " var items = function () { return Array.prototype.slice.call(m.querySelectorAll('[role=menuitem]')); };" +
        " var close = function () { m.hidden = true; b.focus(); };" +
        " b.addEventListener('click', function () { if (m.hidden) { m.hidden = false; items()[0].focus(); } else close(); });" +
        " m.addEventListener('keydown', function (e) { var l = items(), i = l.indexOf(document.activeElement);" +
        " if (e.key === 'ArrowDown') { e.preventDefault(); l[(i + 1) % l.length].focus(); }" +
        " if (e.key === 'Escape') { e.preventDefault(); close(); } }); });</script>" +
        HOOKS_SCRIPT +
        "</body></html>",
    );
    const { result, activated, forbiddenKeys } = await run("portals.html");
    expect(result.issues).toEqual([]);
    expect(judged(result)).toEqual([
      ['Keyboard Enter on "View"', "pass"],
      ['Keyboard ArrowDown in menu "View"', "pass"],
      ['Keyboard Enter on "Filter"', "pass"],
      ['Keyboard ArrowDown in menu "Filter"', "pass"],
    ]);
    expect(activated).toBe(0);
    expect(forbiddenKeys).toBe(0);
  });
});
