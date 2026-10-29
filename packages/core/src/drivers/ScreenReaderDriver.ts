import type { Page } from "playwright";

export type NavKind = "heading" | "landmark" | "formField" | "link" | "button" | "graphic" | "item";

export interface ScreenReaderDriver {
  readonly name: "NVDA" | "VoiceOver";
  readonly version: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Leaves the screen reader reading the page document with its cursor at the top. */
  focusWebContent(page: Page): Promise<void>;
  /** Resolves once the screen reader reports focus on an element whose name contains marker; speaks nothing into spokenLog(). */
  waitForFocus(marker: string): Promise<void>;
  /** Each action resolves with one entry per NVDA speech message for this action. */
  press(key: string): Promise<string[]>;
  next(kind: NavKind): Promise<string[]>;
  previous(kind: NavKind): Promise<string[]>;
  spokenLog(): Promise<string[]>;
  clearLog(): Promise<void>;
}
