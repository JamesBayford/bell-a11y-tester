import type { FocusState } from "../runner/session.js";
import type { ElementRef } from "../types.js";
import { makeIssue } from "./issue.js";
import type { Ctx } from "./widgetsShared.js";

// Long mega menus can have many links; a cycle is detected long before this.
const MAX_POPUP_TABS = 60;
const REFOCUS_KEY = "__bellA11yRefocus";

/** Keyboard-only state shared by all widget probes of one run. */
export interface KeyboardCtx {
  /** Selectors already reported as popup-focus-not-visible. */
  notVisible: Set<string>;
}

/**
 * Records resting styles of the open popup's controls so focusState can judge their focus indicator. Styles are only recorded
 * away from focus, so with blur the focused element steps out while the baseline is taken (for dialogs, which focus inside on open).
 */
export async function captureOpenBaseline(ctx: Ctx, opts: { blur: boolean }): Promise<void> {
  const { page } = ctx.session;
  await page.mouse.move(0, 0).catch(() => undefined);
  if (opts.blur) {
    await page.evaluate((key) => {
      let a = document.activeElement;
      while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
      Reflect.set(window, key, a);
      if (a instanceof HTMLElement || a instanceof SVGElement) a.blur();
    }, REFOCUS_KEY);
  }
  try {
    await ctx.session.captureFocusBaseline();
  } finally {
    if (opts.blur) {
      await page
        .evaluate((key) => {
          const a: unknown = Reflect.get(window, key);
          Reflect.deleteProperty(window, key);
          if ((a instanceof HTMLElement || a instanceof SVGElement) && a.isConnected) a.focus();
        }, REFOCUS_KEY)
        .catch(() => undefined);
    }
  }
}

/** Reports the focused element once per run when it has no visible focus indicator; returns the focus state. */
export async function noteFocusVisibility(ctx: Ctx, action: string, label: string, steps: readonly string[]): Promise<FocusState | undefined> {
  const keyboard = ctx.keyboard;
  if (keyboard === undefined) return undefined;
  const state = await ctx.session.focusState();
  if (state.selector === undefined || state.indicator !== "none" || keyboard.notVisible.has(state.selector)) return state;
  const element: ElementRef = { selector: state.selector, html: state.html ?? "" };
  keyboard.notVisible.add(state.selector);
  const index = ctx.push({ action, spoken: "", element, expected: "a visible focus indicator", result: "fail" });
  ctx.issues.push(
    makeIssue("popup-focus-not-visible", {
      message: `An element in ${label} has no visible focus indicator.`,
      element,
      expected: "a visible focus outline or style change",
      actual: "no outline, shadow or other style change when focused",
      stepsToReproduce: [...steps, `Press ${action.split(" ")[0] ?? "Tab"} until focus reaches ${state.selector}`, "Nothing shows which element has focus"],
      transcriptRefs: [index],
    }),
  );
  return state;
}

export interface PopupWalk {
  /** The control that opened the popup. */
  element: ElementRef;
  /** e.g. 'menu "Products"'. */
  label: string;
  /** Steps that open the popup. */
  steps: readonly string[];
  /** Focus is inside the open popup. */
  inside: () => Promise<boolean>;
  /** Press Tab once first when focus is still on the control that opened the popup. */
  enter: boolean;
  /** A keyboard way out is already known, so a Tab cycle is noted but not reported as a trap. */
  exitKnown?: boolean;
}

/**
 * Keyboard-only runs: Tabs through an open popup until focus leaves it, checking each element's focus indicator. When Tab cycles
 * inside, Shift+Tab and then Escape are tried; a trap is reported only when none of them gets out. Leaves the page changed.
 */
export async function walkPopup(ctx: Ctx, w: PopupWalk): Promise<void> {
  if (ctx.keyboard === undefined) return;
  const { session, push, issues } = ctx;
  const info = (action: string) => push({ action, spoken: "", element: w.element, result: "info" });
  if (w.enter && !(await w.inside())) await session.driver.press("Tab");
  if (!(await w.inside())) {
    info(`Focus did not move into ${w.label}; Tab walk not done`);
    return;
  }
  const ids = new Set<number>();
  const refs: number[] = [];
  let unknown = 0;
  const look = async (key: string): Promise<"left" | "repeat" | "new"> => {
    if (!(await w.inside())) return "left";
    const state = await noteFocusVisibility(ctx, `${key} in ${w.label}`, w.label, w.steps);
    // Body focus: Tab left the page.
    if (state === undefined || state.atStart) return "left";
    if (state.indicator === "unknown") unknown++;
    // Iframes, media and date inputs keep one id while Tab moves through their own stops.
    if (state.compound || state.id === undefined) return "new";
    if (ids.has(state.id)) return "repeat";
    ids.add(state.id);
    return "new";
  };
  let result = await look("Tab");
  let presses = 0;
  while (result === "new" && presses < MAX_POPUP_TABS) {
    await session.driver.press("Tab");
    presses++;
    result = await look("Tab");
  }
  if (unknown > 0) info(`Focus visibility could not be determined for ${unknown} stop${unknown === 1 ? "" : "s"} in ${w.label} (needs manual review)`);
  const walked = `Tab ${presses} time${presses === 1 ? "" : "s"} in ${w.label}`;
  if (result === "left") {
    push({ action: walked, spoken: "", element: w.element, expected: `Tab moves focus out of ${w.label}`, result: "pass" });
    return;
  }
  if (result === "new") {
    info(`Stopped after ${MAX_POPUP_TABS} Tab presses in ${w.label}`);
    return;
  }
  refs.push(info(`${walked}: focus came back to an element it already visited`));
  if (w.exitKnown === true) {
    info(`Tab cycles inside ${w.label} like a modal dialog; its Close button gets out`);
    return;
  }
  let left = false;
  for (let i = 0; i <= ids.size && !left; i++) {
    await session.driver.press("Shift+Tab");
    left = !(await w.inside());
  }
  if (left) {
    info(`Tab cycles inside ${w.label}; Shift+Tab leaves it`);
    return;
  }
  refs.push(info(`Shift+Tab ${ids.size + 1} times in ${w.label}`));
  await session.driver.press("Escape");
  if (!(await w.inside())) {
    info(`Tab cycles inside ${w.label}; Escape leaves it`);
    return;
  }
  refs.push(push({ action: `Escape in ${w.label}`, spoken: "", element: w.element, expected: `focus can leave ${w.label}`, result: "fail" }));
  issues.push(
    makeIssue("popup-keyboard-trap", {
      message: `Focus is trapped in ${w.label}: Tab, Shift+Tab and Escape all keep it inside.`,
      element: w.element,
      expected: `Tab, Shift+Tab or Escape moves focus out of ${w.label}`,
      actual: `focus keeps cycling through ${ids.size} element${ids.size === 1 ? "" : "s"}`,
      stepsToReproduce: [...w.steps, "Press Tab repeatedly, then Shift+Tab, then Escape", "Focus never leaves"],
      transcriptRefs: refs,
    }),
  );
}
