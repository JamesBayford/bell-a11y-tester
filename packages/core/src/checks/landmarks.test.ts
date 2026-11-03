import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NavKind, ScreenReaderDriver } from "../drivers/ScreenReaderDriver.js";
import { withSession } from "../runner/session.js";
import type { CheckResult } from "../types.js";
import { runLandmarksCheck } from "./landmarks.js";

const GOOD = new URL("../../test-fixtures/landmarks-good.html", import.meta.url).href;
const BAD = new URL("../../test-fixtures/landmarks-bad.html", import.meta.url).href;
const NO_NEXT = ["no next landmark"];

type Script = (call: number) => string[];

// Each next() call returns the scripted phrases for that call; anything else is a no-op.
class FakeDriver implements ScreenReaderDriver {
  readonly name = "NVDA" as const;
  readonly version = "fake-1";
  calls = 0;
  constructor(private readonly script: Script) {}
  async start() {}
  async stop() {}
  async focusWebContent() {}
  async waitForFocus() {}
  async exitFocusMode() {}
  async press() {
    return [];
  }
  async next(kind: NavKind) {
    if (kind !== "landmark") throw new Error(`unexpected next(${kind})`);
    return this.script(this.calls++);
  }
  async previous() {
    return [];
  }
  async listen(): Promise<string[]> {
    return [];
  }
  async spokenLog() {
    return [];
  }
  async clearLog() {}
}

const scripted = (announcements: string[][]): Script => (call) => announcements[call] ?? NO_NEXT;

const GOOD_SPEECH = [
  ["banner landmark, Bell"],
  ["Primary, navigation landmark, Mobility, same page, link, Internet"],
  ["search landmark, Search, Search, edit, \uFFFC"],
  ["main landmark, Phones and plans"],
  ["Promo, region, Save 20 percent today"],
  ["Find a store, form landmark, Postal code, Postal code, edit, \uFFFC"],
  ["Related, complementary landmark, Related links"],
  ["content info landmark, Bell Canada"],
  ["Legal, navigation landmark, Privacy, same page, link"],
];
const GOOD_LANDMARKS = 9;
const BAD_SPEECH = [
  ["banner landmark, Bell"],
  ["navigation landmark, Mobility, same page, link, Internet"],
  ["Promo, region, Save 20 percent today, heading, level 2"],
  ["navigation landmark, Deals, same page, link"],
  ["content info landmark, Bell Canada"],
];
const BAD_RULES = [
  "content-outside-landmark",
  "content-outside-landmark",
  "landmark-duplicate-unlabelled",
  "landmark-duplicate-unlabelled",
  "landmark-no-main",
];

async function run(url: string, script: Script, scope?: string): Promise<{ result: CheckResult; driver: FakeDriver }> {
  const driver = new FakeDriver(script);
  const result = await withSession({ url, driver, headless: true, ...(scope !== undefined && { scope }) }, runLandmarksCheck);
  return { result, driver };
}

const ruleIds = (result: CheckResult) => result.issues.map((i) => i.ruleId).sort();
const issuesFor = (result: CheckResult, ruleId: string) => result.issues.filter((i) => i.ruleId === ruleId);

let tmp: string;
let pages = 0;
async function page(body: string): Promise<string> {
  const file = path.join(tmp, `page-${pages++}.html`);
  await writeFile(file, `<!doctype html><html lang="en"><head><title>t</title></head><body>${body}</body></html>`);
  return pathToFileURL(file).href;
}

