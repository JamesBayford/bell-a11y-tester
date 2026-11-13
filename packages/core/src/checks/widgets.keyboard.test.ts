import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KeyboardDriver } from "../drivers/KeyboardDriver.js";
import { KEYBOARD_EXCLUDED_RULES } from "../report/model.js";
import { withSession } from "../runner/session.js";
import { startFixtureServer, type FixtureServer } from "../testing/fixtureServer.js";
import { WidgetDriver } from "../testing/widgetDriver.js";
import type { CheckResult } from "../types.js";
import { runWidgetsCheck } from "./widgets.js";

const FIXTURES = fileURLToPath(new URL("../../test-fixtures/", import.meta.url));

let server: FixtureServer;
beforeAll(async () => {
  server = await startFixtureServer(FIXTURES);
  server.pages.set("kb-disclosures.html", page(DISCLOSURES));
  server.pages.set("kb-dialogs.html", page(DIALOGS));
  server.pages.set("kb-menu.html", page(MENU));
  server.pages.set("kb-more.html", page(MORE));
  server.pages.set("kb-body.html", BODY_LEVEL);
  server.pages.set(
    "kb-selects.html",
    page(
      '<select id="jump" aria-label="Quick menu" onchange="location.href = this.value;"><option value="">Go to</option><option value="news.html">News</option></select>' +
        '<label>Size <select id="size"><option>Small</option><option>Large</option></select></label>' +
        '<form method="post" action="/save"><select id="sort" aria-label="Sort" onchange="this.form.submit()"><option>A</option><option>B</option></select></form>' +
        '<select id="year" aria-label="Year"><option>2025</option><option selected>2026</option></select>',
    ),
  );
});
afterAll(async () => {
  await server.close();
});

function page(body: string): string {
  return `<!doctype html><html lang="en"><head><title>Keys</title></head><body><main>${body}</main></body></html>`;
}

// Tab (and Shift+Tab when both) wrap inside el (a focus trap).
const TRAP = `function trap(el, both) {
  el.addEventListener("keydown", function (e) {
    if (e.key !== "Tab") return;
    var all = el.querySelectorAll("a, button, input");
    var first = all[0], last = all[all.length - 1];
    if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    else if (both && e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  });
}`;

// Opens or closes the aria-controls target, else the next sibling; "jump" moves focus into its panel.
const TOGGLE = `document.querySelectorAll("button[aria-expanded]").forEach(function (b) {
  b.addEventListener("click", function () {
    var open = b.getAttribute("aria-expanded") === "true";
    b.setAttribute("aria-expanded", String(!open));
    var panel = b.hasAttribute("aria-controls") ? document.getElementById(b.getAttribute("aria-controls")) : b.nextElementSibling;
    panel.hidden = open;
    if (!open && b.id === "jump") panel.querySelector("a").focus();
  });
});`;

const DISCLOSURES = `<style>.nf:focus { outline: none; }</style><ul>
<li><button id="good" type="button" aria-expanded="false" aria-controls="good-panel">Products</button>
  <ul id="good-panel" hidden><li><a href="#a1">Phones</a></li><li><a href="#a2">Plans</a></li></ul></li>
<li><button id="trap" type="button" aria-expanded="false" aria-controls="trap-panel">Support</button>
  <ul id="trap-panel" hidden><li><a href="#b1">Help</a></li><li><a href="#b2">Contact</a></li></ul></li>
<li><button id="plain" type="button" aria-expanded="false" aria-controls="plain-panel">Deals</button>
  <ul id="plain-panel" hidden><li><a class="nf" href="#c1">Today</a></li></ul></li>
</ul><a href="#after">After</a>
<script>${TRAP}
${TOGGLE}
trap(document.getElementById("trap-panel"), true);
</script>`;

const MORE = `<ul>
<li><button id="esc" type="button" aria-expanded="false" aria-controls="esc-panel">Escape panel</button>
  <ul id="esc-panel" hidden><li><a href="#e1">E1</a></li><li><a href="#e2">E2</a></li></ul></li>
<li><button id="fwd" type="button" aria-expanded="false" aria-controls="fwd-panel">Forward panel</button>
  <ul id="fwd-panel" hidden><li><a href="#f1">F1</a></li><li><a href="#f2">F2</a></li></ul></li>
<li><button id="nocontrols" type="button" aria-expanded="false">No controls</button>
  <div hidden><a href="#n1">N1</a></div></li>
<li><button id="jump" type="button" aria-expanded="false" aria-controls="jump-panel">Jump in</button>
  <ul id="jump-panel" hidden><li><a href="#j1">J1</a></li></ul></li>
</ul>
<details><summary>Info</summary><a href="#d1">Doc</a></details>
<a href="#after">After</a>
<script>${TRAP}
${TOGGLE}
trap(document.getElementById("esc-panel"), true);
document.getElementById("esc-panel").addEventListener("keydown", function (e) {
  if (e.key !== "Escape") return;
  var b = document.getElementById("esc");
  this.hidden = true;
  b.setAttribute("aria-expanded", "false");
  b.focus();
});
trap(document.getElementById("fwd-panel"), false);
</script>`;

