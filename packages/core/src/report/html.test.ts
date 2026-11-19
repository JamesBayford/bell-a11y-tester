import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runAxeCheck } from "../checks/axe.js";
import { makeIssue, makeIssueFromRule } from "../checks/issue.js";
import type { ScreenReaderDriver } from "../drivers/ScreenReaderDriver.js";
import type { RunDiff } from "../history/diff.js";
import { withSession } from "../runner/session.js";
import { RUN_SCHEMA_VERSION, type CheckResult, type Issue, type RunMeta, type RunResult } from "../types.js";
import { renderReportHtml, writeReport } from "./html.js";
import { AUTOMATED_LIMITS_NOTE, buildReportModel, NO_ISSUES_FOUND_LABEL } from "./model.js";

const GOOD = new URL("../../test-fixtures/axe-good.html", import.meta.url).href;
const SCRIPT = "<script>alert(1)</script>";
const IMG = '"><img src=x onerror=alert(1)>';
const JS_URL = "javascript:alert(1)";
const PAYLOAD = `${SCRIPT}${IMG}${JS_URL}`;
const ESC_SCRIPT = "&lt;script&gt;alert(1)&lt;/script&gt;";
const ESC_IMG = "&quot;&gt;&lt;img src=x onerror=alert(1)&gt;";
const ESC_PAYLOAD = `${ESC_SCRIPT}${ESC_IMG}${JS_URL}`;
const SHOT = "screenshots/0123456789abcdef.png";
const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const OWN_SCRIPTS = /\n<script type="application\/json" id="review-data">[\s\S]*?<\/script>\n<script>[\s\S]*?<\/script>/;
const withoutOwnScripts = (html: string): string => html.replace(OWN_SCRIPTS, "");
const reviewDataBlock = (html: string): string => /<script type="application\/json" id="review-data">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";

// The report self-test is DOM only; any screen reader navigation fails the test.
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

const base = { message: "m", stepsToReproduce: ["Open the page", "Press Tab"], transcriptRefs: [] };
const el = (selector: string) => ({ selector, html: "<button></button>" });
const issue = (ruleId: string, selector: string, extra: Partial<Issue> = {}): Issue => ({
  ...makeIssue(ruleId, { ...base, element: el(selector) }),
  ...extra,
});
const axeIssue = (id: string, selector: string): Issue =>
  makeIssueFromRule(
    { id: `axe/${id}`, checkId: "axe", title: id, outcome: "fail", severity: "critical", wcag: ["4.1.2"], fix: "f" },
    { message: `help ${id}`, element: el(selector), stepsToReproduce: ["Open the page"], transcriptRefs: [] },
  );

function result(checkId: CheckResult["checkId"], issues: Issue[], extra: Partial<CheckResult> = {}): CheckResult {
  return { checkId, status: "completed", transcript: [], issues, ...extra };
}

function makeRun(results: CheckResult[], meta: Partial<RunMeta> = {}): RunResult {
  return {
    schemaVersion: RUN_SCHEMA_VERSION,
    meta: {
      toolVersion: "0.1.0",
      url: "https://www.bell.ca/plans",
      checks: results.map((r) => r.checkId),
      screenReader: { name: "NVDA", version: "2026.2" },
      browser: { name: "Chromium", version: "1" },
      startedAt: "2026-10-01T00:00:00.000Z",
      finishedAt: "2026-10-01T00:01:30.000Z",
      ...meta,
    },
    results,
  };
}

function makeDiff(partial: Partial<RunDiff> = {}): RunDiff {
  return { compared: true, byFingerprint: {}, fixed: [], notCompared: [], counts: { new: 0, stillOpen: 0, fixed: 0 }, ...partial };
}

const count = (text: string, needle: string) => text.split(needle).length - 1;

// Covers every criterion status: fail (4.1.2), needs-review (2.4.3), no-issues-found (axe), not-checked, always-satisfied (4.1.1).
function sampleModel(diff?: RunDiff) {
  return buildReportModel(
    makeRun([
      result("tabOrder", [
        issue("focus-no-name", "#a", { screenshotPath: SHOT, transcriptRefs: [0] }),
        issue("focus-order-visual-mismatch", "#c"),
      ], {
        transcript: [{ index: 0, checkId: "tabOrder", action: "Tab", spoken: "button", expected: "a name", result: "fail" }],
      }),
      result("axe", []),
      result("headings", [], { status: "errored", error: "NVDA stopped\nat stack line" }),
    ]),
    diff,
  );
}

