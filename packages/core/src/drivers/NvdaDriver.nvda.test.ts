import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { matchExpectation, type SpeechExpectation } from "../speech/matchExpectation.js";
import { nvdaTestTimeout, useNvdaHarness } from "../testing/nvdaTestHarness.js";
import { NvdaDriver } from "./NvdaDriver.js";

// 1x1 transparent PNG so the image renders without network access.
const PIXEL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const HTML = `<!doctype html>
<html lang="en">
<head><title>Bell A11y NVDA driver fixture</title></head>
<body>
  <!-- Ctrl+Home puts NVDA on this text, so the first next(kind) reaches the first match. -->
  <p>Fixture start</p>
  <nav aria-label="Primary">
    <a href="#first">First link</a>
    <a href="#second">Second link</a>
  </nav>
  <main>
    <h1>Driver fixture</h1>
    <h2>Section heading</h2>
    <label for="full-name">Full name</label>
    <input id="full-name" type="text" required>
    <label><input type="checkbox"> Subscribe</label>
    <button type="button">Plain button</button>
    <button type="button" aria-expanded="false">Menu button</button>
    <img src="${PIXEL}" alt="Bell logo" width="32" height="32">
  </main>
</body>
</html>`;

const driver = useNvdaHarness("all").driver();
let browser: Browser | undefined;
let page: Page;

function expectSpoken(phrases: string[], expected: SpeechExpectation): void {
  const results = phrases.map((phrase) => matchExpectation(phrase, expected));
  const detail = `phrases ${JSON.stringify(phrases)} mismatches ${JSON.stringify(results.map((r) => r.mismatches))}`;
  expect(results.some((r) => r.ok), detail).toBe(true);
}

beforeAll(async () => {
  browser = await chromium.launch({ headless: false });
  page = await browser.newPage();
  await page.setContent(HTML);
  await driver.start();
  await driver.focusWebContent(page);
  expect(await page.title()).toBe("Bell A11y NVDA driver fixture");
}, nvdaTestTimeout({ workMs: 15_000 }));

afterAll(async () => {
  try {
    await driver.stop();
  } finally {
    await browser?.close();
  }
});

beforeEach(async () => {
  await driver.press("Control+Home");
  await driver.clearLog();
});

describe("NvdaDriver", () => {
  // Runs first so DOM focus has not moved yet.
  it("press(Tab) from the top lands on the first link", async () => {
    expectSpoken(await driver.press("Tab"), { name: "First link", role: "link" });
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("First link");
  });

  it("refuses start() while already started", async () => {
    await expect(driver.start()).rejects.toThrow(/already started/);
  });

  it("refuses start() on a second driver while NVDA is running", async () => {
    await expect(new NvdaDriver().start()).rejects.toThrow(/nvda\.exe is already running/);
  });

  it("next(heading) announces both headings with levels", async () => {
    expectSpoken(await driver.next("heading"), { name: "Driver fixture", role: "heading", level: 1 });
    expectSpoken(await driver.next("heading"), { name: "Section heading", role: "heading", level: 2 });
  });

  it("previous(heading) moves back to the h1", async () => {
    await driver.next("heading");
    await driver.next("heading");
    expectSpoken(await driver.previous("heading"), { name: "Driver fixture", role: "heading", level: 1 });
  });

  it("next(landmark) announces navigation then main", async () => {
    expectSpoken(await driver.next("landmark"), { role: "navigation" });
    expectSpoken(await driver.next("landmark"), { role: "main" });
  });

  it("next(link) announces the first link", async () => {
    expectSpoken(await driver.next("link"), { name: "First link", role: "link" });
  });

  it("next(formField) announces the required textbox then the unchecked checkbox", async () => {
    expectSpoken(await driver.next("formField"), { name: "Full name", role: "textbox", states: ["required"] });
    expectSpoken(await driver.next("formField"), { name: "Subscribe", role: "checkbox", states: ["checked=false"] });
  });

  it("next(button) announces the collapsed menu button", async () => {
    expectSpoken(await driver.next("button"), { name: "Plain button", role: "button" });
    expectSpoken(await driver.next("button"), { name: "Menu button", role: "button", states: ["expanded=false"] });
  });

  it("next(graphic) announces the image alt text", async () => {
    expectSpoken(await driver.next("graphic"), { name: "Bell logo", role: "img" });
  });

  it("each action returns only its own phrases", async () => {
    const first = await driver.next("heading");
    const second = await driver.next("heading");
    expect(await driver.spokenLog()).toEqual([...first, ...second]);
  });

  // Runs last: it moves NVDA to another window.
  it("focusWebContent works on a page without <title> and removes the marker title", { timeout: nvdaTestTimeout({ workMs: 10_000 }) }, async () => {
    const untitled = await browser!.newPage();
    try {
      await untitled.setContent("<!doctype html><html lang=\"en\"><body><p>Untitled start</p></body></html>");
      await driver.focusWebContent(untitled);
      expect(await untitled.evaluate(() => document.querySelector("title") === null)).toBe(true);
    } finally {
      await untitled.close();
    }
  });
});
