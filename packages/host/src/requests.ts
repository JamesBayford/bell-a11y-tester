import path from "node:path";
import {
  CHECK_IDS,
  resolveStorybookUrl,
  runFolderName,
  type AuditOptions,
  type BrowserStorageState,
  type CheckId,
} from "@bell-a11y/core";

export interface RunRequest {
  type: "run";
  id: string;
  url: string;
  scope?: string;
  checks?: CheckId[];
  submitForms?: boolean;
  keyboardOnly?: boolean;
  lite?: boolean;
  mode?: "auto" | "component" | "page";
  tester?: string;
  auth?: BrowserStorageState;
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

const MAX_COOKIES = 300;
const MAX_LOCAL_STORAGE_ITEMS = 500;
const SAME_SITE = new Set(["Strict", "Lax", "None"]);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;

// Error messages never include cookie or storage values.
function parseAuth(value: unknown, pageUrl: URL): BrowserStorageState {
  const bad = (what: string) => new RequestError(`"auth" is invalid: ${what}.`);
  if (pageUrl.protocol !== "http:" && pageUrl.protocol !== "https:") throw bad("logins can only be used on http and https pages");
  if (!isObject(value) || !Array.isArray(value.cookies) || !Array.isArray(value.origins)) throw bad('expected "cookies" and "origins" lists');
  if (value.cookies.length > MAX_COOKIES) throw bad(`more than ${MAX_COOKIES} cookies`);
  const host = pageUrl.hostname.toLowerCase();
  const cookies = value.cookies.map((c: unknown) => {
    if (
      !isObject(c) ||
      !isText(c.name, 4096) ||
      CONTROL.test(c.name) ||
      !isText(c.value, 16_384) ||
      !isText(c.domain, 253) ||
      !isText(c.path, 2048) ||
      !c.path.startsWith("/") ||
      typeof c.expires !== "number" ||
      !Number.isFinite(c.expires) ||
      typeof c.httpOnly !== "boolean" ||
      typeof c.secure !== "boolean" ||
      typeof c.sameSite !== "string" ||
      !SAME_SITE.has(c.sameSite)
    ) {
      throw bad("a cookie has missing or wrong fields");
    }
    const domain = c.domain.toLowerCase().replace(/^\./, "");
    if (domain === "" || (host !== domain && !host.endsWith(`.${domain}`))) throw bad("a cookie belongs to a different site");
    return {
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      expires: c.expires,
      httpOnly: c.httpOnly,
      secure: c.secure,
      sameSite: c.sameSite as "Strict" | "Lax" | "None",
    };
  });
  if (value.origins.length > 1) throw bad("local storage for more than one origin");
  const origins = value.origins.map((o: unknown) => {
    if (!isObject(o) || o.origin !== pageUrl.origin || !Array.isArray(o.localStorage)) throw bad("local storage must belong to the tested page");
    if (o.localStorage.length > MAX_LOCAL_STORAGE_ITEMS) throw bad(`more than ${MAX_LOCAL_STORAGE_ITEMS} local storage items`);
    const localStorage = o.localStorage.map((item: unknown) => {
      if (!isObject(item) || !isText(item.name, 1024) || !isText(item.value, 512 * 1024)) throw bad("a local storage item has wrong fields");
      return { name: item.name, value: item.value };
    });
    return { origin: pageUrl.origin, localStorage };
  });
  return { cookies, origins };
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
  let pageUrl: URL;
  try {
    pageUrl = new URL(url);
    protocol = pageUrl.protocol;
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
  if (o.keyboardOnly !== undefined) {
    if (typeof o.keyboardOnly !== "boolean") throw new RequestError('"keyboardOnly" must be true or false.');
    req.keyboardOnly = o.keyboardOnly;
  }
  if (o.lite !== undefined) {
    if (typeof o.lite !== "boolean") throw new RequestError('"lite" must be true or false.');
    req.lite = o.lite;
  }
  if (o.mode !== undefined) {
    if (typeof o.mode !== "string" || !MODES.has(o.mode)) throw new RequestError('"mode" must be "auto", "component" or "page".');
    req.mode = o.mode as RunRequest["mode"];
  }
  if (o.auth !== undefined) req.auth = parseAuth(o.auth, pageUrl);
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
  if (req.keyboardOnly === true) opts.keyboardOnly = true;
  if (req.lite === true) opts.lite = true;
  if (req.mode === "component") opts.component = true;
  if (req.mode === "page") opts.component = false;
  if (req.auth !== undefined) {
    opts.storageState = req.auth;
    opts.authProfile = "Login copied from Chrome for this run";
  }
  return opts;
}
