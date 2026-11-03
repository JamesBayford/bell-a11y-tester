import type { Page } from "playwright";
import { buildExpectations, type ElementExpectation } from "../ax/buildExpectations.js";
import type { NavKind } from "../drivers/ScreenReaderDriver.js";
import type { Session } from "../runner/session.js";
import { matchExpectation, type SpeechExpectation } from "../speech/matchExpectation.js";
import { parseNvdaPhrase } from "../speech/parseNvda.js";
import type { CheckResult, Issue, TranscriptStep } from "../types.js";
import { redactText } from "../util/redactText.js";
import { elementRef, makeIssue } from "./issue.js";

interface KindSpec {
  kind: Extract<NavKind, "link" | "button" | "graphic">;
  key: string;
  plural: string;
  roles: ReadonlySet<string>;
  /** ARIA role whose NVDA labels the speech must contain. */
  speechRole: string;
}

const LINKS: KindSpec = { kind: "link", key: "K", plural: "links", roles: new Set(["link"]), speechRole: "link" };
const BUTTONS: KindSpec = { kind: "button", key: "B", plural: "buttons", roles: new Set(["button"]), speechRole: "button" };
const GRAPHICS: KindSpec = {
  kind: "graphic",
  key: "G",
  plural: "graphics",
  roles: new Set(["img", "graphics-document"]),
  speechRole: "img",
};

const MAX_WALKED = 150;
const EXTRA_STEPS = 5;
const MAX_UNMATCHED = 10;
const MAX_ALT_REVIEW = 25;
const MAX_NAME = 120;
const MAX_LISTED = 5;

const VAGUE_NAMES = new Set([
  "click here", "here", "read more", "learn more", "more", "more info", "more information", "details", "link", "this link",
  "go", "continue", "cliquez ici", "ici", "en savoir plus", "lire la suite", "plus", "détails", "voir plus", "suite",
  "plus d'info", "plus d'infos", "plus d'informations", "en lire plus", "view more", "see more",
]);
const VAGUE_TRAIL = /[\s.,;:!?…›»→>]+$/u;
const VAGUE_PREFIX = /^(?:read more|learn more|en savoir plus)(?!\p{L})(.*)$/u;
const FILE_EXT = /\.(?:png|jpe?g|gif|svg|webp|bmp|avif|tiff?)$/i;
const CAMERA_NAME = /^(?:img|image|dsc|dscn|pxl|photo|screenshot)[-_]?\d[\d_-]*$/i;
const REDUNDANT =
  /^(?:(?:image|picture|photo|graphic|icon) of|(?:image|photo|illustration) de)(?!\p{L})|^(?:image|photo|picture|graphic|icon)$/u;
