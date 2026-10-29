import { describe, expect, it } from "vitest";
import { NvdaDriver } from "../drivers/NvdaDriver.js";
import { withSession } from "../runner/session.js";
import type { CheckResult } from "../types.js";
import { runHeadingsCheck } from "./headings.js";

const GOOD = new URL("../../test-fixtures/headings-good.html", import.meta.url).href;
const BAD = new URL("../../test-fixtures/headings-bad.html", import.meta.url).href;

async function run(url: string, scope?: string): Promise<{ result: CheckResult; detail: string }> {
  const result = await withSession({ url, driver: new NvdaDriver(), ...(scope !== undefined && { scope }) }, runHeadingsCheck);
  const detail = JSON.stringify({ error: result.error, spoken: result.transcript.map((s) => `${s.result}: ${s.spoken}`) });
  return { result, detail };
}

const ruleIds = (result: CheckResult) => result.issues.map((i) => i.ruleId).sort();

// A run takes ~25s locally, but focusing the browser for NVDA on a busy desktop can take much longer.
describe("runHeadingsCheck with NVDA", { timeout: 180_000 }, () => {
  it("good page: only the heading-descriptive review prompt", async () => {
    const { result, detail } = await run(GOOD);
    expect(result.status, detail).toBe("completed");
    expect(ruleIds(result), detail).toEqual(["heading-descriptive"]);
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
    ]);
  });

  it("bad page scoped to the tile stops at the first heading outside it", async () => {
    const { result, detail } = await run(BAD, "#tile");
    expect(result.status, detail).toBe("completed");
    expect(ruleIds(result), detail).toEqual(["heading-descriptive", "heading-level-mismatch", "heading-level-skipped"]);
    expect(result.transcript.at(-1)?.spoken, detail).toMatch(/Support/);
  });
});
