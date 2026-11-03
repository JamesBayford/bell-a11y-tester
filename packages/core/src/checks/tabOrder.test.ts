import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Page } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildExpectations } from "../ax/buildExpectations.js";
import type { ScreenReaderDriver } from "../drivers/ScreenReaderDriver.js";
import { withSession } from "../runner/session.js";
import type { CheckResult } from "../types.js";
import { runTabOrderCheck, type TabOrderOptions } from "./tabOrder.js";

const scanFailures = vi.hoisted(() => ({ fail: false }));

vi.mock("./focusScans.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./focusScans.js")>();
  const failable =
    <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    async (...args: A) => {
      if (scanFailures.fail) throw new Error("scan broke\n    at secret stack");
      return fn(...args);
    };
  return {
    ...real,
    findPositiveTabindex: failable(real.findPositiveTabindex),
    findUnfocusableClickables: failable(real.findUnfocusableClickables),
  };
});

const GOOD = new URL("../../test-fixtures/taborder-good.html", import.meta.url).href;
const BAD = new URL("../../test-fixtures/taborder-bad.html", import.meta.url).href;
const VISUAL = new URL("../../test-fixtures/taborder-visual.html", import.meta.url).href;
const STATES = new URL("../../test-fixtures/taborder-states.html", import.meta.url).href;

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
  async listen(): Promise<string[]> {
    return [];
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
const issuesFor = (result: CheckResult, ruleId: string) => result.issues.filter((i) => i.ruleId === ruleId);
const flagged = (result: CheckResult) => result.issues.map((i) => `${i.ruleId} ${i.element?.selector ?? ""}`).sort();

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
afterEach(() => {
  scanFailures.fail = false;
});

describe("runTabOrderCheck", () => {
  it("good page: no issues, every stop passes, and the reverse walk retraces them", async () => {
    const { result, driver } = await run(GOOD, scripted(GOOD_SPEECH));
    expect(result.status).toBe("completed");
    expect(result.issues).toEqual([]);
    // The last Tab leaves the page (focus on body), which ends the walk without a loop probe.
    expect(driver.tabs).toBe(GOOD_STOPS + 1);
    expect(driver.keys).toEqual([...Array<string>(GOOD_STOPS + 1).fill("Tab"), ...Array<string>(GOOD_STOPS - 1).fill("Shift+Tab")]);
    expect(result.transcript.map((s) => s.result)).toEqual([
      ...Array<string>(GOOD_STOPS).fill("pass"),
      "info",
      "info",
      ...Array<string>(GOOD_STOPS - 1).fill("pass"),
    ]);
    expect(result.transcript[5]).toMatchObject({
      index: 5,
      checkId: "tabOrder",
      action: "Tab",
      spoken: "Compare plans, button",
      expected: "button Compare plans",
      element: { role: "button", name: "Compare plans" },
    });
    expect(result.transcript.slice(0, GOOD_STOPS + 1).map((s) => s.element?.role)).toEqual([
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

    expect(result.transcript[GOOD_STOPS + 1]).toMatchObject({ action: "Reverse walk with Shift+Tab", spoken: "", result: "info" });
    const forward = result.transcript.slice(0, GOOD_STOPS).map((s) => s.element?.selector);
    const reverse = result.transcript.slice(GOOD_STOPS + 2);
    expect(reverse.map((s) => s.action)).toEqual(Array<string>(GOOD_STOPS - 1).fill("Shift+Tab"));
    expect(reverse.map((s) => s.element?.selector)).toEqual(forward.slice(0, -1).reverse());
    expect(reverse.map((s) => s.expected)).toEqual(forward.slice(0, -1).reverse());
    // Session start, then once before the reverse walk; the reverse walk ends inside the page.
    expect(driver.webContentFocuses).toBe(2);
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
  ])("Tab stops inside %s are info steps, not a trap, and are skipped by the reverse walk", async (_, html) => {
    const url = await page(`<a id="a" href="#a">A</a>${html}<a id="b" href="#b">B</a>`);
    const { result } = await run(url, scripted([]));
    expect(result.status).toBe("completed");
    expect(result.issues).toEqual([]);
    const start = result.transcript.findIndex((s) => s.action === "Reverse walk with Shift+Tab");
    expect(result.transcript.slice(0, start).some((s) => s.action === "Shift+Tab")).toBe(false);
    expect(result.transcript.some((s) => s.action === "Tab" && s.element?.selector === "#b")).toBe(true);
    const reverse = result.transcript.slice(start + 1);
    expect(reverse.slice(0, -1).map((s) => [s.action, s.result])).toEqual(
      Array.from({ length: reverse.length - 1 }, () => ["Shift+Tab", "info"]),
    );
    expect(reverse.at(-1)).toMatchObject({ action: "Shift+Tab", element: { selector: "#a" }, result: "pass" });
  });

  it("two shadow hosts with the same inner #cta are both visited with no false trap or cycle", async () => {
    const url = await page(
      '<div id="h1"></div><div id="h2"></div>' +
        "<script>['h1', 'h2'].forEach(function (id) {" +
        " document.getElementById(id).attachShadow({ mode: 'open' }).innerHTML = '<button id=\"cta\">Go</button>'; });</script>",
    );
    const { result, driver } = await run(url, scripted([["Go, button"], ["Go, button"]]));
    expect(result.issues).toEqual([]);
    expect(driver.keys).toEqual(["Tab", "Tab", "Tab", "Shift+Tab"]);
    expect(result.transcript.filter((s) => s.element?.role === "button").map((s) => [s.action, s.result])).toEqual([
      ["Tab", "pass"],
      ["Tab", "pass"],
      ["Shift+Tab", "pass"],
    ]);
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
    // Session start, then once before the reverse walk.
    expect(driver.webContentFocuses).toBe(2);
    expect(result.transcript.map((s) => [s.action, s.result])).toEqual([
      ["Tab", "pass"],
      ["Tab", "fail"],
      ["Tab", "info"],
      ["Reverse walk with Shift+Tab", "info"],
      ["Shift+Tab", "pass"],
    ]);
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

describe("runTabOrderCheck focus visibility, visual order and unreachable clickables", () => {
  it("visual fixture: exactly the expected elements are flagged", async () => {
    const { result } = await run(VISUAL, scripted([]));
    expect(result.status).toBe("completed");
    expect(flagged(result)).toEqual([
      "focus-not-visible #bare",
      "focus-order-visual-mismatch #jump",
      "focus-order-visual-mismatch #order-early",
      "interactive-not-focusable #click-div",
      "interactive-not-focusable #fake-role",
    ]);
    const stops = result.transcript.filter((s) => s.action === "Tab" && s.element !== undefined).map((s) => s.element?.selector);
    expect(stops).toEqual([
      "#pinned-btn",
      "#bare",
      "#shadow-ring",
      "#default-ring",
      "#order-late",
      "#order-early",
      "#left-top",
      "#left-bottom",
      "#right-top",
      "#card-link",
      "#tab-monthly",
      "#agree",
    ]);

    expect(issueFor(result, "focus-not-visible")).toMatchObject({
      outcome: "fail",
      severity: "serious",
      wcag: ["2.4.7"],
      message: "Tab stop 2 has no visible focus indicator.",
      expected: "a visible focus outline or style change",
      actual: "no outline, shadow or other style change when focused",
      transcriptRefs: [1],
    });
    expect(result.transcript[1]?.result).toBe("fail");

    const [walk, positive] = ["#order-early", "#jump"].map((sel) =>
      issuesFor(result, "focus-order-visual-mismatch").find((i) => i.element?.selector === sel),
    );
    expect(walk).toMatchObject({
      outcome: "needs-review",
      message: "Tab stop 6 appears above the previous stop in the same column.",
      transcriptRefs: [5],
    });
    expect(walk?.stepsToReproduce.at(-1)).toBe("Focus moves up from #order-late to #order-early");
    expect(positive).toMatchObject({
      message: 'Element has tabindex="2", which moves it ahead of the normal Tab order.',
      transcriptRefs: [],
    });
    expect(positive?.element?.html).toContain("Jump ahead");

    const [div, span] = issuesFor(result, "interactive-not-focusable");
    expect(div).toMatchObject({
      outcome: "needs-review",
      severity: "serious",
      message: "This element looks clickable but cannot be reached with Tab.",
      expected: "reachable with Tab and operable with Enter/Space",
      actual: "onclick attribute, pointer cursor; not in the Tab order",
      transcriptRefs: [],
    });
    expect(span?.actual).toBe('role "button"; not in the Tab order');
  });

  it("one stop can have several findings: no name and no visible focus", async () => {
    const url = await page('<button id="x" style="outline:none"></button><a id="y" href="#y">Y</a>');
    const { result } = await run(url, scripted([["button"], ["Y, link"]]));
    expect(ruleIds(result)).toEqual(["focus-no-name", "focus-not-visible"]);
    expect(result.issues.map((i) => [i.element?.selector, i.transcriptRefs])).toEqual([
      ["#x", [0]],
      ["#x", [0]],
    ]);
    expect(result.transcript[0]?.result).toBe("fail");
  });

  it("style changes from :focus-visible, :focus, :focus-within ancestors, @media and shadow roots count; outline-only changes do not", async () => {
    const url = await page(
      "<style>button { outline: none; display: block; } #a:focus { background: yellow; } .wrap:focus-within { border: 2px solid; }" +
        " @media screen { #c:focus-visible { color: red; } } #d:focus { outline: none; }</style>" +
        '<button id="a">A</button><div class="wrap"><button id="b">B</button></div><button id="c">C</button>' +
        '<button id="d">D</button><div id="host"></div><button id="f" style="outline: 2px solid transparent">F</button>' +
        "<script>var root = document.getElementById('host').attachShadow({ mode: 'open' });" +
        " var sheet = new CSSStyleSheet(); sheet.replaceSync('button { outline: none } button:focus { text-decoration: underline }');" +
        " root.adoptedStyleSheets = [sheet]; root.innerHTML = '<button id=\"e\">E</button>';</script>",
    );
    const { result } = await run(url, scripted([]));
    expect(flagged(result)).toEqual(["focus-not-visible #d", "focus-not-visible #f"]);
  });

  it.each([
    [
      "a visually hidden (sr-only) input",
      '<input id="x" aria-label="Search" style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);outline:none">',
    ],
    ["a zero-size element", '<div id="x" tabindex="0" role="button" aria-label="Zero" style="width:0;height:0;overflow:hidden;outline:none"></div>'],
    [
      "a pending transition",
      '<style>#x { outline: none; transition: background-color 0.5s 5s; } #x:focus { background-color: yellow; }</style><button id="x">X</button>',
    ],
  ])("no evidence but %s is an unknown indicator, reported as an info step and not focus-not-visible", async (_, html) => {
    const { result } = await run(await page(html), scripted([]));
    expect(result.status).toBe("completed");
    expect(result.issues).toEqual([]);
    // One stop on #x, Tab leaves the page, then the info step.
    expect(result.transcript.map((s) => [s.action, s.result])).toEqual([
      ["Tab", expect.any(String)],
      ["Tab", "info"],
      ["Focus visibility could not be determined for 1 stop (needs manual review)", "info"],
    ]);
  });

  it("counts unknown focus indicators once per element in a single info step without selectors or page text", async () => {
    const url = await page(
      '<input id="sr" aria-label="Secret label" style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)">' +
        '<style>#fade { outline: none; transition: color 0.5s 5s; } #fade:focus { color: red; }</style>' +
        '<button id="fade">Fade</button><a id="ok" href="#ok">OK</a>',
    );
    const { result } = await run(url, scripted([]));
    expect(result.issues).toEqual([]);
    const info = result.transcript.filter((s) => s.action.startsWith("Focus visibility"));
    expect(info).toEqual([
      expect.objectContaining({ action: "Focus visibility could not be determined for 2 stops (needs manual review)", spoken: "", result: "info" }),
    ]);
    expect(info[0]?.element).toBeUndefined();
  });

  it("a page with no unknown indicators has no focus visibility info step", async () => {
    const { result } = await run(GOOD, scripted(GOOD_SPEECH));
    expect(result.transcript.some((s) => s.action.startsWith("Focus visibility"))).toBe(false);
  });

  it("hidden and compound stops are never focus-not-visible", async () => {
    const url = await page(
      '<style>* { outline: none; }</style><div aria-hidden="true"><a id="h" href="#h">H</a></div>' +
        '<iframe title="F" srcdoc="<a href=\'#1\'>1</a>"></iframe>',
    );
    const { result } = await run(url, scripted([]));
    expect(ruleIds(result)).toEqual(["focus-hidden-element"]);
  });

  it("a later stop above the previous one is flagged only in the same column, and pinned stops are ignored", async () => {
    const url = await page(
      '<div style="position:fixed;bottom:0"><a id="pin" href="#pin">Pinned</a></div>' +
        '<div style="display:flex;gap:40px"><div style="width:200px"><a id="l1" href="#l1" style="display:block">L1</a>' +
        '<a id="l2" href="#l2" style="display:block">L2</a></div>' +
        '<div style="width:200px"><a id="r1" href="#r1" style="display:block">R1</a></div></div>',
    );
    const { result } = await run(url, scripted([]));
    expect(result.issues).toEqual([]);
  });

  const shiftPage = (onFocusC: string) =>
    page(
      '<div id="banner" style="height:200px">Banner</div><a id="p" href="#p" style="display:block">P</a>' +
        '<a id="c" href="#c" style="display:block">C</a>' +
        `<script>document.getElementById('c').addEventListener('focus', function () { ${onFocusC} });</script>`,
    );

  it("re-measures the previous stop, so a layout shift between stops is not a visual order mismatch", async () => {
    const { result } = await run(await shiftPage("document.getElementById('banner').style.height = '0px';"), scripted([]));
    expect(result.status).toBe("completed");
    expect(result.issues).toEqual([]);
  });

  it("skips the visual order comparison when the previous stop was removed", async () => {
    const { result } = await run(
      await shiftPage("document.getElementById('banner').remove(); document.getElementById('p').remove();"),
      scripted([]),
      // With #p removed, Shift+Tab cannot go back to it.
      { reverse: false },
    );
    expect(result.status).toBe("completed");
    expect(result.issues).toEqual([]);
  });

  const hosts = (count: number, column: string, tabindex: number) =>
    page(
      `<div style="display:flex;flex-direction:${column};width:200px">` +
        Array.from({ length: count }, (_, i) => `<div id="h${i}"></div>`).join("") +
        "</div><script>document.querySelectorAll('[id^=h]').forEach(function (h) {" +
        ` h.attachShadow({ mode: 'open' }).innerHTML = '<button id="cta" tabindex="${tabindex}">Go</button>'; });</script>`,
    );

  it("reports focus-order-visual-mismatch once per selector from the walk", async () => {
    const { result } = await run(await hosts(3, "column-reverse", 0), scripted([]));
    expect(issuesFor(result, "focus-order-visual-mismatch")).toHaveLength(1);
    const fingerprints = result.issues.map((i) => i.fingerprint);
    expect(new Set(fingerprints).size).toBe(fingerprints.length);
  });

  it("reports focus-order-visual-mismatch once per selector from the positive tabindex scan", async () => {
    const { result } = await run(await hosts(2, "column", 2), scripted([]));
    expect(issuesFor(result, "focus-order-visual-mismatch")).toHaveLength(1);
    const fingerprints = result.issues.map((i) => i.fingerprint);
    expect(new Set(fingerprints).size).toBe(fingerprints.length);
  });

  it("a positive tabindex element the walk also flags is reported once", async () => {
    const url = await page(
      '<button id="jump" tabindex="2" style="display:block">Jump</button><a id="a" href="#a" style="display:block">A</a>' +
        "<script>document.getElementById('a').addEventListener('keydown', function (e) {" +
        " if (e.key === 'Tab' && !e.shiftKey) { e.preventDefault(); document.getElementById('jump').focus(); } });</script>",
    );
    const { result } = await run(url, scripted([]));
    expect(issuesFor(result, "focus-order-visual-mismatch").map((i) => i.element?.selector)).toEqual(["#jump"]);
  });

  it("caps visual order findings at 10", async () => {
    const buttons = Array.from({ length: 13 }, (_, i) => `<button id="b${i}">B${i}</button>`).join("");
    const url = await page(`<div style="display:flex;flex-direction:column-reverse;width:200px">${buttons}</div>`);
    const { result } = await run(url, scripted([]));
    expect(issuesFor(result, "focus-order-visual-mismatch").map((i) => i.element?.selector)).toEqual(
      Array.from({ length: 10 }, (_, i) => `#b${i + 1}`),
    );
  });

  it("caps positive tabindex findings at 10 and skips hidden or zero tabindex elements", async () => {
    const positives = Array.from({ length: 12 }, (_, i) => `<button id="p${i}" tabindex="${i + 1}">P${i}</button>`).join("");
    const url = await page(
      `<a id="first" href="#first">First</a>${positives}` +
        '<button tabindex="0">Zero</button><button tabindex="3" style="display:none">Gone</button>' +
        '<div aria-hidden="true"><button tabindex="4">Hidden</button></div>',
    );
    const { result } = await run(url, scripted([]));
    expect(issuesFor(result, "focus-order-visual-mismatch").map((i) => i.element?.selector)).toEqual(
      Array.from({ length: 10 }, (_, i) => `#p${i}`),
    );
  });

  it("caps unreachable clickable findings at 20", async () => {
    const spans = Array.from({ length: 25 }, (_, i) => `<span id="s${i}" role="button">S${i}</span>`).join(" ");
    const { result } = await run(await page(spans), scripted([]));
    expect(issuesFor(result, "interactive-not-focusable")).toHaveLength(20);
  });

  it("options of a listbox with aria-activedescendant are not flagged, but the unreachable listbox is", async () => {
    const url = await page(
      '<div id="lb" role="listbox" aria-label="Plans" aria-activedescendant="o1"><div role="option" id="o1" style="cursor:pointer">One</div>' +
        '<div role="option" id="o2">Two</div></div>',
    );
    const { result } = await run(url, scripted([]));
    expect(flagged(result)).toEqual(["interactive-not-focusable #lb"]);
  });

  it("clickables inside a focusable ancestor or an opacity: 0 slide are not flagged", async () => {
    const url = await page(
      '<a id="l" href="#l"><span id="inner" onclick="void 0">Inner</span></a>' +
        '<div style="opacity:0"><span id="slide" role="button">Slide</span></div>' +
        '<span id="lone" onclick="void 0">Lone</span>',
    );
    const { result } = await run(url, scripted([]));
    expect(flagged(result)).toEqual(["interactive-not-focusable #lone"]);
  });

  it("a failing scan adds an info step with the first error line and the walk still completes", async () => {
    scanFailures.fail = true;
    const url = await page('<a id="a" href="#a">A</a><span role="button">Fake</span><button tabindex="2">P</button>');
    const { result } = await run(url, scripted([["A, link"]]));
    expect(result.status).toBe("completed");
    expect(result.issues).toEqual([]);
    expect(result.transcript.map((s) => [s.action, s.result])).toEqual([
      ["Could not scan for positive tabindex values: scan broke", "info"],
      ["Could not scan for clickable elements that Tab cannot reach: scan broke", "info"],
      ["Tab", "pass"],
      ["Tab", "info"],
    ]);
  });
});

const STATES_SPEECH = [
  ["Plan details, button, collapsed"],
  ["FAQ, button, expanded"],
  ["Autopay, check box, not checked"],
  ["Paperless billing, toggle button, pressed"],
  ["Captions, toggle button, not pressed"],
  ["Roaming, switch, off"],
  ["Province, combo box, Ontario, collapsed"],
  ["City, combo box, collapsed, has auto complete, editable, blank"],
  ["Contract, grouping", "Two year, radio button, checked, 1 of 2"],
];

describe("runTabOrderCheck announced states", () => {
  const stateIssue = (result: CheckResult, selector: string) =>
    issuesFor(result, "focus-state-not-announced").find((i) => i.element?.selector === selector);

  it("states fixture: announced expanded, checked, pressed, switch, combobox and radio states raise no issue", async () => {
    const { result } = await run(STATES, scripted(STATES_SPEECH));
    expect(result.status).toBe("completed");
    expect(result.issues).toEqual([]);
    expect(result.transcript.filter((s) => s.action === "Tab").map((s) => [s.element?.selector, s.result])).toEqual([
      ["#details", "pass"],
      ["#faq", "pass"],
      ["#autopay", "pass"],
      ["#paperless", "pass"],
      ["#captions", "pass"],
      ["#roaming", "pass"],
      ["#province", "pass"],
      ["#city", "pass"],
      ["#term-two", "pass"],
      [undefined, "info"],
    ]);
    const start = result.transcript.findIndex((s) => s.action === "Reverse walk with Shift+Tab");
    expect(result.transcript.slice(start + 1).map((s) => s.result)).toEqual(Array<string>(8).fill("pass"));
  });

  it("a state missing or wrong in speech is focus-state-not-announced with NVDA wording", async () => {
    const speech = [["Plan details, button, expanded"], ["FAQ, button"], ["Autopay, check box"], ["Paperless billing, toggle button, pressed"]];
    const { result } = await run(STATES, scripted(speech));
    expect(flagged(result)).toEqual([
      "focus-state-not-announced #autopay",
      "focus-state-not-announced #details",
      "focus-state-not-announced #faq",
    ]);
    expect(stateIssue(result, "#faq")).toMatchObject({
      outcome: "fail",
      severity: "serious",
      wcag: ["4.1.2"],
      message: "Tab stop 2 is a button whose expanded state is not announced.",
      expected: "expanded",
      actual: "no state",
      transcriptRefs: [1],
      stepsToReproduce: [
        "Open the page in Chrome with NVDA running",
        "Press Control+Home, then Tab from the start of the page",
        "Stop 2: listen for 'button FAQ'",
        "NVDA does not say 'expanded'",
      ],
    });
    expect(stateIssue(result, "#details")).toMatchObject({
      message: "Tab stop 1 is a button whose expanded state is not announced.",
      expected: "collapsed",
      actual: "expanded",
      transcriptRefs: [0],
    });
    expect(stateIssue(result, "#autopay")).toMatchObject({
      message: "Tab stop 3 is a checkbox whose checked state is not announced.",
      expected: "not checked",
      actual: "no state",
      transcriptRefs: [2],
    });
    // Steps of fail-outcome issues fail even though name and role were spoken.
    expect(result.transcript.slice(0, 4).map((s) => s.result)).toEqual(["fail", "fail", "fail", "pass"]);
  });

  it("a stop whose name is not spoken fails its step but raises no state issue", async () => {
    const speech = STATES_SPEECH.map((s, i) => (i === 0 ? ["button, collapsed"] : s));
    const { result } = await run(STATES, scripted(speech));
    expect(result.issues).toEqual([]);
    expect(result.transcript[0]).toMatchObject({ spoken: "button, collapsed", expected: "button Plan details", result: "fail" });
  });

  it("pressed=false on a toggle button must be spoken as not pressed", async () => {
    const url = await page('<button id="bold" type="button" aria-pressed="false">Bold</button><a id="a" href="#a">A</a>');
    const spoken = await run(url, scripted([["Bold, toggle button, not pressed"], ["A, link"]]));
    expect(spoken.result.issues).toEqual([]);
    const silent = await run(url, scripted([["Bold, toggle button"], ["A, link"]]));
    expect(issueFor(silent.result, "focus-state-not-announced")).toMatchObject({
      element: { selector: "#bold" },
      expected: "not pressed",
      actual: "no state",
    });
  });

  it("false selected states NVDA does not speak and other state families are not required", async () => {
    const url = await page(
      '<div role="tablist" aria-label="Billing"><div role="tab" id="yearly" tabindex="0" aria-selected="false">Yearly</div></div>' +
        '<label>Email <input id="email" required aria-invalid="true"></label>',
    );
    const { result } = await run(url, scripted([["Yearly, tab"], ["Email, edit"]]));
    expect(result.issues).toEqual([]);
    expect(result.transcript.slice(0, 2).map((s) => s.result)).toEqual(["pass", "pass"]);
  });

  it("pressed=mixed is not required", async () => {
    const url = await page('<button id="bold" type="button" aria-pressed="mixed">Bold</button><a id="a" href="#a">A</a>');
    const { result } = await run(url, scripted([["Bold, toggle button"], ["A, link"]]));
    expect(result.issues).toEqual([]);
  });

  it("a state spoken in a separate utterance from the name and role is accepted", async () => {
    const speech = STATES_SPEECH.map((s, i) => (i === 1 ? ["FAQ, button", "expanded"] : s));
    const { result } = await run(STATES, scripted(speech));
    expect(result.issues).toEqual([]);
  });

  const openOnFocus = () =>
    page(
      '<button id="menu" type="button" aria-expanded="false">Menu</button><a id="a" href="#a">A</a>' +
        "<script>document.getElementById('menu').addEventListener('focus', function () {" +
        " this.setAttribute('aria-expanded', 'true'); });</script>",
    );

  it("a state that changes on focus is judged against the element's current state", async () => {
    const url = await openOnFocus();
    const { result } = await run(url, scripted([["Menu, button, expanded"], ["A, link"]]));
    expect(result.issues).toEqual([]);
    expect(result.transcript[0]).toMatchObject({ element: { selector: "#menu" }, result: "pass" });
  });

  it("a state that changes on focus and is never spoken is reported with its current wording", async () => {
    const url = await openOnFocus();
    const { result } = await run(url, scripted([["Menu, button"], ["A, link"]]));
    expect(flagged(result)).toEqual(["focus-state-not-announced #menu"]);
    expect(stateIssue(result, "#menu")).toMatchObject({ expected: "expanded", actual: "no state" });
  });
});

describe("runTabOrderCheck reverse walk", () => {
  const started = (result: CheckResult) => result.transcript.some((s) => s.action === "Reverse walk with Shift+Tab");
  const reverseSteps = (result: CheckResult) =>
    result.transcript.slice(result.transcript.findIndex((s) => s.action === "Reverse walk with Shift+Tab") + 1);
  const reversePage = (onShiftTab: string) =>
    page(
      '<a id="a" href="#a">A</a><a id="b" href="#b">B</a><a id="c" href="#c">C</a>' +
        "<script>document.addEventListener('keydown', function (e) {" +
        ` if (e.key === 'Tab' && e.shiftKey) { ${onShiftTab} } });</script>`,
    );

  it("a Shift+Tab that skips a stop is one focus-reverse-mismatch on the element focus landed on", async () => {
    const url = await reversePage("if (document.activeElement.id === 'c') { e.preventDefault(); document.getElementById('a').focus(); }");
    const { result, driver } = await run(url, scripted([]));
    expect(result.status).toBe("completed");
    expect(ruleIds(result)).toEqual(["focus-reverse-mismatch"]);
    expect(driver.keys).toEqual(["Tab", "Tab", "Tab", "Tab", "Shift+Tab"]);
    const index = result.transcript.length - 1;
    expect(result.transcript[index]).toMatchObject({ action: "Shift+Tab", element: { selector: "#a" }, expected: "#b", result: "info" });
    expect(issueFor(result, "focus-reverse-mismatch")).toMatchObject({
      outcome: "advisory",
      severity: "minor",
      wcag: ["2.4.3"],
      element: { selector: "#a", role: "link", name: "A" },
      message: "Shift+Tab from #c goes to #a instead of #b.",
      expected: "#b",
      actual: "#a",
      transcriptRefs: [index],
      stepsToReproduce: [
        "Open the page in Chrome with NVDA running",
        "Press Control+Home, then Tab from the start of the page until focus reaches #c",
        "Press Shift+Tab: focus goes to #a instead of #b",
      ],
    });
  });

  it("leaving the page before the first stop is a mismatch on the stop Shift+Tab was pressed from", async () => {
    const url = await reversePage("if (document.activeElement.id === 'b') { e.preventDefault(); document.activeElement.blur(); }");
    const { result, driver } = await run(url, scripted([]));
    expect(ruleIds(result)).toEqual(["focus-reverse-mismatch"]);
    expect(issueFor(result, "focus-reverse-mismatch")).toMatchObject({
      element: { selector: "#b" },
      message: "Shift+Tab from #b leaves the page instead of going to #a.",
      actual: "(left the page)",
    });
    expect(issueFor(result, "focus-reverse-mismatch")?.stepsToReproduce.at(-1)).toBe(
      "Press Shift+Tab: focus leaves the page instead of going to #a",
    );
    expect(result.transcript.slice(-2).map((s) => [s.action, s.spoken, s.result])).toEqual([
      ["Shift+Tab", "", "pass"],
      ["Shift+Tab", "(left the page)", "info"],
    ]);
    // Session start, before the reverse walk, and after it left the page.
    expect(driver.webContentFocuses).toBe(3);
  });

  it("runs only after a walk that left the page or scope, and not when disabled", async () => {
    const wrap = await page(
      '<a id="a" href="#a">A</a><a id="b" href="#b">B</a>' +
        "<script>document.getElementById('b').addEventListener('keydown', function (e) {" +
        " if (e.key === 'Tab' && !e.shiftKey) { e.preventDefault(); document.getElementById('a').focus(); } });</script>",
    );
    expect(started((await run(GOOD, scripted(GOOD_SPEECH), { maxStops: 3 })).result)).toBe(false);
    expect(started((await run(BAD, scripted(BAD_SPEECH))).result)).toBe(false);
    expect(started((await run(wrap, scripted([]))).result)).toBe(false);

    const off = await run(GOOD, scripted(GOOD_SPEECH), { reverse: false });
    expect(started(off.result)).toBe(false);
    expect(off.driver.keys).not.toContain("Shift+Tab");
    expect(off.driver.webContentFocuses).toBe(2);
  });

  it("an error in the reverse walk adds an info step and keeps the forward findings", async () => {
    const url = await page('<button id="x"></button><a id="y" href="#y">Y</a>');
    const driver = new FakeDriver(scripted([["button"], ["Y, link"]]));
    const result = await withSession({ url, driver, headless: true }, (s) => {
      driver.page = s.page;
      driver.failWebContent = true;
      return runTabOrderCheck(s);
    });
    expect(result.status).toBe("completed");
    expect(ruleIds(result)).toEqual(["focus-no-name"]);
    expect(driver.keys).not.toContain("Shift+Tab");
    expect(result.transcript.slice(-3).map((s) => [s.action, s.result])).toEqual([
      ["Reverse walk with Shift+Tab", "info"],
      ["Reverse walk stopped: NVDA lost the window", "info"],
      ["Could not return focus to the page: NVDA lost the window", "info"],
    ]);
  });

  it("stops with an info step when the last stop is gone from the page", async () => {
    const url = await page(
      '<a id="a" href="#a">A</a><a id="b" href="#b">B</a>' +
        "<script>document.getElementById('b').addEventListener('blur', function () { this.remove(); });</script>",
    );
    const { result, driver } = await run(url, scripted([]));
    expect(result.status).toBe("completed");
    expect(result.issues).toEqual([]);
    expect(driver.keys).not.toContain("Shift+Tab");
    expect(result.transcript.at(-1)).toMatchObject({
      action: "Reverse walk stopped: the last Tab stop is no longer on the page",
      result: "info",
    });
  });

  it("a positive tabindex page is retraced by the browser's Shift+Tab with no focus-reverse-mismatch", async () => {
    const url = await page('<a id="a" href="#a">A</a><button id="p" tabindex="1">P</button><a id="b" href="#b">B</a>');
    const { result } = await run(url, scripted([]));
    expect(result.status).toBe("completed");
    // Only the positive tabindex scan flags #p.
    expect(ruleIds(result)).toEqual(["focus-order-visual-mismatch"]);
    const forward = result.transcript.filter((s) => s.action === "Tab" && s.element !== undefined).map((s) => s.element?.selector);
    const reverse = reverseSteps(result);
    expect(reverse.length).toBeGreaterThan(0);
    expect(reverse.map((s) => [s.action, s.element?.selector, s.result])).toEqual(
      forward
        .slice(0, -1)
        .reverse()
        .map((sel) => ["Shift+Tab", sel, "pass"]),
    );
  });

  it("stops with an info step after the Shift+Tab cap when focus keeps cycling inside embedded content", async () => {
    // Inside the frame, Shift+Tab from its first link jumps to its last, so the reverse walk never reaches #a.
    const frame =
      "<a id='one' href='#1'>1</a><a id='two' href='#2'>2</a><script>document.addEventListener('keydown', function (e) {" +
      " if (e.key === 'Tab' && e.shiftKey && document.activeElement.id === 'one') { e.preventDefault(); document.getElementById('two').focus(); } });</script>";
    const url = await page(`<a id="a" href="#a">A</a><iframe title="Links" srcdoc="${frame}"></iframe><a id="b" href="#b">B</a>`);
    const { result, driver } = await run(url, scripted([]));
    expect(result.status).toBe("completed");
    expect(result.issues).toEqual([]);
    // Four stops walked (#a, two frame links, #b), so the cap is 4 + 2.
    expect(driver.keys.filter((k) => k === "Shift+Tab")).toHaveLength(6);
    expect(reverseSteps(result).slice(0, -1).map((s) => [s.action, s.result])).toEqual(Array.from({ length: 6 }, () => ["Shift+Tab", "info"]));
    expect(result.transcript.at(-1)).toMatchObject({ action: "Reverse walk stopped after 6 Shift+Tab presses", result: "info" });
  });

  it("after a walk that left the scope, a Shift+Tab out of the section is a mismatch worded for the section", async () => {
    const url = await page(
      '<a id="out" href="#out">Out</a><div id="sec"><a id="a" href="#a">A</a><a id="b" href="#b">B</a></div>' +
        '<a id="after" href="#after">After</a>' +
        "<script>document.getElementById('b').addEventListener('keydown', function (e) {" +
        " if (e.key === 'Tab' && e.shiftKey) { e.preventDefault(); document.getElementById('out').focus(); } });</script>",
    );
    const { result, driver } = await run(url, scripted([]), { scope: "#sec" });
    expect(result.status).toBe("completed");
    expect(ruleIds(result)).toEqual(["focus-reverse-mismatch"]);
    expect(driver.keys).toEqual(["Tab", "Tab", "Tab", "Shift+Tab"]);
    expect(reverseSteps(result).map((s) => [s.action, s.spoken, s.expected, s.result])).toEqual([["Shift+Tab", "", "#a", "info"]]);
    expect(issueFor(result, "focus-reverse-mismatch")).toMatchObject({
      element: { selector: "#b" },
      message: "Shift+Tab from #b leaves the section instead of going to #a.",
      expected: "#a",
      actual: "(left the section)",
      stepsToReproduce: [
        "Open the page in Chrome with NVDA running",
        'Press Control+Home, then Tab from the start of the section matching "#sec" until focus reaches #b',
        "Press Shift+Tab: focus leaves the section instead of going to #a",
      ],
    });
    // Session start and before the reverse walk; leaving the section is not leaving the page.
    expect(driver.webContentFocuses).toBe(2);
  });
});
