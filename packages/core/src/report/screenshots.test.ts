import { access, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { makeIssue } from "../checks/issue.js";
import type { Issue } from "../types.js";
import { captureScreenshots, type ScreenshotOptions } from "./screenshots.js";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const TALL = '<div style="height:3000px"></div><button id="far">Far</button><div style="height:3000px"></div>';

let browser: Browser;
let page: Page;
let tmp: string;

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
  tmp = await mkdtemp(path.join(tmpdir(), "bell-shots-"));
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await rm(tmp, { recursive: true, force: true });
});

beforeEach(async () => {
  // deviceScaleFactor defaults to 1, so PNG pixels equal CSS pixels.
  page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  return () => page.close();
});

const issueFor = (selector: string, message = "No accessible name"): Issue =>
  makeIssue("focus-no-name", { message, element: { selector, html: "<button>" }, stepsToReproduce: [], transcriptRefs: [] });

const pageIssue = (): Issue => makeIssue("focus-no-name", { message: "Page level", stepsToReproduce: [], transcriptRefs: [] });

async function capture(issues: readonly Issue[], opts: Partial<ScreenshotOptions> = {}) {
  const outDir = await mkdtemp(path.join(tmp, "out-"));
  const result = await captureScreenshots(page, issues, { outDir, ...opts });
  const files = await readdir(path.join(outDir, "screenshots"));
  return { ...result, outDir, files };
}

const scrollY = () => page.evaluate(() => window.scrollY);

async function shotBytes(result: Awaited<ReturnType<typeof capture>>, index = 0) {
  return readFile(path.join(result.outDir, result.issues[index]?.screenshotPath ?? ""));
}

// IHDR: width at bytes 16-19, height at 20-23, big-endian.
const pngSize = (bytes: Buffer) => ({ width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) });

const FIELD = "display:block;width:200px;height:24px;margin:4px;overflow:hidden";
const fieldsPage = (v: string) => `
  <div id="form" style="width:560px;font:16px sans-serif">
    <input type="password" value="${v}-pw" style="${FIELD}">
    <input type="email" value="${v}@example.com" style="${FIELD}">
    <input type="tel" value="${v}-555" style="${FIELD}">
    <input type="text" value="${v}-txt" style="${FIELD}">
    <textarea style="${FIELD};height:40px;resize:none">${v}-ta</textarea>
    <div contenteditable="TRUE" style="${FIELD}">${v}-ce</div>
    <div contenteditable="plaintext-only" style="${FIELD}">${v}-pt</div>
    <iframe srcdoc="<input value='${v}-if'>" style="${FIELD};height:40px;border:0"></iframe>
  </div>`;

