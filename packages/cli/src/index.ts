#!/usr/bin/env node
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, type ParseArgsConfig } from "node:util";
import {
  KeyboardDriver,
  NvdaDriver,
  TOOL_VERSION,
  emergencyStop,
  redactUrl,
  resolveStorybookUrl,
  runAudit,
  runFolderName,
  validateAuditOptions,
  type AuditOptions,
  type AuditResult,
  type CheckId,
  type ScreenReaderDriver,
} from "@bell-a11y/core";

export interface CliDeps {
  runAudit: (opts: AuditOptions, driver: ScreenReaderDriver) => Promise<AuditResult>;
  validate: (opts: AuditOptions) => Promise<unknown>;
  createDriver: () => ScreenReaderDriver;
  cwd: string;
  platform: NodeJS.Platform;
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  now: () => Date;
  openReport: (reportPath: string) => void;
}

const REPORTS_DIR = "reports";

// explorer.exe opens the file with the default browser; no shell, so the path is never interpreted.
function openWithDefaultApp(reportPath: string): void {
  const child = spawn("explorer.exe", [reportPath], { detached: true, stdio: "ignore" });
  child.on("error", () => undefined);
  child.unref();
}

export const USAGE = `Usage: bell-a11y --url <url> [options]

Runs screen reader (NVDA) and automated accessibility checks on one page and writes an HTML report.

Options:
  --url <url>             Page to test (http:, https: or file:). Required.
  --scope <selector>      CSS selector of the single region to test.
  --storage-state <file>  Playwright storageState JSON for a signed-in session.
  --checks <ids>          Comma-separated check ids (default: all available):
                          headings, landmarks, forms, quickNav, widgets, axe, tabOrder, links.
  --out <dir>             Report directory (default: ./${REPORTS_DIR}/<date-time>_<story or page>).
  --history <dir>         Compare with the previous run in <dir> and save this run there
                          (default: ./${REPORTS_DIR}/history when --out is not given; otherwise off).
  --no-open               Do not open the report in the browser when the run finishes.
  --tester <name>         Tester name shown in the report.
  --auth-profile <name>   Auth profile label (default: storage-state file name).
  --no-screenshots        Do not capture issue screenshots.
  --max-stops <n>         Tab order check stop limit (positive integer).
  --submit-forms          Press each form's submit button to test error handling.
                          Requests other than GET are blocked, but use only on test environments.
  --component             Test an isolated component: skip page-level rules (no h1, no main
                          landmark, bypass blocks…). On by default for Storybook story URLs.
  --page                  Treat a Storybook story as a full page.
  --dialog-trigger <css>  A control that opens a dialog but has no aria-haspopup/aria-controls
                          (repeatable, max 5).
  --keyboard-only         Test keyboard use only, without NVDA: Tab order, focus traps and focus
                          visibility, including inside menus, panels and dialogs the tool opens.
                          Checks default to widgets and tabOrder; axe and links can be added.
  --lite                  Quick check with NVDA: headings, axe and tabOrder only.
                          Not with --checks or --keyboard-only.
  -h, --help              Show this help.
  --version               Show the version.

Windows only. The browser window is always visible because NVDA has to read it.

Ctrl+C (or Ctrl+Break) once asks to stop, but checks cannot be cancelled yet: the audit runs to
the end, then shuts NVDA and the browser down. Pressing it twice forces exit (130) and may leave
NVDA running. Closing the terminal stops NVDA and the browser at once (exit 129).

Exit codes:
  0  completed with no "fail" issues and no errored checks
  1  "fail" issues found, or a check errored
  2  usage or validation error (including an --out directory that cannot be created)
  3  unexpected runtime failure`;

