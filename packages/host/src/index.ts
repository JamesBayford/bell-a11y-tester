#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NvdaDriver, runAudit, validateAuditOptions } from "@bell-a11y/core";
import { createHost } from "./host.js";
import { createFrameReader, encodeFrame, FrameError } from "./protocol.js";

// stdout carries the native messaging frames; any stray console output would corrupt them.
const toStderr = (...args: unknown[]) => process.stderr.write(`${args.map(String).join(" ")}\n`);
console.log = toStderr;
console.info = toStderr;
console.debug = toStderr;
console.warn = toStderr;

const here = path.dirname(fileURLToPath(import.meta.url));
const reportsDir = process.env.BELL_A11Y_REPORTS_DIR ?? path.resolve(here, "../../../reports");

function send(message: unknown): void {
  let frame: Buffer;
  try {
    frame = encodeFrame(message);
  } catch (error) {
    toStderr(`dropped outgoing message: ${error instanceof Error ? error.message : "unknown"}`);
    frame = encodeFrame({ type: "error", message: "Result too large to send to the extension." });
  }
  process.stdout.write(frame);
}

const host = createHost({
  runAudit,
  validate: validateAuditOptions,
  createDriver: () => new NvdaDriver(),
  send,
  log: toStderr,
  reportsDir,
  now: () => new Date(),
});

const pending = new Set<Promise<void>>();
const read = createFrameReader((message) => {
  const p = host.handle(message).finally(() => pending.delete(p));
  pending.add(p);
});

process.stdin.on("data", (chunk: Buffer) => {
  try {
    read(chunk);
  } catch (error) {
    toStderr(error instanceof FrameError ? error.message : "Unreadable input.");
    process.exit(1);
  }
});

// Chrome closed the connection: finish the current run so NVDA and the browser shut down cleanly.
process.stdin.on("end", () => {
  void Promise.allSettled([...pending]).then(() => process.exit(0));
});
