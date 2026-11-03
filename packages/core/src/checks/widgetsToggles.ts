import type { Page } from "playwright";
import { uniqueSelectorSource } from "../ax/selector.js";
import { snippetSource } from "../ax/snippet.js";
import { focusControlViaNvda } from "../runner/focusControl.js";
import { makeIssue } from "./issue.js";
import {
  announced,
  type Ctx,
  firstLine,
  type Found,
  guardedProbe,
  OPEN_PAGE,
  poll,
  restoreOriginal,
  says,
  SETTLE_MS,
  SIDE_EFFECT_NAME,
  sleep,
  speech,
  withLateSpeech,
} from "./widgetsShared.js";

export const MAX_TOGGLES = 5;
export const MAX_RADIO_GROUPS = 5;

export interface Toggle extends Found {
  /** toggle: a button with aria-pressed="true|false". */
  kind: "checkbox" | "switch" | "toggle";
  /** A submit or reset button with a form owner; Space would submit or reset the form. */
  submitInForm?: true;
}

export interface RadioGroup {
  /** Visible, enabled radios of one group in document order; at least two. */
  radios: Found[];
  /** Index of the checked radio, or 0 when none is checked. */
  target: number;
  /** input type=radio, not ARIA radios. */
  native: boolean;
  /** Some ARIA radio other than the target has tabIndex >= 0, so Tab can reach it. */
  othersTabbable: boolean;
}

interface ToggleState {
  /** "true", "false", "mixed" or the raw attribute value; null when unset. */
  state: string | null;
  focused: boolean;
}

interface RadioState {
  /** Index of the focused radio; -1 when focus is elsewhere. */
  index: number;
  checked: boolean[];
}

const KIND_LABEL: Record<Toggle["kind"], string> = { checkbox: "check box", switch: "switch", toggle: "toggle button" };

// NVDA 2026.2 wording for each new state, with the parseNvda state it maps to.
const STATE_WORDS: Record<Toggle["kind"], Partial<Record<string, readonly [string, string]>>> = {
  checkbox: { true: ["checked", "checked=true"], false: ["not checked", "checked=false"], mixed: ["half checked", "checked=mixed"] },
  switch: { true: ["on", "checked=true"], false: ["off", "checked=false"] },
  toggle: { true: ["pressed", "pressed=true"], false: ["not pressed", "pressed=false"], mixed: ["half pressed", "pressed=mixed"] },
};

// Called with (scopeSelector or null); usable checkboxes, switches, toggle buttons and radio groups in scope, in document order.
const FIND_FN = `function (scopeSel) {
  var uniqueSelector = (${uniqueSelectorSource});
  var snippet = (${snippetSource});
  var root = scopeSel === null ? document.documentElement : document.querySelector(scopeSel);
  if (root === null) return { toggles: [], radioGroups: [] };
  function all(sel) {
    var list = Array.prototype.slice.call(root.querySelectorAll(sel));
    if (root.matches(sel)) list.unshift(root);
    return list;
  }
  function role(el) { return (el.getAttribute("role") || "").trim().split(/\\s+/)[0].toLowerCase(); }
  function clean(s) { return (s || "").replace(/\\s+/g, " ").trim(); }
  function usable(el) {
    return el.checkVisibility() && !el.matches(":disabled") && (el.getAttribute("aria-disabled") || "").toLowerCase() !== "true";
  }
  function found(el) {
    var labelled = el.labels && el.labels.length > 0 ? el.labels[0].textContent : "";
    return { selector: uniqueSelector(el), html: snippet(el), label: clean(el.getAttribute("aria-label") || labelled || el.textContent) };
  }
  function inputType(el) { return el.localName === "input" ? el.type : ""; }
  function isRadio(el) {
    var r = role(el);
    return inputType(el) === "radio" ? r === "" || r === "radio" : r === "radio";
  }
  function kind(el) {
    var r = role(el);
    var t = inputType(el);
    if (t === "checkbox") return r === "" || r === "checkbox" ? "checkbox" : r === "switch" ? "switch" : null;
    if (r === "checkbox" || r === "switch") return r;
    var implicit = el.localName === "button" || ["button", "submit", "reset"].indexOf(t) !== -1;
    var pressed = (el.getAttribute("aria-pressed") || "").trim().toLowerCase();
    if ((r !== "button" && !(r === "" && implicit)) || (pressed !== "true" && pressed !== "false")) return null;
    // Disclosures and popup triggers belong to their own probes.
    var popup = (el.getAttribute("aria-haspopup") || "").trim().toLowerCase();
    return el.hasAttribute("aria-expanded") || (popup !== "" && popup !== "false") ? null : "toggle";
  }
  function members(el) {
    var inScope = function (r) { return root.contains(r); };
    if (inputType(el) === "radio") {
      if (!el.name) return [el];
      return Array.prototype.filter.call(el.getRootNode().querySelectorAll('input[type="radio"]'), function (r) {
        return r.name === el.name && r.form === el.form && isRadio(r);
      }).filter(inScope);
    }
    var g = el.parentElement;
    while (g !== null && role(g) !== "radiogroup") g = g.parentElement;
    var container = g || el.parentElement;
    return Array.prototype.filter.call(container.querySelectorAll("[role]"), function (r) {
      if (!isRadio(r) || inputType(r) === "radio") return false;
      var p = r.parentElement;
      while (p !== null && p !== container && role(p) !== "radiogroup") p = p.parentElement;
      return p === container;
    }).filter(inScope);
  }
  function isChecked(el) {
    return inputType(el) === "radio" ? el.checked : (el.getAttribute("aria-checked") || "").trim().toLowerCase() === "true";
  }
  var toggles = [];
  var radioGroups = [];
  var seen = [];
  all("input, button, [role], [aria-pressed]").forEach(function (el) {
    if (isRadio(el)) {
      if (seen.indexOf(el) !== -1) return;
      var group = members(el);
      seen.push.apply(seen, group);
      var radios = group.filter(usable);
      if (radios.length < 2) return;
      var checked = radios.filter(isChecked)[0];
      var target = checked ? radios.indexOf(checked) : 0;
      radioGroups.push({
        radios: radios.map(found),
        target: target,
        native: inputType(radios[0]) === "radio",
        othersTabbable: radios.some(function (r, i) { return i !== target && inputType(r) !== "radio" && r.tabIndex >= 0; }),
      });
      return;
    }
    var k = kind(el);
    if (k === null || !usable(el)) return;
    var f = found(el);
    f.kind = k;
    var type = el.localName === "button" || el.localName === "input" ? el.type : "";
    if (k === "toggle" && (type === "submit" || type === "reset") && el.form !== null) f.submitInForm = true;
    toggles.push(f);
  });
  return { toggles: toggles, radioGroups: radioGroups };
}`;

