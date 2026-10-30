import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withMarkerTitle } from "./markerTitle.js";

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
});

afterAll(async () => {
  await browser.close();
});

describe("withMarkerTitle", () => {
  it("uses a supplied marker as the title during the action and restores the original title", async () => {
    const page = await browser.newPage();
    await page.setContent("<!doctype html><html><head><title>Original</title></head><body></body></html>");
    let seen: { marker: string; title: string } | undefined;
    await withMarkerTitle(
      page,
      async (marker) => {
        seen = { marker, title: await page.title() };
      },
      "Bell Tester supplied-marker",
    );
    expect(seen).toEqual({ marker: "Bell Tester supplied-marker", title: "Bell Tester supplied-marker" });
    expect(await page.title()).toBe("Original");
    await page.close();
  });
});
