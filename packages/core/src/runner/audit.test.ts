import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Page } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { KeyboardDriver } from "../drivers/KeyboardDriver.js";
import type { ScreenReaderDriver } from "../drivers/ScreenReaderDriver.js";
import { buildReportModel } from "../report/model.js";
import { RUN_SCHEMA_VERSION, type CheckId } from "../types.js";
import { VERSION } from "../version.js";
import { runAudit, validateAuditOptions, type AuditOptions } from "./audit.js";

const failures = vi.hoisted(() => ({ landmarks: false, writeReport: false, leakyHeadings: false }));

vi.mock("../checks/headings.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../checks/headings.js")>();
  const leak = "https://example.test/a?token=secret#frag";
  const element = { selector: "#leak", html: "<h2></h2>", name: `Go to ${leak}`, role: "heading" };
  return {
    ...real,
    runHeadingsCheck: async (...args: Parameters<typeof real.runHeadingsCheck>): ReturnType<typeof real.runHeadingsCheck> => {
      if (!failures.leakyHeadings) return real.runHeadingsCheck(...args);
      return {
        checkId: "headings",
        status: "completed",
        transcript: [
          { index: 0, checkId: "headings", action: `Press ${leak}`, spoken: `${leak}, heading`, expected: "https://example.test/b", element, result: "fail" },
        ],
        issues: [
          {
            ruleId: "heading-empty",
            checkId: "headings",
            outcome: "advisory",
            severity: "moderate",
            wcag: [],
            fingerprint: "0123456789abcdef",
            message: `Heading ${leak} is wrong.`,
            element,
            expected: `see ${leak}`,
            actual: leak,
            stepsToReproduce: [`Open ${leak}`],
            transcriptRefs: [0],
          },
        ],
      };
    },
  };
});

vi.mock("../report/html.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../report/html.js")>();
  return {
    ...real,
    writeReport: async (...args: Parameters<typeof real.writeReport>) => {
      if (failures.writeReport) {
        failures.writeReport = false;
        throw new Error("report write failed");
      }
      return real.writeReport(...args);
    },
  };
});

vi.mock("../checks/landmarks.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../checks/landmarks.js")>();
  return {
    ...real,
    runLandmarksCheck: async (...args: Parameters<typeof real.runLandmarksCheck>) => {
      if (failures.landmarks) throw new Error("landmarks blew up\n    at secret stack");
      return real.runLandmarksCheck(...args);
    },
  };
});

const RUN_ORDER: CheckId[] = ["headings", "landmarks", "forms", "quickNav", "widgets", "axe", "tabOrder", "links"];
const SHUTDOWN_NOTE = "The screen reader or browser did not shut down cleanly; check for a leftover NVDA process.";
const GIF = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const BODY =
  '<header><a href="#main">Skip to main content</a></header>' +
  '<main id="main"><h1>Plans</h1><h3>Mobility</h3>' +
  `<img id="hero" src="${GIF}" width="200" height="100">` +
  '<a id="gone" href="#nowhere">Missing target</a></main>';

// Speaks nothing; Tab and other keys move real DOM focus so the Tab walk can run.
class FakeDriver implements ScreenReaderDriver {
  readonly name = "NVDA" as const;
  readonly version = "fake-1";
  page: Page | undefined;
  starts = 0;
  async start() {
    this.starts++;
  }
  async stop() {}
  async focusWebContent(page: Page) {
    this.page = page;
  }
  async waitForFocus() {}
  async exitFocusMode() {}
  async press(key: string) {
    await this.page?.keyboard.press(key);
    return [];
  }
  async next() {
    return [];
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

class FailingStopDriver extends FakeDriver {
  override async stop() {
    throw new Error("stop failed\n    at secret stack");
  }
}

let tmp: string;
let url: string;
let storyDir: string;
let dirs = 0;
const freshDir = () => path.join(tmp, `out-${dirs++}`);

const audit = (opts: Partial<AuditOptions> = {}, driver: ScreenReaderDriver = new FakeDriver()) =>
  runAudit({ url, outDir: freshDir(), headless: true, checks: ["axe"], ...opts }, driver);

beforeAll(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "bell-audit-"));
  const file = path.join(tmp, "page.html");
  await writeFile(file, `<!doctype html><html lang="en"><head><title>Audit</title></head><body>${BODY}</body></html>`);
  url = pathToFileURL(file).href;
  storyDir = path.join(tmp, "storybook");
  await mkdir(storyDir);
  await writeFile(
    path.join(storyDir, "iframe.html"),
    '<!doctype html><html lang="en"><head><title>Story</title></head><body><div id="root"><p>Plan details</p><button type="button">Save</button></div></body></html>',
  );
});
afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});
afterEach(() => {
  failures.landmarks = false;
  failures.writeReport = false;
  failures.leakyHeadings = false;
});

