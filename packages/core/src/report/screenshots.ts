import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import type { Issue } from "../types.js";

export interface ScreenshotOptions {
  /** Absolute report directory; PNGs are written to outDir/screenshots. */
  outDir: string;
  /** Default 40. */
  maxScreenshots?: number;
  /** CSS pixels around the element; default 16. */
  padding?: number;
  /** Default true. */
  maskInputs?: boolean;
}

const MAX_SCREENSHOTS = 40;
const PADDING = 16;
const DIR = "screenshots";
const OVERLAY_ID = "bell-a11y-highlight";
const RING = 4;
const FINGERPRINT = /^[0-9a-f]{16}$/;
// Masking covers form fields and embedded frames only; screenshots of authenticated pages may still show other personal data.
const MASK_SELECTOR =
  "input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]):not([type=reset]), textarea, select, " +
  "[contenteditable='' i], [contenteditable='true' i], [contenteditable='plaintext-only' i], " +
  // Frames are masked whole: locators do not reach into them and hosted payment/login fields live there.
  "iframe, frame, embed, object";

interface Placed {
  x: number;
  y: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Scrolls the element into view and draws the highlight; null if it is missing, invalid or has no size. */
function placeHighlight(page: Page, selector: string): Promise<Placed | null> {
  return page.evaluate(
    async ({ selector, id, ring }) => {
      let el: Element | null;
      try {
        el = document.querySelector(selector);
      } catch {
        return null;
      }
      if (el === null || !el.isConnected) return null;
      const first = el.getBoundingClientRect();
      if (first.width === 0 || first.height === 0) return null;
      // "instant" overrides CSS scroll-behavior: smooth, so the rect below is final.
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" as ScrollBehavior });
      // Timeout fallback: rAF never fires in a hidden tab.
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
        setTimeout(resolve, 100);
      });
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return null;
      document.getElementById(id)?.remove();
      const box = document.createElement("div");
      box.id = id;
      box.setAttribute("aria-hidden", "true");
      box.style.cssText = [
        "position:fixed",
        `left:${r.left - ring}px`,
        `top:${r.top - ring}px`,
        `width:${r.width + ring * 2}px`,
        `height:${r.height + ring * 2}px`,
        "display:block",
        "visibility:visible",
        "opacity:1",
        "transform:none",
        "box-sizing:border-box",
        "margin:0",
        "padding:0",
        "border:0",
        "background:transparent",
        "pointer-events:none",
        "z-index:2147483647",
        "outline:3px solid #d0021b",
        "outline-offset:2px",
        "box-shadow:0 0 0 2px #fff",
      ]
        .map((d) => `${d} !important`)
        .join(";");
      document.documentElement.appendChild(box);
      return { x: r.left, y: r.top, width: r.width, height: r.height, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight };
    },
    { selector, id: OVERLAY_ID, ring: RING },
  );
}

const removeHighlight = (page: Page) => page.evaluate((id) => document.getElementById(id)?.remove(), OVERLAY_ID).catch(() => {});

// Small elements get surrounding page context so a reader can tell where they are.
const MIN_CLIP = { width: 640, height: 320 };

// Grows [start, end) to at least `min` around its centre, shifted to stay within [0, limit].
function widen(start: number, end: number, min: number, limit: number): [number, number] {
  const size = Math.min(limit, Math.max(end - start, min));
  const lo = Math.min(Math.max(0, (start + end) / 2 - size / 2), limit - size);
  return [Math.max(0, lo), Math.max(0, lo) + size];
}

/** Element rect plus padding (at least MIN_CLIP), clamped to the viewport; null if nothing of it is on screen. */
function clipFor(p: Placed, padding: number) {
  const left0 = Math.max(0, p.x - padding);
  const top0 = Math.max(0, p.y - padding);
  const right0 = Math.min(p.viewportWidth, p.x + p.width + padding);
  const bottom0 = Math.min(p.viewportHeight, p.y + p.height + padding);
  if (right0 - left0 < 1 || bottom0 - top0 < 1) return null;
  const [left, right] = widen(left0, right0, MIN_CLIP.width, p.viewportWidth);
  const [top, bottom] = widen(top0, bottom0, MIN_CLIP.height, p.viewportHeight);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** Saves one highlighted PNG per fingerprint and returns copies of the issues with screenshotPath set where captured. */
export async function captureScreenshots(
  page: Page,
  issues: readonly Issue[],
  opts: ScreenshotOptions,
): Promise<{ issues: Issue[]; notes: string[] }> {
  const { outDir, maxScreenshots = MAX_SCREENSHOTS, padding = PADDING, maskInputs = true } = opts;
  if (typeof outDir !== "string" || !path.isAbsolute(outDir)) throw new Error("outDir must be an absolute path");
  if (!Number.isInteger(maxScreenshots) || maxScreenshots < 1) throw new Error("maxScreenshots must be a positive integer");
  if (!Number.isFinite(padding) || padding < 0) throw new Error("padding must be a non-negative number");
  const dir = path.join(outDir, DIR);
  await mkdir(dir, { recursive: true });

  const mask = maskInputs ? [page.locator(MASK_SELECTOR)] : [];
  const paths = new Map<string, string | null>();
  const out: Issue[] = [];
  let noElement = 0;
  let invalid = 0;
  let notFound = 0;
  let failed = 0;
  let captured = 0;
  let capped = false;

  const saved = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY })).catch(() => null);
  try {
    for (const issue of issues) {
      if (issue.element === undefined) {
        noElement++;
        out.push({ ...issue });
        continue;
      }
      const fp = issue.fingerprint;
      if (!FINGERPRINT.test(fp)) {
        invalid++;
        out.push({ ...issue });
        continue;
      }
      let rel = paths.get(fp);
      if (rel === undefined) {
        if (captured >= maxScreenshots) {
          capped = true;
          out.push({ ...issue });
          continue;
        }
        rel = null;
        try {
          const placed = await placeHighlight(page, issue.element.selector);
          const clip = placed === null ? null : clipFor(placed, padding);
          if (clip === null) {
            notFound++;
          } else {
            // animations: "disabled" fast-forwards running animations; acceptable because capture runs after the checks.
            await page.screenshot({
              path: path.join(dir, `${fp}.png`),
              clip,
              animations: "disabled",
              caret: "hide",
              mask,
              maskColor: "#5f6368",
              timeout: 5_000,
            });
            rel = `${DIR}/${fp}.png`;
            captured++;
          }
        } catch {
          failed++;
        } finally {
          await removeHighlight(page);
        }
        paths.set(fp, rel);
      }
      out.push(rel === null ? { ...issue } : { ...issue, screenshotPath: rel });
    }
  } finally {
    // Only the window scroll is restored; inner scroll containers moved by scrollIntoView stay moved.
    if (saved !== null) {
      await page
        .evaluate((s) => window.scrollTo({ left: s.x, top: s.y, behavior: "instant" as ScrollBehavior }), saved)
        .catch(() => {});
    }
  }

  const notes: string[] = [];
  if (noElement > 0) notes.push(`${count(noElement, "issue has", "issues have")} no element to capture`);
  if (invalid > 0) notes.push(`${count(invalid, "issue was", "issues were")} skipped (invalid fingerprint)`);
  if (notFound > 0) notes.push(`${count(notFound, "element was", "elements were")} not found or not visible on the page`);
  if (failed > 0) notes.push(`${count(failed, "screenshot", "screenshots")} failed`);
  if (capped) notes.push(`Stopped after ${maxScreenshots} screenshots`);
  return { issues: out, notes };
}
