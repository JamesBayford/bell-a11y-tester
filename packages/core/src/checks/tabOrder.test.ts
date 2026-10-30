import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildExpectations } from "../ax/buildExpectations.js";
import type { ScreenReaderDriver } from "../drivers/ScreenReaderDriver.js";
import { withSession } from "../runner/session.js";
import type { CheckResult } from "../types.js";
import { runTabOrderCheck, type TabOrderOptions } from "./tabOrder.js";

const GOOD = new URL("../../test-fixtures/taborder-good.html", import.meta.url).href;
const BAD = new URL("../../test-fixtures/taborder-bad.html", import.meta.url).href;

type Script = (tab: number) => string[];

// press() moves real DOM focus so focusState is real; Tab presses return the scripted phrases for that stop.
class FakeDriver implements ScreenReaderDriver {
  readonly name = "NVDA" as const;
  readonly version = "fake-1";
  page: Page | undefined;
  keys: string[] = [];
  tabs = 0;
  webContentFocuses = 0;
  failWebContent = false;
  constructor(private readonly script: Script) {}
  async start() {}
  async stop() {}
  async focusWebContent() {
    this.webContentFocuses++;
    if (this.failWebContent) throw new Error("NVDA lost the window\n    at secret stack");
  }
  async waitForFocus() {}
  async exitFocusMode() {
    this.keys.push("exitFocusMode");
  }
  async press(key: string) {
    this.keys.push(key);
    if (this.page === undefined) throw new Error("FakeDriver: no page");
    await this.page.keyboard.press(key);
    return key === "Tab" ? this.script(this.tabs++) : [];
  }
  async next(): Promise<string[]> {
    throw new Error("unexpected next()");
  }
  async previous(): Promise<string[]> {
    throw new Error("unexpected previous()");
  }
  async spokenLog() {
    return [];
  }
  async clearLog() {}
}

const scripted = (stops: string[][]): Script => (tab) => stops[tab] ?? [];

const GOOD_SPEECH = [
  ["Skip to main content, link"],
  ["Mobility, link"],
  ["Internet, link"],
  ["Postal code, edit"],
  ["Email me deals, check box, not checked"],
  ["Compare plans, button"],
  ["Watch now, link"],
  ["Add to cart, button"],
  ["Privacy, link"],
];
const GOOD_STOPS = GOOD_SPEECH.length;
const BAD_SPEECH = [["Watch now, link"], ["button"], ["Buy now, clickable"], ["See offer, link"], ["Promo code, edit"]];
const BAD_RULES = ["focus-hidden-element", "focus-no-name", "focus-no-role", "keyboard-trap"];

async function run(
  url: string,
  script: Script,
  { scope, ...opts }: TabOrderOptions & { scope?: string } = {},
): Promise<{ result: CheckResult; driver: FakeDriver }> {
  const driver = new FakeDriver(script);
  const result = await withSession({ url, driver, headless: true, ...(scope !== undefined && { scope }) }, (s) => {
    driver.page = s.page;
    return runTabOrderCheck(s, opts);
  });
  return { result, driver };
}

const ruleIds = (result: CheckResult) => result.issues.map((i) => i.ruleId).sort();
const issueFor = (result: CheckResult, ruleId: string) => result.issues.find((i) => i.ruleId === ruleId);

let tmp: string;
let pages = 0;
async function page(body: string): Promise<string> {
  const file = path.join(tmp, `page-${pages++}.html`);
  await writeFile(file, `<!doctype html><html lang="en"><head><title>t</title></head><body>${body}</body></html>`);
  return pathToFileURL(file).href;
}

