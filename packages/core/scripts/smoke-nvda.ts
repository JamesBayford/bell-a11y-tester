import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chromium, type Browser } from "playwright";
import { nvda, WindowsKeyCodes, WindowsModifiers } from "@guidepup/guidepup";
import {
  loadNvdaRelayCert,
  nvdaExecutablePath,
  nvdaLoopbackSettings,
  startLoopbackRelay,
  type LoopbackRelay,
} from "../src/nvda/loopbackRelay.ts";

const execFileAsync = promisify(execFile);

const PAGE_TITLE = "Bell A11y NVDA smoke";
const HTML = `<!doctype html><html lang="en"><head><title>${PAGE_TITLE}</title></head><body><main><h1>Smoke heading</h1><button>Smoke button</button></main></body></html>`;
const EXPECTED = ["smoke heading", "smoke button"];
const SETTLE_MS = 500;
const MAX_FOCUS_ATTEMPTS = 10;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
// NVDA speaks "A11y" as "A 11y", so compare titles without whitespace.
const squash = (text: string) => text.replace(/\s+/g, "").toLowerCase();

async function isNvdaRunning(): Promise<boolean> {
  const { stdout } = await execFileAsync("tasklist", ["/FI", "IMAGENAME eq nvda.exe", "/FO", "CSV", "/NH"]);
  return stdout.toLowerCase().includes('"nvda.exe"');
}

// Same approach as @guidepup/playwright navigateNVDAtoWebContent: Alt+Esc until NVDA reports our window title.
async function focusBrowserWindow(): Promise<void> {
  const titles: string[] = [];
  for (let attempt = 0; attempt < MAX_FOCUS_ATTEMPTS; attempt++) {
    await nvda.perform(nvda.keyboardCommands.reportTitle);
    const title = await nvda.lastSpokenPhrase();
    titles.push(title);
    if (squash(title).includes(squash(PAGE_TITLE))) return;
    await nvda.perform({ keyCode: [WindowsKeyCodes.Escape], modifiers: [WindowsModifiers.Alt] }, { capture: false });
    await delay(SETTLE_MS);
  }
  throw new Error(`NVDA could not focus the browser window titled "${PAGE_TITLE}". Titles reported: ${JSON.stringify(titles)}`);
}

async function main(): Promise<number> {
  if (process.platform !== "win32") {
    console.error("smoke:nvda only runs on Windows.");
    return 1;
  }
  if (await isNvdaRunning()) {
    console.error("nvda.exe is already running. Close your NVDA first; the smoke test must start its own Guidepup NVDA instance.");
    return 1;
  }

  let browser: Browser | undefined;
  let relay: LoopbackRelay | undefined;
  let nvdaStarting = false;
  let nvdaStarted = false;
  try {
    browser = await chromium.launch({ headless: false });
    const page = await browser.newPage();
    await page.setContent(HTML);
    await page.bringToFront();

    const relayCert = loadNvdaRelayCert();
    relay = await startLoopbackRelay({ certPem: relayCert.certPem, keyPem: relayCert.keyPem, channel: "guidepup" });
    // nvda.start() never settles if NVDA fails to join, so let the relay's timeout fail it.
    nvdaStarting = true;
    await Promise.all([nvda.start({ settings: nvdaLoopbackSettings(relayCert.fingerprint) }), relay.followerJoined]);
    nvdaStarted = true;

    await nvda.perform(nvda.keyboardCommands.exitFocusMode, { capture: false });
    await focusBrowserWindow();
    await delay(SETTLE_MS);
    await nvda.clearSpokenPhraseLog();

    await nvda.press("Control+Home");
    await nvda.perform(nvda.keyboardCommands.moveToNextHeading);
    await delay(SETTLE_MS);
    await nvda.next();
    await delay(SETTLE_MS);

    const log = await nvda.spokenPhraseLog();
    console.log("Spoken phrase log:");
    for (const phrase of log) console.log(`  ${JSON.stringify(phrase)}`);

    const spoken = log.join(" ").toLowerCase();
    const missing = EXPECTED.filter((text) => !spoken.includes(text));
    if (missing.length > 0) {
      console.error(`FAIL: missing from spoken log: ${missing.join(", ")}`);
      return 1;
    }
    console.log("PASS: NVDA announced the heading and the button.");
    return 0;
  } finally {
    if (nvdaStarted) {
      try {
        await nvda.stop();
      } catch (error) {
        console.error("Failed to stop NVDA:", error);
      }
    } else if (nvdaStarting) {
      // nvda.stop() refuses while start() is pending and the live NVDA process would keep Node from exiting.
      await execFileAsync(nvdaExecutablePath(), ["--quit"], { timeout: 10_000 }).catch((error: unknown) =>
        console.error("Failed to quit NVDA:", error),
      );
    }
    await relay?.close().catch((error: unknown) => console.error("Failed to close relay:", error));
    await browser?.close().catch((error: unknown) => console.error("Failed to close browser:", error));
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error("smoke:nvda failed:", error);
  process.exitCode = 1;
}
