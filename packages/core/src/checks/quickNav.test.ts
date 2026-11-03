import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NavKind, ScreenReaderDriver } from "../drivers/ScreenReaderDriver.js";
import { withSession } from "../runner/session.js";
import type { CheckResult } from "../types.js";
import { runQuickNavCheck } from "./quickNav.js";

const GOOD = new URL("../../test-fixtures/quicknav-good.html", import.meta.url).href;
const BAD = new URL("../../test-fixtures/quicknav-bad.html", import.meta.url).href;
const GIF = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

type Script = (call: number) => string[];
type Scripts = Partial<Record<NavKind, Script>>;

// Each next(kind) call returns the scripted phrases for that kind; unscripted calls say "no next <kind>".
class FakeDriver implements ScreenReaderDriver {
  readonly name = "NVDA" as const;
  readonly version = "fake-1";
  readonly calls: Partial<Record<NavKind, number>> = {};
  readonly log: string[] = [];
  constructor(private readonly scripts: Scripts) {}
  async start() {}
  async stop() {}
  async focusWebContent() {}
  async waitForFocus() {
    this.log.push("enterScope");
  }
  async exitFocusMode() {}
  async press() {
    return [];
  }
  async next(kind: NavKind) {
    if (kind !== "link" && kind !== "button" && kind !== "graphic") throw new Error(`unexpected next(${kind})`);
    this.log.push(kind);
    const call = this.calls[kind] ?? 0;
    this.calls[kind] = call + 1;
    return this.scripts[kind]?.(call) ?? [`no next ${kind}`];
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

const scripted =
  (kind: NavKind, announcements: string[][]): Script =>
  (call) =>
    announcements[call] ?? [`no next ${kind}`];

// Assumed NVDA 2026.2 browse-mode quick-nav speech.
const GOOD_SPEECH: Scripts = {
  link: scripted("link", [
    ["link, graphic, Bell home"],
    ["Main, navigation landmark, link, Internet plans"],
    ["link, Mobility plans"],
    ["link, Contact us"],
  ]),
  button: scripted("button", [["button, Search"], ["button, Close"]]),
  graphic: scripted("graphic", [["link, graphic, Bell home"], ["graphic, Technician installing a modem"], ["graphic, Bell logo"]]),
};
const BAD_SPEECH: Scripts = {
  link: scripted("link", [["link"], ["link, Read more"], ["link, Read more"], ["link, click here"]]),
  button: scripted("button", [["button"], ["button"]]),
  graphic: scripted("graphic", [["graphic, IMG_1234.jpg"], ["graphic"], ["graphic, image of a router"], ["graphic, hero-banner"]]),
};

async function run(url: string, scripts: Scripts, scope?: string): Promise<{ result: CheckResult; driver: FakeDriver }> {
  const driver = new FakeDriver(scripts);
  const result = await withSession({ url, driver, headless: true, ...(scope !== undefined && { scope }) }, runQuickNavCheck);
  return { result, driver };
}

const bySelector = (result: CheckResult) =>
  result.issues.map((i) => [i.ruleId, i.element?.selector]).sort((a, b) => String(a).localeCompare(String(b)));
const issuesFor = (result: CheckResult, ruleId: string) => result.issues.filter((i) => i.ruleId === ruleId);
const results = (result: CheckResult) => result.transcript.map((s) => s.result);

let tmp: string;
beforeAll(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "bell-quicknav-"));
});
afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function page(name: string, body: string): Promise<string> {
  const file = path.join(tmp, name);
  await writeFile(file, `<!doctype html><html lang="en"><head><title>Quick nav</title></head><body>${body}</body></html>`);
  return pathToFileURL(file).href;
}

