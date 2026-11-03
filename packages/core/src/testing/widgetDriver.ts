import type { Page } from "playwright";
import type { ScreenReaderDriver } from "../drivers/ScreenReaderDriver.js";

export interface WidgetDriverOptions {
  /** Keys NVDA keeps for itself (browse mode): spoken, but never sent to the page. */
  swallow?: ReadonlySet<string>;
  /** Roles NVDA handles in focus mode: swallowed keys still reach the page while such an element has focus. */
  focusModeRoles?: ReadonlySet<string>;
  /** Replaces the simulated speech for a key; undefined keeps it. */
  speech?: (key: string, simulated: string) => string[] | undefined;
  /** Speech only listen() hears; the fake replaces it on every press, the real NvdaDriver keeps everything since the last press. */
  late?: (key: string, simulated: string) => string[] | undefined;
  failOn?: string;
  /** failOn throws only the first time. */
  failOnce?: boolean;
  /** exitFocusMode sends a real Escape to the page, as NVDA does when leaving focus mode. */
  exitFocusModeSendsEscape?: boolean;
}

interface FocusInfo {
  speech: string;
  /** Role attribute of the focused element, else button/textbox from its tag. */
  role: string;
  /** Role of the focused element's aria-activedescendant target. */
  activeRole: string;
}

// Rough NVDA stand-in: name, role, expanded/collapsed, selected, checked and pressed of the focused element (or its active descendant) after each key.
function describeFocus(page: Page): Promise<FocusInfo> {
  return page.evaluate(() => {
    const el = document.activeElement;
    if (!(el instanceof HTMLElement) || el === document.body) return { speech: "", role: "", activeRole: "" };
    const input = el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio") ? el : null;
    const own = el.getAttribute("role") ?? (el.localName === "button" ? "button" : (input?.type ?? ""));
    const role = own !== "" ? own : el.localName === "input" || el.localName === "textarea" ? "textbox" : "";
    const descendant = document.getElementById(el.getAttribute("aria-activedescendant") ?? "");
    if (descendant !== null) {
      const activeRole = descendant.getAttribute("role") ?? "";
      // NVDA does not speak aria-hidden text.
      const label = descendant.getAttribute("aria-label");
      let name = label ?? "";
      const walker = document.createTreeWalker(descendant, NodeFilter.SHOW_TEXT);
      for (let n = label === null ? walker.nextNode() : null; n !== null; n = walker.nextNode()) {
        if (n.parentElement !== null && n.parentElement.closest('[aria-hidden="true"]') === null) name += n.textContent ?? "";
      }
      const selected = descendant.getAttribute("aria-selected") === "true" ? "selected" : "";
      const speech = [name.replace(/\s+/g, " ").trim(), activeRole, selected].filter((s) => s !== "").join(", ");
      return { speech, role, activeRole };
    }
    const details = el.localName === "summary" && el.parentElement instanceof HTMLDetailsElement ? el.parentElement : null;
    const expanded = details ? String(details.open) : el.getAttribute("aria-expanded");
    // NVDA 2026.2 wording: checked/not checked/half checked, on/off for switches, pressed/not pressed.
    const checked = input !== null ? (input.indeterminate ? "mixed" : String(input.checked)) : el.getAttribute("aria-checked");
    const isSwitch = own === "switch";
    const checkedWord =
      checked === "true" ? (isSwitch ? "on" : "checked") : checked === "false" ? (isSwitch ? "off" : "not checked") : checked === "mixed" ? "half checked" : "";
    const pressed = el.getAttribute("aria-pressed");
    const states = [
      expanded === "true" ? "expanded" : expanded === "false" ? "collapsed" : "",
      el.getAttribute("aria-selected") === "true" ? "selected" : "",
      checkedWord,
      pressed === "true" ? "pressed" : pressed === "false" ? "not pressed" : "",
    ];
    const name = el.getAttribute("aria-label") ?? (input !== null ? (input.labels?.[0]?.textContent ?? "").trim() : el.textContent?.trim()) ?? "";
    return { speech: [name, own, ...states].filter((s) => s !== "").join(", "), role, activeRole: "" };
  });
}

/** Fake NVDA for widget checks: real key presses on the page (unless swallowed) and simulated focus speech. */
export class WidgetDriver implements ScreenReaderDriver {
  readonly name = "NVDA" as const;
  readonly version = "fake-1";
  page: Page | undefined;
  readonly presses: string[] = [];
  /** Each press with the focused element's role at press time. */
  readonly pressLog: { key: string; role: string; activeRole: string }[] = [];
  focusCalls = 0;
  waits = 0;
  exitFocusCalls = 0;
  listens = 0;
  private pendingLate: string[] = [];
  private failed = false;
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
    if (this.opts.failOn === key && !(this.opts.failOnce && this.failed)) {
      this.failed = true;
      throw new Error("NVDA went away\n    at secret stack");
    }
    if (this.page === undefined) return [];
    const before = await describeFocus(this.page);
    this.pressLog.push({ key, role: before.role, activeRole: before.activeRole });
    const focusMode = this.opts.focusModeRoles?.has(before.role) === true;
    if (!this.opts.swallow?.has(key) || focusMode) await this.page.keyboard.press(key);
    const simulated = (await describeFocus(this.page)).speech;
    this.pendingLate = this.opts.late?.(key, simulated) ?? [];
    return this.opts.speech?.(key, simulated) ?? (simulated === "" ? [] : [simulated]);
  }
  async listen() {
    this.listens++;
    return this.pendingLate.splice(0);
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
