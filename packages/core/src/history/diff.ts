import { CHECK_IDS, type CheckId, type CheckResult, type HistoryStatus, type Issue, type RunResult } from "../types.js";
import { historyKey } from "./historyKey.js";

export interface RunDiff {
  compared: boolean;
  previousStartedAt?: string;
  /** Status of current issues in compared checks; issues in other checks, or possibly beyond the previous run's cap, have no entry. */
  byFingerprint: Record<string, Exclude<HistoryStatus, "fixed">>;
  /** Issues from the previous run that are gone now, from checks completed in both runs. */
  fixed: Issue[];
  /** Checks present in either run that were not completed in both. */
  notCompared: CheckId[];
  /** Issues left uncompared because of rule caps: gone now but capped in the current run, or new but capped in the previous run; set when > 0. */
  cappedNotCompared?: number;
  counts: { new: number; stillOpen: number; fixed: number };
}

// Read from disk for the previous run, so type-guarded.
function cappedRules(result: CheckResult): string[] {
  const raw: unknown = result.cappedRules;
  return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string") : [];
}

function byCheck(run: RunResult): Map<CheckId, CheckResult> {
  const map = new Map<CheckId, CheckResult>();
  for (const result of run.results) if (!map.has(result.checkId)) map.set(result.checkId, result);
  return map;
}

export function diffRuns(current: RunResult, previous: RunResult | undefined): RunDiff {
  // Links caps can still show spurious new/fixed entries; only rules listed in cappedRules are guarded.
  const diff: RunDiff = {
    compared: false,
    byFingerprint: Object.create(null) as Record<string, Exclude<HistoryStatus, "fixed">>,
    fixed: [],
    notCompared: [],
    counts: { new: 0, stillOpen: 0, fixed: 0 },
  };
  if (previous === undefined || historyKey(current.meta) !== historyKey(previous.meta)) return diff;
  diff.compared = true;
  diff.previousStartedAt = previous.meta.startedAt;

  const now = byCheck(current);
  const before = byCheck(previous);
  let cappedNotCompared = 0;
  for (const checkId of CHECK_IDS) {
    const cur = now.get(checkId);
    const prev = before.get(checkId);
    if (cur === undefined && prev === undefined) continue;
    if (cur?.status !== "completed" || prev?.status !== "completed") {
      diff.notCompared.push(checkId);
      continue;
    }
    const previousFingerprints = new Set(prev.issues.map((issue) => issue.fingerprint));
    const cappedBefore = new Set(cappedRules(prev));
    const currentFingerprints = new Set<string>();
    for (const issue of cur.issues) {
      if (currentFingerprints.has(issue.fingerprint)) continue;
      currentFingerprints.add(issue.fingerprint);
      if (previousFingerprints.has(issue.fingerprint)) {
        diff.byFingerprint[issue.fingerprint] = "still-open";
        diff.counts.stillOpen++;
      } else if (cappedBefore.has(issue.ruleId)) {
        cappedNotCompared++;
      } else {
        diff.byFingerprint[issue.fingerprint] = "new";
        diff.counts.new++;
      }
    }
    const cappedNow = new Set(cappedRules(cur));
    const fixedFingerprints = new Set<string>();
    for (const issue of prev.issues) {
      if (currentFingerprints.has(issue.fingerprint) || fixedFingerprints.has(issue.fingerprint)) continue;
      fixedFingerprints.add(issue.fingerprint);
      if (cappedNow.has(issue.ruleId)) cappedNotCompared++;
      else diff.fixed.push(issue);
    }
  }
  if (cappedNotCompared > 0) diff.cappedNotCompared = cappedNotCompared;
  diff.counts.fixed = diff.fixed.length;
  return diff;
}
