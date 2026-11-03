import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NavKind, ScreenReaderDriver } from "../drivers/ScreenReaderDriver.js";
import { withSession } from "../runner/session.js";
import type { CheckResult } from "../types.js";
import { runFormsCheck } from "./forms.js";

const GOOD = new URL("../../test-fixtures/forms-good.html", import.meta.url).href;
const BAD = new URL("../../test-fixtures/forms-bad.html", import.meta.url).href;
const NO_NEXT = ["no next form field"];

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
    if (kind !== "formField") throw new Error(`unexpected next(${kind})`);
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

// Assumed NVDA 2026.2 browse-mode F speech; "*" is spoken as "star" at the default symbol level.
const GOOD_SPEECH = [
  ["Full name, edit"],
  ["Email star, edit, required"],
  ["Province, combo box, Ontario, collapsed"],
  ["Send me offers, check box, not checked"],
  ["Contact preference, grouping, By email, radio button, not checked, 1 of 2"],
  ["By phone, radio button, not checked, 2 of 2"],
  ["Comments, edit, multi line"],
  ["Send, button"],
];
const GOOD_FIELDS = 7;
const BAD_SPEECH = [
  ["Postal code star, edit"],
  ["Account number, edit, required"],
  ["Phone number, edit"],
  ["edit"],
  ["check box, not checked"],
  ["edit"],
  ["Send, button"],
];

async function run(url: string, script: Script, scope?: string): Promise<{ result: CheckResult; driver: FakeDriver }> {
  const driver = new FakeDriver(script);
  const result = await withSession({ url, driver, headless: true, ...(scope !== undefined && { scope }) }, runFormsCheck);
  return { result, driver };
}

const ruleIds = (result: CheckResult) => result.issues.map((i) => i.ruleId).sort();
const bySelector = (result: CheckResult) => result.issues.map((i) => [i.ruleId, i.element?.selector]).sort((a, b) => String(a).localeCompare(String(b)));
const issuesFor = (result: CheckResult, ruleId: string) => result.issues.filter((i) => i.ruleId === ruleId);

let tmp: string;
beforeAll(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "bell-forms-"));
});
afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function page(name: string, body: string): Promise<string> {
  const file = path.join(tmp, name);
  await writeFile(file, `<!doctype html><html lang="en"><head><title>Forms</title></head><body>${body}</body></html>`);
  return pathToFileURL(file).href;
}

