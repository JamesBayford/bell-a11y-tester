import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { TOOL_VERSION, VERSION, type AuditOptions, type AuditResult, type CheckResult, type Issue, type ScreenReaderDriver } from "@bell-a11y/core";
import { createHost, type HostDeps } from "./host.js";

const REPORTS = path.resolve("/work/reports");
const NOW = new Date(2026, 10, 3, 14, 30, 5);

const issue = (outcome: Issue["outcome"]): Issue => ({
  ruleId: "r",
  checkId: "headings",
  outcome,
  severity: "serious",
  wcag: [],
  fingerprint: `f-${outcome}`,
  message: "m",
  stepsToReproduce: [],
  transcriptRefs: [],
});

function result(results: CheckResult[], extra: Partial<AuditResult> = {}): AuditResult {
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
    reportPath: path.join(REPORTS, "x", "report.html"),
    notes: [],
    ...extra,
  };
}

function setup(overrides: Partial<HostDeps> = {}) {
  const sent: Record<string, unknown>[] = [];
  const runAudit = vi.fn<HostDeps["runAudit"]>(async (opts) => {
    opts.onProgress?.({ checkId: "headings", phase: "start" });
    opts.onProgress?.({ checkId: "headings", phase: "done", status: "completed" });
    return result([
      { checkId: "headings", status: "completed", transcript: [], issues: [issue("fail"), issue("advisory"), issue("needs-review")] },
      { checkId: "axe", status: "errored", transcript: [], issues: [] },
    ]);
  });
  const deps: HostDeps = {
    runAudit,
    validate: vi.fn(async () => []),
    createDriver: () => ({}) as ScreenReaderDriver,
    send: (m) => sent.push(m as Record<string, unknown>),
    log: () => undefined,
    reportsDir: REPORTS,
    now: () => NOW,
    ...overrides,
  };
  const host = createHost(deps);
  const opts = () => runAudit.mock.calls[0]?.[0] as AuditOptions | undefined;
  return { host, sent, runAudit, opts };
}

describe("host: ping and invalid requests", () => {
  it("answers ping with the version", async () => {
    const t = setup();
    await t.host.handle({ type: "ping" });
    expect(t.sent).toEqual([{ type: "pong", version: TOOL_VERSION, busy: false }]);
  });

  it.each([
    ["not an object", "hello"],
    ["unknown type", { type: "delete" }],
    ["bad id", { type: "run", id: "a b", url: "https://example.com/" }],
    ["missing url", { type: "run", id: "1" }],
    ["javascript url", { type: "run", id: "1", url: "javascript:alert(1)" }],
    ["unknown check", { type: "run", id: "1", url: "https://example.com/", checks: ["headings", "nope"] }],
    ["empty checks", { type: "run", id: "1", url: "https://example.com/", checks: [] }],
    ["bad mode", { type: "run", id: "1", url: "https://example.com/", mode: "full" }],
    ["submitForms not boolean", { type: "run", id: "1", url: "https://example.com/", submitForms: "yes" }],
    ["keyboardOnly not boolean", { type: "run", id: "1", url: "https://example.com/", keyboardOnly: 1 }],
    ["lite not boolean", { type: "run", id: "1", url: "https://example.com/", lite: "yes" }],
    ["control char in tester", { type: "run", id: "1", url: "https://example.com/", tester: "a\nb" }],
    ["scope too long", { type: "run", id: "1", url: "https://example.com/", scope: "x".repeat(1001) }],
  ])("rejects %s without running", async (_, message) => {
    const t = setup();
    await t.host.handle(message);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]?.type).toBe("error");
    expect(t.runAudit).not.toHaveBeenCalled();
  });
});

