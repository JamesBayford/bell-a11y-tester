import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NavKind, ScreenReaderDriver } from "../drivers/ScreenReaderDriver.js";
import { withSession } from "../runner/session.js";
import type { CheckResult } from "../types.js";
import { runHeadingsCheck } from "./headings.js";

const GOOD = new URL("../../test-fixtures/headings-good.html", import.meta.url).href;
const BAD = new URL("../../test-fixtures/headings-bad.html", import.meta.url).href;
const NO_NEXT = ["no next heading"];
// NVDA 2026.2 browse-mode H speech, e.g. "Pixel 10, heading, level 3".
const h = (level: number, name: string) => [`${name}, heading, level ${level}`];

type Script = (call: number) => string[];

// Each next() call returns the scripted phrases for that call; anything else is a no-op.
class FakeDriver implements ScreenReaderDriver {
  readonly name = "NVDA" as const;
  readonly version = "fake-1";
  calls = 0;
  constructor(private readonly script: Script) {}
  async start() {}
  async stop() {}
  async focusWebContent() {}
  async waitForFocus() {}
  async exitFocusMode() {}
  async press() {
    return [];
  }
  async next(kind: NavKind) {
    if (kind !== "heading") throw new Error(`unexpected next(${kind})`);
    return this.script(this.calls++);
  }
  async previous() {
    return [];
  }
  async listen(): Promise<string[]> {
    return [];
  }
  async spokenLog() {
    return [];
  }
  async clearLog() {}
}

const scripted = (announcements: string[][]): Script => (call) => announcements[call] ?? NO_NEXT;

// Real NVDA 2026.2 phrases for headings-good.html; the last is the hidden="until-found" <h3>.
const GOOD_SPEECH = [
  h(1, "Phones and plans"),
  h(2, "Featured phones"),
  ["Pixel 10, same page, link, heading, level 3"],
  h(3, "i Phone 17"),
  h(2, "Plans"),
  h(3, "Unlimited plans"),
  h(3, "Phones slash plans"),
  h(2, "Internet and TV"),
  h(3, "Save 20 percent today"),
  h(3, "\uFFFC"),
];
const GOOD_HEADINGS = 9;
const BAD_SPEECH = [
  h(1, "Bell Mobility"),
  h(1, "Phones and plans"),
  h(2, "Featured phones"),
  h(4, "Pixel 10"),
  // Real NVDA 2026.2 speech for the empty <h2>.
  h(2, "\uFFFC"),
  h(3, "Fibe TV tile"),
  h(5, "Channel lineup"),
  h(2, "Support"),
];

async function run(url: string, script: Script, scope?: string): Promise<{ result: CheckResult; driver: FakeDriver }> {
  const driver = new FakeDriver(script);
  const result = await withSession({ url, driver, headless: true, ...(scope !== undefined && { scope }) }, runHeadingsCheck);
  return { result, driver };
}

const ruleIds = (result: CheckResult) => result.issues.map((i) => i.ruleId).sort();
const issuesFor = (result: CheckResult, ruleId: string) => result.issues.filter((i) => i.ruleId === ruleId);

