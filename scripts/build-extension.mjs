#!/usr/bin/env node
// Zips packages/extension into dist/bell-a11y-extension.zip (files at the zip root). Windows only.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { zipDir } from "./zip-dir.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(root, "dist");
const outputFile = path.join(distDir, "bell-a11y-extension.zip");

fs.mkdirSync(distDir, { recursive: true });
zipDir(path.join(root, "packages", "extension"), outputFile);
console.log(`Extension packaged: ${outputFile} (${(fs.statSync(outputFile).size / 1024).toFixed(1)} KB)`);