describe("host: run", () => {
  it("maps the request to audit options with the CLI's report layout", async () => {
    const t = setup();
    await t.host.handle({
      type: "run",
      id: "r1",
      url: "https://sb.example.com/?path=/story/components-tabs--playground",
      scope: "#main",
      checks: ["headings", "headings", "axe"],
      submitForms: true,
      mode: "page",
      tester: " James ",
    });
    expect(t.opts()).toMatchObject({
      url: "https://sb.example.com/?path=/story/components-tabs--playground",
      outDir: path.join(REPORTS, "2026-11-03_143005_components-tabs-playground"),
      historyDir: path.join(REPORTS, "history"),
      scope: "#main",
      checks: ["headings", "axe"],
      submitForms: true,
      component: false,
      tester: "James",
    });
  });

  it("leaves component mode to auto-detection by default", async () => {
    const t = setup();
    await t.host.handle({ type: "run", id: "r1", url: "https://example.com/", mode: "auto" });
    expect(t.opts()?.component).toBeUndefined();
    expect(t.opts()?.submitForms).toBeUndefined();
    expect(t.opts()?.keyboardOnly).toBeUndefined();
    expect(t.opts()?.lite).toBeUndefined();
  });

  it("passes a lite request on with NVDA", async () => {
    const createDriver = vi.fn(() => ({ name: "NVDA" }) as ScreenReaderDriver);
    const t = setup({ createDriver });
    await t.host.handle({ type: "run", id: "r1", url: "https://example.com/", lite: true });
    expect(t.opts()).toMatchObject({ lite: true });
    expect(t.opts()?.checks).toBeUndefined();
    expect(createDriver).toHaveBeenCalled();
  });

  it("runs a keyboard-only request with a KeyboardDriver instead of NVDA", async () => {
    const createDriver = vi.fn(() => ({}) as ScreenReaderDriver);
    const t = setup({ createDriver });
    await t.host.handle({ type: "run", id: "r1", url: "https://example.com/", keyboardOnly: true, checks: ["widgets", "tabOrder"] });
    expect(t.opts()).toMatchObject({ keyboardOnly: true, checks: ["widgets", "tabOrder"] });
    expect(t.runAudit.mock.calls[0]?.[1].name).toBe("None");
    expect(createDriver).not.toHaveBeenCalled();
  });

  it("sends accepted, progress, then done with a file URL and summary", async () => {
    const t = setup();
    await t.host.handle({ type: "run", id: "r1", url: "https://example.com/" });
    expect(t.sent.map((m) => m.type)).toEqual(["accepted", "progress", "progress", "done"]);
    expect(t.sent[1]).toEqual({ type: "progress", id: "r1", checkId: "headings", phase: "start", status: undefined });
    expect(t.sent[3]).toMatchObject({
      type: "done",
      id: "r1",
      reportPath: path.join(REPORTS, "x", "report.html"),
      reportUrl: expect.stringMatching(/^file:\/\/.*\/report\.html$/),
      summary: { fail: 1, advisory: 1, needsReview: 1, erroredChecks: 1 },
    });
  });

  it("reports validation errors without starting a run", async () => {
    const t = setup({ validate: async () => Promise.reject(new Error("Scope selector matched nothing")) });
    await t.host.handle({ type: "run", id: "r1", url: "https://example.com/" });
    expect(t.sent).toEqual([{ type: "error", id: "r1", message: "Scope selector matched nothing" }]);
    expect(t.runAudit).not.toHaveBeenCalled();
  });

  it("rejects Storybook docs pages before running", async () => {
    const t = setup();
    await t.host.handle({ type: "run", id: "r1", url: "https://sb.example.com/?path=/docs/button--docs" });
    expect(t.sent[0]).toMatchObject({ type: "error", id: "r1" });
    expect(t.runAudit).not.toHaveBeenCalled();
  });

  it("redacts URLs in run errors and keeps the first line only", async () => {
    const t = setup({
      runAudit: async () => Promise.reject(new Error("navigation to https://example.com/a?token=secret failed\n    at x")),
    });
    await t.host.handle({ type: "run", id: "r1", url: "https://example.com/" });
    const last = t.sent.at(-1);
    expect(last).toMatchObject({ type: "error", id: "r1" });
    expect(String(last?.message)).not.toMatch(/secret|token| at x/);
  });

  it("refuses a second run while one is in progress, then accepts again", async () => {
    let finish: () => void = () => undefined;
    const t = setup({
      runAudit: () =>
        new Promise<AuditResult>((resolve) => {
          finish = () => resolve(result([]));
        }),
    });
    const first = t.host.handle({ type: "run", id: "a", url: "https://example.com/" });
    await vi.waitFor(() => expect(t.sent.map((m) => m.type)).toContain("accepted"));
    expect(t.host.busy()).toBe(true);
    await t.host.handle({ type: "run", id: "b", url: "https://example.com/" });
    expect(t.sent.at(-1)).toMatchObject({ type: "error", id: "b", message: expect.stringMatching(/already running/) });
    await t.host.handle({ type: "ping" });
    expect(t.sent.at(-1)).toMatchObject({ type: "pong", busy: true });
    finish();
    await first;
    expect(t.host.busy()).toBe(false);
  });
});

