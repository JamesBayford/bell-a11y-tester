import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Page } from "playwright";
import { nvda, WindowsKeyCodes, WindowsModifiers } from "@guidepup/guidepup";
import {
  loadNvdaRelayCert,
  nvdaExecutablePath,
  nvdaLoopbackSettings,
  startLoopbackRelay,
  type LoopbackRelay,
} from "../nvda/loopbackRelay.js";
import { withEscapeShield } from "../util/escapeShield.js";
import { MARKER_TITLE_TIMEOUT_MS, withMarkerTitle } from "../util/markerTitle.js";
import { redactUrl } from "../util/redactUrl.js";
import { FOREGROUND_TIMEOUT_MS, placeBehindForeground, type PlaceResult } from "./foregroundWindow.js";
import type { FocusRecovery, NavKind, ScreenReaderDriver } from "./ScreenReaderDriver.js";

const execFileAsync = promisify(execFile);

const MAX_FOREGROUND_ATTEMPTS = 3;
// Chromium can take a moment to copy document.title onto its OS window.
const NOT_FOUND_RETRY_MS = 300;
const FOREGROUND_TIMEOUT_FLOOR_MS = 1_000;
const PROBES_PER_SWITCH = 3;
const PROBE_GAP_MS = 500;
const MAX_FOCUS_PROBES = 20;
export const DEFAULT_FOCUS_TIMEOUT_MS = 45_000;
export const DEFAULT_WAIT_FOR_FOCUS_TIMEOUT_MS = 20_000;
// Allowance per Guidepup NVDA command with NVDA quiet: 1s stop-speech wait + 0.25s debounce + 1s speech debounce.
const NVDA_STEP_MS = 2_500;
// Allowance per Playwright page call (bringToFront, evaluate), which Playwright does not time out.
const PAGE_STEP_MS = 5_000;
// Past the deadline only one floor-capped helper call, one Alt+Escape and one probe still run.
const POST_DEADLINE_MS = FOREGROUND_TIMEOUT_FLOOR_MS + 2 * NVDA_STEP_MS;
// bringToFront + title set/restore + marker-title wait + deadline + post-deadline work.
const FOREGROUND_CALL_MS = 3 * PAGE_STEP_MS + MARKER_TITLE_TIMEOUT_MS + DEFAULT_FOCUS_TIMEOUT_MS + POST_DEADLINE_MS;
// Worst case with default options; plus the shielded exitFocusMode (2 page calls) and Control+Home.
export const FOCUS_CALL_BOUND_MS = FOREGROUND_CALL_MS + 2 * PAGE_STEP_MS + 2 * NVDA_STEP_MS;
// Deadline + one recovery (which extends it) + refocus + up to three probes past the deadline.
export const WAIT_FOR_FOCUS_CALL_BOUND_MS =
  DEFAULT_WAIT_FOR_FOCUS_TIMEOUT_MS + FOREGROUND_CALL_MS + PAGE_STEP_MS + 3 * NVDA_STEP_MS;
const QUIT_TIMEOUT_MS = 10_000;
// Guidepup waits until NVDA has been silent for 1s, so multi-part announcements are captured whole.
const CAPTURE = true;
const MAX_LISTEN_MS = 3_000;
const LISTEN_QUIET_MS = 300;
const LISTEN_POLL_MS = 50;

// Key names from NVDA 2026.2 configSpec; must not share a section with nvdaLoopbackSettings (shallow-merged).
export const NVDA_SESSION_SETTINGS = {
  // The user's pointer must never inject speech.
  mouse: { enableMouseTracking: false },
  // reportHelpBalloons gates tray notifications and Windows toasts.
  presentation: { reportHelpBalloons: false, reportTooltips: false },
  // 100 = "some", which NVDA_SYMBOLS assumes.
  speech: { symbolLevel: 100 },
  documentFormatting: { reportLinkType: true },
} as const;

type NvdaCommand = keyof typeof nvda.keyboardCommands;