describe("runFormsCheck", () => {
  it("good page: no issues, every field passes, the button stop is info", async () => {
    const { result, driver } = await run(GOOD, scripted(GOOD_SPEECH));
    expect(result.status).toBe("completed");
    expect(result.issues).toEqual([]);
    expect(driver.calls).toBe(GOOD_FIELDS + 2);
    expect(result.transcript.map((s) => s.result)).toEqual([...Array<string>(GOOD_FIELDS).fill("pass"), "info", "info", "info"]);
    expect(result.transcript[1]).toMatchObject({
      index: 1,
      checkId: "forms",
      action: "F (next form field)",
      spoken: "Email star, edit, required",
      expected: 'textbox "Email *", required',
      element: { selector: "#email", name: "Email *", role: "textbox" },
    });
    expect(result.transcript.map((s) => s.element?.selector)).toEqual([
      "#full-name",
      "#email",
      "#province",
      "#offers",
      "#by-email",
      "#by-phone",
      "#comments",
      undefined,
      undefined,
      undefined,
    ]);
    expect(result.transcript.at(-2)).toMatchObject({ spoken: "no next form field", result: "info" });
    expect(result.transcript.at(-1)).toEqual({
      index: GOOD_FIELDS + 2,
      checkId: "forms",
      action: "Submit probe",
      spoken: "",
      expected: "Skipped (enable with --submit-forms)",
      result: "info",
    });
  });

  it("bad page: exact rule ids per selector", async () => {
    const { result, driver } = await run(BAD, scripted(BAD_SPEECH));
    expect(result.status).toBe("completed");
    expect(driver.calls).toBe(8);
    expect(bySelector(result)).toEqual([
      ["form-field-no-label", "#custom"],
      ["form-field-no-label", "#no-label"],
      ["form-field-no-label", "#terms"],
      ["form-field-placeholder-label", "#phone"],
      ["form-required-not-announced", "#postal"],
    ]);
    expect(result.transcript.map((s) => s.result)).toEqual(["pass", "pass", "pass", "fail", "fail", "fail", "info", "info", "info"]);
    expect(issuesFor(result, "form-field-placeholder-label")[0]).toMatchObject({
      outcome: "advisory",
      severity: "serious",
      wcag: ["3.3.2"],
      message: 'Field "Phone number" is labelled only by its placeholder.',
      element: { selector: "#phone", name: "Phone number" },
      transcriptRefs: [2],
    });
    expect(issuesFor(result, "form-field-no-label").find((i) => i.element?.selector === "#no-label")).toMatchObject({
      outcome: "fail",
      severity: "critical",
      message: "Form field (textbox) has no accessible name.",
      expected: "a visible label associated with the field",
      actual: "no name",
      transcriptRefs: [3],
      stepsToReproduce: [
        "Open the page in Chrome with NVDA running",
        "Press Escape to ensure browse mode",
        "Press Control+Home",
        "Press F repeatedly from the start of the page",
        'Listen for a field announced as "edit" with no name',
        "Inspect the element: #no-label",
      ],
    });
    expect(issuesFor(result, "form-field-no-label").find((i) => i.element?.selector === "#terms")).toMatchObject({
      message: "Form field (checkbox) has no accessible name.",
      transcriptRefs: [4],
    });
    expect(issuesFor(result, "form-required-not-announced")[0]).toMatchObject({
      outcome: "needs-review",
      message: 'Field "Postal code *" looks required ("*" or "required" in its label) but is not marked as required.',
      transcriptRefs: [0],
    });
  });

  it("required field not announced as required: needs-review issue and failed step", async () => {
    const speech = [...GOOD_SPEECH];
    speech[1] = ["Email star, edit"];
    const { result } = await run(GOOD, scripted(speech));
    expect(bySelector(result)).toEqual([["form-required-not-announced", "#email"]]);
    expect(result.issues[0]).toMatchObject({
      message: 'Field "Email *" is required but NVDA did not say "required".',
      actual: "not announced",
      transcriptRefs: [1],
    });
    expect(result.transcript[1]).toMatchObject({ spoken: "Email star, edit", result: "fail" });
  });

  it("aria-required field announced as required passes; not announced is reported", async () => {
    const announced = await run(BAD, scripted(BAD_SPEECH));
    expect(issuesFor(announced.result, "form-required-not-announced").map((i) => i.element?.selector)).toEqual(["#postal"]);
    const speech = [...BAD_SPEECH];
    speech[1] = ["Account number, edit"];
    const silent = await run(BAD, scripted(speech));
    expect(issuesFor(silent.result, "form-required-not-announced").map((i) => i.element?.selector).sort()).toEqual(["#account", "#postal"]);
    expect(silent.result.transcript[1]?.result).toBe("fail");
  });

  it("label suggests required: '*', 'required', French forms of requis/obligatoire (word match only)", async () => {
    const url = await page(
      "looks-required.html",
      '<label for="a">First name *</label><input id="a">' +
        '<label for="b">Last name (Required)</label><input id="b">' +
        '<label for="c">Courriel obligatoire</label><input id="c">' +
        '<label for="d">Code postal (requis)</label><input id="d">' +
        '<label for="e">Requirements</label><input id="e">' +
        '<label for="f">Phone *</label><input id="f" required>' +
        '<label for="g">Province requise</label><input id="g">' +
        '<label for="h">Champs obligatoires</label><input id="h">',
    );
    const speech = [
      ["First name star, edit"],
      ["Last name (Required), edit"],
      ["Courriel obligatoire, edit"],
      ["Code postal (requis), edit"],
      ["Requirements, edit"],
      ["Phone star, edit, required"],
      ["Province requise, edit"],
      ["Champs obligatoires, edit"],
    ];
    const { result } = await run(url, scripted(speech));
    expect(bySelector(result)).toEqual([
      ["form-required-not-announced", "#a"],
      ["form-required-not-announced", "#b"],
      ["form-required-not-announced", "#c"],
      ["form-required-not-announced", "#d"],
      ["form-required-not-announced", "#g"],
      ["form-required-not-announced", "#h"],
    ]);
    expect(result.issues.find((i) => i.element?.selector === "#c")?.message).toBe(
      'Field "Courriel obligatoire" looks required ("*" or "required" in its label) but is not marked as required.',
    );
  });

  it("no form fields: one info step, the skipped submit probe, and no presses", async () => {
    const url = await page("none.html", '<p>No form here</p><button type="button">Go</button><div aria-hidden="true"><input aria-label="Hidden"></div>');
    const { result, driver } = await run(url, scripted([]));
    expect(result).toMatchObject({ checkId: "forms", status: "completed", issues: [] });
    expect(result.transcript).toEqual([
      { index: 0, checkId: "forms", action: "No form fields found", spoken: "", result: "info" },
      { index: 1, checkId: "forms", action: "Submit probe", spoken: "", expected: "Skipped (enable with --submit-forms)", result: "info" },
    ]);
    expect(driver.calls).toBe(0);
  });

  it("form-field-placeholder-label: not flagged with a label or aria-label, flagged with only a placeholder", async () => {
    const url = await page(
      "placeholders.html",
      '<label for="x">Phone</label><input id="x" placeholder="555-555-5555">' +
        '<input id="y" aria-label="Postal code" placeholder="A1A 1A1">' +
        '<input id="z" placeholder="Search plans">',
    );
    const speech = [["Phone, edit"], ["Postal code, edit"], ["Search plans, edit"]];
    const { result } = await run(url, scripted(speech));
    expect(bySelector(result)).toEqual([["form-field-placeholder-label", "#z"]]);
    expect(result.transcript.some((s) => s.action.startsWith("Name sources"))).toBe(false);
  });

  it("form-field-placeholder-label: a shadow DOM field whose selector hits a document field is left unknown, not misjudged", async () => {
    const url = await page(
      "placeholder-shadow.html",
      '<input aria-label="Email" placeholder="you@example.com"><div id="host"></div>' +
        "<script>document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<input placeholder=\"Search plans\">';</script>",
    );
    const speech = [["Email, edit"], ["Search plans, edit"]];
    const { result } = await run(url, scripted(speech));
    expect(issuesFor(result, "form-field-placeholder-label")).toEqual([]);
    expect(result.transcript.some((s) => s.action.startsWith("Name sources"))).toBe(true);
  });

  it("skips the placeholder check with an info step when name sources are not available", async () => {
    const driver = new FakeDriver(scripted(BAD_SPEECH));
    const result = await withSession({ url: BAD, driver, headless: true }, async (s) => {
      const ctx = s.page.context();
      const original = ctx.newCDPSession.bind(ctx);
      let calls = 0;
      // The first session is buildExpectations'; the second is the name-source lookup.
      ctx.newCDPSession = async (p) => {
        if (++calls === 2) throw new Error("CDP unavailable");
        return original(p);
      };
      try {
        return await runFormsCheck(s);
      } finally {
        ctx.newCDPSession = original;
      }
    });
    expect(result.status).toBe("completed");
    expect(issuesFor(result, "form-field-placeholder-label")).toEqual([]);
    expect(result.transcript.at(-2)).toEqual({
      index: result.transcript.length - 2,
      checkId: "forms",
      action: "Name sources not available; placeholder-only labels not checked",
      spoken: "",
      result: "info",
    });
  });

  it("ignores button stops in the middle of the walk", async () => {
    const speech = [GOOD_SPEECH[0], GOOD_SPEECH[1], ["Clear, button"], ...GOOD_SPEECH.slice(2)].map((s) => s ?? []);
    const { result } = await run(GOOD, scripted(speech));
    expect(result.issues).toEqual([]);
    expect(result.transcript[2]).toMatchObject({ spoken: "Clear, button", result: "info" });
    expect(result.transcript[2]?.element).toBeUndefined();
    expect(result.transcript.filter((s) => s.result === "pass")).toHaveLength(GOOD_FIELDS);
  });

  it("scope limits fields and stops at the first field outside it", async () => {
    const speech = [BAD_SPEECH[0], BAD_SPEECH[1], BAD_SPEECH[2], BAD_SPEECH[3]].map((s) => s ?? []);
    const { result, driver } = await run(BAD, scripted(speech), "#details");
    expect(driver.calls).toBe(3);
    expect(bySelector(result)).toEqual([["form-required-not-announced", "#postal"]]);
    expect(result.transcript.at(-2)).toMatchObject({ spoken: "Phone number, edit", result: "info" });
    expect(result.issues[0]?.stepsToReproduce[3]).toBe('Press F repeatedly from the start of the section matching "#details"');
  });

  it("reports unlabelled fields NVDA never reached, with 'Not reached with F' steps", async () => {
    const { result, driver } = await run(BAD, scripted(BAD_SPEECH.slice(0, 3)));
    expect(driver.calls).toBe(4);
    const noLabel = issuesFor(result, "form-field-no-label");
    expect(noLabel.map((i) => [i.element?.selector, i.transcriptRefs])).toEqual([
      ["#no-label", []],
      ["#terms", []],
      ["#custom", []],
    ]);
    expect(noLabel[0]?.stepsToReproduce.slice(4)).toEqual(["Not reached with F", "Inspect the element: #no-label"]);
  });

  it("reports a required field that was never reached", async () => {
    const { result } = await run(GOOD, scripted(GOOD_SPEECH.slice(0, 1)));
    expect(bySelector(result)).toEqual([["form-required-not-announced", "#email"]]);
    expect(result.issues[0]).toMatchObject({ actual: "not reached with F", transcriptRefs: [] });
  });

  it("stops after fields.length + 5 presses when NVDA never says 'no next form field'", async () => {
    const { result, driver } = await run(GOOD, () => ["Send, button"]);
    expect(driver.calls).toBe(GOOD_FIELDS + 5);
    expect(result.status).toBe("completed");
    expect(result.transcript).toHaveLength(GOOD_FIELDS + 6);
    expect(ruleIds(result)).toEqual(["form-required-not-announced"]);
  });

  it("returns errored with the first message line and the transcript so far when the driver throws", async () => {
    const { result } = await run(GOOD, (call) => {
      if (call === 2) throw new Error("NVDA went away\n    at secret stack");
      return GOOD_SPEECH[call] ?? [];
    });
    expect(result).toMatchObject({ checkId: "forms", status: "errored", error: "NVDA went away", issues: [] });
    expect(result.transcript).toHaveLength(2);
  });

  it("fingerprints are stable between runs and unique within a run", async () => {
    const first = (await run(BAD, scripted(BAD_SPEECH))).result.issues.map((i) => i.fingerprint);
    const second = (await run(BAD, scripted(BAD_SPEECH))).result.issues.map((i) => i.fingerprint);
    expect(second).toEqual(first);
    expect(new Set(first).size).toBe(first.length);
  });
});