describe("host: copied login", () => {
  const URL_ = "https://www.bell.ca/MyBell/overview";
  const cookie = (over: Record<string, unknown> = {}) => ({
    name: "SESSION",
    value: "secret-value-123",
    domain: ".bell.ca",
    path: "/",
    expires: -1,
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    ...over,
  });
  const run = (auth: unknown, url = URL_) => ({ type: "run", id: "r1", url, auth });

  it("passes cookies and local storage for the tested site to the audit, labelled, in memory", async () => {
    const t = setup();
    const auth = {
      cookies: [cookie(), cookie({ name: "pref", domain: "www.bell.ca", httpOnly: false })],
      origins: [{ origin: "https://www.bell.ca", localStorage: [{ name: "token", value: "t" }] }],
    };
    await t.host.handle(run(auth));
    expect(t.opts()?.storageState).toEqual(auth);
    expect(t.opts()?.storageStatePath).toBeUndefined();
    expect(t.opts()?.authProfile).toBe("Login copied from Chrome for this run");
  });

  it.each([
    ["a cookie for another site", { cookies: [cookie({ domain: ".example.com" })], origins: [] }],
    ["a cookie for a look-alike domain", { cookies: [cookie({ domain: "ll.ca" })], origins: [] }],
    ["a cookie missing fields", { cookies: [{ name: "a", value: "b" }], origins: [] }],
    ["a bad sameSite", { cookies: [cookie({ sameSite: "lax" })], origins: [] }],
    ["local storage for another origin", { cookies: [], origins: [{ origin: "https://evil.example", localStorage: [] }] }],
    ["missing lists", { cookies: [] }],
    ["too many cookies", { cookies: Array.from({ length: 301 }, () => cookie()), origins: [] }],
  ])("rejects %s without echoing values", async (_, auth) => {
    const t = setup();
    await t.host.handle(run(auth));
    expect(t.sent[0]).toMatchObject({ type: "error", message: expect.stringMatching(/^"auth" is invalid/) });
    expect(JSON.stringify(t.sent)).not.toContain("secret-value-123");
    expect(t.runAudit).not.toHaveBeenCalled();
  });

  it("rejects a login on file pages", async () => {
    const t = setup();
    await t.host.handle(run({ cookies: [], origins: [] }, "file:///C:/page.html"));
    expect(t.sent[0]).toMatchObject({ type: "error" });
    expect(t.runAudit).not.toHaveBeenCalled();
  });

  it("never sends the login back in done messages", async () => {
    const t = setup();
    await t.host.handle(run({ cookies: [cookie()], origins: [] }));
    expect(t.sent.at(-1)?.type).toBe("done");
    expect(JSON.stringify(t.sent)).not.toContain("secret-value-123");
  });
});
