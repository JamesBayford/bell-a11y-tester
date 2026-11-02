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

export function historyKey(meta: Pick<RunMeta, "url" | "scope" | "storyId" | "storyVariant" | "component">): string {
  // Suffixes only when set, so keys of earlier runs are unchanged.
  const story = meta.storyId === undefined ? "" : `\nstory:${meta.storyId}`;
  const variant = meta.storyVariant === undefined ? "" : `\nvariant:${meta.storyVariant}`;
  const component = meta.component === true ? "\ncomponent" : "";
  return createHash("sha256")
    .update(`${normalizedUrl(meta.url)}\n${meta.scope ?? ""}${story}${variant}${component}`)
    .digest("hex")
    .slice(0, 24);
}