export function findTogglesAndRadios(page: Page, scope: string | null): Promise<{ toggles: Toggle[]; radioGroups: RadioGroup[] }> {
  return page.evaluate(`(${FIND_FN}).apply(null, ${JSON.stringify([scope])})`) as Promise<{ toggles: Toggle[]; radioGroups: RadioGroup[] }>;
}

function toggleState(page: Page, t: Toggle): Promise<ToggleState> {
  return page.evaluate(
    ({ sel, attr }) => {
      const el = document.querySelector(sel);
      let active = document.activeElement;
      while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
      if (el === null) return { state: null, focused: false };
      const state =
        el instanceof HTMLInputElement && el.type === "checkbox"
          ? el.indeterminate
            ? "mixed"
            : String(el.checked)
          : el.getAttribute(attr)?.trim().toLowerCase() || null;
      return { state, focused: active === el };
    },
    { sel: t.selector, attr: t.kind === "toggle" ? "aria-pressed" : "aria-checked" },
  );
}

function radioState(page: Page, selectors: string[]): Promise<RadioState> {
  return page.evaluate((sels) => {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    const radios = sels.map((s) => document.querySelector(s));
    return {
      index: active === null ? -1 : radios.indexOf(active),
      checked: radios.map((r) =>
        r instanceof HTMLInputElement && r.type === "radio" ? r.checked : (r?.getAttribute("aria-checked") ?? "").trim().toLowerCase() === "true",
      ),
    };
  }, selectors);
}

