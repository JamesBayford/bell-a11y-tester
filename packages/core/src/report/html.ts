import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { SEVERITIES, type CheckResult, type Outcome, type Severity, type TranscriptStep } from "../types.js";
import { redactUrl } from "../util/redactUrl.js";
import {
  AUTOMATED_LIMITS_NOTE,
  NO_ISSUES_FOUND_LABEL,
  type CriterionRow,
  type CriterionStatus,
  type FixedIssue,
  type ReportIssue,
  type ReportModel,
} from "./model.js";

export interface RenderOptions {
  /** Keyed by issue screenshotPath. */
  screenshots?: ReadonlyMap<string, Uint8Array>;
}

const SCREENSHOT_PATH = /^screenshots\/[0-9a-f]{16}\.png$/;
const CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

const STATUS_LABEL: Record<CriterionStatus, string> = {
  fail: "Fail",
  "needs-review": "Needs manual review",
  "no-issues-found": NO_ISSUES_FOUND_LABEL,
  "not-checked": "Not checked (manual review needed)",
  "always-satisfied": "Always satisfied (obsolete criterion, see WCAG 2.1 errata)",
};
const OUTCOME_LABEL: Record<Outcome, string> = { fail: "Fail", "needs-review": "Needs manual review", advisory: "Advisory" };
const SEVERITY_LABEL: Record<Severity, string> = { critical: "Critical", serious: "Serious", moderate: "Moderate", minor: "Minor" };
const HISTORY_LABEL: Record<NonNullable<ReportIssue["history"]>, string> = { new: "New since last run", "still-open": "Still open" };
const CHECK_STATUS_LABEL: Record<CheckResult["status"], string> = { completed: "Completed", errored: "Errored", skipped: "Skipped" };
const STEP_RESULT_LABEL: Record<TranscriptStep["result"], string> = { pass: "As expected", fail: "Not as expected", info: "Info" };

// Colours chosen for at least 4.5:1 contrast against their backgrounds.
const STYLE = `
body{font-family:system-ui,"Segoe UI",Roboto,sans-serif;line-height:1.5;color:#1a1a1a;background:#fff;margin:0;padding:0 1rem;overflow-wrap:anywhere}
main{display:block;max-width:72rem;margin:0 auto;padding:1rem 0 3rem}
a{color:#0b57d0}
a:focus-visible,main:focus-visible{outline:3px solid #1a1a1a;outline-offset:2px}
.skip{position:absolute;left:-10000px;top:0;background:#fff;padding:.5rem}
.skip:focus{left:1rem}
.note{border-left:4px solid #5c4400;background:#fff8e1;padding:.5rem .75rem}
.alert{border:2px solid #8a0010;background:#fde7e9;padding:.25rem 1rem}
table{border-collapse:collapse;width:100%}
th,td{border:1px solid #767676;padding:.25rem .5rem;text-align:left;vertical-align:top}
caption{text-align:left;font-weight:600;padding:.5rem 0}
.status,.badge{display:inline-block;padding:0 .4rem;border:1px solid currentColor;border-radius:3px}
.status-fail,.outcome-fail{color:#8a0010;background:#fde7e9}
.status-needs-review,.outcome-needs-review{color:#5c4400;background:#fff4ce}
.status-no-issues-found{color:#0d5223;background:#e6f4ea}
.issue{border-top:1px solid #767676;margin-top:1.5rem}
dt{font-weight:600}
dd{margin:0 0 .5rem 1rem}
pre{white-space:pre-wrap;word-break:break-all;background:#f3f3f3;padding:.5rem;margin:0}
img{max-width:100%;height:auto;border:1px solid #767676}
`;

class Safe {
  constructor(readonly text: string) {}
}
type Part = Safe | string | number | undefined | false | readonly Part[];

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function esc(value: string | number): string {
  return String(value).replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c);
}

function part(value: Part): string {
  if (value === undefined || value === false) return "";
  if (value instanceof Safe) return value.text;
  if (typeof value === "string" || typeof value === "number") return esc(value);
  return value.map(part).join("");
}

