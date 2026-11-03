import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import axe from "axe-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildExpectations } from "../ax/buildExpectations.js";
import { uniqueSelector } from "../ax/selector.js";
import { snippetSource } from "../ax/snippet.js";
import type { ScreenReaderDriver } from "../drivers/ScreenReaderDriver.js";
import { withSession, type Session } from "../runner/session.js";
import type { CheckResult } from "../types.js";
import { issuesFromAxeResults, runAxeCheck, validateAxeOptions, wcagFromTags, type AxeOptions, type AxePageResult, type AxeRuleResult } from "./axe.js";

const GOOD = new URL("../../test-fixtures/axe-good.html", import.meta.url).href;
const BAD = new URL("../../test-fixtures/axe-bad.html", import.meta.url).href;
const GIF = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const START_STEP = `axe-core ${axe.version} (WCAG 2.1 A/AA + best practice; region rule handled by the landmarks check)`;

// The axe check is DOM only; any screen reader navigation fails the test.
class NoSpeechDriver implements ScreenReaderDriver {
  readonly name = "NVDA" as const;
  readonly version = "fake-1";
  async start() {}
  async stop() {}
  async focusWebContent() {}
  async waitForFocus(): Promise<void> {
    throw new Error("unexpected waitForFocus");
  }
  async exitFocusMode(): Promise<void> {
    throw new Error("unexpected exitFocusMode");
  }
  async press(): Promise<string[]> {
    throw new Error("unexpected press");
  }
  async next(): Promise<string[]> {
    throw new Error("unexpected next");
  }
  async previous(): Promise<string[]> {
    throw new Error("unexpected previous");
  }
  async listen(): Promise<string[]> {
    return [];
  }
  async spokenLog() {
    return [];
  }
  async clearLog() {}
}

function withPage<T>(url: string, fn: (s: Session) => Promise<T>, scope?: string): Promise<T> {
  return withSession({ url, driver: new NoSpeechDriver(), headless: true, ...(scope !== undefined && { scope }) }, fn);
}

const run = (url: string, opts?: AxeOptions, scope?: string): Promise<CheckResult> =>
  withPage(url, (s) => runAxeCheck(s, opts), scope);

const ruleIds = (result: CheckResult) => [...new Set(result.issues.map((i) => i.ruleId))].sort();
const issuesFor = (result: CheckResult, ruleId: string) => result.issues.filter((i) => i.ruleId === ruleId);

let tmp: string;
let pages = 0;
async function page(body: string, head = ""): Promise<string> {
  const file = path.join(tmp, `page-${pages++}.html`);
  await writeFile(file, `<!doctype html><html lang="en"><head>${head}<title>t</title></head><body>${body}</body></html>`);
  return pathToFileURL(file).href;
}

// Accessor on window.axe catches the injected axe and swaps its run(); the same trick a hostile page could use.
const trapAxeRun = (runBody: string) =>
  "<script>(function () { var real; Object.defineProperty(window, 'axe', { configurable: true, " +
  "set: function (v) { real = v; }, " +
  `get: function () { return real && { version: real.version, run: function () { ${runBody} } }; } }); })();</script>`;

const DEQUE_URL = "https://dequeuniversity.com/rules/axe/4.14/image-alt";
const rule = (over: Partial<AxeRuleResult> = {}): AxeRuleResult => ({
  id: "image-alt",
  impact: "critical",
  tags: ["wcag2a", "wcag111"],
  help: "Images must have alternative text",
  helpUrl: DEQUE_URL,
  description: "Ensure img elements have alternative text",
  total: 1,
  nodes: [{ selector: "#a", html: '<img id="a">', failureSummary: "Fix this" }],
  ...over,
});
const raw = (violations: AxeRuleResult[], incomplete: AxeRuleResult[] = [], hasFrames = false): AxePageResult => ({
  hasFrames,
  violations,
  incomplete,
});

