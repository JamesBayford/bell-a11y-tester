import { EventEmitter } from "node:events";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { TOOL_VERSION, VERSION, type AuditResult, type CheckResult, type Issue, type ScreenReaderDriver } from "@bell-a11y/core";
import { installStopHandlers, main, type CliDeps } from "./index.js";

const CWD = path.resolve("/work/site");

const fakeDriver = (): ScreenReaderDriver =>
  ({ name: "NVDA", version: "test", start: async () => undefined, stop: async () => undefined }) as unknown as ScreenReaderDriver;

const failIssue: Issue = {
  ruleId: "heading-skip",
  checkId: "headings",
  outcome: "fail",
  severity: "serious",
  wcag: [],
  fingerprint: "f1",
  message: "Skipped heading level",
  stepsToReproduce: [],
  transcriptRefs: [],
};

const check = (overrides: Partial<CheckResult> = {}): CheckResult => ({
  checkId: "headings",
  status: "completed",
  transcript: [],
  issues: [],
  ...overrides,
});

function auditResult(results: CheckResult[], extra: Partial<AuditResult> = {}): AuditResult {
  return {
    run: {
      schemaVersion: 1,
      meta: {
        toolVersion: VERSION,
        url: "https://example.com/",
        checks: results.map((r) => r.checkId),
        screenReader: { name: "NVDA", version: "test" },
        browser: { name: "Chromium", version: "test" },
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:01:00.000Z",
      },
      results,
    },
    reportPath: path.join(CWD, "bell-a11y-report", "report.html"),
    notes: [],
    ...extra,
  };
}

function setup(impl?: CliDeps["runAudit"], overrides: Partial<CliDeps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const runAudit = vi.fn<CliDeps["runAudit"]>(impl ?? (async () => auditResult([check()])));
  const createDriver = vi.fn<CliDeps["createDriver"]>(fakeDriver);
  const validate = vi.fn<CliDeps["validate"]>(async () => []);
  const openReport = vi.fn<CliDeps["openReport"]>();
  const deps: Partial<CliDeps> = {
    runAudit,
    validate,
    createDriver,
    cwd: CWD,
    platform: "win32",
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    now: () => new Date(2026, 10, 3, 14, 30, 5),
    openReport,
    ...overrides,
  };
  const optsPassed = () => runAudit.mock.calls[0]?.[0];
  return { deps, out, err, runAudit, createDriver, optsPassed, openReport };
}

describe("main: help and version", () => {
  it("prints the version with --version without creating a driver", async () => {
    const t = setup();
    expect(await main(["--version"], t.deps)).toBe(0);
    expect(t.out).toEqual([`bell-a11y ${TOOL_VERSION}`]);
    expect(t.createDriver).not.toHaveBeenCalled();
    expect(t.runAudit).not.toHaveBeenCalled();
  });

  it("prints usage with --help and exit codes, without creating a driver", async () => {
    const t = setup();
    expect(await main(["--help"], t.deps)).toBe(0);
    expect(t.out.join("\n")).toMatch(/^Usage: bell-a11y --url/);
    expect(t.out.join("\n")).toMatch(/Exit codes:/);
    expect(t.createDriver).not.toHaveBeenCalled();
    expect(t.runAudit).not.toHaveBeenCalled();
  });
});

