import type { Page } from "playwright";
import { buildExpectations, type ElementExpectation } from "../ax/buildExpectations.js";
import { uniqueSelectorSource } from "../ax/selector.js";
import { snippetSource } from "../ax/snippet.js";
import type { Session } from "../runner/session.js";
import { matchExpectation } from "../speech/matchExpectation.js";
import { NVDA_LANDMARKS } from "../speech/nvdaVocab.en.js";
import { parseNvdaPhrase } from "../speech/parseNvda.js";
import type { CheckResult, Issue, TranscriptStep } from "../types.js";
import { elementRef, makeIssue } from "./issue.js";

const ACTION = "D (next landmark)";
const NO_NEXT_LANDMARK = /^no next landmark/;
const MAX_LISTED = 20;
const EXTRA_STEPS = 3;
// Chromium exposes form/region with these roles only when they are named.
const LANDMARK_ROLES = new Set(["banner", "navigation", "main", "contentinfo", "complementary", "search", "form", "region"]);
const SPOKEN_ROLE: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(NVDA_LANDMARKS).map(([label, role]) => [role, label]),
);

interface OutsideGroup {
  selector: string;
  html: string;
  texts: number;
  focusables: number;
}

const isVisibleLandmark = (e: ElementExpectation) => LANDMARK_ROLES.has(e.role) && !e.hidden;
const hasName = (e: ElementExpectation) => e.name.trim() !== "";
const normalizeName = (name: string) => name.toLowerCase().replace(/\s+/g, " ").trim();
/** "navigation landmark", "content info landmark", or "region". */
const spokenRole = (role: string) => SPOKEN_ROLE[role] ?? role;
const listRole = (role: string) => spokenRole(role).replace(/ landmark$/, "");
const describeLandmark = (e: ElementExpectation) => `"${hasName(e) ? `${e.name}, ` : ""}${spokenRole(e.role)}"`;
const announces = (phrase: string, e: ElementExpectation) =>
  matchExpectation(phrase, hasName(e) ? { role: e.role, name: e.name } : { role: e.role }).ok;
const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

// Called with (landmarkSelectors, mainSelectors). Returns one group per outermost landmark-free ancestor
// (stopping below <body>) of visible text and focusable elements outside every landmark, in document order.
const OUTSIDE_FN = `function (landmarkSelectors, mainSelectors) {
  var uniqueSelector = (${uniqueSelectorSource});
  var snippet = (${snippetSource});
  function find(sels) {
    return sels.map(function (s) { return document.querySelector(s); }).filter(function (el) { return el !== null; });
  }
  var landmarks = find(landmarkSelectors);
  var mains = find(mainSelectors);
  var body = document.body;
  // Live regions and dialogs are exempt, matching axe's region rule (dialogs added).
  var CONTAINERS = '[aria-live="polite" i], [aria-live="assertive" i], [role~="alert" i], [role~="log" i], ' +
    '[role~="status" i], [role~="dialog" i], [role~="alertdialog" i], dialog[open]';
  function within(list, node) { return list.some(function (l) { return l.contains(node); }); }
  function containsLandmark(node) { return landmarks.some(function (l) { return node.contains(l); }); }
  function hidden(el) {
    return !!el.closest('[aria-hidden="true"], [inert]') || !el.checkVisibility({ checkVisibilityCSS: true, visibilityProperty: true });
  }
  function focusable(el) { return el.tabIndex >= 0 && !el.matches(":disabled"); }
  var all = body.querySelectorAll("*");
  var first = null;
  for (var i = 0; i < all.length; i++) {
    if (focusable(all[i]) && !hidden(all[i])) { first = all[i]; break; }
  }
  function inSkipLink(el) {
    var a = el.closest('a[href^="#"]');
    var href = a ? a.getAttribute("href") : "";
    if (!a || href.length < 2) return false;
    if (a === first) return true;
    var id;
    try { id = decodeURIComponent(href.slice(1)); } catch (e) { return false; }
    var target = document.getElementById(id);
    return target !== null && within(mains, target);
  }
  var groups = [];
  var byRoot = new Map();
  var walker = document.createTreeWalker(body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  for (var node = walker.nextNode(); node; node = walker.nextNode()) {
    var isText = node.nodeType === 3;
    var el = isText ? node.parentElement : node;
    if (!el || (isText ? node.data.trim() === "" : !focusable(el))) continue;
    if (el.closest("script, style, noscript, template") || hidden(el) || within(landmarks, el) || el.closest(CONTAINERS) || inSkipLink(el)) continue;
    var root = el;
    while (root !== body && root.parentElement !== body && !containsLandmark(root.parentElement)) root = root.parentElement;
    var group = byRoot.get(root);
    if (!group) {
      group = { root: root, texts: 0, focusables: 0 };
      byRoot.set(root, group);
      groups.push(group);
    }
    if (isText) group.texts++;
    else group.focusables++;
  }
  return groups.map(function (g) {
    return { selector: uniqueSelector(g.root), html: snippet(g.root), texts: g.texts, focusables: g.focusables };
  });
}`;

async function findContentOutside(page: Page, landmarks: ElementExpectation[]): Promise<OutsideGroup[]> {
  const args = [landmarks.map((e) => e.selector), landmarks.filter((e) => e.role === "main").map((e) => e.selector)];
  return (await page.evaluate(`(${OUTSIDE_FN}).apply(null, ${JSON.stringify(args)})`)) as OutsideGroup[];
}

