import type { Page, Request, Route } from "playwright";
import { buildExpectations } from "../ax/buildExpectations.js";
import { uniqueSelectorSource } from "../ax/selector.js";
import { snippetSource } from "../ax/snippet.js";
import type { Session } from "../runner/session.js";
import { parseNvdaPhrase } from "../speech/parseNvda.js";
import type { ElementRef, Issue, TranscriptStep } from "../types.js";
import { uniqueMarker } from "../util/marker.js";
import { elementRef, makeIssue } from "./issue.js";

type PushStep = (step: Omit<TranscriptStep, "index" | "checkId">) => number;

const MAX_FORMS = 3;
// Lets asynchronous validation finish rendering before the after snapshot.
const SETTLE_MS = 1_500;
const NETWORK_IDLE_CAP_MS = 5_000;
const MAX_ERROR_TEXT = 200;
const MAX_SUGGESTIONS = 3;
const MATCH_PREFIX = 20;
const EXPECTED = "errors announced and focus moved to first error";
// A custom element so sibling :nth-of-type selectors (the submit control's own) are unaffected.
const SENTINEL_TAG = "bell-a11y-submit-sentinel";
const SENTINEL_STYLE = "position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)";

interface FoundForm {
  selector: string;
  html: string;
  submit: { selector: string; html: string } | null;
}

interface FieldSnapshot {
  selector: string;
  html: string;
  ariaInvalid: boolean;
  /** aria-invalid="true", or :invalid when the browser validates the form natively. */
  invalid: boolean;
  /** Visible text lines of the elements named by aria-describedby and aria-errormessage. */
  described: string[];
}

interface Snapshot {
  found: boolean;
  lines: string[];
  fields: FieldSnapshot[];
  active: string | null;
}

// Called with (scopeSelector or null); forms in scope in document order, each with its first usable submit control.
const FORMS_FN = `function (scopeSel) {
  var uniqueSelector = (${uniqueSelectorSource});
  var snippet = (${snippetSource});
  var FORM = 'form, [role="form" i]';
  var root = scopeSel === null ? document.documentElement : document.querySelector(scopeSel);
  if (root === null) return [];
  var all = Array.prototype.slice.call(root.querySelectorAll(FORM));
  if (root.matches(FORM)) all.unshift(root);
  var forms = all.filter(function (f) {
    return !all.some(function (o) { return o !== f && o.contains(f); });
  });
  var controls = Array.prototype.slice.call(document.querySelectorAll('button, input[type="submit" i], input[type="image" i]'));
  return forms.map(function (f) {
    var submit = null;
    for (var i = 0; i < controls.length && submit === null; i++) {
      var c = controls[i];
      var owned = f.localName === "form" ? c.form === f : f.contains(c);
      if (owned && (c.type === "submit" || c.type === "image") && !c.disabled && c.checkVisibility()) submit = c;
    }
    return {
      selector: uniqueSelector(f),
      html: snippet(f),
      submit: submit === null ? null : { selector: uniqueSelector(submit), html: snippet(submit) }
    };
  });
}`;

