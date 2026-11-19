import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { runAxeCheck, validateAxeOptions, type AxeOptions } from "../checks/axe.js";
import { runFormsCheck } from "../checks/forms.js";
import { runHeadingsCheck } from "../checks/headings.js";
import { runLandmarksCheck } from "../checks/landmarks.js";
import { runLinksCheck, validateLinksOptions, type LinksOptions } from "../checks/links.js";
import { runQuickNavCheck } from "../checks/quickNav.js";
import { runTabOrderCheck, validateTabOrderOptions, type TabOrderOptions } from "../checks/tabOrder.js";
import { runWidgetsCheck } from "../checks/widgets.js";
import { MAX_DIALOG_TRIGGERS } from "../checks/widgetsDialogs.js";
import { OPEN_PAGE } from "../checks/widgetsShared.js";
import { isKeyboardOnly } from "../drivers/KeyboardDriver.js";
import type { ScreenReaderDriver } from "../drivers/ScreenReaderDriver.js";
import { diffRuns, type RunDiff } from "../history/diff.js";
import { queryHash } from "../history/historyKey.js";
import { loadPreviousRun, saveRun } from "../history/store.js";
import { writeReport } from "../report/html.js";
import { buildReportModel, COMPONENT_EXCLUDED_RULES, KEYBOARD_EXCLUDED_RULES } from "../report/model.js";
import { captureScreenshots } from "../report/screenshots.js";
import {
  CHECK_IDS,
  RUN_SCHEMA_VERSION,
  type CheckId,
  type CheckResult,
  type ElementRef,
  type Issue,
  type RunMeta,
  type RunResult,
  type TranscriptStep,
} from "../types.js";
import { redactText } from "../util/redactText.js";
import { TOOL_VERSION } from "../version.js";
import { withSession, type BrowserStorageState, type Session } from "./session.js";
import { resolveStorybookUrl } from "./storybook.js";

export interface AuditOptions {
  url: string;
  scope?: string;
  storageStatePath?: string;
  /** In-memory login; never saved in the report or history. Not with storageStatePath. */
  storageState?: BrowserStorageState;
  /** Default: all implemented checks. */
  checks?: readonly CheckId[];
  /** Absolute; report.html and screenshots/ are written here. */
  outDir: string;
  /** Absolute; when set, the previous run is loaded for comparison and this run is saved. */
  historyDir?: string;
  tester?: string;
  authProfile?: string;
  /** Default true. */
  screenshots?: boolean;
  headless?: boolean;
  tabOrder?: TabOrderOptions;
  axe?: AxeOptions;
  links?: LinksOptions;
  /** Default false: the forms check presses each form's submit button. Use only on test environments. */
  submitForms?: boolean;
  /** Skip page-level rules (no h1, no main, bypass blocks...). Default: true for Storybook story URLs, else false. */
  component?: boolean;
  /** CSS selectors of controls that open a dialog without aria-haspopup/aria-controls; max 5. */
  dialogTriggers?: string[];
  /**
   * No screen reader: keys go straight to the page (driver must be a KeyboardDriver), announcement rules are dropped and the
   * widgets check also Tabs through opened menus and dialogs. Checks default to widgets and tabOrder; axe and links are allowed.
   */
  keyboardOnly?: boolean;
  /** Quick check: only LITE_CHECKS (headings, axe, tabOrder). Needs NVDA; not with keyboardOnly or checks. */
  lite?: boolean;
  onProgress?: (event: { checkId: CheckId; phase: "start" | "done"; status?: CheckResult["status"] }) => void;
}

export interface AuditResult {
  run: RunResult;
  reportPath: string;
  historyPath?: string;
  diff?: RunDiff;
  notes: string[];
}

// tabOrder can change the page (Escape closes modals, focus opens menus), so non-mutating axe runs before it.
// Links runs last: it makes HTTP requests and could hit a sign-out URL.
// NVDA checks re-sync via enterScope; a browse-mode SR check after tabOrder would also need exitFocusMode.
// forms and quickNav are browse-mode walks (forms' opt-in submit probe reloads the page after each form), so they run with the other NVDA walks before tabOrder.
// widgets presses keys on disclosures and tabs, then reloads the page, so axe still sees the original page.
const RUN_ORDER = ["headings", "landmarks", "forms", "quickNav", "widgets", "axe", "tabOrder", "links"] as const;
// Checks that need no screen reader.
const KEYBOARD_CHECKS: ReadonlySet<CheckId> = new Set(["widgets", "axe", "tabOrder", "links"]);
const KEYBOARD_DEFAULT_CHECKS: readonly CheckId[] = ["widgets", "tabOrder"];
export const LITE_CHECKS: readonly CheckId[] = ["headings", "axe", "tabOrder"];
const KEYBOARD_NOTE =
  "Keyboard-only run: NVDA was not started, so screen reader announcements (names, roles, states) were not checked.";