async function check(session: Session, transcript: TranscriptStep[]): Promise<Issue[]> {
  const { page, driver, scope } = session;
  const expected = (await buildExpectations(page, scope === undefined ? {} : { scope })).filter(isVisibleLandmark);
  const inScope = new Set(expected.map((e) => e.selector));
  const outside =
    scope === undefined ? [] : (await buildExpectations(page)).filter((e) => isVisibleLandmark(e) && !inScope.has(e.selector));
  // The axe check (1.7d) must disable axe's "region" rule, which duplicates content-outside-landmark.
  const outsideGroups = scope === undefined ? await findContentOutside(page, expected) : [];

  const where = scope === undefined ? "the page" : `the section matching "${scope}"`;
  const walkSteps = (listenFor: string, ...more: string[]) => [
    "Open the page in Chrome with NVDA running",
    "Press Escape to ensure browse mode",
    "Press Control+Home",
    `Press D repeatedly from the start of ${where}`,
    `Listen for ${listenFor}`,
    ...more,
  ];

  await session.enterScope();
  const matched = new Map<ElementExpectation, number>();
  let cursor = 0;
  for (let n = 0; n < expected.length + EXTRA_STEPS; n++) {
    const phrases = await driver.next("landmark");
    const phrase = phrases.join(", ");
    const step = { index: transcript.length, checkId: "landmarks" as const, action: ACTION, spoken: phrases.join(" | ") };
    if (parseNvdaPhrase(phrase).messages.some((m) => NO_NEXT_LANDMARK.test(m))) {
      transcript.push({ ...step, result: "info" });
      break;
    }
    const hit = expected.findIndex((e, k) => k >= cursor && announces(phrase, e));
    const landmark = expected[hit];
    if (landmark === undefined) {
      transcript.push({ ...step, result: "info" });
      if (outside.some((e) => announces(phrase, e))) break;
      continue;
    }
    cursor = hit + 1;
    transcript.push({ ...step, element: elementRef(landmark), expected: describeLandmark(landmark), result: "pass" });
    matched.set(landmark, step.index);
  }
  // Landmarks NVDA never announced stay transcript-only: no rule covers it and it is usually a browser/AT issue.

  const issues: Issue[] = [];
  const refsFor = (e: ElementExpectation) => {
    const step = matched.get(e);
    return step === undefined ? [] : [step];
  };

  if (scope === undefined && !expected.some((e) => e.role === "main")) {
    issues.push(
      makeIssue("landmark-no-main", {
        message: "The page has no main landmark.",
        expected: "one main landmark",
        actual: "no main landmark",
        stepsToReproduce: walkSteps('"main landmark"; it is never announced'),
        transcriptRefs: [],
      }),
    );
  }

  const byRole = new Map<string, ElementExpectation[]>();
  for (const e of expected) byRole.set(e.role, [...(byRole.get(e.role) ?? []), e]);
  for (const [role, group] of byRole) {
    if (group.length < 2) continue;
    for (const e of group) {
      const key = normalizeName(e.name);
      const shared = key !== "" && group.some((o) => o !== e && normalizeName(o.name) === key);
      if (key !== "" && !shared) continue;
      const problem = shared ? `the same name "${e.name.trim()}"` : "no name";
      issues.push(
        makeIssue("landmark-duplicate-unlabelled", {
          message: `There are ${group.length} ${spokenRole(role)}s and this one has ${problem}.`,
          element: elementRef(e),
          expected: `a name that distinguishes it from the other ${spokenRole(role)}s`,
          actual: shared ? `name "${e.name.trim()}" is shared` : "no name",
          stepsToReproduce: [
            "Open the page in Chrome with NVDA running",
            "Press Escape to ensure browse mode",
            "Open the NVDA Elements List (NVDA+F7) and choose Landmarks",
            `Two or more "${listRole(role)}" entries have ${problem}`,
            `Inspect the element: ${e.selector}`,
          ],
          transcriptRefs: refsFor(e),
        }),
      );
    }
  }

  for (const g of outsideGroups.slice(0, MAX_LISTED)) {
    issues.push(
      makeIssue("content-outside-landmark", {
        message: `${plural(g.texts, "text item")} and ${plural(g.focusables, "focusable element")} in this element are outside any landmark.`,
        element: { selector: g.selector, html: g.html },
        expected: "inside a landmark",
        actual: "outside any landmark",
        stepsToReproduce: walkSteps(
          "each landmark announced",
          `Read the content in ${g.selector} with the Down Arrow key; it is not inside any landmark NVDA announced`,
        ),
        transcriptRefs: [],
      }),
    );
  }
  if (outsideGroups.length > MAX_LISTED) {
    issues.push(
      makeIssue("content-outside-landmark", {
        message: `${outsideGroups.length - MAX_LISTED} more areas of content are outside any landmark (only the first ${MAX_LISTED} are listed).`,
        expected: "all content inside landmarks",
        actual: `${outsideGroups.length} areas outside any landmark`,
        stepsToReproduce: walkSteps("each landmark announced", "Read the rest of the page with the Down Arrow key and note content outside those landmarks"),
        transcriptRefs: [],
      }),
    );
  }
  return issues;
}

export async function runLandmarksCheck(session: Session): Promise<CheckResult> {
  const transcript: TranscriptStep[] = [];
  try {
    const issues = await check(session, transcript);
    return { checkId: "landmarks", status: "completed", transcript, issues };
  } catch (error) {
    // First line only, so stacks or quoted page text never reach the report.
    const message = error instanceof Error ? (error.message.split("\n")[0] ?? "") : "";
    return { checkId: "landmarks", status: "errored", error: message || "Landmarks check failed.", transcript, issues: [] };
  }
}
