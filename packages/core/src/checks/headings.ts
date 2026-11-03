import { buildExpectations, type ElementExpectation } from "../ax/buildExpectations.js";
import type { Session } from "../runner/session.js";
import { matchExpectation } from "../speech/matchExpectation.js";
import { parseNvdaPhrase } from "../speech/parseNvda.js";
import type { CheckResult, Issue, TranscriptStep } from "../types.js";
import { redactText } from "../util/redactText.js";
import { elementRef, makeIssue } from "./issue.js";

const ACTION = "H (next heading)";
const NO_NEXT_HEADING = /^no next heading/;
const MAX_LISTED = 20;
const EXTRA_STEPS = 3;
const MAX_TITLE = 120;

interface Match {
  step: number;
  /** undefined when NVDA spoke no level. */
  nvdaLevel: number | undefined;
}

const isVisibleHeading = (e: ElementExpectation) => e.role === "heading" && !e.hidden;
const hasName = (e: ElementExpectation) => e.name.trim() !== "";
const describeHeading = (e: ElementExpectation) => `"${e.name}" as heading level ${e.level ?? "?"}`;
const announces = (phrase: string, e: ElementExpectation) => matchExpectation(phrase, { name: e.name, role: "heading" }).ok;

function tagLevel(html: string): number | undefined {
  const match = /^<h([1-6])[\s/>]/i.exec(html);
  return match ? Number(match[1]) : undefined;
}

function spokenLevel(phrase: string, e: ElementExpectation): number | undefined {
  const result = matchExpectation(phrase, { name: e.name, role: "heading", level: e.level });
  if (result.ok) return e.level;
  const actual = result.mismatches.find((m) => m.field === "level")?.actual;
  return actual === undefined || !/^\d+$/.test(actual) ? undefined : Number(actual);
}