describe("main: usage errors", () => {
  it("returns 2 when --url is missing", async () => {
    const t = setup();
    expect(await main([], t.deps)).toBe(2);
    expect(t.err[0]).toBe("Error: --url is required.");
    expect(t.createDriver).not.toHaveBeenCalled();
  });

  it("returns 2 for an unknown flag", async () => {
    const t = setup();
    expect(await main(["--url", "https://example.com/", "--foo"], t.deps)).toBe(2);
    expect(t.runAudit).not.toHaveBeenCalled();
  });

  it("returns 2 for a positional argument", async () => {
    const t = setup();
    expect(await main(["https://example.com/"], t.deps)).toBe(2);
    expect(t.runAudit).not.toHaveBeenCalled();
  });

  it("rejects --headed because the browser is always visible", async () => {
    const t = setup();
    expect(await main(["--url", "https://example.com/", "--headed"], t.deps)).toBe(2);
  });

  it.each(["1.5", "1e3", "", "-1", " 5"])("returns 2 for --max-stops %j", async (value) => {
    const t = setup();
    expect(await main(["--url", "https://example.com/", `--max-stops=${value}`], t.deps)).toBe(2);
    expect(t.runAudit).not.toHaveBeenCalled();
  });

  it.each(["headings,,axe", "headings,", " , axe"])("returns 2 for --checks %j", async (value) => {
    const t = setup();
    expect(await main(["--url", "https://example.com/", "--checks", value], t.deps)).toBe(2);
    expect(t.runAudit).not.toHaveBeenCalled();
  });

  it.each(["--submit-forms=true", "--submit-forms=yes"])("returns 2 for %j because --submit-forms takes no value", async (flag) => {
    const t = setup();
    expect(await main(["--url", "https://example.com/", flag], t.deps)).toBe(2);
    expect(t.runAudit).not.toHaveBeenCalled();
  });

  it.each(["--component=true", "--page=yes"])("returns 2 for %j because the flag takes no value", async (flag) => {
    const t = setup();
    expect(await main(["--url", "https://example.com/", flag], t.deps)).toBe(2);
    expect(t.runAudit).not.toHaveBeenCalled();
  });

  it("returns 2 when --component and --page are both given", async () => {
    const t = setup();
    expect(await main(["--url", "https://example.com/", "--component", "--page"], t.deps)).toBe(2);
    expect(t.err[0]).toBe("Error: --component and --page cannot be used together.");
    expect(t.runAudit).not.toHaveBeenCalled();
  });

  it("returns 2 for a Storybook docs URL with the docs message", async () => {
    const t = setup();
    expect(await main(["--url", "https://sb.example.com/?path=/docs/button--docs"], t.deps)).toBe(2);
    expect(t.err[0]).toBe("Error: Storybook docs pages are not supported; open the story itself (path=/story/...).");
    expect(t.createDriver).not.toHaveBeenCalled();
    expect(t.runAudit).not.toHaveBeenCalled();
  });

  it("returns 2 for an empty --dialog-trigger", async () => {
    const t = setup();
    expect(await main(["--url", "https://example.com/", "--dialog-trigger", "#open", "--dialog-trigger="], t.deps)).toBe(2);
    expect(t.runAudit).not.toHaveBeenCalled();
  });

  it("returns 2 on a non-Windows platform without creating a driver", async () => {
    const t = setup(undefined, { platform: "linux" });
    expect(await main(["--url", "https://example.com/"], t.deps)).toBe(2);
    expect(t.err[0]).toMatch(/Windows/);
    expect(t.createDriver).not.toHaveBeenCalled();
  });
});