const KEYBOARD_OPEN_PAGE = "Open the page in Chrome";
const NVDA_STEP = /\bNVDA\b/;
const SHUTDOWN_NOTE = "The screen reader or browser did not shut down cleanly; check for a leftover NVDA process.";
const MAX_ERROR = 300;
const MAX_SELECTOR = 500;

const RUNNERS: Record<CheckId, (s: Session, o: AuditOptions) => Promise<CheckResult>> = {
  headings: (s) => runHeadingsCheck(s),
  landmarks: (s) => runLandmarksCheck(s),
  forms: (s, o) => runFormsCheck(s, { submitForms: o.submitForms === true }),
  quickNav: (s) => runQuickNavCheck(s),
  widgets: (s, o) => runWidgetsCheck(s, { dialogTriggers: o.dialogTriggers ?? [] }),
  // Lite skips the Shift+Tab retrace, which roughly doubles the walk.
  tabOrder: (s, o) => runTabOrderCheck(s, o.lite === true ? { reverse: false, ...o.tabOrder } : o.tabOrder),
  axe: (s, o) => runAxeCheck(s, o.axe),
  links: (s, o) => runLinksCheck(s, o.links),
};

const firstLine = (error: unknown) => (error instanceof Error ? (error.message.split("\n")[0] ?? "").slice(0, MAX_ERROR) : "");

const errorCode = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? ` (${code})` : "";
};

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function redactName<T extends { element?: ElementRef }>(item: T): T {
  const element = item.element;
  return element?.name === undefined ? item : { ...item, element: { ...element, name: redactText(element.name) } };
}

// Page text and speech can quote URLs with tokens; strip query strings and fragments before anything is saved.
function redactResult(result: CheckResult): CheckResult {
  return {
    ...result,
    ...(result.error !== undefined && { error: redactText(result.error) }),
    transcript: result.transcript.map((s) =>
      redactName({ ...s, action: redactText(s.action), spoken: redactText(s.spoken), ...(typeof s.expected === "string" && { expected: redactText(s.expected) }) }),
    ),
    issues: result.issues.map((i) =>
      redactName({
        ...i,
        message: redactText(i.message),
        ...(typeof i.expected === "string" && { expected: redactText(i.expected) }),
        ...(typeof i.actual === "string" && { actual: redactText(i.actual) }),
        stepsToReproduce: i.stepsToReproduce.map((step) => redactText(step)),
      }),
    ),
  };
}

function withoutPageLevelRules(result: CheckResult): CheckResult {
  const issues = result.issues.filter((i) => !COMPONENT_EXCLUDED_RULES.has(i.ruleId));
  const removed = result.issues.length - issues.length;
  if (removed === 0) return result;
  const rules = new Set(result.issues.filter((i) => COMPONENT_EXCLUDED_RULES.has(i.ruleId)).map((i) => i.ruleId)).size;
  const step: TranscriptStep = {
    index: result.transcript.length,
    checkId: result.checkId,
    action: `Component mode: skipped ${plural(removed, "issue")} from ${plural(rules, "page-level rule")}`,
    spoken: "",
    result: "info",
  };
  return { ...result, issues, transcript: [...result.transcript, step] };
}

function forKeyboardOnly(result: CheckResult): CheckResult {
  const issues = result.issues
    .filter((i) => !KEYBOARD_EXCLUDED_RULES.has(i.ruleId))
    .map((i) => ({
      ...i,
      stepsToReproduce: i.stepsToReproduce.map((s) => (s === OPEN_PAGE ? KEYBOARD_OPEN_PAGE : s)).filter((s) => !NVDA_STEP.test(s)),
    }));
  const refs = new Set(issues.flatMap((i) => i.transcriptRefs));
  // Steps failed only on speech have no issue left to explain them.
  const transcript = result.transcript.map((s) => (s.result === "fail" && !refs.has(s.index) ? { ...s, result: "info" as const } : s));
  return { ...result, issues, transcript };
}