const OPTIONS = {
  url: { type: "string" },
  scope: { type: "string" },
  "storage-state": { type: "string" },
  checks: { type: "string" },
  out: { type: "string" },
  history: { type: "string" },
  tester: { type: "string" },
  "auth-profile": { type: "string" },
  "no-screenshots": { type: "boolean" },
  "max-stops": { type: "string" },
  "submit-forms": { type: "boolean" },
  component: { type: "boolean" },
  page: { type: "boolean" },
  "dialog-trigger": { type: "string", multiple: true },
  "keyboard-only": { type: "boolean" },
  lite: { type: "boolean" },
  "no-open": { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean" },
} as const satisfies ParseArgsConfig["options"];

const parseCli = (argv: string[]) => parseArgs({ args: argv, options: OPTIONS, strict: true, allowPositionals: false });
type CliValues = ReturnType<typeof parseCli>["values"];

class UsageError extends Error {}

const URL_IN_TEXT = /\b(?:https?|file):\/\/[^\s"'<>]+/gi;

// First line only, no stack; URLs lose query, fragment and credentials.
function errorLine(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  const line = (message.split(/\r?\n/)[0] ?? "").trim().replace(URL_IN_TEXT, (url) => redactUrl(url));
  if (line === "") return "Unexpected error.";
  return line.length > 300 ? `${line.slice(0, 299)}…` : line;
}

function parseInteger(flag: string, value: string): number {
  if (!/^\d+$/.test(value)) throw new UsageError(`${flag} must be a whole number (got "${value}").`);
  return Number(value);
}

function parseChecks(value: string): CheckId[] {
  const ids = value.split(",").map((id) => id.trim());
  if (ids.some((id) => id === "")) throw new UsageError("--checks must not contain empty items.");
  // Ids are validated by runAudit.
  return ids as CheckId[];
}

function toAuditOptions(v: CliValues, cwd: string, now: Date): AuditOptions {
  for (const [name, value] of Object.entries(v)) {
    if (value === "" || (Array.isArray(value) && value.includes(""))) throw new UsageError(`--${name} must not be empty.`);
  }
  if (v.url === undefined) throw new UsageError("--url is required.");
  if (v.component === true && v.page === true) throw new UsageError("--component and --page cannot be used together.");
  const storyId = resolveStorybookUrl(v.url)?.storyId;
  const outDir =
    v.out !== undefined ? path.resolve(cwd, v.out) : path.resolve(cwd, REPORTS_DIR, runFolderName(v.url, storyId, now));
  const opts: AuditOptions = { url: v.url, outDir };
  if (v.scope !== undefined) opts.scope = v.scope;
  if (v["storage-state"] !== undefined) opts.storageStatePath = path.resolve(cwd, v["storage-state"]);
  if (v.history !== undefined) opts.historyDir = path.resolve(cwd, v.history);
  else if (v.out === undefined) opts.historyDir = path.resolve(cwd, REPORTS_DIR, "history");
  if (v.tester !== undefined) opts.tester = v.tester;
  if (v["auth-profile"] !== undefined) opts.authProfile = v["auth-profile"];
  if (v.checks !== undefined) opts.checks = parseChecks(v.checks);
  if (v["no-screenshots"] === true) opts.screenshots = false;
  if (v["max-stops"] !== undefined) opts.tabOrder = { maxStops: parseInteger("--max-stops", v["max-stops"]) };
  if (v["submit-forms"] === true) opts.submitForms = true;
  if (v.component === true) opts.component = true;
  if (v.page === true) opts.component = false;
  if (v["dialog-trigger"] !== undefined) opts.dialogTriggers = v["dialog-trigger"];
  if (v["keyboard-only"] === true) opts.keyboardOnly = true;
  if (v.lite === true) opts.lite = true;
  return opts;
}

function defaultDeps(): CliDeps {
  return {
    runAudit,
    validate: validateAuditOptions,
    createDriver: () => new NvdaDriver(),
    cwd: process.cwd(),
    platform: process.platform,
    stdout: (s) => process.stdout.write(`${s}\n`),
    stderr: (s) => process.stderr.write(`${s}\n`),
    now: () => new Date(),
    openReport: openWithDefaultApp,
  };
}

export async function main(argv: string[], deps: Partial<CliDeps> = {}): Promise<number> {
  const d: CliDeps = { ...defaultDeps(), ...deps };
  const usageError = (error: unknown) => {
    d.stderr(`Error: ${errorLine(error)}`);
    d.stderr('Run "bell-a11y --help" for usage.');
    return 2;
  };

  let values: CliValues;
  try {
    values = parseCli(argv).values;
  } catch (error) {
    return usageError(error);
  }
  if (values.help === true) {
    d.stdout(USAGE);
    return 0;
  }
  if (values.version === true) {
    d.stdout(`bell-a11y ${TOOL_VERSION}`);
    return 0;
  }
  let opts: AuditOptions;
  let storybook: ReturnType<typeof resolveStorybookUrl>;
  try {
    opts = toAuditOptions(values, d.cwd, d.now());
    storybook = resolveStorybookUrl(opts.url);
  } catch (error) {
    return usageError(error);
  }
  if (d.platform !== "win32" && opts.keyboardOnly !== true) {
    d.stderr("Error: bell-a11y only runs on Windows because it drives NVDA.");
    return 2;
  }

  try {
    await d.validate(opts);
  } catch (error) {
    return usageError(error);
  }

  let driver: ScreenReaderDriver;
  try {
    driver = opts.keyboardOnly === true ? new KeyboardDriver() : d.createDriver();
  } catch (error) {
    d.stderr(`Error: ${errorLine(error)}`);
    return 3;
  }

  let result: AuditResult;
  if (storybook !== null) {
    d.stderr(
      opts.component === false
        ? "Storybook story detected: testing the story's iframe page as a full page."
        : "Storybook story detected: testing the story's iframe page in component mode.",
    );
  }
  try {
    const secondsSince = (from: number) => Math.round((d.now().getTime() - from) / 1000);
    const runStart = d.now().getTime();
    let checkStart: number | undefined;
    result = await d.runAudit(
      {
        ...opts,
        onProgress: (event) => {
          if (event.phase === "start") {
            if (checkStart === undefined) d.stderr(`Browser and screen reader ready (${secondsSince(runStart)} s)`);
            checkStart = d.now().getTime();
            d.stderr(`Running ${event.checkId}…`);
          } else {
            d.stderr(`${event.checkId}: ${event.status ?? "done"} (${secondsSince(checkStart ?? runStart)} s)`);
          }
        },
      },
      driver,
    );
  } catch (error) {
    d.stderr(`Error: ${errorLine(error)}`);
    return 3;
  }

  d.stdout(`Report: ${result.reportPath}`);
  if (result.historyPath !== undefined) d.stdout(`History: ${result.historyPath}`);
  for (const note of result.notes) d.stdout(`Note: ${note}`);
  if (values["no-open"] !== true) {
    try {
      d.openReport(result.reportPath);
    } catch {
      d.stderr("Could not open the report automatically; open the path above in a browser.");
    }
  }
  const results = result.run.results;
  const errored = results.some((r) => r.status === "errored");
  const failed = results.some((r) => r.issues.some((i) => i.outcome === "fail"));
  return errored || failed ? 1 : 0;
}

const STOP_MESSAGE = "Finishing the audit, then shutting down… (press Ctrl+C again to force)";

/** Ctrl+C / Ctrl+Break: first asks to stop, second forces exit 130. SIGHUP (terminal closed): runs onHangup once, then exit 129. Returns a remover. */
export function installStopHandlers(
  proc: Pick<NodeJS.EventEmitter, "on" | "off">,
  stderr: (s: string) => void,
  exit: (code: number) => void,
  onHangup: () => Promise<void>,
): () => void {
  let stopping = false;
  let hungUp = false;
  const onPress = () => {
    if (stopping) {
      exit(130);
      return;
    }
    stopping = true;
    stderr(STOP_MESSAGE);
  };
  // No message: the terminal is gone, so writing to it may fail. Windows kills Node a few seconds later.
  const onHup = () => {
    if (hungUp) return;
    hungUp = true;
    stopping = true;
    const done = () => exit(129);
    onHangup().then(done, done);
  };
  proc.on("SIGINT", onPress);
  proc.on("SIGBREAK", onPress);
  proc.on("SIGHUP", onHup);
  return () => {
    proc.off("SIGINT", onPress);
    proc.off("SIGBREAK", onPress);
    proc.off("SIGHUP", onHup);
  };
}

// realpath so npm's bin symlinks/shims still match this module
const isEntry = (() => {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();
if (isEntry) {
  const removeStopHandlers = installStopHandlers(
    process,
    (s) => process.stderr.write(`${s}\n`),
    (code) => process.exit(code),
    emergencyStop,
  );
  try {
    process.exitCode = await main(process.argv.slice(2));
  } finally {
    removeStopHandlers();
  }
}