describe("runAudit validation", () => {
  it("rejects relative outDir and historyDir", async () => {
    const driver = new FakeDriver();
    await expect(audit({ outDir: "reports" }, driver)).rejects.toThrow(/outDir must be an absolute path/);
    await expect(audit({ historyDir: "history" }, driver)).rejects.toThrow(/historyDir must be an absolute path/);
    expect(driver.starts).toBe(0);
  });

  it.each(["not a url", "ftp://example.com/", "javascript:alert(1)"])("rejects url %j before creating outDir", async (url) => {
    const outDir = path.join(tmp, `bad-url-${Math.random().toString(36).slice(2)}`);
    await expect(validateAuditOptions({ url, outDir })).rejects.toThrow(/url must be an absolute http:, https: or file: URL/);
    await expect(stat(outDir)).rejects.toThrow();
  });

  it("rejects empty, duplicate and unknown checks", async () => {
    const driver = new FakeDriver();
    await expect(audit({ checks: [] }, driver)).rejects.toThrow(/checks must not be empty/);
    await expect(audit({ checks: ["axe", "axe"] }, driver)).rejects.toThrow(/listed more than once/);
    await expect(audit({ checks: ["nope" as CheckId] }, driver)).rejects.toThrow(/unknown check "nope"/);
    expect(driver.starts).toBe(0);
  });

  it("rejects invalid check options before starting the driver", async () => {
    const driver = new FakeDriver();
    await expect(audit({ checks: ["tabOrder"], tabOrder: { maxStops: 0 } }, driver)).rejects.toThrow(/maxStops must be a positive integer/);
    await expect(audit({ checks: ["links"], links: { concurrency: 0 } }, driver)).rejects.toThrow(/concurrency must be a positive integer/);
    await expect(audit({ checks: ["axe"], axe: { timeoutMs: 0 } }, driver)).rejects.toThrow(/timeoutMs must be a positive integer/);
    await expect(audit({ checks: ["axe"], axe: { maxNodesPerRule: 1.5 } }, driver)).rejects.toThrow(
      /maxNodesPerRule must be a positive integer/,
    );
    expect(driver.starts).toBe(0);
  });

  it.each(["yes", 1, null])("rejects submitForms %j before starting the driver", async (submitForms) => {
    const driver = new FakeDriver();
    await expect(audit({ submitForms: submitForms as unknown as boolean }, driver)).rejects.toThrow(
      "runAudit: submitForms must be true or false.",
    );
    expect(driver.starts).toBe(0);
  });

  it("rejects an outDir that cannot be created before starting the driver", async () => {
    const file = path.join(tmp, `a-file-${dirs++}`);
    await writeFile(file, "not a directory");
    const driver = new FakeDriver();
    await expect(audit({ outDir: path.join(file, "reports") }, driver)).rejects.toThrow(/outDir could not be created/);
    expect(driver.starts).toBe(0);
  });

  it.each(["yes", 1, null])("rejects component %j before starting the driver", async (component) => {
    const driver = new FakeDriver();
    await expect(audit({ component: component as unknown as boolean }, driver)).rejects.toThrow("runAudit: component must be true or false.");
    expect(driver.starts).toBe(0);
  });

  it.each([
    ["not a list", "#open"],
    ["an empty selector", ["#open", ""]],
    ["a blank selector", ["  "]],
    ["a non-string", [1]],
    ["too many", ["#a", "#b", "#c", "#d", "#e", "#f"]],
    ["a too long selector", [`#${"a".repeat(500)}`]],
  ])("rejects dialogTriggers with %s before starting the driver", async (_label, dialogTriggers) => {
    const driver = new FakeDriver();
    await expect(audit({ dialogTriggers: dialogTriggers as unknown as string[] }, driver)).rejects.toThrow(/runAudit: dialogTriggers must be a list/);
    expect(driver.starts).toBe(0);
  });

  it("rejects a Storybook docs URL before creating outDir", async () => {
    const outDir = path.join(tmp, `docs-${dirs++}`);
    await expect(validateAuditOptions({ url: "https://sb.example.com/?path=/docs/button--docs", outDir })).rejects.toThrow(
      "Storybook docs pages are not supported; open the story itself (path=/story/...).",
    );
    await expect(stat(outDir)).rejects.toThrow();
  });
});

