import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RUN_SCHEMA_VERSION, type RunResult } from "../types.js";
import { historyKey } from "./historyKey.js";
import { loadPreviousRun, saveRun } from "./store.js";

const URL_A = "https://www.bell.ca/plans";

function makeRun(startedAt: string, url = URL_A, scope?: string): RunResult {
  return {
    schemaVersion: RUN_SCHEMA_VERSION,
    meta: {
      toolVersion: "0.1.0",
      url,
      scope,
      checks: ["headings"],
      screenReader: { name: "NVDA", version: "2026.2" },
      browser: { name: "chromium", version: "1" },
      startedAt,
      finishedAt: startedAt,
    },
    results: [{ checkId: "headings", status: "completed", transcript: [], issues: [] }],
  };
}

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "bell-history-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("saveRun", () => {
  it("writes <key>/<timestamp>.json with the run contents", async () => {
    const run = makeRun("2026-10-30T14:05:09.123Z");
    const file = await saveRun(dir, run);
    expect(file).toBe(join(dir, historyKey(run.meta), "2026-10-30T14-05-09-123Z.json"));
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(JSON.parse(JSON.stringify(run)));
  });

  it("leaves no .tmp file behind", async () => {
    const run = makeRun("2026-10-30T14:05:09.123Z");
    await saveRun(dir, run);
    expect(await readdir(join(dir, historyKey(run.meta)))).toEqual(["2026-10-30T14-05-09-123Z.json"]);
  });

  it("rejects a relative directory", async () => {
    await expect(saveRun("history", makeRun("2026-10-30T14:05:09.123Z"))).rejects.toThrow(/absolute/);
  });

  it("rejects an invalid startedAt", async () => {
    await expect(saveRun(dir, makeRun("not a date"))).rejects.toThrow(/startedAt/);
    expect(await readdir(dir)).toEqual([]);
  });

  it("rejects a startedAt year outside 0000-9999", async () => {
    await expect(saveRun(dir, makeRun("+010000-01-01T00:00:00.000Z"))).rejects.toThrow(/startedAt/);
    await expect(saveRun(dir, makeRun("-000001-01-01T00:00:00.000Z"))).rejects.toThrow(/startedAt/);
    expect(await readdir(dir)).toEqual([]);
  });

  it("ignores non-run files and leftover .tmp files when pruning", async () => {
    const keyDir = join(dir, historyKey({ url: URL_A }));
    await mkdir(keyDir, { recursive: true });
    const leftover = "2026-09-01T00-00-00-000Z.json.123.abc.tmp";
    await writeFile(join(keyDir, "notes.txt"), "keep", "utf8");
    await writeFile(join(keyDir, leftover), "{}", "utf8");
    for (const day of ["01", "02", "03"]) {
      await saveRun(dir, makeRun(`2026-10-${day}T00:00:00.000Z`), { maxRunsPerKey: 2 });
    }
    expect((await readdir(keyDir)).sort()).toEqual(
      ["2026-10-02T00-00-00-000Z.json", "2026-10-03T00-00-00-000Z.json", leftover, "notes.txt"].sort(),
    );
  });

  it("prunes to maxRunsPerKey keeping the newest", async () => {
    const run = makeRun("2026-10-01T00:00:00.000Z");
    for (const day of ["01", "02", "03", "04"]) {
      await saveRun(dir, makeRun(`2026-10-${day}T00:00:00.000Z`), { maxRunsPerKey: 2 });
    }
    expect((await readdir(join(dir, historyKey(run.meta)))).sort()).toEqual([
      "2026-10-03T00-00-00-000Z.json",
      "2026-10-04T00-00-00-000Z.json",
    ]);
  });
});

