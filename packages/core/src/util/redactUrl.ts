// Query strings and fragments can carry tokens, so they never reach error messages or reports.
export function redactUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "an unparseable URL";
  }
  if (url.protocol === "http:" || url.protocol === "https:") return `${url.origin}${url.pathname}`;
  if (url.protocol === "file:") return `file://${url.pathname}`;
  return url.protocol;
}