beforeAll(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "bell-axe-"));
});
afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe("wcagFromTags", () => {
  it("maps wcag SC tags to WCAG 2.1 A/AA criteria and drops level, 2.2-only and unknown tags", () => {
    expect(wcagFromTags(["cat.color", "wcag2aa", "wcag143", "EN-9.1.4.3"])).toEqual(["1.4.3"]);
    expect(wcagFromTags(["wcag21aa", "wcag1412", "wcag1410"])).toEqual(["1.4.12", "1.4.10"]);
    expect(wcagFromTags(["wcag22aa", "wcag258", "wcag2411"])).toEqual([]);
    expect(wcagFromTags(["wcag2a", "wcag111", "wcag412", "wcag111"])).toEqual(["1.1.1", "4.1.2"]);
    expect(wcagFromTags(["wcag2aaa", "wcag146", "best-practice"])).toEqual([]);
  });
});

describe("validateAxeOptions", () => {
  it("applies defaults and accepts positive integers", () => {
    expect(validateAxeOptions()).toEqual({ maxNodesPerRule: 20, timeoutMs: 60_000 });
    expect(validateAxeOptions({ maxNodesPerRule: 1, timeoutMs: 200 })).toEqual({ maxNodesPerRule: 1, timeoutMs: 200 });
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects timeoutMs and maxNodesPerRule of %s", (value) => {
    expect(() => validateAxeOptions({ timeoutMs: value })).toThrow(
      `runAxeCheck: timeoutMs must be a positive integer (got ${String(value)}).`,
    );
    expect(() => validateAxeOptions({ maxNodesPerRule: value })).toThrow(
      `runAxeCheck: maxNodesPerRule must be a positive integer (got ${String(value)}).`,
    );
  });

  it("runAxeCheck rejects invalid options before touching the session", async () => {
    const session = new Proxy({} as Session, {
      get() {
        throw new Error("session was used");
      },
    });
    await expect(runAxeCheck(session, { timeoutMs: 0 })).rejects.toThrow(/timeoutMs must be a positive integer/);
    await expect(runAxeCheck(session, { maxNodesPerRule: -3 })).rejects.toThrow(/maxNodesPerRule must be a positive integer/);
  });
});

