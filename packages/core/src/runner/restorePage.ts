import type { Session } from "./session.js";

const NETWORK_IDLE_CAP_MS = 5_000;

/** Reloads (or goes back to) the original page so later checks see it unchanged, then re-syncs the screen reader. */
export async function restorePage(session: Pick<Session, "page" | "driver">, original: string, after: string): Promise<void> {
  const { page, driver } = session;
  const current = page.url();
  const withoutHash = (url: string) => url.split("#")[0];
  try {
    // goto to a hash-only change is a same-document navigation and would not reload.
    if (withoutHash(current) === withoutHash(original)) {
      if (current !== original) await page.evaluate((url) => history.replaceState(null, "", url), original);
      await page.reload({ waitUntil: "load" });
    } else await page.goto(original, { waitUntil: "load" });
  } catch {
    // Playwright's message quotes the unredacted URL.
    throw new Error(`the page could not be reloaded after ${after}`);
  }
  await page.waitForLoadState("networkidle", { timeout: NETWORK_IDLE_CAP_MS }).catch(() => undefined);
  await driver.focusWebContent(page);
}
