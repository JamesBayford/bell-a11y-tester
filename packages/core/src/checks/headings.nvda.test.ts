import { describe, expect, it } from "vitest";
import { withSession } from "../runner/session.js";
import { nvdaTestTimeout, useNvdaHarness } from "../testing/nvdaTestHarness.js";
import type { CheckResult } from "../types.js";
import { runHeadingsCheck } from "./headings.js";

const GOOD = new URL("../../test-fixtures/headings-good.html", import.meta.url).href;
const BAD = new URL("../../test-fixtures/headings-bad.html", import.meta.url).href;
const nvdaHarness = useNvdaHarness();

async function run(url: string, scope?: string): Promise<{ result: CheckResult; detail: string }> {
  const result = await withSession({ url, driver: nvdaHarness.driver(), ...(scope !== undefined && { scope }) }, runHeadingsCheck);
  const detail = JSON.stringify({ error: result.error, spoken: result.transcript.map((s) => `${s.result}: ${s.spoken}`) });
  return { result, detail };
}

const ruleIds = (result: CheckResult) => result.issues.map((i) => i.ruleId).sort();

// The heading walk itself takes ~25s locally.
describe("runHeadingsCheck with NVDA", { timeout: nvdaTestTimeout({ waitForFocusCalls: 1, workMs: 60_000 }) }, () => {
  it("good page: only the heading and page title review prompts", async () => {
    const { result, detail } = await run(GOOD);
    expect(result.status, detail).toBe("completed");
    expect(ruleIds(result), detail).toEqual(["heading-descriptive", "page-title-descriptive"]);
    expect(result.transcript.filter((s) => s.result === "pass"), detail).toHaveLength(9);
    expect(result.transcript.at(-1)?.spoken, detail).toMatch(/no next heading/);
  });

  it("bad page: the exact set of heading rules", async () => {
    const { result, detail } = await run(BAD);
    expect(result.status, detail).toBe("completed");
    expect(ruleIds(result), detail).toEqual([
      "heading-descriptive",
      "heading-empty",
      "heading-level-mismatch",
      "heading-level-skipped",
      "heading-level-skipped",
      "heading-multiple-h1",
      "page-title-descriptive",
    ]);
  });

  it("bad page scoped to the tile stops at the first heading outside it", async () => {
    const { result, detail } = await run(BAD, "#tile");
    expect(result.status, detail).toBe("completed");
    expect(ruleIds(result), detail).toEqual(["heading-descriptive", "heading-level-mismatch", "heading-level-skipped"]);
    expect(result.transcript.at(-1)?.spoken, detail).toMatch(/Support/);
  });
});
