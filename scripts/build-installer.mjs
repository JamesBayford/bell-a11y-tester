#!/usr/bin/env node
// Packages the release assets teammates install from (Windows only; run after `npm run build`):
//   dist/bell-a11y-helper.zip   prebuilt helper + production node_modules (no repo or npm needed)
//   dist/bell-a11y-setup.ps1    installer/updater (scripts/team-setup.ps1)
//   dist/bell-a11y-setup.cmd    double-click launcher that runs the latest bell-a11y-setup.ps1
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { zipDir } from "./zip-dir.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const staging = path.join(dist, "helper-staging");
const app = path.join(staging, "app");
const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));

const coreDist = path.join(root, "packages", "core", "dist");
const hostDist = path.join(root, "packages", "host", "dist");
for (const d of [coreDist, hostDist]) {
  if (!fs.existsSync(d)) throw new Error(`${d} is missing; run npm run build first.`);
}

const copyDist = (from, to) =>
  fs.cpSync(from, to, { recursive: true, filter: (src) => !src.endsWith(".tsbuildinfo") });

fs.rmSync(staging, { recursive: true, force: true });
fs.mkdirSync(app, { recursive: true });

// Pin the exact versions this build was tested with.
const corePkg = readJson(path.join(root, "packages", "core", "package.json"));
const installedVersion = (name) => readJson(path.join(root, "node_modules", name, "package.json")).version;
const dependencies = Object.fromEntries(
  [...Object.keys(corePkg.dependencies), "@guidepup/setup"].map((name) => [name, installedVersion(name)]),
);
fs.writeFileSync(
  path.join(app, "package.json"),
  `${JSON.stringify({ name: "bell-a11y-helper", version: corePkg.version, private: true, type: "module", dependencies }, null, 2)}\n`,
);

console.log("Installing production dependencies...");
execSync("npm install --omit=dev --no-audit --no-fund --ignore-scripts", { cwd: app, stdio: "inherit" });

// Added after npm install, which would otherwise prune it as extraneous.
const coreTarget = path.join(app, "node_modules", "@bell-a11y", "core");
copyDist(coreDist, path.join(coreTarget, "dist"));
const { name, version, type, main, types, exports } = corePkg;
fs.writeFileSync(path.join(coreTarget, "package.json"), `${JSON.stringify({ name, version, type, main, types, exports }, null, 2)}\n`);

const hostTarget = path.join(app, "packages", "host");
copyDist(hostDist, path.join(hostTarget, "dist"));
fs.writeFileSync(path.join(hostTarget, "package.json"), `${JSON.stringify({ type: "module" }, null, 2)}\n`);

const zip = path.join(dist, "bell-a11y-helper.zip");
console.log("Zipping helper...");
zipDir(app, zip);
fs.rmSync(staging, { recursive: true, force: true });

fs.copyFileSync(path.join(root, "scripts", "team-setup.ps1"), path.join(dist, "bell-a11y-setup.ps1"));
fs.copyFileSync(path.join(root, "scripts", "team-setup.cmd"), path.join(dist, "bell-a11y-setup.cmd"));

const mb = (fs.statSync(zip).size / 1024 / 1024).toFixed(1);
console.log(`Done: bell-a11y-helper.zip (${mb} MB), bell-a11y-setup.ps1, bell-a11y-setup.cmd in ${dist}`);