const NAV_COMMANDS: Record<NavKind, { next: NvdaCommand; previous: NvdaCommand }> = {
  heading: { next: "moveToNextHeading", previous: "moveToPreviousHeading" },
  landmark: { next: "moveToNextLandmark", previous: "moveToPreviousLandmark" },
  formField: { next: "moveToNextFormField", previous: "moveToPreviousFormField" },
  link: { next: "moveToNextLink", previous: "moveToPreviousLink" },
  button: { next: "moveToNextButton", previous: "moveToPreviousButton" },
  graphic: { next: "moveToNextGraphic", previous: "moveToPreviousGraphic" },
  item: { next: "moveToNext", previous: "moveToPrevious" },
};

// NVDA speaks "A11y" as "A 11y", so compare titles without whitespace.
const squash = (text: string) => text.replace(/\s+/g, "").toLowerCase();

// Playwright's Chromium is Chrome for Testing; NVDA reports its windows as "<title> - Google Chrome for Testing".
const OUR_BROWSER_TITLE_SUFFIX = squash(" - Google Chrome for Testing");

export type ProbeClass = "empty" | "marker" | "ourBrowser" | "other";

export function classifyProbe(spoken: string, marker: string): ProbeClass {
  const text = squash(spoken);
  if (text === "") return "empty";
  if (text.includes(squash(marker))) return "marker";
  if (text.endsWith(OUR_BROWSER_TITLE_SUFFIX)) return "ourBrowser";
  return "other";
}

// Counts only: probe speech can contain titles of the user's other windows.
function probeSummary(classes: ProbeClass[], startedAt: number): string {
  const count = (c: ProbeClass) => classes.filter((x) => x === c).length;
  return (
    `after ${classes.length} probes in ${Math.round((Date.now() - startedAt) / 1000)}s ` +
    `(probes: empty=${count("empty")}, marker=${count("marker")}, ourBrowserOtherTitle=${count("ourBrowser")}, otherWindow=${count("other")})`
  );
}