describe("runAudit: Storybook and component mode", { timeout: 60_000 }, () => {
  const PAGE_LEVEL = ["heading-no-h1", "page-title-descriptive", "landmark-no-main", "axe/landmark-one-main"];
  const storyUrl = () => `${pathToFileURL(storyDir).href}/?path=/story/button--primary&token=x`;
  const ruleIds = (results: readonly { issues: readonly { ruleId: string }[] }[]) => results.flatMap((r) => r.issues.map((i) => i.ruleId));

  it("tests a story's iframe page in component mode without page-level rules", async () => {
    const { run, notes } = await audit({ url: storyUrl(), checks: ["headings", "landmarks", "axe"], screenshots: false });
    expect(run.meta).toMatchObject({
      url: pathToFileURL(path.join(storyDir, "iframe.html")).href,
      storyId: "button--primary",
      component: true,
    });
    expect(run.meta.queryHash).toBeUndefined();
    const ids = ruleIds(run.results);
    for (const id of [...PAGE_LEVEL, "content-outside-landmark", "axe/page-has-heading-one"]) expect(ids).not.toContain(id);
    for (const r of run.results) {
      expect(r.transcript.at(-1)).toMatchObject({
        index: r.transcript.length - 1,
        checkId: r.checkId,
        action: expect.stringMatching(/^Component mode: skipped \d+ issues? from \d+ page-level rules?$/),
        result: "info",
      });
    }
    expect(notes).toContain('Storybook story "button--primary": tested its iframe page in component mode.');
    expect(notes.join(" ")).not.toMatch(/file:|token/);
    const model = buildReportModel(run);
    for (const sc of ["2.4.1", "2.4.2", "3.1.1"]) expect(model.criteria.find((c) => c.sc === sc)?.status).toBe("not-checked");
  });

  it("component: false (--page) keeps page-level rules for a story", async () => {
    const { run, notes } = await audit({ url: storyUrl(), component: false, checks: ["headings", "landmarks", "axe"], screenshots: false });
    expect(run.meta.storyId).toBe("button--primary");
    expect(run.meta.component).toBeUndefined();
    expect(ruleIds(run.results)).toEqual(expect.arrayContaining(PAGE_LEVEL));
    expect(run.results.flatMap((r) => r.transcript).some((s) => s.action.startsWith("Component mode"))).toBe(false);
    expect(notes).toContain('Storybook story "button--primary": tested its iframe page as a full page.');
  });

  it("component: true on a plain page removes page-level rules without a Storybook note", async () => {
    const plain = pathToFileURL(path.join(storyDir, "iframe.html")).href;
    const { run, notes } = await audit({ url: plain, component: true, checks: ["headings"], screenshots: false });
    expect(run.meta.component).toBe(true);
    expect(ruleIds(run.results)).not.toContain("heading-no-h1");
    expect(ruleIds(run.results)).not.toContain("page-title-descriptive");
    expect(run.results[0]?.transcript.at(-1)?.action).toBe("Component mode: skipped 2 issues from 2 page-level rules");
    expect(notes).toEqual([]);
  });

  it("keeps component and full-page history of a story apart", async () => {
    const historyDir = freshDir();
    const first = await audit({ url: storyUrl(), historyDir, checks: ["headings"], screenshots: false });
    const asPage = await audit({ url: storyUrl(), component: false, historyDir, checks: ["headings"], screenshots: false });
    expect(asPage.diff?.compared).toBe(false);
    const second = await audit({ url: storyUrl(), historyDir, checks: ["headings"], screenshots: false });
    expect(second.diff?.compared).toBe(true);
    expect(second.diff?.previousStartedAt).toBe(first.run.meta.startedAt);
  });
});