/** Checks options and creates outDir without starting a browser; runAudit calls it first. Returns the checks in run order. */
export async function validateAuditOptions(opts: AuditOptions): Promise<CheckId[]> {
  let url: URL | undefined;
  try {
    url = new URL(opts.url);
  } catch {
    url = undefined;
  }
  if (url === undefined || !["http:", "https:", "file:"].includes(url.protocol)) {
    throw new Error("runAudit: url must be an absolute http:, https: or file: URL.");
  }
  // Throws for Storybook docs pages.
  resolveStorybookUrl(opts.url);
  if (typeof opts.outDir !== "string" || !path.isAbsolute(opts.outDir)) throw new Error("runAudit: outDir must be an absolute path.");
  if (opts.storageState !== undefined && opts.storageStatePath !== undefined) {
    throw new Error("runAudit: use storageState or storageStatePath, not both.");
  }
  if (opts.historyDir !== undefined && (typeof opts.historyDir !== "string" || !path.isAbsolute(opts.historyDir))) {
    throw new Error("runAudit: historyDir must be an absolute path.");
  }
  if (opts.keyboardOnly !== undefined && typeof opts.keyboardOnly !== "boolean") {
    throw new Error("runAudit: keyboardOnly must be true or false.");
  }
  const keyboardOnly = opts.keyboardOnly === true;
  if (opts.lite !== undefined && typeof opts.lite !== "boolean") throw new Error("runAudit: lite must be true or false.");
  const lite = opts.lite === true;
  if (lite && keyboardOnly) throw new Error("runAudit: a lite scan needs NVDA, so it cannot be keyboard-only.");
  if (lite && opts.checks !== undefined) throw new Error("runAudit: use lite or checks, not both.");
  const requested = opts.checks ?? (keyboardOnly ? KEYBOARD_DEFAULT_CHECKS : lite ? LITE_CHECKS : RUN_ORDER);
  if (requested.length === 0) throw new Error("runAudit: checks must not be empty.");
  const seen = new Set<CheckId>();
  for (const id of requested) {
    if (!(CHECK_IDS as readonly unknown[]).includes(id)) throw new Error(`runAudit: unknown check "${String(id)}".`);
    if (seen.has(id)) throw new Error(`runAudit: check ${id} is listed more than once.`);
    seen.add(id);
  }
  const needNvda = [...seen].filter((id) => !KEYBOARD_CHECKS.has(id));
  if (keyboardOnly && needNvda.length > 0) {
    throw new Error(`runAudit: ${needNvda.join(", ")} need${needNvda.length === 1 ? "s" : ""} NVDA and cannot run in a keyboard-only test.`);
  }
  if (seen.has("tabOrder")) validateTabOrderOptions(opts.tabOrder);
  if (seen.has("axe")) validateAxeOptions(opts.axe);
  if (seen.has("links")) validateLinksOptions(opts.links);
  if (opts.submitForms !== undefined && typeof opts.submitForms !== "boolean") {
    throw new Error("runAudit: submitForms must be true or false.");
  }
  if (opts.component !== undefined && typeof opts.component !== "boolean") {
    throw new Error("runAudit: component must be true or false.");
  }
  const triggers: unknown = opts.dialogTriggers;
  if (
    triggers !== undefined &&
    (!Array.isArray(triggers) ||
      triggers.length > MAX_DIALOG_TRIGGERS ||
      !triggers.every((t) => typeof t === "string" && t.trim() !== "" && t.length <= MAX_SELECTOR))
  ) {
    throw new Error(
      `runAudit: dialogTriggers must be a list of at most ${MAX_DIALOG_TRIGGERS} non-empty CSS selectors of up to ${MAX_SELECTOR} characters.`,
    );
  }
  // Fail on an unwritable outDir before the browser and screen reader start.
  try {
    await mkdir(opts.outDir, { recursive: true });
  } catch (error) {
    // eslint-disable-next-line preserve-caught-error -- the cause's message would echo the local path.
    throw new Error(`runAudit: outDir could not be created${errorCode(error)}.`);
  }
  return RUN_ORDER.filter((id) => seen.has(id));
}