// The trigger's parent is <body>, so it cannot be the container.
const BODY_LEVEL = `<!doctype html><html lang="en"><head><title>Body</title></head><body>
<button id="top" type="button" aria-expanded="false">Menu</button><div hidden><a href="#one">One</a></div>
<script>${TOGGLE}</script></body></html>`;

const DIALOGS = `<style>#next:focus { outline: none; }</style>
<button id="stuck" type="button" aria-haspopup="dialog">Survey</button>
<div id="stuck-dlg" role="dialog" aria-modal="true" aria-label="Survey" hidden><input aria-label="Answer"><button type="button" id="next">Next step</button></div>
<button id="chat" type="button" aria-haspopup="dialog">Chat</button>
<div id="chat-dlg" role="dialog" aria-label="Chat" hidden><button type="button">Send</button><button type="button" id="chat-close">Close</button></div>
<a href="#end">End</a>
<script>${TRAP}
function opener(id) {
  var b = document.getElementById(id), d = document.getElementById(id + "-dlg");
  b.addEventListener("click", function () { d.hidden = false; d.querySelector("input, button").focus(); });
  trap(d, true);
}
opener("stuck");
opener("chat");
document.getElementById("chat-close").addEventListener("click", function () {
  document.getElementById("chat-dlg").hidden = true;
  document.getElementById("chat").focus();
});
</script>`;

// ARIA menu button: items get focus on open, Escape closes and returns focus, Tab leaves the menu.
const MENU = `<button id="account" type="button" aria-haspopup="menu" aria-expanded="false" aria-controls="account-menu">Account</button>
<ul id="account-menu" role="menu" hidden>
  <li role="none"><a role="menuitem" tabindex="-1" href="#p">Profile</a></li>
  <li role="none"><a role="menuitem" tabindex="-1" href="#s">Settings</a></li>
</ul><a href="#after">After</a>
<script>
var button = document.getElementById("account"), menu = document.getElementById("account-menu");
var items = menu.querySelectorAll("[role=menuitem]");
function openMenu() { menu.hidden = false; button.setAttribute("aria-expanded", "true"); items[0].focus(); }
function closeMenu() { menu.hidden = true; button.setAttribute("aria-expanded", "false"); }
button.addEventListener("keydown", function (e) {
  if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown") { e.preventDefault(); openMenu(); }
});
menu.addEventListener("keydown", function (e) {
  var i = Array.prototype.indexOf.call(items, document.activeElement);
  if (e.key === "ArrowDown") { e.preventDefault(); items[(i + 1) % items.length].focus(); }
  if (e.key === "ArrowUp") { e.preventDefault(); items[(i + items.length - 1) % items.length].focus(); }
  if (e.key === "Escape") { closeMenu(); button.focus(); }
});
menu.addEventListener("focusout", function (e) { if (!menu.contains(e.relatedTarget)) closeMenu(); });
</script>`;

async function run(name: string, driver: KeyboardDriver | WidgetDriver = new KeyboardDriver()): Promise<CheckResult> {
  return withSession({ url: server.url(name), driver, headless: true }, (s) => runWidgetsCheck(s));
}

// Announcement rules are dropped by runAudit in keyboard-only runs.
const keyboardIssues = (result: CheckResult) =>
  result.issues
    .filter((i) => !KEYBOARD_EXCLUDED_RULES.has(i.ruleId))
    .map((i) => [i.ruleId, i.element?.selector])
    .sort((a, b) => String(a).localeCompare(String(b)));
const judged = (result: CheckResult) => result.transcript.filter((s) => s.result !== "info").map((s) => [s.action, s.result]);
const actions = (result: CheckResult) => result.transcript.map((s) => s.action);

