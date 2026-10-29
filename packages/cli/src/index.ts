#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { VERSION } from "@bell-a11y/core";

export function main(argv: string[]): { code: number; output: string } {
  if (argv.includes("--version")) {
    return { code: 0, output: `bell-a11y ${VERSION}` };
  }
  return { code: 1, output: "Usage: bell-a11y --version" };
}

// realpath so npm's bin symlinks/shims still match this module
const entry = process.argv[1];
if (entry && realpathSync(entry) === fileURLToPath(import.meta.url)) {
  const { code, output } = main(process.argv.slice(2));
  (code === 0 ? console.log : console.error)(output);
  process.exit(code);
}
