const CHECKS = [
  ["headings", "Headings (H key)"],
  ["landmarks", "Landmarks (D key)"],
  ["forms", "Form fields (F key)"],
  ["quickNav", "Links, buttons and images (K, B, G keys)"],
  ["widgets", "Interactive widgets (menus, tabs, dialogs…)"],
  ["axe", "Automated rules (axe-core)"],
  ["tabOrder", "Tab order and focus"],
  ["links", "Broken links"],
];
const LABELS = Object.fromEntries(CHECKS);

const $ = (id) => document.getElementById(id);
let pageUrl = "";
let tabId;

const SAME_SITE = { no_restriction: "None", lax: "Lax", strict: "Strict", unspecified: "Lax" };

// Cookies Chrome would send to this page (including parent-domain ones) plus path-specific cookies of this host.
async function collectLogin(url) {
  const page = new URL(url);
  const host = page.hostname.toLowerCase();
  const matchesHost = (c) => {
    const d = c.domain.toLowerCase().replace(/^\./, "");
    return host === d || host.endsWith(`.${d}`);
  };
  const found = [...(await chrome.cookies.getAll({ url })), ...(await chrome.cookies.getAll({ domain: host }))];
  const seen = new Set();
  const cookies = [];
  for (const c of found) {
    const key = `${c.name}\u0000${c.domain}\u0000${c.path}`;
    if (seen.has(key) || c.partitionKey || !matchesHost(c)) continue;
    seen.add(key);
    cookies.push({
      name: c.name,
      value: c.value,
      domain: c.hostOnly ? c.domain.replace(/^\./, "") : c.domain,
      path: c.path,
      expires: c.session || c.expirationDate === undefined ? -1 : c.expirationDate,
      httpOnly: c.httpOnly,
      secure: c.secure,
      sameSite: SAME_SITE[c.sameSite] ?? "Lax",
    });
  }
  let localStorage = [];
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => Object.keys(window.localStorage).map((name) => ({ name, value: window.localStorage.getItem(name) ?? "" })),
    });
    localStorage = Array.isArray(res?.result) ? res.result : [];
  } catch {
    // Pages that block scripts (e.g. Chrome's own pages) simply contribute no local storage.
  }
  return { cookies, origins: localStorage.length > 0 ? [{ origin: page.origin, localStorage }] : [] };
}

function renderChecks(selected) {
  const box = $("checks");
  for (const [id, label] of CHECKS) {
    const lab = document.createElement("label");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.name = "check";
    input.value = id;
    input.checked = selected === undefined || selected.includes(id);
    lab.append(input, ` ${label}`);
    box.append(lab);
  }
}

function setStatus(text, isError = false) {
  const p = $("status-text");
  p.textContent = text;
  p.classList.toggle("error", isError);
}

function render(run) {
  const active = run.status === "starting" || run.status === "running";
  const finished = run.status === "done" || run.status === "error";
  $("setup").hidden = active || finished;
  $("status").hidden = !(active || finished);
  $("result-actions").hidden = !finished;
  $("open-report").hidden = run.status !== "done";

  const list = $("progress");
  list.replaceChildren();
  const seen = new Map();
  for (const p of run.progress ?? []) seen.set(p.checkId, p);
  for (const [checkId, p] of seen) {
    const li = document.createElement("li");
    li.textContent = `${LABELS[checkId] ?? checkId}: ${p.phase === "start" ? "running…" : (p.status ?? "done")}`;
    list.append(li);
  }

  const path = $("report-path");
  path.hidden = run.status !== "done";
  if (run.status === "starting") setStatus("Starting the helper and NVDA…");
  else if (run.status === "running") setStatus("Testing. Don't use the keyboard or mouse until it finishes.");
  else if (run.status === "error") setStatus(`Test failed: ${run.error}`, true);
  else if (run.status === "done") {
    const s = run.summary ?? {};
    const parts = [`${s.fail ?? 0} fail`, `${s.advisory ?? 0} advisory`, `${s.needsReview ?? 0} to review`];
    if (s.erroredChecks) parts.push(`${s.erroredChecks} check(s) errored`);
    setStatus(`Finished: ${parts.join(", ")}.`);
    path.textContent = run.reportOpenFailed
      ? `Chrome could not open the report. Open this file: ${run.reportPath}`
      : `Report: ${run.reportPath}`;
  }
}

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  pageUrl = tab?.url ?? "";
  tabId = tab?.id;
  $("page-url").textContent = pageUrl || "(no page)";
  const testable = /^(https?|file):/i.test(pageUrl);
  $("start").disabled = !testable;
  if (!testable) $("page-url").textContent += " (this page can't be tested)";
  $("use-login").disabled = !/^https?:/i.test(pageUrl);

  const saved = await chrome.storage.local.get(["tester", "checks", "mode", "submitForms"]);
  renderChecks(saved.checks);
  $("tester").value = saved.tester ?? "";
  $("submit-forms").checked = saved.submitForms === true;
  for (const radio of document.querySelectorAll('input[name="mode"]')) radio.checked = radio.value === (saved.mode ?? "auto");

  const { run } = await chrome.storage.session.get("run");
  render(run ?? { status: "idle" });
}

$("setup").addEventListener("submit", async (event) => {
  event.preventDefault();
  const useLogin = $("use-login").checked;
  // Must be the first await: Chrome only shows the permission prompt during the click.
  if (useLogin) {
    const granted = await chrome.permissions.request({ permissions: ["cookies"], origins: [`${new URL(pageUrl).origin}/*`] });
    if (!granted) {
      $("status").hidden = false;
      setStatus("Chrome permission was not given, so your login can't be copied. Untick \"Use my login\" to test without it.", true);
      return;
    }
  }
  const checks = [...document.querySelectorAll('input[name="check"]:checked')].map((i) => i.value);
  if (checks.length === 0) {
    $("status").hidden = false;
    setStatus("Choose at least one check.", true);
    return;
  }
  const mode = document.querySelector('input[name="mode"]:checked')?.value ?? "auto";
  const tester = $("tester").value.trim();
  const scope = $("scope").value.trim();
  const submitForms = $("submit-forms").checked;
  await chrome.storage.local.set({ tester, checks, mode, submitForms });

  const request = { url: pageUrl, mode, submitForms };
  if (checks.length < CHECKS.length) request.checks = checks;
  if (tester) request.tester = tester;
  if (scope) request.scope = scope;
  if (useLogin) {
    try {
      request.auth = await collectLogin(pageUrl);
    } catch {
      setStatus("Could not read your login for this site.", true);
      return;
    }
  }
  const res = await chrome.runtime.sendMessage({ cmd: "start", request });
  if (!res?.ok) setStatus(res?.error ?? "Could not start the test.", true);
});

$("open-report").addEventListener("click", () => chrome.runtime.sendMessage({ cmd: "openReport" }));
$("new-test").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ cmd: "reset" });
  $("start").focus();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "session" && changes.run) render(changes.run.newValue ?? { status: "idle" });
});

void init();
