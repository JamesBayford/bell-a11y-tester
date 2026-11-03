import path from "node:path";

const pad = (n: number) => String(n).padStart(2, "0");
const stamp = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

// Story id, or host + path only: query strings can hold tokens.
export function runFolderName(url: string, storyId: string | undefined, now: Date): string {
  let label = storyId ?? "";
  if (label === "") {
    try {
      const u = new URL(url);
      label = u.protocol === "file:" ? path.basename(decodeURIComponent(u.pathname)) : `${u.hostname}${u.pathname}`;
    } catch {
      label = "page";
    }
  }
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "");
  return `${stamp(now)}_${slug === "" ? "page" : slug}`;
}