beforeAll(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "bell-landmarks-"));
});
afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe("runLandmarksCheck", () => {
  it("good page: no issues and every landmark passes", async () => {
    const { result, driver } = await run(GOOD, scripted(GOOD_SPEECH));
    expect(result.status).toBe("completed");
    expect(result.issues).toEqual([]);
    expect(driver.calls).toBe(GOOD_LANDMARKS + 1);
    expect(result.transcript.map((s) => s.result)).toEqual([...Array<string>(GOOD_LANDMARKS).fill("pass"), "info"]);
    expect(result.transcript[1]).toMatchObject({
      index: 1,
      checkId: "landmarks",
      action: "D (next landmark)",
      spoken: "Primary, navigation landmark, Mobility, same page, link, Internet",
      expected: '"Primary, navigation landmark"',
      element: { name: "Primary", role: "navigation" },
    });
    expect(result.transcript.map((s) => s.element?.role)).toEqual([
      "banner",
      "navigation",
      "search",
      "main",
      "region",
      "form",
      "complementary",
      "contentinfo",
      "navigation",
      undefined,
    ]);
    expect(result.transcript[4]?.expected).toBe('"Promo, region"');
    expect(result.transcript[7]?.expected).toBe('"content info landmark"');
  });

  it("bad page: no main, two unlabelled navs, two groups of content outside landmarks", async () => {
    const { result } = await run(BAD, scripted(BAD_SPEECH));
    expect(result.status).toBe("completed");
    expect(ruleIds(result)).toEqual(BAD_RULES);
    expect(result.issues.every((i) => i.outcome === "advisory")).toBe(true);

    expect(issuesFor(result, "landmark-no-main")[0]).toMatchObject({
      message: "The page has no main landmark.",
      transcriptRefs: [],
      stepsToReproduce: [
        "Open the page in Chrome with NVDA running",
        "Press Escape to ensure browse mode",
        "Press Control+Home",
        "Press D repeatedly from the start of the page",
        'Listen for "main landmark"; it is never announced',
      ],
    });
    expect(issuesFor(result, "landmark-no-main")[0]?.element).toBeUndefined();

    const dupes = issuesFor(result, "landmark-duplicate-unlabelled");
    expect(dupes.map((i) => [i.element?.role, i.element?.name, i.transcriptRefs])).toEqual([
      ["navigation", "", [1]],
      ["navigation", "", [3]],
    ]);
    expect(dupes[0]).toMatchObject({
      message: "There are 2 navigation landmarks and this one has no name.",
      actual: "no name",
    });
    expect(dupes[0]?.stepsToReproduce.slice(2, 4)).toEqual([
      "Open the NVDA Elements List (NVDA+F7) and choose Landmarks",
      'Two or more "navigation" entries have no name',
    ]);

    const outside = issuesFor(result, "content-outside-landmark");
    // Skip link (first focusable) and aria-hidden / display:none / inert content are not reported.
    expect(outside.map((i) => i.element?.selector)).toEqual(["#orphan", "#chat"]);
    expect(outside.map((i) => i.message)).toEqual([
      "1 text item and 0 focusable elements in this element are outside any landmark.",
      "1 text item and 1 focusable element in this element are outside any landmark.",
    ]);
    expect(outside[1]?.element?.html).toContain("Chat with us");
    expect(outside[1]?.stepsToReproduce.at(-1)).toBe(
      "Read the content in #chat with the Down Arrow key; it is not inside any landmark NVDA announced",
    );
  });

  it("flags both navs that share a name, ignoring case and whitespace", async () => {
    const url = await page(
      '<main><p>Body</p></main><nav aria-label="Menu"><a href="#">A</a></nav><nav aria-label="  menu "><a href="#">B</a></nav>',
    );
    const { result } = await run(url, scripted([]));
    const dupes = issuesFor(result, "landmark-duplicate-unlabelled");
    expect(ruleIds(result)).toEqual(["landmark-duplicate-unlabelled", "landmark-duplicate-unlabelled"]);
    expect(dupes[0]?.message).toBe('There are 2 navigation landmarks and this one has the same name "Menu".');
    expect(dupes[0]?.stepsToReproduce[3]).toBe('Two or more "navigation" entries have the same name "Menu"');
  });

  it("distinctly labelled navs are fine; only the unlabelled one of three is flagged", async () => {
    const distinct = await page(
      '<main><p>Body</p></main><nav aria-label="Primary"><a href="#">A</a></nav><nav aria-label="Secondary"><a href="#">B</a></nav>',
    );
    expect((await run(distinct, scripted([]))).result.issues).toEqual([]);

    const mixed = await page(
      '<main><p>Body</p></main><nav aria-label="Primary"><a href="#">A</a></nav><nav aria-label="Secondary"><a href="#">B</a></nav><nav id="third"><a href="#">C</a></nav>',
    );
    const { result } = await run(mixed, scripted([]));
    expect(issuesFor(result, "landmark-duplicate-unlabelled").map((i) => i.element?.selector)).toEqual(["#third"]);
    expect(ruleIds(result)).toEqual(["landmark-duplicate-unlabelled"]);
  });

  it("exempts a later skip link that targets main but reports other in-page links outside landmarks", async () => {
    const url = await page(
      '<header id="hdr"><a href="#">Home</a></header><a id="skip" href="#content">Skip to content</a>' +
        '<a id="top" href="#hdr">Back to top</a><main><h1 id="content">Content</h1></main>',
    );
    const { result } = await run(url, scripted([]));
    expect(issuesFor(result, "content-outside-landmark").map((i) => i.element?.selector)).toEqual(["#top"]);
    expect(ruleIds(result)).toEqual(["content-outside-landmark"]);
  });

  it("groups by the outermost landmark-free ancestor below body", async () => {
    const url = await page(
      '<div id="app"><header><p>Bell</p></header><div id="promo"><p>One</p><p>Two <a href="/x">more</a></p></div>' +
        "<main><p>Body</p></main></div>",
    );
    const { result } = await run(url, scripted([]));
    const outside = issuesFor(result, "content-outside-landmark");
    expect(outside.map((i) => [i.element?.selector, i.message])).toEqual([
      ["#promo", "3 text items and 1 focusable element in this element are outside any landmark."],
    ]);
  });

  it("does not report live regions or dialogs outside landmarks, but does report plain sr-only text", async () => {
    const srOnly = "position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap";
    const url = await page(
      `<main><p>Body</p></main>` +
        `<div role="status" style="${srOnly}">Cart updated</div>` +
        '<div role="alert" class="toast">Plan saved</div>' +
        '<div role="dialog" aria-label="Cookies"><p>We use cookies</p><button type="button">Accept</button></div>' +
        '<div aria-live="polite">3 results</div>' +
        `<div id="hint" style="${srOnly}">Opens in a new window</div>`,
    );
    const { result } = await run(url, scripted([]));
    expect(ruleIds(result)).toEqual(["content-outside-landmark"]);
    expect(issuesFor(result, "content-outside-landmark").map((i) => i.element?.selector)).toEqual(["#hint"]);
  });

  it("reports text placed directly in a wrapper that also contains landmarks against the wrapper itself", async () => {
    const url = await page('<div id="app">Loose text<header><p>Bell</p></header><main><p>Body</p></main></div>');
    const { result } = await run(url, scripted([]));
    const outside = issuesFor(result, "content-outside-landmark");
    expect(outside.map((i) => [i.element?.selector, i.message])).toEqual([
      ["#app", "1 text item and 0 focusable elements in this element are outside any landmark."],
    ]);
    expect(outside[0]?.element?.html).toContain("Loose text");
    expect(ruleIds(result)).toEqual(["content-outside-landmark"]);
  });

  it("caps content-outside-landmark at 20 element issues plus one page-level issue", async () => {
    const url = await page(`<main><p>Body</p></main>${Array.from({ length: 23 }, (_, i) => `<p>Orphan ${i}</p>`).join("")}`);
    const { result } = await run(url, scripted([]));
    const outside = issuesFor(result, "content-outside-landmark");
    expect(outside).toHaveLength(21);
    expect(outside.slice(0, 20).every((i) => i.element !== undefined)).toBe(true);
    expect(outside[20]?.element).toBeUndefined();
    expect(outside[20]?.message).toBe("3 more areas of content are outside any landmark (only the first 20 are listed).");
  });

  it("scoped run skips page-level rules and limits duplicates to the scope", async () => {
    const url = await page(
      '<div id="wrap"><nav><a href="#">A</a></nav><nav><a href="#">B</a></nav></div><nav><a href="#">C</a></nav><p>Outside</p>',
    );
    const { result } = await run(url, scripted([["navigation landmark, A, link"], ["navigation landmark, B, link"]]), "#wrap");
    expect(ruleIds(result)).toEqual(["landmark-duplicate-unlabelled", "landmark-duplicate-unlabelled"]);
    expect(result.issues.map((i) => i.transcriptRefs)).toEqual([[0], [1]]);
    expect(result.issues[0]?.stepsToReproduce[2]).toBe("Open the NVDA Elements List (NVDA+F7) and choose Landmarks");
  });

  it("bad page scoped to the promo region has no issues", async () => {
    const speech = [BAD_SPEECH[2] ?? [], BAD_SPEECH[3] ?? []];
    const { result } = await run(BAD, scripted(speech), "#promo");
    expect(result.issues).toEqual([]);
    expect(result.transcript.map((s) => s.result)).toEqual(["pass", "pass", "info"]);
  });

  it("stops when NVDA announces a landmark outside the scope", async () => {
    const speech = [BAD_SPEECH[2] ?? [], BAD_SPEECH[3] ?? [], BAD_SPEECH[4] ?? [], ["Should not be reached"]];
    const { result, driver } = await run(BAD, scripted(speech), "#promo");
    expect(driver.calls).toBe(3);
    expect(result.transcript.at(-1)).toMatchObject({ spoken: "content info landmark, Bell Canada", result: "info" });
  });

  it("stops at 'no next landmark'; unannounced landmarks are transcript-only", async () => {
    const { result, driver } = await run(GOOD, scripted([GOOD_SPEECH[0] ?? []]));
    expect(driver.calls).toBe(2);
    expect(result.transcript.at(-1)).toMatchObject({ spoken: "no next landmark", result: "info" });
    expect(result.issues).toEqual([]);
  });

  it("records an unmatched announcement as info and keeps going", async () => {
    const speech = [GOOD_SPEECH[0] ?? [], ["Secondary, navigation landmark, Other, link"], ...GOOD_SPEECH.slice(1)];
    const { result } = await run(GOOD, scripted(speech));
    expect(result.transcript[1]).toMatchObject({ result: "info" });
    expect(result.transcript[1]?.element).toBeUndefined();
    expect(result.transcript.filter((s) => s.result === "pass")).toHaveLength(GOOD_LANDMARKS);
  });

  it("stops after expected.length + 3 steps when NVDA never says 'no next landmark'", async () => {
    const { result, driver } = await run(GOOD, () => ["Something else"]);
    expect(driver.calls).toBe(GOOD_LANDMARKS + 3);
    expect(result.status).toBe("completed");
    expect(result.transcript).toHaveLength(GOOD_LANDMARKS + 3);
  });

  it("returns errored with the first message line and the transcript so far when the driver throws", async () => {
    const { result } = await run(GOOD, (call) => {
      if (call === 2) throw new Error("NVDA went away\n    at secret stack");
      return GOOD_SPEECH[call] ?? [];
    });
    expect(result).toMatchObject({ checkId: "landmarks", status: "errored", error: "NVDA went away", issues: [] });
    expect(result.transcript).toHaveLength(2);
  });

  it("fingerprints are stable between runs and unique within a run", async () => {
    const first = (await run(BAD, scripted(BAD_SPEECH))).result.issues.map((i) => i.fingerprint);
    const second = (await run(BAD, scripted(BAD_SPEECH))).result.issues.map((i) => i.fingerprint);
    expect(second).toEqual(first);
    expect(new Set(first).size).toBe(first.length);
  });
});