let tmp: string;
beforeAll(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "bell-headings-"));
});
afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe("runHeadingsCheck", () => {
  it("good page: only the heading and page title review prompts, every heading passes", async () => {
    const { result, driver } = await run(GOOD, scripted(GOOD_SPEECH));
    expect(result.status).toBe("completed");
    expect(ruleIds(result)).toEqual(["heading-descriptive", "page-title-descriptive"]);
    expect(driver.calls).toBe(11);
    expect(result.transcript.map((s) => s.result)).toEqual([...Array<string>(GOOD_HEADINGS).fill("pass"), "info", "info"]);
    expect(result.transcript[0]).toMatchObject({
      index: 0,
      checkId: "headings",
      action: "H (next heading)",
      spoken: "Phones and plans, heading, level 1",
      expected: '"Phones and plans" as heading level 1',
      element: { name: "Phones and plans", role: "heading" },
    });
    const [review] = issuesFor(result, "heading-descriptive");
    expect(review?.element).toBeUndefined();
    expect(review?.outcome).toBe("needs-review");
    expect(review?.message).toContain('H1 "Phones and plans", H2 "Featured phones"');
    expect(review?.message).toContain('H3 "Unlimited plans"');
    expect(review?.message).toContain('H3 "Phones/plans", H2 "Internet & TV", H3 "Save 20% today".');
    expect(review?.transcriptRefs).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(result.transcript[2]).toMatchObject({ spoken: "Pixel 10, same page, link, heading, level 3", element: { name: "Pixel 10" } });
  });

  it("joins multi-message announcements with ' | ' in the transcript", async () => {
    const speech = [["main landmark", "Phones and plans, heading, level 1"], ...GOOD_SPEECH.slice(1)];
    const { result } = await run(GOOD, scripted(speech));
    expect(result.transcript[0]).toMatchObject({ spoken: "main landmark | Phones and plans, heading, level 1", result: "pass" });
    expect(ruleIds(result)).toEqual(["heading-descriptive", "page-title-descriptive"]);
  });

  it("bad page: empty, aria-level override, skipped levels, multiple h1", async () => {
    const { result } = await run(BAD, scripted(BAD_SPEECH));
    expect(ruleIds(result)).toEqual([
      "heading-descriptive",
      "heading-empty",
      "heading-level-mismatch",
      "heading-level-skipped",
      "heading-level-skipped",
      "heading-multiple-h1",
      "page-title-descriptive",
    ]);
    expect(issuesFor(result, "heading-empty")[0]).toMatchObject({
      outcome: "advisory",
      element: { name: "" },
      transcriptRefs: [],
      stepsToReproduce: [
        "Open the page in Chrome with NVDA running",
        "Press Escape to ensure browse mode",
        "Press Control+Home",
        "Press H repeatedly from the start of the page",
        'Listen for a heading announced with no text: "heading, level 2"',
        "Inspect the element: body h2:nth-of-type(2)",
      ],
    });
    expect(result.transcript[4]).toMatchObject({ spoken: "\uFFFC, heading, level 2", result: "info" });
    expect(issuesFor(result, "heading-level-mismatch")[0]).toMatchObject({
      element: { name: "Fibe TV tile" },
      expected: "level 2 (from <h2>)",
      actual: "level 3 (aria-level)",
      transcriptRefs: [5],
    });
    expect(issuesFor(result, "heading-level-mismatch")[0]?.stepsToReproduce.slice(4)).toEqual([
      'Listen for "Fibe TV tile" as heading level 3 (NVDA announces the aria-level)',
      'Inspect the element: #tile h2:nth-of-type(1) is an <h2> but aria-level="3" overrides the tag level',
    ]);
    expect(issuesFor(result, "heading-level-skipped").map((i) => [i.element?.name, i.expected, i.actual])).toEqual([
      ["Pixel 10", "level 3 or lower", "level 4"],
      ["Channel lineup", "level 4 or lower", "level 5"],
    ]);
    expect(issuesFor(result, "heading-multiple-h1")[0]).toMatchObject({ element: { name: "Phones and plans" }, actual: "2 level 1 headings" });
  });

  it("records an announcement that matches no heading as info and keeps going", async () => {
    const speech = [GOOD_SPEECH[0] ?? [], ["heading, level 2"], ...GOOD_SPEECH.slice(1)];
    const { result } = await run(GOOD, scripted(speech));
    expect(result.transcript[1]).toMatchObject({ spoken: "heading, level 2", result: "info" });
    expect(result.transcript[1]?.element).toBeUndefined();
    expect(ruleIds(result)).toEqual(["heading-descriptive", "page-title-descriptive"]);
  });

  it("heading-not-announced and NVDA level mismatch", async () => {
    const speech = [GOOD_SPEECH[0], GOOD_SPEECH[1], h(4, "iPhone 17"), ...GOOD_SPEECH.slice(4)].map((s) => s ?? []);
    const { result } = await run(GOOD, scripted(speech));
    expect(ruleIds(result)).toEqual(["heading-descriptive", "heading-level-mismatch", "heading-not-announced", "page-title-descriptive"]);
    expect(issuesFor(result, "heading-not-announced")[0]).toMatchObject({
      outcome: "fail",
      element: { name: "Pixel 10" },
      expected: '"Pixel 10" as heading level 3',
      actual: "not announced",
      transcriptRefs: [2],
      stepsToReproduce: [
        "Open the page in Chrome with NVDA running",
        "Press Escape to ensure browse mode",
        "Press Control+Home",
        "Press H repeatedly from the start of the page",
        'Listen for "Pixel 10" as heading level 3',
      ],
    });
    expect(issuesFor(result, "heading-level-mismatch")[0]).toMatchObject({
      element: { name: "iPhone 17" },
      expected: "level 3",
      actual: "level 4",
      transcriptRefs: [2],
    });
    expect(result.transcript[2]?.result).toBe("fail");
  });

  it("does not match an announced name when its heading role belongs to other text", async () => {
    const speech = [...GOOD_SPEECH];
    speech[2] = ["Pixel 10, Featured, heading, level 3"];
    const { result } = await run(GOOD, scripted(speech));
    expect(issuesFor(result, "heading-not-announced").map((i) => i.element?.name)).toEqual(["Pixel 10"]);
  });

  it("heading-no-h1 on a full page without a level 1 heading", async () => {
    const file = path.join(tmp, "no-h1.html");
    await writeFile(file, '<!doctype html><html lang="en"><body><h2>Only section</h2></body></html>');
    const { result } = await run(pathToFileURL(file).href, scripted([h(2, "Only section")]));
    expect(ruleIds(result)).toEqual(["heading-descriptive", "heading-no-h1", "page-title-missing"]);
    expect(issuesFor(result, "heading-no-h1")[0]).toMatchObject({ outcome: "advisory", message: "The page has no level 1 heading." });
    expect(issuesFor(result, "heading-no-h1")[0]?.element).toBeUndefined();
  });

  it("no headings at all: only heading-no-h1 and the page title rule, no heading review prompt", async () => {
    const file = path.join(tmp, "none.html");
    await writeFile(file, '<!doctype html><html lang="en"><body><p>No headings</p></body></html>');
    const { result, driver } = await run(pathToFileURL(file).href, scripted([]));
    expect(ruleIds(result)).toEqual(["heading-no-h1", "page-title-missing"]);
    expect(driver.calls).toBe(1);
  });

  it("page-title-descriptive asks to confirm the redacted, capped title as a page-level prompt", async () => {
    const file = path.join(tmp, "titled.html");
    const long = "x".repeat(200);
    await writeFile(
      file,
      `<!doctype html><html lang="en"><head><title>  Plans https://example.test/a?token=secret ${long} </title></head><body><h1>Plans</h1></body></html>`,
    );
    const { result } = await run(pathToFileURL(file).href, scripted([h(1, "Plans")]));
    const [title] = issuesFor(result, "page-title-descriptive");
    expect(title).toMatchObject({ outcome: "needs-review", severity: "moderate", wcag: ["2.4.2"], transcriptRefs: [] });
    expect(title?.element).toBeUndefined();
    expect(title?.expected).toBeUndefined();
    const quoted = `Plans https://example.test/a ${"x".repeat(120 - "Plans https://example.test/a ".length)}`;
    expect(title?.message).toBe(`Confirm the page title describes the page: "${quoted}"`);
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it("page-title-missing (fail) instead of the review prompt on an untitled page", async () => {
    const file = path.join(tmp, "untitled.html");
    await writeFile(file, '<!doctype html><html lang="en"><head><title>  </title></head><body><h1>Plans</h1></body></html>');
    const { result } = await run(pathToFileURL(file).href, scripted([h(1, "Plans")]));
    expect(issuesFor(result, "page-title-descriptive")).toEqual([]);
    expect(issuesFor(result, "page-title-missing")).toEqual([
      expect.objectContaining({
        outcome: "fail",
        severity: "serious",
        wcag: ["2.4.2"],
        message: "The page has no title.",
        expected: "a descriptive <title>",
        transcriptRefs: [],
      }),
    ]);
    expect(issuesFor(result, "page-title-missing")[0]?.element).toBeUndefined();
  });

  it("scope limits expectations and skips page-level h1 and page title rules", async () => {
    const { result } = await run(BAD, scripted([h(3, "Fibe TV tile"), h(5, "Channel lineup")]), "#tile");
    expect(ruleIds(result)).toEqual(["heading-descriptive", "heading-level-mismatch", "heading-level-skipped"]);
    expect(issuesFor(result, "heading-descriptive")[0]?.message).toBe(
      'Confirm each heading describes the content that follows: H3 "Fibe TV tile", H5 "Channel lineup".',
    );
    expect(issuesFor(result, "heading-level-skipped")[0]?.stepsToReproduce[3]).toBe(
      'Press H repeatedly from the start of the section matching "#tile"',
    );
  });

  it("stops when NVDA announces a heading outside the scope", async () => {
    const speech = [h(3, "Fibe TV tile"), h(5, "Channel lineup"), h(2, "Support"), h(1, "Should not be reached")];
    const { result, driver } = await run(BAD, scripted(speech), "#tile");
    expect(driver.calls).toBe(3);
    expect(result.transcript.at(-1)).toMatchObject({ spoken: "Support, heading, level 2", result: "info" });
    expect(issuesFor(result, "heading-not-announced")).toEqual([]);
  });

  it("stops at 'no next heading' and reports headings never reached", async () => {
    const { result, driver } = await run(GOOD, scripted([GOOD_SPEECH[0] ?? []]));
    expect(driver.calls).toBe(2);
    expect(result.transcript.at(-1)).toMatchObject({ spoken: "no next heading", result: "info" });
    expect(issuesFor(result, "heading-not-announced").map((i) => [i.element?.name, i.transcriptRefs])).toEqual([
      ["Featured phones", [1]],
      ["Pixel 10", [1]],
      ["iPhone 17", [1]],
      ["Plans", [1]],
      ["Unlimited plans", [1]],
      ["Phones/plans", [1]],
      ["Internet & TV", [1]],
      ["Save 20% today", [1]],
    ]);
  });

  it("stops after expected.length + 3 steps when NVDA never says 'no next heading'", async () => {
    const { result, driver } = await run(GOOD, () => h(2, "Something else"));
    expect(driver.calls).toBe(GOOD_HEADINGS + 3);
    expect(result.status).toBe("completed");
    expect(result.transcript).toHaveLength(GOOD_HEADINGS + 3);
  });

  it("returns errored with the first message line and the transcript so far when the driver throws", async () => {
    const { result } = await run(GOOD, (call) => {
      if (call === 2) throw new Error("NVDA went away\n    at secret stack");
      return GOOD_SPEECH[call] ?? [];
    });
    expect(result).toMatchObject({ checkId: "headings", status: "errored", error: "NVDA went away", issues: [] });
    expect(result.transcript).toHaveLength(2);
  });

  it("fingerprints are stable between runs and unique within a run", async () => {
    const first = (await run(BAD, scripted(BAD_SPEECH))).result.issues.map((i) => i.fingerprint);
    const second = (await run(BAD, scripted(BAD_SPEECH))).result.issues.map((i) => i.fingerprint);
    expect(second).toEqual(first);
    expect(new Set(first).size).toBe(first.length);
  });
});