describe("main: options mapping", () => {
  it("resolves relative paths against cwd and defaults --out to a dated folder under reports", async () => {
    const t = setup();
    await main(["--url", "https://example.com/", "--storage-state", "auth/user.json", "--history", "hist"], t.deps);
    expect(t.optsPassed()).toMatchObject({
      url: "https://example.com/",
      outDir: path.join(CWD, "reports", "2026-11-03_143005_example-com"),
      storageStatePath: path.join(CWD, "auth", "user.json"),
      historyDir: path.join(CWD, "hist"),
    });
  });

  it("defaults history to reports/history when --out and --history are not given", async () => {
    const t = setup();
    await main(["--url", "https://sb.example.com/?path=/story/components-heading--all-variants&token=secret"], t.deps);
    expect(t.optsPassed()?.outDir).toBe(path.join(CWD, "reports", "2026-11-03_143005_components-heading-all-variants"));
    expect(t.optsPassed()?.historyDir).toBe(path.join(CWD, "reports", "history"));
  });

  it("names the default folder from host and path only, never the query", async () => {
    const t = setup();
    await main(["--url", "https://www.bell.ca/Mobility/Plans?token=abc123#x"], t.deps);
    expect(t.optsPassed()?.outDir).toBe(path.join(CWD, "reports", "2026-11-03_143005_www-bell-ca-mobility-plans"));
  });

  it("resolves a relative --out and leaves history off by default", async () => {
    const t = setup();
    await main(["--url", "https://example.com/", "--out", "../reports"], t.deps);
    const opts = t.optsPassed();
    expect(opts?.outDir).toBe(path.resolve(CWD, "../reports"));
    expect(opts?.historyDir).toBeUndefined();
    expect(opts?.screenshots).toBeUndefined();
    expect(opts?.submitForms).toBeUndefined();
  });

  it("maps --submit-forms to submitForms: true and documents it", async () => {
    const t = setup();
    await main(["--url", "https://example.com/", "--submit-forms"], t.deps);
    expect(t.optsPassed()?.submitForms).toBe(true);
    const help = setup();
    await main(["--help"], help.deps);
    expect(help.out.join("\n")).toContain(
      "--submit-forms          Press each form's submit button to test error handling.\n" +
        "                          Requests other than GET are blocked, but use only on test environments.",
    );
  });

  it("maps --lite to lite with NVDA and documents it", async () => {
    const t = setup();
    expect(await main(["--url", "https://example.com/", "--lite"], t.deps)).toBe(0);
    expect(t.optsPassed()?.lite).toBe(true);
    expect(t.createDriver).toHaveBeenCalled();
    const help = setup();
    await main(["--help"], help.deps);
    expect(help.out.join("\n")).toContain("--lite                  Quick check with NVDA: headings, axe and tabOrder only.");
  });

  it("maps --keyboard-only to keyboardOnly with a KeyboardDriver, never creating NVDA, on any platform", async () => {
    const t = setup(undefined, { platform: "linux" });
    expect(await main(["--url", "https://example.com/", "--keyboard-only"], t.deps)).toBe(0);
    expect(t.optsPassed()?.keyboardOnly).toBe(true);
    expect(t.runAudit.mock.calls[0]?.[1].name).toBe("None");
    expect(t.createDriver).not.toHaveBeenCalled();
    const help = setup();
    await main(["--help"], help.deps);
    expect(help.out.join("\n")).toContain("--keyboard-only         Test keyboard use only, without NVDA");
  });

  it("maps --checks, --max-stops, --no-screenshots, --scope, --tester and --auth-profile", async () => {
    const t = setup();
    await main(
      [
        "--url=https://example.com/",
        "--checks",
        " headings, tabOrder ",
        "--max-stops",
        "40",
        "--no-screenshots",
        "--scope",
        "main",
        "--tester",
        "Ana",
        "--auth-profile",
        "staff",
      ],
      t.deps,
    );
    expect(t.optsPassed()).toMatchObject({
      checks: ["headings", "tabOrder"],
      tabOrder: { maxStops: 40 },
      screenshots: false,
      scope: "main",
      tester: "Ana",
      authProfile: "staff",
    });
  });

  it("maps --component, --page and repeated --dialog-trigger and documents them", async () => {
    const none = setup();
    await main(["--url", "https://example.com/"], none.deps);
    expect(none.optsPassed()?.component).toBeUndefined();
    expect(none.optsPassed()?.dialogTriggers).toBeUndefined();

    const component = setup();
    await main(["--url", "https://example.com/", "--component"], component.deps);
    expect(component.optsPassed()?.component).toBe(true);

    const page = setup();
    await main(["--url", "https://example.com/", "--page"], page.deps);
    expect(page.optsPassed()?.component).toBe(false);

    const triggers = setup();
    await main(["--url", "https://example.com/", "--dialog-trigger", "#open", "--dialog-trigger=.help > button"], triggers.deps);
    expect(triggers.optsPassed()?.dialogTriggers).toEqual(["#open", ".help > button"]);

    const help = setup();
    await main(["--help"], help.deps);
    const text = help.out.join("\n");
    expect(text).toContain("--component             Test an isolated component: skip page-level rules");
    expect(text).toContain("On by default for Storybook story URLs.");
    expect(text).toContain("--page                  Treat a Storybook story as a full page.");
    expect(text).toContain("--dialog-trigger <css>  A control that opens a dialog but has no aria-haspopup/aria-controls");
    expect(text).toContain("(repeatable, max 5).");
  });

  it("passes a Storybook manager URL unchanged and announces component mode on stderr", async () => {
    const url = "https://sb.example.com/?path=/story/button--primary";
    const t = setup();
    expect(await main(["--url", url], t.deps)).toBe(0);
    expect(t.optsPassed()?.url).toBe(url);
    expect(t.err).toEqual(["Storybook story detected: testing the story's iframe page in component mode."]);

    const page = setup();
    await main(["--url", url, "--page"], page.deps);
    expect(page.err).toEqual(["Storybook story detected: testing the story's iframe page as a full page."]);
  });

  it("creates exactly one driver and never starts or stops it itself", async () => {
    const start = vi.fn(async () => undefined);
    const stop = vi.fn(async () => undefined);
    const createDriver = vi.fn(() => ({ ...fakeDriver(), start, stop }) as ScreenReaderDriver);
    const t = setup(undefined, { createDriver });
    expect(await main(["--url", "https://example.com/"], t.deps)).toBe(0);
    expect(createDriver).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });
});

