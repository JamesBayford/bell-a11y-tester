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
import { uniqueMarker } from "../util/marker.js";
import { redactUrl } from "../util/redactUrl.js";
import type { NavKind, ScreenReaderDriver } from "./ScreenReaderDriver.js";

const execFileAsync = promisify(execFile);

// Alt+Esc visits every top-level window in turn, so busy desktops can need many tries.
const MAX_FOCUS_ATTEMPTS = 30;
const MAX_FOCUS_PROBES = 20;
const QUIT_TIMEOUT_MS = 10_000;
// Guidepup waits until NVDA has been silent for 1s, so multi-part announcements are captured whole.
const CAPTURE = true;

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

  // Same approach as @guidepup/playwright navigateNVDAtoWebContent: Alt+Esc until NVDA reports our window title.
  async focusWebContent(page: Page): Promise<void> {
    const relay = this.#relay;
    if (!relay) throw new Error("NvdaDriver is not started.");
    await page.bringToFront();

    // Playwright emulates focus (hasFocus() is always true), so a unique title is what tells our window apart.
    const marker = uniqueMarker();
    const saved = await page.evaluate((t) => {
      // getElementsByTagName also matches SVG <title>, which document.title ignores.
      const existing = [...document.getElementsByTagName("title")].find((el) => el instanceof HTMLTitleElement);
      const original = { hadTitle: existing !== undefined, text: existing?.textContent ?? "" };
      document.title = t;
      return original;
    }, marker);

    let failed = false;
    let failure: unknown;
    try {
      let focused = false;
      for (let attempt = 0; attempt < MAX_FOCUS_ATTEMPTS && !focused; attempt++) {
        // Probes bypass #run so they never reach spokenLog(); "initial" skips the 1s silence wait.
        relay.clearSpeech();
        await nvda.perform(nvda.keyboardCommands.reportTitle, { capture: "initial" });
        focused = squash(relay.takeSpeech().join(" ")).includes(squash(marker));
        if (!focused) {
          await nvda.perform(
            { keyCode: [WindowsKeyCodes.Escape], modifiers: [WindowsModifiers.Alt] },
            { capture: "initial" },
          );
        }
      }
      if (!focused) {
        throw new Error(`NVDA could not focus the browser window for ${redactUrl(page.url())} after ${MAX_FOCUS_ATTEMPTS} attempts.`);
      }
      await nvda.perform(nvda.keyboardCommands.exitFocusMode, { capture: false });
      await this.press("Control+Home");
    } catch (error) {
      failed = true;
      failure = error;
    }

    try {
      await page.evaluate((original) => {
        const title = [...document.getElementsByTagName("title")].find((el) => el instanceof HTMLTitleElement);
        if (!original.hadTitle) title?.remove();
        else if (title) title.textContent = original.text;
      }, saved);
    } catch (restoreError) {
      if (failed) {
        throw new AggregateError([failure, restoreError], "focusWebContent failed and restoring the title also failed", {
          cause: restoreError,
        });
      }
      throw restoreError;
    }
    if (failed) throw failure;
  }

  async waitForFocus(marker: string): Promise<void> {
    const relay = this.#relay;
    if (!relay) throw new Error("NvdaDriver is not started.");
    for (let attempt = 0; attempt < MAX_FOCUS_PROBES; attempt++) {
      // Probes bypass #run so they never reach spokenLog().
      relay.clearSpeech();
      await nvda.perform(nvda.keyboardCommands.reportCurrentFocus, { capture: "initial" });
      if (squash(relay.takeSpeech().join(" ")).includes(squash(marker))) return;
      // A different script resets NVDA's repeat count; a quick second NVDA+Tab would spell the name.
      if (attempt < MAX_FOCUS_PROBES - 1) await nvda.perform(nvda.keyboardCommands.reportTitle, { capture: "initial" });
    }
    throw new Error(`NVDA did not report focus on the expected element after ${MAX_FOCUS_PROBES} attempts.`);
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
    return Promise.resolve();
  }

  async #run(action: () => Promise<void>): Promise<string[]> {
    const relay = this.#relay;
    if (!relay) throw new Error("NvdaDriver is not started.");
    relay.clearSpeech();
    // Guidepup still waits for NVDA to go quiet; the relay splits what it heard per NVDA message.
    await action();
    const spoken = relay.takeSpeech();
    this.#log.push(...spoken);
    return spoken;
  }
}