// Called with (formSelector, submitSelector); returns a Snapshot.
const SNAPSHOT_FN = `function (formSel, submitSel) {
  var uniqueSelector = (${uniqueSelectorSource});
  var snippet = (${snippetSource});
  var SKIP_TYPES = ["hidden", "submit", "image", "button", "reset"];
  function lines(el) {
    return (el.innerText || "").split("\\n").map(function (l) { return l.replace(/\\s+/g, " ").trim(); }).filter(function (l) { return l !== ""; });
  }
  var active = document.activeElement;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
  var focused = !active || active === document.body || active === document.documentElement ? null : uniqueSelector(active);
  var form = document.querySelector(formSel);
  if (form === null) return { found: false, lines: [], fields: [], active: focused };
  var submit = document.querySelector(submitSel);
  var validating = form.localName === "form" && !form.noValidate && !(submit && submit.formNoValidate);
  var text = lines(form);
  var controls = form.localName === "form" ? form.elements : form.querySelectorAll("input, select, textarea");
  var fields = [];
  for (var i = 0; i < controls.length; i++) {
    var f = controls[i];
    if (["input", "select", "textarea"].indexOf(f.localName) === -1 || SKIP_TYPES.indexOf(f.type) !== -1) continue;
    var ids = ((f.getAttribute("aria-describedby") || "") + " " + (f.getAttribute("aria-errormessage") || "")).split(/\\s+/);
    var described = [];
    for (var j = 0; j < ids.length; j++) {
      var target = ids[j] === "" ? null : document.getElementById(ids[j]);
      if (target !== null && target.checkVisibility()) described = described.concat(lines(target));
    }
    text = text.concat(described);
    var ariaInvalid = (f.getAttribute("aria-invalid") || "").toLowerCase() === "true";
    fields.push({
      selector: uniqueSelector(f),
      html: snippet(f),
      ariaInvalid: ariaInvalid,
      invalid: ariaInvalid || (validating && f.matches(":invalid")),
      described: described
    });
  }
  return { found: true, lines: text, fields: fields, active: focused };
}`;

const firstLine = (error: unknown) => (error instanceof Error ? (error.message.split("\n")[0] ?? "") : "");
const normalize = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();
const cap = (text: string) => (text.length > MAX_ERROR_TEXT ? `${text.slice(0, MAX_ERROR_TEXT - 1)}…` : text);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function evaluate<T>(page: Page, fn: string, args: unknown[]): Promise<T> {
  return (await page.evaluate(`(${fn}).apply(null, ${JSON.stringify(args)})`)) as T;
}

