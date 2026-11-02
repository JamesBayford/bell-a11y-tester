import { describe, expect, it } from "vitest";
import { FOCUS_CALL_BOUND_MS, WAIT_FOR_FOCUS_CALL_BOUND_MS } from "../drivers/NvdaDriver.js";
import { nvdaTestTimeout, partitionNvdaProcesses } from "./nvdaTestHarness.js";

describe("partitionNvdaProcesses", () => {
  it("treats only processes this process spawned (or already knows) as ours", () => {
    const known = new Set([3]);
    expect(
      partitionNvdaProcesses(
        [
          { pid: 1, parentPid: 100 },
          { pid: 2, parentPid: 200 },
          { pid: 3, parentPid: 1 },
        ],
        100,
        known,
      ),
    ).toEqual({ ours: [1, 3], foreign: [2] });
    expect(known.has(1)).toBe(true);
  });
});

describe("nvdaTestTimeout", () => {
  it("pins the per-call bounds derived from the driver's deadlines", () => {
    // 3 page steps + title wait + deadline + (floor + 2 NVDA steps) + 2 shield page steps + 2 NVDA steps.
    expect(FOCUS_CALL_BOUND_MS).toBe(15_000 + 5_000 + 45_000 + 6_000 + 10_000 + 5_000);
    // Deadline + recovery foreground call + refocus + 3 NVDA steps.
    expect(WAIT_FOR_FOCUS_CALL_BOUND_MS).toBe(20_000 + 71_000 + 5_000 + 7_500);
  });

  it("adds start, stop, every call bound and the work", () => {
    expect(nvdaTestTimeout({ workMs: 0 })).toBe(40_000 + FOCUS_CALL_BOUND_MS + 20_000);
    expect(nvdaTestTimeout({ waitForFocusCalls: 2, workMs: 10_000 })).toBe(
      nvdaTestTimeout({ workMs: 0 }) + 2 * WAIT_FOR_FOCUS_CALL_BOUND_MS + 10_000,
    );
  });
});