describe("loadPreviousRun", () => {
  it("returns undefined when the directory is missing", async () => {
    const meta = makeRun("2026-10-30T00:00:00.000Z").meta;
    expect(await loadPreviousRun(join(dir, "does-not-exist"), meta)).toBeUndefined();
    expect(await loadPreviousRun(dir, meta)).toBeUndefined();
  });

  it("rejects a relative directory", async () => {
    await expect(loadPreviousRun("history", makeRun("2026-10-30T00:00:00.000Z").meta)).rejects.toThrow(/absolute/);
  });

  it("returns the latest run strictly before startedAt and ignores later ones", async () => {
    await saveRun(dir, makeRun("2026-10-01T00:00:00.000Z"));
    await saveRun(dir, makeRun("2026-10-02T00:00:00.000Z"));
    await saveRun(dir, makeRun("2026-10-03T00:00:00.000Z"));
    await saveRun(dir, makeRun("2026-10-04T00:00:00.000Z"));
    const previous = await loadPreviousRun(dir, makeRun("2026-10-03T00:00:00.000Z").meta);
    expect(previous?.meta.startedAt).toBe("2026-10-02T00:00:00.000Z");
  });

  it("does not mix runs for another URL or scope", async () => {
    await saveRun(dir, makeRun("2026-10-01T00:00:00.000Z", "https://www.bell.ca/internet"));
    await saveRun(dir, makeRun("2026-10-01T00:00:00.000Z", URL_A, "#main"));
    expect(await loadPreviousRun(dir, makeRun("2026-10-30T00:00:00.000Z").meta)).toBeUndefined();
  });

  it.each(["keyboardOnly", "lite"] as const)("finds the previous %s run and keeps it apart from full runs", async (flag) => {
    const flagged = (startedAt: string): RunResult => {
      const run = makeRun(startedAt);
      return { ...run, meta: { ...run.meta, [flag]: true } };
    };
    await saveRun(dir, makeRun("2026-10-02T00:00:00.000Z"));
    await saveRun(dir, flagged("2026-10-01T00:00:00.000Z"));
    const previous = await loadPreviousRun(dir, flagged("2026-10-30T00:00:00.000Z").meta);
    expect(previous?.meta.startedAt).toBe("2026-10-01T00:00:00.000Z");
    expect(previous?.meta[flag]).toBe(true);
    const full = await loadPreviousRun(dir, makeRun("2026-10-30T00:00:00.000Z").meta);
    expect(full?.meta.startedAt).toBe("2026-10-02T00:00:00.000Z");
  });

  it("skips corrupt JSON, other schema versions and mismatched keys", async () => {
    await saveRun(dir, makeRun("2026-10-01T00:00:00.000Z"));
    const keyDir = join(dir, historyKey({ url: URL_A }));
    await mkdir(keyDir, { recursive: true });
    await writeFile(join(keyDir, "2026-10-02T00-00-00-000Z.json"), "{not json", "utf8");
    const otherSchema = { ...makeRun("2026-10-03T00:00:00.000Z"), schemaVersion: 2 };
    await writeFile(join(keyDir, "2026-10-03T00-00-00-000Z.json"), JSON.stringify(otherSchema), "utf8");
    const otherKey = makeRun("2026-10-04T00:00:00.000Z", "https://www.bell.ca/internet");
    await writeFile(join(keyDir, "2026-10-04T00-00-00-000Z.json"), JSON.stringify(otherKey), "utf8");
    await writeFile(join(keyDir, "2026-10-05T00-00-00-000Z.json"), "null", "utf8");

    const previous = await loadPreviousRun(dir, makeRun("2026-10-30T00:00:00.000Z").meta);
    expect(previous?.meta.startedAt).toBe("2026-10-01T00:00:00.000Z");
  });

  const validIssue = { ruleId: "heading-empty", checkId: "headings", fingerprint: "abc" };
  const validResult = { checkId: "headings", status: "completed", transcript: [] };
  it.each([
    ["results [null]", [null]],
    ["issues missing", [{ ...validResult }]],
    ["issues 'x'", [{ ...validResult, issues: "x" }]],
    ["issue null", [{ ...validResult, issues: [null] }]],
    ["issue without fingerprint", [{ ...validResult, issues: [{ ruleId: "heading-empty", checkId: "headings" }] }]],
    ["issue without ruleId", [{ ...validResult, issues: [{ checkId: "headings", fingerprint: "abc" }] }]],
    ["issue without checkId", [{ ...validResult, issues: [{ ruleId: "heading-empty", fingerprint: "abc" }] }]],
    ["unknown checkId", [{ ...validResult, checkId: "nope", issues: [validIssue] }]],
    ["bad status", [{ ...validResult, status: "done", issues: [validIssue] }]],
  ])("skips a run with %s and returns the previous valid run", async (_label, results) => {
    await saveRun(dir, makeRun("2026-10-01T00:00:00.000Z"));
    const keyDir = join(dir, historyKey({ url: URL_A }));
    const bad = { ...makeRun("2026-10-02T00:00:00.000Z"), results };
    await writeFile(join(keyDir, "2026-10-02T00-00-00-000Z.json"), JSON.stringify(bad), "utf8");

    const previous = await loadPreviousRun(dir, makeRun("2026-10-30T00:00:00.000Z").meta);
    expect(previous?.meta.startedAt).toBe("2026-10-01T00:00:00.000Z");
  });

  it("accepts a run whose results carry valid issues", async () => {
    const keyDir = join(dir, historyKey({ url: URL_A }));
    await mkdir(keyDir, { recursive: true });
    const good = { ...makeRun("2026-10-01T00:00:00.000Z"), results: [{ ...validResult, issues: [validIssue] }] };
    await writeFile(join(keyDir, "2026-10-01T00-00-00-000Z.json"), JSON.stringify(good), "utf8");
    const previous = await loadPreviousRun(dir, makeRun("2026-10-30T00:00:00.000Z").meta);
    expect(previous?.results[0]?.issues[0]?.fingerprint).toBe("abc");
  });

  it("rejects an invalid startedAt", async () => {
    await expect(loadPreviousRun(dir, makeRun("not a date").meta)).rejects.toThrow(/startedAt/);
  });

  it("rejects a startedAt year outside 0000-9999", async () => {
    await expect(loadPreviousRun(dir, makeRun("+010000-01-01T00:00:00.000Z").meta)).rejects.toThrow(/startedAt/);
  });
});
