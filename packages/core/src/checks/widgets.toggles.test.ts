import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withSession } from "../runner/session.js";
import { startFixtureServer, type FixtureServer } from "../testing/fixtureServer.js";
import { WidgetDriver } from "../testing/widgetDriver.js";
import type { CheckResult } from "../types.js";
import { runWidgetsCheck } from "./widgets.js";
import { SIDE_EFFECT_NAME } from "./widgetsShared.js";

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
  /** Options activated, and Enter/Space pressed on an option, as counted by the page (0 when it has no hooks). */
  activated: number;
  forbiddenKeys: number;
  restored: boolean;
  /** Native checkbox and radio `.checked` by id; page.content() does not reflect it. */
  checked: Record<string, boolean>;
}

async function run(name: string, opts: { scope?: string; driver?: WidgetDriver } = {}): Promise<Run> {
  const driver = opts.driver ?? new WidgetDriver();
  return withSession({ url: server.url(name), driver, headless: true, ...(opts.scope !== undefined && { scope: opts.scope }) }, async (s) => {
    const original = await s.page.content();
    const result = await runWidgetsCheck(s);
    const counts = await s.page.evaluate(() => [Number(sessionStorage.getItem("activated") ?? 0), Number(sessionStorage.getItem("forbidden-keys") ?? 0)]);
    const checked = await s.page.evaluate(() =>
      Object.fromEntries(Array.from(document.querySelectorAll<HTMLInputElement>('input[type="checkbox"][id], input[type="radio"][id]'), (i) => [i.id, i.checked])),
    );
    return { result, driver, activated: counts[0] ?? -1, forbiddenKeys: counts[1] ?? -1, restored: (await s.page.content()) === original, checked };
  });
}

function togglesPage(name: string, body: string): void {
  server.pages.set(name, `<!doctype html><html lang="en"><head><title>Toggles</title></head><body><main>${body}</main></body></html>`);
}

const bySelector = (result: CheckResult) =>
  result.issues.map((i) => [i.ruleId, i.element?.selector]).sort((a, b) => String(a).localeCompare(String(b)));
const actions = (result: CheckResult) => result.transcript.map((s) => s.action);
const judged = (result: CheckResult) => result.transcript.filter((s) => s.result !== "info").map((s) => [s.action, s.result]);
const message = (result: CheckResult, ruleId: string, selector: string) =>
  result.issues.find((i) => i.ruleId === ruleId && i.element?.selector === selector)?.message;
const notRestored = (result: CheckResult) => actions(result).filter((a) => / not restored; page reloaded$/.test(a));
const ORIGINAL_CHECKED = { news: false, "speed-50": true, "speed-500": false };

