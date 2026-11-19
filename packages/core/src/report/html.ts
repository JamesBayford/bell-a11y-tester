import { createHash, randomUUID } from "node:crypto";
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
  /** Base of the exported feedback file name, e.g. the report folder name. */
  feedbackName?: string;
}

/** Early-stage tuning: testers flag false positives and export them for the tool's developers. */
export const REVIEW_CONTROLS = true;

const SCREENSHOT_PATH = /^screenshots\/[0-9a-f]{16}\.png$/;

// Runs only in the saved report; data comes from the JSON block below, never from the page under test.
const REVIEW_SCRIPT = `(function () {
  var dataEl = document.getElementById("review-data");
  if (!dataEl) return;
  var data = JSON.parse(dataEl.textContent);
  function load(k) { try { return JSON.parse(localStorage.getItem(k) || "{}") || {}; } catch (e) { return {}; } }
  function store(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* private mode: kept until the tab closes */ } }
  var key = "bell-a11y-review:" + data.runKey;
  var missedKey = "bell-a11y-missed:" + data.runKey;
  var acceptedKey = "bell-a11y-accepted:" + data.pageKey;
  var state = load(key);
  var accepted = load(acceptedKey);
  var missedBox = document.getElementById("missed-feedback");
  if (missedBox) {
    missedBox.value = load(missedKey).text || "";
    missedBox.addEventListener("input", function () { store(missedKey, { text: missedBox.value }); });
  }
  var status = document.getElementById("review-status");
  var hideBox = document.getElementById("hide-dismissed");
  var showBox = document.getElementById("show-accepted");
  function dismissed(s) { return !!s && (s.verdict === "false-positive" || s.verdict === "fine"); }
  function reviewed(s) { return !!s && (!!s.verdict || !!(s.comment || "").trim()); }
  function list(el, attr) { var v = el.getAttribute(attr); return v ? v.split(" ") : []; }
  function ids(el) { return list(el, "data-issue"); }
  function isAccepted(k) { return !!accepted[k]; }
  function earlier(k) { return isAccepted(k) && accepted[k].runKey !== data.runKey; }
  function applyHide() {
    var blocks = document.querySelectorAll(".issue");
    var old = 0;
    for (var i = 0; i < blocks.length; i++) {
      var a = blocks[i];
      var issueIds = ids(a);
      var keys = list(a, "data-accept");
      var d = issueIds.length > 0 && issueIds.every(function (id) { return dismissed(state[id]); });
      var o = keys.length > 0 && keys.every(earlier);
      if (o && a.tagName === "ARTICLE") old++;
      a.classList.toggle("dismissed", d);
      a.hidden = !a.contains(document.activeElement) && ((!!hideBox && hideBox.checked && d) || (o && !(showBox && showBox.checked)));
    }
    var buttons = document.querySelectorAll("button[data-accept]");
    for (var j = 0; j < buttons.length; j++) {
      buttons[j].setAttribute("aria-pressed", list(buttons[j], "data-accept").every(isAccepted) ? "true" : "false");
    }
    var count = document.getElementById("accepted-count");
    if (count) count.textContent = old === 0 ? "" : old + (old === 1 ? " item" : " items") + " reviewed in earlier scans " + (showBox.checked ? "shown." : "hidden.");
    sortReview();
  }
  // Needs-review items marked fine (now or in an earlier scan) or dismissed move to the "Reviewed" list, in report order.
  function sortReview() {
    var todo = document.getElementById("review-todo");
    var done = document.getElementById("review-done-list");
    if (!todo || !done) return;
    var items = Array.prototype.slice.call(document.querySelectorAll("#review-todo > li, #review-done-list > li"));
    items.sort(function (a, b) { return Number(a.getAttribute("data-order")) - Number(b.getAttribute("data-order")); });
    var nTodo = 0, nDone = 0;
    items.forEach(function (li) {
      var keys = list(li, "data-accept");
      var s = state[ids(li)[0]];
      var fine = keys.length > 0 && keys.every(isAccepted);
      var note = li.querySelector(".reviewed-note");
      if (fine || dismissed(s)) {
        var when = fine && earlier(keys[0]) ? "reviewed and fine in an earlier scan (" + new Date(accepted[keys[0]].at).toLocaleDateString() + ")" : fine ? "reviewed and fine in this scan" : s.verdict === "false-positive" ? "marked as a false positive" : "marked fine after review";
        note.textContent = " — " + when;
        done.appendChild(li);
        nDone++;
      } else {
        note.textContent = "";
        todo.appendChild(li);
        nTodo++;
      }
    });
    document.getElementById("review-todo-count").textContent = String(nTodo);
    document.getElementById("review-done-count").textContent = String(nDone);
    document.getElementById("review-done").hidden = nDone === 0;
    document.getElementById("review-todo-empty").hidden = nTodo > 0;
  }
  function update() {
    var n = 0, d = 0;
    Object.keys(state).forEach(function (k) { if (reviewed(state[k])) n++; if (dismissed(state[k])) d++; });
    var count = document.getElementById("review-count");
    if (count) count.textContent = n + " reviewed, " + d + " dismissed";
    applyHide();
  }
  function save() {
    store(key, state);
    update();
  }
  function set(targets, field, value) {
    targets.forEach(function (id) {
      var s = state[id] || {};
      s[field] = value;
      state[id] = s;
    });
    save();
  }
  var sets = document.querySelectorAll("fieldset.review");
  for (var i = 0; i < sets.length; i++) {
    (function (fs) {
      var targets = ids(fs);
      var s = state[targets[0]] || {};
      var radios = fs.querySelectorAll("input[type=radio]");
      for (var j = 0; j < radios.length; j++) {
        (function (r) {
          r.checked = r.value === s.verdict;
          r.addEventListener("change", function () { set(targets, "verdict", r.value); });
        })(radios[j]);
      }
      var ta = fs.querySelector("textarea");
      ta.value = s.comment || "";
      ta.addEventListener("input", function () { set(targets, "comment", ta.value); });
    })(sets[i]);
  }
  hideBox && hideBox.addEventListener("change", applyHide);
  showBox && showBox.addEventListener("change", applyHide);
  var acceptButtons = document.querySelectorAll("button[data-accept]");
  for (var b = 0; b < acceptButtons.length; b++) {
    (function (btn) {
      btn.addEventListener("click", function () {
        var keys = list(btn, "data-accept");
        var all = keys.every(isAccepted);
        keys.forEach(function (k) {
          if (all) delete accepted[k];
          else if (!isAccepted(k)) accepted[k] = { runKey: data.runKey, at: new Date().toISOString() };
        });
        store(acceptedKey, accepted);
        applyHide();
      });
    })(acceptButtons[b]);
  }
  var exportButton = document.getElementById("export-feedback");
  exportButton && exportButton.addEventListener("click", function () {
    var items = data.issues.filter(function (i) { return reviewed(state[i.issueNumber]); }).map(function (i) {
      var s = state[i.issueNumber];
      var out = { verdict: s.verdict || "none", comment: (s.comment || "").trim() };
      Object.keys(i).forEach(function (k) { out[k] = i[k]; });
      return out;
    });
    var missed = missedBox ? missedBox.value.trim() : "";
    if (items.length === 0 && missed === "") {
      status.textContent = "Nothing to export yet. Review at least one issue or describe what the tool missed.";
      return;
    }
    var out = {};
    Object.keys(data.meta).forEach(function (k) { out[k] = data.meta[k]; });
    out.exportedAt = new Date().toISOString();
    out.items = items;
    if (missed !== "") out.missed = missed;
    var a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([JSON.stringify(out, null, 2)], { type: "application/json" }));
    a.download = data.fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    status.textContent = "Saved " + items.length + " reviewed issue(s)" + (missed === "" ? "" : " and your notes on missed problems") + " to " + data.fileName + " in your Downloads folder.";
  });
  update();
})();`;
const REVIEW_SCRIPT_HASH = createHash("sha256").update(REVIEW_SCRIPT, "utf8").digest("base64");
const CSP_BASE = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
const CSP = `${CSP_BASE}; script-src 'sha256-${REVIEW_SCRIPT_HASH}'`;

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
fieldset.review{border:1px solid #767676;margin:.5rem 0 1rem;padding:.5rem .75rem}
fieldset.review legend{font-weight:600}
fieldset.review label{display:block;margin:.15rem 0}
fieldset.review textarea{width:100%;box-sizing:border-box;min-height:3.5rem;font:inherit}
.review-bar{border:2px solid #0b57d0;background:#eef3fd;padding:.25rem 1rem 1rem}
.review-bar button{font:inherit;padding:.35rem 1rem}
#missed-feedback{display:block;width:100%;box-sizing:border-box;min-height:4.5rem;font:inherit}
.issue.dismissed{opacity:.6}
.issue.dismissed:focus-within{opacity:1}
button.accept{font:inherit;padding:.35rem 1rem;margin:.25rem 0 .75rem}
button.accept[aria-pressed=true]{background:#e6f4ea;color:#0d5223;border:2px solid #0d5223}
.issue-group details{margin:.5rem 0}
.issue-group summary{cursor:pointer;font-weight:600;padding:.25rem 0}
.criteria-manual{margin:1rem 0}
.criteria-manual summary{cursor:pointer;font-weight:600;padding:.25rem 0}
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

// Stable across scans of the same page; includes the wording so a changed heading list or alt text comes back for review.
const acceptKey = (r: ReportIssue): string =>
  createHash("sha256").update(`${r.issue.fingerprint}\n${r.issue.message}\n${r.issue.actual ?? ""}`, "utf8").digest("hex").slice(0, 16);

function acceptButton(keys: readonly string[], label: string): Safe {
  return html`<button type="button" class="accept" data-accept="${keys.join(" ")}" aria-pressed="false">${label}</button>`;
}

function renderMeta(model: ReportModel): Safe {
  const m = model.meta;
  const rows: [string, string][] = [["URL", redactUrl(m.url)]];
  if (m.scope !== undefined) rows.push(["Scope", m.scope]);
  if (m.keyboardOnly === true) rows.push(["Test type", "Keyboard only (no screen reader)"]);
  else rows.push(["Screen reader", `${m.screenReader.name} ${m.screenReader.version}`]);
  if (m.lite === true) rows.push(["Scan type", "Lite (headings, focus order, axe)"]);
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
  const items = model.needsReview.map((i, order) => {
    const r = model.issues[i];
    if (r === undefined) return html``;
    const selector = r.issue.element?.selector;
    return html`<li data-accept="${acceptKey(r)}" data-issue="${i + 1}" data-order="${order}"><a href="${issueAnchor(i)}">Issue ${i + 1}: ${r.ruleTitle}</a>${selector !== undefined && html` <code>${selector}</code>`}<span class="reviewed-note"></span></li>`;
  });
  return html`<section aria-labelledby="review-h"><h2 id="review-h">Needs manual review (<span id="review-todo-count">${model.needsReview.length}</span>)</h2>
${
  items.length === 0
    ? html`<p>None.</p>`
    : html`<p>When you have checked an item and it is fine, choose "Reviewed and fine" on it. It moves to the "Reviewed" list below, and its details are hidden in later scans of this page in this browser.</p>
<p><label><input type="checkbox" id="show-accepted"> Show details of items reviewed in earlier scans</label> <span id="accepted-count" role="status"></span></p>
<ul id="review-todo">${items}</ul>
<p id="review-todo-empty" hidden>Everything in this list has been reviewed.</p>
<details id="review-done" hidden><summary>Reviewed (<span id="review-done-count">0</span>)</summary><ul id="review-done-list"></ul></details>`
}</section>`;
}

function countCell(model: ReportModel, row: CriterionRow, outcome: Outcome, count: number): Safe {
  const links = row.issueIndexes
    .filter((i) => model.issues[i]?.issue.outcome === outcome)
    .map((i) => html`<a href="${issueAnchor(i)}">Issue ${i + 1}</a>`);
  return html`<td>${count}${links.length > 0 && html` (${join(links, ", ")})`}</td>`;
}

function renderCriteria(model: ReportModel): Safe {
  const row = (r: CriterionRow) =>
    html`<tr><th scope="row">${link(r.understandingUrl, `${r.sc} ${r.name}`)}</th><td>${r.level}</td><td>${r.en301549}</td><td>${r.aodaRequired ? "Yes" : "No"}</td><td><span class="status status-${r.status}">${STATUS_LABEL[r.status]}</span></td>${countCell(model, r, "fail", r.failCount)}${countCell(model, r, "needs-review", r.needsReviewCount)}${countCell(model, r, "advisory", r.advisoryCount)}</tr>`;
  const table = (caption: string, rows: readonly CriterionRow[]) =>
    html`<table><caption>${caption}</caption>
<thead><tr><th scope="col">Success criterion</th><th scope="col">Level</th><th scope="col">EN 301 549 clause</th><th scope="col">AODA required</th><th scope="col">Status</th><th scope="col">Fail</th><th scope="col">Needs manual review</th><th scope="col">Advisory</th></tr></thead>
<tbody>${rows.map(row)}</tbody></table>`;
  // Criteria the tool did not test and that have no linked issues go in a collapsed list, so results stay near the top.
  const untested = (r: CriterionRow) => (r.status === "not-checked" || r.status === "always-satisfied") && r.issueIndexes.length === 0;
  const checked = model.criteria.filter((r) => !untested(r));
  // Failing criteria first, then other criteria with issues, then clean ones; needs-review last. Most issues first within each.
  const rank = (r: CriterionRow) =>
    r.status === "fail" ? 0 : r.status === "needs-review" ? 3 : r.issueIndexes.length > 0 ? 1 : 2;
  checked.sort((a, b) => rank(a) - rank(b) || b.issueIndexes.length - a.issueIndexes.length);
  const manual = model.criteria.filter(untested);
  return html`<section aria-labelledby="criteria-h"><h2 id="criteria-h">WCAG 2.1 success criteria</h2>
<p class="note">${AUTOMATED_LIMITS_NOTE}</p>
${checked.length === 0 ? html`<p>No criteria were checked by this run.</p>` : table("WCAG 2.1 level A and AA success criteria checked by this run", checked)}
${
  manual.length > 0 &&
  html`<details class="criteria-manual"><summary>Not checked by the tool: ${manual.length} ${manual.length === 1 ? "criterion" : "criteria"} to verify manually</summary>
${table("WCAG 2.1 level A and AA success criteria not checked by this run", manual)}</details>`
}</section>`;
}

function renderTranscriptStep(s: TranscriptStep): Safe {
  return html`<li>Action: ${s.action}. Heard: ${s.spoken === "" ? "(nothing)" : s.spoken}.${s.expected !== undefined && html` Expected: ${s.expected}.`} Result: ${STEP_RESULT_LABEL[s.result]}.</li>`;
}

function renderKeyboardStep(s: TranscriptStep): Safe {
  return html`<li>Action: ${s.action}.${s.expected !== undefined && html` Expected: ${s.expected}.`} Result: ${STEP_RESULT_LABEL[s.result]}.</li>`;
}

const VERDICTS: [string, string][] = [
  ["real", "Real issue (the tool is right)"],
  ["false-positive", "False positive (the tool is wrong)"],
  ["fine", "Fine after manual review"],
];

function renderReviewControls(n: number): Safe {
  return html`<fieldset class="review" data-issue="${n}"><legend>Your review of issue ${n}</legend>
${VERDICTS.map(([value, label]) => html`<label><input type="radio" name="review-${n}" value="${value}"> ${label}</label>`)}
<label for="review-${n}-comment">Why? (especially for false positives)</label>
<textarea id="review-${n}-comment"></textarea></fieldset>`;
}

function renderReviewBar(model: ReportModel): Safe {
  if (!REVIEW_CONTROLS) return html``;
  const any = model.issues.length > 0;
  return html`<section class="review-bar" aria-labelledby="review-bar-h"><h2 id="review-bar-h">Review this report</h2>
${
  any
    ? html`<p>Under each issue, mark it as a real issue, a false positive or fine after manual review, and say why. Your answers are kept in this browser. Then export them and share the file so the tool can be improved.</p>`
    : html`<p>The tool found no issues on this page. If you found problems it missed, describe them below. Your notes are kept in this browser. Then export them and share the file so the tool can be improved.</p>`
}
<p><label for="missed-feedback">Problems the tool missed, or other comments on this report</label>
<textarea id="missed-feedback"></textarea></p>
<p><button type="button" id="export-feedback">Export feedback</button> <span id="review-count"></span></p>
${any && html`<p><label><input type="checkbox" id="hide-dismissed"> Hide dismissed issues (false positives and fine after review)</label></p>`}
<p id="review-status" role="status"></p></section>`;
}

// Everything a developer needs to judge a flagged issue without re-running the test.
function reviewData(model: ReportModel, feedbackName: string): string {
  const issues = model.issues.map((r, index) => {
    const { issue } = r;
    const transcript = model.checks.find((c) => c.checkId === issue.checkId)?.transcript ?? [];
    return {
      issueNumber: String(index + 1),
      ruleId: issue.ruleId,
      ruleTitle: r.ruleTitle,
      checkId: issue.checkId,
      outcome: issue.outcome,
      severity: r.severity,
      message: issue.message,
      ...(issue.expected !== undefined && { expected: issue.expected }),
      ...(issue.actual !== undefined && { actual: issue.actual }),
      ...(issue.element?.selector !== undefined && { selector: issue.element.selector }),
      ...(issue.element?.html !== undefined && { elementHtml: issue.element.html }),
      transcript: issue.transcriptRefs
        .map((ref) => transcript[ref])
        .filter((s): s is TranscriptStep => s !== undefined)
        .map((s) => ({ action: s.action, spoken: s.spoken, ...(s.expected !== undefined && { expected: s.expected }), result: s.result })),
      alsoReportedBy: r.alsoReportedBy.map((m) => m.ruleId),
    };
  });
  const m = model.meta;
  const data = {
    runKey: `${m.startedAt}|${redactUrl(m.url)}`,
    pageKey: `${redactUrl(m.url)}|${m.scope ?? ""}`,
    fileName: `bell-a11y-feedback-${feedbackName}.json`,
    meta: {
      schema: 1,
      tool: "bell-a11y",
      toolVersion: m.toolVersion,
      url: redactUrl(m.url),
      ...(m.scope !== undefined && { scope: m.scope }),
      startedAt: m.startedAt,
      checks: m.checks,
      screenReader: m.keyboardOnly === true ? "none (keyboard only)" : `${m.screenReader.name} ${m.screenReader.version}`,
      notes: model.notes,
    },
    issues,
  };
  // "<" escaped so no value can close the script element.
  return JSON.stringify(data).replace(/</g, "\\u003c");
}

const feedbackSlug = (name: string | undefined, startedAt: string): string => {
  const slug = (name ?? startedAt).replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 100);
  return slug === "" ? "report" : slug;
};

function renderIssue(model: ReportModel, r: ReportIssue, index: number, shots: ReadonlyMap<string, Uint8Array> | undefined, level: 3 | 4 = 3): Safe {
  const { issue } = r;
  const n = index + 1;
  const needsReview = issue.outcome === "needs-review";
  const selector = issue.element?.selector;
  const shot = issue.screenshotPath === undefined ? undefined : shots?.get(issue.screenshotPath);
  const transcript = model.checks.find((c) => c.checkId === issue.checkId)?.transcript ?? [];
  const steps = issue.transcriptRefs.map((ref) => transcript[ref]).filter((s): s is TranscriptStep => s !== undefined);
  const field = (label: string, value: Part) => html`<dt>${label}</dt><dd>${value}</dd>`;
  const alt = selector === undefined ? "Screenshot of the page" : `Screenshot highlighting ${selector}`;
  return html`<article class="issue" id="issue-${n}" data-issue="${n}"${needsReview && html` data-accept="${acceptKey(r)}"`} aria-labelledby="issue-${n}-h">
<h${level} id="issue-${n}-h">Issue ${n}: ${r.ruleTitle}</h${level}>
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
${steps.length > 0 &&
  (model.meta.keyboardOnly === true
    ? field("Keyboard steps", html`<ol>${steps.map(renderKeyboardStep)}</ol>`)
    : field("Screen reader transcript", html`<ol>${steps.map(renderTranscriptStep)}</ol>`))}
${r.alsoReportedBy.length > 0 && field("Also reported by", html`<ul>${r.alsoReportedBy.map((m) => html`<li>${m.ruleId} (${m.checkId} check)</li>`)}</ul>`)}
${issue.helpUrl !== undefined && field("More information", link(issue.helpUrl, issue.helpUrl))}
</dl>${needsReview && acceptButton([acceptKey(r)], "Reviewed and fine: hide in later scans")}${REVIEW_CONTROLS && renderReviewControls(n)}</article>`;
}

// Contrast results are numerous and alike, so each outcome is collapsed into one expandable section of full cards.
const GROUPED_RULE = "axe/color-contrast";

function renderContrastGroup(model: ReportModel, indexes: readonly number[], shots: ReadonlyMap<string, Uint8Array> | undefined): Safe {
  const reports = indexes.map((i) => model.issues[i]).filter((r): r is ReportIssue => r !== undefined);
  const first = reports[0];
  if (first === undefined) return html``;
  const { outcome } = first.issue;
  const id = `contrast-${outcome}`;
  const count = `${indexes.length} ${indexes.length === 1 ? "element" : "elements"}`;
  return html`<section class="issue issue-group" data-issue="${indexes.map((i) => i + 1).join(" ")}"${outcome === "needs-review" && html` data-accept="${reports.map(acceptKey).join(" ")}"`} aria-labelledby="${id}-h">
<h3 id="${id}-h">Colour contrast: ${OUTCOME_LABEL[outcome]} (${count})</h3>
<p><span class="badge outcome-${outcome}">${OUTCOME_LABEL[outcome]}</span> <span class="badge">Severity: ${SEVERITY_LABEL[first.severity]}</span></p>
${first.fix !== "" && html`<p>${first.fix}</p>`}
${outcome === "needs-review" && acceptButton(reports.map(acceptKey), `All ${count} reviewed and fine: hide in later scans`)}
<details><summary>Show the ${count}</summary>
${indexes.map((i) => {
  const r = model.issues[i];
  return r === undefined ? html`` : renderIssue(model, r, i, shots, 4);
})}
</details></section>`;
}

function renderIssues(model: ReportModel, shots: ReadonlyMap<string, Uint8Array> | undefined): Safe {
  const groups = new Map<Outcome, number[]>();
  model.issues.forEach((r, i) => {
    if (r.issue.ruleId !== GROUPED_RULE) return;
    const list = groups.get(r.issue.outcome) ?? [];
    list.push(i);
    groups.set(r.issue.outcome, list);
  });
  // Each table goes where its first issue would have been, so the page keeps its outcome order.
  const blocks = model.issues.map((r, i) => {
    if (r.issue.ruleId !== GROUPED_RULE) return renderIssue(model, r, i, shots);
    const group = groups.get(r.issue.outcome) ?? [];
    return group[0] === i ? renderContrastGroup(model, group, shots) : html``;
  });
  return html`<section aria-labelledby="issues-h"><h2 id="issues-h">Issues (${model.issues.length})</h2>
${model.issues.length === 0 ? html`<p>No issues found by automated checks.</p>` : blocks}</section>`;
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
  const kind = model.meta.keyboardOnly === true ? "Keyboard accessibility report" : "Accessibility report";
  const doc = html`<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${new Safe(CSP)}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${kind}: ${url}</title>
<style>${new Safe(STYLE)}</style></head>
<body><a class="skip" href="#main">Skip to main content</a>
<main id="main" tabindex="-1"><h1>${kind}: ${url}</h1>
${renderMeta(model)}
${renderProblems(model)}
${renderSummary(model)}
${renderReviewBar(model)}
${renderReview(model)}
${renderCriteria(model)}
${renderIssues(model, opts.screenshots)}
${renderFixed(model)}
</main>${
    (REVIEW_CONTROLS || model.issues.length > 0) &&
    html`
<script type="application/json" id="review-data">${new Safe(reviewData(model, feedbackSlug(opts.feedbackName, model.meta.startedAt)))}</script>
<script>${new Safe(REVIEW_SCRIPT)}</script>`
  }</body></html>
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
    await writeFile(tmp, renderReportHtml(model, { screenshots, feedbackName: path.basename(outDir) }), "utf8");
    await rename(tmp, file);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
  return file;
}
