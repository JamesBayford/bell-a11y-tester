import { describe, expect, it } from "vitest";
import { withSession } from "../runner/session.js";
import { nvdaTestTimeout, useNvdaHarness } from "../testing/nvdaTestHarness.js";
import type { CheckResult } from "../types.js";
import { runTabOrderCheck } from "./tabOrder.js";

const GOOD = new URL("../../test-fixtures/taborder-good.html", import.meta.url).href;
const BAD = new URL("../../test-fixtures/taborder-bad.html", import.meta.url).href;
const MODAL = new URL("../../test-fixtures/taborder-modal.html", import.meta.url).href;
const VISUAL = new URL("../../test-fixtures/taborder-visual.html", import.meta.url).href;
const nvdaHarness = useNvdaHarness();

async function run(url: string): Promise<{ result: CheckResult; detail: string }> {
  const result = await withSession({ url, driver: nvdaHarness.driver() }, runTabOrderCheck);
  const detail = JSON.stringify({
    error: result.error,
    spoken: result.transcript.map((s) => `${s.result}: ${s.action}: ${s.spoken}`),
  });
  // Real NVDA phrases for the unit-test scripts.
  console.log(`tabOrder ${url.split("/").at(-1) ?? ""}: ${detail}`);
  return { result, detail };
}

const ruleIds = (result: CheckResult) => result.issues.map((i) => i.ruleId).sort();

describe("runTabOrderCheck with NVDA", { timeout: nvdaTestTimeout({ waitForFocusCalls: 1, workMs: 60_000 }) }, () => {
  it("good page: no issues and every Tab stop is announced", async () => {
    const { result, detail } = await run(GOOD);
    expect(result.status, detail).toBe("completed");
    expect(ruleIds(result), detail).toEqual([]);
    // The final Tab leaves the page for the browser UI and is recorded as info.
    expect(result.transcript.map((s) => s.result), detail).toEqual([...Array<string>(9).fill("pass"), "info"]);
  });

  it("bad page: the exact set of tab order rules", async () => {
    const { result, detail } = await run(BAD);
    expect(result.status, detail).toBe("completed");
    expect(ruleIds(result), detail).toEqual(["focus-hidden-element", "focus-no-name", "focus-no-role", "keyboard-trap"]);
    expect(result.transcript.at(-1)?.action, detail).toBe("Shift+Tab");
  });

  it("modal with a focused text input that Escape closes: no keyboard trap", async () => {
    const { result, detail } = await run(MODAL);
    expect(result.status, detail).toBe("completed");
    expect(ruleIds(result), detail).toEqual([]);
    expect(result.transcript.at(-1)?.action, detail).toBe("Focus contained in modal dialog; Escape released it");
  });

  it("visual page: focus visibility, visual order and unreachable clickables", async () => {
    const { result, detail } = await run(VISUAL);
    expect(result.status, detail).toBe("completed");
    expect(result.issues.map((i) => `${i.ruleId} ${i.element?.selector ?? ""}`).sort(), detail).toEqual([
      "focus-not-visible #bare",
      "focus-order-visual-mismatch #jump",
      "focus-order-visual-mismatch #order-early",
      "interactive-not-focusable #click-div",
      "interactive-not-focusable #fake-role",
    ]);
  });
});