async function check(session: Session, transcript: TranscriptStep[]): Promise<Issue[]> {
  const { page, driver, scope } = session;
  const expected = (await buildExpectations(page, scope === undefined ? {} : { scope })).filter(isVisibleHeading);
  const inScope = new Set(expected.map((e) => e.selector));
  const outside =
    scope === undefined
      ? []
      : (await buildExpectations(page)).filter((e) => isVisibleHeading(e) && hasName(e) && !inScope.has(e.selector));

  const where = scope === undefined ? "the page" : `the section matching "${scope}"`;
  const steps = (listenFor: string, ...more: string[]) => [
    "Open the page in Chrome with NVDA running",
    "Press Escape to ensure browse mode",
    "Press Control+Home",
    `Press H repeatedly from the start of ${where}`,
    `Listen for ${listenFor}`,
    ...more,
  ];

  await session.enterScope();
  const matched = new Map<ElementExpectation, Match>();
  const skippedAt = new Map<ElementExpectation, number>();
  let cursor = 0;
  for (let n = 0; n < expected.length + EXTRA_STEPS; n++) {
    const phrases = await driver.next("heading");
    const phrase = phrases.join(", ");
    const step = { index: transcript.length, checkId: "headings" as const, action: ACTION, spoken: phrases.join(" | ") };
    if (parseNvdaPhrase(phrase).messages.some((m) => NO_NEXT_HEADING.test(m))) {
      transcript.push({ ...step, result: "info" });
      break;
    }
    const hit = expected.findIndex((e, k) => k >= cursor && hasName(e) && announces(phrase, e));
    const heading = expected[hit];
    if (heading === undefined) {
      transcript.push({ ...step, result: "info" });
      if (outside.some((e) => announces(phrase, e))) break;
      continue;
    }
    for (const skipped of expected.slice(cursor, hit)) skippedAt.set(skipped, step.index);
    cursor = hit + 1;
    const nvdaLevel = spokenLevel(phrase, heading);
    transcript.push({
      ...step,
      element: elementRef(heading),
      expected: describeHeading(heading),
      result: nvdaLevel === heading.level ? "pass" : "fail",
    });
    matched.set(heading, { step: step.index, nvdaLevel });
  }

  const issues: Issue[] = [];
  const refsFor = (e: ElementExpectation) => {
    const step = matched.get(e)?.step;
    return step === undefined ? [] : [step];
  };

  for (const e of expected) {
    const element = elementRef(e);
    if (!hasName(e)) {
      issues.push(
        makeIssue("heading-empty", {
          message: `A level ${e.level ?? "?"} heading has no text.`,
          element,
          expected: "heading text describing the section",
          actual: "empty heading",
          // NVDA 2026.2 still stops on an empty heading and speaks only its role and level.
          stepsToReproduce: steps(`a heading announced with no text: "heading, level ${e.level ?? "?"}"`, `Inspect the element: ${e.selector}`),
          transcriptRefs: [],
        }),
      );
      continue;
    }

    const match = matched.get(e);
    if (match === undefined) {
      const last = transcript.length - 1;
      const ref = skippedAt.get(e) ?? last;
      issues.push(
        makeIssue("heading-not-announced", {
          message: `Heading "${e.name}" was not announced when pressing H.`,
          element,
          expected: describeHeading(e),
          actual: "not announced",
          stepsToReproduce: steps(describeHeading(e)),
          transcriptRefs: ref >= 0 ? [ref] : [],
        }),
      );
    }

    const tag = tagLevel(e.html);
    const spokenWrong = match !== undefined && match.nvdaLevel !== e.level;
    if (spokenWrong || (tag !== undefined && tag !== e.level)) {
      const spoken = match?.nvdaLevel === undefined ? "no level" : `level ${match.nvdaLevel}`;
      issues.push(
        makeIssue("heading-level-mismatch", {
          message: spokenWrong
            ? `Heading "${e.name}" is level ${e.level ?? "?"} in the page but NVDA announced ${spoken}.`
            : `Heading "${e.name}" is an <h${tag}> but aria-level makes it level ${e.level ?? "?"}.`,
          element,
          expected: spokenWrong ? `level ${e.level ?? "?"}` : `level ${tag} (from <h${tag}>)`,
          actual: spokenWrong ? spoken : `level ${e.level ?? "?"} (aria-level)`,
          stepsToReproduce: spokenWrong
            ? steps(describeHeading(e))
            : steps(
                `${describeHeading(e)} (NVDA announces the aria-level)`,
                `Inspect the element: ${e.selector} is an <h${tag}> but aria-level="${e.level ?? "?"}" overrides the tag level`,
              ),
          transcriptRefs: refsFor(e),
        }),
      );
    }
  }

  expected.forEach((e, k) => {
    const prev = expected[k - 1];
    if (prev?.level === undefined || e.level === undefined || e.level - prev.level <= 1) return;
    issues.push(
      makeIssue("heading-level-skipped", {
        message: `Heading "${e.name}" is level ${e.level} but follows level ${prev.level} heading "${prev.name}".`,
        element: elementRef(e),
        expected: `level ${prev.level + 1} or lower`,
        actual: `level ${e.level}`,
        stepsToReproduce: steps(`${describeHeading(prev)} followed by ${describeHeading(e)}`),
        transcriptRefs: [...refsFor(prev), ...refsFor(e)],
      }),
    );
  });

  if (scope === undefined) {
    const h1s = expected.filter((e) => e.level === 1);
    if (h1s.length === 0) {
      issues.push(
        makeIssue("heading-no-h1", {
          message: "The page has no level 1 heading.",
          expected: "one level 1 heading",
          actual: "no level 1 heading",
          stepsToReproduce: steps("a heading announced as level 1"),
          transcriptRefs: [],
        }),
      );
    }
    for (const e of h1s.slice(1)) {
      issues.push(
        makeIssue("heading-multiple-h1", {
          message: `The page has ${h1s.length} level 1 headings; "${e.name}" is an extra one.`,
          element: elementRef(e),
          expected: "one level 1 heading",
          actual: `${h1s.length} level 1 headings`,
          stepsToReproduce: steps("more than one heading announced as level 1"),
          transcriptRefs: refsFor(e),
        }),
      );
    }

    const title = redactText((await page.title()).trim()).slice(0, MAX_TITLE);
    const titleSteps = ["Open the page in Chrome with NVDA running", "Press NVDA+T to hear the page title, or read the browser tab"];
    issues.push(
      title === ""
        ? makeIssue("page-title-missing", {
            message: "The page has no title.",
            expected: "a descriptive <title>",
            actual: "no title",
            stepsToReproduce: titleSteps,
            transcriptRefs: [],
          })
        : makeIssue("page-title-descriptive", {
            message: `Confirm the page title describes the page: "${title}"`,
            stepsToReproduce: [...titleSteps, "Check the title identifies this page's topic or purpose"],
            transcriptRefs: [],
          }),
    );
  }

  if (expected.length > 0) {
    const listed = expected.slice(0, MAX_LISTED).map((e) => `H${e.level ?? "?"} "${e.name}"`);
    const more = expected.length > MAX_LISTED ? ` and ${expected.length - MAX_LISTED} more` : "";
    issues.push(
      makeIssue("heading-descriptive", {
        message: `Confirm each heading describes the content that follows: ${listed.join(", ")}${more}.`,
        stepsToReproduce: steps("each heading and check it describes the section after it"),
        transcriptRefs: transcript.filter((s) => s.element !== undefined).map((s) => s.index),
      }),
    );
  }
  return issues;
}

export async function runHeadingsCheck(session: Session): Promise<CheckResult> {
  const transcript: TranscriptStep[] = [];
  try {
    const issues = await check(session, transcript);
    return { checkId: "headings", status: "completed", transcript, issues };
  } catch (error) {
    // First line only, so stacks or quoted page text never reach the report.
    const message = error instanceof Error ? (error.message.split("\n")[0] ?? "") : "";
    return { checkId: "headings", status: "errored", error: message || "Headings check failed.", transcript, issues: [] };
  }
}