describe("runQuickNavCheck", () => {
  it("good page: only image-alt-accurate reviews, every element passes", async () => {
    const { result, driver } = await run(GOOD, GOOD_SPEECH);
    expect(result.status).toBe("completed");
    expect(bySelector(result)).toEqual([
      ["image-alt-accurate", "#brand"],
      ["image-alt-accurate", "#logo"],
      ["image-alt-accurate", "#modem"],
    ]);
    expect(issuesFor(result, "image-alt-accurate").find((i) => i.element?.selector === "#modem")).toMatchObject({
      outcome: "needs-review",
      severity: "moderate",
      message: 'Confirm the alt text "Technician installing a modem" describes this image.',
      transcriptRefs: [9],
    });
    expect(issuesFor(result, "image-alt-accurate").find((i) => i.element?.selector === "#logo")).toMatchObject({
      message: 'Confirm the alt text "Bell home" describes where this link goes.',
      expected: "alt text that describes where this link goes",
    });
    expect(driver.calls).toEqual({ link: 5, button: 3, graphic: 4 });
    expect(results(result)).toEqual(["pass", "pass", "pass", "pass", "info", "pass", "pass", "info", "pass", "pass", "pass", "info"]);
    expect(result.transcript[0]).toMatchObject({
      index: 0,
      checkId: "quickNav",
      action: "K (next link)",
      spoken: "link, graphic, Bell home",
      expected: 'link "Bell home"',
      element: { selector: "#home", name: "Bell home", role: "link" },
    });
    expect(result.transcript[5]).toMatchObject({ action: "B (next button)", expected: 'button "Search"' });
    expect(result.transcript[8]).toMatchObject({ action: "G (next graphic)", expected: 'img "Bell home"', element: { selector: "#logo" } });
    expect(result.transcript.map((s) => s.element?.selector)).toEqual([
      "#home",
      "#internet",
      "#mobility",
      "#contact",
      undefined,
      "#search",
      "#close",
      undefined,
      "#logo",
      "#modem",
      "#brand",
      undefined,
    ]);
  });

  it("bad page: exact rule ids per selector", async () => {
    const { result } = await run(BAD, BAD_SPEECH);
    expect(result.status).toBe("completed");
    expect(bySelector(result)).toEqual([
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
    expect(results(result)).toEqual(["fail", "pass", "pass", "pass", "info", "fail", "fail", "info", "pass", "fail", "pass", "pass", "info"]);
    expect(issuesFor(result, "link-no-name")[0]).toMatchObject({
      outcome: "fail",
      severity: "critical",
      message: "Link has no accessible name.",
      actual: "no name",
      transcriptRefs: [0],
      stepsToReproduce: [
        "Open the page in Chrome with NVDA running",
        "Press Escape to ensure browse mode",
        "Press Control+Home",
        "Press K repeatedly from the start of the page",
        "Listen for a link with no name",
        "Inspect the element: #icon-link",
      ],
    });
    expect(issuesFor(result, "link-same-name-different-target")[0]).toMatchObject({
      outcome: "advisory",
      message: '2 links named "Read more" go to 2 different destinations.',
      transcriptRefs: [1, 2],
    });
    expect(issuesFor(result, "image-alt-filename").map((i) => i.message)).toEqual([
      'Image alt text "IMG_1234.jpg" looks like a file name.',
      'Image alt text "hero-banner" looks like a file name.',
    ]);
    expect(issuesFor(result, "image-no-alt")[0]).toMatchObject({ message: "Image has no text alternative.", transcriptRefs: [9] });
    expect(issuesFor(result, "button-no-name").map((i) => i.transcriptRefs)).toEqual([[5], [6]]);
  });

  it("never puts link targets or image sources in messages", async () => {
    const { result } = await run(BAD, BAD_SPEECH);
    expect(result.issues.length).toBeGreaterThan(0);
    for (const issue of result.issues) {
      for (const text of [issue.message, issue.expected ?? "", issue.actual ?? "", ...issue.stepsToReproduce]) {
        expect(text).not.toMatch(/:\/\/|data:|\.html|hero-banner\.png|news\//);
      }
    }
  });

  it("reports unnamed links and buttons NVDA never reached, with 'Not reached' steps", async () => {
    const { result, driver } = await run(BAD, {});
    expect(driver.calls).toEqual({ link: 1, button: 1, graphic: 1 });
    expect(issuesFor(result, "link-no-name").map((i) => [i.element?.selector, i.transcriptRefs])).toEqual([["#icon-link", []]]);
    expect(issuesFor(result, "button-no-name").map((i) => [i.element?.selector, i.transcriptRefs])).toEqual([
      ["#empty-button", []],
      ["#div-button", []],
    ]);
    expect(issuesFor(result, "button-no-name")[0]?.stepsToReproduce.slice(3)).toEqual([
      "Press B repeatedly from the start of the page",
      "Not reached with B",
      "Inspect the element: #empty-button",
    ]);
  });

  it("returns to the start of scope before each kind's walk", async () => {
    const { driver } = await run(GOOD, GOOD_SPEECH);
    expect(driver.log).toEqual([
      "enterScope",
      ...Array<string>(5).fill("link"),
      "enterScope",
      ...Array<string>(3).fill("button"),
      "enterScope",
      ...Array<string>(4).fill("graphic"),
    ]);
  });

  it("one info step per kind with nothing to find, and no presses for it", async () => {
    const url = await page("only-button.html", '<p>Text</p><button type="button">Go</button><img src="x.png" alt="" width="4" height="4">');
    const { result, driver } = await run(url, { button: scripted("button", [["button, Go"]]) });
    expect(result.issues).toEqual([]);
    expect(driver.log).toEqual(["enterScope", "button", "button"]);
    expect(result.transcript).toEqual([
      { index: 0, checkId: "quickNav", action: "No links found", spoken: "", result: "info" },
      expect.objectContaining({ index: 1, action: "B (next button)", result: "pass" }),
      expect.objectContaining({ index: 2, spoken: "no next button", result: "info" }),
      { index: 3, checkId: "quickNav", action: "No graphics found", spoken: "", result: "info" },
    ]);
    const empty = await run(await page("empty.html", "<p>Nothing here</p>"), {});
    expect(empty.result.transcript.map((s) => s.action)).toEqual(["No links found", "No buttons found", "No graphics found"]);
    expect(empty.driver.log).toEqual([]);
  });

  it("stops a walk on 'no next link'", async () => {
    const speech = { ...GOOD_SPEECH, link: scripted("link", [["link, graphic, Bell home"], ["link, Internet plans"]]) };
    const { result, driver } = await run(GOOD, speech);
    expect(driver.calls.link).toBe(3);
    expect(result.transcript[2]).toMatchObject({ action: "K (next link)", spoken: "no next link", result: "info" });
    expect(result.transcript[3]).toMatchObject({ action: "B (next button)" });
  });

  it("stops after expectations + 5 presses when NVDA never says 'no next link'", async () => {
    const speech = { ...GOOD_SPEECH, link: () => ["link, Contact us"] };
    const { result, driver } = await run(GOOD, speech);
    expect(driver.calls.link).toBe(4 + 5);
    expect(result.transcript.filter((s) => s.action === "K (next link)").map((s) => s.element?.selector)).toEqual([
      "#contact",
      ...Array<undefined>(8).fill(undefined),
    ]);
  });

  it("a reached element spoken with the wrong role fails its step without an issue", async () => {
    const speech = { ...GOOD_SPEECH, button: scripted("button", [["Search"], ["button, Close"]]) };
    const { result } = await run(GOOD, speech);
    expect(result.transcript[5]).toMatchObject({ spoken: "Search", element: { selector: "#search" }, result: "fail" });
    expect(result.issues.every((i) => i.ruleId === "image-alt-accurate")).toBe(true);
  });

  it("walks the first 150 of more links and still applies the AX rules to all", async () => {
    const named = Array.from({ length: 160 }, (_, n) => `<a id="l${n}" href="p${n}.html">Page ${n}</a>`).join(" ");
    const url = await page("many-links.html", `${named}<a id="empty" href="e.html"></a> <a id="vague" href="v.html">click here</a>`);
    const { result, driver } = await run(url, { link: (call) => [`link, Page ${call}`] });
    expect(driver.calls.link).toBe(150);
    expect(result.transcript[0]).toEqual({ index: 0, checkId: "quickNav", action: "Walked the first 150 of 162 links", spoken: "", result: "info" });
    expect(result.transcript.filter((s) => s.result === "pass")).toHaveLength(150);
    expect(bySelector(result)).toEqual([
      ["link-name-vague", "#vague"],
      ["link-no-name", "#empty"],
    ]);
    expect(issuesFor(result, "link-no-name")[0]?.stepsToReproduce).toContain("Past the first 150 links walked");
    expect(issuesFor(result, "link-no-name")[0]?.stepsToReproduce).not.toContain("Not reached with K");
  });

  it("stops a walk after 10 consecutive unmatched stops", async () => {
    const body = Array.from({ length: 20 }, (_, n) => `<a href="p${n}.html">Page ${n}</a>`).join(" ");
    const { result, driver } = await run(await page("unmatched.html", body), { link: () => ["link, Somewhere else"] });
    expect(driver.calls.link).toBe(10);
    expect(result.transcript.slice(0, 10).map((s) => [s.action, s.result])).toEqual(
      Array.from({ length: 10 }, () => ["K (next link)", "info"]),
    );
    expect(result.transcript[10]).toEqual({
      index: 10,
      checkId: "quickNav",
      action: "Stopped after 10 unmatched link stops",
      spoken: "",
      result: "info",
    });
  });

  it("an unnamed role-only match never skips past a named link still expected", async () => {
    const url = await page("unnamed-skip.html", '<a id="named" href="plans.html">Plans</a> <a id="unnamed" href="x.html"></a>');
    const { result } = await run(url, { link: scripted("link", [["link, Something else"]]) });
    expect(result.transcript[0]).toMatchObject({ action: "K (next link)", spoken: "link, Something else", result: "info" });
    expect(result.transcript[0]?.element).toBeUndefined();
    expect(issuesFor(result, "link-no-name")[0]?.transcriptRefs).toEqual([]);
  });

  it("redacts URLs in spoken text and never leaks their query strings", async () => {
    const url = await page("url-text.html", '<a id="u" href="a.html">https://example.test/a?token=secret</a>');
    const { result } = await run(url, { link: scripted("link", [["link, https://example.test/a?token=secret"]]) });
    expect(result.transcript[0]).toMatchObject({ element: { selector: "#u" }, result: "pass", spoken: "link, https://example.test/a" });
    for (const step of result.transcript) {
      for (const text of [step.spoken, step.action, step.expected ?? ""]) expect(text).not.toContain("secret");
    }
    for (const issue of result.issues) {
      for (const text of [issue.message, issue.expected ?? "", issue.actual ?? "", ...issue.stepsToReproduce]) {
        expect(text).not.toContain("secret");
      }
    }
  });

  it("caps image-alt-accurate reviews at 25 with an info step", async () => {
    const imgs = Array.from({ length: 30 }, (_, n) => `<img id="i${n}" src="${GIF}" alt="Team member ${n}" width="10" height="10">`).join("");
    const { result } = await run(await page("many-images.html", imgs), {});
    expect(issuesFor(result, "image-alt-accurate")).toHaveLength(25);
    expect(issuesFor(result, "image-alt-accurate")[24]?.element?.selector).toBe("#i24");
    expect(result.transcript.at(-1)).toEqual({
      index: result.transcript.length - 1,
      checkId: "quickNav",
      action: "Listed the first 25 of 30 images for alt text review",
      spoken: "",
      result: "info",
    });
  });

  it("vague link text: English and French, case, spacing and trailing arrows", async () => {
    const names = [
      ["v1", "Click here ›"],
      ["v2", "  READ   MORE  »"],
      ["v3", "En savoir plus"],
      ["v4", "Lire la suite →"],
      ["v5", "Détails"],
      ["v6", "Learn more >"],
      ["v7", "Read more 2"],
      ["v8", "Ici."],
      ["v9", "Voir plus..."],
      ["v10", "Plus d’infos"],
      ["v11", "plus d'info"],
      ["v12", "Plus d'informations ›"],
      ["v13", "En lire plus"],
      ["v14", "View more"],
      ["v15", "See more →"],
      ["ok1", "Read more about Fibe Internet"],
      ["ok2", "Herein"],
      ["ok3", "Learn moreover"],
    ];
    const body = names.map(([id, text], n) => `<p><a id="${id}" href="v${n}.html">${text}</a></p>`).join("");
    const { result } = await run(await page("vague.html", body), {});
    expect(issuesFor(result, "link-name-vague").map((i) => i.element?.selector)).toEqual([
      "#v1",
      "#v2",
      "#v3",
      "#v4",
      "#v5",
      "#v6",
      "#v7",
      "#v8",
      "#v9",
      "#v10",
      "#v11",
      "#v12",
      "#v13",
      "#v14",
      "#v15",
    ]);
    expect(issuesFor(result, "link-name-vague")[0]).toMatchObject({
      outcome: "needs-review",
      message: 'Link text "Click here ›" may not describe its destination on its own.',
    });
  });

  it("same-name links: fragments and identical targets are one destination; names group case-insensitively", async () => {
    const long = `Long ${"x".repeat(200)}`;
    const body =
      '<a id="d1" href="#a">Overview</a> <a id="d2" href="#b">Overview</a>' +
      '<a id="p1" href="pricing.html#top">Pricing</a> <a id="p2" href="pricing.html">Pricing</a>' +
      '<a id="h1" href="#help">Help</a> <a id="h2" href="help.html">Help</a> <a id="h3" href="help.html">Help</a>' +
      '<a id="c1" href="plans.html">Plans</a> <a id="c2" href="https://example.com/plans?token=secret">plans</a>' +
      `<a id="g1" href="one.html">${long}</a> <a id="g2" href="two.html">${long}</a>` +
      '<div id="sec"><a id="s1" href="one.html">Shop</a></div><a id="s2" href="two.html">Shop</a>';
    const url = await page("same-name.html", `<p id="top">Top</p><p id="help">Help text</p>${body}`);
    const { result } = await run(url, {});
    const same = issuesFor(result, "link-same-name-different-target");
    expect(same.map((i) => i.element?.selector)).toEqual(["#h1", "#c1", "#g1", "#s1"]);
    expect(same[0]?.message).toBe('3 links named "Help" go to 2 different destinations.');
    expect(same[1]?.message).toBe('2 links named "Plans" go to 2 different destinations.');
    expect(same[2]?.message).toBe(`2 links named "${long.slice(0, 119)}…" go to 2 different destinations.`);
    for (const issue of result.issues) expect(issue.message).not.toMatch(/:\/\/|token|\.html/);

    const scoped = await run(url, {}, "#sec");
    expect(issuesFor(scoped.result, "link-same-name-different-target")).toEqual([]);
  });

  it("same-name links: a link with no target is not a destination", async () => {
    const url = await page("no-target.html", '<span role="link" tabindex="0">Help</span> <a href="help.html">Help</a>');
    const { result } = await run(url, {});
    expect(issuesFor(result, "link-same-name-different-target")).toEqual([]);
  });

  it("same-name links: tracking params and a trailing slash do not make a different destination", async () => {
    const body =
      '<a id="o1" href="offers/?utm_source=x&amp;gclid=1">Offers</a> <a id="o2" href="offers">Offers</a>' +
      '<a id="o3" href="offers?fbclid=2&amp;msclkid=3&amp;UTM_Medium=y">Offers</a>' +
      '<a id="d1" href="deals?page=2&amp;utm_source=x">Deals</a> <a id="d2" href="deals">Deals</a>';
    const { result } = await run(await page("tracking.html", body), {});
    expect(issuesFor(result, "link-same-name-different-target").map((i) => i.element?.selector)).toEqual(["#d1"]);
  });

  it("image file names: extensions, camera names, and the src basename with or without extension", async () => {
    const body =
      `<img id="f1" src="${GIF}" alt="banner.webp">` +
      `<img id="f2" src="${GIF}" alt="DSCN0042">` +
      `<img id="f3" src="${GIF}" alt="Screenshot_20">` +
      '<img id="f4" src="img/team-photo.jpg?v=2" alt="team-photo.JPG">' +
      '<img id="f5" src="img/team-photo.jpg" alt="Team-Photo">' +
      '<svg id="f6" role="img" width="10" height="10"><title>chart-q3</title><image href="charts/chart-q3.svg" width="10" height="10"/></svg>' +
      `<img id="r1" src="${GIF}" alt="Picture of our store">` +
      `<img id="r2" src="${GIF}" alt="Icon">` +
      `<img id="r3" src="${GIF}" alt="Illustration de la fibre">` +
      `<img id="r4" src="${GIF}" alt="image of IMG_1234.png">` +
      `<img id="ok" src="${GIF}" alt="Iconic Toronto skyline">` +
      `<img id="n1" src="${GIF}" alt="Photo 2024 award ceremony">` +
      `<img id="n2" src="${GIF}" alt="Image 1 of 5">` +
      `<img id="n3" src="${GIF}" alt="Photo 3: our store">` +
      '<img id="fb" src="img/facebook.svg" alt="Facebook">' +
      // Placeholder alt texts (feedback: "Hero image" on a careers page).
      `<img id="g1" src="${GIF}" alt="Hero image">` +
      `<img id="g2" src="${GIF}" alt="Banner">` +
      `<img id="g3" src="${GIF}" alt="Image placeholder">` +
      `<img id="g4" src="${GIF}" alt="Image principale">` +
      `<img id="g5" src="${GIF}" alt="Logo">` +
      `<img id="ok2" src="${GIF}" alt="Hero of the year award">`;
    const { result } = await run(await page("files.html", body), {});
    expect(bySelector(result)).toEqual([
      ["image-alt-accurate", "#fb"],
      ["image-alt-accurate", "#n1"],
      ["image-alt-accurate", "#n2"],
      ["image-alt-accurate", "#n3"],
      ["image-alt-accurate", "#ok"],
      ["image-alt-accurate", "#ok2"],
      ["image-alt-filename", "#f1"],
      ["image-alt-filename", "#f2"],
      ["image-alt-filename", "#f3"],
      ["image-alt-filename", "#f4"],
      ["image-alt-filename", "#f5"],
      ["image-alt-filename", "#f6"],
      ["image-alt-filename", "#r4"],
      ["image-alt-generic", "#g1"],
      ["image-alt-generic", "#g2"],
      ["image-alt-generic", "#g3"],
      ["image-alt-generic", "#g4"],
      ["image-alt-generic", "#g5"],
      ["image-alt-redundant", "#r1"],
      ["image-alt-redundant", "#r2"],
      ["image-alt-redundant", "#r3"],
    ]);
    for (const issue of result.issues) expect(issue.message).not.toMatch(/img\/|charts\/|v=2/);
  });

  it("alt text review asks about the destination or action when the image is the only content of a link or button", async () => {
    const body =
      `<a href="fibe.html"><img id="in-link" src="${GIF}" alt="Bell Fibe"></a>` +
      `<button type="button"><img id="in-button" src="${GIF}" alt="Search"></button>` +
      `<a href="home.html"><img id="with-text" src="${GIF}" alt="Bell logo"> Home</a>`;
    const { result } = await run(await page("controls.html", body), {});
    expect(issuesFor(result, "image-alt-accurate").map((i) => [i.element?.selector, i.message, i.expected])).toEqual([
      ["#in-link", 'Confirm the alt text "Bell Fibe" describes where this link goes.', "alt text that describes where this link goes"],
      ["#in-button", 'Confirm the alt text "Search" describes what this button does.', "alt text that describes what this button does"],
      ["#with-text", 'Confirm the alt text "Bell logo" describes this image.', "alt text that conveys the same information as the image"],
    ]);
  });

  it("scope limits elements and stops a walk at the first named element outside it", async () => {
    const speech: Scripts = {
      link: scripted("link", [["link, Read more"], ["link, Read more"], ["link, click here"]]),
      graphic: scripted("graphic", [["graphic, IMG_1234.jpg"], ["graphic"], ["graphic, image of a router"]]),
    };
    const { result, driver } = await run(BAD, speech, "#news");
    expect(driver.calls).toEqual({ link: 3, graphic: 3 });
    expect(bySelector(result)).toEqual([
      ["image-alt-filename", "#file-alt"],
      ["link-name-vague", "#more-1"],
      ["link-name-vague", "#more-2"],
      ["link-same-name-different-target", "#more-1"],
    ]);
    expect(result.transcript.map((s) => [s.action, s.result])).toEqual([
      ["K (next link)", "pass"],
      ["K (next link)", "pass"],
      ["K (next link)", "info"],
      ["No buttons found", "info"],
      ["G (next graphic)", "pass"],
      ["G (next graphic)", "info"],
      ["G (next graphic)", "info"],
    ]);
    expect(result.issues[0]?.stepsToReproduce[3]).toBe('Press K repeatedly from the start of the section matching "#news"');
  });

  it("returns errored with the first message line and the transcript so far when the driver throws", async () => {
    const speech = {
      ...GOOD_SPEECH,
      link: (call: number) => {
        if (call === 1) throw new Error("NVDA went away\n    at secret stack");
        return ["link, graphic, Bell home"];
      },
    };
    const { result } = await run(GOOD, speech);
    expect(result).toMatchObject({ checkId: "quickNav", status: "errored", error: "NVDA went away", issues: [] });
    expect(result.transcript).toHaveLength(1);
  });

  it("fingerprints are stable between runs and unique within a run", async () => {
    const first = (await run(BAD, BAD_SPEECH)).result.issues.map((i) => i.fingerprint);
    const second = (await run(BAD, BAD_SPEECH)).result.issues.map((i) => i.fingerprint);
    expect(second).toEqual(first);
    expect(new Set(first).size).toBe(first.length);
  });
});
