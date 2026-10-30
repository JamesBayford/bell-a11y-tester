import { describe, expect, it } from "vitest";
import { withSession } from "../runner/session.js";
import { nvdaTestTimeout, useNvdaHarness } from "../testing/nvdaTestHarness.js";
import type { CheckResult } from "../types.js";
import { runLandmarksCheck } from "./landmarks.js";

const GOOD = new URL("../../test-fixtures/landmarks-good.html", import.meta.url).href;
const BAD = new URL("../../test-fixtures/landmarks-bad.html", import.meta.url).href;
const nvdaHarness = useNvdaHarness();

async function run(url: string, scope?: string): Promise<{ result: CheckResult; detail: string }> {
  const result = await withSession({ url, driver: nvdaHarness.driver(), ...(scope !== undefined && { scope }) }, runLandmarksCheck);
  const detail = JSON.stringify({ error: result.error, spoken: result.transcript.map((s) => `${s.result}: ${s.spoken}`) });
  // Real NVDA phrases for the unit-test scripts.
  console.log(`landmarks ${url.split("/").at(-1) ?? ""}${scope === undefined ? "" : ` ${scope}`}: ${detail}`);
  return { result, detail };
}

const ruleIds = (result: CheckResult) => result.issues.map((i) => i.ruleId).sort();

describe("runLandmarksCheck with NVDA", { timeout: nvdaTestTimeout({ waitForFocusCalls: 1, workMs: 60_000 }) }, () => {
  it("good page: no issues and each landmark is announced", async () => {
    const { result, detail } = await run(GOOD);
    expect(result.status, detail).toBe("completed");
    expect(ruleIds(result), detail).toEqual([]);
    expect(result.transcript.filter((s) => s.result === "pass").map((s) => s.element?.role), detail).toEqual([
      "banner",
      "navigation",
      "search",
      "main",
      "region",
      "form",
      "complementary",
      "contentinfo",
      "navigation",
    ]);
    expect(result.transcript.at(-1)?.spoken, detail).toMatch(/no next landmark/);
  });

  it("bad page: the exact set of landmark rules", async () => {
    const { result, detail } = await run(BAD);
    expect(result.status, detail).toBe("completed");
    expect(ruleIds(result), detail).toEqual([
      "content-outside-landmark",
      "content-outside-landmark",
      "landmark-duplicate-unlabelled",
      "landmark-duplicate-unlabelled",
      "landmark-no-main",
    ]);
  });

  it("bad page scoped to the promo region stops at the first landmark outside it", async () => {
    const { result, detail } = await run(BAD, "#promo");
    expect(result.status, detail).toBe("completed");
    expect(ruleIds(result), detail).toEqual([]);
    expect(result.transcript.filter((s) => s.result === "pass"), detail).toHaveLength(2);
    expect(result.transcript.at(-1)?.spoken, detail).toMatch(/content info/);
  });
});
