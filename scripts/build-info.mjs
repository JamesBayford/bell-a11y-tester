// Records which commit a build came from, so every report can be traced to its code.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const git = (...args) => {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};
const commit = git("rev-parse", "--short", "HEAD");
const modified = git("status", "--porcelain", "--untracked-files=no") !== "";
const info = commit === "" ? {} : { commit, modified };
writeFileSync(new URL("../packages/core/dist/build-info.json", import.meta.url), `${JSON.stringify(info)}\n`);
console.log(`Build info: ${commit === "" ? "no git commit" : `${commit}${modified ? " (with uncommitted changes)" : ""}`}`);