async function probeToggle(ctx: Ctx, t: Toggle): Promise<void> {
  const { session, push, issues } = ctx;
  const { page, driver } = session;
  const element = ctx.ref(t);
  const name = ctx.name(t);
  const label = KIND_LABEL[t.kind];
  const info = (action: string, spoken = "") => push({ action, spoken, element, result: "info" });
  if (t.submitInForm === true) {
    info("Skipped: submit/reset button in a form");
    return;
  }
  if (SIDE_EFFECT_NAME.test(name)) {
    info("Skipped: name suggests a side effect");
    return;
  }
  const read = () => toggleState(page, t);
  const word = (state: string | null) => (state === null ? undefined : STATE_WORDS[t.kind][state]?.[0]);

  await guardedProbe(ctx, element, `"${name}" tried to navigate (blocked)`, async () => {
    const focus = await focusControlViaNvda(session, t.selector);
    if (!focus.ok) {
      info(`"${name}" could not be reached with Tab`);
      return false;
    }
    const before = await read();
    // Returns true (reload the page) when the second Space did not bring back the original state.
    const restore = async (press: () => Promise<unknown>) => {
      await press();
      if ((await poll(read, (s) => s.state === before.state)).state === before.state) return false;
      info("State not restored; page reloaded");
      return true;
    };
    const action = `Space on ${label} "${name}"`;
    const phrases = await driver.press("Space");
    let after = await poll(read, (s) => s.state !== before.state);
    let viaNvda = true;
    if (after.state === before.state && after.focused) {
      // NVDA's click may land late.
      await sleep(SETTLE_MS);
      after = await read();
    }
    if (after.state === before.state && after.focused) {
      // NVDA's browse-mode Space is a click; the same key sent to the page reaches keydown-only controls.
      await page.keyboard.press("Space");
      after = await poll(read, (s) => s.state !== before.state);
      viaNvda = false;
    }
    const spoken = speech(phrases);
    if (!after.focused) {
      info(action, spoken);
      info("Focus moved away after Space");
      return true;
    }
    if (after.state === before.state && ctx.guard.requestsBlocked > 0) {
      info(action, spoken);
      info("State change needs a request that was blocked; not judged");
      return false;
    }
    if (after.state === before.state) {
      const index = push({ action, spoken, element, expected: "the state changes", result: "fail" });
      issues.push(
        makeIssue("toggle-state-not-changed", {
          message: `Pressing Space on ${label} "${name}" did not change its state.`,
          element,
          expected: "Space toggles the state",
          actual: `the state stays ${word(before.state) === undefined ? "unset" : `"${word(before.state)}"`}`,
          stepsToReproduce: [OPEN_PAGE, `Tab to "${name}"`, "Press Space", "The state does not change"],
          transcriptRefs: [index],
        }),
      );
      return false;
    }
    if (!viaNvda) {
      info(action, spoken);
      info("Space did not reach the page through NVDA");
      return restore(() => page.keyboard.press("Space"));
    }

    const words = after.state === null ? undefined : STATE_WORDS[t.kind][after.state];
    if (words === undefined) {
      info(action, spoken);
      info(`New state "${after.state ?? ""}" has no NVDA wording to check`);
    } else {
      const [newWord, newState] = words;
      const heard = await withLateSpeech(ctx, phrases, (p) => says(p, newState));
      const ok = says(heard, newState);
      const heardText = speech(heard);
      const index = push({ action, spoken: heardText, element, expected: `"${newWord}" announced`, result: ok ? "pass" : "fail" });
      if (!ok) {
        issues.push(
          makeIssue("toggle-state-not-announced", {
            message: `NVDA did not announce the new state of ${label} "${name}" after Space.`,
            element,
            expected: `"${newWord}"`,
            actual: heardText === "" ? "nothing spoken" : `NVDA said "${heardText}"`,
            stepsToReproduce: [OPEN_PAGE, `Tab to "${name}"`, "Press Space", `NVDA does not say "${newWord}"`],
            transcriptRefs: [index],
          }),
        );
      }
    }
    return restore(async () => info(`${action} (restore)`, speech(await driver.press("Space"))));
  });
}