beforeAll(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "bell-taborder-"));
});
afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe("runTabOrderCheck", () => {
  it("good page: no issues and every stop passes", async () => {
    const { result, driver } = await run(GOOD, scripted(GOOD_SPEECH));
    expect(result.status).toBe("completed");
    expect(result.issues).toEqual([]);
    // The last Tab leaves the page (focus on body), which ends the walk without a loop probe.
    expect(driver.tabs).toBe(GOOD_STOPS + 1);
    expect(driver.keys).not.toContain("Shift+Tab");
    expect(result.transcript.map((s) => s.result)).toEqual([...Array<string>(GOOD_STOPS).fill("pass"), "info"]);
    expect(result.transcript[5]).toMatchObject({
      index: 5,
      checkId: "tabOrder",
      action: "Tab",
      spoken: "Compare plans, button",
      expected: "button Compare plans",
      element: { role: "button", name: "Compare plans" },
    });
    expect(result.transcript.map((s) => s.element?.role)).toEqual([
      "link",
      "link",
      "link",
      "textbox",
      "checkbox",
      "button",
      "link",
      "button",
      "link",
      undefined,
    ]);
  });

  it("bad page: unnamed button, non-semantic focusable, hidden link, and a keyboard trap that ends the walk", async () => {
    const { result, driver } = await run(BAD, scripted(BAD_SPEECH));
    expect(result.status).toBe("completed");
    expect(ruleIds(result)).toEqual(BAD_RULES);
    expect(driver.keys).toEqual(["Tab", "Tab", "Tab", "Tab", "Tab", "Tab", "Tab", "Shift+Tab"]);
    expect(result.transcript.map((s) => s.action)).toEqual(["Tab", "Tab", "Tab", "Tab", "Tab", "Tab", "Tab", "Shift+Tab"]);
    // Steps referenced by fail-outcome issues fail even when the speech matched.
    expect(result.transcript.map((s) => s.result)).toEqual(["pass", "fail", "info", "fail", "fail", "fail", "fail", "fail"]);
    expect(result.transcript[3]).toMatchObject({ element: { selector: "#ghost-link" }, expected: "not focusable (hidden from screen readers)" });

    expect(issueFor(result, "focus-no-name")).toMatchObject({
      outcome: "fail",
      element: { selector: "#icon-cart", role: "button", name: "" },
      transcriptRefs: [1],
      stepsToReproduce: [
        "Open the page in Chrome with NVDA running",
        "Press Control+Home, then Tab from the start of the page",
        "Stop 2: listen for 'button'",
        "The control is announced without a name",
      ],
    });
    expect(issueFor(result, "focus-no-role")).toMatchObject({
      outcome: "needs-review",
      element: { selector: "#fake-button" },
      transcriptRefs: [2],
    });
    expect(issueFor(result, "focus-no-role")?.element?.html).toContain("Buy now");
    expect(issueFor(result, "focus-no-role")?.stepsToReproduce[2]).toBe("Stop 3: focus is on #fake-button");
    expect(issueFor(result, "focus-hidden-element")).toMatchObject({
      element: { selector: "#ghost-link" },
      transcriptRefs: [3],
    });
    expect(issueFor(result, "focus-hidden-element")?.stepsToReproduce[3]).toBe(
      "Focus lands on content hidden from screen readers (aria-hidden/inert)",
    );
    expect(issueFor(result, "keyboard-trap")).toMatchObject({
      outcome: "fail",
      severity: "critical",
      element: { selector: "#promo", role: "textbox", name: "Promo code" },
      transcriptRefs: [4, 5, 6, 7],
      stepsToReproduce: [
        "Open the page in Chrome with NVDA running",
        "Press Control+Home, then Tab from the start of the page",
        "Stop 5: listen for 'textbox Promo code'",
        "Tab and Shift+Tab no longer move focus away from #promo",
      ],
    });
  });

  it("ends the walk without a trap when Shift+Tab moves focus away from a repeated stop", async () => {
    const url = await page(
      '<a id="w" href="#w">W</a><input id="x" aria-label="X"><a id="y" href="#y">Y</a>' +
        "<script>document.getElementById('x').addEventListener('keydown', function (e) {" +
        " if (e.key === 'Tab' && !e.shiftKey) e.preventDefault(); });</script>",
    );
    const { result, driver } = await run(url, scripted([]));
    expect(ruleIds(result)).toEqual([]);
    expect(driver.keys).toEqual(["Tab", "Tab", "Tab", "Tab", "Shift+Tab"]);
    expect(result.transcript.at(-1)).toMatchObject({
      action: "Tab cycles through a loop; the rest of the page was not reached",
      result: "info",
    });
  });

  const loopPage = (trapShiftTab: boolean) =>
    page(
      '<a id="a" href="#a">A</a><a id="b" href="#b">B</a><a id="c" href="#c">C</a><a id="d" href="#d">D</a><a id="e" href="#e">E</a>' +
        "<script>function redirect(id, shift, to) { document.getElementById(id).addEventListener('keydown', function (e) {" +
        " if (e.key === 'Tab' && e.shiftKey === shift) { e.preventDefault(); document.getElementById(to).focus(); } }); }" +
        "redirect('d', false, 'c');" +
        (trapShiftTab ? "redirect('c', true, 'd');" : "") +
        "</script>",
    );

  it("a loop after the first stop that Shift+Tab can leave ends the walk with an info step", async () => {
    const { result, driver } = await run(await loopPage(false), scripted([]));
    expect(ruleIds(result)).toEqual([]);
    expect(driver.keys).toEqual(["Tab", "Tab", "Tab", "Tab", "Tab", "Shift+Tab"]);
    expect(result.transcript.at(-1)).toMatchObject({
      action: "Tab cycles through a loop; the rest of the page was not reached",
      result: "info",
    });
  });

  it("a loop that Shift+Tab cannot leave is a keyboard trap", async () => {
    const { result, driver } = await run(await loopPage(true), scripted([]));
    expect(ruleIds(result)).toEqual(["keyboard-trap"]);
    expect(driver.keys).toEqual(["Tab", "Tab", "Tab", "Tab", "Tab", "Shift+Tab", "Shift+Tab", "Shift+Tab"]);
    expect(issueFor(result, "keyboard-trap")).toMatchObject({
      element: { selector: "#c" },
      transcriptRefs: [2, 3, 4, 5, 6, 7],
      message: "Tab stop 3 starts a loop of 2 elements that Tab and Shift+Tab cannot leave.",
    });
    expect(result.transcript.slice(2).map((s) => s.result)).toEqual(Array<string>(6).fill("fail"));
  });

  const modalPage = (closeOnEscape: boolean) =>
    page(
      '<div id="dlg" role="dialog" aria-modal="true" aria-label="Offer"><button id="close">Close</button></div>' +
        '<a id="after" href="#after">After</a>' +
        "<script>var dlg = document.getElementById('dlg'); dlg.addEventListener('keydown', function (e) {" +
        " if (e.key === 'Tab') e.preventDefault();" +
        (closeOnEscape ? " if (e.key === 'Escape') { dlg.remove(); document.getElementById('after').focus(); }" : "") +
        " });</script>",
    );

  it("a modal dialog that Escape closes is not a trap and ends the walk", async () => {
    const { result, driver } = await run(await modalPage(true), scripted([["Offer, dialog", "Close, button"]]));
    expect(result.issues).toEqual([]);
    expect(driver.keys).toEqual(["Tab", "Tab", "Tab", "Shift+Tab", "exitFocusMode", "Escape"]);
    expect(result.transcript.at(-1)).toMatchObject({ action: "Focus contained in modal dialog; Escape released it", result: "info" });
  });

  it("a modal dialog that Escape does not close is a keyboard trap after leaving focus mode and two Escapes", async () => {
    const { result, driver } = await run(await modalPage(false), scripted([]));
    expect(ruleIds(result)).toEqual(["keyboard-trap"]);
    expect(driver.keys).toEqual(["Tab", "Tab", "Tab", "Shift+Tab", "exitFocusMode", "Escape", "Escape"]);
    expect(issueFor(result, "keyboard-trap")).toMatchObject({ element: { selector: "#close" }, transcriptRefs: [0, 1, 2, 3, 4, 5] });
    expect(issueFor(result, "keyboard-trap")?.stepsToReproduce.at(-1)).toBe("Press Escape 2 times: focus stays in the dialog");
  });

  const cyclingModal = (lead: string, ids: string[], closeOnEscape: boolean) =>
    page(
      lead +
        '<div id="dlg" role="dialog" aria-modal="true" aria-label="Consent">' +
        ids.map((id) => `<button id="${id}">${id}</button>`).join("") +
        '</div><a id="after" href="#after">After</a>' +
        "<script>var dlg = document.getElementById('dlg'); dlg.addEventListener('keydown', function (e) {" +
        " var items = Array.from(dlg.querySelectorAll('button')); var i = items.indexOf(document.activeElement);" +
        " if (e.key === 'Tab') { e.preventDefault(); items[(i + (e.shiftKey ? items.length - 1 : 1)) % items.length].focus(); }" +
        (closeOnEscape ? " if (e.key === 'Escape') { dlg.remove(); document.getElementById('after').focus(); }" : "") +
        " });</script>",
    );

  it("a consent modal at load whose loop includes the first stop and cannot be left is a keyboard trap", async () => {
    const { result, driver } = await run(await cyclingModal("", ["accept", "reject"], false), scripted([]));
    expect(ruleIds(result)).toEqual(["keyboard-trap"]);
    expect(driver.keys).toEqual([
      "Tab",
      "Tab",
      "Tab",
      "Shift+Tab",
      "Shift+Tab",
      "Shift+Tab",
      "exitFocusMode",
      "Escape",
      "Escape",
    ]);
    expect(issueFor(result, "keyboard-trap")).toMatchObject({
      element: { selector: "#accept" },
      transcriptRefs: [0, 1, 2, 3, 4, 5, 6, 7],
      message: "Tab stop 1 starts a loop of 2 elements that Tab and Shift+Tab or Escape cannot leave.",
    });
  });

  it("a consent modal at load that Escape closes is released with no issue", async () => {
    const { result, driver } = await run(await cyclingModal("", ["accept", "reject"], true), scripted([]));
    expect(result.issues).toEqual([]);
    expect(driver.keys).toEqual(["Tab", "Tab", "Tab", "Shift+Tab", "Shift+Tab", "Shift+Tab", "exitFocusMode", "Escape"]);
    expect(result.transcript.at(-1)).toMatchObject({ action: "Focus contained in modal dialog; Escape released it", result: "info" });
  });

  it("a modal whose Tab cycles through several controls and that Escape closes raises no issue", async () => {
    const lead = '<a id="before" href="#before">Before</a>';
    const { result, driver } = await run(await cyclingModal(lead, ["one", "two", "three"], true), scripted([]));
    expect(result.issues).toEqual([]);
    expect(driver.keys.filter((k) => k === "Shift+Tab")).toHaveLength(4);
    expect(driver.keys.slice(-2)).toEqual(["exitFocusMode", "Escape"]);
    expect(result.transcript.at(-1)).toMatchObject({ action: "Focus contained in modal dialog; Escape released it", result: "info" });
  });

  it.each([
    ["an iframe", `<iframe title="Links" srcdoc="<a href='#1'>1</a><a href='#2'>2</a><a href='#3'>3</a>"></iframe>`],
    ["video controls", '<video controls width="200"></video>'],
    ["a date input", '<label>When <input type="date"></label>'],
  ])("Tab stops inside %s are info steps, not a trap", async (_, html) => {
    const url = await page(`<a id="a" href="#a">A</a>${html}<a id="b" href="#b">B</a>`);
    const { result, driver } = await run(url, scripted([]));
    expect(result.status).toBe("completed");
    expect(result.issues).toEqual([]);
    expect(driver.keys).not.toContain("Shift+Tab");
    expect(result.transcript.some((s) => s.element?.selector === "#b")).toBe(true);
  });

  it("two shadow hosts with the same inner #cta are both visited with no false trap or cycle", async () => {
    const url = await page(
      '<div id="h1"></div><div id="h2"></div>' +
        "<script>['h1', 'h2'].forEach(function (id) {" +
        " document.getElementById(id).attachShadow({ mode: 'open' }).innerHTML = '<button id=\"cta\">Go</button>'; });</script>",
    );
    const { result, driver } = await run(url, scripted([["Go, button"], ["Go, button"]]));
    expect(result.issues).toEqual([]);
    expect(driver.keys).not.toContain("Shift+Tab");
    expect(result.transcript.filter((s) => s.element?.role === "button").map((s) => s.result)).toEqual(["pass", "pass"]);
  });

  it("rebuilds expectations for an element revealed on focus and does not flag it", async () => {
    const url = await page(
      '<a id="a" href="#a">A</a><div id="more" hidden><a id="b" href="#b">B</a></div>' +
        "<script>document.getElementById('a').addEventListener('focusin', function () {" +
        " document.getElementById('more').hidden = false; });</script>",
    );
    const { result } = await run(url, scripted([["A, link"], ["B, link"]]));
    expect(result.issues).toEqual([]);
    expect(result.transcript[1]).toMatchObject({ element: { selector: "#b", role: "link", name: "B" }, result: "pass" });
  });

  it("a scroll container focusable only because Chromium made it so is not flagged", async () => {
    const url = await page(
      '<a id="a" href="#a">A</a><div id="scroller" style="overflow:auto;height:40px"><p style="height:400px">Long text</p></div>' +
        '<a id="b" href="#b">B</a>',
    );
    const { result } = await run(url, scripted([]));
    expect(result.status).toBe("completed");
    expect(result.issues).toEqual([]);
  });

  it("a div with tabindex=0 and no role is focus-no-role", async () => {
    const url = await page('<div id="d" tabindex="0">Do it</div>');
    const { result } = await run(url, scripted([]));
    expect(ruleIds(result)).toEqual(["focus-no-role"]);
    expect(issueFor(result, "focus-no-role")?.element?.selector).toBe("#d");
  });

  it("a contenteditable div without a role is not in the AX expectations and not flagged", async () => {
    const url = await page('<div id="ed" contenteditable="true" aria-label="Notes">Hi</div>');
    const role = await withSession({ url, driver: new FakeDriver(scripted([])), headless: true }, async (s) =>
      (await buildExpectations(s.page)).find((e) => e.selector === "#ed")?.role,
    );
    // Chromium exposes a role-less contenteditable div as generic, which buildExpectations drops.
    expect(role).toBeUndefined();
    const { result } = await run(url, scripted([]));
    expect(result.issues).toEqual([]);
  });

  it("refocuses web content only when the walk ended by leaving the page", async () => {
    const url = await page(
      '<a id="a" href="#a">A</a><script>document.getElementById("a").addEventListener("keydown", function (e) {' +
        ' if (e.key === "Tab") { e.preventDefault(); this.blur(); } });</script>',
    );
    const left = await run(url, scripted([["A, link"], ["Chrome toolbar"]]));
    // One call from withSession, one from the check.
    expect(left.driver.webContentFocuses).toBe(2);
    expect(left.result.transcript.at(-1)).toMatchObject({ action: "Tab", spoken: "(left the page)", result: "info" });

    const capped = await run(GOOD, scripted(GOOD_SPEECH), { maxStops: 3 });
    expect(capped.driver.webContentFocuses).toBe(1);
  });

  it.each([0, -1, 1.5, Number.NaN])("rejects maxStops %s", async (maxStops) => {
    await expect(run(GOOD, scripted([]), { maxStops })).rejects.toThrow("runTabOrderCheck: maxStops must be a positive integer");
  });

  it("scope limits the walk and stops when focus leaves it", async () => {
    const { result, driver } = await run(BAD, scripted(BAD_SPEECH), { scope: "#tile" });
    expect(driver.tabs).toBe(3);
    expect(driver.webContentFocuses).toBe(1);
    expect(result.transcript.map((s) => s.result)).toEqual(["pass", "fail", "info"]);
    expect(result.transcript[2]?.element).toBeUndefined();
    expect(ruleIds(result)).toEqual(["focus-no-name"]);
    expect(result.issues[0]?.stepsToReproduce[1]).toBe('Press Control+Home, then Tab from the start of the section matching "#tile"');
  });

  it("stops at maxStops with an info step", async () => {
    const { result, driver } = await run(GOOD, scripted(GOOD_SPEECH), { maxStops: 3 });
    expect(driver.tabs).toBe(3);
    expect(result.transcript.map((s) => s.result)).toEqual(["pass", "pass", "pass", "info"]);
    expect(result.transcript.at(-1)).toMatchObject({ index: 3, action: "Stopped at maxStops (3)", spoken: "" });
  });

  it("a wrap back to the first stop goes through the loop check and ends with the loop info step", async () => {
    const url = await page(
      '<a id="a" href="#a">A</a><a id="b" href="#b">B</a>' +
        "<script>document.getElementById('b').addEventListener('keydown', function (e) {" +
        " if (e.key === 'Tab' && !e.shiftKey) { e.preventDefault(); document.getElementById('a').focus(); } });</script>",
    );
    const { result, driver } = await run(url, scripted([["A, link"], ["B, link"], ["A, link"], ["B, link"]]));
    expect(driver.keys).toEqual(["Tab", "Tab", "Tab", "Shift+Tab"]);
    expect(result.transcript.map((s) => [s.action, s.spoken, s.result])).toEqual([
      ["Tab", "A, link", "pass"],
      ["Tab", "B, link", "pass"],
      ["Tab", "A, link", "info"],
      ["Shift+Tab", "", "info"],
      ["Tab cycles through a loop; the rest of the page was not reached", "", "info"],
    ]);
    expect(result.issues).toEqual([]);
  });

  it("keeps the findings and completes when returning focus to the page fails", async () => {
    const url = await page(
      '<button id="x"></button><script>document.getElementById("x").addEventListener("keydown", function (e) {' +
        ' if (e.key === "Tab") { e.preventDefault(); this.blur(); } });</script>',
    );
    const driver = new FakeDriver(scripted([["button"]]));
    const result = await withSession({ url, driver, headless: true }, (s) => {
      driver.page = s.page;
      driver.failWebContent = true;
      return runTabOrderCheck(s);
    });
    expect(result.status).toBe("completed");
    expect(ruleIds(result)).toEqual(["focus-no-name"]);
    expect(result.transcript.at(-1)).toMatchObject({
      action: "Could not return focus to the page: NVDA lost the window",
      spoken: "",
      result: "info",
    });
  });

  it("a speech mismatch alone fails the transcript step but raises no issue", async () => {
    const speech = GOOD_SPEECH.map((s, i) => (i === 1 ? ["Something else"] : s));
    const { result } = await run(GOOD, scripted(speech));
    expect(result.transcript[1]).toMatchObject({ spoken: "Something else", expected: "link Mobility", result: "fail" });
    expect(result.issues).toEqual([]);
  });

  it("returns errored with the first message line and the transcript so far when the driver throws", async () => {
    const { result } = await run(GOOD, (tab) => {
      if (tab === 2) throw new Error("NVDA went away\n    at secret stack");
      return GOOD_SPEECH[tab] ?? [];
    });
    expect(result).toMatchObject({ checkId: "tabOrder", status: "errored", error: "NVDA went away", issues: [] });
    expect(result.transcript).toHaveLength(2);
  });

  it("fingerprints are stable between runs and unique within a run", async () => {
    const first = (await run(BAD, scripted(BAD_SPEECH))).result.issues.map((i) => i.fingerprint);
    const second = (await run(BAD, scripted(BAD_SPEECH))).result.issues.map((i) => i.fingerprint);
    expect(second).toEqual(first);
    expect(new Set(first).size).toBe(first.length);
  });
});
