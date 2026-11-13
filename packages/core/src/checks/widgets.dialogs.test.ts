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

async function run(
  name: string,
  opts: { scope?: string; driver?: WidgetDriver; dialogTriggers?: string[] } = {},
): Promise<{ result: CheckResult; driver: WidgetDriver }> {
  const driver = opts.driver ?? new WidgetDriver();
  const result = await withSession(
    { url: server.url(name), driver, headless: true, ...(opts.scope !== undefined && { scope: opts.scope }) },
    (s) => runWidgetsCheck(s, { dialogTriggers: opts.dialogTriggers ?? [] }),
  );
  return { result, driver };
}

function dialogsPage(name: string, body: string): void {
  server.pages.set(name, `<!doctype html><html lang="en"><head><title>Dialogs</title></head><body><main>${body}</main></body></html>`);
}

const bySelector = (result: CheckResult) =>
  result.issues.map((i) => [i.ruleId, i.element?.selector]).sort((a, b) => String(a).localeCompare(String(b)));
const actions = (result: CheckResult) => result.transcript.map((s) => s.action);
const judged = (result: CheckResult) => result.transcript.filter((s) => s.result !== "info").map((s) => [s.action, s.result]);
const message = (result: CheckResult, ruleId: string, selector: string) =>
  result.issues.find((i) => i.ruleId === ruleId && i.element?.selector === selector)?.message;

// A custom non-modal dialog opened by trigger id; show script only, so no Escape handler.
const customDialog = (id: string, label: string, inner: string, focusFirst: boolean) =>
  `<button id="${id}" type="button" aria-haspopup="dialog" onclick="var d = document.getElementById('${id}-dlg'); d.hidden = false;` +
  `${focusFirst ? " d.querySelector('button').focus();" : ""}">${label}</button>` +
  `<div id="${id}-dlg" role="dialog" aria-label="${label}" hidden>${inner}</div>`;

