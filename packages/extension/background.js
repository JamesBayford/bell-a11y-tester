// Talks to the local helper (native messaging) and keeps the run state in session storage for the popup.
// Also handles auto-updates via GitHub releases

// @ts-ignore - Import auto-updater module
import("./auto-updater.js").catch((e) => console.error("Failed to load auto-updater:", e));

const HOST = "com.bell.a11y_tester";
const NOT_INSTALLED_HINT =
  "The helper is not set up. Download the installer from: https://github.com/JamesBayford/bell-a11y-tester/releases";

let port = null;

// A fresh worker has no connection, so a run stored as active belonged to a worker that was shut down.
void chrome.storage.session.get("run").then(({ run }) => {
  if (run?.status === "starting" || run?.status === "running") {
    return setRun({
      status: "error",
      error: "Lost the connection to the helper. The test may still finish: check the reports folder.",
      finishedAt: Date.now(),
    });
  }
});

async function getRun() {
  return (await chrome.storage.session.get("run")).run ?? { status: "idle" };
}

async function setRun(update) {
  const run = { ...(await getRun()), ...update };
  await chrome.storage.session.set({ run });
  return run;
}

async function openReport(url) {
  try {
    await chrome.tabs.create({ url });
  } catch {
    await setRun({ reportOpenFailed: true });
  }
}

async function onHostMessage(msg) {
  const run = await getRun();
  if (msg.id !== undefined && msg.id !== run.id) return;
  switch (msg.type) {
    case "accepted":
      await setRun({ status: "running" });
      break;
    case "progress":
      await setRun({ progress: [...(run.progress ?? []), { checkId: msg.checkId, phase: msg.phase, status: msg.status ?? null }] });
      break;
    case "done":
      await setRun({
        status: "done",
        reportPath: msg.reportPath,
        reportUrl: msg.reportUrl,
        summary: msg.summary,
        notes: msg.notes ?? [],
        finishedAt: Date.now(),
      });
      port?.disconnect();
      port = null;
      await openReport(msg.reportUrl);
      break;
    case "error":
      await setRun({ status: "error", error: msg.message ?? "Unknown error.", finishedAt: Date.now() });
      port?.disconnect();
      port = null;
      break;
  }
}

function connect() {
  port = chrome.runtime.connectNative(HOST);
  port.onMessage.addListener((msg) => void onHostMessage(msg));
  port.onDisconnect.addListener(() => {
    const reason = chrome.runtime.lastError?.message ?? "";
    port = null;
    void getRun().then((run) => {
      if (run.status !== "starting" && run.status !== "running") return;
      const notFound = /not found|forbidden/i.test(reason);
      return setRun({
        status: "error",
        error: notFound ? NOT_INSTALLED_HINT : `The helper stopped unexpectedly. ${reason}`.trim(),
        finishedAt: Date.now(),
      });
    });
  });
}

async function start(request) {
  const run = await getRun();
  if (run.status === "starting" || run.status === "running") return { ok: false, error: "A test is already running." };
  const id = crypto.randomUUID();
  await chrome.storage.session.set({
    run: { status: "starting", id, url: request.url, keyboardOnly: request.keyboardOnly === true, progress: [], startedAt: Date.now() },
  });
  try {
    if (port === null) connect();
    port.postMessage({ ...request, type: "run", id });
  } catch (error) {
    await setRun({ status: "error", error: String(error?.message ?? error), finishedAt: Date.now() });
  }
  return { ok: true };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (msg?.cmd === "start") {
    void start(msg.request).then(sendResponse);
    return true;
  }
  if (msg?.cmd === "openReport") {
    void getRun().then((run) => (run.reportUrl ? openReport(run.reportUrl) : undefined)).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg?.cmd === "reset") {
    void getRun().then(async (run) => {
      if (run.status !== "starting" && run.status !== "running") await chrome.storage.session.set({ run: { status: "idle" } });
      sendResponse({ ok: true });
    });
    return true;
  }
  return false;
});
