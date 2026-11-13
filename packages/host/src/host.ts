import { pathToFileURL } from "node:url";
import {
  KeyboardDriver,
  TOOL_VERSION,
  redactText,
  resolveStorybookUrl,
  type AuditOptions,
  type AuditResult,
  type ScreenReaderDriver,
} from "@bell-a11y/core";
import { parseRequest, RequestError, toAuditOptions, type RunRequest } from "./requests.js";

export interface HostDeps {
  runAudit: (opts: AuditOptions, driver: ScreenReaderDriver) => Promise<AuditResult>;
  validate: (opts: AuditOptions) => Promise<unknown>;
  createDriver: () => ScreenReaderDriver;
  send: (message: unknown) => void;
  log: (line: string) => void;
  reportsDir: string;
  now: () => Date;
}

export interface Summary {
  fail: number;
  advisory: number;
  needsReview: number;
  erroredChecks: number;
}

// First line only, URLs redacted, capped: error text goes back to the extension UI.
export function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  const line = redactText((message.split(/\r?\n/)[0] ?? "").trim());
  if (line === "") return "Unexpected error.";
  return line.length > 300 ? `${line.slice(0, 299)}…` : line;
}

function summarize(result: AuditResult): Summary {
  const issues = result.run.results.flatMap((r) => r.issues);
  return {
    fail: issues.filter((i) => i.outcome === "fail").length,
    advisory: issues.filter((i) => i.outcome === "advisory").length,
    needsReview: issues.filter((i) => i.outcome === "needs-review").length,
    erroredChecks: result.run.results.filter((r) => r.status === "errored").length,
  };
}

/** One run at a time; returns a promise per message so tests can await the run. */
export function createHost(deps: HostDeps): { handle: (message: unknown) => Promise<void>; busy: () => boolean } {
  let running = false;

  async function run(req: RunRequest): Promise<void> {
    const { id } = req;
    let opts: AuditOptions;
    try {
      resolveStorybookUrl(req.url);
      opts = toAuditOptions(req, deps.reportsDir, deps.now());
      await deps.validate(opts);
    } catch (error) {
      deps.send({ type: "error", id, message: errorText(error) });
      return;
    }
    deps.send({ type: "accepted", id });
    let result: AuditResult;
    try {
      result = await deps.runAudit(
        {
          ...opts,
          onProgress: (event) => deps.send({ type: "progress", id, checkId: event.checkId, phase: event.phase, status: event.status }),
        },
        opts.keyboardOnly === true ? new KeyboardDriver() : deps.createDriver(),
      );
    } catch (error) {
      deps.log(`run ${id} failed: ${errorText(error)}`);
      deps.send({ type: "error", id, message: errorText(error) });
      return;
    }
    deps.send({
      type: "done",
      id,
      reportPath: result.reportPath,
      reportUrl: pathToFileURL(result.reportPath).href,
      ...(result.historyPath !== undefined && { historyPath: result.historyPath }),
      notes: result.notes.map(redactText),
      summary: summarize(result),
    });
  }

  async function handle(message: unknown): Promise<void> {
    let req;
    try {
      req = parseRequest(message);
    } catch (error) {
      deps.send({ type: "error", message: error instanceof RequestError ? error.message : "Invalid request." });
      return;
    }
    if (req.type === "ping") {
      deps.send({ type: "pong", version: TOOL_VERSION, busy: running });
      return;
    }
    if (running) {
      deps.send({ type: "error", id: req.id, message: "A test is already running. Wait for it to finish." });
      return;
    }
    running = true;
    try {
      await run(req);
    } finally {
      running = false;
    }
  }

  return { handle, busy: () => running };
}