describe("runWidgetsCheck: keyboard only", { timeout: 60_000 }, () => {
  it("Tabs through opened disclosure panels: a trap and an invisible focus are reported, a good panel passes", async () => {
    const result = await run("kb-disclosures.html");
    expect(result.status).toBe("completed");
    expect(keyboardIssues(result)).toEqual([
      ["popup-focus-not-visible", "#plain-panel a:nth-of-type(1)"],
      ["popup-keyboard-trap", "#trap"],
    ]);
    expect(judged(result)).toContainEqual(['Tab 2 times in the content of "Products"', "pass"]);
    expect(judged(result)).toContainEqual(['Escape in the content of "Support"', "fail"]);
    const trap = result.issues.find((i) => i.ruleId === "popup-keyboard-trap");
    expect(trap?.message).toBe('Focus is trapped in the content of "Support": Tab, Shift+Tab and Escape all keep it inside.');
    expect(trap?.actual).toBe("focus keeps cycling through 2 elements");
    for (const issue of result.issues) expect(issue.transcriptRefs.length).toBeGreaterThan(0);
  });

  it("flags a modal with no keyboard way out and invisible focus inside it; a non-modal with a Close button is no trap", async () => {
    const result = await run("kb-dialogs.html");
    expect(result.status).toBe("completed");
    expect(keyboardIssues(result)).toEqual([
      ["dialog-escape-not-closing", "#chat"],
      ["dialog-escape-not-closing", "#stuck"],
      ["dialog-no-keyboard-exit", "#stuck"],
      ["popup-focus-not-visible", "#next"],
    ]);
    expect(result.issues.find((i) => i.ruleId === "dialog-no-keyboard-exit")?.message).toBe(
      'Escape did not close dialog "Survey" opened by "Survey", and no Close button was found.',
    );
    expect(actions(result)).toContain("Focus after closing with the close control");
    expect(actions(result)).toContain('Tab cycles inside dialog "Chat" like a modal dialog; its Close button gets out');
  });

  it("no trap when Escape or Shift+Tab gets out; walks parent, details and focus-moved-in content", async () => {
    const result = await run("kb-more.html");
    expect(result.status).toBe("completed");
    expect(keyboardIssues(result)).toEqual([]);
    expect(actions(result)).toContain('Tab cycles inside the content of "Escape panel"; Escape leaves it');
    expect(actions(result)).toContain('Tab cycles inside the content of "Forward panel"; Shift+Tab leaves it');
    expect(judged(result)).toEqual(
      expect.arrayContaining([
        ['Tab 1 time in the content of "No controls"', "pass"],
        ['Tab 1 time in the content of "Jump in"', "pass"],
        ['Tab 1 time in the content of "Info"', "pass"],
      ]),
    );
  });

  it("never uses <body> as the container, so Tab leaving the page is no trap", async () => {
    const result = await run("kb-body.html");
    expect(keyboardIssues(result)).toEqual([]);
    expect(actions(result)).toContain('Focus did not move into the content of "Menu"; Tab walk not done');
  });

  it("reopens a menu and passes when Tab leaves it", async () => {
    const result = await run("kb-menu.html");
    expect(keyboardIssues(result)).toEqual([]);
    expect(judged(result)).toContainEqual(['Tab 1 time in menu "Account"', "pass"]);
    // Focus moves into the menu on open, so no resting styles could be recorded for its items.
    expect(actions(result)).toContain('Focus visibility could not be determined for 1 stop in menu "Account" (needs manual review)');
  });

  it("flags a select that navigates or submits as soon as an arrow key changes it, not one that only changes value", async () => {
    const result = await run("kb-selects.html");
    expect(keyboardIssues(result)).toEqual([
      ["select-change-navigates", "#jump"],
      ["select-change-navigates", "#sort"],
    ]);
    expect(judged(result)).toEqual([
      ['Down Arrow on select "Quick menu"', "fail"],
      ['Down Arrow on select "Size"', "pass"],
      ['Down Arrow on select "Sort"', "fail"],
      // Already on its last option, so Up Arrow is used.
      ['Up Arrow on select "Year"', "pass"],
    ]);
  });

  it("does none of this with a screen reader driver", async () => {
    const result = await run("kb-disclosures.html", new WidgetDriver());
    const rules = result.issues.map((i) => i.ruleId);
    expect(rules).not.toContain("popup-keyboard-trap");
    expect(rules).not.toContain("popup-focus-not-visible");
    expect(actions(result).some((a) => a.includes("in the content of"))).toBe(false);
  });
});
