import { describe, expect, it } from "vitest";
import { withSession } from "../runner/session.js";
import { nvdaTestTimeout, useNvdaHarness } from "../testing/nvdaTestHarness.js";
import type { CheckResult } from "../types.js";
import { runQuickNavCheck } from "./quickNav.js";

const GOOD = new URL("../../test-fixtures/quicknav-good.html", import.meta.url).href;
const BAD = new URL("../../test-fixtures/quicknav-bad.html", import.meta.url).href;
const nvdaHarness = useNvdaHarness();

async function run(url: string, scope?: string): Promise<{ result: CheckResult; detail: string }> {
  const result = await withSession({ url, driver: nvdaHarness.driver(), ...(scope !== undefined && { scope }) }, runQuickNavCheck);
  const detail = JSON.stringify({ error: result.error, spoken: result.transcript.map((s) => `${s.result}: ${s.action}: ${s.spoken}`) });
  return { result, detail };
}

const bySelector = (result: CheckResult) =>
  result.issues.map((i) => [i.ruleId, i.element?.selector]).sort((a, b) => String(a).localeCompare(String(b)));
const stepsFor = (result: CheckResult, action: string) => result.transcript.filter((s) => s.action === action);

// One enterScope (waitForFocus) per kind walked.
describe("runQuickNavCheck with NVDA", { timeout: nvdaTestTimeout({ waitForFocusCalls: 3, workMs: 90_000 }) }, () => {
  it("good page: only alt text reviews, every link, button and graphic passes", async () => {
    const { result, detail } = await run(GOOD);
    expect(result.status, detail).toBe("completed");
    expect(bySelector(result), detail).toEqual([
      ["image-alt-accurate", "#brand"],
      ["image-alt-accurate", "#logo"],
      ["image-alt-accurate", "#modem"],
    ]);
    expect(result.transcript.filter((s) => s.result === "fail"), detail).toEqual([]);
    expect(stepsFor(result, "K (next link)").filter((s) => s.result === "pass"), detail).toHaveLength(4);
    expect(stepsFor(result, "B (next button)").filter((s) => s.result === "pass"), detail).toHaveLength(2);
    expect(stepsFor(result, "G (next graphic)").filter((s) => s.result === "pass"), detail).toHaveLength(3);
    const decorative = ["#divider", "#presentational", "#hidden-img", "#background", "#decorative-svg"];
    expect(result.transcript.filter((s) => decorative.includes(s.element?.selector ?? "")), detail).toEqual([]);
    expect(stepsFor(result, "K (next link)").at(-1)?.spoken, detail).toMatch(/no next link/);
    expect(stepsFor(result, "B (next button)").at(-1)?.spoken, detail).toMatch(/no next button/);
    expect(stepsFor(result, "G (next graphic)").at(-1)?.spoken, detail).toMatch(/no next graphic/);
  });

  it("bad page: the exact rule ids per element", async () => {
    const { result, detail } = await run(BAD);
    expect(result.status, detail).toBe("completed");
    expect(bySelector(result), detail).toEqual([
      ["button-no-name", "#div-button"],
      ["button-no-name", "#empty-button"],
      ["image-alt-filename", "#file-alt"],
      ["image-alt-filename", "#hero"],
      ["image-alt-redundant", "#redundant"],
      ["image-no-alt", "#no-alt"],
      ["link-name-vague", "#click-here"],
      ["link-name-vague", "#more-1"],
      ["link-name-vague", "#more-2"],
      ["link-no-name", "#icon-link"],
      ["link-same-name-different-target", "#more-1"],
    ]);
    const reached = result.transcript.flatMap((s) => (s.element === undefined ? [] : [s.element.selector]));
    expect(reached, detail).toEqual(
      expect.arrayContaining(["#icon-link", "#more-1", "#more-2", "#click-here", "#empty-button", "#div-button", "#no-alt", "#file-alt"]),
    );
  });

  it("bad page scoped to #news stops at the first named element outside it", async () => {
    const { result, detail } = await run(BAD, "#news");
    expect(result.status, detail).toBe("completed");
    expect(bySelector(result), detail).toEqual([
      ["image-alt-filename", "#file-alt"],
      ["link-name-vague", "#more-1"],
      ["link-name-vague", "#more-2"],
      ["link-same-name-different-target", "#more-1"],
    ]);
    expect(stepsFor(result, "K (next link)").at(-1)?.spoken, detail).toMatch(/click here/);
  });
});