describe("captureScreenshots", () => {
  it("writes screenshots/<fingerprint>.png per element issue and returns new issues with relative paths", async () => {
    await page.setContent('<button id="a">A</button><button id="b">B</button>');
    const issues = [issueFor("#a"), issueFor("#b")];
    const before = structuredClone(issues);

    const { issues: out, notes, outDir, files } = await capture(issues);

    expect(notes).toEqual([]);
    expect(issues).toEqual(before);
    expect(issues.every((i) => i.screenshotPath === undefined)).toBe(true);
    expect(out).toHaveLength(2);
    for (const [i, issue] of out.entries()) {
      expect(issue).not.toBe(issues[i]);
      expect(issue.screenshotPath).toBe(`screenshots/${issues[i]?.fingerprint}.png`);
      const bytes = await readFile(path.join(outDir, issue.screenshotPath ?? ""));
      expect(bytes.length).toBeGreaterThan(PNG_SIGNATURE.length);
      expect([...bytes.subarray(0, 8)]).toEqual(PNG_SIGNATURE);
    }
    expect(files.sort()).toEqual(issues.map((i) => `${i.fingerprint}.png`).sort());
  });

  it("writes one file per fingerprint and gives every issue sharing it the same path", async () => {
    await page.setContent('<button id="a">A</button>');
    const first = issueFor("#a", "First");
    const second = issueFor("#a", "Second");
    expect(second.fingerprint).toBe(first.fingerprint);

    const { issues: out, files } = await capture([first, second]);

    expect(files).toEqual([`${first.fingerprint}.png`]);
    expect(out[0]?.screenshotPath).toBe(`screenshots/${first.fingerprint}.png`);
    expect(out[1]?.screenshotPath).toBe(out[0]?.screenshotPath);
  });

  it("skips page-level issues and notes them", async () => {
    await page.setContent('<button id="a">A</button>');

    const { issues: out, notes } = await capture([pageIssue(), issueFor("#a")]);

    expect(out[0]?.screenshotPath).toBeUndefined();
    expect(out[1]?.screenshotPath).toBeDefined();
    expect(notes).toEqual(["1 issue has no element to capture"]);
  });

  it("notes missing and invalid selectors without throwing", async () => {
    await page.setContent('<button id="a">A</button>');

    const { issues: out, notes, files } = await capture([issueFor("#nope"), issueFor("##bad[")]);

    expect(out.map((i) => i.screenshotPath)).toEqual([undefined, undefined]);
    expect(notes).toEqual(["2 elements were not found or not visible on the page"]);
    expect(files).toEqual([]);
  });

  it("notes zero-size and display:none elements", async () => {
    await page.setContent('<div id="z" style="width:0;height:0"></div><button id="h" style="display:none">H</button>');

    const { issues: out, notes, files } = await capture([issueFor("#z"), issueFor("#h")]);

    expect(out.map((i) => i.screenshotPath)).toEqual([undefined, undefined]);
    expect(notes).toEqual(["2 elements were not found or not visible on the page"]);
    expect(files).toEqual([]);
  });

  it("stops at maxScreenshots and notes it", async () => {
    await page.setContent('<button id="a">A</button><button id="b">B</button><button id="c">C</button>');

    const { issues: out, notes, files } = await capture([issueFor("#a"), issueFor("#b"), issueFor("#c")], { maxScreenshots: 2 });

    expect(out.map((i) => i.screenshotPath !== undefined)).toEqual([true, true, false]);
    expect(files).toHaveLength(2);
    expect(notes).toEqual(["Stopped after 2 screenshots"]);
  });

  it("removes the highlight overlay and restores the scroll position", async () => {
    await page.setContent(TALL);
    await page.evaluate(() => window.scrollTo(0, 100));

    const { issues: out } = await capture([issueFor("#far")]);

    expect(out[0]?.screenshotPath).toBeDefined();
    expect(await page.evaluate(() => document.getElementById("bell-a11y-highlight"))).toBeNull();
    expect(await scrollY()).toBe(100);
  });

  it("scrolls an element far down the page into view for the capture", async () => {
    await page.setContent(TALL);
    expect(await scrollY()).toBe(0);

    const { issues: out, notes, outDir } = await capture([issueFor("#far")]);

    expect(notes).toEqual([]);
    const bytes = await readFile(path.join(outDir, out[0]?.screenshotPath ?? ""));
    expect([...bytes.subarray(0, 8)]).toEqual(PNG_SIGNATURE);
    expect(await scrollY()).toBe(0);
  });

  it("masks form field values when maskInputs is true", async () => {
    await page.setContent('<input id="i" value="s3cr3t" style="font-size:24px;width:200px">');
    const issue = issueFor("#i");

    const masked = await capture([issue], { maskInputs: true });
    const plain = await capture([issue], { maskInputs: false });

    const maskedBytes = await readFile(path.join(masked.outDir, masked.issues[0]?.screenshotPath ?? ""));
    const plainBytes = await readFile(path.join(plain.outDir, plain.issues[0]?.screenshotPath ?? ""));
    expect(maskedBytes.equals(plainBytes)).toBe(false);
  });

  it("produces identical PNGs for pages differing only in field, editable and iframe values when masked", async () => {
    const issue = issueFor("#form");

    await page.setContent(fieldsPage("alpha"));
    const maskedA = await shotBytes(await capture([issue], { maskInputs: true }));
    const plainA = await shotBytes(await capture([issue], { maskInputs: false }));
    await page.setContent(fieldsPage("zeta9"));
    const maskedB = await shotBytes(await capture([issue], { maskInputs: true }));
    const plainB = await shotBytes(await capture([issue], { maskInputs: false }));

    expect(plainA.equals(plainB)).toBe(false);
    expect(maskedA.equals(maskedB)).toBe(true);
  });

  it("widens a small element's clip to 640x320", async () => {
    await page.setContent('<button id="a" style="width:80px;height:30px">A</button>');

    const bytes = await shotBytes(await capture([issueFor("#a")]));

    expect(pngSize(bytes)).toEqual({ width: 640, height: 320 });
  });

  it("keeps a 640x320 clip for an element in the bottom-right corner", async () => {
    await page.setContent('<button id="br" style="position:fixed;right:0;bottom:0;width:80px;height:30px">BR</button>');

    const bytes = await shotBytes(await capture([issueFor("#br")]));

    expect(pngSize(bytes)).toEqual({ width: 640, height: 320 });
  });

  it("limits the clip height to the viewport for an element taller than the viewport", async () => {
    await page.setContent('<div id="tall" style="width:200px;height:2000px;background:#ccc"></div>');

    const bytes = await shotBytes(await capture([issueFor("#tall")]));

    expect(pngSize(bytes).height).toBe(600);
  });

  it("limits the clip to a viewport smaller than 640x320", async () => {
    await page.setViewportSize({ width: 500, height: 300 });
    await page.setContent('<button id="a" style="width:80px;height:30px">A</button>');

    const bytes = await shotBytes(await capture([issueFor("#a")]));

    expect(pngSize(bytes)).toEqual({ width: 500, height: 300 });
  });

  it("skips an issue whose fingerprint is not 16 hex chars and writes nothing outside outDir", async () => {
    await page.setContent('<button id="a">A</button>');
    const evil: Issue = { ...issueFor("#a"), fingerprint: "../evil" };

    const { issues: out, notes, outDir, files } = await capture([evil]);

    expect(out[0]?.screenshotPath).toBeUndefined();
    expect(notes).toEqual(["1 issue was skipped (invalid fingerprint)"]);
    expect(files).toEqual([]);
    expect(await readdir(outDir)).toEqual(["screenshots"]);
    await expect(access(path.join(outDir, "evil.png"))).rejects.toThrow();
  });

  it("rejects invalid options", async () => {
    await page.setContent('<button id="a">A</button>');
    const outDir = path.join(tmp, "unused");
    const issues = [issueFor("#a")];

    await expect(captureScreenshots(page, issues, { outDir: "relative/dir" })).rejects.toThrow("outDir must be an absolute path");
    for (const maxScreenshots of [0, -1, 1.5, Number.NaN]) {
      await expect(captureScreenshots(page, issues, { outDir, maxScreenshots })).rejects.toThrow("maxScreenshots must be a positive integer");
    }
    for (const padding of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(captureScreenshots(page, issues, { outDir, padding })).rejects.toThrow("padding must be a non-negative number");
    }
    await expect(access(outDir)).rejects.toThrow();
  });

  it("does not move focus", async () => {
    await page.setContent(`<input id="f">${TALL}`);
    await page.focus("#f");

    const { issues: out } = await capture([issueFor("#far")]);

    expect(out[0]?.screenshotPath).toBeDefined();
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("f");
  });
});