export async function runAudit(opts: AuditOptions, driver: ScreenReaderDriver): Promise<AuditResult> {
  const checks = await validateAuditOptions(opts);
  const keyboardOnly = opts.keyboardOnly === true;
  if (keyboardOnly !== isKeyboardOnly(driver)) {
    throw new Error(keyboardOnly ? "runAudit: keyboard-only runs need a KeyboardDriver." : "runAudit: a KeyboardDriver needs keyboardOnly.");
  }
  const { outDir, historyDir } = opts;
  const notes: string[] = keyboardOnly ? [KEYBOARD_NOTE] : [];
  const storybook = resolveStorybookUrl(opts.url);
  const component = opts.component ?? storybook !== null;
  if (storybook !== null) {
    notes.push(`Storybook story "${storybook.storyId}": tested its iframe page ${component ? "in component mode" : "as a full page"}.`);
  }
  const emit: NonNullable<AuditOptions["onProgress"]> = (event) => {
    try {
      const out = opts.onProgress?.(event) as unknown;
      // An async callback's rejection must not become an unhandled rejection.
      if (out instanceof Promise) out.catch(() => undefined);
    } catch {
      // Progress reporting never affects the audit.
    }
  };

  let completed: { meta: Session["meta"]; results: CheckResult[] } | undefined;
  const pending = withSession(
    {
      url: storybook?.url ?? opts.url,
      driver,
      ...(opts.scope !== undefined && { scope: opts.scope }),
      ...(opts.storageStatePath !== undefined && { storageStatePath: opts.storageStatePath }),
      ...(opts.storageState !== undefined && { storageState: opts.storageState }),
      ...(opts.headless !== undefined && { headless: opts.headless }),
    },
    async (session) => {
      const results: CheckResult[] = [];
      for (const checkId of checks) {
        emit({ checkId, phase: "start" });
        let result: CheckResult;
        try {
          result = await RUNNERS[checkId](session, opts);
        } catch (error) {
          result = { checkId, status: "errored", error: firstLine(error) || `${checkId} check failed.`, transcript: [], issues: [] };
        }
        result = redactResult(result);
        if (keyboardOnly) result = forKeyboardOnly(result);
        if (component) result = withoutPageLevelRules(result);
        results.push(result);
        emit({ checkId, phase: "done", status: result.status });
      }

      if (opts.screenshots !== false) {
        try {
          const shot = await captureScreenshots(session.page, results.flatMap((r) => r.issues), { outDir });
          notes.push(...shot.notes);
          const key = (i: Issue) => `${i.checkId}\u0000${i.fingerprint}`;
          const paths = new Map<string, string>();
          for (const i of shot.issues) if (i.screenshotPath !== undefined) paths.set(key(i), i.screenshotPath);
          for (const [n, r] of results.entries()) {
            results[n] = {
              ...r,
              issues: r.issues.map((i) => {
                const screenshotPath = paths.get(key(i));
                return screenshotPath === undefined ? i : { ...i, screenshotPath };
              }),
            };
          }
        } catch (error) {
          notes.push(`Screenshots could not be captured: ${firstLine(error) || "unknown error"}`);
        }
      }
      const out = { meta: session.meta, results };
      completed = out;
      return out;
    },
  );
  try {
    completed = await pending;
  } catch (error) {
    // withSession rethrows cleanup failures after a successful callback; keep the finished run.
    if (completed === undefined) throw error;
    notes.push(SHUTDOWN_NOTE);
  }
  const { meta, results } = completed;

  const tester = opts.tester;
  const authProfile = opts.authProfile ?? meta.authProfile;
  const query = storybook === null ? queryHash(opts.url) : undefined;
  const runMeta: RunMeta = {
    toolVersion: TOOL_VERSION,
    url: meta.url,
    ...(meta.scope !== undefined && { scope: meta.scope }),
    ...(storybook !== null && { storyId: storybook.storyId }),
    ...(storybook?.variant !== undefined && {
      storyVariant: createHash("sha256").update(storybook.variant).digest("hex").slice(0, 12),
    }),
    ...(query !== undefined && { queryHash: query }),
    ...(component && { component: true }),
    ...(keyboardOnly && { keyboardOnly: true }),
    ...(opts.lite === true && { lite: true }),
    checks,
    screenReader: meta.screenReader,
    browser: meta.browser,
    startedAt: meta.startedAt,
    finishedAt: new Date().toISOString(),
    ...(tester !== undefined && { tester }),
    ...(authProfile !== undefined && { authProfile }),
  };
  const run: RunResult = { schemaVersion: RUN_SCHEMA_VERSION, meta: runMeta, results };

  let diff: RunDiff | undefined;
  let historyPath: string | undefined;
  if (historyDir !== undefined) {
    let previous: RunResult | undefined;
    try {
      previous = await loadPreviousRun(historyDir, runMeta);
    } catch (error) {
      notes.push(`Previous run could not be loaded from the history directory${errorCode(error)}.`);
    }
    diff = diffRuns(run, previous);
    try {
      historyPath = await saveRun(historyDir, run);
    } catch (error) {
      notes.push(`This run could not be saved to the history directory${errorCode(error)}.`);
    }
  }

  const model = buildReportModel(run, diff);
  // buildReportModel stays pure; audit notes (screenshots, history) are appended here so the report shows them.
  model.notes.push(...notes);
  const reportPath = await writeReport(model, outDir);

  return {
    run,
    reportPath,
    ...(historyPath !== undefined && { historyPath }),
    ...(diff !== undefined && { diff }),
    notes,
  };
}
