import path from "node:path";
import { CHECK_IDS, resolveStorybookUrl, runFolderName, type AuditOptions, type CheckId } from "@bell-a11y/core";

export interface RunRequest {
  type: "run";
  id: string;
  url: string;
  scope?: string;
  checks?: CheckId[];
  submitForms?: boolean;
  mode?: "auto" | "component" | "page";
  tester?: string;
}

export type HostRequest = { type: "ping" } | RunRequest;

export class RequestError extends Error {}

const MODES = new Set(["auto", "component", "page"]);
const ID = /^[A-Za-z0-9_-]{1,64}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

function optionalString(o: Record<string, unknown>, key: string, max: number): string | undefined {
  const v = o[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string" || v.trim() === "" || v.length > max || CONTROL.test(v)) {
    throw new RequestError(`"${key}" must be a non-empty string of at most ${max} characters.`);
  }
  return v.trim();
}

export function parseRequest(message: unknown): HostRequest {
  if (typeof message !== "object" || message === null || Array.isArray(message)) throw new RequestError("Request must be an object.");
  const o = message as Record<string, unknown>;
  if (o.type === "ping") return { type: "ping" };
  if (o.type !== "run") throw new RequestError('Unknown request type.');

  if (typeof o.id !== "string" || !ID.test(o.id)) throw new RequestError('"id" must be 1-64 letters, digits, "-" or "_".');
  const url = optionalString(o, "url", 4096);
  if (url === undefined) throw new RequestError('"url" is required.');
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    throw new RequestError('"url" is not a valid URL.');
  }
  if (!["http:", "https:", "file:"].includes(protocol)) throw new RequestError("Only http, https and file pages can be tested.");

  const req: RunRequest = { type: "run", id: o.id, url };
  const scope = optionalString(o, "scope", 1000);
  if (scope !== undefined) req.scope = scope;
  const tester = optionalString(o, "tester", 100);
  if (tester !== undefined) req.tester = tester;

  if (o.checks !== undefined) {
    const known = new Set<string>(CHECK_IDS);
    if (!Array.isArray(o.checks) || o.checks.length === 0 || o.checks.some((c) => typeof c !== "string" || !known.has(c))) {
      throw new RequestError(`"checks" must be a non-empty list of: ${CHECK_IDS.join(", ")}.`);
    }
    req.checks = [...new Set(o.checks as CheckId[])];
  }
  if (o.submitForms !== undefined) {
    if (typeof o.submitForms !== "boolean") throw new RequestError('"submitForms" must be true or false.');
    req.submitForms = o.submitForms;
  }
  if (o.mode !== undefined) {
    if (typeof o.mode !== "string" || !MODES.has(o.mode)) throw new RequestError('"mode" must be "auto", "component" or "page".');
    req.mode = o.mode as RunRequest["mode"];
  }
  return req;
}

/** Same layout as the CLI default: <reportsDir>/<date-time>_<story or page>, history in <reportsDir>/history. */
export function toAuditOptions(req: RunRequest, reportsDir: string, now: Date): AuditOptions {
  const storyId = resolveStorybookUrl(req.url)?.storyId;
  const opts: AuditOptions = {
    url: req.url,
    outDir: path.join(reportsDir, runFolderName(req.url, storyId, now)),
    historyDir: path.join(reportsDir, "history"),
  };
  if (req.scope !== undefined) opts.scope = req.scope;
  if (req.tester !== undefined) opts.tester = req.tester;
  if (req.checks !== undefined) opts.checks = req.checks;
  if (req.submitForms === true) opts.submitForms = true;
  if (req.mode === "component") opts.component = true;
  if (req.mode === "page") opts.component = false;
  return opts;
}
