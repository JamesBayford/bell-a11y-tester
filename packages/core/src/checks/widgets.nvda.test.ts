import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withSession } from "../runner/session.js";
import { startFixtureServer, type FixtureServer } from "../testing/fixtureServer.js";
import { nvdaTestTimeout, useNvdaHarness } from "../testing/nvdaTestHarness.js";
import type { CheckResult } from "../types.js";
import { runWidgetsCheck } from "./widgets.js";

const FIXTURES = fileURLToPath(new URL("../../test-fixtures/", import.meta.url));
const nvdaHarness = useNvdaHarness();

// The request guard needs http: pages.
let server: FixtureServer;
beforeAll(async () => {
  server = await startFixtureServer(FIXTURES);
});
afterAll(async () => {
  await server.close();
});

async function run(name: string, scope?: string): Promise<{ result: CheckResult; detail: string; activated: number; forbiddenKeys: number }> {
  const { result, counts } = await withSession(
    { url: server.url(name), driver: nvdaHarness.driver(), ...(scope !== undefined && { scope }) },
    async (s) => {
      const result = await runWidgetsCheck(s);
      // Fixture test hooks; 0 on pages without them.
      const counts = await s.page.evaluate(() => [Number(sessionStorage.getItem("activated") ?? 0), Number(sessionStorage.getItem("forbidden-keys") ?? 0)]);
      return { result, counts };
    },
  );
  const detail = JSON.stringify({ error: result.error, spoken: result.transcript.map((s) => `${s.result}: ${s.action}: ${s.spoken}`) });
  return { result, detail, activated: counts[0] ?? -1, forbiddenKeys: counts[1] ?? -1 };
}

const bySelector = (result: CheckResult) =>
  result.issues.map((i) => [i.ruleId, i.element?.selector]).sort((a, b) => String(a).localeCompare(String(b)));

// One waitForFocus per disclosure and tab list (bad page: 3 + 2), plus the final reload's focusWebContent.
describe("runWidgetsCheck with NVDA", { timeout: nvdaTestTimeout({ focusCalls: 2, waitForFocusCalls: 5, workMs: 90_000 }) }, () => {
  it("good page: no issues", async () => {
    const { result, detail } = await run("widgets-good.html");
    expect(result.status, detail).toBe("completed");
    expect(bySelector(result), detail).toEqual([]);
    expect(result.transcript.filter((s) => s.result === "fail"), detail).toEqual([]);
    expect(result.transcript.some((s) => s.action.startsWith("Widget probe stopped")), detail).toBe(false);
  });

  it("bad page: the exact rule ids per element", async () => {
    const { result, detail } = await run("widgets-bad.html");
    expect(result.status, detail).toBe("completed");
    expect(bySelector(result), detail).toEqual([
      ["tabs-arrow-keys", "#no-arrows"],
      ["tabs-selected-not-announced", "#tab-plus"],
      ["widget-expanded-not-announced", "#no-expanded"],
      ["widget-expanded-not-announced", "#stale"],
    ]);
  });
});

// Bad page: 3 triggers plus the close control need waitForFocus; one restore per trigger plus the final reload.
describe("runWidgetsCheck dialogs with NVDA", { timeout: nvdaTestTimeout({ focusCalls: 5, waitForFocusCalls: 4, workMs: 120_000 }) }, () => {
  it("good page: no dialog issues", async () => {
    const { result, detail } = await run("dialogs-good.html");
    expect(result.status, detail).toBe("completed");
    expect(bySelector(result), detail).toEqual([]);
    expect(result.transcript.filter((s) => s.result === "fail"), detail).toEqual([]);
    expect(result.transcript.some((s) => /probe stopped/.test(s.action)), detail).toBe(false);
  });

  it("bad page: the exact rule ids per element", async () => {
    const { result, detail } = await run("dialogs-bad.html");
    expect(result.status, detail).toBe("completed");
    expect(result.transcript.some((s) => /probe stopped/.test(s.action)), detail).toBe(false);
    expect(bySelector(result), detail).toEqual([
      ["dialog-escape-not-closing", "#open-terms"],
      ["dialog-focus-escapes", "#open-help"],
      ["dialog-focus-not-moved", "#open-join"],
      ["dialog-focus-not-returned", "#open-join"],
      ["dialog-focus-not-returned", "#open-promo"],
      ["dialog-no-name", "#banner"],
      ["dialog-no-name", "#open-join"],
    ]);
  });
});