describe("runAudit", { timeout: 60_000 }, () => {
  it("runs checks in the fixed order regardless of input order and writes the report", async () => {
    const outDir = freshDir();
    const { run, reportPath, notes } = await audit({
      outDir,
      checks: [...RUN_ORDER].reverse(),
      tabOrder: { maxStops: 5, reverse: false },
      links: { checkHttp: false },
      screenshots: false,
      tester: "QA",
    });
    expect(run.results.map((r) => r.checkId)).toEqual(RUN_ORDER);
    expect(run.results.map((r) => r.status)).toEqual(RUN_ORDER.map(() => "completed"));
    expect(run.schemaVersion).toBe(RUN_SCHEMA_VERSION);
    expect(run.meta).toMatchObject({ checks: RUN_ORDER, toolVersion: VERSION, tester: "QA", screenReader: { name: "NVDA", version: "fake-1" } });
    expect(Date.parse(run.meta.finishedAt)).toBeGreaterThanOrEqual(Date.parse(run.meta.startedAt));
    expect(reportPath).toBe(path.join(outDir, "report.html"));
    expect(await readFile(reportPath, "utf8")).toContain("Accessibility report");
    expect(notes).toEqual([]);
  });

  it("records a check that throws as errored and still runs later checks", async () => {
    failures.landmarks = true;
    const { run } = await audit({ checks: ["axe", "landmarks", "headings"], screenshots: false });
    expect(run.results.map((r) => [r.checkId, r.status])).toEqual([
      ["headings", "completed"],
      ["landmarks", "errored"],
      ["axe", "completed"],
    ]);
    expect(run.results[1]).toEqual({ checkId: "landmarks", status: "errored", error: "landmarks blew up", transcript: [], issues: [] });
  });

  it("captures screenshots for issues with elements and annotates the issues", async () => {
    const outDir = freshDir();
    const { run } = await audit({ outDir });
    const issues = run.results.flatMap((r) => r.issues);
    const shot = issues.find((i) => i.element?.selector === "#hero")?.screenshotPath;
    expect(shot).toMatch(/^screenshots\/[0-9a-f]{16}\.png$/);
    expect(await readdir(path.join(outDir, "screenshots"))).toContain(path.basename(shot ?? ""));
  });

  it("skips screenshots when screenshots is false", async () => {
    const outDir = freshDir();
    const { run, reportPath } = await audit({ outDir, screenshots: false });
    expect(run.results.flatMap((r) => r.issues).some((i) => i.screenshotPath !== undefined)).toBe(false);
    expect(existsSync(path.join(outDir, "screenshots"))).toBe(false);
    expect(existsSync(reportPath)).toBe(true);
  });

  it("compares with the previous run on the same URL and saves each run", async () => {
    const historyDir = freshDir();
    const first = await audit({ historyDir, screenshots: false });
    expect(first.diff?.compared).toBe(false);
    expect(first.historyPath).toBeDefined();
    expect(existsSync(first.historyPath ?? "")).toBe(true);

    const second = await audit({ historyDir, screenshots: false });
    expect(second.diff?.compared).toBe(true);
    expect(second.diff?.previousStartedAt).toBe(first.run.meta.startedAt);
    const statuses = Object.values(second.diff?.byFingerprint ?? {});
    expect(statuses.length).toBeGreaterThan(0);
    expect(new Set(statuses)).toEqual(new Set(["still-open"]));
    expect(second.historyPath).not.toBe(first.historyPath);
  });

  it("notes an unusable history directory and still writes the report", async () => {
    const historyDir = path.join(tmp, `not-a-dir-${dirs++}`);
    await writeFile(historyDir, "corrupt");
    const { diff, historyPath, notes, reportPath } = await audit({ historyDir, screenshots: false });
    expect(diff?.compared).toBe(false);
    expect(historyPath).toBeUndefined();
    expect(notes.some((n) => n.includes("history directory"))).toBe(true);
    expect(await readFile(reportPath, "utf8")).toContain("could not be saved to the history directory");
  });

  it("merges quickNav image-no-alt with axe/image-alt on the same image in the report model", async () => {
    const { run } = await audit({ checks: ["quickNav", "axe"], screenshots: false });
    const ruleIds = run.results.flatMap((r) => r.issues.filter((i) => i.element?.selector === "#hero").map((i) => i.ruleId));
    expect(ruleIds).toEqual(expect.arrayContaining(["image-no-alt", "axe/image-alt"]));
    const hero = buildReportModel(run).issues.filter((r) => r.issue.element?.selector === "#hero");
    expect(hero.map((r) => [r.issue.ruleId, r.alsoReportedBy.map((a) => a.ruleId)])).toEqual([["image-no-alt", ["axe/image-alt"]]]);
  });

  it("reports progress around each check in run order", async () => {
    const events: unknown[] = [];
    await audit({ checks: ["axe", "headings"], screenshots: false, onProgress: (e) => events.push(e) });
    expect(events).toEqual([
      { checkId: "headings", phase: "start" },
      { checkId: "headings", phase: "done", status: "completed" },
      { checkId: "axe", phase: "start" },
      { checkId: "axe", phase: "done", status: "completed" },
    ]);
  });

  it("ignores a throwing or rejecting onProgress callback", async () => {
    const onProgress: NonNullable<AuditOptions["onProgress"]> = (e) => {
      if (e.phase === "start") throw new Error("callback broke");
      return Promise.reject(new Error("async callback broke")) as unknown as void;
    };
    const { run } = await audit({ checks: ["headings", "axe"], screenshots: false, onProgress });
    expect(run.results.map((r) => r.status)).toEqual(["completed", "completed"]);
  });

  it("keeps a completed run when driver shutdown fails and notes it without the error text", async () => {
    const driver = new FailingStopDriver();
    const { run, reportPath, notes } = await audit({ checks: ["headings"], screenshots: false }, driver);
    expect(driver.starts).toBe(1);
    expect(run.results.map((r) => [r.checkId, r.status])).toEqual([["headings", "completed"]]);
    expect(notes).toEqual([SHUTDOWN_NOTE]);
    const html = await readFile(reportPath, "utf8");
    expect(html).toContain("did not shut down cleanly");
    expect(html).not.toContain("stop failed");
  });

  it("stores the URL without its query string or fragment", async () => {
    const { run } = await audit({ url: `${url}?token=x#frag`, checks: ["headings"], screenshots: false });
    expect(run.meta.url).toBe(url);
    expect(run.meta.url).not.toMatch(/[?#]|token|frag/);
  });

  it("keeps history of different queries apart, ignoring tracking params, without storing the query", async () => {
    const historyDir = freshDir();
    const opts = { historyDir, checks: ["headings"] as CheckId[], screenshots: false };
    const planA = await audit({ ...opts, url: `${url}?plan=alpha123&utm_source=mail` });
    expect(planA.run.meta.queryHash).toMatch(/^[0-9a-f]{12}$/);
    expect((await audit({ ...opts, url: `${url}?plan=beta456` })).diff?.compared).toBe(false);
    const again = await audit({ ...opts, url: `${url}?gclid=1&plan=alpha123` });
    expect(again.diff?.previousStartedAt).toBe(planA.run.meta.startedAt);
    expect(await readFile(again.historyPath ?? "", "utf8")).not.toMatch(/alpha123|plan=/);
    expect(await readFile(again.reportPath, "utf8")).not.toMatch(/alpha123|plan=/);
  });

  it("redacts URLs in transcript speech and issue text before saving and reporting", async () => {
    failures.leakyHeadings = true;
    const { run, historyPath, reportPath } = await audit({ checks: ["headings"], historyDir: freshDir(), screenshots: false });
    expect(JSON.stringify(run)).not.toMatch(/secret|token=|#frag/);
    expect(await readFile(historyPath ?? "", "utf8")).not.toContain("secret");
    expect(await readFile(reportPath, "utf8")).not.toContain("secret");
    const [result] = run.results;
    expect(result?.transcript[0]).toMatchObject({
      action: "Press https://example.test/a",
      spoken: "https://example.test/a, heading",
      expected: "https://example.test/b",
      element: { name: "Go to https://example.test/a" },
    });
    expect(result?.issues[0]).toMatchObject({
      message: "Heading https://example.test/a is wrong.",
      expected: "see https://example.test/a",
      actual: "https://example.test/a",
      stepsToReproduce: ["Open https://example.test/a"],
    });
  });

  it("saves history before writing the report and propagates a report write failure", async () => {
    const historyDir = freshDir();
    failures.writeReport = true;
    await expect(audit({ historyDir, checks: ["headings"], screenshots: false })).rejects.toThrow("report write failed");
    const next = await audit({ historyDir, checks: ["headings"], screenshots: false });
    expect(next.diff?.compared).toBe(true);
  });
});

describe("runAudit: keyboard only", { timeout: 60_000 }, () => {
  let keysUrl: string;
  beforeAll(async () => {
    const file = path.join(tmp, "keys.html");
    await writeFile(
      file,
      '<!doctype html><html lang="en"><head><title>Keys</title><style>#plain:focus { outline: none; }</style></head><body><main>' +
        '<button id="empty" type="button"></button> <button id="plain" type="button">Plain</button> <a href="#x">Next</a>' +
        ' <a id="gone" href="#y" onfocus="blur()">Gone</a> <a id="last" href="#z">Last</a>' +
        '<div id="card">Open card</div><span id="react">React tile</span><div id="prop">Prop tile</div>' +
        '<div id="wrap"><a href="#w">Inside</a> wrapper</div>' +
        '<div id="swipe" class="swiper"><div style="cursor: grab">Slide 1</div></div></main>' +
        '<script>document.getElementById("card").addEventListener("click", function () {});' +
        'document.getElementById("swipe").addEventListener("click", function () {});' +
        'document.getElementById("react")["__reactProps$x1"] = { onClick: function () {} };' +
        'document.getElementById("prop").onclick = function () {};' +
        'document.getElementById("wrap").addEventListener("click", function () {});</script></body></html>',
    );
    keysUrl = pathToFileURL(file).href;
  });

  it("rejects screen reader checks and a driver that does not match the mode", async () => {
    await expect(audit({ keyboardOnly: true, checks: ["headings", "widgets"] }, new KeyboardDriver())).rejects.toThrow(
      /headings needs NVDA and cannot run in a keyboard-only test/,
    );
    await expect(audit({ keyboardOnly: true, checks: ["widgets"] })).rejects.toThrow(/keyboard-only runs need a KeyboardDriver/);
    await expect(audit({ checks: ["axe"] }, new KeyboardDriver())).rejects.toThrow(/a KeyboardDriver needs keyboardOnly/);
  });

  it("defaults to widgets and tabOrder, drops announcement rules and NVDA wording, and records the mode", async () => {
    const { run, notes } = await runAudit(
      { url: keysUrl, outDir: freshDir(), headless: true, keyboardOnly: true, screenshots: false },
      new KeyboardDriver(),
    );
    expect(run.meta).toMatchObject({ keyboardOnly: true, checks: ["widgets", "tabOrder"], screenReader: { name: "None", version: "keyboard only" } });
    expect(notes[0]).toMatch(/^Keyboard-only run: NVDA was not started/);
    const issues = run.results.flatMap((r) => r.issues);
    // #empty has no name (focus-no-name), which only matters to screen reader users.
    expect(issues.map((i) => [i.ruleId, i.element?.selector])).toEqual([
      ["focus-not-visible", "#plain"],
      ["focus-lost", "#gone"],
      ["interactive-not-focusable", "#card"],
      ["interactive-not-focusable", "#react"],
      ["interactive-not-focusable", "#prop"],
      ["interactive-not-focusable", "#swipe"],
    ]);
    expect(issues[2]?.actual).toBe("click event listener; not in the Tab order");
    expect(issues[3]?.actual).toBe("React onClick handler; not in the Tab order");
    expect(issues[4]?.actual).toBe("onclick property; not in the Tab order");
    // A swipe carousel is described as a drag area, not a click target (feedback round 3).
    expect(issues[5]?.message).toMatch(/^This area can be dragged or swiped with a mouse/);
    expect(issues[2]?.message).toBe("This element looks clickable but cannot be reached with Tab.");
    expect(issues[0]?.stepsToReproduce[0]).toBe("Open the page in Chrome");
    expect(issues.flatMap((i) => i.stepsToReproduce).some((s) => s.includes("NVDA"))).toBe(false);
    const tabOrder = run.results.find((r) => r.checkId === "tabOrder");
    expect(tabOrder?.transcript.filter((s) => s.result === "fail").map((s) => s.element?.selector)).toEqual(["#plain", "#gone"]);
    // Focus removed on arrival is not the end of the page: the walk goes on to the next link.
    expect(tabOrder?.transcript.some((s) => s.action === "Tab" && s.element?.selector === "#last")).toBe(true);
  });
});

describe("runAudit: lite", { timeout: 60_000 }, () => {
  it("runs only headings, axe and tabOrder, and records the scan type", async () => {
    const { run } = await runAudit({ url, outDir: freshDir(), headless: true, lite: true, screenshots: false }, new FakeDriver());
    expect(run.meta.checks).toEqual(["headings", "axe", "tabOrder"]);
    expect(run.results.map((r) => r.checkId)).toEqual(["headings", "axe", "tabOrder"]);
    expect(run.meta.lite).toBe(true);
    const tabOrder = run.results.find((r) => r.checkId === "tabOrder");
    expect(tabOrder?.transcript.some((s) => s.action === "Reverse walk with Shift+Tab")).toBe(false);
  });

  it("cannot be combined with keyboard only or an explicit check list", async () => {
    await expect(audit({ lite: true, keyboardOnly: true, checks: undefined }, new KeyboardDriver())).rejects.toThrow(/lite scan needs NVDA/);
    await expect(audit({ lite: true, checks: ["axe"] })).rejects.toThrow(/use lite or checks, not both/);
  });
});
