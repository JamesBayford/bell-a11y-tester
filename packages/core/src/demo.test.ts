import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KeyboardDriver } from "./drivers/KeyboardDriver.js";
import { runAudit } from "./runner/audit.js";
import type { RunResult } from "./types.js";

// The demo pages are shown to stakeholders; these keep "bad" full of findable defects and "fixed" clean.
const demo = (name: string) => new URL(`../../../demo/${name}.html`, import.meta.url).href;

let tmp: string;
beforeAll(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "bell-demo-"));
});
afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const scan = async (name: string): Promise<RunResult> =>
  (
    await runAudit(
      {
        url: demo(name),
        outDir: path.join(tmp, name),
        headless: true,
        keyboardOnly: true,
        screenshots: false,
        checks: ["widgets", "axe", "tabOrder", "links"],
      },
      new KeyboardDriver(),
    )
  ).run;

const rules = (run: RunResult) => run.results.flatMap((r) => r.issues.map((i) => i.ruleId)).sort();

describe("demo pages (keyboard-only scan with axe and links)", { timeout: 60_000 }, () => {
  it("bad.html shows the defects the demo relies on", async () => {
    const run = await scan("bad");
    expect(run.results.every((r) => r.status === "completed")).toBe(true);
    expect(rules(run)).toEqual(
      [
        "axe/button-name",
        "axe/color-contrast",
        "axe/heading-order",
        "axe/image-alt",
        "dialog-focus-not-moved",
        "dialog-focus-not-returned",
        "focus-lost",
        "focus-not-visible",
        "interactive-not-focusable",
        "link-fragment-target-missing",
        "select-change-navigates",
      ].sort(),
    );
  });

  it("fixed.html has no issues", async () => {
    const run = await scan("fixed");
    expect(run.results.every((r) => r.status === "completed")).toBe(true);
    expect(rules(run)).toEqual([]);
  });
});