// Bad page: 4 candidates need waitForFocus; one restore per candidate, one mid-probe reload and the final reload.
describe("runWidgetsCheck menus and comboboxes with NVDA", { timeout: nvdaTestTimeout({ focusCalls: 7, waitForFocusCalls: 4, workMs: 150_000 }) }, () => {
  it("good page: no menu or combobox issues", async () => {
    const { result, detail, activated, forbiddenKeys } = await run("menus-good.html");
    expect(result.status, detail).toBe("completed");
    expect(bySelector(result), detail).toEqual([]);
    expect(result.transcript.filter((s) => s.result === "fail"), detail).toEqual([]);
    expect(result.transcript.some((s) => /probe stopped/.test(s.action)), detail).toBe(false);
    expect(activated, detail).toBe(0);
    expect(forbiddenKeys, detail).toBe(0);
  });

  it("bad page: the exact rule ids per element", async () => {
    const { result, detail, activated, forbiddenKeys } = await run("menus-bad.html");
    expect(result.status, detail).toBe("completed");
    expect(result.transcript.some((s) => /probe stopped/.test(s.action)), detail).toBe(false);
    // #sort: its div items are not focusable, so this stays a 2.1.1 fail rather than menu-arrow-keys.
    expect(bySelector(result), detail).toEqual([
      ["combobox-option-not-announced", "#dest"],
      ["menu-not-keyboard-operable", "#share"],
      ["menu-not-keyboard-operable", "#sort"],
    ]);
    expect(activated, detail).toBe(0);
    expect(forbiddenKeys, detail).toBe(0);
  });
});

// Good scope: 5 candidates need waitForFocus; one restore after the listbox button and the final reload.
describe(
  "runWidgetsCheck toggles, radio groups and listbox buttons with NVDA",
  { timeout: nvdaTestTimeout({ focusCalls: 4, waitForFocusCalls: 5, workMs: 120_000 }) },
  () => {
    it("good controls: no issues", async () => {
      const { result, detail, activated, forbiddenKeys } = await run("widgets-toggles.html", "#good");
      expect(result.status, detail).toBe("completed");
      expect(bySelector(result), detail).toEqual([]);
      expect(result.transcript.filter((s) => s.result === "fail"), detail).toEqual([]);
      expect(result.transcript.some((s) => /probe stopped/.test(s.action)), detail).toBe(false);
      expect(activated, detail).toBe(0);
      expect(forbiddenKeys, detail).toBe(0);
      // Either path is fine; logged so the lead can see whether NVDA or the page-key fallback did the work.
      for (const fallback of ["Arrow key did not reach the page through NVDA (browse mode)", "Space did not reach the page through NVDA"]) {
        const count = result.transcript.filter((s) => s.action === fallback).length;
        if (count > 0) console.info(`widgets-toggles #good: "${fallback}" x${count}`);
      }
    });

    it("bad controls: the exact rule ids per element", async () => {
      const { result, detail, activated, forbiddenKeys } = await run("widgets-toggles.html", "#bad");
      expect(result.status, detail).toBe("completed");
      expect(result.transcript.some((s) => /probe stopped/.test(s.action)), detail).toBe(false);
      expect(bySelector(result), detail).toEqual([
        ["radio-arrow-keys", "#tip-small"],
        ["toggle-state-not-changed", "#dead-check"],
        ["widget-expanded-not-announced", "#size"],
      ]);
      expect(activated, detail).toBe(0);
      expect(forbiddenKeys, detail).toBe(0);
    });
  },
);