describe("issuesFromAxeResults", () => {
  it("defaults a null impact to moderate, drops 2.2-only tags and summarizes failureSummary", () => {
    const { issues, info } = issuesFromAxeResults(
      raw([
        rule({ id: "fake-22", impact: null, tags: ["wcag22aa", "wcag258"], help: "H22", description: "D22", nodes: [{ selector: "#t", html: "<p>", failureSummary: "Fix any of the following:\n  Line one\n  Line two" }] }),
        rule({ id: "fake-mixed", impact: "minor", tags: ["wcag2a", "wcag111", "wcag258"], nodes: [{ selector: "#t", html: "<p>", failureSummary: "" }] }),
      ]),
    );
    expect(issues.map((i) => [i.ruleId, i.outcome, i.severity, i.wcag])).toEqual([
      ["axe/fake-22", "advisory", "moderate", []],
      ["axe/fake-mixed", "fail", "minor", ["1.1.1"]],
    ]);
    expect(issues[0]).toMatchObject({ message: "H22", expected: "D22", actual: "Line one; Line two" });
    expect(issues[1]?.actual).toBeUndefined();
    expect(info).toEqual(["2 violations, 0 needing review"]);
    expect(issuesFromAxeResults(raw([rule()])).capped).toEqual([]);
  });

  it("maps incomplete results to needs-review and records scope and unlisted nodes", () => {
    const { issues, info, capped } = issuesFromAxeResults(raw([], [rule({ total: 4 })], true), { scope: "#main" });
    expect(capped).toEqual(["axe/image-alt"]);
    expect(issues.map((i) => [i.ruleId, i.outcome, i.element?.selector])).toEqual([["axe/image-alt", "needs-review", "#a"]]);
    expect(issues[0]?.stepsToReproduce).toEqual(["Open the page", `Run axe-core ${axe.version} rule image-alt within #main`, "Inspect #a"]);
    expect(info).toEqual([
      "axe rule image-alt: 3 more elements not listed",
      "0 violations, 4 needing review",
      "Content inside iframes was not checked by axe",
    ]);
  });

  it("keeps only https://dequeuniversity.com/ help URLs", () => {
    const urls = [
      DEQUE_URL,
      "javascript:alert(1)",
      "https://evil.example/",
      "https://dequeuniversity.com.evil.example/x",
      "http://dequeuniversity.com/rules",
      "https://dequeuniversity.com@evil.example/",
    ];
    const { issues } = issuesFromAxeResults(raw(urls.map((helpUrl, i) => rule({ id: `r${i}`, helpUrl }))));
    expect(issues.map((i) => i.helpUrl)).toEqual([DEQUE_URL, undefined, undefined, undefined, undefined, undefined]);
    expect(issues.slice(1).every((i) => !("helpUrl" in i))).toBe(true);
  });

  it("skips results with an unexpected rule id and counts them in an info step", () => {
    const { issues, info } = issuesFromAxeResults(
      raw([rule({ id: "Bad Id" }), rule({ id: "../x" }), rule()], [rule({ id: "" })]),
    );
    expect(issues.map((i) => i.ruleId)).toEqual(["axe/image-alt"]);
    expect(info).toEqual(["3 axe results ignored (unexpected rule id)", "1 violations, 0 needing review"]);
  });

  it("caps help, description and failureSummary at 300 characters", () => {
    const long = "x".repeat(1000);
    const { issues } = issuesFromAxeResults(
      raw([rule({ id: "fake-long", help: long, description: long, nodes: [{ selector: "#a", html: "", failureSummary: long }] })]),
    );
    const issue = issues[0];
    expect(issue?.message.length).toBe(300);
    expect(issue?.expected?.length).toBe(300);
    expect(issue?.actual?.length).toBe(300);
    expect(issue?.message.endsWith("\u2026")).toBe(true);
  });

  it("says why aria-allowed-role fails and what the correct markup is (feedback: language menu button)", () => {
    const summary = "Fix any of the following:\n  ARIA role menu is not allowed for given element";
    const { issues } = issuesFromAxeResults(
      raw([
        rule({
          id: "aria-allowed-role",
          help: "ARIA role should be appropriate for the element",
          nodes: [
            { selector: "#lang", html: '<button id="lang" role="menu">', failureSummary: summary },
            { selector: "#nav", html: '<a id="nav" role="menu" href="/">', failureSummary: summary },
          ],
        }),
      ]),
    );
    expect(issues.map((i) => [i.message, i.actual, i.expected])).toEqual([
      [
        "ARIA role should be appropriate for the element",
        'role="menu" is not allowed on a <button> element',
        'A <button> that opens a menu must keep its button role. Remove role="menu" from the button, add aria-haspopup="menu" and aria-expanded to it, and put role="menu" on the list it opens.',
      ],
      [
        "ARIA role should be appropriate for the element",
        'role="menu" is not allowed on an <a> element',
        'Remove role="menu" from the <a>. An <a> has its own role, and "menu" changes how screen readers announce it. If it must act as a menu, use an element that allows that role (such as a <div> or <ul>) with the matching keyboard behaviour.',
      ],
    ]);
  });

  it("uses plain-language fixes for common rules and separates contrast review from contrast failures", () => {
    const { issues } = issuesFromAxeResults(
      raw([rule({ id: "button-name" }), rule({ id: "color-contrast" })], [rule({ id: "color-contrast" })]),
    );
    expect(issues[0]?.expected).toMatch(/^Give the button a name/);
    expect(issues[1]?.expected).toMatch(/^Change the text or background colour/);
    expect(issues[2]?.expected).toMatch(/^Check the text against what is behind it/);
  });
});

