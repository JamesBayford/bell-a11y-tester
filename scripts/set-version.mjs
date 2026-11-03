// Usage: node scripts/set-version.mjs 0.3.0  — sets the same version in every part of the tool.
import { readFileSync, writeFileSync } from "node:fs";

const version = process.argv[2] ?? "";
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error("Usage: node scripts/set-version.mjs <major.minor.patch>");
  process.exit(2);
}
const root = new URL("../", import.meta.url);
const PACKAGES = ["core", "cli", "host", "extension"];

const editJson = (rel, edit) => {
  const file = new URL(rel, root);
  const json = JSON.parse(readFileSync(file, "utf8"));
  edit(json);
  writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
};

for (const p of PACKAGES) editJson(`packages/${p}/package.json`, (j) => (j.version = version));
editJson("packages/extension/manifest.json", (j) => (j.version = version));
editJson("package-lock.json", (j) => {
  for (const p of PACKAGES) {
    const entry = j.packages?.[`packages/${p}`];
    if (entry !== undefined) entry.version = version;
  }
});
const versionTs = new URL("packages/core/src/version.ts", root);
writeFileSync(versionTs, readFileSync(versionTs, "utf8").replace(/VERSION = "[^"]*"/, `VERSION = "${version}"`));
console.log(`Version set to ${version}`);
