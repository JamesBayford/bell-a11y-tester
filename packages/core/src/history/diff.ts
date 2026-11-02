import { CHECK_IDS, type CheckId, type CheckResult, type HistoryStatus, type Issue, type RunResult } from "../types.js";
import { historyKey } from "./historyKey.js";

export interface RunDiff {
  compared: boolean;
  previousStartedAt?: string;
  /** Status of current issues in compared checks; issues in other checks have no entry. */
  byFingerprint: Record<string, Exclude<HistoryStatus, "fixed">>;
  /** Issues from the previous run that are gone now, from checks completed in both runs. */
  fixed: Issue[];
  /** Checks present in either run that were not completed in both. */
  notCompared: CheckId[];
  counts: { new: number; stillOpen: number; fixed: number };
}

function byCheck(run: RunResult): Map<CheckId, CheckResult> {
  const map = new Map<CheckId, CheckResult>();
  for (const result of run.results) if (!map.has(result.checkId)) map.set(result.checkId, result);
  return map;
}

export function diffRuns(current: RunResult, previous: RunResult | undefined): RunDiff {
  // Checks with capped results (e.g. axe maxNodesPerRule, links caps) can show spurious new/fixed entries.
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
  for (const checkId of CHECK_IDS) {
    const cur = now.get(checkId);
    const prev = before.get(checkId);
    if (cur === undefined && prev === undefined) continue;
    if (cur?.status !== "completed" || prev?.status !== "completed") {
      diff.notCompared.push(checkId);
      continue;
    }
    const previousFingerprints = new Set(prev.issues.map((issue) => issue.fingerprint));
    const currentFingerprints = new Set<string>();
    for (const issue of cur.issues) {
      if (currentFingerprints.has(issue.fingerprint)) continue;
      currentFingerprints.add(issue.fingerprint);
      if (previousFingerprints.has(issue.fingerprint)) {
        diff.byFingerprint[issue.fingerprint] = "still-open";
        diff.counts.stillOpen++;
      } else {
        diff.byFingerprint[issue.fingerprint] = "new";
        diff.counts.new++;
      }
    }
    const fixedFingerprints = new Set<string>();
    for (const issue of prev.issues) {
      if (currentFingerprints.has(issue.fingerprint) || fixedFingerprints.has(issue.fingerprint)) continue;
      fixedFingerprints.add(issue.fingerprint);
      diff.fixed.push(issue);
    }
  }
  diff.counts.fixed = diff.fixed.length;
  return diff;
}
