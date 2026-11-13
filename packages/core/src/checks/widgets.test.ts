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

async function run(name: string, opts: { scope?: string; driver?: WidgetDriver } = {}): Promise<{ result: CheckResult; driver: WidgetDriver }> {
  const driver = opts.driver ?? new WidgetDriver();
  const result = await withSession(
    { url: server.url(name), driver, headless: true, ...(opts.scope !== undefined && { scope: opts.scope }) },
    (s) => runWidgetsCheck(s),
  );
  return { result, driver };
}

function widgetsPage(name: string, body: string): void {
  server.pages.set(name, `<!doctype html><html lang="en"><head><title>Widgets</title></head><body><main>${body}</main></body></html>`);
}

const bySelector = (result: CheckResult) =>
  result.issues.map((i) => [i.ruleId, i.element?.selector]).sort((a, b) => String(a).localeCompare(String(b)));
const actions = (result: CheckResult) => result.transcript.map((s) => s.action);
const judged = (result: CheckResult) => result.transcript.filter((s) => s.result !== "info").map((s) => [s.action, s.result]);

// Enter is ignored; Space toggles aria-expanded and the panel.
const SPACE_ONLY =
  '<div id="faq" role="button" tabindex="0" aria-expanded="false" aria-controls="faq-panel">Questions</div><div id="faq-panel" hidden>Answers</div>' +
  "<script>var b = document.getElementById('faq'); b.addEventListener('keydown', function (e) { if (e.key !== ' ') return; e.preventDefault();" +
  " var open = b.getAttribute('aria-expanded') === 'true'; b.setAttribute('aria-expanded', String(!open)); document.getElementById('faq-panel').hidden = open; });</script>";

