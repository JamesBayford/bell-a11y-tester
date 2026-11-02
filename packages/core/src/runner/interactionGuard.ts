import type { Page, Request, Route } from "playwright";

export interface InteractionGuardState {
  /** Set when a top-level navigation was aborted; callers reset it per probe. */
  navigationBlocked: boolean;
  /** Non-GET/HEAD requests aborted; callers reset it per probe. */
  requestsBlocked: number;
  /** While true, top-level navigations (restoring the page) go through; non-GET/HEAD requests are still aborted. */
  allowNavigation: boolean;
  /** Re-applies the in-page setup (links and forms target _self, window.open stubbed); needed after every reload. */
  retarget(): Promise<void>;
}

/** Runs fn with non-GET/HEAD requests and (unless allowed) top-level navigations blocked; the guard is always removed. */
export async function withInteractionGuard<T>(page: Page, fn: (state: InteractionGuardState) => Promise<T>): Promise<T> {
  const state: InteractionGuardState = {
    navigationBlocked: false,
    requestsBlocked: 0,
    allowNavigation: false,
    retarget: () =>
      page.evaluate(() => {
        // Popups' first request can't be routed (noopener), so keep navigations in this tab where the guard blocks them.
        document.querySelectorAll("base[target]").forEach((b) => b.removeAttribute("target"));
        document.querySelectorAll("form, a[target], area[target]").forEach((el) => el.setAttribute("target", "_self"));
        document.querySelectorAll("[formtarget]").forEach((b) => b.removeAttribute("formtarget"));
        window.open = () => null;
      }),
  };
  const guard = async (route: Route, request: Request) => {
    let mainNavigation = false;
    try {
      // Any top-level navigation, including popups opened by target=_blank or window.open.
      mainNavigation = request.isNavigationRequest() && request.frame().parentFrame() === null;
    } catch {
      // Service worker requests have no frame.
    }
    const method = request.method();
    const blockNavigation = mainNavigation && !state.allowNavigation;
    const blockRequest = method !== "GET" && method !== "HEAD";
    if (blockNavigation) state.navigationBlocked = true;
    if (blockRequest) state.requestsBlocked++;
    // "aborted" (net::ERR_ABORTED) leaves the current document in place instead of an error page.
    if (blockNavigation || blockRequest) await route.abort("aborted").catch(() => undefined);
    else await route.continue().catch(() => undefined);
  };

  // Service workers are blocked in withSession, so every request reaches this route.
  await page.context().route("**/*", guard);
  try {
    await state.retarget();
    return await fn(state);
  } finally {
    await page.context().unroute("**/*", guard);
  }
}