describe("runWidgetsCheck: dialogs", { timeout: 60_000 }, () => {
  it("good page: native and custom modals pass with no issues", async () => {
    const { result, driver } = await run("dialogs-good.html");
    expect(result.status).toBe("completed");
    expect(result.issues).toEqual([]);
    expect(judged(result)).toEqual([
      ['Enter on "Contact us"', "pass"],
      ['Tab 4 times and Shift+Tab 4 times in dialog "Contact us"', "pass"],
      ["Escape", "pass"],
      ["Focus after closing with Escape", "pass"],
      ['Enter on "See offer"', "pass"],
      ['Tab 4 times and Shift+Tab 4 times in dialog "Special offer"', "pass"],
      ["Escape", "pass"],
      ["Focus after closing with Escape", "pass"],
    ]);
    const probe = ["Tab", "Enter", "Tab", "Tab", "Tab", "Tab", "Shift+Tab", "Shift+Tab", "Shift+Tab", "Shift+Tab", "Escape"];
    expect(driver.presses).toEqual([...probe, ...probe]);
    expect(driver.exitFocusCalls).toBe(2);
    // aria-controls pointing at a dialog keeps "See offer" out of the disclosure probe.
    expect(actions(result).some((a) => a.endsWith("(restore)"))).toBe(false);
  });

  it("bad page: the exact rule ids per element", async () => {
    const { result } = await run("dialogs-bad.html");
    expect(result.status).toBe("completed");
    expect(bySelector(result)).toEqual([
      ["dialog-escape-not-closing", "#open-terms"],
      ["dialog-focus-escapes", "#open-help"],
      ["dialog-focus-not-moved", "#open-join"],
      ["dialog-focus-not-returned", "#open-join"],
      ["dialog-focus-not-returned", "#open-promo"],
      ["dialog-no-name", "#banner"],
      ["dialog-no-name", "#open-join"],
    ]);
    expect(message(result, "dialog-no-name", "#open-join")).toBe('Dialog opened by "Join our list" has no accessible name.');
    expect(message(result, "dialog-focus-not-moved", "#open-join")).toBe('Enter on "Join our list" opened the dialog, but focus did not move into it.');
    expect(message(result, "dialog-focus-escapes", "#open-help")).toBe('Focus left modal dialog "Help" after Tab was pressed 2 times.');
    expect(message(result, "dialog-focus-not-returned", "#open-join")).toBe(
      'After the dialog closed, focus went to the page body instead of "Join our list".',
    );
    expect(message(result, "dialog-focus-not-returned", "#open-promo")).toBe(
      'After dialog "Promo" closed, focus went to the page body instead of "View promo".',
    );
    expect(result.issues.find((i) => i.ruleId === "dialog-focus-escapes")).toMatchObject({
      outcome: "fail",
      actual: 'focus moved to button "Other offers"',
    });
    expect(actions(result)).toContain('Enter on "Close"');
    expect(actions(result)).toContain("Focus after closing with the close control");
    expect(actions(result)).toContain("Focus is not in the dialog; Tab containment not checked");
    // Join keeps focus on the trigger and Help's focus escaped, so neither Escape is judged.
    expect(actions(result).filter((a) => a === "Escape not judged: focus was outside the dialog")).toHaveLength(2);
    // Every issue points at its transcript steps.
    for (const issue of result.issues) expect(issue.transcriptRefs.length).toBeGreaterThan(0);
    expect(new Set(result.issues.map((i) => i.fingerprint)).size).toBe(result.issues.length);
  });

  it("dialogs open at load: name check only, no key presses or reload", async () => {
    const { result, driver } = await run("dialogs-bad.html", { scope: "#banner" });
    expect(bySelector(result)).toEqual([["dialog-no-name", "#banner"]]);
    expect(result.issues[0]?.message).toBe("A dialog open at load has no accessible name.");
    expect(actions(result)).toEqual(["1 dialog open at load (name checked only)", "Dialog open at load"]);
    expect(driver.presses).toEqual([]);
    expect(driver.focusCalls).toBe(1);

    const named = await run("dialogs-bad.html", { scope: "#newsletter" });
    expect(named.result.issues).toEqual([]);
    expect(judged(named.result)).toEqual([["Dialog open at load", "pass"]]);
  });

  it("NVDA keeps Escape but the page's Escape closes the dialog: info only", async () => {
    const driver = new WidgetDriver({ swallow: new Set(["Escape"]) });
    const { result } = await run("dialogs-good.html", { driver, scope: "#open-offer" });
    expect(result.issues).toEqual([]);
    const escape = result.transcript.find((s) => s.action === "Escape");
    expect(escape?.result).toBe("info");
    expect(actions(result)).toContain("Escape did not reach the page through NVDA");
    expect(judged(result).at(-1)).toEqual(["Focus after closing with Escape", "pass"]);
    expect(driver.exitFocusCalls).toBe(1);
  });

  it("non-modal dialog: Tab containment is not checked", async () => {
    const { result, driver } = await run("dialogs-bad.html", { scope: "#open-promo" });
    expect(bySelector(result)).toEqual([["dialog-focus-not-returned", "#open-promo"]]);
    expect(actions(result)).toContain("Dialog is not modal; Tab containment not checked");
    expect(driver.presses).toEqual(["Tab", "Enter", "Escape"]);
  });

  it("close-control fallback: only close-like names, never side-effect buttons", async () => {
    dialogsPage(
      "close.html",
      customDialog(
        "account",
        "Account",
        '<button type="button" onclick="fetch(\'/deleted\')">Delete account</button>' +
          '<button type="button" aria-label="Close and remove" onclick="fetch(\'/removed\')">X</button>',
        false,
      ) +
        customDialog(
          "settings",
          "Settings",
          '<button type="button" aria-label="Close dialog" onclick="document.getElementById(\'settings-dlg\').hidden = true; document.getElementById(\'settings\').focus()">×</button>',
          true,
        ),
    );
    const { result, driver } = await run("close.html");
    expect(bySelector(result)).toEqual([["dialog-escape-not-closing", "#settings"]]);
    expect(actions(result)).toContain("Focus stayed outside a non-modal dialog");
    expect(result.transcript).toContainEqual(
      expect.objectContaining({ action: "Dialog could not be closed", element: expect.objectContaining({ selector: "#account" }) }),
    );
    expect(actions(result)).toContain('Enter on "Close dialog"');
    expect(judged(result).at(-1)).toEqual(["Focus after closing with the close control", "pass"]);
    expect(server.requests.map((r) => r.path)).not.toContain("/deleted");
    expect(server.requests.map((r) => r.path)).not.toContain("/removed");
    // Account: focus, Enter, Escape. Settings: focus, Enter, Escape, focus the close control, Enter.
    expect(driver.presses).toEqual(["Tab", "Enter", "Escape", "Tab", "Enter", "Escape", "Tab", "Enter"]);
  });

  it("caps at 5 dialog triggers", async () => {
    const range = Array.from({ length: 6 }, (_, k) => k + 1);
    dialogsPage("many-dialogs.html", range.map((n) => `<button id="o${n}" type="button" aria-haspopup="dialog">Open ${n}</button>`).join(""));
    const { result } = await run("many-dialogs.html");
    expect(actions(result)[0]).toBe("Checked the first 5 of 6 dialog triggers");
    expect(actions(result).filter((a) => /^Enter on "Open \d"$/.test(a))).toHaveLength(5);
    expect(actions(result).filter((a) => a === "No dialog opened")).toHaveLength(5);
    expect(result.issues).toEqual([]);
  });

  it("skips a trigger whose name suggests a side effect", async () => {
    dialogsPage("side-effect.html", customDialog("del", "Delete account", "<p>Sure?</p>", false));
    const { result, driver } = await run("side-effect.html");
    expect(actions(result)).toEqual(["Skipped: name suggests a side effect"]);
    expect(driver.presses).toEqual([]);
  });

  it("respects the scope", async () => {
    const { result, driver } = await run("dialogs-bad.html", { scope: "#open-help" });
    expect(bySelector(result)).toEqual([["dialog-focus-escapes", "#open-help"]]);
    expect(actions(result).some((a) => a.includes("open at load"))).toBe(false);
    expect(driver.presses).toEqual(["Tab", "Enter", "Tab", "Tab", "Escape"]);
  });

  it("restores the page before each trigger and at the end", async () => {
    let original = "";
    const driver = new WidgetDriver();
    const result = await withSession({ url: server.url("dialogs-good.html"), driver, headless: true }, async (s) => {
      original = await s.page.content();
      const out = await runWidgetsCheck(s);
      expect(await s.page.content()).toBe(original);
      return out;
    });
    expect(result.issues).toEqual([]);
    expect(original).toContain('id="offer"');
    // withSession's own call, one restore per trigger, and the final reload.
    expect(driver.focusCalls).toBe(4);
  });

  it("blocks a POST sent by a dialog's open handler", async () => {
    dialogsPage(
      "post.html",
      '<button id="chat" type="button" aria-haspopup="dialog" onclick="document.getElementById(\'chat-dlg\').showModal(); fetch(\'/save\', { method: \'POST\' }).catch(function () {})">Chat</button>' +
        '<dialog id="chat-dlg" aria-label="Chat"><button type="button" onclick="this.closest(\'dialog\').close()">Close</button></dialog>',
    );
    const { result } = await run("post.html");
    expect(result.status).toBe("completed");
    expect(actions(result)).toContain('Enter on "Chat"');
    expect(server.requests.filter((r) => r.method !== "GET" && r.method !== "HEAD")).toEqual([]);
  });

  it("a dialog trigger with aria-expanded is probed as a dialog, not as a disclosure", async () => {
    dialogsPage(
      "expanded-trigger.html",
      '<button id="menu" type="button" aria-haspopup="dialog" aria-expanded="false" onclick="this.setAttribute(\'aria-expanded\', \'true\'); document.getElementById(\'menu-dlg\').showModal()">Menu</button>' +
        '<dialog id="menu-dlg" aria-label="Menu"><button type="button" onclick="this.closest(\'dialog\').close()">Close</button></dialog>',
    );
    const { result } = await run("expanded-trigger.html");
    expect(result.issues.filter((i) => i.ruleId === "widget-expanded-not-announced")).toEqual([]);
    expect(actions(result).filter((a) => a === 'Enter on "Menu"')).toHaveLength(1);
    expect(actions(result)).toContain("Focus after closing with Escape");
  });

  it("an error stops only the dialog probe; issues so far are kept, the guard removed and the page restored", async () => {
    const driver = new WidgetDriver({ failOn: "Escape" });
    const result = await withSession({ url: server.url("dialogs-bad.html"), driver, headless: true }, async (s) => {
      const original = await s.page.content();
      const out = await runWidgetsCheck(s);
      expect(await s.page.content()).toBe(original);
      const status = await s.page.evaluate(() => fetch("/save", { method: "POST" }).then((r) => r.status));
      expect(status).toBe(200);
      return out;
    });
    expect(result.status).toBe("completed");
    expect(result.transcript.at(-1)).toMatchObject({ action: "Dialog probe stopped: NVDA went away", result: "info" });
    expect(bySelector(result)).toEqual([
      ["dialog-focus-not-moved", "#open-join"],
      ["dialog-no-name", "#banner"],
      ["dialog-no-name", "#open-join"],
    ]);
    expect(server.requests.filter((r) => r.method === "POST").map((r) => r.path)).toEqual(["/save"]);
    // withSession's own call, the restore after the error, and the final reload.
    expect(driver.focusCalls).toBe(3);
  });

  it("a close-like label that is not just close is never pressed", async () => {
    dialogsPage(
      "close-account.html",
      customDialog(
        "profile",
        "Profile",
        '<button type="button" aria-label="Close account" onclick="fetch(\'/close-account\', { method: \'POST\' }).catch(function () {}); fetch(\'/close-account-get\')">X</button>',
        false,
      ),
    );
    const { result, driver } = await run("close-account.html");
    expect(result.issues).toEqual([]);
    expect(actions(result)).toContain("Dialog could not be closed");
    expect(actions(result).some((a) => a.includes("Close account"))).toBe(false);
    const paths = server.requests.map((r) => r.path);
    expect(paths).not.toContain("/close-account");
    expect(paths).not.toContain("/close-account-get");
    expect(driver.presses).toEqual(["Tab", "Enter", "Escape"]);
  });

  describe("Escape sent when leaving focus mode", () => {
    async function escapesReachingPage(exitFocusModeSendsEscape: boolean) {
      dialogsPage(
        "escape-count.html",
        '<button id="tips" type="button" aria-haspopup="dialog" onclick="var d = document.getElementById(\'tips-dlg\'); d.hidden = false; d.querySelector(\'button\').focus()">Tips</button>' +
          '<div id="tips-dlg" role="dialog" aria-label="Tips" hidden onkeydown="if (event.key === \'Escape\') { this.hidden = true; document.getElementById(\'tips\').focus(); }"><button type="button">Got it</button></div>' +
          '<script>document.addEventListener("keydown", function (e) { if (e.key === "Escape") sessionStorage.setItem("escapes", String(Number(sessionStorage.getItem("escapes") || 0) + 1)); }, true);</script>',
      );
      const driver = new WidgetDriver({ exitFocusModeSendsEscape });
      const out = await withSession({ url: server.url("escape-count.html"), driver, headless: true }, async (s) => ({
        result: await runWidgetsCheck(s),
        escapes: await s.page.evaluate(() => sessionStorage.getItem("escapes")),
      }));
      return { ...out, driver };
    }

    it("when it does, that Escape closes the dialog and no second Escape is sent", async () => {
      const { result, escapes, driver } = await escapesReachingPage(true);
      expect(result.issues).toEqual([]);
      expect(escapes).toBe("1");
      expect(result.transcript).toContainEqual(expect.objectContaining({ action: "Escape (leaving focus mode)", spoken: "", result: "pass" }));
      expect(driver.presses).toEqual(["Tab", "Enter"]);
      expect(judged(result).at(-1)).toEqual(["Focus after closing with Escape", "pass"]);
    });

    it("when it does not, one Escape is pressed through NVDA", async () => {
      const { result, escapes, driver } = await escapesReachingPage(false);
      expect(result.issues).toEqual([]);
      expect(escapes).toBe("1");
      expect(result.transcript).toContainEqual(expect.objectContaining({ action: "Escape", result: "pass" }));
      expect(actions(result)).not.toContain("Escape (leaving focus mode)");
      expect(driver.presses).toEqual(["Tab", "Enter", "Escape"]);
    });
  });

  it("Escape is not judged when focus never entered the dialog", async () => {
    dialogsPage(
      "escape-outside.html",
      '<button id="news" type="button" aria-haspopup="dialog" onclick="document.getElementById(\'news-dlg\').hidden = false">News</button>' +
        '<div id="news-dlg" role="dialog" aria-modal="true" aria-label="News" hidden onkeydown="if (event.key === \'Escape\') { this.hidden = true; document.getElementById(\'news\').focus(); }">' +
        '<button type="button" onclick="document.getElementById(\'news-dlg\').hidden = true; document.getElementById(\'news\').focus()">Close</button></div>',
    );
    const { result } = await run("escape-outside.html");
    expect(bySelector(result)).toEqual([["dialog-focus-not-moved", "#news"]]);
    expect(result.transcript).toContainEqual(expect.objectContaining({ action: "Escape", result: "info" }));
    expect(actions(result)).toContain("Escape not judged: focus was outside the dialog");
    expect(judged(result).at(-1)).toEqual(["Focus after closing with the close control", "pass"]);
  });

  it("skips a dialog trigger named like a subscription cancel", async () => {
    dialogsPage("cancel-sub.html", customDialog("sub", "Cancel subscription", "<p>Sure?</p>", false));
    const { result, driver } = await run("cancel-sub.html");
    expect(actions(result)).toEqual(["Skipped: name suggests a side effect"]);
    expect(driver.presses).toEqual([]);
  });

  it("focus on a wrapper around the trigger is not a return to the trigger", async () => {
    dialogsPage(
      "wrapper.html",
      '<div id="wrap" tabindex="-1"><button id="edit" type="button" aria-haspopup="dialog" onclick="var d = document.getElementById(\'edit-dlg\'); d.hidden = false; d.querySelector(\'input\').focus()">Edit name</button></div>' +
        '<div id="edit-dlg" role="dialog" aria-label="Edit name" hidden onkeydown="if (event.key === \'Escape\') { this.hidden = true; document.getElementById(\'wrap\').focus(); }"><input aria-label="Name"></div>',
    );
    const { result } = await run("wrapper.html");
    expect(bySelector(result)).toEqual([["dialog-focus-not-returned", "#edit"]]);
  });

  it("waits for a dialog that opens late and one that closes after an animation", async () => {
    dialogsPage(
      "timing.html",
      '<button id="late" type="button" aria-haspopup="dialog" onclick="setTimeout(function () { var d = document.getElementById(\'late-dlg\'); d.hidden = false; d.querySelector(\'button\').focus(); }, 600)">Late</button>' +
        '<div id="late-dlg" role="dialog" aria-label="Late" hidden onkeydown="if (event.key === \'Escape\') { this.hidden = true; document.getElementById(\'late\').focus(); }"><button type="button">OK</button></div>' +
        '<button id="slow" type="button" aria-haspopup="dialog" onclick="var d = document.getElementById(\'slow-dlg\'); d.hidden = false; d.querySelector(\'button\').focus()">Slow</button>' +
        '<div id="slow-dlg" role="dialog" aria-label="Slow" hidden onkeydown="if (event.key === \'Escape\') { var d = this; setTimeout(function () { d.hidden = true; document.getElementById(\'slow\').focus(); }, 500); }"><button type="button">OK</button></div>',
    );
    const { result } = await run("timing.html");
    expect(result.issues).toEqual([]);
    expect(actions(result)).not.toContain("No dialog opened");
    expect(judged(result)).toEqual([
      ['Enter on "Late"', "pass"],
      ["Escape", "pass"],
      ["Focus after closing with Escape", "pass"],
      ['Enter on "Slow"', "pass"],
      ["Escape", "pass"],
      ["Focus after closing with Escape", "pass"],
    ]);
  });

  it("an aria-hidden, transparent prebuilt dialog is not open at load, and showing it counts as opening", async () => {
    dialogsPage(
      "prebuilt.html",
      '<button id="tips" type="button" aria-haspopup="dialog" onclick="var d = document.getElementById(\'tips-dlg\'); d.removeAttribute(\'aria-hidden\'); d.style.opacity = \'1\'; d.querySelector(\'button\').focus()">Show tips</button>' +
        '<div id="tips-dlg" role="dialog" aria-label="Tips" aria-hidden="true" style="opacity: 0" onkeydown="if (event.key === \'Escape\') { this.setAttribute(\'aria-hidden\', \'true\'); this.style.opacity = \'0\'; document.getElementById(\'tips\').focus(); }"><button type="button">Got it</button></div>',
    );
    const { result } = await run("prebuilt.html");
    expect(result.issues).toEqual([]);
    expect(actions(result).some((a) => a.includes("open at load"))).toBe(false);
    expect(judged(result)).toEqual([
      ['Enter on "Show tips"', "pass"],
      ["Escape", "pass"],
      ["Focus after closing with Escape", "pass"],
    ]);
  });

  it("a dialog that closes during the Tab walk ends the walk without a focus-escapes issue", async () => {
    dialogsPage(
      "tab-closes.html",
      '<button id="quick" type="button" aria-haspopup="dialog" onclick="var d = document.getElementById(\'quick-dlg\'); d.hidden = false; d.querySelector(\'button\').focus()">Quick view</button>' +
        '<div id="quick-dlg" role="dialog" aria-modal="true" aria-label="Quick view" hidden onkeydown="if (event.key === \'Tab\') { event.preventDefault(); this.hidden = true; document.getElementById(\'quick\').focus(); }"><button type="button">Add</button></div>',
    );
    const { result, driver } = await run("tab-closes.html");
    expect(result.issues).toEqual([]);
    expect(actions(result)).toContain("Dialog closed during Tab");
    expect(driver.presses).toEqual(["Tab", "Enter", "Tab"]);
  });

  it("probes a portal dialog appended to the body when its trigger is in scope", async () => {
    dialogsPage(
      "portal.html",
      '<section id="area"><button id="share" type="button" aria-haspopup="dialog">Share</button></section>' +
        '<script>document.getElementById("share").addEventListener("click", function () {' +
        ' var d = document.createElement("div"); d.setAttribute("role", "dialog"); d.setAttribute("aria-label", "Share");' +
        " d.innerHTML = \"<button type='button'>Copy link</button>\"; document.body.appendChild(d); d.querySelector(\"button\").focus();" +
        ' d.addEventListener("keydown", function (e) { if (e.key === "Escape") { d.remove(); document.getElementById("share").focus(); } });' +
        "});</script>",
    );
    const { result } = await run("portal.html", { scope: "#area" });
    expect(result.issues).toEqual([]);
    expect(actions(result)).not.toContain("Dialog name could not be read");
    expect(judged(result)).toEqual([
      ['Enter on "Share"', "pass"],
      ["Escape", "pass"],
      ["Focus after closing with Escape", "pass"],
    ]);
  });

  it("an iframe inside a modal counts as inside the dialog", async () => {
    const heard: string[] = [];
    const driver = new WidgetDriver({
      speech: (_key, simulated) => {
        heard.push(simulated);
        return undefined;
      },
    });
    dialogsPage(
      "frame.html",
      '<button id="map" type="button" aria-haspopup="dialog" onclick="document.getElementById(\'map-dlg\').showModal()">Map</button>' +
        '<dialog id="map-dlg" aria-label="Map"><iframe aria-label="Map frame" srcdoc="<button>Zoom</button>"></iframe>' +
        '<button type="button" onclick="this.closest(\'dialog\').close()">Done</button></dialog>',
    );
    const { result } = await run("frame.html", { driver });
    expect(result.issues.filter((i) => i.ruleId === "dialog-focus-escapes")).toEqual([]);
    expect(result.transcript.find((s) => s.action.endsWith('in dialog "Map"'))?.result).toBe("pass");
    expect(heard).toContain("Map frame");
  });
});