async function probe(session: Session, transcript: TranscriptStep[], push: PushStep, issues: Issue[]): Promise<void> {
  const { page, driver, scope } = session;
  const bySelector = new Map((await buildExpectations(page, scope === undefined ? {} : { scope })).map((e) => [e.selector, e] as const));
  const ref = (selector: string, html: string): ElementRef => {
    const e = bySelector.get(selector);
    return e === undefined ? { selector, html } : elementRef(e);
  };
  const forms = await evaluate<FoundForm[]>(page, FORMS_FN, [scope ?? null]);
  if (forms.length === 0) {
    push({ action: "No forms found", spoken: "", result: "info" });
    return;
  }
  if (forms.length > MAX_FORMS) {
    push({ action: `Submit probe limited to the first ${MAX_FORMS} of ${forms.length} forms`, spoken: "", result: "info" });
  }
  const original = page.url();
  const restore = async () => {
    // Reload so later forms and checks (axe, tabOrder, links) see the original page; NVDA re-syncs as in withSession.
    try {
      if (page.url() === original) await page.reload({ waitUntil: "load" });
      else await page.goto(original, { waitUntil: "load" });
    } catch {
      // Playwright's message quotes the unredacted URL.
      throw new Error("the page could not be reloaded after submitting a form");
    }
    await page.waitForLoadState("networkidle", { timeout: NETWORK_IDLE_CAP_MS }).catch(() => undefined);
    await driver.focusWebContent(page);
  };

  for (const form of forms.slice(0, MAX_FORMS)) {
    const formRef = ref(form.selector, form.html);
    if (form.submit === null) {
      push({ action: "No submit button", spoken: "", element: formRef, result: "info" });
      continue;
    }
    const submit = form.submit;
    const submitRef = ref(submit.selector, submit.html);
    const name = submitRef.name?.trim() || "unnamed";
    const end = (action: string) => push({ action, spoken: "", element: formRef, result: "info" });

    let navigationBlocked = false;
    const guard = async (route: Route, request: Request) => {
      let mainNavigation = false;
      try {
        // Any top-level navigation, including popups opened by target=_blank or window.open.
        mainNavigation = request.isNavigationRequest() && request.frame().parentFrame() === null;
      } catch {
        // Service worker requests have no frame.
      }
      const method = request.method();
      if (mainNavigation) navigationBlocked = true;
      // "aborted" (net::ERR_ABORTED) leaves the current document in place instead of an error page.
      if (mainNavigation || (method !== "GET" && method !== "HEAD")) await route.abort("aborted").catch(() => undefined);
      else await route.continue().catch(() => undefined);
    };

    try {
      // Context-wide so popups are guarded too; service workers are blocked in withSession.
      await page.context().route("**/*", guard);
      try {
        const marker = uniqueMarker();
        const placed = await page.evaluate(
          ({ sel, tag, style, label }) => {
            const control = document.querySelector(sel);
            if (!(control instanceof HTMLElement)) return false;
            // Popups' first request can't be routed (noopener), so keep submissions in this tab where the guard blocks them; the page is reloaded afterwards.
            document.querySelectorAll("base[target]").forEach((b) => b.removeAttribute("target"));
            document.querySelectorAll("form").forEach((f) => f.setAttribute("target", "_self"));
            document.querySelectorAll("[formtarget]").forEach((b) => b.removeAttribute("formtarget"));
            window.open = () => null;
            const sentinel = document.createElement(tag);
            sentinel.tabIndex = -1;
            sentinel.setAttribute("role", "group");
            sentinel.setAttribute("aria-label", label);
            sentinel.setAttribute("style", style);
            control.before(sentinel);
            sentinel.focus();
            return document.activeElement === sentinel;
          },
          { sel: submit.selector, tag: SENTINEL_TAG, style: SENTINEL_STYLE, label: marker },
        );
        if (!placed) {
          end("Could not move focus to the submit button");
          continue;
        }
        const refocus = async () => {
          const focused = await page.evaluate((tag) => {
            const sentinel = document.querySelector(tag);
            if (!(sentinel instanceof HTMLElement)) return false;
            sentinel.blur();
            sentinel.focus();
            return document.activeElement === sentinel;
          }, SENTINEL_TAG);
          if (!focused) throw new Error("Submit probe: the focus sentinel could not be re-focused.");
        };
        // Same as enterScope: NVDA confirms the sentinel, then a real Tab gives it the submit control as its focus.
        await driver.waitForFocus(marker, { page, refocus });
        await driver.press("Tab");
        const before = await evaluate<Snapshot>(page, SNAPSHOT_FN, [form.selector, submit.selector]);
        if (!before.found || before.active !== submit.selector) {
          end("Submit button could not be reached with Tab");
          continue;
        }

        const phrases = await driver.press("Enter");
        await sleep(SETTLE_MS);
        const after = await evaluate<Snapshot>(page, SNAPSHOT_FN, [form.selector, submit.selector]);

        const seen = new Set(before.lines);
        const fresh = [...new Set(after.lines.filter((l) => !seen.has(l)))];
        const invalid = after.fields.filter((f) => f.invalid);
        const moved = after.active !== submit.selector;
        const errors = invalid.length > 0 || fresh.length > 0;
        const spoken = phrases.join(" | ");
        const index = push({ action: `Enter on submit (${name})`, spoken, element: submitRef, expected: EXPECTED, result: "info" });
        if (navigationBlocked) end("Form tried to submit (blocked)");
        else if (!errors) end("No errors shown after submit");
        if (!errors) continue;

        const steps = (...more: string[]) => [
          "Open the page in Chrome with NVDA running",
          "Leave the form's fields empty",
          `Tab to the "${name}" button and press Enter`,
          ...more,
        ];
        const fieldName = (f: FieldSnapshot) => ref(f.selector, f.html).name?.trim() || f.selector;
        const found: Issue[] = [];
        if (!moved) {
          found.push(
            makeIssue("form-error-focus-not-moved", {
              message: `After Enter on "${name}", errors were shown but focus stayed on the button.`,
              element: formRef,
              expected: "focus moves to the first invalid field or an error summary",
              actual: "focus stays on the submit button",
              stepsToReproduce: steps("Focus stays on the button"),
              transcriptRefs: [index],
            }),
          );
        }
        const heard = normalize(phrases.join(" "));
        const announced = fresh.some((t) => heard.includes(normalize(t).slice(0, MATCH_PREFIX)));
        if (!moved && fresh.length > 0 && !announced) {
          const first = cap(fresh[0] ?? "");
          found.push(
            makeIssue("form-error-not-announced", {
              message: `After Enter on "${name}", the error "${first}" appeared but NVDA did not announce it.`,
              element: formRef,
              expected: "the new error message is spoken",
              actual: spoken === "" ? "nothing spoken" : `NVDA said "${spoken}"`,
              stepsToReproduce: steps(`"${first}" appears but NVDA does not read it`),
              transcriptRefs: [index],
            }),
          );
        }
        const flagged = new Set<string>();
        const target = moved ? invalid.find((f) => f.selector === after.active) : undefined;
        if (target !== undefined && !phrases.some((p) => parseNvdaPhrase(p).states.includes("invalid"))) {
          flagged.add(target.selector);
          found.push(
            makeIssue("form-invalid-not-announced", {
              message: `Focus moved to field "${fieldName(target)}" after submit, but NVDA did not say "invalid entry".`,
              element: ref(target.selector, target.html),
              expected: '"invalid entry" announced',
              actual: "not announced",
              stepsToReproduce: steps(`Focus moves to "${fieldName(target)}"; NVDA does not say "invalid entry"`),
              transcriptRefs: [index],
            }),
          );
        }
        const freshSet = new Set(fresh);
        for (const f of after.fields) {
          const error = f.described.find((l) => freshSet.has(l));
          if (f.ariaInvalid || flagged.has(f.selector) || error === undefined) continue;
          flagged.add(f.selector);
          found.push(
            makeIssue("form-invalid-not-announced", {
              message: `Field "${fieldName(f)}" shows the error "${cap(error)}" but is not marked invalid.`,
              element: ref(f.selector, f.html),
              expected: 'aria-invalid="true" while the error is shown',
              actual: "not marked invalid",
              stepsToReproduce: steps(`Inspect the element: ${f.selector} has no aria-invalid="true"`),
              transcriptRefs: [index],
            }),
          );
        }
        if (fresh.length > 0) {
          const texts = fresh.slice(0, MAX_SUGGESTIONS).map((t) => `"${cap(t)}"`);
          found.push(
            makeIssue("form-error-suggestion", {
              message: `Confirm these error messages explain how to fix the input: ${texts.join("; ")}`,
              element: formRef,
              stepsToReproduce: steps("Read each error message"),
              transcriptRefs: [index],
            }),
          );
        }
        issues.push(...found);
        const step = transcript[index];
        if (step) step.result = found.some((i) => i.ruleId !== "form-error-suggestion") ? "fail" : "pass";
      } finally {
        await page.context().unroute("**/*", guard);
      }
    } finally {
      await page
        .evaluate((tag) => document.querySelectorAll(tag).forEach((el) => el.remove()), SENTINEL_TAG)
        .catch(() => undefined);
      await restore();
    }
  }
}

/** Presses Enter on each form's submit button (max 3) with non-GET requests and page navigations blocked; reloads after each. */
export async function runSubmitProbe(session: Session, transcript: TranscriptStep[]): Promise<Issue[]> {
  const push = (step: Omit<TranscriptStep, "index" | "checkId">) => {
    const index = transcript.length;
    transcript.push({ index, checkId: "forms", ...step });
    return index;
  };
  const issues: Issue[] = [];
  try {
    await probe(session, transcript, push, issues);
  } catch (error) {
    const reason = firstLine(error);
    push({ action: reason === "" ? "Submit probe stopped" : `Submit probe stopped: ${reason}`, spoken: "", result: "info" });
  }
  return issues;
}