function debugFocus(message: string): void {
  if (process.env.BELL_A11Y_DEBUG_FOCUS === "1") console.error(`NvdaDriver ${message}`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface WindowConfirmation {
  confirmed: boolean;
  classes: ProbeClass[];
  presses: number;
  notFound: number;
  foregroundNull: number;
  foregroundTopmost: number;
  shellFlyout: number;
}

const noConfirmation = (): WindowConfirmation => ({
  confirmed: false,
  classes: [],
  presses: 0,
  notFound: 0,
  foregroundNull: 0,
  foregroundTopmost: 0,
  shellFlyout: 0,
});

function switchSummary({ presses, notFound, foregroundNull, foregroundTopmost, shellFlyout }: WindowConfirmation): string {
  return (
    `pressed Alt+Escape ${presses} times, window not found ${notFound} times, ` +
    `foreground null ${foregroundNull} times, foreground topmost ${foregroundTopmost} times, system panel ${shellFlyout} times`
  );
}

const topmostHint = ({ foregroundTopmost, shellFlyout }: WindowConfirmation): string =>
  foregroundTopmost > 0 || shellFlyout > 0
    ? " A system panel such as Windows Search or Start may be open; close it and retry."
    : "";

const isReordered = (placed: PlaceResult) =>
  placed === "behind" || placed === "top-after-null" || placed === "top-after-topmost";

async function foregroundAndConfirm(relay: LoopbackRelay, marker: string, deadline: number): Promise<WindowConfirmation> {
  const result = noConfirmation();
  const probe = async () => {
    // Probes bypass #run so they never reach spokenLog(); "initial" skips the 1s silence wait.
    relay.clearSpeech();
    await nvda.perform(nvda.keyboardCommands.reportTitle, { capture: "initial" });
    result.classes.push(classifyProbe(relay.takeSpeech().join(" "), marker));
    result.confirmed = result.classes.at(-1) === "marker";
    return result.confirmed;
  };
  const place = async () => {
    const timeoutMs = Math.max(FOREGROUND_TIMEOUT_FLOOR_MS, Math.min(FOREGROUND_TIMEOUT_MS, deadline - Date.now()));
    const placed = await placeBehindForeground(marker, timeoutMs);
    if (placed === "multiple") throw new Error("More than one visible window has the test browser's marker title.");
    if (placed === "not-found") result.notFound++;
    if (placed === "top-after-null") result.foregroundNull++;
    if (placed === "top-after-topmost") result.foregroundTopmost++;
    if (placed === "shell-flyout") result.shellFlyout++;
    return placed;
  };
  // NVDA only follows foreground switches caused by its own key presses.
  const altEscape = async () => {
    result.presses++;
    await nvda.press("Alt+Escape");
  };

  if (await probe()) return result;
  for (let attempt = 1; attempt <= MAX_FOREGROUND_ATTEMPTS && Date.now() < deadline; attempt++) {
    const placed = await place();
    if (placed === "not-found" || placed === "shell-flyout") {
      await sleep(Math.min(NOT_FOUND_RETRY_MS * attempt, Math.max(0, deadline - Date.now())));
      continue;
    }
    if (placed === "already-foreground") {
      // Alt+Escape on our own window would send it to the bottom, so switch away first and come back.
      await altEscape();
      if (Date.now() < deadline && isReordered(await place()) && Date.now() < deadline) await altEscape();
    } else if (isReordered(placed)) await altEscape();
    for (let i = 0; i < PROBES_PER_SWITCH; i++) {
      if (i > 0) {
        if (Date.now() >= deadline) break;
        await sleep(PROBE_GAP_MS);
      }
      if (await probe()) return result;
    }
  }
  return result;
}

export interface NvdaDriverOptions {
  focusTimeoutMs?: number;
  waitForFocusTimeoutMs?: number;
}

// NVDA 2026.2 speaks every UIA notification (event_UIA_notification) and has no setting to turn that off.
const NOTIFICATION_WARNING =
  "NvdaDriver: NVDA reads out Windows app notifications and they can end up in transcripts. " +
  'Turn on Windows "Do not disturb" and close chat/mail apps while testing.';
let notificationWarningShown = false;

// Guidepup's nvda is a process-wide singleton that stays unusable while a start() is unsettled.
let nvdaStartUnsettled = false;

async function isNvdaRunning(): Promise<boolean> {
  const { stdout } = await execFileAsync("tasklist", ["/FI", "IMAGENAME eq nvda.exe", "/FO", "CSV", "/NH"]);
  return stdout.toLowerCase().includes('"nvda.exe"');
}

async function forceQuitNvda(): Promise<void> {
  await execFileAsync(nvdaExecutablePath(), ["--quit"], { timeout: QUIT_TIMEOUT_MS });
}

// Guidepup's parseKey silently drops unknown key names, which would press nothing.
export function assertKnownKey(key: string): void {
  const unknown = key
    .split("+")
    .filter(
      (part) => !Object.hasOwn(WindowsModifiers, part) && !Object.hasOwn(WindowsKeyCodes, part) && !/^\d$/.test(part),
    );
  if (unknown.length > 0) throw new Error(`Unknown key ${JSON.stringify(unknown.join("+"))} in "${key}".`);
}

export class NvdaDriver implements ScreenReaderDriver {
  readonly name = "NVDA" as const;
  readonly version: string = nvda.version.split("-").at(-1) ?? nvda.version;

  #active = false;
  #relay: LoopbackRelay | undefined;
  #nvdaStarting = false;
  #nvdaStarted = false;
  // Accumulates what each action returned, so entries are per NVDA speech message.
  #log: string[] = [];
  // Set by probe-only commands so their late speech (window titles) never reaches spokenLog().
  #discardPending = false;
  readonly #focusTimeoutMs: number;
  readonly #waitForFocusTimeoutMs: number;

  constructor(options: NvdaDriverOptions = {}) {
    this.#focusTimeoutMs = options.focusTimeoutMs ?? DEFAULT_FOCUS_TIMEOUT_MS;
    this.#waitForFocusTimeoutMs = options.waitForFocusTimeoutMs ?? DEFAULT_WAIT_FOR_FOCUS_TIMEOUT_MS;
  }

  async start(): Promise<void> {
    if (process.platform !== "win32") throw new Error("NvdaDriver only runs on Windows.");
    if (this.#active) throw new Error("NvdaDriver is already started; call stop() first.");
    if (nvdaStartUnsettled) throw new Error("A previous NVDA start never completed; restart the process.");
    nvdaStartUnsettled = true;
    this.#active = true;
    try {
      if (await isNvdaRunning()) {
        throw new Error("nvda.exe is already running. Close NVDA first; NvdaDriver must start its own Guidepup NVDA instance.");
      }
      if (!notificationWarningShown) {
        notificationWarningShown = true;
        console.warn(NOTIFICATION_WARNING);
      }
      const cert = loadNvdaRelayCert();
      this.#relay = await startLoopbackRelay({ certPem: cert.certPem, keyPem: cert.keyPem, channel: "guidepup" });
      // nvda.start() never settles if NVDA fails to join, so let the relay's timeout fail it.
      this.#nvdaStarting = true;
      const settings = { ...NVDA_SESSION_SETTINGS, ...nvdaLoopbackSettings(cert.fingerprint) };
      const nvdaStart = nvda.start({ settings, capture: CAPTURE });
      const settled = () => {
        nvdaStartUnsettled = false;
      };
      nvdaStart.then(settled, settled);
      await Promise.all([nvdaStart, this.#relay.followerJoined]);
      this.#nvdaStarted = true;
    } catch (error) {
      if (!this.#nvdaStarting) nvdaStartUnsettled = false;
      try {
        await this.stop();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "NVDA failed to start and cleanup also failed", { cause: cleanupError });
      }
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (!this.#active) return;
    const errors: unknown[] = [];
    const relay = this.#relay;
    const started = this.#nvdaStarted;
    const starting = this.#nvdaStarting;
    this.#relay = undefined;
    this.#nvdaStarted = false;
    this.#nvdaStarting = false;
    try {
      if (started) {
        try {
          await nvda.stop();
        } catch (error) {
          errors.push(error);
          await forceQuitNvda().catch((quitError: unknown) => errors.push(quitError));
        }
      } else if (starting) {
        // nvda.stop() refuses while start() is pending and the live NVDA process would keep Node alive.
        await forceQuitNvda().catch((quitError: unknown) => errors.push(quitError));
      }
      await relay?.close().catch((closeError: unknown) => errors.push(closeError));
    } finally {
      this.#active = false;
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, "NvdaDriver.stop failed");
  }

  async focusWebContent(page: Page): Promise<void> {
    const relay = this.#relay;
    if (!relay) throw new Error("NvdaDriver is not started.");
    this.#discardPending = true;
    await page.bringToFront();
    await withMarkerTitle(page, async (marker) => {
      const startedAt = Date.now();
      const confirmation = await foregroundAndConfirm(relay, marker, startedAt + this.#focusTimeoutMs);
      const { confirmed, classes } = confirmation;
      const switches = switchSummary(confirmation);
      if (!confirmed) {
        throw new Error(
          `NVDA did not report the test browser window for ${redactUrl(page.url())} ${probeSummary(classes, startedAt)}; ${switches}.${topmostHint(confirmation)}`,
        );
      }
      debugFocus(`focusWebContent focused ${probeSummary(classes, startedAt)}; ${switches}`);
      // NVDA passes this Escape to the page, where it would close an open dialog.
      await withEscapeShield(page, () => nvda.perform(nvda.keyboardCommands.exitFocusMode, { capture: false }));
      await this.press("Control+Home");
      this.#discardPending = true;
    });
  }

  async waitForFocus(marker: string, recovery?: FocusRecovery): Promise<void> {
    const relay = this.#relay;
    if (!relay) throw new Error("NvdaDriver is not started.");
    this.#discardPending = true;
    const startedAt = Date.now();
    let deadline = startedAt + this.#waitForFocusTimeoutMs;
    let probeLimit = MAX_FOCUS_PROBES;
    let mustProbe = true;
    let recovered = "";
    let hint = "";
    const classes: ProbeClass[] = [];
    while (classes.length < probeLimit && (mustProbe || Date.now() < deadline)) {
      mustProbe = false;
      // Probes bypass #run so they never reach spokenLog().
      relay.clearSpeech();
      await nvda.perform(nvda.keyboardCommands.reportCurrentFocus, { capture: "initial" });
      classes.push(classifyProbe(relay.takeSpeech().join(" "), marker));
      if (classes.at(-1) === "marker") {
        debugFocus(`waitForFocus found ${probeSummary(classes, startedAt)}${recovered}`);
        return;
      }
      // A different script resets NVDA's repeat count; a quick second NVDA+Tab would spell the name.
      if (classes.length < probeLimit && Date.now() < deadline) {
        relay.clearSpeech();
        await nvda.perform(nvda.keyboardCommands.reportTitle, { capture: "initial" });
        const windowLost =
          classes.at(-1) === "other" && classifyProbe(relay.takeSpeech().join(" "), marker) === "other";
        if (windowLost && recovery && recovered === "") {
          const recoveryStartedAt = Date.now();
          const confirmation = await this.#bringBrowserBack(relay, recovery.page);
          const { confirmed } = confirmation;
          recovered =
            `; recovery attempted once: browser window ${confirmed ? "confirmed" : "not confirmed"}, ` +
            switchSummary(confirmation);
          if (!confirmed) {
            hint = topmostHint(confirmation);
            break;
          }
          await recovery.refocus();
          // Recovery time and probes do not count against the post-recovery probe budget.
          deadline += Date.now() - recoveryStartedAt;
          probeLimit = classes.length + MAX_FOCUS_PROBES;
          mustProbe = true;
        }
      }
    }
    throw new Error(`NVDA did not report focus on the expected element ${probeSummary(classes, startedAt)}${recovered}.${hint}`);
  }

  async #bringBrowserBack(relay: LoopbackRelay, page: Page): Promise<WindowConfirmation> {
    let result = noConfirmation();
    await page.bringToFront();
    await withMarkerTitle(page, async (windowMarker) => {
      result = await foregroundAndConfirm(relay, windowMarker, Date.now() + this.#focusTimeoutMs);
    });
    return result;
  }

  async exitFocusMode(): Promise<void> {
    if (!this.#relay) throw new Error("NvdaDriver is not started.");
    this.#discardPending = true;
    await nvda.perform(nvda.keyboardCommands.exitFocusMode, { capture: false });
  }

  press(key: string): Promise<string[]> {
    assertKnownKey(key);
    return this.#run(() => nvda.press(key));
  }

  next(kind: NavKind): Promise<string[]> {
    return this.#run(() => nvda.perform(nvda.keyboardCommands[NAV_COMMANDS[kind].next]));
  }

  previous(kind: NavKind): Promise<string[]> {
    return this.#run(() => nvda.perform(nvda.keyboardCommands[NAV_COMMANDS[kind].previous]));
  }

  spokenLog(): Promise<string[]> {
    return Promise.resolve([...this.#log]);
  }

  clearLog(): Promise<void> {
    this.#log = [];
    this.#relay?.clearSpeech();
    return Promise.resolve();
  }

  async listen(timeoutMs: number): Promise<string[]> {
    const relay = this.#relay;
    if (!relay) throw new Error("NvdaDriver is not started.");
    const heard = this.#takePending(relay);
    const startedAt = Date.now();
    const limit = Math.min(Math.max(0, timeoutMs), MAX_LISTEN_MS);
    let lastSpeechAt = heard.length > 0 ? startedAt : undefined;
    for (;;) {
      const now = Date.now();
      // Hard ceiling in case NVDA never goes quiet.
      if (now - startedAt >= limit + MAX_LISTEN_MS) break;
      if (lastSpeechAt === undefined ? now - startedAt >= limit : now - lastSpeechAt >= LISTEN_QUIET_MS) break;
      await sleep(LISTEN_POLL_MS);
      const spoken = relay.takeSpeech();
      if (spoken.length > 0) {
        this.#log.push(...spoken);
        heard.push(...spoken);
        lastSpeechAt = Date.now();
      }
    }
    return heard;
  }

  // Speech that arrived after the previous action returned (Guidepup's 1s silence wait ended).
  #takePending(relay: LoopbackRelay): string[] {
    const pending = relay.takeSpeech();
    if (this.#discardPending) {
      this.#discardPending = false;
      return [];
    }
    this.#log.push(...pending);
    return [...pending];
  }

  async #run(action: () => Promise<void>): Promise<string[]> {
    const relay = this.#relay;
    if (!relay) throw new Error("NvdaDriver is not started.");
    this.#takePending(relay);
    // Guidepup still waits for NVDA to go quiet; the relay splits what it heard per NVDA message.
    await action();
    const spoken = relay.takeSpeech();
    this.#log.push(...spoken);
    return spoken;
  }
}
