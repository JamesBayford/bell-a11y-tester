import { removeFocusSentinel } from "../runner/focusControl.js";
import type { InteractionGuardState } from "../runner/interactionGuard.js";
import { restorePage } from "../runner/restorePage.js";
import type { Session } from "../runner/session.js";
import type { ElementRef, Issue, TranscriptStep } from "../types.js";
import { redactText } from "../util/redactText.js";

// Lets click handlers and transitions finish before the after snapshot.
export const SETTLE_MS = 300;
const MAX_NAME = 120;
export const SIDE_EFFECT_NAME =
  /\b(delete|remove|buy|purchase|pay|checkout|submit|send|sign out|log ?out|unsubscribe|deactivate|cancel (?:my )?(?:subscription|order|plan|account|booking)|close (?:my )?account|déconnexion|supprimer|acheter|payer|se désabonner|désabonner|résilier|désactiver)\b/i;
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
}

export const firstLine = (error: unknown) => (error instanceof Error ? (error.message.split("\n")[0] ?? "") : "");
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
export const speech = (phrases: string[]) => redactText(phrases.join(" | "));

export function safe(text: string): string {
  const t = redactText(text.replace(/\s+/g, " ").trim());
  return t.length > MAX_NAME ? `${t.slice(0, MAX_NAME - 1)}…` : t;
}

// probe returns true when it left focus off the control; then, or after a blocked navigation, the page is restored.
export async function guardedProbe(ctx: Ctx, element: ElementRef, blockedAction: string, probe: () => Promise<boolean>): Promise<void> {
  const { guard, session } = ctx;
  guard.navigationBlocked = false;
  await guard.retarget();
  const focusLeft = await probe();
  const blocked = guard.navigationBlocked;
  if (blocked) ctx.push({ action: blockedAction, spoken: "", element, result: "info" });
  if (!focusLeft && !blocked) return;
  // Later probes must not run under an open modal or a page left mid-navigation.
  await removeFocusSentinel(session.page);
  guard.allowNavigation = true;
  try {
    await restorePage(session, ctx.original, "testing widgets");
  } finally {
    guard.allowNavigation = false;
  }
}