describe("main: exit codes", () => {
  it("returns 0 when every check completed without fail issues", async () => {
    const advisory: Issue = { ...failIssue, outcome: "advisory" };
    const t = setup(async () => auditResult([check({ issues: [advisory] })]));
    expect(await main(["--url", "https://example.com/"], t.deps)).toBe(0);
  });

  it("returns 1 when a fail issue is present", async () => {
    const t = setup(async () => auditResult([check(), check({ checkId: "axe", issues: [failIssue] })]));
    expect(await main(["--url", "https://example.com/"], t.deps)).toBe(1);
  });

  it("returns 1 when a check errored", async () => {
    const t = setup(async () => auditResult([check({ status: "errored", error: "boom" })]));
    expect(await main(["--url", "https://example.com/"], t.deps)).toBe(1);
  });

  it("returns 2 when core validation rejects the options, without creating a driver", async () => {
    const t = setup(undefined, {
      validate: async () => {
        throw new Error('runAudit: unknown check "nope".');
      },
    });
    expect(await main(["--url", "https://example.com/", "--checks", "nope"], t.deps)).toBe(2);
    expect(t.err).toContain('Error: runAudit: unknown check "nope".');
    expect(t.createDriver).not.toHaveBeenCalled();
    expect(t.runAudit).not.toHaveBeenCalled();
  });

  it("returns 3 when the audit fails at run time, even before the screen reader starts", async () => {
    const t = setup(async () => {
      throw new Error("withSession: navigation to https://example.com/ failed (HTTP 500).");
    });
    expect(await main(["--url", "https://example.com/"], t.deps)).toBe(3);
    expect(t.err[0]).toMatch(/HTTP 500/);
  });

  it("returns 3 when runAudit throws after the driver started", async () => {
    const t = setup(async (_opts, driver) => {
      await driver.start();
      throw new Error("NVDA crashed");
    });
    expect(await main(["--url", "https://example.com/"], t.deps)).toBe(3);
    expect(t.err).toContain("Error: NVDA crashed");
  });
});

