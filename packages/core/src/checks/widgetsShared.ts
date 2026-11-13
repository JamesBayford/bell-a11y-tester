import type { Page } from "playwright";
import { buildExpectations } from "../ax/buildExpectations.js";
import { removeFocusSentinel } from "../runner/focusControl.js";
import type { InteractionGuardState } from "../runner/interactionGuard.js";
import { restorePage } from "../runner/restorePage.js";
import type { Session } from "../runner/session.js";
import { matchExpectation } from "../speech/matchExpectation.js";
import { parseNvdaPhrase } from "../speech/parseNvda.js";
import type { ElementRef, Issue, TranscriptStep } from "../types.js";
import { redactText } from "../util/redactText.js";
import type { KeyboardCtx } from "./widgetsKeyboard.js";

// Lets click handlers and transitions finish before the after snapshot.
export const SETTLE_MS = 300;
const POLL_MS = 1000;
const POLL_INTERVAL_MS = 100;
const MAX_NAME = 120;
export const LATE_SPEECH_MS = 1500;
export const LATE_SPEECH_BUDGET_MS = 20_000;
export const SIDE_EFFECT_NAME =
  /\b(delete|remove|buy|purchase|pay|auto[- ]?pay|checkout|submit|send|sign out|log ?out|unsubscribe|deactivate|cancel (?:my )?(?:subscription|order|plan|account|booking)|close (?:my )?account|déconnexion|supprimer|acheter|payer|se désabonner|désabonner|résilier|désactiver)\b/i;
export const OPEN_PAGE = "Open the page in Chrome with NVDA running";

export interface Found {
  selector: string;
  html: string;
  /** aria-label or text content; used when the element has no AX expectation. */
  label: string;
}

export interface Ctx {
  session: Session;
  guard: InteractionGuardState;
  /** URL to restore after a probe that left the control or tried to navigate. */
  original: string;
  push: (step: Omit<TranscriptStep, "index" | "checkId">) => number;
  issues: Issue[];
  ref: (f: Found) => ElementRef;
  name: (f: Found) => string;
  /** Late-speech listening time left for this widgets run; noted once the skip info step was pushed. */
  lateBudget: { leftMs: number; noted: boolean };
  /** Set in keyboard-only runs: probes also Tab through what they open. */
  keyboard?: KeyboardCtx;
}

export const firstLine = (error: unknown) => (error instanceof Error ? (error.message.split("\n")[0] ?? "") : "");
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
export const speech = (phrases: string[]) => redactText(phrases.join(" | "));
/** Whether NVDA spoke a state, e.g. "expanded=true" or "checked=false". */
export const says = (phrases: string[], state: string) => parseNvdaPhrase(phrases.join(", ")).states.includes(state);

/** When ok(phrases) fails, adds speech NVDA produced after the key press returned (e.g. aria-activedescendant updates). */
export async function withLateSpeech(ctx: Ctx, phrases: string[], ok: (p: string[]) => boolean): Promise<string[]> {
  if (ok(phrases)) return phrases;
  const budget = ctx.lateBudget;
  if (budget.leftMs <= 0) {
    if (!budget.noted) {
      budget.noted = true;
      ctx.push({ action: "Late speech budget used up; later announcements checked without waiting", spoken: "", result: "info" });
    }
    return phrases;
  }
  const startedAt = Date.now();
  try {
    return [...phrases, ...(await ctx.session.driver.listen(Math.min(LATE_SPEECH_MS, budget.leftMs)))];
  } finally {
    budget.leftMs -= Date.now() - startedAt;
  }
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
export const announced = (phrases: string[], name: string) =>
  phrases.some((p) => matchExpectation(p, { name }).ok) || norm(phrases.join(" ")).includes(norm(name));

export function safe(text: string): string {
  const t = redactText(text.replace(/\s+/g, " ").trim());
  return t.length > MAX_NAME ? `${t.slice(0, MAX_NAME - 1)}…` : t;
}

// Settles, then re-reads every POLL_INTERVAL_MS until done or POLL_MS after the key press.
export async function poll<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  const until = Date.now() + POLL_MS;
  await sleep(SETTLE_MS);
  let value = await read();
  while (!done(value) && Date.now() < until) {
    await sleep(POLL_INTERVAL_MS);
    value = await read();
  }
  return value;
}

/** Accessible name of one element; undefined when it could not be read. */
export async function axName(page: Page, selector: string): Promise<string | undefined> {
  const entries = await buildExpectations(page, { scope: selector }).catch(() => []);
  return entries.find((e) => e.selector === selector)?.name;
}

/** Reloads the original page with navigation briefly allowed; callers re-run guard.retarget() if they keep probing. */
export async function restoreOriginal(ctx: Ctx): Promise<void> {
  const { guard, session } = ctx;
  await removeFocusSentinel(session.page);
  guard.allowNavigation = true;
  try {
    await restorePage(session, ctx.original, "testing widgets");
  } finally {
    guard.allowNavigation = false;
  }
}

// probe returns true when it left focus off the control; then, or after a blocked navigation, the page is restored.
export async function guardedProbe(ctx: Ctx, element: ElementRef, blockedAction: string, probe: () => Promise<boolean>): Promise<void> {
  const { guard } = ctx;
  guard.navigationBlocked = false;
  guard.requestsBlocked = 0;
  await guard.retarget();
  const focusLeft = await probe();
  const blocked = guard.navigationBlocked;
  if (blocked) ctx.push({ action: blockedAction, spoken: "", element, result: "info" });
  if (!focusLeft && !blocked) return;
  // Later probes must not run under an open modal or a page left mid-navigation.
  await restoreOriginal(ctx);
}
