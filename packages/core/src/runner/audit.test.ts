import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Page } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ScreenReaderDriver } from "../drivers/ScreenReaderDriver.js";
import { buildReportModel } from "../report/model.js";
import { RUN_SCHEMA_VERSION, type CheckId } from "../types.js";
import { VERSION } from "../version.js";
import { runAudit, validateAuditOptions, type AuditOptions } from "./audit.js";

const failures = vi.hoisted(() => ({ landmarks: false, writeReport: false }));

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

const RUN_ORDER: CheckId[] = ["headings", "landmarks", "forms", "quickNav", "axe", "tabOrder", "links"];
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
let dirs = 0;
const freshDir = () => path.join(tmp, `out-${dirs++}`);

const audit = (opts: Partial<AuditOptions> = {}, driver: ScreenReaderDriver = new FakeDriver()) =>
  runAudit({ url, outDir: freshDir(), headless: true, checks: ["axe"], ...opts }, driver);

beforeAll(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "bell-audit-"));
  const file = path.join(tmp, "page.html");
  await writeFile(file, `<!doctype html><html lang="en"><head><title>Audit</title></head><body>${BODY}</body></html>`);
  url = pathToFileURL(file).href;
});
afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});
afterEach(() => {
  failures.landmarks = false;
  failures.writeReport = false;
});

describe("runAudit validation", () => {
  it("rejects a check that is not available yet before starting the browser or driver", async () => {
    const driver = new FakeDriver();
    await expect(audit({ checks: ["headings", "widgets"] }, driver)).rejects.toThrow("Check widgets is not available yet");
    expect(driver.starts).toBe(0);
  });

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

  it("saves history before writing the report and propagates a report write failure", async () => {
    const historyDir = freshDir();
    failures.writeReport = true;
    await expect(audit({ historyDir, checks: ["headings"], screenshots: false })).rejects.toThrow("report write failed");
    const next = await audit({ historyDir, checks: ["headings"], screenshots: false });
    expect(next.diff?.compared).toBe(true);
  });
});
