import type { Page } from "playwright";
import type { ScreenReaderDriver } from "../drivers/ScreenReaderDriver.js";

export interface WidgetDriverOptions {
  /** Keys NVDA keeps for itself (browse mode): spoken, but never sent to the page. */
  swallow?: ReadonlySet<string>;
  /** Replaces the simulated speech for a key; undefined keeps it. */
  speech?: (key: string, simulated: string) => string[] | undefined;
  failOn?: string;
  /** exitFocusMode sends a real Escape to the page, as NVDA does when leaving focus mode. */
  exitFocusModeSendsEscape?: boolean;
}

// Rough NVDA stand-in: name, role, expanded/collapsed and selected of the focused element after each key.
function describeFocus(page: Page): Promise<string> {
  return page.evaluate(() => {
    const el = document.activeElement;
    if (!(el instanceof HTMLElement) || el === document.body) return "";
    const role = el.getAttribute("role") ?? (el.localName === "button" ? "button" : "");
    const details = el.localName === "summary" && el.parentElement instanceof HTMLDetailsElement ? el.parentElement : null;
    const expanded = details ? String(details.open) : el.getAttribute("aria-expanded");
    const states = [expanded === "true" ? "expanded" : expanded === "false" ? "collapsed" : "", el.getAttribute("aria-selected") === "true" ? "selected" : ""];
    const name = el.getAttribute("aria-label") ?? el.textContent?.trim() ?? "";
    return [name, role, ...states].filter((s) => s !== "").join(", ");
  });
}

/** Fake NVDA for widget checks: real key presses on the page (unless swallowed) and simulated focus speech. */
export class WidgetDriver implements ScreenReaderDriver {
  readonly name = "NVDA" as const;
  readonly version = "fake-1";
  page: Page | undefined;
  readonly presses: string[] = [];
  focusCalls = 0;
  waits = 0;
  exitFocusCalls = 0;
  constructor(private readonly opts: WidgetDriverOptions = {}) {}
  async start() {}
  async stop() {}
  async focusWebContent(page: Page) {
    this.page = page;
    this.focusCalls++;
  }
  async waitForFocus() {
    this.waits++;
  }
  async exitFocusMode() {
    this.exitFocusCalls++;
    if (this.opts.exitFocusModeSendsEscape && this.page !== undefined) await this.page.keyboard.press("Escape");
  }
  async press(key: string) {
    this.presses.push(key);
    if (this.opts.failOn === key) throw new Error("NVDA went away\n    at secret stack");
    if (this.page === undefined) return [];
    if (!this.opts.swallow?.has(key)) await this.page.keyboard.press(key);
    const simulated = await describeFocus(this.page);
    return this.opts.speech?.(key, simulated) ?? (simulated === "" ? [] : [simulated]);
  }
  async next() {
    return [];
  }
  async previous() {
    return [];
  }
  async spokenLog() {
    return [];
  }
  async clearLog() {}
}