describe("runWidgetsCheck", { timeout: 60_000 }, () => {
  it("good page: disclosures and tabs pass with no issues", async () => {
    const { result, driver } = await run("widgets-good.html");
    expect(result.status).toBe("completed");
    expect(result.issues).toEqual([]);
    expect(judged(result)).toEqual([
      ['Enter on "Shipping details"', "pass"],
      ['Enter on "Return policy"', "pass"],
      ['Tab to tab "Mobile"', "pass"],
      ['ArrowRight on tab "Mobile"', "pass"],
    ]);
    expect(actions(result)).toContain('Enter on "Shipping details" (restore)');
    expect(actions(result)).toContain("ArrowLeft (restore)");
    expect(driver.presses).toEqual(["Tab", "Enter", "Enter", "Tab", "Enter", "Enter", "Tab", "ArrowRight", "ArrowLeft"]);
    expect(driver.waits).toBe(3);
  });

  it("bad page: the exact rule ids per element", async () => {
    const { result } = await run("widgets-bad.html");
    expect(result.status).toBe("completed");
    expect(bySelector(result)).toEqual([
      ["tabs-arrow-keys", "#no-arrows"],
      ["tabs-selected-not-announced", "#tab-plus"],
      ["widget-expanded-not-announced", "#no-expanded"],
      ["widget-expanded-not-announced", "#stale"],
    ]);
    const message = (ruleId: string, selector: string) =>
      result.issues.find((i) => i.ruleId === ruleId && i.element?.selector === selector)?.message;
    expect(message("widget-expanded-not-announced", "#stale")).toBe(
      'After Enter on "Delivery options", the content it controls was shown but aria-expanded stayed "false".',
    );
    expect(message("widget-expanded-not-announced", "#no-expanded")).toBe(
      '"Filters" shows the content it controls but has no aria-expanded, so its state is not announced.',
    );
    expect(message("tabs-selected-not-announced", "#tab-plus")).toBe(
      'Tab "Plus" looks selected but has no aria-selected="true", so NVDA cannot say "selected".',
    );
    expect(result.issues.find((i) => i.ruleId === "tabs-arrow-keys")).toMatchObject({
      outcome: "advisory",
      message: 'ArrowRight did not move focus from tab "Phones" to another tab.',
    });
    // Click-only control: no state or visibility change, so only an info step (keyboard operability is tabOrder's job).
    expect(result.transcript).toContainEqual(
      expect.objectContaining({ action: "No change after Enter or Space", element: expect.objectContaining({ selector: "#click-only" }) }),
    );
    expect(actions(result)).toContain("Arrow key moved focus without selecting the tab (manual activation)");
  });

  it("Enter ignored but Space works: no issue when the new state is announced", async () => {
    widgetsPage("space-only.html", SPACE_ONLY);
    const { result, driver } = await run("space-only.html");
    expect(result.issues).toEqual([]);
    expect(actions(result)).toEqual(['Enter on "Questions"', 'Space on "Questions"', 'Space on "Questions" (restore)']);
    expect(judged(result)).toEqual([['Space on "Questions"', "pass"]]);
    expect(driver.presses).toEqual(["Tab", "Enter", "Space", "Space"]);
    expect(driver.listens).toBe(0);
  });

  it("aria-expanded changes but NVDA does not say the new state", async () => {
    widgetsPage("space-silent.html", SPACE_ONLY);
    const driver = new WidgetDriver({ speech: (key) => (key === "Space" ? [] : undefined) });
    const { result } = await run("space-silent.html", { driver });
    expect(bySelector(result)).toEqual([["widget-expanded-not-announced", "#faq"]]);
    expect(result.issues[0]).toMatchObject({
      message: 'NVDA did not say "expanded" after Space on "Questions".',
      actual: "nothing spoken",
      stepsToReproduce: ["Open the page in Chrome with NVDA running", 'Tab to "Questions"', "Press Space", 'NVDA does not say "expanded"'],
    });
    expect(judged(result)).toEqual([['Space on "Questions"', "fail"]]);
  });

  it("'expanded' spoken only after the press returned: heard by listen, no issue, shown in the transcript", async () => {
    widgetsPage("space-late.html", SPACE_ONLY);
    const driver = new WidgetDriver({
      speech: (key) => (key === "Space" ? [] : undefined),
      late: (key, simulated) => (key === "Space" ? [simulated] : undefined),
    });
    const { result } = await run("space-late.html", { driver });
    expect(result.issues).toEqual([]);
    expect(judged(result)).toEqual([['Space on "Questions"', "pass"]]);
    expect(result.transcript.find((s) => s.action === 'Space on "Questions"' && s.result === "pass")?.spoken).toBe("Questions, button, expanded");
    expect(driver.listens).toBe(1);
  });

  it("late speech without 'expanded' still raises widget-expanded-not-announced", async () => {
    widgetsPage("space-late-silent.html", SPACE_ONLY);
    const driver = new WidgetDriver({
      speech: (key) => (key === "Space" ? [] : undefined),
      late: (key) => (key === "Space" ? ["Questions"] : undefined),
    });
    const { result } = await run("space-late-silent.html", { driver });
    expect(bySelector(result)).toEqual([["widget-expanded-not-announced", "#faq"]]);
    expect(result.issues[0]).toMatchObject({ actual: 'NVDA said "Questions"' });
    expect(driver.listens).toBe(1);
  });

  it("tabs: a selected tab without 'selected' in the focus speech, and an arrow-selected tab likewise", async () => {
    const driver = new WidgetDriver({
      speech: (key, simulated) => (key === "Tab" || key === "ArrowRight" ? [simulated.replace(", selected", "")] : undefined),
    });
    const { result } = await run("widgets-good.html", { driver, scope: "#plans" });
    expect(bySelector(result)).toEqual([
      ["tabs-selected-not-announced", "#tab-internet"],
      ["tabs-selected-not-announced", "#tab-mobile"],
    ]);
    expect(result.issues.find((i) => i.element?.selector === "#tab-mobile")?.message).toBe(
      'Tab "Mobile" is selected but NVDA did not say "selected".',
    );
    expect(result.issues.find((i) => i.element?.selector === "#tab-internet")?.message).toBe(
      'ArrowRight selected tab "Internet" but NVDA did not say "selected".',
    );
  });

  it.each([
    { key: "Tab", late: ["selected"], issues: [] },
    { key: "Tab", late: ["Mobile"], issues: [["tabs-selected-not-announced", "#tab-mobile"]] },
    { key: "ArrowRight", late: ["selected"], issues: [] },
    { key: "ArrowRight", late: ["Internet"], issues: [["tabs-selected-not-announced", "#tab-internet"]] },
  ])("tabs: 'selected' missing after $key, late speech $late", async ({ key, late, issues }) => {
    const driver = new WidgetDriver({
      speech: (k, simulated) => (k === key ? [simulated.replace(", selected", "")] : undefined),
      late: (k) => (k === key ? late : undefined),
    });
    const { result } = await run("widgets-good.html", { driver, scope: "#plans" });
    expect(bySelector(result)).toEqual(issues);
    expect(driver.listens).toBe(1);
  });

  it("late speech budget: once spent, later elements are judged without listening and one info step says so", async () => {
    const button = (n: number) =>
      `<button id="d${n}" type="button" aria-expanded="false" onclick="this.setAttribute('aria-expanded', String(this.getAttribute('aria-expanded') !== 'true'))">Section ${n}</button>`;
    widgetsPage("budget.html", [1, 2, 3].map(button).join(""));
    class SlowListen extends WidgetDriver {
      override async listen() {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return super.listen();
      }
    }
    const driver = new SlowListen({ speech: (key) => (key === "Enter" ? [] : undefined) });
    const result = await withSession({ url: server.url("budget.html"), driver, headless: true }, (s) =>
      runWidgetsCheck(s, { lateSpeechBudgetMs: 1 }),
    );
    expect(bySelector(result)).toEqual([
      ["widget-expanded-not-announced", "#d1"],
      ["widget-expanded-not-announced", "#d2"],
      ["widget-expanded-not-announced", "#d3"],
    ]);
    expect(driver.listens).toBe(1);
    expect(actions(result).filter((a) => a === "Late speech budget used up; later announcements checked without waiting")).toHaveLength(1);
  });

  it("NVDA keeps the arrow key (browse mode) but the page handles it: info step, no issue", async () => {
    const driver = new WidgetDriver({ swallow: new Set(["ArrowRight", "ArrowLeft"]) });
    const { result } = await run("widgets-good.html", { driver, scope: "#plans" });
    expect(result.issues).toEqual([]);
    expect(actions(result)).toEqual([
      'Tab to tab "Mobile"',
      'ArrowRight on tab "Mobile"',
      "Arrow key did not reach the page through NVDA (browse mode)",
    ]);
    expect(result.transcript[1]?.result).toBe("info");
    expect(driver.presses).toEqual(["Tab", "ArrowRight"]);
  });

  it("caps at 10 disclosures and 5 tab lists", async () => {
    const button = (n: number) =>
      `<button id="d${n}" type="button" aria-expanded="false" onclick="this.setAttribute('aria-expanded', String(this.getAttribute('aria-expanded') !== 'true'))">Section ${n}</button>`;
    const tablist = (n: number) =>
      `<div id="t${n}" role="tablist" aria-label="List ${n}"><button type="button" role="tab" aria-selected="true">A${n}</button>` +
      `<button type="button" role="tab" aria-selected="false" tabindex="-1">B${n}</button></div>`;
    const range = (n: number) => Array.from({ length: n }, (_, k) => k + 1);
    widgetsPage("many.html", range(12).map(button).join("") + range(6).map(tablist).join(""));
    const { result } = await run("many.html");
    expect(actions(result).slice(0, 2)).toEqual(["Checked the first 10 of 12 disclosures", "Checked the first 5 of 6 tab lists"]);
    expect(actions(result).filter((a) => /^Enter on "Section \d+"$/.test(a))).toHaveLength(10);
    expect(actions(result).filter((a) => a.startsWith("Tab to tab"))).toHaveLength(5);
  });

  it("respects the scope", async () => {
    const { result, driver } = await run("widgets-bad.html", { scope: "#no-arrows" });
    expect(bySelector(result)).toEqual([["tabs-arrow-keys", "#no-arrows"]]);
    expect(actions(result).some((a) => a.startsWith("Enter on"))).toBe(false);
    expect(driver.presses).toEqual(["Tab", "ArrowRight"]);
  });

  it("no widgets to probe: one info step, no key presses, no reload", async () => {
    widgetsPage("plain.html", "<p>Nothing to open.</p><button type=\"button\">Save</button>");
    const { result, driver } = await run("plain.html");
    expect(result.transcript).toEqual([
      {
        index: 0,
        checkId: "widgets",
        action: "No disclosures, tabs, dialogs, menus, comboboxes, listbox buttons, toggles, radio groups or selects found",
        spoken: "",
        result: "info",
      },
    ]);
    expect(driver.presses).toEqual([]);
    expect(driver.focusCalls).toBe(1);
  });

  it("controls inside open shadow roots: one info step with the count, nothing probed", async () => {
    widgetsPage(
      "shadow.html",
      "<bell-opt-in></bell-opt-in><bell-note></bell-note>" +
        "<script>customElements.define('bell-opt-in', class extends HTMLElement { connectedCallback() {" +
        " this.attachShadow({ mode: 'open' }).innerHTML = '<label><input type=\"checkbox\"> Email me offers</label>'; } });" +
        " customElements.define('bell-note', class extends HTMLElement { connectedCallback() {" +
        " this.attachShadow({ mode: 'open' }).innerHTML = '<p>Just text</p>'; } });</script>",
    );
    const { result, driver } = await run("shadow.html");
    expect(result.transcript.map((s) => [s.action, s.result])).toEqual([
      ["1 shadow DOM component(s) contain controls that were not probed", "info"],
      ["No disclosures, tabs, dialogs, menus, comboboxes, listbox buttons, toggles, radio groups or selects found", "info"],
    ]);
    expect(driver.presses).toEqual([]);

    widgetsPage("no-shadow.html", '<label><input type="checkbox"> Email me offers</label>');
    const without = await run("no-shadow.html");
    expect(actions(without.result).some((a) => a.includes("shadow DOM"))).toBe(false);
  });

  it("restores the original page once and re-syncs the screen reader", async () => {
    let original = "";
    const driver = new WidgetDriver();
    const result = await withSession({ url: server.url("widgets-good.html"), driver, headless: true }, async (s) => {
      original = await s.page.content();
      const out = await runWidgetsCheck(s);
      expect(await s.page.content()).toBe(original);
      return out;
    });
    expect(result.status).toBe("completed");
    expect(original).toContain('id="shipping-panel" hidden');
    // withSession's own call plus one reload.
    expect(driver.focusCalls).toBe(2);
  });

  it("removes the request guard and restores the page even when the probe throws, keeping issues found so far", async () => {
    const driver = new WidgetDriver({ failOn: "ArrowRight" });
    const result = await withSession({ url: server.url("widgets-bad.html"), driver, headless: true }, async (s) => {
      const original = await s.page.content();
      const out = await runWidgetsCheck(s);
      expect(await s.page.content()).toBe(original);
      const status = await s.page.evaluate(() => fetch("/save", { method: "POST" }).then((r) => r.status));
      expect(status).toBe(200);
      return out;
    });
    expect(result.status).toBe("completed");
    expect(result.transcript.at(-1)).toMatchObject({ action: "Widget probe stopped: NVDA went away", result: "info" });
    expect(bySelector(result)).toEqual([
      ["widget-expanded-not-announced", "#no-expanded"],
      ["widget-expanded-not-announced", "#stale"],
    ]);
    expect(server.requests.filter((r) => r.method === "POST").map((r) => r.path)).toEqual(["/save"]);
    expect(driver.focusCalls).toBe(2);
  });

  it("blocks a disclosure link's navigation and keeps URLs out of messages and the transcript", async () => {
    widgetsPage(
      "urls.html",
      '<button id="leak" type="button" aria-expanded="false" aria-controls="leak-panel" onclick="var p = document.getElementById(\'leak-panel\'); p.hidden = !p.hidden">' +
        "Open https://example.com/help?token=secret</button><div id=\"leak-panel\" hidden>Help</div>" +
        '<a id="more" href="/elsewhere.html" aria-expanded="false">More plans</a>',
    );
    const { result } = await run("urls.html");
    expect(bySelector(result)).toEqual([["widget-expanded-not-announced", "#leak"]]);
    expect(result.issues[0]?.message).toBe(
      'After Enter on "Open https://example.com/help", the content it controls was shown but aria-expanded stayed "false".',
    );
    expect(actions(result)).toContain('"More plans" tried to navigate (blocked)');
    expect(server.requests.map((r) => r.path)).not.toContain("/elsewhere.html");
    // Element snippets are excluded: they carry the page's own markup.
    const text = JSON.stringify({
      issues: result.issues.map((i) => [i.message, i.expected, i.actual, i.stepsToReproduce]),
      transcript: result.transcript.map((s) => [s.action, s.spoken, s.expected]),
    });
    expect(text).not.toContain("token");
    expect(text).not.toContain("127.0.0.1");
  });

  it("focus moved after Enter with no state change: no Space press, no issue, page restored", async () => {
    widgetsPage(
      "focus-away.html",
      '<button id="help" type="button" aria-expanded="false" onclick="document.getElementById(\'chat\').focus()">Help</button>' +
        '<input id="chat" aria-label="Chat">',
    );
    const { result, driver } = await run("focus-away.html");
    expect(result.issues).toEqual([]);
    expect(actions(result)).toEqual(['Enter on "Help"', "Focus moved away after Enter"]);
    expect(judged(result)).toEqual([]);
    expect(driver.presses).toEqual(["Tab", "Enter"]);
    // withSession's own call, the restore after the probe, and the final reload.
    expect(driver.focusCalls).toBe(3);
  });

  it("aria-expanded flips and focus moves into a modal: info only, and the page is restored before the next probe", async () => {
    widgetsPage(
      "modal.html",
      '<button id="chat" type="button" aria-expanded="false" onclick="this.setAttribute(\'aria-expanded\', \'true\'); document.getElementById(\'dlg\').showModal()">Chat with us</button>' +
        '<dialog id="dlg"><button type="button">Close</button></dialog>' +
        '<button id="more" type="button" aria-expanded="false" onclick="this.setAttribute(\'aria-expanded\', String(this.getAttribute(\'aria-expanded\') !== \'true\'))">More</button>',
    );
    const { result, driver } = await run("modal.html");
    expect(result.issues).toEqual([]);
    // Without the restore the modal makes "More" inert and it could not be reached.
    expect(actions(result)).toEqual(['Enter on "Chat with us"', "Focus moved into the content", 'Enter on "More"', 'Enter on "More" (restore)']);
    expect(judged(result)).toEqual([['Enter on "More"', "pass"]]);
    expect(driver.presses).toEqual(["Tab", "Enter", "Tab", "Enter", "Enter"]);
    expect(driver.focusCalls).toBe(3);
  });

  it("hash-only link disclosure: page content and URL are restored", async () => {
    widgetsPage(
      "hash.html",
      '<a id="toggle" href="#panel" aria-expanded="false" onclick="this.setAttribute(\'aria-expanded\', \'true\'); document.getElementById(\'panel\').hidden = false">Show more</a>' +
        '<div id="panel" hidden>More text</div>',
    );
    const url = server.url("hash.html");
    let original = "";
    const result = await withSession({ url, driver: new WidgetDriver(), headless: true }, async (s) => {
      original = await s.page.content();
      const out = await runWidgetsCheck(s);
      expect(s.page.url()).toBe(url);
      expect(await s.page.content()).toBe(original);
      return out;
    });
    expect(result.status).toBe("completed");
    expect(result.issues).toEqual([]);
    expect(original).toContain('id="panel" hidden');
  });

  it("blocks a POST sent shortly after each press, including the restore press before the final reload", async () => {
    widgetsPage(
      "delayed-post.html",
      '<button id="opts" type="button" aria-expanded="false" onclick="this.setAttribute(\'aria-expanded\', String(this.getAttribute(\'aria-expanded\') !== \'true\'));' +
        " setTimeout(function () { fetch('/save', { method: 'POST' }).catch(function () {}); }, 200)\">Options</button>",
    );
    const { result } = await run("delayed-post.html");
    expect(result.status).toBe("completed");
    expect(result.issues).toEqual([]);
    expect(server.requests.filter((r) => r.method !== "GET" && r.method !== "HEAD")).toEqual([]);
  });

  it("max-height:0 accordions count as hidden", async () => {
    const toggle = "var p = document.getElementById(this.getAttribute('aria-controls')); p.style.maxHeight = p.style.maxHeight === '0px' ? '200px' : '0px'";
    widgetsPage(
      "accordion.html",
      `<button id="acc" type="button" aria-expanded="false" aria-controls="acc-panel" onclick="${toggle}">Coverage</button>` +
        '<div id="acc-panel" style="max-height: 0px; overflow: hidden"><p>Canada-wide.</p></div>' +
        `<button id="areas" type="button" aria-controls="areas-panel" onclick="${toggle}">Areas</button>` +
        '<div id="areas-panel" style="max-height: 0px; overflow: hidden"><p>Ontario and Quebec.</p></div>',
    );
    const { result } = await run("accordion.html");
    expect(bySelector(result)).toEqual([
      ["widget-expanded-not-announced", "#acc"],
      ["widget-expanded-not-announced", "#areas"],
    ]);
    expect(result.issues.find((i) => i.element?.selector === "#acc")?.message).toBe(
      'After Enter on "Coverage", the content it controls was shown but aria-expanded stayed "false".',
    );
  });

  it("aria-controls without aria-expanded: only enabled buttons whose target starts hidden; side-effect names skipped", async () => {
    const toggle = "var p = document.getElementById(this.getAttribute('aria-controls')); p.hidden = !p.hidden";
    widgetsPage(
      "candidates.html",
      '<button id="del" type="button" aria-expanded="false" aria-controls="confirm">Delete account</button><div id="confirm" hidden>Sure?</div>' +
        '<button id="refresh" type="button" aria-controls="cart">Refresh cart</button><div id="cart"><p>2 items</p></div>' +
        '<button id="tips" type="button" aria-controls="tips-panel" aria-disabled="true">Tips</button><div id="tips-panel" hidden>Tip</div>' +
        '<button id="faq" type="button" aria-controls="faq-panel" disabled>FAQ</button><div id="faq-panel" hidden>Q</div>' +
        `<button id="filters" type="button" aria-controls="filters-panel" onclick="${toggle}">Filters</button><div id="filters-panel" hidden>Price</div>`,
    );
    const { result, driver } = await run("candidates.html");
    expect(bySelector(result)).toEqual([["widget-expanded-not-announced", "#filters"]]);
    expect(result.transcript[0]).toMatchObject({
      action: "Skipped: name suggests a side effect",
      element: expect.objectContaining({ selector: "#del" }),
      result: "info",
    });
    expect(actions(result)).toEqual(["Skipped: name suggests a side effect", 'Enter on "Filters"', 'Enter on "Filters" (restore)']);
    expect(driver.presses).toEqual(["Tab", "Enter", "Enter"]);
  });

  it("tabs: only a whole class name on exactly one tab counts as selected", async () => {
    widgetsPage(
      "class-names.html",
      '<div id="partial" role="tablist" aria-label="Partial">' +
        '<button type="button" role="tab" class="tab active-indicator">Alpha</button><button type="button" role="tab" class="tab not-selected">Beta</button></div>' +
        '<div id="two" role="tablist" aria-label="Two">' +
        '<button type="button" role="tab" class="active">Gamma</button><button type="button" role="tab" class="active">Delta</button></div>',
    );
    const { result } = await run("class-names.html");
    expect(result.issues.filter((i) => i.ruleId === "tabs-selected-not-announced")).toEqual([]);
    expect(result.transcript.filter((s) => s.action.startsWith("Tab to tab")).map((s) => [s.action, s.result])).toEqual([
      ['Tab to tab "Alpha"', "info"],
      ['Tab to tab "Gamma"', "info"],
    ]);
  });

  it("tabs: a class-selected tab that NVDA announces as selected is not an issue", async () => {
    const driver = new WidgetDriver({ speech: (key, simulated) => (key === "Tab" ? [`${simulated}, selected`] : undefined) });
    const { result } = await run("widgets-bad.html", { driver, scope: "#class-tabs" });
    expect(result.issues).toEqual([]);
    expect(result.transcript[0]).toMatchObject({ action: 'Tab to tab "Plus"', result: "pass" });
  });
});