// Placeholder wording that says nothing about the image (EN/FR); the whole alt text must match.
const GENERIC =
  /^(?:(?:hero|banner|header|main|feature[d]?|background|bg|card|slide|carousel|thumbnail|placeholder|default|stock)(?: (?:image|img|photo|picture|graphic|banner))?|(?:image|img|photo|picture|graphic) (?:placeholder|\d+)|thumb|logo|spacer|untitled|alt|alt text|image description|description|image principale|bannière|banniere|image d'en-tête|image d'en-tete|image de fond|logo de l'entreprise)$/iu;

// Called with (linkSelectors, imageSelectors). Link targets are absolute without the fragment, tracking params or
// a trailing slash; image basenames come from img src or an svg's <image> href (data: URLs have none). Never
// reported, only compared. controls[i] is "link"/"button" when the image is the only content of that control.
const PAGE_INFO_FN = `function (links, images) {
  function pick(sel) { try { return document.querySelector(sel); } catch (e) { return null; } }
  function target(el) {
    var raw = el && (el.getAttribute("href") || el.getAttribute("xlink:href"));
    if (!raw) return null;
    try {
      var u = new URL(raw, document.baseURI);
      u.hash = "";
      var params = new URLSearchParams(u.search);
      Array.from(params.keys()).forEach(function (k) {
        if (/^(?:utm_.*|gclid|fbclid|msclkid)$/i.test(k)) params.delete(k);
      });
      u.search = params.toString();
      if (u.pathname.length > 1 && u.pathname.slice(-1) === "/") u.pathname = u.pathname.slice(0, -1);
      return u.href;
    } catch (e) { return null; }
  }
  function control(el) {
    var c = el && el.closest("a[href], button, [role=link], [role=button]");
    if (!c) return null;
    var walker = document.createTreeWalker(c, NodeFilter.SHOW_TEXT);
    for (var n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!el.contains(n) && n.nodeValue.trim() !== "") return null;
    }
    var role = (c.getAttribute("role") || "").trim().toLowerCase();
    return role === "button" || (role !== "link" && c.localName === "button") ? "button" : "link";
  }
  function basename(el) {
    if (!el) return null;
    var raw = el.localName === "img" ? el.getAttribute("src") : null;
    if (raw === null && el.localName === "svg") {
      var img = el.querySelector("image");
      raw = img && (img.getAttribute("href") || img.getAttribute("xlink:href"));
    }
    if (!raw || /^\\s*data:/i.test(raw)) return null;
    var seg = raw.split(/[?#]/)[0].split("/").pop() || "";
    try { seg = decodeURIComponent(seg); } catch (e) {}
    return seg.trim() || null;
  }
  return {
    targets: links.map(function (s) { return target(pick(s)); }),
    basenames: images.map(function (s) { return basename(pick(s)); }),
    controls: images.map(function (s) { return control(pick(s)); })
  };
}`;

interface PageInfo {
  targets: (string | null)[];
  basenames: (string | null)[];
  controls: ("link" | "button" | null)[];
}

interface Walk {
  /** Transcript step index of each reached element. */
  reached: Map<ElementExpectation, number>;
  /** Elements within the walk cap. */
  walked: ReadonlySet<ElementExpectation>;
}

const hasName = (e: ElementExpectation) => e.name.trim() !== "";
const collapse = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
const action = (spec: KindSpec) => `${spec.key} (next ${spec.kind})`;

function safe(text: string): string {
  const t = redactText(text.replace(/\s+/g, " ").trim());
  return t.length > MAX_NAME ? `${t.slice(0, MAX_NAME - 1)}…` : t;
}

const describe = (e: ElementExpectation) => `${e.role} ${hasName(e) ? `"${safe(e.name)}"` : "with no name"}`;

function isVague(name: string): boolean {
  const key = collapse(name).replace(/’/g, "'").replace(VAGUE_TRAIL, "");
  if (VAGUE_NAMES.has(key)) return true;
  const rest = VAGUE_PREFIX.exec(key)?.[1];
  return rest !== undefined && rest.trim().length <= 3;
}

function looksLikeFile(name: string, basename: string | null): boolean {
  const n = name.trim();
  if (FILE_EXT.test(n) || CAMERA_NAME.test(n)) return true;
  if (basename === null) return false;
  if (/\s/.test(n) || !/[-_.\d]/.test(n)) return false;
  const b = basename.toLowerCase();
  const l = n.toLowerCase();
  return l === b || l === b.replace(/\.[^.]*$/, "");
}

function announces(spec: KindSpec, phrase: string, e: ElementExpectation): boolean {
  const id: SpeechExpectation = hasName(e) ? { name: e.name, role: spec.speechRole } : { role: spec.speechRole };
  if (matchExpectation(phrase, id).ok) return true;
  // A link wrapping only an image is spoken "link, graphic, <alt>", so the graphic role owns the name.
  return (
    spec.kind === "link" &&
    hasName(e) &&
    matchExpectation(phrase, { name: e.name, role: "img" }).ok &&
    matchExpectation(phrase, { role: "link" }).ok
  );
}

const infoStep = (transcript: TranscriptStep[], text: string): TranscriptStep => ({
  index: transcript.length,
  checkId: "quickNav",
  action: text,
  spoken: "",
  result: "info",
});

async function pageInfo(page: Page, links: ElementExpectation[], images: ElementExpectation[]): Promise<PageInfo> {
  const args = JSON.stringify([links.map((e) => e.selector), images.map((e) => e.selector)]);
  return (await page.evaluate(`(${PAGE_INFO_FN}).apply(null, ${args})`)) as PageInfo;
}

async function walk(
  session: Session,
  spec: KindSpec,
  list: ElementExpectation[],
  outside: ElementExpectation[],
  transcript: TranscriptStep[],
): Promise<Walk> {
  const matched = new Map<ElementExpectation, number>();
  if (list.length === 0) {
    transcript.push(infoStep(transcript, `No ${spec.plural} found`));
    return { reached: matched, walked: new Set() };
  }
  const walked = list.slice(0, MAX_WALKED);
  if (list.length > MAX_WALKED) transcript.push(infoStep(transcript, `Walked the first ${MAX_WALKED} of ${list.length} ${spec.plural}`));

  await session.enterScope();
  const noNext = new RegExp(`^no next ${spec.kind}`);
  const outsideNamed = outside.filter((e) => spec.roles.has(e.role) && !e.hidden && hasName(e));
  let cursor = 0;
  let unmatched = 0;
  const from = (test: (e: ElementExpectation) => boolean) => walked.findIndex((e, k) => k >= cursor && test(e));
  for (let n = 0; n < Math.min(walked.length + EXTRA_STEPS, MAX_WALKED); n++) {
    const phrases = await session.driver.next(spec.kind);
    const phrase = phrases.join(", ");
    const step = { index: transcript.length, checkId: "quickNav" as const, action: action(spec), spoken: redactText(phrases.join(" | ")) };
    if (parseNvdaPhrase(phrase).messages.some((m) => noNext.test(m))) {
      transcript.push({ ...step, result: "info" });
      break;
    }
    let hit = from((e) => hasName(e) && announces(spec, phrase, e));
    if (hit < 0 && outsideNamed.some((e) => announces(spec, phrase, e))) {
      transcript.push({ ...step, result: "info" });
      break;
    }
    // Unnamed elements match by role only, so never past the next named element still expected.
    if (hit < 0) {
      const nextNamed = from(hasName);
      const unnamedHit = from((e) => !hasName(e) && announces(spec, phrase, e));
      if (nextNamed < 0 || unnamedHit < nextNamed) hit = unnamedHit;
    }
    // Right name with the wrong or no role: reached, but the speech does not match.
    let spokenOk = true;
    if (hit < 0) {
      hit = from((e) => hasName(e) && matchExpectation(phrase, { name: e.name }).ok);
      spokenOk = false;
    }
    const el = walked[hit];
    if (el === undefined) {
      transcript.push({ ...step, result: "info" });
      if (++unmatched >= MAX_UNMATCHED) {
        transcript.push(infoStep(transcript, `Stopped after ${MAX_UNMATCHED} unmatched ${spec.kind} stops`));
        break;
      }
      continue;
    }
    unmatched = 0;
    cursor = hit + 1;
    transcript.push({ ...step, element: elementRef(el), expected: describe(el), result: spokenOk && hasName(el) ? "pass" : "fail" });
    matched.set(el, step.index);
  }
  return { reached: matched, walked: new Set(walked) };
}

async function check(session: Session, transcript: TranscriptStep[]): Promise<Issue[]> {
  const { page, scope } = session;
  const all = (await buildExpectations(page, scope === undefined ? {} : { scope })).filter((e) => !e.hidden);
  const inScope = new Set(all.map((e) => e.selector));
  const outside = scope === undefined ? [] : (await buildExpectations(page)).filter((e) => !inScope.has(e.selector));
  const ofKind = (spec: KindSpec) => all.filter((e) => spec.roles.has(e.role));
  const links = ofKind(LINKS);
  const buttons = ofKind(BUTTONS);
  // An svg without role=img and without a name is decorative, like alt=""; Chromium exposes a bare <svg> as an image.
  const bareSvg = (e: ElementExpectation) => /^<svg\b/i.test(e.html) && !/^<svg\b[^>]*\srole\s*=/i.test(e.html);
  const graphics = ofKind(GRAPHICS).filter((e) => hasName(e) || (e.role !== "graphics-document" && !bareSvg(e)));
  const info = await pageInfo(page, links, graphics);

  const where = scope === undefined ? "the page" : `the section matching "${scope}"`;
  const steps = (spec: KindSpec, ...more: string[]) => [
    "Open the page in Chrome with NVDA running",
    "Press Escape to ensure browse mode",
    "Press Control+Home",
    `Press ${spec.key} repeatedly from the start of ${where}`,
    ...more,
  ];

  const linkSteps = await walk(session, LINKS, links, outside, transcript);
  const buttonSteps = await walk(session, BUTTONS, buttons, outside, transcript);
  const graphicSteps = await walk(session, GRAPHICS, graphics, outside, transcript);

  const issues: Issue[] = [];
  const add = (
    ruleId: string,
    spec: KindSpec,
    w: Walk,
    e: ElementExpectation,
    fields: { message: string; expected: string; actual: string; listenFor: string },
  ) => {
    const step = w.reached.get(e);
    const inspect = `Inspect the element: ${e.selector}`;
    const unreached = w.walked.has(e) ? `Not reached with ${spec.key}` : `Past the first ${MAX_WALKED} ${spec.plural} walked`;
    issues.push(
      makeIssue(ruleId, {
        message: fields.message,
        element: elementRef(e),
        expected: fields.expected,
        actual: fields.actual,
        stepsToReproduce:
          step === undefined ? steps(spec, unreached, inspect) : steps(spec, `Listen for ${fields.listenFor}`, inspect),
        transcriptRefs: step === undefined ? [] : [step],
      }),
    );
  };
  const unnamed = (spec: KindSpec) => `a ${spec.kind} with no name`;

  for (const e of links) {
    if (!hasName(e)) {
      add("link-no-name", LINKS, linkSteps, e, {
        message: "Link has no accessible name.",
        expected: "link text, alt text on its image, or an aria-label",
        actual: "no name",
        listenFor: unnamed(LINKS),
      });
    } else if (isVague(e.name)) {
      add("link-name-vague", LINKS, linkSteps, e, {
        message: `Link text "${safe(e.name)}" may not describe its destination on its own.`,
        expected: "link text that names the destination",
        actual: `"${safe(e.name)}"`,
        listenFor: describe(e),
      });
    }
  }

  const groups = new Map<string, { links: ElementExpectation[]; targets: Set<string> }>();
  links.forEach((e, k) => {
    const key = collapse(e.name);
    const target = info.targets[k];
    if (key === "" || target == null) return;
    const group = groups.get(key) ?? { links: [], targets: new Set<string>() };
    group.links.push(e);
    group.targets.add(target);
    groups.set(key, group);
  });
  for (const group of groups.values()) {
    const [first] = group.links;
    if (first === undefined || group.targets.size < 2) continue;
    const name = safe(first.name);
    const selectors = group.links.slice(0, MAX_LISTED).map((e) => e.selector);
    issues.push(
      makeIssue("link-same-name-different-target", {
        message: `${group.links.length} links named "${name}" go to ${group.targets.size} different destinations.`,
        element: elementRef(first),
        expected: "unique link text for each destination",
        actual: `${group.links.length} links share the text "${name}"`,
        stepsToReproduce: steps(LINKS, `Listen for the links named "${name}"`, `Inspect the elements: ${selectors.join(", ")}`),
        transcriptRefs: group.links.flatMap((e) => {
          const step = linkSteps.reached.get(e);
          return step === undefined ? [] : [step];
        }),
      }),
    );
  }

  for (const e of buttons) {
    if (hasName(e)) continue;
    add("button-no-name", BUTTONS, buttonSteps, e, {
      message: "Button has no accessible name.",
      expected: "visible text, or an aria-label for an icon button",
      actual: "no name",
      listenFor: unnamed(BUTTONS),
    });
  }

  const review: { e: ElementExpectation; control: "link" | "button" | null }[] = [];
  graphics.forEach((e, k) => {
    const name = safe(e.name);
    if (!hasName(e)) {
      add("image-no-alt", GRAPHICS, graphicSteps, e, {
        message: "Image has no text alternative.",
        expected: 'alt text describing the image, or alt="" if it is decorative',
        actual: "no alt text",
        listenFor: unnamed(GRAPHICS),
      });
    } else if (looksLikeFile(e.name, info.basenames[k] ?? null)) {
      add("image-alt-filename", GRAPHICS, graphicSteps, e, {
        message: `Image alt text "${name}" looks like a file name.`,
        expected: "a short description of what the image conveys",
        actual: `"${name}"`,
        listenFor: describe(e),
      });
    } else if (REDUNDANT.test(collapse(e.name))) {
      add("image-alt-redundant", GRAPHICS, graphicSteps, e, {
        message: `Image alt text "${name}" repeats wording such as "image of" that NVDA already conveys by saying "graphic".`,
        expected: "alt text without the image type",
        actual: `"${name}"`,
        listenFor: describe(e),
      });
    } else if (GENERIC.test(collapse(e.name).replace(/[.:!]+$/, ""))) {
      add("image-alt-generic", GRAPHICS, graphicSteps, e, {
        message: `Image alt text "${name}" is a placeholder that does not describe the image.`,
        expected: 'alt text describing what the image shows or does, or alt="" if it is decorative',
        actual: `"${name}"`,
        listenFor: describe(e),
      });
    } else {
      review.push({ e, control: info.controls[k] ?? null });
    }
  });
  for (const { e, control } of review.slice(0, MAX_ALT_REVIEW)) {
    const name = safe(e.name);
    const purpose = control === "link" ? "where this link goes" : control === "button" ? "what this button does" : "this image";
    add("image-alt-accurate", GRAPHICS, graphicSteps, e, {
      message: `Confirm the alt text "${name}" describes ${purpose}.`,
      expected: control === null ? "alt text that conveys the same information as the image" : `alt text that describes ${purpose}`,
      actual: `"${name}"`,
      listenFor: describe(e),
    });
  }
  if (review.length > MAX_ALT_REVIEW) {
    transcript.push(infoStep(transcript, `Listed the first ${MAX_ALT_REVIEW} of ${review.length} images for alt text review`));
  }
  return issues;
}

export async function runQuickNavCheck(session: Session): Promise<CheckResult> {
  const transcript: TranscriptStep[] = [];
  try {
    const issues = await check(session, transcript);
    return { checkId: "quickNav", status: "completed", transcript, issues };
  } catch (error) {
    // First line only, so stacks or quoted page text never reach the report.
    const message = error instanceof Error ? (error.message.split("\n")[0] ?? "") : "";
    return { checkId: "quickNav", status: "errored", error: message || "Quick navigation check failed.", transcript, issues: [] };
  }
}
