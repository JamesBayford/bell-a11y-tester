import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { CHECK_IDS, RUN_SCHEMA_VERSION, type RunMeta, type RunResult } from "../types.js";
import { historyKey } from "./historyKey.js";

// The history dir must stay on the tester's machine: saved runs may contain page content.

export interface SaveRunOptions {
  maxRunsPerKey?: number;
}

const DEFAULT_MAX_RUNS_PER_KEY = 20;
const RUN_FILE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/;

function requireAbsolute(dir: string): void {
  if (!isAbsolute(dir)) throw new Error("History directory must be an absolute path.");
}

function parseStartedAt(startedAt: string): number {
  const time = Date.parse(startedAt);
  if (Number.isNaN(time)) throw new Error("Run startedAt is not a valid date.");
  const year = new Date(time).getUTCFullYear();
  if (year < 0 || year > 9999) throw new Error("Run startedAt year must be between 0000 and 9999.");
  return time;
}

function fileTimestamp(startedAt: string): string {
  return new Date(parseStartedAt(startedAt)).toISOString().replace(/[:.]/g, "-");
}

async function listRunFiles(keyDir: string): Promise<string[] | undefined> {
  try {
    return (await readdir(keyDir)).filter((name) => RUN_FILE.test(name)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function saveRun(dir: string, run: RunResult, options: SaveRunOptions = {}): Promise<string> {
  requireAbsolute(dir);
  const max = options.maxRunsPerKey ?? DEFAULT_MAX_RUNS_PER_KEY;
  if (!Number.isInteger(max) || max < 1) throw new Error("maxRunsPerKey must be a positive integer.");
  const keyDir = join(dir, historyKey(run.meta));
  const file = join(keyDir, `${fileTimestamp(run.meta.startedAt)}.json`);
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await mkdir(keyDir, { recursive: true });
  try {
    await writeFile(tmp, JSON.stringify(run, null, 2), "utf8");
    await rename(tmp, file);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
  const files = (await listRunFiles(keyDir)) ?? [];
  for (const old of files.slice(0, Math.max(0, files.length - max))) {
    await unlink(join(keyDir, old)).catch(() => undefined);
  }
  return file;
}

const STATUSES: readonly unknown[] = ["completed", "errored", "skipped"];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isComparableIssue(value: unknown): boolean {
  return (
    isObject(value) &&
    typeof value.fingerprint === "string" &&
    typeof value.ruleId === "string" &&
    typeof value.checkId === "string"
  );
}

function isComparableResult(value: unknown): boolean {
  if (!isObject(value)) return false;
  if (!(CHECK_IDS as readonly unknown[]).includes(value.checkId) || !STATUSES.includes(value.status)) return false;
  return Array.isArray(value.issues) && value.issues.every(isComparableIssue);
}

function isComparableRun(value: unknown, key: string): value is RunResult {
  if (!isObject(value)) return false;
  const run = value as Partial<RunResult>;
  if (run.schemaVersion !== RUN_SCHEMA_VERSION || !Array.isArray(run.results)) return false;
  if (!run.results.every(isComparableResult)) return false;
  const meta = run.meta as Partial<RunMeta> | undefined;
  if (typeof meta !== "object" || meta === null) return false;
  if (typeof meta.url !== "string" || typeof meta.startedAt !== "string") return false;
  if (meta.scope !== undefined && typeof meta.scope !== "string") return false;
  if (meta.storyId !== undefined && typeof meta.storyId !== "string") return false;
  if (meta.storyVariant !== undefined && typeof meta.storyVariant !== "string") return false;
  if (meta.queryHash !== undefined && typeof meta.queryHash !== "string") return false;
  if (meta.component !== undefined && typeof meta.component !== "boolean") return false;
  if (meta.keyboardOnly !== undefined && typeof meta.keyboardOnly !== "boolean") return false;
  if (meta.lite !== undefined && typeof meta.lite !== "boolean") return false;
  const { url, scope, storyId, storyVariant, queryHash, component, keyboardOnly, lite } = meta;
  return historyKey({ url, scope, storyId, storyVariant, queryHash, component, keyboardOnly, lite }) === key;
}

export async function loadPreviousRun(
  dir: string,
  meta: Pick<
    RunMeta,
    "url" | "scope" | "storyId" | "storyVariant" | "queryHash" | "component" | "keyboardOnly" | "lite" | "startedAt"
  >,
): Promise<RunResult | undefined> {
  requireAbsolute(dir);
  const before = parseStartedAt(meta.startedAt);
  const key = historyKey(meta);
  const keyDir = join(dir, key);
  const files = await listRunFiles(keyDir);
  if (files === undefined) return undefined;
  let latest: { run: RunResult; time: number } | undefined;
  for (const name of files) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(join(keyDir, name), "utf8"));
    } catch {
      continue;
    }
    if (!isComparableRun(parsed, key)) continue;
    const time = Date.parse(parsed.meta.startedAt);
    if (Number.isNaN(time) || time >= before) continue;
    if (latest === undefined || time > latest.time) latest = { run: parsed, time };
  }
  return latest?.run;
}