function xssModel() {
  const tabIssue = issue("focus-no-name", PAYLOAD, {
    message: PAYLOAD,
    element: { selector: PAYLOAD, html: PAYLOAD, name: "n" },
    expected: PAYLOAD,
    actual: PAYLOAD,
    stepsToReproduce: [PAYLOAD],
    transcriptRefs: [0],
    screenshotPath: SHOT,
  });
  const axeXss: Issue = {
    ...makeIssueFromRule(
      { id: "axe/xss", checkId: "axe", title: PAYLOAD, outcome: "fail", severity: "serious", wcag: ["1.1.1"], fix: PAYLOAD },
      { message: PAYLOAD, expected: PAYLOAD, element: { selector: "#x", html: PAYLOAD }, stepsToReproduce: [PAYLOAD], transcriptRefs: [] },
    ),
    helpUrl: JS_URL,
  };
  const axeHttp: Issue = { ...axeIssue("image-alt", "#h"), helpUrl: "http://dequeuniversity.com/rules/axe/4.14/image-alt" };
  const fixed = issue("focus-not-visible", PAYLOAD, { message: PAYLOAD });
  const run = makeRun(
    [
      result("tabOrder", [tabIssue], {
        transcript: [{ index: 0, checkId: "tabOrder", action: PAYLOAD, spoken: PAYLOAD, expected: PAYLOAD, result: "fail" }],
      }),
      result("axe", [axeXss, axeHttp]),
      result("headings", [], { status: "errored", error: `${PAYLOAD}\nsecond line SECRET` }),
    ],
    {
      url: `https://www.bell.ca/plans?token=TOKEN${encodeURIComponent(SCRIPT)}#frag`,
      scope: PAYLOAD,
      tester: PAYLOAD,
      authProfile: PAYLOAD,
      browser: { name: PAYLOAD, version: "1" },
    },
  );
  const model = buildReportModel(run, makeDiff({ fixed: [fixed] }));
  model.notes.push(PAYLOAD);
  return model;
}

function contrastModel(startedAt = "2026-10-01T00:00:00.000Z") {
  const contrast = (selector: string, outcome: Issue["outcome"]): Issue =>
    makeIssueFromRule(
      { id: "axe/color-contrast", checkId: "axe", title: "t", outcome, severity: "serious", wcag: ["1.4.3"], fix: "f" },
      { message: "Elements must meet minimum color contrast ratio thresholds", element: el(selector), actual: "Element has insufficient color contrast of 2.1", stepsToReproduce: ["Open the page"], transcriptRefs: [] },
    );
  return buildReportModel(
    makeRun(
      [
        result("axe", [contrast("#x", "fail"), axeIssue("button-name", "#b"), contrast("#y", "fail"), contrast("#z", "needs-review")]),
        result("tabOrder", [issue("focus-order-visual-mismatch", "#c")]),
      ],
      { startedAt },
    ),
  );
}

