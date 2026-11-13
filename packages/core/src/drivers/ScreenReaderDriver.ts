import type { Page } from "playwright";

export type NavKind = "heading" | "landmark" | "formField" | "link" | "button" | "graphic" | "item";

/** Lets waitForFocus bring the browser back if another window took the foreground. */
export interface FocusRecovery {
  page: Page;
  /** Fires a fresh focus event on the element whose name contains the waitForFocus marker. */
  refocus(): Promise<void>;
}

export interface ScreenReaderDriver {
  /** "None": keyboard-only run (KeyboardDriver). */
  readonly name: "NVDA" | "VoiceOver" | "None";
  readonly version: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Leaves the screen reader reading the page document with its cursor at the top. */
  focusWebContent(page: Page): Promise<void>;
  /** Resolves once the screen reader reports focus on an element whose name contains marker; speaks nothing into spokenLog(). */
  waitForFocus(marker: string, recovery?: FocusRecovery): Promise<void>;
  /** Switches to browse mode so the next Escape reaches the page; speaks nothing into spokenLog(). */
  exitFocusMode(): Promise<void>;
  /** Each action resolves with one entry per NVDA speech message for this action. */
  press(key: string): Promise<string[]>;
  next(kind: NavKind): Promise<string[]>;
  previous(kind: NavKind): Promise<string[]>;
  /** Presses nothing; returns late speech (pending or arriving) once it goes quiet, or [] after timeoutMs (max 3000) of silence. */
  listen(timeoutMs: number): Promise<string[]>;
  spokenLog(): Promise<string[]>;
  clearLog(): Promise<void>;
}
