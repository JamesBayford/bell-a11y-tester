import { randomUUID } from "node:crypto";
import type { Page } from "playwright";

const KEY_EVENTS = ["keydown", "keyup", "keypress"];

/** Runs fn while the page cannot see Escape key events, so our own Escape cannot close the page's dialogs. */
export async function withEscapeShield<T>(page: Page, fn: () => Promise<T>): Promise<T> {
  const arg = { name: `__bellA11yEscapeShield_${randomUUID().replace(/-/g, "")}`, types: KEY_EVENTS };
  await page.evaluate(({ name, types }) => {
    const block = (event: Event) => {
      if ((event as KeyboardEvent).key !== "Escape") return;
      // Cancelling keydown also cancels the dialog close request.
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    (window as unknown as Record<string, unknown>)[name] = block;
    for (const type of types) window.addEventListener(type, block, true);
  }, arg);
  try {
    return await fn();
  } finally {
    await page
      .evaluate(({ name, types }) => {
        const store = window as unknown as Record<string, unknown>;
        const block = store[name] as EventListener | undefined;
        if (!block) return;
        for (const type of types) window.removeEventListener(type, block, true);
        delete store[name];
      }, arg)
      .catch(() => undefined);
  }
}