describe("renderReportHtml", () => {
  it("escapes every untrusted field and never emits script, raw tags or javascript: links", () => {
    const full = renderReportHtml(xssModel(), { screenshots: new Map([[SHOT, PNG]]) });
    const data = reviewDataBlock(full);
    expect(data).not.toContain("<");
    const html = withoutOwnScripts(full);
    expect(html.toLowerCase()).not.toContain("<script");
    expect(html).not.toContain("<img src=x");
    expect(html.replaceAll("&lt;img src=x onerror=alert(1)&gt;", "")).not.toContain("onerror");
    expect(html).not.toMatch(/href="javascript:/i);
    expect(html).toContain(ESC_SCRIPT);
    expect(html).toContain(ESC_IMG);
    expect(count(html, ESC_PAYLOAD)).toBeGreaterThanOrEqual(15);
    expect(html).toContain(`alt="Screenshot highlighting ${ESC_PAYLOAD}"`);
    expect(html).toContain(`<dd>${JS_URL}</dd>`);
    expect(html).not.toContain("TOKEN");
    expect(html).not.toContain("#frag");
    expect(html).not.toContain("SECRET");
    const fixedSection = html.slice(html.indexOf('id="fixed"'));
    expect(fixedSection).toContain(`${ESC_PAYLOAD} <code>${ESC_PAYLOAD}</code>`);
  });

  it("has the CSP meta, only its own hashed review script and only https, in-page or data: URLs", () => {
    const full = renderReportHtml(xssModel(), { screenshots: new Map([[SHOT, PNG]]) });
    const script = /<script>([\s\S]*?)<\/script>/.exec(full)?.[1] ?? "";
    const hash = createHash("sha256").update(script, "utf8").digest("base64");
    expect(full).toContain(
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; script-src 'sha256-${hash}'">`,
    );
    const html = withoutOwnScripts(full);
    expect(html.toLowerCase()).not.toContain("<script");
    expect(html).not.toMatch(/(src|href)="http:/i);
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1] ?? "");
    expect(hrefs.length).toBeGreaterThan(0);
    expect(hrefs.every((h) => h.startsWith("#") || h.startsWith("https://"))).toBe(true);
    const external = html.match(/<a href="https:[^>]*>/g) ?? [];
    expect(external.length).toBeGreaterThan(0);
    expect(external.every((a) => a.includes('rel="noopener noreferrer"'))).toBe(true);
    const srcs = [...html.matchAll(/src="([^"]*)"/g)].map((m) => m[1] ?? "");
    expect(srcs.every((s) => s.startsWith("data:image/png;base64,"))).toBe(true);
  });

  it("uses cautious wording, status labels and the automated-limits note near summary and criteria", () => {
    const model = sampleModel();
    expect(new Set(model.criteria.map((c) => c.status))).toEqual(
      new Set(["fail", "needs-review", "no-issues-found", "not-checked", "always-satisfied"]),
    );
    const html = renderReportHtml(model);
    expect(html).not.toMatch(/\b(Pass|Passed|Conforms)\b/);
    expect(html).toContain(NO_ISSUES_FOUND_LABEL);
    expect(count(html, AUTOMATED_LIMITS_NOTE)).toBe(2);
    for (const label of [
      ">Fail</span>",
      ">Needs manual review</span>",
      ">Not checked (manual review needed)</span>",
      ">Always satisfied (obsolete criterion, see WCAG 2.1 errata)</span>",
    ]) {
      expect(html).toContain(label);
    }
  });

  it("shows errored checks near the top with the first error line only", () => {
    const html = renderReportHtml(sampleModel());
    expect(html).toContain("<strong>headings</strong>: Errored. NVDA stopped</li>");
    expect(html).not.toContain("stack line");
    expect(html.indexOf('id="problems-h"')).toBeLessThan(html.indexOf('id="summary-h"'));
  });

  it("renders a 50-row criteria table with row headers and anchors to issues", () => {
    const model = sampleModel();
    const html = renderReportHtml(model);
    expect(model.criteria).toHaveLength(50);
    expect(count(html, '<th scope="row">')).toBe(50);
    expect(count(html, '<th scope="col">')).toBe(16);
    expect(count(html, "<caption>")).toBe(2);
    const linked = model.criteria.flatMap((c) => c.issueIndexes);
    expect(linked.length).toBeGreaterThan(0);
    for (const i of linked) {
      expect(html).toContain(`href="#issue-${i + 1}"`);
      expect(html).toContain(`id="issue-${i + 1}"`);
    }
    expect(html).toMatch(/<th scope="row"><a href="https:\/\/www\.w3\.org\/[^"]+" rel="noopener noreferrer">4\.1\.2 /);
  });

  it("shows checked criteria first and collapses untested ones without issues into a drop-down", () => {
    const model = sampleModel();
    const html = renderReportHtml(model);
    const untested = model.criteria.filter(
      (c) => (c.status === "not-checked" || c.status === "always-satisfied") && c.issueIndexes.length === 0,
    );
    expect(untested.length).toBeGreaterThan(0);
    const open = html.slice(html.indexOf('id="criteria-h"'), html.indexOf('<details class="criteria-manual">'));
    const collapsed = html.slice(html.indexOf('<details class="criteria-manual">'), html.indexOf("</details>", html.indexOf('<details class="criteria-manual">')));
    expect(collapsed).toContain(`<summary>Not checked by the tool: ${untested.length} criteria to verify manually</summary>`);
    expect(count(collapsed, '<th scope="row">')).toBe(untested.length);
    expect(count(open, '<th scope="row">')).toBe(50 - untested.length);
    expect(open).toContain(">Fail</span>");
    expect(open).toContain(">Needs manual review</span>");
    expect(open).not.toContain(">Not checked (manual review needed)</span>");
    expect(collapsed).toContain(">Always satisfied (obsolete criterion, see WCAG 2.1 errata)</span>");
  });

  it("orders checked criteria: fail first, other issues next, clean ones, then needs-review last", () => {
    const html = renderReportHtml(sampleModel());
    const open = html.slice(html.indexOf('id="criteria-h"'), html.indexOf('<details class="criteria-manual">'));
    const statuses = [...open.matchAll(/class="status status-([a-z-]+)"/g)].map((m) => m[1]);
    const rank = (s: string | undefined) => ["fail", "no-issues-found", "needs-review"].indexOf(s ?? "");
    expect(statuses[0]).toBe("fail");
    expect(statuses.at(-1)).toBe("needs-review");
    expect(statuses.map(rank)).toEqual(statuses.map(rank).sort((a, b) => a - b));
  });

  it("renders issue details, steps, transcript and the needs-review list", () => {
    const html = renderReportHtml(sampleModel());
    expect(html).toContain("<ol><li>Open the page</li><li>Press Tab</li></ol>");
    expect(html).toContain("<li>Action: Tab. Heard: button. Expected: a name. Result: Not as expected.</li>");
    expect(html).toContain("<pre><code>&lt;button&gt;&lt;/button&gt;</code></pre>");
    expect(html).toContain('<h2 id="review-h">Needs manual review (<span id="review-todo-count">1</span>)</h2>');
    expect(html).toMatch(/<li data-accept="[0-9a-f]{16}" data-issue="2" data-order="0"><a href="#issue-\d+">Issue \d+: Confirm focus order matches visual order<\/a> <code>#c<\/code><span class="reviewed-note"><\/span><\/li>/);
  });

  it("labels a keyboard-only run and its steps without screen reader wording", () => {
    const run = makeRun(
      [
        result("tabOrder", [issue("focus-not-visible", "#a", { transcriptRefs: [0] })], {
          transcript: [{ index: 0, checkId: "tabOrder", action: "Tab", spoken: "", element: el("#a"), result: "fail" }],
        }),
      ],
      { keyboardOnly: true, screenReader: { name: "None", version: "keyboard only" } },
    );
    const model = buildReportModel(run);
    const html = renderReportHtml(model);
    expect(html).toContain("<h1>Keyboard accessibility report: https://www.bell.ca/plans</h1>");
    expect(html).toContain("<dt>Test type</dt><dd>Keyboard only (no screen reader)</dd>");
    expect(html).not.toContain("<dt>Screen reader</dt>");
    expect(html).toContain("<dt>Keyboard steps</dt><dd><ol><li>Action: Tab. Result: Not as expected.</li></ol></dd>");
    expect(html).not.toContain("Heard:");
    // Without speech, tabOrder covers 2.1.2 and 2.4.7 but not 4.1.2.
    expect(model.criteria.find((c) => c.sc === "2.1.2")?.status).toBe("no-issues-found");
    expect(model.criteria.find((c) => c.sc === "4.1.2")?.status).toBe("not-checked");
  });

  it("is deterministic", () => {
    const shots = new Map([[SHOT, PNG]]);
    expect(renderReportHtml(sampleModel(), { screenshots: shots })).toBe(renderReportHtml(sampleModel(), { screenshots: shots }));
    expect(renderReportHtml(xssModel())).toBe(renderReportHtml(xssModel()));
  });

  it("hides the fixed section when history was not compared but still renders notes", () => {
    const html = renderReportHtml(sampleModel());
    expect(html).not.toContain('id="fixed"');
    expect(html).not.toContain("New since last run");
    expect(html).toContain("<li>History not compared: no previous run for this URL and scope</li>");
  });

  it("shows fixed groups, history badges and notes when history was compared", () => {
    const current = sampleModel().issues[0]?.issue;
    const model = sampleModel(
      makeDiff({
        byFingerprint: current === undefined ? {} : { [current.fingerprint]: "new" as const },
        fixed: [issue("focus-no-name", "#gone"), axeIssue("button-name", "#gone")],
        notCompared: ["headings"],
      }),
    );
    expect(model.fixed).toHaveLength(1);
    const html = renderReportHtml(model);
    const fixedSection = html.slice(html.indexOf('id="fixed"'));
    expect(fixedSection).toContain('<h2 id="fixed-h">Fixed since last run (1)</h2>');
    expect(fixedSection).toContain(
      "<li><strong>Focused control has no accessible name</strong>: m <code>#gone</code> (tabOrder check). Also fixed: axe/button-name (axe check)</li>",
    );
    expect(html).toContain('<span class="badge">New since last run</span>');
    expect(html).toContain("<li>New since last run: 1</li>");
    expect(html).toContain("<li>Checks not compared with the previous run: headings</li>");
    expect(html).not.toContain("from capped axe rules");
  });

  it("shows how many issues from capped axe rules were not compared", () => {
    const html = renderReportHtml(sampleModel(makeDiff({ cappedNotCompared: 3 })));
    const fixedSection = html.slice(html.indexOf('id="fixed"'));
    expect(fixedSection).toContain("<p>3 issues from capped axe rules were not compared</p>");
  });

  it("embeds a provided screenshot as a data: URI and omits missing ones", () => {
    const withShot = renderReportHtml(sampleModel(), { screenshots: new Map([[SHOT, PNG]]) });
    expect(withShot).toContain('<img src="data:image/png;base64,iVBORw0KGgo=" alt="Screenshot highlighting #a">');
    expect(withShot).not.toContain(SHOT);
    expect(renderReportHtml(sampleModel())).not.toContain("<img");
    expect(renderReportHtml(sampleModel(), { screenshots: new Map([["screenshots/ffffffffffffffff.png", PNG]]) })).not.toContain("<img");
  });
});

describe("writeReport", () => {
  let tmp: string;
  beforeAll(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "bell-html-"));
  });
  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  it("embeds only valid screenshot paths and writes report.html atomically", async () => {
    const outDir = path.join(tmp, "out");
    await mkdir(path.join(outDir, "screenshots"), { recursive: true });
    await writeFile(path.join(outDir, SHOT), PNG);
    await writeFile(path.join(tmp, "x.png"), new Uint8Array([1, 2, 3]));
    await writeFile(path.join(outDir, "screenshots", "x.png"), new Uint8Array([1, 2, 3]));
    const model = buildReportModel(
      makeRun([
        result("tabOrder", [
          issue("focus-no-name", "#a", { screenshotPath: SHOT }),
          issue("focus-no-name", "#b", { screenshotPath: "screenshots/fedcba9876543210.png" }),
          issue("focus-no-name", "#c", { screenshotPath: "../x.png" }),
          issue("focus-no-name", "#d", { screenshotPath: "screenshots/x.png" }),
        ]),
      ]),
    );

    const file = await writeReport(model, outDir);

    expect(file).toBe(path.join(outDir, "report.html"));
    expect((await readdir(outDir)).sort()).toEqual(["report.html", "screenshots"]);
    const html = await readFile(file, "utf8");
    expect(count(html, "<img ")).toBe(1);
    expect(html).toContain('src="data:image/png;base64,iVBORw0KGgo="');
    expect(html).not.toContain("AQID");
    expect(html).toBe(renderReportHtml(model, { screenshots: new Map([[SHOT, PNG]]), feedbackName: "out" }));
  });

  it("lets a reviewer mark issues, keeps answers after reload and exports them as JSON", async () => {
    const outDir = path.join(tmp, "2026-11-03_143005_components-tabs-playground");
    const model = buildReportModel(
      makeRun([
        result("tabOrder", [issue("focus-no-name", "#a"), issue("focus-no-name", "#b", { transcriptRefs: [0] })], {
          transcript: [{ index: 0, checkId: "tabOrder", action: "Tab", spoken: "button", expected: "a name", result: "fail" }],
        }),
      ]),
    );
    const file = await writeReport(model, outDir);
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ acceptDownloads: true });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(m.text());
      });
      await page.goto(pathToFileURL(file).href);
      await page.getByRole("button", { name: "Export feedback" }).click();
      expect(await page.locator("#review-status").textContent()).toMatch(/Nothing to export yet/);

      const fp = () => page.getByRole("group", { name: "Your review of issue 2" }).getByLabel("False positive (the tool is wrong)");
      await fp().check();
      await page.getByLabel("Why? (especially for false positives)").nth(1).fill("The button has a visible label.");
      await page.reload();
      expect(await fp().isChecked()).toBe(true);
      expect(await page.locator("#review-count").textContent()).toBe("1 reviewed, 1 dismissed");

      await page.getByLabel("Hide dismissed issues (false positives and fine after review)").check();
      expect(await page.locator("#issue-2").isHidden()).toBe(true);
      expect(await page.locator("#issue-1").isVisible()).toBe(true);

      const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export feedback" }).click()]);
      expect(download.suggestedFilename()).toBe("bell-a11y-feedback-2026-11-03_143005_components-tabs-playground.json");
      const exported = JSON.parse(await readFile((await download.path()) ?? "", "utf8")) as Record<string, unknown>;
      expect(exported).toMatchObject({
        schema: 1,
        tool: "bell-a11y",
        items: [
          {
            issueNumber: "2",
            verdict: "false-positive",
            comment: "The button has a visible label.",
            ruleId: "focus-no-name",
            checkId: "tabOrder",
            selector: "#b",
            transcript: [{ action: "Tab", spoken: "button", expected: "a name", result: "fail" }],
          },
        ],
      });
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  it("keeps feedback on a report with no issues: notes on missed problems are saved and exported", async () => {
    const outDir = path.join(tmp, "2026-11-13_123450_no-issues");
    const model = buildReportModel(makeRun([result("tabOrder", [])], { keyboardOnly: true, screenReader: { name: "None", version: "keyboard only" } }));
    const file = await writeReport(model, outDir);
    const html = await readFile(file, "utf8");
    expect(html).toContain('<h2 id="review-bar-h">Review this report</h2>');
    expect(html).not.toContain('id="hide-dismissed"');
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ acceptDownloads: true });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.goto(pathToFileURL(file).href);
      await page.getByRole("button", { name: "Export feedback" }).click();
      expect(await page.locator("#review-status").textContent()).toMatch(/Nothing to export yet/);
      const missed = page.getByLabel("Problems the tool missed, or other comments on this report");
      await missed.fill("The mega menu traps focus after the third link.");
      await page.reload();
      expect(await missed.inputValue()).toBe("The mega menu traps focus after the third link.");
      const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export feedback" }).click()]);
      const exported = JSON.parse(await readFile((await download.path()) ?? "", "utf8")) as Record<string, unknown>;
      expect(exported).toMatchObject({ items: [], missed: "The mega menu traps focus after the third link.", screenReader: "none (keyboard only)" });
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  it("requires an absolute outDir", async () => {
    await expect(writeReport(sampleModel(), "relative/out")).rejects.toThrow("outDir must be an absolute path");
  });

  it("collapses colour contrast results into an expandable section of full issue cards per outcome (feedback round 2)", async () => {
    const model = contrastModel();
    const html = renderReportHtml(model);
    expect(count(html, '<article class="issue"')).toBe(5);
    expect(count(html, "<details>")).toBe(2);
    expect(html).toContain("Colour contrast: Fail (2 elements)");
    expect(html).toContain("<summary>Show the 1 element</summary>");
    expect(count(html, "<h4 ")).toBe(3);
    for (const n of [1, 2, 3, 4, 5]) expect(html).toContain(`id="issue-${n}"`);

    const file = await writeReport(model, path.join(tmp, "contrast"));
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.goto(pathToFileURL(file).href);
      const card = page.getByRole("heading", { name: /Issue \d+: help color-contrast|Issue \d+: Elements must meet/ }).first();
      expect(await card.isVisible()).toBe(false);
      await page.getByText("Show the 2 elements").click();
      expect(await card.isVisible()).toBe(true);
    } finally {
      await browser.close();
    }
  }, 60_000);

  it("hides needs-review items marked 'Reviewed and fine' in later scans of the same page only (feedback round 2)", async () => {
    const first = await writeReport(contrastModel(), path.join(tmp, "scan-1"));
    const second = await writeReport(contrastModel("2026-10-02T00:00:00.000Z"), path.join(tmp, "scan-2"));
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.goto(pathToFileURL(first).href);
      const visual = page.getByRole("article", { name: /Confirm focus order matches visual order/ });
      await visual.getByRole("button", { name: "Reviewed and fine: hide in later scans" }).click();
      await page.getByRole("button", { name: "All 1 element reviewed and fine: hide in later scans" }).click();
      // Reviewed items leave the to-do list at once, in this scan too (feedback round 3).
      expect(await page.locator("#review-todo-count").textContent()).toBe("0");
      expect(await page.locator("#review-todo li").count()).toBe(0);
      expect(await page.locator("#review-done-count").textContent()).toBe("2");
      expect(await page.locator("#review-done-list li").first().textContent()).toContain("reviewed and fine in this scan");
      expect(await page.locator("#review-todo-empty").isVisible()).toBe(true);
      await page.reload();
      expect(await visual.isVisible()).toBe(true);
      expect(await visual.getByRole("button", { name: "Reviewed and fine: hide in later scans" }).getAttribute("aria-pressed")).toBe("true");
      expect(await page.locator("#review-done-count").textContent()).toBe("2");

      await page.goto(pathToFileURL(second).href);
      expect(await visual.isHidden()).toBe(true);
      expect(await page.getByRole("heading", { name: "Colour contrast: Needs manual review (1 element)" }).isHidden()).toBe(true);
      expect(await page.getByRole("heading", { name: "Colour contrast: Fail (2 elements)" }).isVisible()).toBe(true);
      expect(await page.locator("#review-todo li").count()).toBe(0);
      expect(await page.locator("#review-done-list li").first().textContent()).toContain("reviewed and fine in an earlier scan");
      expect(await page.locator("#accepted-count").textContent()).toBe("2 items reviewed in earlier scans hidden.");
      await page.getByLabel("Show details of items reviewed in earlier scans").check();
      expect(await visual.isVisible()).toBe(true);

      // Un-marking brings it back to the to-do list.
      await visual.getByRole("button", { name: "Reviewed and fine: hide in later scans" }).click();
      await page.getByLabel("Show details of items reviewed in earlier scans").uncheck();
      expect(await visual.isVisible()).toBe(true);
      expect(await page.locator("#review-todo-count").textContent()).toBe("1");
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);
});

describe("report accessibility self-test", () => {
  it("has no axe failures", async () => {
    const model = sampleModel(makeDiff({ fixed: [issue("focus-no-name", "#gone")] }));
    const html = renderReportHtml(model, { screenshots: new Map([[SHOT, PNG]]) });
    // page.evaluate runs over CDP, so the report's CSP does not block axe injection.
    const axeResult = await withSession({ url: GOOD, driver: new NoSpeechDriver(), headless: true }, async (s) => {
      await s.page.setContent(html);
      return runAxeCheck(s);
    });
    expect(axeResult.status).toBe("completed");
    const failures = axeResult.issues.filter((i) => i.outcome === "fail").map((i) => `${i.ruleId} ${i.element?.selector ?? ""}`);
    expect(failures).toEqual([]);
    const contrast = await withSession({ url: GOOD, driver: new NoSpeechDriver(), headless: true }, async (s) => {
      await s.page.setContent(renderReportHtml(contrastModel()));
      return runAxeCheck(s);
    });
    expect(contrast.issues.filter((i) => i.outcome === "fail").map((i) => i.ruleId)).toEqual([]);
  }, 60_000);
});