describe("runAxeCheck", () => {
  it("good page: completed with no issues", async () => {
    const result = await run(GOOD);
    expect(result).toMatchObject({ checkId: "axe", status: "completed", issues: [] });
    expect(result).not.toHaveProperty("cappedRules");
    expect(result.transcript).toEqual([
      { index: 0, checkId: "axe", action: START_STEP, spoken: "", result: "info" },
      { index: 1, checkId: "axe", action: "0 violations, 0 needing review", spoken: "", result: "info" },
    ]);
  });

  it("bad page: maps rules to fail / advisory / needs-review with WCAG 2.1 SCs and never reports region", async () => {
    const result = await run(BAD);
    expect(result.status).toBe("completed");
    expect(ruleIds(result)).toEqual(
      expect.arrayContaining([
        "axe/button-name",
        "axe/color-contrast",
        "axe/duplicate-id-aria",
        "axe/heading-order",
        "axe/image-alt",
        "axe/label",
      ]),
    );
    expect(ruleIds(result)).not.toContain("axe/region");
    expect(result.issues.every((i) => i.checkId === "axe" && i.transcriptRefs.length === 0)).toBe(true);

    const pick = (ruleId: string) => issuesFor(result, ruleId).map((i) => [i.element?.selector, i.outcome, i.severity, i.wcag]);
    expect(pick("axe/image-alt")).toEqual([["#hero", "fail", "critical", ["1.1.1"]]]);
    expect(pick("axe/color-contrast")).toEqual([["#faint", "fail", "serious", ["1.4.3"]]]);
    expect(pick("axe/label")).toEqual([["#email", "fail", "critical", ["4.1.2"]]]);
    expect(pick("axe/button-name")).toEqual([["#empty", "fail", "critical", ["4.1.2"]]]);
    expect(pick("axe/heading-order")).toEqual([["#skipped", "advisory", "moderate", []]]);
    const dup = issuesFor(result, "axe/duplicate-id-aria");
    expect(dup.length).toBeGreaterThan(0);
    expect(dup.every((i) => i.outcome === "needs-review" && i.wcag.join() === "4.1.2")).toBe(true);

    const img = issuesFor(result, "axe/image-alt")[0];
    expect(img?.message).not.toBe("");
    expect(img?.expected).not.toBe("");
    expect(img?.actual).toMatch(/alt/i);
    expect(img?.actual?.length).toBeLessThanOrEqual(300);
    expect(img?.element?.html).toContain('id="hero"');
    expect(img?.helpUrl).toMatch(/^https:\/\/dequeuniversity\.com\/rules\/axe\/.*image-alt/);
    expect(img?.stepsToReproduce).toEqual(["Open the page", `Run axe-core ${axe.version} rule image-alt`, "Inspect #hero"]);

    const fingerprints = result.issues.map((i) => i.fingerprint);
    expect(new Set(fingerprints).size).toBe(fingerprints.length);
    expect(result.transcript[0]?.action).toBe(START_STEP);
    expect(result.transcript.at(-1)?.action).toMatch(/^\d+ violations, \d+ needing review$/);
  });

  it("scope limits results to the scoped element", async () => {
    const result = await run(BAD, {}, "#signup");
    expect(result.status).toBe("completed");
    expect(ruleIds(result)).toEqual(["axe/label"]);
    expect(result.issues[0]?.stepsToReproduce[1]).toBe(`Run axe-core ${axe.version} rule label within #signup`);
  });

  it("caps nodes per rule and records an info step for the rest", async () => {
    const imgs = Array.from({ length: 5 }, (_, i) => `<img id="i${i}" src="${GIF}" width="10" height="10">`).join("");
    const result = await run(await page(`<main><h1>T</h1>${imgs}</main>`), { maxNodesPerRule: 2 });
    expect(issuesFor(result, "axe/image-alt").map((i) => i.element?.selector)).toEqual(["#i0", "#i1"]);
    expect(result.transcript.map((s) => s.action)).toContain("axe rule image-alt: 3 more elements not listed");
    expect(result.transcript.map((s) => s.action)).toContain("5 violations, 0 needing review");
    expect(result.cappedRules).toEqual(["axe/image-alt"]);
  });

  it("ignores a page's own preconfigured window.axe and runs the bundled one", async () => {
    const ownAxe = `<script>window.axe = { version: ${JSON.stringify(axe.version)}, run: function () { return Promise.resolve({ violations: [], incomplete: [] }); } };</script>`;
    const result = await run(await page(`<main><h1>T</h1><img id="pic" src="${GIF}" width="10" height="10"></main>${ownAxe}`));
    expect(result.status).toBe("completed");
    expect(issuesFor(result, "axe/image-alt").map((i) => i.element?.selector)).toEqual(["#pic"]);
  });

  it("uses the same selector and snippet format as the other checks", async () => {
    const url = await page('<main><h1>T</h1><div><p>Intro</p><button type="button"></button></div></main>');
    const { issue, selector, html, expected } = await withPage(url, async (s) => {
      const result = await runAxeCheck(s);
      const handle = await s.page.$("main button");
      if (handle === null) throw new Error("button missing");
      return {
        issue: issuesFor(result, "axe/button-name")[0],
        selector: await uniqueSelector(handle),
        html: (await s.page.evaluate(`(${snippetSource})(document.querySelector("main button"))`)) as string,
        expected: (await buildExpectations(s.page)).find((e) => e.role === "button"),
      };
    });
    expect(selector).not.toMatch(/^#/);
    expect(issue?.element).toEqual({ selector, html });
    expect(expected?.selector).toBe(selector);
  });

  it("notes that iframe content was not checked", async () => {
    const result = await run(await page('<main><h1>T</h1><iframe title="Map" srcdoc="<p>Hi</p>"></iframe></main>'));
    expect(result.status).toBe("completed");
    expect(result.transcript.at(-1)?.action).toBe("Content inside iframes was not checked by axe");
  });

  it("notes iframes inside open shadow roots", async () => {
    const shadow =
      '<script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = \'<iframe title="Map" srcdoc="x"></iframe>\';</script>';
    const result = await run(await page(`<main><h1>T</h1><div id="host"></div></main>${shadow}`));
    expect(result.status).toBe("completed");
    expect(result.transcript.at(-1)?.action).toBe("Content inside iframes was not checked by axe");
  });

  it("works on a page whose CSP blocks all scripts", async () => {
    const csp = `<meta http-equiv="Content-Security-Policy" content="script-src 'none'">`;
    const result = await run(await page(`<main><h1>T</h1><img id="logo" src="${GIF}" width="10" height="10"></main>`, csp));
    expect(result.status).toBe("completed");
    expect(issuesFor(result, "axe/image-alt").map((i) => i.element?.selector)).toEqual(["#logo"]);
  });

  it("returns errored with the first error line capped at 300 chars and keeps the transcript so far", async () => {
    const reject = 'return Promise.reject(new Error("axe blew up " + "x".repeat(400) + "\\nsecret page text"));';
    const result = await run(await page("<main><h1>T</h1></main>" + trapAxeRun(reject)));
    expect(result).toMatchObject({ checkId: "axe", status: "errored", issues: [] });
    expect(result.error).toContain("axe blew up");
    expect(result.error?.length).toBeLessThanOrEqual(300);
    expect(result.error).not.toContain("\n");
    expect(result.error).not.toContain("secret");
    expect(result.transcript.map((s) => s.action)).toEqual([START_STEP]);
  });

  it("returns errored when axe does not finish within timeoutMs", async () => {
    const result = await run(await page("<main><h1>T</h1></main>" + trapAxeRun("return new Promise(function () {});")), { timeoutMs: 200 });
    expect(result).toMatchObject({ checkId: "axe", status: "errored", error: "axe timed out after 0.2 s", issues: [] });
    expect(result.transcript.map((s) => s.action)).toEqual([START_STEP]);
  });
});
