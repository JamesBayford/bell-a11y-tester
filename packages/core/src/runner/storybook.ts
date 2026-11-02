const DOCS_ERROR = "Storybook docs pages are not supported; open the story itself (path=/story/...).";
const STORY_PATH = /^\/story\/([^/]+)$/;
const STORY_ID = /^[a-z0-9][\w.-]*(?:--[\w.-]+)?$/i;
const MAX_STORY_ID = 200;

// Raw (still percent-encoded) values, so Storybook's args syntax (: ; !) is copied byte-for-byte.
function rawParam(search: string, name: string): string | undefined {
  for (const pair of search.replace(/^\?/, "").split("&")) {
    const eq = pair.indexOf("=");
    if ((eq === -1 ? pair : pair.slice(0, eq)) === name) return eq === -1 ? "" : pair.slice(eq + 1);
  }
  return undefined;
}

const isStoryId = (id: string) => id.length <= MAX_STORY_ID && STORY_ID.test(id);

// Raw args and globals; undefined when the URL has neither.
function storyVariant(search: string): string | undefined {
  const parts: string[] = [];
  for (const name of ["args", "globals"]) {
    const value = rawParam(search, name);
    if (value !== undefined && value !== "") parts.push(`${name}=${value}`);
  }
  return parts.length === 0 ? undefined : parts.join("&");
}

export interface StorybookTarget {
  url: string;
  storyId: string;
  /** Raw args and globals; may hold page data, so only a hash of it is stored. */
  variant?: string;
}

/** Maps a Storybook manager or iframe story URL to the story's iframe page; null for other URLs. Throws for docs pages. */
export function resolveStorybookUrl(url: string): StorybookTarget | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!["http:", "https:", "file:"].includes(parsed.protocol)) return null;
  const variant = storyVariant(parsed.search);

  if (parsed.pathname.endsWith("/iframe.html")) {
    const id = parsed.searchParams.get("id");
    if (id === null || !isStoryId(id)) return null;
    if (parsed.searchParams.get("viewMode") === "docs") throw new Error(DOCS_ERROR);
    return { url, storyId: id, ...(variant !== undefined && { variant }) };
  }

  const storyPath = parsed.searchParams.get("path");
  if (storyPath === null) return null;
  if (storyPath.startsWith("/docs/")) throw new Error(DOCS_ERROR);
  const storyId = STORY_PATH.exec(storyPath)?.[1];
  if (storyId === undefined || !isStoryId(storyId)) return null;
  const dir = parsed.pathname.slice(0, parsed.pathname.lastIndexOf("/") + 1);
  let query = `id=${encodeURIComponent(storyId)}&viewMode=story`;
  for (const name of ["args", "globals"]) {
    const value = rawParam(parsed.search, name);
    if (value !== undefined) query += `&${name}=${value}`;
  }
  return { url: `${parsed.protocol}//${parsed.host}${dir}iframe.html?${query}`, storyId, ...(variant !== undefined && { variant }) };
}
