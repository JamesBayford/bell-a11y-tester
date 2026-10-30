import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach } from "vitest";
import {
  FOCUS_CALL_BOUND_MS,
  NvdaDriver,
  WAIT_FOR_FOCUS_CALL_BOUND_MS,
  type NvdaDriverOptions,
} from "../drivers/NvdaDriver.js";
import { nvdaExecutablePath } from "../nvda/loopbackRelay.js";

const execFileAsync = promisify(execFile);

const RELAY_PORT = 6837;
// Relay join timeout (30s) plus NVDA process launch.
const NVDA_START_BUDGET_MS = 40_000;
const STOP_BUDGET_MS = 20_000;
const QUIT_BUDGET_MS = 10_000;
const PORT_FREE_BUDGET_MS = 10_000;
const POLL_MS = 250;

export interface NvdaProcess {
  pid: number;
  parentPid: number;
}

/** Test timeout that outlasts every driver bound, so the driver's diagnostic error surfaces first. Includes stop() because withSession stops in-test. */
export function nvdaTestTimeout({
  focusCalls = 1,
  waitForFocusCalls = 0,
  workMs,
}: {
  focusCalls?: number;
  waitForFocusCalls?: number;
  workMs: number;
}): number {
  return (
    NVDA_START_BUDGET_MS +
    focusCalls * FOCUS_CALL_BOUND_MS +
    waitForFocusCalls * WAIT_FOR_FOCUS_CALL_BOUND_MS +
    STOP_BUDGET_MS +
    workMs
  );
}

/** Ours = spawned by this process (Guidepup launches nvda.exe directly) or seen as such before; never touch others. */
export function partitionNvdaProcesses(
  processes: NvdaProcess[],
  selfPid: number,
  known: Set<number>,
): { ours: number[]; foreign: number[] } {
  const ours: number[] = [];
  const foreign: number[] = [];
  for (const p of processes) {
    if (p.parentPid === selfPid) known.add(p.pid);
    (known.has(p.pid) ? ours : foreign).push(p.pid);
  }
  return { ours, foreign };
}

const ourPids = new Set<number>();

async function listNvdaProcesses(): Promise<NvdaProcess[]> {
  const { stdout } = await execFileAsync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Get-CimInstance Win32_Process -Filter \"Name='nvda.exe'\" | ForEach-Object { \"$($_.ProcessId)|$($_.ParentProcessId)\" }",
    ],
    { timeout: QUIT_BUDGET_MS },
  );
  return stdout
    .split(/\r?\n/)
    .filter((line) => line.includes("|"))
    .map((line) => {
      const [pid, parentPid] = line.split("|", 2) as [string, string];
      return { pid: Number(pid), parentPid: Number(parentPid) };
    });
}

async function ownProcesses(): Promise<number[]> {
  const { ours, foreign } = partitionNvdaProcesses(await listNvdaProcesses(), process.pid, ourPids);
  if (foreign.length > 0) {
    throw new Error(
      `An NVDA this test run did not start is running (pid ${foreign.join(", ")}). Close it before running NVDA tests; the harness never stops it.`,
    );
  }
  return ours;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms / 1000}s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function forceQuitOwnNvda(): Promise<void> {
  if ((await ownProcesses()).length === 0) return;
  // --quit targets whichever NVDA is running; ownProcesses() just proved none is foreign.
  await execFileAsync(nvdaExecutablePath(), ["--quit"], { timeout: QUIT_BUDGET_MS }).catch(() => undefined);
  const deadline = Date.now() + QUIT_BUDGET_MS;
  let left = await ownProcesses();
  while (left.length > 0 && Date.now() < deadline) {
    await sleep(POLL_MS);
    left = await ownProcesses();
  }
  for (const pid of left) {
    try {
      process.kill(pid);
    } catch {
      // Already exited.
    }
  }
}

function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

async function assertPortFree(): Promise<void> {
  const deadline = Date.now() + PORT_FREE_BUDGET_MS;
  while (!(await portIsFree(RELAY_PORT))) {
    if (Date.now() >= deadline) throw new Error(`Port ${RELAY_PORT} is still in use after NVDA cleanup.`);
    await sleep(POLL_MS);
  }
}

async function cleanUp(drivers: NvdaDriver[]): Promise<void> {
  const errors: unknown[] = [];
  for (const driver of drivers.splice(0)) {
    await withTimeout(driver.stop(), STOP_BUDGET_MS, "NvdaDriver.stop").catch((error: unknown) => errors.push(error));
  }
  await forceQuitOwnNvda().catch((error: unknown) => errors.push(error));
  if ((await ownProcesses().catch(() => [])).length > 0) errors.push(new Error("Our nvda.exe is still running."));
  await assertPortFree().catch((error: unknown) => errors.push(error));
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "NVDA test cleanup failed");
}

async function ensureClean(): Promise<void> {
  // Leftovers can only come from an earlier test in this process; any other NVDA throws.
  await forceQuitOwnNvda();
  await assertPortFree();
}

/** Call before an *.nvda.test.ts file's own hooks; "each" cleans around every test, "all" around the file (shared driver). */
export function useNvdaHarness(scope: "each" | "all" = "each"): { driver(options?: NvdaDriverOptions): NvdaDriver } {
  const drivers: NvdaDriver[] = [];
  const before = scope === "each" ? beforeEach : beforeAll;
  const after = scope === "each" ? afterEach : afterAll;
  before(ensureClean, NVDA_START_BUDGET_MS);
  after(() => cleanUp(drivers), STOP_BUDGET_MS + 2 * QUIT_BUDGET_MS + PORT_FREE_BUDGET_MS);
  return {
    driver(options) {
      const driver = new NvdaDriver(options);
      drivers.push(driver);
      return driver;
    },
  };
}
