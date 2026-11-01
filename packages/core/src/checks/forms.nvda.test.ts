import { describe, expect, it } from "vitest";
import { withSession } from "../runner/session.js";
import { nvdaTestTimeout, useNvdaHarness } from "../testing/nvdaTestHarness.js";
import type { CheckResult } from "../types.js";
import { runFormsCheck } from "./forms.js";

const GOOD = new URL("../../test-fixtures/forms-good.html", import.meta.url).href;
const BAD = new URL("../../test-fixtures/forms-bad.html", import.meta.url).href;
const nvdaHarness = useNvdaHarness();

async function run(url: string, scope?: string): Promise<{ result: CheckResult; detail: string }> {
  const result = await withSession({ url, driver: nvdaHarness.driver(), ...(scope !== undefined && { scope }) }, runFormsCheck);
  const detail = JSON.stringify({ error: result.error, spoken: result.transcript.map((s) => `${s.result}: ${s.spoken}`) });
  return { result, detail };
}

const bySelector = (result: CheckResult) =>
  result.issues.map((i) => [i.ruleId, i.element?.selector]).sort((a, b) => String(a).localeCompare(String(b)));

describe("runFormsCheck with NVDA", { timeout: nvdaTestTimeout({ waitForFocusCalls: 1, workMs: 60_000 }) }, () => {
  it("good page: no issues, every field passes", async () => {
    const { result, detail } = await run(GOOD);
    expect(result.status, detail).toBe("completed");
    expect(bySelector(result), detail).toEqual([]);
    expect(result.transcript.filter((s) => s.result === "pass"), detail).toHaveLength(7);
    expect(result.transcript.at(-1)?.spoken, detail).toMatch(/no next form field/);
  });

  it("bad page: the exact rule ids per field", async () => {
    const { result, detail } = await run(BAD);
    expect(result.status, detail).toBe("completed");
    expect(bySelector(result), detail).toEqual([
      ["form-field-no-label", "#custom"],
      ["form-field-no-label", "#no-label"],
      ["form-field-no-label", "#terms"],
      ["form-required-not-announced", "#postal"],
    ]);
  });

  it("bad page scoped to #details stops at the first field outside it", async () => {
    const { result, detail } = await run(BAD, "#details");
    expect(result.status, detail).toBe("completed");
    expect(bySelector(result), detail).toEqual([["form-required-not-announced", "#postal"]]);
    expect(result.transcript.at(-1)?.spoken, detail).toMatch(/Phone number/);
  });
});
