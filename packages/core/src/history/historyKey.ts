import { createHash } from "node:crypto";
import type { RunMeta } from "../types.js";
import { redactUrl } from "../util/redactUrl.js";

function normalizedUrl(url: string): string {
  const redacted = redactUrl(url);
  let parsed: URL;
  try {
    parsed = new URL(redacted);
  } catch {
    return redacted;
  }
  const path = parsed.pathname.length > 1 && parsed.pathname.endsWith("/") ? parsed.pathname.slice(0, -1) : parsed.pathname;
  if (parsed.protocol === "http:" || parsed.protocol === "https:") return `${parsed.origin.toLowerCase()}${path}`;
  if (parsed.protocol === "file:") {
    return `file://${path.replace(/^\/([A-Za-z]):/, (_match, drive: string) => `/${drive.toLowerCase()}:`)}`;
  }
  return redacted;
}

const TRACKING_PARAMS = new Set(["gclid", "fbclid", "msclkid", "mc_cid", "mc_eid", "_ga", "_gl", "yclid"]);

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Hash of the URL's query without tracking params, order-independent; undefined when nothing is left. */
export function queryHash(url: string): string | undefined {
  let params: URLSearchParams;
  try {
    params = new URL(url).searchParams;
  } catch {
    return undefined;
  }
  const kept = [...params]
    .filter(([key]) => !key.toLowerCase().startsWith("utm_") && !TRACKING_PARAMS.has(key.toLowerCase()))
    .sort(([ak, av], [bk, bv]) => compare(ak, bk) || compare(av, bv));
  if (kept.length === 0) return undefined;
  return createHash("sha256").update(new URLSearchParams(kept).toString()).digest("hex").slice(0, 12);
}

export function historyKey(
  meta: Pick<RunMeta, "url" | "scope" | "storyId" | "storyVariant" | "queryHash" | "component" | "keyboardOnly" | "lite">,
): string {
  // Suffixes only when set, so keys of earlier runs are unchanged.
  const story = meta.storyId === undefined ? "" : `\nstory:${meta.storyId}`;
  const variant = meta.storyVariant === undefined ? "" : `\nvariant:${meta.storyVariant}`;
  const query = meta.queryHash === undefined ? "" : `\nquery:${meta.queryHash}`;
  const component = meta.component === true ? "\ncomponent" : "";
  // Keyboard-only runs drop announcement rules, so comparing with an NVDA run would show those as fixed.
  const keyboard = meta.keyboardOnly === true ? "\nkeyboard" : "";
  // Lite has no reverse walk, so comparing with a full run would show reverse-order issues as fixed.
  const lite = meta.lite === true ? "\nlite" : "";
  return createHash("sha256")
    .update(`${normalizedUrl(meta.url)}\n${meta.scope ?? ""}${story}${variant}${query}${component}${keyboard}${lite}`)
    .digest("hex")
    .slice(0, 24);
}
