import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { VERSION } from "./index.js";
import { toolVersion } from "./version.js";

const root = new URL("../../../", import.meta.url);
const versionOf = (rel: string) => (JSON.parse(readFileSync(new URL(rel, root), "utf8")) as { version: string }).version;

describe("VERSION", () => {
  it("is a semver string", () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/);
  });

  it("matches every package and the extension manifest (use scripts/set-version.mjs)", () => {
    for (const rel of ["packages/core/package.json", "packages/cli/package.json", "packages/host/package.json", "packages/extension/package.json", "packages/extension/manifest.json"]) {
      expect([rel, versionOf(rel)]).toEqual([rel, VERSION]);
    }
  });

  it("adds the build commit from build-info.json and falls back to the plain version", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bell-ver-"));
    try {
      const file = path.join(dir, "build-info.json");
      const url = pathToFileURL(file);
      expect(toolVersion(url)).toBe(VERSION);
      writeFileSync(file, JSON.stringify({ commit: "af1cc3f", modified: false }));
      expect(toolVersion(url)).toBe(`${VERSION}+af1cc3f`);
      writeFileSync(file, JSON.stringify({ commit: "af1cc3f", modified: true }));
      expect(toolVersion(url)).toBe(`${VERSION}+af1cc3f.modified`);
      writeFileSync(file, JSON.stringify({ commit: "<b>x</b>" }));
      expect(toolVersion(url)).toBe(VERSION);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
