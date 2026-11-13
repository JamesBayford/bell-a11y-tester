import type { Page } from "playwright";
import type { ScreenReaderDriver } from "./ScreenReaderDriver.js";

/** Keyboard-only runs: keys go straight to the page and nothing is ever spoken. No screen reader is started. */
export class KeyboardDriver implements ScreenReaderDriver {
  readonly name = "None" as const;
  readonly version = "keyboard only";
  private page: Page | undefined;
  async start() {}
  async stop() {}
  async focusWebContent(page: Page) {
    this.page = page;
  }
  // DOM focus is all that matters without a screen reader.
  async waitForFocus() {}
  async exitFocusMode() {}
  async press(key: string): Promise<string[]> {
    if (this.page === undefined) throw new Error("KeyboardDriver: no page.");
    await this.page.keyboard.press(key);
    return [];
  }
  next(): Promise<string[]> {
    return Promise.reject(new Error("Keyboard-only runs have no screen reader quick navigation."));
  }
  previous(): Promise<string[]> {
    return Promise.reject(new Error("Keyboard-only runs have no screen reader quick navigation."));
  }
  async listen(): Promise<string[]> {
    return [];
  }
  async spokenLog(): Promise<string[]> {
    return [];
  }
  async clearLog() {}
}

export const isKeyboardOnly = (driver: Pick<ScreenReaderDriver, "name">): boolean => driver.name === "None";
