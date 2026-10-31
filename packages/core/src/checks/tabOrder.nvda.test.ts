import { describe, expect, it } from "vitest";
import { withSession } from "../runner/session.js";
import { nvdaTestTimeout, useNvdaHarness } from "../testing/nvdaTestHarness.js";
import type { CheckResult } from "../types.js";
import { runTabOrderCheck } from "./tabOrder.js";

const GOOD = new URL("../../test-fixtures/taborder-good.html", import.meta.url).href;
const BAD = new URL("../../test-fixtures/taborder-bad.html", import.meta.url).href;
const MODAL = new URL("../../test-fixtures/taborder-modal.html", import.meta.url).href;
const VISUAL = new URL("../../test-fixtures/taborder-visual.html", import.meta.url).href;
const STATES = new URL("../../test-fixtures/taborder-states.html", import.meta.url).href;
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
const reverseSteps = (result: CheckResult) => {
  const start = result.transcript.findIndex((s) => s.action === "Reverse walk with Shift+Tab");
  return start === -1 ? undefined : result.transcript.slice(start + 1);
};

// Session start and the refocus before the reverse walk, plus one if a walk ends outside the page.
describe("runTabOrderCheck with NVDA", { timeout: nvdaTestTimeout({ focusCalls: 3, waitForFocusCalls: 1, workMs: 90_000 }) }, () => {
  it("good page: no issues, every Tab stop is announced, and the reverse walk retraces them", async () => {
    const { result, detail } = await run(GOOD);
    expect(result.status, detail).toBe("completed");
    expect(ruleIds(result), detail).toEqual([]);
    // The final Tab leaves the page for the browser UI and is recorded as info.
    expect(result.transcript.slice(0, 10).map((s) => s.result), detail).toEqual([...Array<string>(9).fill("pass"), "info"]);
    expect(reverseSteps(result)?.map((s) => s.result), detail).toEqual(Array<string>(8).fill("pass"));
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

  it("states page: expanded, checked, pressed, switch, combobox and radio states are announced and the reverse walk matches", async () => {
    const { result, detail } = await run(STATES);
    const spoken = JSON.stringify(result.transcript.map((s) => [s.action, s.spoken]));
    expect(result.status, detail).toBe("completed");
    expect(
      result.issues.filter((i) => i.ruleId === "focus-state-not-announced").map((i) => `${i.element?.selector ?? ""}: ${i.expected}`),
      spoken,
    ).toEqual([]);
    expect(ruleIds(result), spoken).toEqual([]);
    const reverse = reverseSteps(result);
    expect(reverse?.length ?? 0, spoken).toBeGreaterThan(0);
    expect(reverse?.filter((s) => s.result !== "pass").map((s) => [s.action, s.spoken]), spoken).toEqual([]);
  });
});
