import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NavKind, ScreenReaderDriver } from "../drivers/ScreenReaderDriver.js";
import { withSession, type Session } from "../runner/session.js";
import { startFixtureServer, type FixtureServer } from "../testing/fixtureServer.js";
import type { CheckResult } from "../types.js";
import { runFormsCheck } from "./forms.js";

const FIXTURES = fileURLToPath(new URL("../../test-fixtures/", import.meta.url));
const NO_NEXT = ["no next form field"];
const PROBE_RULES = new Set(["form-invalid-not-announced", "form-error-not-announced", "form-error-focus-not-moved", "form-error-suggestion"]);
const GOOD_WALK = [["Name, edit, required"], ["Email, edit, required"], ["Create account, button"]];
// Assumed NVDA speech when focus lands on the first invalid field (focus mode, description read after states).
const GOOD_ENTER = ["Name, edit, invalid entry, required, Enter your full name, for example Jane Smith"];
const PHONE_ERROR = "Phone number is missing. Enter a 10-digit number like 416 555 0123";

// Scripted F walk and Enter speech; Tab and Enter also move real DOM focus so the probe can run.
class ProbeDriver implements ScreenReaderDriver {
  readonly name = "NVDA" as const;
  readonly version = "fake-1";
  page: Page | undefined;
  readonly presses: string[] = [];
  focusCalls = 0;
  waits = 0;
  private walks = 0;
  private enters = 0;
  constructor(
    private readonly walk: string[][] = [],
    private readonly enter: (n: number) => string[] = () => [],
  ) {}
  async start() {}
  async stop() {}
  async focusWebContent(page: Page) {
    this.page = page;
    this.focusCalls++;
  }
  async waitForFocus() {
    this.waits++;
  }
  async exitFocusMode() {}
  async press(key: string) {
    this.presses.push(key);
    const spoken = key === "Enter" ? this.enter(this.enters++) : [];
    await this.page?.keyboard.press(key);
    return spoken;
  }
  async next(kind: NavKind) {
    if (kind !== "formField") throw new Error(`unexpected next(${kind})`);
    return this.walk[this.walks++] ?? NO_NEXT;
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

let server: FixtureServer;
beforeAll(async () => {
  server = await startFixtureServer(FIXTURES);
});
afterAll(async () => {
  await server.close();
});
beforeEach(() => {
  server.requests.length = 0;
});

interface Run {
  result: CheckResult;
  driver: ProbeDriver;
}

async function run(
  name: string,
  opts: { submitForms?: boolean; scope?: string; driver?: ProbeDriver; after?: (s: Session) => Promise<void> } = {},
): Promise<Run> {
  const driver = opts.driver ?? new ProbeDriver();
  const result = await withSession(
    { url: server.url(name), driver, headless: true, ...(opts.scope !== undefined && { scope: opts.scope }) },
    async (s) => {
      const out = await runFormsCheck(s, { submitForms: opts.submitForms ?? true });
      await opts.after?.(s);
      return out;
    },
  );
  return { result, driver };
}

const probeIssues = (result: CheckResult) =>
  result.issues
    .filter((i) => PROBE_RULES.has(i.ruleId))
    .map((i) => [i.ruleId, i.element?.selector])
    .sort((a, b) => String(a).localeCompare(String(b)));
const enterSteps = (result: CheckResult) => result.transcript.filter((s) => s.action.startsWith("Enter on submit"));
const actions = (result: CheckResult) => result.transcript.map((s) => s.action);
const nonGet = () => server.requests.filter((r) => r.method !== "GET" && r.method !== "HEAD");

function formsPage(name: string, forms: string): void {
  server.pages.set(name, `<!doctype html><html lang="en"><head><title>Forms</title></head><body><main>${forms}</main></body></html>`);
}

describe("runFormsCheck submit probe", { timeout: 30_000 }, () => {
  it("is off by default: one skipped info step at the end, no key presses, nothing submitted", async () => {
    const driver = new ProbeDriver();
    const result = await withSession({ url: server.url("forms-submit-bad.html"), driver, headless: true }, (s) => runFormsCheck(s));
    expect(result.status).toBe("completed");
    expect(result.transcript.at(-1)).toEqual({
      index: result.transcript.length - 1,
      checkId: "forms",
      action: "Submit probe",
      spoken: "",
      expected: "Skipped (enable with --submit-forms)",
      result: "info",
    });
    expect(driver.presses).toEqual([]);
    expect(probeIssues(result)).toEqual([]);
    expect(nonGet()).toEqual([]);
  });

  it("submitForms: false is the same as off", async () => {
    const { result, driver } = await run("forms-submit-bad.html", { submitForms: false });
    expect(result.transcript.at(-1)?.expected).toBe("Skipped (enable with --submit-forms)");
    expect(driver.presses).toEqual([]);
  });

  it("good form: focus moves to the first invalid field and NVDA says invalid entry, so only the suggestion review", async () => {
    const { result, driver } = await run("forms-submit-good.html", { driver: new ProbeDriver(GOOD_WALK, () => GOOD_ENTER) });
    expect(result.status).toBe("completed");
    expect(result.issues.map((i) => [i.ruleId, i.outcome, i.element?.selector])).toEqual([
      ["form-error-suggestion", "needs-review", "#signup"],
    ]);
    expect(result.issues[0]?.message).toBe(
      'Confirm these error messages explain how to fix the input: "Enter your full name, for example Jane Smith"; "Enter your email in the format name@example.com"',
    );
    const [step] = enterSteps(result);
    expect(step).toMatchObject({
      action: "Enter on submit (Create account)",
      spoken: GOOD_ENTER[0],
      expected: "errors announced and focus moved to first error",
      result: "pass",
    });
    expect(result.issues[0]?.transcriptRefs).toEqual([step?.index]);
    expect(driver.presses).toEqual(["Tab", "Enter"]);
    expect(driver.waits).toBe(2);
  });

  it("good form: focus on the invalid field without 'invalid entry' is form-invalid-not-announced", async () => {
    const { result } = await run("forms-submit-good.html", {
      driver: new ProbeDriver(GOOD_WALK, () => ["Name, edit, required, Enter your full name, for example Jane Smith"]),
    });
    expect(probeIssues(result)).toEqual([
      ["form-error-suggestion", "#signup"],
      ["form-invalid-not-announced", "#name"],
    ]);
    expect(result.issues.find((i) => i.ruleId === "form-invalid-not-announced")?.message).toBe(
      'Focus moved to field "Name" after submit, but NVDA did not say "invalid entry".',
    );
    expect(enterSteps(result)[0]?.result).toBe("fail");
  });

  it("bad page: silent error with focus on the button (form A) and a blocked POST (form B)", async () => {
    const { result, driver } = await run("forms-submit-bad.html");
    expect(result.status).toBe("completed");
    expect(probeIssues(result)).toEqual([
      ["form-error-focus-not-moved", "#contact"],
      ["form-error-not-announced", "#contact"],
      ["form-error-suggestion", "#contact"],
    ]);
    const notAnnounced = result.issues.find((i) => i.ruleId === "form-error-not-announced");
    expect(notAnnounced).toMatchObject({
      outcome: "fail",
      message: `After Enter on "Send message", the error "${PHONE_ERROR}" appeared but NVDA did not announce it.`,
      actual: "nothing spoken",
    });
    expect(result.issues.find((i) => i.ruleId === "form-error-focus-not-moved")?.outcome).toBe("advisory");
    expect(enterSteps(result).map((s) => [s.action, s.result])).toEqual([
      ["Enter on submit (Send message)", "fail"],
      ["Enter on submit (Subscribe)", "info"],
    ]);
    expect(result.transcript.at(-1)).toMatchObject({ action: "Form tried to submit (blocked)", element: { selector: "#newsletter" } });
    expect(actions(result)).not.toContain("No errors shown after submit");
    expect(nonGet()).toEqual([]);
    expect(server.requests.filter((r) => r.path === "/save" || r.path === "/contact")).toEqual([]);
    expect(driver.presses).toEqual(["Tab", "Enter", "Tab", "Enter"]);
  });

  it("an error NVDA reads aloud is not form-error-not-announced (first 20 characters, case and spacing ignored)", async () => {
    const { result } = await run("forms-submit-bad.html", {
      driver: new ProbeDriver([], (n) => (n === 0 ? ["phone  NUMBER is missing. Enter"] : [])),
    });
    expect(probeIssues(result)).toEqual([
      ["form-error-focus-not-moved", "#contact"],
      ["form-error-suggestion", "#contact"],
    ]);
  });

  it("form with no errors and no submission: 'No errors shown after submit'", async () => {
    formsPage(
      "quiet.html",
      '<form id="quiet" onsubmit="return false"><label for="q">Search</label><input id="q"><button>Go</button></form>',
    );
    const { result } = await run("quiet.html");
    expect(probeIssues(result)).toEqual([]);
    expect(enterSteps(result)[0]?.result).toBe("info");
    expect(result.transcript.at(-1)).toMatchObject({ action: "No errors shown after submit", element: { selector: "#quiet" } });
  });

  it("aria-describedby error text without aria-invalid is form-invalid-not-announced on the field", async () => {
    formsPage(
      "no-invalid.html",
      '<form id="f" novalidate><div><label for="zip">Postal code</label><input id="zip" aria-describedby="zip-err"></div>' +
        '<p id="zip-err"></p><button>Save</button></form>' +
        "<script>document.getElementById('f').addEventListener('submit', function (e) { e.preventDefault();" +
        " document.getElementById('zip-err').textContent = 'Enter a postal code like K1A 0B1'; document.getElementById('zip').focus(); });</script>",
    );
    const { result } = await run("no-invalid.html");
    expect(probeIssues(result)).toEqual([
      ["form-error-suggestion", "#f"],
      ["form-invalid-not-announced", "#zip"],
    ]);
    expect(result.issues.find((i) => i.ruleId === "form-invalid-not-announced")?.message).toBe(
      'Field "Postal code" shows the error "Enter a postal code like K1A 0B1" but is not marked invalid.',
    );
  });

  it("probes at most 3 forms, in document order", async () => {
    const form = (n: number) => `<form id="f${n}" onsubmit="return false"><label for="i${n}">Field ${n}</label><input id="i${n}"><button>Send ${n}</button></form>`;
    formsPage("four.html", [1, 2, 3, 4].map(form).join(""));
    const { result } = await run("four.html");
    expect(actions(result)).toContain("Submit probe limited to the first 3 of 4 forms");
    expect(enterSteps(result).map((s) => s.action)).toEqual([
      "Enter on submit (Send 1)",
      "Enter on submit (Send 2)",
      "Enter on submit (Send 3)",
    ]);
  });

  it("form with no submit button: info step, no key presses", async () => {
    formsPage(
      "no-submit.html",
      '<form id="nb"><label for="x">Name</label><input id="x"><button type="button">Check</button><button disabled>Send</button></form>',
    );
    const { result, driver } = await run("no-submit.html");
    expect(result.transcript.at(-1)).toMatchObject({ action: "No submit button", element: { selector: "#nb" }, result: "info" });
    expect(driver.presses).toEqual([]);
  });

  it("finds a submit button outside the form through its form attribute, and role=form regions", async () => {
    formsPage(
      "owners.html",
      '<form id="outer" onsubmit="return false"><label for="a">A</label><input id="a"></form><button form="outer">Outside</button>' +
        '<div id="region" role="form" aria-label="Region"><label for="b">B</label><input id="b"><button>Inside</button></div>',
    );
    const { result } = await run("owners.html");
    expect(enterSteps(result).map((s) => s.action)).toEqual(["Enter on submit (Outside)", "Enter on submit (Inside)"]);
  });

  it("no forms: one info step", async () => {
    formsPage("formless.html", '<label for="s">Search</label><input id="s">');
    const { result, driver } = await run("formless.html");
    expect(result.transcript.at(-1)).toMatchObject({ action: "No forms found", result: "info" });
    expect(driver.presses).toEqual([]);
  });

  it("respects the scope", async () => {
    const { result } = await run("forms-submit-bad.html", { scope: "#contact" });
    expect(enterSteps(result).map((s) => s.action)).toEqual(["Enter on submit (Send message)"]);
    expect(actions(result)).not.toContain("Form tried to submit (blocked)");
  });

  it("redacts URLs in NVDA's speech in the transcript and issue text", async () => {
    const { result } = await run("forms-submit-bad.html", {
      scope: "#contact",
      driver: new ProbeDriver([], () => ["Error, see https://example.com/help?token=secret"]),
    });
    expect(enterSteps(result)[0]?.spoken).toBe("Error, see https://example.com/help");
    expect(result.issues.find((i) => i.ruleId === "form-error-not-announced")?.actual).toBe('NVDA said "Error, see https://example.com/help"');
    const text = JSON.stringify(result.transcript.map((s) => s.spoken).concat(result.issues.map((i) => i.actual ?? "")));
    expect(text).not.toContain("token");
  });

  it("restores the original page after the probe and re-syncs the screen reader after each form", async () => {
    let original = "";
    const driver = new ProbeDriver();
    const result = await withSession({ url: server.url("forms-submit-bad.html"), driver, headless: true }, async (s) => {
      original = await s.page.content();
      const out = await runFormsCheck(s, { submitForms: true });
      expect(await s.page.content()).toBe(original);
      expect(await s.page.locator("#contact-error").textContent()).toBe("");
      return out;
    });
    expect(result.status).toBe("completed");
    expect(original).toContain('id="contact-error"');
    // withSession's own call plus one per probed form.
    expect(driver.focusCalls).toBe(3);
  });

  it("blocks submissions that open a new window (target=_blank), GET or POST", async () => {
    formsPage(
      "popup.html",
      '<form id="g" action="/popup-get" method="get" target="_blank"><label for="q">Query</label><input id="q" name="q"><button>Open</button></form>' +
        '<form id="p" action="/popup-post" method="post" target="_blank"><label for="r">Reason</label><input id="r" name="r"><button>Post</button></form>',
    );
    const { result } = await run("popup.html");
    expect(result.status).toBe("completed");
    expect(enterSteps(result)).toHaveLength(2);
    expect(server.requests.filter((r) => r.path.startsWith("/popup-"))).toEqual([]);
    expect(nonGet()).toEqual([]);
    expect(result.transcript.filter((s) => s.action === "Form tried to submit (blocked)")).toHaveLength(2);
  });

  it("removes the request guard even when the probe throws, keeping the walk's result", async () => {
    const driver = new ProbeDriver([], () => {
      throw new Error("NVDA went away\n    at secret stack");
    });
    const { result } = await run("forms-submit-bad.html", {
      driver,
      after: async (s) => {
        const status = await s.page.evaluate(() => fetch("/save", { method: "POST" }).then((r) => r.status));
        expect(status).toBe(200);
      },
    });
    expect(result.status).toBe("completed");
    expect(result.transcript.at(-1)).toMatchObject({ action: "Submit probe stopped: NVDA went away", result: "info" });
    expect(server.requests.filter((r) => r.method === "POST").map((r) => r.path)).toEqual(["/save"]);
    // The page was still reloaded after the failure.
    expect(driver.focusCalls).toBe(2);
  });
});
