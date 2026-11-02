import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withSession } from "../runner/session.js";
import { startFixtureServer, type FixtureServer } from "../testing/fixtureServer.js";
import { nvdaTestTimeout, useNvdaHarness } from "../testing/nvdaTestHarness.js";
import type { CheckResult } from "../types.js";
import { runFormsCheck } from "./forms.js";

const GOOD = new URL("../../test-fixtures/forms-good.html", import.meta.url).href;
const BAD = new URL("../../test-fixtures/forms-bad.html", import.meta.url).href;
const FIXTURES = fileURLToPath(new URL("../../test-fixtures/", import.meta.url));
const PROBE_RULES = new Set(["form-invalid-not-announced", "form-error-not-announced", "form-error-focus-not-moved", "form-error-suggestion"]);
const nvdaHarness = useNvdaHarness();

// The submit probe's request guard needs http: pages.
let server: FixtureServer;
beforeAll(async () => {
  server = await startFixtureServer(FIXTURES);
});
afterAll(async () => {
  await server.close();
});

async function run(url: string, scope?: string, submitForms = false): Promise<{ result: CheckResult; detail: string }> {
  const result = await withSession({ url, driver: nvdaHarness.driver(), ...(scope !== undefined && { scope }) }, (s) =>
    runFormsCheck(s, { submitForms }),
  );
  const detail = JSON.stringify({ error: result.error, spoken: result.transcript.map((s) => `${s.result}: ${s.action}: ${s.spoken}`) });
  return { result, detail };
}

const bySelector = (result: CheckResult) =>
  result.issues.map((i) => [i.ruleId, i.element?.selector]).sort((a, b) => String(a).localeCompare(String(b)));
const probeIssues = (result: CheckResult) =>
  result.issues
    .filter((i) => PROBE_RULES.has(i.ruleId))
    .map((i) => [i.ruleId, i.element?.selector])
    .sort((a, b) => String(a).localeCompare(String(b)));
const enterSteps = (result: CheckResult) => result.transcript.filter((s) => s.action.startsWith("Enter on submit"));

describe("runFormsCheck with NVDA", { timeout: nvdaTestTimeout({ waitForFocusCalls: 1, workMs: 60_000 }) }, () => {
  it("good page: no issues, every field passes", async () => {
    const { result, detail } = await run(GOOD);
    expect(result.status, detail).toBe("completed");
    expect(bySelector(result), detail).toEqual([]);
    expect(result.transcript.filter((s) => s.result === "pass"), detail).toHaveLength(7);
    expect(result.transcript.at(-2)?.spoken, detail).toMatch(/no next form field/);
    expect(result.transcript.at(-1)?.expected, detail).toBe("Skipped (enable with --submit-forms)");
  });

  it("bad page: the exact rule ids per field", async () => {
    const { result, detail } = await run(BAD);
    expect(result.status, detail).toBe("completed");
    expect(bySelector(result), detail).toEqual([
      ["form-field-no-label", "#custom"],
      ["form-field-no-label", "#no-label"],
      ["form-field-no-label", "#terms"],
      ["form-field-placeholder-label", "#phone"],
      ["form-required-not-announced", "#postal"],
    ]);
  });

  it("bad page scoped to #details stops at the first field outside it", async () => {
    const { result, detail } = await run(BAD, "#details");
    expect(result.status, detail).toBe("completed");
    expect(bySelector(result), detail).toEqual([["form-required-not-announced", "#postal"]]);
    expect(result.transcript.at(-2)?.spoken, detail).toMatch(/Phone number/);
  });
});

// One extra focusWebContent and waitForFocus per probed form.
describe("runFormsCheck submit probe with NVDA", { timeout: nvdaTestTimeout({ focusCalls: 3, waitForFocusCalls: 3, workMs: 90_000 }) }, () => {
  it("good form: focus moves to the first invalid field and NVDA says 'invalid entry'", async () => {
    const { result, detail } = await run(server.url("forms-submit-good.html"), undefined, true);
    expect(result.status, detail).toBe("completed");
    expect(probeIssues(result), detail).toEqual([["form-error-suggestion", "#signup"]]);
    expect(enterSteps(result).map((s) => s.result), detail).toEqual(["pass"]);
    expect(enterSteps(result)[0]?.spoken, detail).toMatch(/invalid entry/i);
  });

  it("bad page: silent error keeps focus on the button (form A), POST is blocked (form B)", async () => {
    server.requests.length = 0;
    const { result, detail } = await run(server.url("forms-submit-bad.html"), undefined, true);
    expect(result.status, detail).toBe("completed");
    expect(probeIssues(result), detail).toEqual([
      ["form-error-focus-not-moved", "#contact"],
      ["form-error-not-announced", "#contact"],
      ["form-error-suggestion", "#contact"],
    ]);
    expect(enterSteps(result).map((s) => s.result), detail).toEqual(["fail", "info"]);
    expect(result.transcript.at(-1)?.action, detail).toBe("Form tried to submit (blocked)");
    expect(server.requests.filter((r) => r.method !== "GET" && r.method !== "HEAD"), detail).toEqual([]);
  });
});
