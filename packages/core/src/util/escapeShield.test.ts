import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withEscapeShield } from "./escapeShield.js";

let browser: Browser;
let page: Page;

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
}, 60_000);

afterAll(async () => {
  await browser?.close();
});

beforeEach(async () => {
  page = await browser.newPage();
  return () => page.close();
});

const dialogOpen = () => page.evaluate(() => document.querySelector("dialog")?.open ?? null);

describe("withEscapeShield", () => {
  it("keeps a closedby=any modal dialog open while shielded and lets Escape close it afterwards", async () => {
    await page.setContent(
      '<!doctype html><html lang="en"><body><dialog closedby="any" aria-label="D"><button>OK</button></dialog>' +
        '<script>document.querySelector("dialog").showModal();</script></body></html>',
    );
    expect(await dialogOpen()).toBe(true);
    await withEscapeShield(page, () => page.keyboard.press("Escape"));
    expect(await dialogOpen()).toBe(true);
    await page.keyboard.press("Escape");
    expect(await dialogOpen()).toBe(false);
  });

  it("keeps a custom aria-modal dialog with a document Escape handler open while shielded", async () => {
    await page.setContent(
      '<!doctype html><html lang="en"><body><div id="d" role="dialog" aria-modal="true" aria-label="D"><button>OK</button></div>' +
        '<script>document.addEventListener("keydown", (e) => { if (e.key === "Escape") document.getElementById("d").hidden = true; });' +
        'document.querySelector("#d button").focus();</script></body></html>',
    );
    const hidden = () => page.evaluate(() => document.getElementById("d")?.hidden ?? null);
    await withEscapeShield(page, () => page.keyboard.press("Escape"));
    expect(await hidden()).toBe(false);
    await page.keyboard.press("Escape");
    expect(await hidden()).toBe(true);
  });

  it("lets other keys through while shielded", async () => {
    await page.setContent(
      '<!doctype html><html lang="en"><body><script>window.keys = []; document.addEventListener("keydown", (e) => window.keys.push(e.key));</script></body></html>',
    );
    await withEscapeShield(page, () => page.keyboard.press("a"));
    expect(await page.evaluate(() => (window as unknown as { keys: string[] }).keys)).toEqual(["a"]);
  });

  it("removes the shield when the wrapped action throws and returns its result otherwise", async () => {
    await page.setContent(
      '<!doctype html><html lang="en"><body><dialog aria-label="D"><button>OK</button></dialog>' +
        '<script>document.querySelector("dialog").showModal();</script></body></html>',
    );
    await expect(withEscapeShield(page, () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await page.evaluate(() => Object.keys(window).filter((k) => k.startsWith("__bellA11yEscapeShield")))).toEqual([]);
    await page.keyboard.press("Escape");
    expect(await dialogOpen()).toBe(false);
    expect(await withEscapeShield(page, () => Promise.resolve(42))).toBe(42);
  });

  it("does not fail when the page navigated away during the wrapped action", async () => {
    await page.setContent('<!doctype html><html lang="en"><body><p>a</p></body></html>');
    await expect(withEscapeShield(page, () => page.goto("about:blank").then(() => "done"))).resolves.toBe("done");
  });
});