describe("main: output", () => {
  it("prints only the first error line, without a stack, with URL queries stripped", async () => {
    const t = setup(async (_opts, driver) => {
      await driver.start();
      const error = new Error(
        "navigation to https://user:pw@example.com/a/b?token=secret#frag failed\nsecond line https://example.com/?x=1",
      );
      error.stack = "Error: hidden\n    at secretFrame (C:/x.ts:1:1)";
      throw error;
    });
    expect(await main(["--url", "https://example.com/"], t.deps)).toBe(3);
    const text = t.err.join("\n");
    expect(t.err).toContain("Error: navigation to https://example.com/a/b failed");
    expect(text).not.toMatch(/secret|token|frag|pw@|second line| {4}at /);
  });

  it("redacts URLs echoed in parse errors", async () => {
    const t = setup();
    expect(await main(["https://example.com/?token=secret"], t.deps)).toBe(2);
    expect(t.err.join("\n")).not.toMatch(/token|secret/);
  });

  it("writes progress to stderr and report, history and notes to stdout", async () => {
    const t = setup(async (opts) => {
      opts.onProgress?.({ checkId: "headings", phase: "start" });
      opts.onProgress?.({ checkId: "headings", phase: "done", status: "completed" });
      return auditResult([check()], {
        historyPath: path.join(CWD, "hist", "run.json"),
        notes: ["Screenshots were capped at 50."],
      });
    });
    expect(await main(["--url", "https://example.com/", "--history", "hist"], t.deps)).toBe(0);
    expect(t.err).toEqual(["Browser and screen reader ready (0 s)", "Running headings…", "headings: completed (0 s)"]);
    expect(t.out).toEqual([
      `Report: ${path.join(CWD, "bell-a11y-report", "report.html")}`,
      `History: ${path.join(CWD, "hist", "run.json")}`,
      "Note: Screenshots were capped at 50.",
    ]);
  });

  it("opens the report after a finished run, even with fail issues", async () => {
    const t = setup(async () => auditResult([check({ issues: [failIssue] })]));
    expect(await main(["--url", "https://example.com/"], t.deps)).toBe(1);
    expect(t.openReport).toHaveBeenCalledExactlyOnceWith(path.join(CWD, "bell-a11y-report", "report.html"));
  });

  it("does not open the report with --no-open", async () => {
    const t = setup();
    expect(await main(["--url", "https://example.com/", "--no-open"], t.deps)).toBe(0);
    expect(t.openReport).not.toHaveBeenCalled();
  });

  it("does not open anything when the run throws", async () => {
    const t = setup(async () => {
      throw new Error("boom");
    });
    expect(await main(["--url", "https://example.com/"], t.deps)).toBe(3);
    expect(t.openReport).not.toHaveBeenCalled();
  });

  it("keeps the exit code and prints a hint when opening fails", async () => {
    const t = setup(undefined, {
      openReport: () => {
        throw new Error("no explorer");
      },
    });
    expect(await main(["--url", "https://example.com/"], t.deps)).toBe(0);
    expect(t.err).toContain("Could not open the report automatically; open the path above in a browser.");
  });
});

describe("installStopHandlers", () => {
  function stopSetup() {
    const proc = new EventEmitter();
    const err: string[] = [];
    const exit = vi.fn<(code: number) => void>();
    let settle: () => void = () => undefined;
    const onHangup = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
    );
    const remove = installStopHandlers(proc, (s) => err.push(s), exit, onHangup);
    return { proc, err, exit, onHangup, settle: () => settle(), remove };
  }

  for (const signal of ["SIGINT", "SIGBREAK"]) {
    it(`${signal} once asks to stop, twice forces exit 130`, () => {
      const t = stopSetup();
      t.proc.emit(signal);
      expect(t.exit).not.toHaveBeenCalled();
      expect(t.err).toEqual(["Finishing the audit, then shutting down… (press Ctrl+C again to force)"]);
      t.proc.emit(signal);
      expect(t.exit).toHaveBeenCalledExactlyOnceWith(130);
    });
  }

  it("SIGINT then SIGBREAK forces exit", () => {
    const t = stopSetup();
    t.proc.emit("SIGINT");
    t.proc.emit("SIGBREAK");
    expect(t.exit).toHaveBeenCalledExactlyOnceWith(130);
  });

  it("SIGHUP runs onHangup once without writing, then exits 129 after it settles", async () => {
    const t = stopSetup();
    t.proc.emit("SIGHUP");
    t.proc.emit("SIGHUP");
    expect(t.onHangup).toHaveBeenCalledOnce();
    expect(t.exit).not.toHaveBeenCalled();
    t.settle();
    await vi.waitFor(() => expect(t.exit).toHaveBeenCalledExactlyOnceWith(129));
    t.proc.emit("SIGHUP");
    expect(t.onHangup).toHaveBeenCalledOnce();
    expect(t.exit).toHaveBeenCalledOnce();
    expect(t.err).toEqual([]);
  });

  it("SIGHUP still exits 129 when onHangup rejects", async () => {
    const proc = new EventEmitter();
    const exit = vi.fn<(code: number) => void>();
    installStopHandlers(proc, () => undefined, exit, () => Promise.reject(new Error("stop failed")));
    proc.emit("SIGHUP");
    await vi.waitFor(() => expect(exit).toHaveBeenCalledExactlyOnceWith(129));
  });

  it("removes all its listeners", () => {
    const t = stopSetup();
    for (const signal of ["SIGINT", "SIGBREAK", "SIGHUP"]) expect(t.proc.listenerCount(signal)).toBe(1);
    t.remove();
    for (const signal of ["SIGINT", "SIGBREAK", "SIGHUP"]) expect(t.proc.listenerCount(signal)).toBe(0);
  });
});
