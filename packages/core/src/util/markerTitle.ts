import type { Page } from "playwright";
import { uniqueMarker } from "./marker.js";

export const MARKER_TITLE_TIMEOUT_MS = 5_000;

// Playwright emulates focus (hasFocus() is always true), so a unique title is what tells our window apart.
export async function withMarkerTitle(
  page: Page,
  action: (marker: string) => Promise<void>,
  marker = uniqueMarker(),
): Promise<void> {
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
    await page.waitForFunction((t) => document.title === t, marker, { timeout: MARKER_TITLE_TIMEOUT_MS });
    await action(marker);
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
      throw new AggregateError([failure, restoreError], "Focusing the browser failed and restoring the title also failed", {
        cause: restoreError,
      });
    }
    throw restoreError;
  }
  if (failed) throw failure;
}
