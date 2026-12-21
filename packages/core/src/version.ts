import { readFileSync } from "node:fs";

export const VERSION = "0.9.0";

/** Version plus the commit it was built from (semver build metadata), e.g. "0.2.0+af1cc3f". */
export function toolVersion(infoUrl: URL = new URL("./build-info.json", import.meta.url)): string {
  try {
    const info = JSON.parse(readFileSync(infoUrl, "utf8")) as { commit?: unknown; modified?: unknown };
    if (typeof info.commit !== "string" || !/^[0-9a-f]{4,40}$/.test(info.commit)) return VERSION;
    return `${VERSION}+${info.commit}${info.modified === true ? ".modified" : ""}`;
  } catch {
    return VERSION;
  }
}

export const TOOL_VERSION = toolVersion();