describe("runWidgetsCheck: toggles, radio groups and listbox buttons", { timeout: 90_000 }, () => {
  it("good controls: every probe passes, states are put back, no option is activated", async () => {
    const { result, driver, activated, forbiddenKeys, restored, checked } = await run("widgets-toggles.html", { scope: "#good" });
    expect(result.status).toBe("completed");
    expect(result.issues).toEqual([]);
    expect(judged(result)).toEqual([
      ['Enter on "Language English"', "pass"],
      ['Option "French" highlighted in "Language English"', "pass"],
      ['Space on check box "Email me offers"', "pass"],
      ['Space on switch "Dark mode"', "pass"],
      ['Space on toggle button "Mute"', "pass"],
      ['ArrowDown on radio button "50 Mbps"', "pass"],
    ]);
    expect(actions(result)).toContain("Escape: the list closed and focus returned to the button");
    expect(actions(result)).toContain('Space on check box "Email me offers" (restore)');
    expect(actions(result)).toContain("ArrowUp (restore)");
    expect(notRestored(result)).toEqual([]);
    // Listbox: Tab, Enter, ArrowDown, Escape; each toggle: Tab, Space, Space; radios: Tab, ArrowDown, ArrowUp. No Enter or Space on a radio.
    expect(driver.presses).toEqual([
      "Tab", "Enter", "ArrowDown", "Escape",
      "Tab", "Space", "Space",
      "Tab", "Space", "Space",
      "Tab", "Space", "Space",
      "Tab", "ArrowDown", "ArrowUp",
    ]);
    expect(activated).toBe(0);
    expect(forbiddenKeys).toBe(0);
    expect(restored).toBe(true);
    expect(checked).toEqual(ORIGINAL_CHECKED);
  });

  it("bad controls: the exact rule ids per element", async () => {
    const { result, driver, activated, forbiddenKeys } = await run("widgets-toggles.html", { scope: "#bad" });
    expect(result.status).toBe("completed");
    expect(bySelector(result)).toEqual([
      ["radio-arrow-keys", "#tip-small"],
      ["toggle-state-not-changed", "#dead-check"],
      ["widget-expanded-not-announced", "#size"],
    ]);
    expect(message(result, "toggle-state-not-changed", "#dead-check")).toBe('Pressing Space on check box "Paperless billing" did not change its state.');
    expect(result.issues.find((i) => i.ruleId === "toggle-state-not-changed")).toMatchObject({
      outcome: "fail",
      wcag: ["2.1.1", "4.1.2"],
      actual: 'the state stays "not checked"',
    });
    expect(message(result, "radio-arrow-keys", "#tip-small")).toBe(
      'ArrowDown did not move focus and selection from radio button "Small tip" to another radio button in its group.',
    );
    expect(result.issues.find((i) => i.ruleId === "radio-arrow-keys")).toMatchObject({ outcome: "fail", wcag: ["2.1.1"], actual: "focus stays on the same radio button" });
    expect(message(result, "widget-expanded-not-announced", "#size")).toBe(
      '"Size Medium" opened its list but has no aria-expanded, so its state is not announced.',
    );
    expect(judged(result)).toContainEqual(['Option "Large" highlighted in "Size Medium"', "pass"]);
    for (const issue of result.issues) expect(issue.transcriptRefs.length).toBeGreaterThan(0);
    expect(driver.presses).toEqual(["Tab", "Enter", "ArrowDown", "Escape", "Tab", "Space", "Tab", "ArrowDown"]);
    expect(activated).toBe(0);
    expect(forbiddenKeys).toBe(0);
  });

  it("switch state changes but NVDA does not say on/off: toggle-state-not-announced, state restored", async () => {
    const driver = new WidgetDriver({ speech: (key, simulated) => (key === "Space" ? [simulated.replace(/, (?:on|off)$/, "")] : undefined) });
    const { result } = await run("widgets-toggles.html", { scope: "#dark", driver });
    expect(bySelector(result)).toEqual([["toggle-state-not-announced", "#dark"]]);
    expect(result.issues[0]).toMatchObject({
      message: 'NVDA did not announce the new state of switch "Dark mode" after Space.',
      expected: '"on"',
      actual: 'NVDA said "Dark mode, switch"',
      stepsToReproduce: ["Open the page in Chrome with NVDA running", 'Tab to "Dark mode"', "Press Space", 'NVDA does not say "on"'],
    });
    expect(judged(result)).toEqual([['Space on switch "Dark mode"', "fail"]]);
    expect(notRestored(result)).toEqual([]);
    // withSession's own call plus the final reload: the second Space restored the state, so no extra reload.
    expect(driver.focusCalls).toBe(2);
  });

  it("switch 'on' spoken only after the press returned: heard by listen, no issue, shown in the transcript", async () => {
    const driver = new WidgetDriver({
      speech: (key, simulated) => (key === "Space" ? [simulated.replace(/, (?:on|off)$/, "")] : undefined),
      late: (key) => (key === "Space" ? ["on"] : undefined),
    });
    const { result } = await run("widgets-toggles.html", { scope: "#dark", driver });
    expect(result.issues).toEqual([]);
    expect(judged(result)).toEqual([['Space on switch "Dark mode"', "pass"]]);
    expect(result.transcript.find((s) => s.action === 'Space on switch "Dark mode"')?.spoken).toBe("Dark mode, switch | on");
    expect(driver.listens).toBe(1);
  });

  it("late speech without on/off still raises toggle-state-not-announced", async () => {
    const driver = new WidgetDriver({
      speech: (key, simulated) => (key === "Space" ? [simulated.replace(/, (?:on|off)$/, "")] : undefined),
      late: (key) => (key === "Space" ? ["Dark mode"] : undefined),
    });
    const { result } = await run("widgets-toggles.html", { scope: "#dark", driver });
    expect(bySelector(result)).toEqual([["toggle-state-not-announced", "#dark"]]);
    expect(result.issues[0]).toMatchObject({ actual: 'NVDA said "Dark mode, switch | Dark mode"' });
    expect(driver.listens).toBe(1);
  });

  it("radio checked by Down Arrow but NVDA does not say its name: toggle-state-not-announced naming what was missing", async () => {
    const driver = new WidgetDriver({ speech: (key) => (key === "ArrowDown" ? ["radio, checked"] : undefined) });
    const { result } = await run("widgets-toggles.html", { scope: "#good fieldset", driver });
    expect(bySelector(result)).toEqual([["toggle-state-not-announced", "#speed-500"]]);
    expect(result.issues[0]).toMatchObject({
      message: 'NVDA did not say the name of radio button "500 Mbps" after ArrowDown.',
      expected: '"500 Mbps"',
    });
    expect(driver.presses).toEqual(["Tab", "ArrowDown", "ArrowUp"]);
  });

  it.each([
    { late: ["500 Mbps, radio, checked"], issues: [], message: undefined },
    {
      late: ["checked"],
      issues: [["toggle-state-not-announced", "#speed-500"]],
      message: 'NVDA did not say the name of radio button "500 Mbps" after ArrowDown.',
    },
  ])("radio name and 'checked' missing after Down Arrow, late speech $late", async ({ late, issues, message }) => {
    const driver = new WidgetDriver({
      speech: (key) => (key === "ArrowDown" ? ["radio"] : undefined),
      late: (key) => (key === "ArrowDown" ? late : undefined),
    });
    const { result } = await run("widgets-toggles.html", { scope: "#good fieldset", driver });
    expect(bySelector(result)).toEqual(issues);
    expect(result.issues[0]?.message).toBe(message);
    expect(driver.listens).toBe(1);
  });

  it.each([
    { missing: "checked", spoken: ["500 Mbps, radio"], msg: 'NVDA did not say "checked" for radio button "500 Mbps" after ArrowDown.', expected: '"checked"' },
    {
      missing: "name and checked",
      spoken: [] as string[],
      msg: 'NVDA did not say the name or "checked" for radio button "500 Mbps" after ArrowDown.',
      expected: '"500 Mbps", "checked"',
    },
  ])("radio announcement missing $missing: message says what was missing", async ({ spoken, msg, expected }) => {
    const driver = new WidgetDriver({ speech: (key) => (key === "ArrowDown" ? spoken : undefined) });
    const { result } = await run("widgets-toggles.html", { scope: "#good fieldset", driver });
    expect(bySelector(result)).toEqual([["toggle-state-not-announced", "#speed-500"]]);
    expect(result.issues[0]).toMatchObject({ message: msg, expected });
  });

  it("ARIA radios reachable by Tab without arrow keys, or focus moving without selection: radio-arrow-keys-missing advisory", async () => {
    togglesPage(
      "radio-advisory.html",
      '<div role="radiogroup" aria-label="Size"><div id="size-s" role="radio" tabindex="0" aria-checked="true">Small</div><div id="size-l" role="radio" tabindex="0" aria-checked="false">Large</div></div>' +
        '<div role="radiogroup" aria-label="Color"><div id="red" role="radio" tabindex="0" aria-checked="true">Red</div><div id="blue" role="radio" tabindex="-1" aria-checked="false">Blue</div></div>' +
        "<script>document.getElementById('red').addEventListener('keydown', function (e) { if (e.key !== 'ArrowDown') return; e.preventDefault(); document.getElementById('blue').focus(); });</script>",
    );
    const { result } = await run("radio-advisory.html");
    expect(bySelector(result)).toEqual([
      ["radio-arrow-keys-missing", "#red"],
      ["radio-arrow-keys-missing", "#size-s"],
    ]);
    for (const issue of result.issues) expect(issue).toMatchObject({ outcome: "advisory", wcag: [] });
    expect(message(result, "radio-arrow-keys-missing", "#size-s")).toBe(
      'ArrowDown did not move focus and selection from radio button "Small" to another radio button in its group.',
    );
    expect(message(result, "radio-arrow-keys-missing", "#red")).toBe(
      'ArrowDown moved focus from radio button "Red" to "Blue" but did not check it; selection does not follow focus.',
    );
  });

  it("native radio: focus moves but the radio is not checked: info only, not judged", async () => {
    togglesPage(
      "radio-native-focus.html",
      '<fieldset><legend>Plan</legend><label><input id="p1" type="radio" name="plan" checked> Basic</label><label><input id="p2" type="radio" name="plan"> Plus</label></fieldset>' +
        "<script>document.getElementById('p1').addEventListener('keydown', function (e) { if (e.key !== 'ArrowDown') return; e.preventDefault(); document.getElementById('p2').focus(); });</script>",
    );
    const { result, driver, checked } = await run("radio-native-focus.html");
    expect(result.issues).toEqual([]);
    expect(judged(result)).toEqual([]);
    expect(actions(result)).toContain('Focus moved to "Plus" but it was not checked; not judged for native radio buttons');
    expect(driver.presses).toEqual(["Tab", "ArrowDown"]);
    expect(checked).toEqual({ p1: true, p2: false });
  });

  it("radio group members outside the scope are ignored", async () => {
    togglesPage(
      "radio-scope.html",
      '<div id="in"><label><input id="in-a" type="radio" name="split" checked> Inside</label></div>' +
        '<label><input id="out-b" type="radio" name="split"> Outside</label>',
    );
    const { result, driver } = await run("radio-scope.html", { scope: "#in" });
    expect(actions(result)).toEqual(["No disclosures, tabs, dialogs, menus, comboboxes, listbox buttons, toggles, radio groups or selects found"]);
    expect(driver.presses).toEqual([]);
  });

  it("switch that saves with a POST before updating: the blocked request means not judged", async () => {
    togglesPage(
      "switch-post.html",
      '<div id="receipts" role="switch" tabindex="0" aria-checked="false">Email receipts</div>' +
        "<script>var s = document.getElementById('receipts');" +
        "function save() { fetch(location.href, { method: 'POST' }).then(function () { s.setAttribute('aria-checked', String(s.getAttribute('aria-checked') !== 'true')); }, function () {}); }" +
        "s.addEventListener('click', save); s.addEventListener('keydown', function (e) { if (e.key !== ' ') return; e.preventDefault(); save(); });</script>",
    );
    const { result, driver } = await run("switch-post.html");
    expect(result.issues).toEqual([]);
    expect(judged(result)).toEqual([]);
    expect(actions(result)).toEqual(['Space on switch "Email receipts"', "State change needs a request that was blocked; not judged"]);
    expect(driver.presses).toEqual(["Tab", "Space"]);
    expect(server.requests.filter((r) => r.method !== "GET")).toEqual([]);
  });

  it("toggle buttons that submit or reset their form are skipped with no key presses", async () => {
    togglesPage(
      "form-toggles.html",
      '<form action="/saved" method="post">' +
        '<button id="bold" aria-pressed="false">Bold</button>' +
        '<input id="clear" type="reset" value="Clear" aria-pressed="false">' +
        '<button id="italic" type="button" aria-pressed="false">Italic</button></form>' +
        "<script>var i = document.getElementById('italic'); i.addEventListener('click', function () { i.setAttribute('aria-pressed', String(i.getAttribute('aria-pressed') !== 'true')); });</script>",
    );
    const { result, driver } = await run("form-toggles.html");
    expect(result.issues).toEqual([]);
    const skipped = result.transcript.filter((s) => s.action === "Skipped: submit/reset button in a form").map((s) => s.element?.selector);
    expect(skipped).toEqual(["#bold", "#clear"]);
    expect(judged(result)).toEqual([['Space on toggle button "Italic"', "pass"]]);
    expect(driver.presses).toEqual(["Tab", "Space", "Space"]);
    expect(server.requests.filter((r) => r.method !== "GET")).toEqual([]);
  });

  it("listbox opens with aria-expanded but NVDA says nothing about it: widget-expanded-not-announced", async () => {
    const driver = new WidgetDriver({ speech: (key) => (key === "Enter" ? ["Language, button"] : undefined) });
    const { result } = await run("widgets-toggles.html", { scope: "#good", driver });
    expect(bySelector(result)).toEqual([["widget-expanded-not-announced", "#lang"]]);
    expect(result.issues[0]).toMatchObject({
      message: 'NVDA did not say "expanded" or read the list after Enter on "Language English".',
      actual: 'NVDA said "Language, button"',
    });
  });

  it("NVDA keeps Space and arrows (browse mode) but the page handles them: info only, states restored by page keys", async () => {
    const driver = new WidgetDriver({ swallow: new Set(["Space", "ArrowDown", "ArrowUp"]) });
    const { result, checked } = await run("widgets-toggles.html", { scope: "#good", driver });
    expect(result.issues).toEqual([]);
    expect(actions(result).filter((a) => a === "Space did not reach the page through NVDA")).toHaveLength(3);
    expect(actions(result)).toContain("Arrow key did not reach the page through NVDA (browse mode)");
    expect(actions(result)).toContain("Down Arrow did not reach the page through NVDA");
    expect(notRestored(result)).toEqual([]);
    expect(checked).toEqual(ORIGINAL_CHECKED);
    expect(driver.presses).toEqual(["Tab", "Enter", "ArrowDown", "Escape", "Tab", "Space", "Tab", "Space", "Tab", "Space", "Tab", "ArrowDown"]);
  });

  it("a checkbox whose second Space does not undo the first: the page is reloaded", async () => {
    togglesPage(
      "one-way.html",
      '<div id="agree" role="checkbox" tabindex="0" aria-checked="false">I agree</div>' +
        "<script>var a = document.getElementById('agree'); a.addEventListener('keydown', function (e) { if (e.key !== ' ') return; e.preventDefault(); a.setAttribute('aria-checked', 'true'); });</script>",
    );
    const { result, driver, restored } = await run("one-way.html");
    expect(result.issues).toEqual([]);
    expect(judged(result)).toEqual([['Space on check box "I agree"', "pass"]]);
    expect(notRestored(result)).toEqual(["State not restored; page reloaded"]);
    // withSession's own call, the restore reload and the final reload.
    expect(driver.focusCalls).toBe(3);
    expect(restored).toBe(true);
  });

  it("side-effect names are skipped with no key presses", async () => {
    togglesPage(
      "side-effects.html",
      '<label><input id="wipe" type="checkbox"> Delete my saved cards</label>' +
        '<button id="unsub" type="button" aria-pressed="false">Unsubscribe</button>' +
        '<label><input type="radio" name="plan" checked> Keep plan</label><label><input type="radio" name="plan"> Cancel my subscription</label>' +
        '<button id="pay" type="button" aria-haspopup="listbox" aria-expanded="false">Pay with</button><ul role="listbox" aria-label="Cards" hidden><li role="option">Visa</li></ul>' +
        '<div role="switch" tabindex="0" aria-checked="false">Autopay</div>',
    );
    const { result, driver } = await run("side-effects.html");
    expect(result.issues).toEqual([]);
    expect(actions(result)).toEqual(Array.from({ length: 5 }, () => "Skipped: name suggests a side effect"));
    expect(driver.presses).toEqual([]);
  });

  it("side-effect names include autopay spellings", () => {
    for (const name of ["Autopay", "Turn on auto-pay", "Auto pay"]) expect(SIDE_EFFECT_NAME.test(name), name).toBe(true);
    expect(SIDE_EFFECT_NAME.test("Autoplay videos")).toBe(false);
  });

  it("caps at 5 toggles and 5 radio groups; single radios and disabled controls are not probed", async () => {
    const range = Array.from({ length: 6 }, (_, k) => k + 1);
    togglesPage(
      "many.html",
      range.map((n) => `<label><input type="checkbox"> Option ${n}</label>`).join("") +
        range.map((n) => `<fieldset><legend>Group ${n}</legend><label><input type="radio" name="g${n}"> A${n}</label><label><input type="radio" name="g${n}"> B${n}</label></fieldset>`).join("") +
        '<label><input type="radio" name="alone"> Alone</label><label><input type="checkbox" disabled> Off</label>' +
        '<label><input type="radio" name="half"> Half</label><label><input type="radio" name="half" disabled> Other half</label>',
    );
    const { result } = await run("many.html");
    expect(actions(result).slice(0, 2)).toEqual(["Checked the first 5 of 6 toggles", "Checked the first 5 of 6 radio groups"]);
    expect(judged(result).filter(([a]) => String(a).startsWith("Space on check box"))).toHaveLength(5);
    expect(judged(result).filter(([a]) => String(a).startsWith("ArrowDown on radio button"))).toHaveLength(5);
    expect(actions(result).some((a) => /Alone|Off|Half/.test(a))).toBe(false);
  });

  it("an error stops only the toggle probe; radio groups are still probed and the page restored", async () => {
    const driver = new WidgetDriver({ failOn: "Space" });
    const { result, restored, checked } = await run("widgets-toggles.html", { driver });
    expect(result.status).toBe("completed");
    expect(actions(result)).toContain("Toggle probe stopped: NVDA went away");
    expect(bySelector(result)).toContainEqual(["radio-arrow-keys", "#tip-small"]);
    expect(restored).toBe(true);
    expect(checked).toEqual(ORIGINAL_CHECKED);
  });
});