async function probeRadioGroup(ctx: Ctx, group: RadioGroup): Promise<void> {
  const { session, push, issues } = ctx;
  const { page, driver } = session;
  const target = group.radios[group.target];
  if (target === undefined) return;
  const element = ctx.ref(target);
  const name = ctx.name(target);
  const info = (action: string, spoken = "") => push({ action, spoken, element, result: "info" });
  if (group.radios.some((r) => SIDE_EFFECT_NAME.test(ctx.name(r)))) {
    info("Skipped: name suggests a side effect");
    return;
  }
  const read = () => radioState(page, group.radios.map((r) => r.selector));

  await guardedProbe(ctx, element, `"${name}" tried to navigate (blocked)`, async () => {
    const focus = await focusControlViaNvda(session, target.selector);
    if (!focus.ok) {
      info(`Radio button "${name}" could not be reached with Tab`);
      return false;
    }
    info(`Tab to radio button "${name}"`, speech(focus.spoken));
    const before = await read();
    const same = (s: RadioState) => s.index === before.index && s.checked.every((c, i) => c === before.checked[i]);
    const restore = async (press: () => Promise<unknown>) => {
      await press();
      if (same(await poll(read, same))) return false;
      info("Selection not restored; page reloaded");
      return true;
    };
    // From the last radio go backwards, so groups that do not wrap still move.
    const forward = group.target < group.radios.length - 1;
    const [key, back] = forward ? (["ArrowDown", "ArrowUp"] as const) : (["ArrowUp", "ArrowDown"] as const);
    const action = `${key} on radio button "${name}"`;
    const expected = `${key} moves focus to the ${forward ? "next" : "previous"} radio button and checks it`;
    const phrases = await driver.press(key);
    let now = await poll(read, (s) => s.index !== group.target);
    let viaNvda = true;
    if (now.index === group.target) {
      // Browse mode keeps arrows for NVDA; a key sent straight to the page tells that apart from a group that ignores it.
      await page.keyboard.press(key);
      now = await poll(read, (s) => s.index !== group.target);
      viaNvda = false;
    }
    const spoken = speech(phrases);
    if (now.index < 0) {
      info(action, spoken);
      info(`Focus left the radio group after ${key}`);
      return true;
    }
    const moved = group.radios[now.index];
    if (moved === undefined || now.index === group.target || now.checked[now.index] !== true) {
      const stayed = moved === undefined || now.index === group.target;
      const movedName = moved === undefined ? "" : ctx.name(moved);
      if (!stayed && group.native) {
        // NVDA's browse cursor settings can move focus without checking a native radio.
        info(action, spoken);
        info(`Focus moved to "${movedName}" but it was not checked; not judged for native radio buttons`);
        return !same(now);
      }
      const index = push({ action, spoken, element, expected, result: "fail" });
      // Without Tab access to the other radios, arrows are the only way to reach them.
      const unreachable = stayed && !group.othersTabbable;
      issues.push(
        makeIssue(unreachable ? "radio-arrow-keys" : "radio-arrow-keys-missing", {
          message: stayed
            ? `${key} did not move focus and selection from radio button "${name}" to another radio button in its group.`
            : `${key} moved focus from radio button "${name}" to "${movedName}" but did not check it; selection does not follow focus.`,
          element,
          expected,
          actual: stayed ? "focus stays on the same radio button" : `focus moves to "${movedName}" but it is not checked`,
          stepsToReproduce: [
            OPEN_PAGE,
            `Tab to the radio button "${name}"`,
            `Press ${key}`,
            stayed ? "The checked radio button does not change" : `"${movedName}" gets focus but is not checked`,
          ],
          transcriptRefs: [index],
        }),
      );
      return !same(now);
    }
    if (!viaNvda) {
      info(action, spoken);
      info("Arrow key did not reach the page through NVDA (browse mode)");
      return restore(() => page.keyboard.press(back));
    }

    const movedRef = ctx.ref(moved);
    const movedName = ctx.name(moved);
    const heard = await withLateSpeech(ctx, phrases, (p) => says(p, "checked=true") && announced(p, movedName));
    const heardText = speech(heard);
    const saidChecked = says(heard, "checked=true");
    const saidName = announced(heard, movedName);
    const ok = saidChecked && saidName;
    const index = push({ action, spoken: heardText, element: movedRef, expected: `"${movedName}" and "checked" announced`, result: ok ? "pass" : "fail" });
    if (!ok) {
      const missing = saidChecked
        ? `the name of radio button "${movedName}"`
        : saidName
          ? `"checked" for radio button "${movedName}"`
          : `the name or "checked" for radio button "${movedName}"`;
      const expectedWords = saidChecked ? `"${movedName}"` : saidName ? `"checked"` : `"${movedName}", "checked"`;
      issues.push(
        makeIssue("toggle-state-not-announced", {
          message: `NVDA did not say ${missing} after ${key}.`,
          element: movedRef,
          expected: expectedWords,
          actual: heardText === "" ? "nothing spoken" : `NVDA said "${heardText}"`,
          stepsToReproduce: [OPEN_PAGE, `Tab to the radio button "${name}"`, `Press ${key}`, `NVDA does not say ${expectedWords}`],
          transcriptRefs: [index],
        }),
      );
    }
    return restore(async () => push({ action: `${back} (restore)`, spoken: speech(await driver.press(back)), element: movedRef, result: "info" }));
  });
}

/** Presses Space twice on each checkbox, switch and toggle button through NVDA (state change, then restore); errors stop only this probe. */
export async function probeToggles(ctx: Ctx, toggles: Toggle[]): Promise<void> {
  try {
    for (const t of toggles) await probeToggle(ctx, t);
  } catch (error) {
    const reason = firstLine(error);
    ctx.push({ action: reason === "" ? "Toggle probe stopped" : `Toggle probe stopped: ${reason}`, spoken: "", result: "info" });
    // The radio probe runs next and needs the original page.
    await restoreOriginal(ctx);
  }
}

/** Moves each radio group's selection with an arrow key through NVDA and back; never Space or Enter. Errors stop only this probe. */
export async function probeRadioGroups(ctx: Ctx, groups: RadioGroup[]): Promise<void> {
  try {
    for (const g of groups) await probeRadioGroup(ctx, g);
  } catch (error) {
    const reason = firstLine(error);
    ctx.push({ action: reason === "" ? "Radio group probe stopped" : `Radio group probe stopped: ${reason}`, spoken: "", result: "info" });
  }
}
