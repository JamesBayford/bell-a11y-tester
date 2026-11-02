import type { Page } from "playwright";
import { uniqueMarker } from "../util/marker.js";
import type { Session } from "./session.js";

// A custom element so sibling :nth-of-type selectors (the control's own) are unaffected.
const SENTINEL_TAG = "bell-a11y-control-sentinel";
const SENTINEL_STYLE = "position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)";

export type FocusControlResult = { ok: true; spoken: string[] } | { ok: false; reason: "not-found" | "not-reached" };

/** Focuses a hidden sentinel before the control, waits for the screen reader, then presses Tab through it; the sentinel stays until removed. */
export async function focusControlViaNvda(session: Pick<Session, "page" | "driver">, selector: string): Promise<FocusControlResult> {
  const { page, driver } = session;
  const marker = uniqueMarker();
  const placed = await page.evaluate(
    ({ sel, tag, style, label }) => {
      document.querySelectorAll(tag).forEach((el) => el.remove());
      const control = document.querySelector(sel);
      if (!(control instanceof HTMLElement)) return false;
      // Inside a closed <details> only the summary renders, so the sentinel goes before the details element.
      const parent = control.parentElement;
      const anchor = control.localName === "summary" && parent?.localName === "details" ? parent : control;
      const sentinel = document.createElement(tag);
      sentinel.tabIndex = -1;
      sentinel.setAttribute("role", "group");
      sentinel.setAttribute("aria-label", label);
      sentinel.setAttribute("style", style);
      anchor.before(sentinel);
      sentinel.focus();
      return document.activeElement === sentinel;
    },
    { sel: selector, tag: SENTINEL_TAG, style: SENTINEL_STYLE, label: marker },
  );
  if (!placed) return { ok: false, reason: "not-found" };
  const refocus = async () => {
    const focused = await page.evaluate((tag) => {
      const sentinel = document.querySelector(tag);
      if (!(sentinel instanceof HTMLElement)) return false;
      sentinel.blur();
      sentinel.focus();
      return document.activeElement === sentinel;
    }, SENTINEL_TAG);
    if (!focused) throw new Error("the focus sentinel could not be re-focused.");
  };
  // Same as enterScope: the screen reader confirms the sentinel, then a real Tab gives the control its focus.
  await driver.waitForFocus(marker, { page, refocus });
  const spoken = await driver.press("Tab");
  const reached = await page.evaluate((sel) => {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return active !== null && active === document.querySelector(sel);
  }, selector);
  return reached ? { ok: true, spoken } : { ok: false, reason: "not-reached" };
}

export async function removeFocusSentinel(page: Page): Promise<void> {
  await page.evaluate((tag) => document.querySelectorAll(tag).forEach((el) => el.remove()), SENTINEL_TAG).catch(() => undefined);
}