// A plain button with no aria-haspopup/aria-controls that opens a native modal.
const PLAIN_DIALOG =
  '<button id="open" type="button" onclick="document.getElementById(\'settings\').showModal()">Open Dialog</button>' +
  '<dialog id="settings" aria-labelledby="settings-title"><h2 id="settings-title">Settings</h2>' +
  '<label>Email <input type="email" autofocus></label>' +
  '<button type="button" onclick="this.closest(\'dialog\').close()">Close</button></dialog>';
const FULL_PROBE = ["Tab", "Enter", "Tab", "Tab", "Tab", "Tab", "Shift+Tab", "Shift+Tab", "Shift+Tab", "Shift+Tab", "Escape"];
const FULL_JUDGED = [
  ['Enter on "Open Dialog"', "pass"],
  ['Tab 4 times and Shift+Tab 4 times in dialog "Settings"', "pass"],
  ["Escape", "pass"],
  ["Focus after closing with Escape", "pass"],
];

describe("runWidgetsCheck: explicit dialog triggers", { timeout: 60_000 }, () => {
  it("a plain button is not probed without dialogTriggers and is fully probed with it", async () => {
    dialogsPage("plain.html", PLAIN_DIALOG);
    const without = await run("plain.html");
    expect(actions(without.result)).toEqual(["No disclosures, tabs, dialogs, menus, comboboxes, listbox buttons, toggles, radio groups or selects found"]);
    expect(without.driver.presses).toEqual([]);

    const { result, driver } = await run("plain.html", { dialogTriggers: ["#open"] });
    expect(result.status).toBe("completed");
    expect(result.issues).toEqual([]);
    expect(judged(result)).toEqual(FULL_JUDGED);
    expect(driver.presses).toEqual(FULL_PROBE);
  });

  it("skips selectors that match no visible element, several elements, or are invalid", async () => {
    dialogsPage(
      "explicit-matches.html",
      '<button class="twin" type="button">Open A</button><button class="twin" type="button">Open B</button>' +
        '<button id="ghost" type="button" hidden>Ghost</button>',
    );
    const { result, driver } = await run("explicit-matches.html", { dialogTriggers: ["#nope", ".twin", "#ghost", "[["] });
    expect(actions(result)).toEqual([
      'Dialog trigger "#nope" matched 0 elements; skipped',
      'Dialog trigger ".twin" matched 2 elements; skipped',
      'Dialog trigger "#ghost" matched 0 elements; skipped',
      'Dialog trigger "[[" is not a valid CSS selector; skipped',
      "No disclosures, tabs, dialogs, menus, comboboxes, listbox buttons, toggles, radio groups or selects found",
    ]);
    expect(result.transcript.every((s) => s.result === "info")).toBe(true);
    expect(driver.presses).toEqual([]);
  });

  it("skips an explicit trigger whose name suggests a side effect", async () => {
    dialogsPage("explicit-side-effect.html", '<button id="wipe" type="button" onclick="fetch(\'/wiped\')">Delete everything</button>');
    const { result, driver } = await run("explicit-side-effect.html", { dialogTriggers: ["#wipe"] });
    expect(actions(result)).toEqual(["Skipped: name suggests a side effect"]);
    expect(driver.presses).toEqual([]);
    expect(server.requests.map((r) => r.path)).not.toContain("/wiped");
  });

  it("closes a modal open at load before the trigger, probes it, and restores the page with the modal open", async () => {
    dialogsPage(
      "explicit-at-load.html",
      '<dialog id="welcome" aria-labelledby="welcome-title"><h2 id="welcome-title">Welcome</h2>' +
        '<button type="button" onclick="this.closest(\'dialog\').close()">Got it</button></dialog>' +
        PLAIN_DIALOG +
        '<script>document.getElementById("welcome").showModal();</script>',
    );
    const driver = new WidgetDriver();
    let original = "";
    const result = await withSession({ url: server.url("explicit-at-load.html"), driver, headless: true }, async (s) => {
      original = await s.page.content();
      expect(await s.page.evaluate(() => document.getElementById("welcome")?.matches(":modal"))).toBe(true);
      const out = await runWidgetsCheck(s, { dialogTriggers: ["#open"] });
      expect(await s.page.content()).toBe(original);
      expect(await s.page.evaluate(() => document.getElementById("welcome")?.matches(":modal"))).toBe(true);
      return out;
    });
    expect(result.issues).toEqual([]);
    expect(actions(result).slice(0, 3)).toEqual([
      "1 dialog open at load (name checked only)",
      "Dialog open at load",
      "Closed the dialog open at load to reach the trigger",
    ]);
    expect(judged(result)).toEqual([["Dialog open at load", "pass"], ...FULL_JUDGED]);
    expect(driver.presses).toEqual(FULL_PROBE);
  });

  it("skips a trigger behind a modal open at load that Escape does not close", async () => {
    dialogsPage(
      "explicit-stuck.html",
      '<div id="gate" role="dialog" aria-modal="true" aria-label="Age check"><button type="button">Confirm</button></div>' + PLAIN_DIALOG,
    );
    const { result, driver } = await run("explicit-stuck.html", { dialogTriggers: ["#open"] });
    expect(actions(result)).toContain("Trigger is behind an open dialog that could not be closed; skipped");
    expect(actions(result)).not.toContain('Enter on "Open Dialog"');
    expect(driver.presses).toEqual([]);
  });

  it("puts explicit triggers first, dedupes them with detected ones and caps the total at 5", async () => {
    const range = Array.from({ length: 6 }, (_, k) => k + 1);
    dialogsPage(
      "explicit-cap.html",
      range.map((n) => `<button id="o${n}" type="button" aria-haspopup="dialog">Open ${n}</button>`).join("") +
        '<button id="extra" type="button">Extra</button>',
    );
    const { result } = await run("explicit-cap.html", { dialogTriggers: ["#o6", "#extra"] });
    expect(actions(result)[0]).toBe("Checked the first 5 of 7 dialog triggers");
    expect(actions(result).filter((a) => a.startsWith("Enter on "))).toEqual([
      'Enter on "Open 6"',
      'Enter on "Extra"',
      'Enter on "Open 1"',
      'Enter on "Open 2"',
      'Enter on "Open 3"',
    ]);
  });
});