// Every interpolated value is escaped unless it is already Safe markup.
function html(strings: TemplateStringsArray, ...values: Part[]): Safe {
  let out = strings[0] ?? "";
  values.forEach((value, i) => {
    out += part(value) + (strings[i + 1] ?? "");
  });
  return new Safe(out);
}

const join = (items: readonly Safe[], separator: string): Safe => new Safe(items.map((s) => s.text).join(esc(separator)));
const firstLine = (text: string): string => text.split(/\r?\n/, 1)[0] ?? "";

function httpsUrl(url: string | undefined): string | undefined {
  if (url === undefined || !url.startsWith("https://")) return undefined;
  try {
    return new URL(url).protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
}

function link(url: string | undefined, text: Part): Safe {
  const href = httpsUrl(url);
  return href === undefined ? html`${text}` : html`<a href="${href}" rel="noopener noreferrer">${text}</a>`;
}

const issueAnchor = (index: number): string => `#issue-${index + 1}`;

function renderMeta(model: ReportModel): Safe {
  const m = model.meta;
  const rows: [string, string][] = [["URL", redactUrl(m.url)]];
  if (m.scope !== undefined) rows.push(["Scope", m.scope]);
  rows.push(["Screen reader", `${m.screenReader.name} ${m.screenReader.version}`]);
  rows.push(["Browser", `${m.browser.name} ${m.browser.version}`]);
  rows.push(["Started", m.startedAt], ["Finished", m.finishedAt]);
  if (m.durationMs !== undefined) rows.push(["Duration", `${Math.round(m.durationMs / 1000)} s`]);
  if (m.tester !== undefined) rows.push(["Tester", m.tester]);
  if (m.authProfile !== undefined) rows.push(["Saved login", m.authProfile]);
  rows.push(["Checks requested", m.checks.join(", ")], ["Tool version", m.toolVersion]);
  return html`<dl>${rows.map(([k, v]) => html`<dt>${k}</dt><dd>${v}</dd>`)}</dl>`;
}

function renderProblems(model: ReportModel): Safe {
  const incomplete = model.checks.filter((c) => c.status !== "completed");
  if (incomplete.length === 0) return html``;
  return html`<section class="alert" aria-labelledby="problems-h"><h2 id="problems-h">Checks that did not complete</h2>
<p>Results from these checks are missing from this report.</p>
<ul>${incomplete.map(
    (c) => html`<li><strong>${c.checkId}</strong>: ${CHECK_STATUS_LABEL[c.status]}${c.error !== undefined && html`. ${firstLine(c.error)}`}</li>`,
  )}</ul></section>`;
}

function renderSummary(model: ReportModel): Safe {
  const s = model.summary;
  return html`<section aria-labelledby="summary-h"><h2 id="summary-h">Summary</h2>
<p class="note">${AUTOMATED_LIMITS_NOTE}</p>
<p>Issues by outcome:</p>
<ul><li>Fail: ${s.byOutcome.fail}</li><li>Needs manual review: ${s.byOutcome.needsReview}</li><li>Advisory: ${s.byOutcome.advisory}</li></ul>
<p>Fail and needs-review issues by severity:</p>
<ul>${SEVERITIES.map((sev) => html`<li>${SEVERITY_LABEL[sev]}: ${s.bySeverity[sev]}</li>`)}</ul>
${
  s.history !== undefined &&
  html`<p>Compared with the last run:</p>
<ul><li>New since last run: ${s.history.new}</li><li>Still open: ${s.history.stillOpen}</li><li>Fixed: ${s.history.fixed}</li></ul>`
}
<p>Checks run:</p>
<ul>${model.checks.map((c) => html`<li>${c.checkId}: ${CHECK_STATUS_LABEL[c.status]}, ${c.issueCount} issues</li>`)}</ul>
${model.notes.length > 0 && html`<h3>Notes</h3><ul>${model.notes.map((n) => html`<li>${n}</li>`)}</ul>`}
</section>`;
}

function renderReview(model: ReportModel): Safe {
  const items = model.needsReview.map((i) => {
    const r = model.issues[i];
    if (r === undefined) return html``;
    const selector = r.issue.element?.selector;
    return html`<li><a href="${issueAnchor(i)}">Issue ${i + 1}: ${r.ruleTitle}</a>${selector !== undefined && html` <code>${selector}</code>`}</li>`;
  });
  return html`<section aria-labelledby="review-h"><h2 id="review-h">Needs manual review (${model.needsReview.length})</h2>
${items.length === 0 ? html`<p>None.</p>` : html`<ul>${items}</ul>`}</section>`;
}

function countCell(model: ReportModel, row: CriterionRow, outcome: Outcome, count: number): Safe {
  const links = row.issueIndexes
    .filter((i) => model.issues[i]?.issue.outcome === outcome)
    .map((i) => html`<a href="${issueAnchor(i)}">Issue ${i + 1}</a>`);
  return html`<td>${count}${links.length > 0 && html` (${join(links, ", ")})`}</td>`;
}

function renderCriteria(model: ReportModel): Safe {
  const rows = model.criteria.map(
    (r) => html`<tr><th scope="row">${link(r.understandingUrl, `${r.sc} ${r.name}`)}</th><td>${r.level}</td><td>${r.en301549}</td><td>${r.aodaRequired ? "Yes" : "No"}</td><td><span class="status status-${r.status}">${STATUS_LABEL[r.status]}</span></td>${countCell(model, r, "fail", r.failCount)}${countCell(model, r, "needs-review", r.needsReviewCount)}${countCell(model, r, "advisory", r.advisoryCount)}</tr>`,
  );
  return html`<section aria-labelledby="criteria-h"><h2 id="criteria-h">WCAG 2.1 success criteria</h2>
<p class="note">${AUTOMATED_LIMITS_NOTE}</p>
<table><caption>WCAG 2.1 level A and AA success criteria with automated results</caption>
<thead><tr><th scope="col">Success criterion</th><th scope="col">Level</th><th scope="col">EN 301 549 clause</th><th scope="col">AODA required</th><th scope="col">Status</th><th scope="col">Fail</th><th scope="col">Needs manual review</th><th scope="col">Advisory</th></tr></thead>
<tbody>${rows}</tbody></table></section>`;
}

function renderTranscriptStep(s: TranscriptStep): Safe {
  return html`<li>Action: ${s.action}. Heard: ${s.spoken === "" ? "(nothing)" : s.spoken}.${s.expected !== undefined && html` Expected: ${s.expected}.`} Result: ${STEP_RESULT_LABEL[s.result]}.</li>`;
}

function renderIssue(model: ReportModel, r: ReportIssue, index: number, shots: ReadonlyMap<string, Uint8Array> | undefined): Safe {
  const { issue } = r;
  const n = index + 1;
  const selector = issue.element?.selector;
  const shot = issue.screenshotPath === undefined ? undefined : shots?.get(issue.screenshotPath);
  const transcript = model.checks.find((c) => c.checkId === issue.checkId)?.transcript ?? [];
  const steps = issue.transcriptRefs.map((ref) => transcript[ref]).filter((s): s is TranscriptStep => s !== undefined);
  const field = (label: string, value: Part) => html`<dt>${label}</dt><dd>${value}</dd>`;
  const alt = selector === undefined ? "Screenshot of the page" : `Screenshot highlighting ${selector}`;
  return html`<article class="issue" id="issue-${n}" aria-labelledby="issue-${n}-h">
<h3 id="issue-${n}-h">Issue ${n}: ${r.ruleTitle}</h3>
<p><span class="badge outcome-${issue.outcome}">${OUTCOME_LABEL[issue.outcome]}</span> <span class="badge">Severity: ${SEVERITY_LABEL[r.severity]}</span>${r.history !== undefined && html` <span class="badge">${HISTORY_LABEL[r.history]}</span>`}</p>
<dl>
${field("Message", issue.message)}
${issue.expected !== undefined && field("Expected", issue.expected)}
${issue.actual !== undefined && field("Actual", issue.actual)}
${r.fix !== "" && field("How to fix", r.fix)}
${field("Criteria", r.criteria.length === 0 ? "None (best practice)" : html`<ul>${r.criteria.map((c) => html`<li>${link(c.understandingUrl, `${c.sc} ${c.name} (Level ${c.level})`)}</li>`)}</ul>`)}
${field("Check and rule", `${issue.checkId} / ${issue.ruleId}`)}
${selector !== undefined && field("Selector", html`<code>${selector}</code>`)}
${issue.element !== undefined && field("Element", html`<pre><code>${issue.element.html}</code></pre>`)}
${shot !== undefined && field("Screenshot", html`<img src="data:image/png;base64,${Buffer.from(shot).toString("base64")}" alt="${alt}">`)}
${issue.stepsToReproduce.length > 0 && field("Steps to reproduce", html`<ol>${issue.stepsToReproduce.map((s) => html`<li>${s}</li>`)}</ol>`)}
${steps.length > 0 && field("Screen reader transcript", html`<ol>${steps.map(renderTranscriptStep)}</ol>`)}
${r.alsoReportedBy.length > 0 && field("Also reported by", html`<ul>${r.alsoReportedBy.map((m) => html`<li>${m.ruleId} (${m.checkId} check)</li>`)}</ul>`)}
${issue.helpUrl !== undefined && field("More information", link(issue.helpUrl, issue.helpUrl))}
</dl></article>`;
}

function renderIssues(model: ReportModel, shots: ReadonlyMap<string, Uint8Array> | undefined): Safe {
  return html`<section aria-labelledby="issues-h"><h2 id="issues-h">Issues (${model.issues.length})</h2>
${model.issues.length === 0 ? html`<p>No issues found by automated checks.</p>` : model.issues.map((r, i) => renderIssue(model, r, i, shots))}</section>`;
}

function renderFixedEntry(f: FixedIssue): Safe {
  const also = f.alsoFixed.map((a) => html`${a.ruleId} (${a.checkId} check)`);
  return html`<li><strong>${f.ruleTitle}</strong>: ${f.message}${f.selector !== undefined && html` <code>${f.selector}</code>`} (${f.checkId} check)${also.length > 0 && html`. Also fixed: ${join(also, ", ")}`}</li>`;
}

function renderFixed(model: ReportModel): Safe {
  if (model.summary.history === undefined) return html``;
  return html`<section id="fixed" aria-labelledby="fixed-h"><h2 id="fixed-h">Fixed since last run (${model.fixed.length})</h2>
${model.fixed.length === 0 ? html`<p>None.</p>` : html`<ul>${model.fixed.map(renderFixedEntry)}</ul>`}
${model.cappedNotCompared > 0 && html`<p>${model.cappedNotCompared} ${model.cappedNotCompared === 1 ? "issue" : "issues"} from capped axe rules ${model.cappedNotCompared === 1 ? "was" : "were"} not compared</p>`}</section>`;
}

/** Pure: the same model and screenshots always give the same HTML. */
export function renderReportHtml(model: ReportModel, opts: RenderOptions = {}): string {
  const url = redactUrl(model.meta.url);
  const doc = html`<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${new Safe(CSP)}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Accessibility report: ${url}</title>
<style>${new Safe(STYLE)}</style></head>
<body><a class="skip" href="#main">Skip to main content</a>
<main id="main" tabindex="-1"><h1>Accessibility report: ${url}</h1>
${renderMeta(model)}
${renderProblems(model)}
${renderSummary(model)}
${renderReview(model)}
${renderCriteria(model)}
${renderIssues(model, opts.screenshots)}
${renderFixed(model)}
</main></body></html>
`;
  return `<!doctype html>\n${doc.text}`;
}

/** Embeds screenshots found under outDir and writes outDir/report.html atomically; returns its path. */
export async function writeReport(model: ReportModel, outDir: string): Promise<string> {
  if (typeof outDir !== "string" || !path.isAbsolute(outDir)) throw new Error("outDir must be an absolute path");
  const screenshots = new Map<string, Uint8Array>();
  for (const { issue } of model.issues) {
    const rel = issue.screenshotPath;
    if (rel === undefined || !SCREENSHOT_PATH.test(rel) || screenshots.has(rel)) continue;
    try {
      screenshots.set(rel, await readFile(path.join(outDir, rel)));
    } catch {
      // A missing or unreadable screenshot only loses that image, not the report.
    }
  }
  const file = path.join(outDir, "report.html");
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await mkdir(outDir, { recursive: true });
  try {
    await writeFile(tmp, renderReportHtml(model, { screenshots }), "utf8");
    await rename(tmp, file);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
  return file;
}
