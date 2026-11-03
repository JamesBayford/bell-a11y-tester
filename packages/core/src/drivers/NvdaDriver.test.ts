import type { Page } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlaceResult } from "./foregroundWindow.js";

const mocks = vi.hoisted(() => ({
  nvdaStart: vi.fn<(options: unknown) => Promise<void>>(),
  nvdaPerform: vi.fn<(command: unknown, options?: unknown) => Promise<void>>(),
  nvdaPress: vi.fn<(key: string) => Promise<void>>(),
  relayClose: vi.fn(() => Promise.resolve()),
  followerJoined: vi.fn<() => Promise<void>>(() => Promise.reject(new Error("NVDA did not connect"))),
  foreground: vi.fn<(titlePrefix: string, timeoutMs?: number) => Promise<PlaceResult>>(),
  escapeShield: vi.fn((_page: unknown, fn: () => Promise<unknown>) => fn()),
  speech: [] as string[],
}));

vi.mock("@guidepup/guidepup", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@guidepup/guidepup")>();
  return {
    ...actual,
    nvda: {
      version: "0.0.0-2026.2",
      keyboardCommands: actual.nvda.keyboardCommands,
      start: mocks.nvdaStart,
      stop: () => Promise.resolve(),
      perform: mocks.nvdaPerform,
      press: mocks.nvdaPress,
    },
  };
});

vi.mock("node:child_process", () => ({
  // tasklist reports no nvda.exe; nvda.exe --quit succeeds.
  execFile: (_file: string, _args: string[], ...rest: unknown[]) => {
    const callback = rest.at(-1) as (error: null, result: { stdout: string; stderr: string }) => void;
    callback(null, { stdout: "", stderr: "" });
  },
}));

vi.mock("./foregroundWindow.js", () => ({ placeBehindForeground: mocks.foreground, FOREGROUND_TIMEOUT_MS: 10_000 }));

vi.mock("../util/escapeShield.js", () => ({ withEscapeShield: mocks.escapeShield }));

vi.mock("../nvda/loopbackRelay.js", () => ({
  loadNvdaRelayCert: () => ({ certPem: "", keyPem: "", fingerprint: "" }),
  nvdaExecutablePath: () => "nvda.exe",
  nvdaLoopbackSettings: () => ({ remote: { controlServer: { host: "relay" } } }),
  startLoopbackRelay: () =>
    Promise.resolve({
      followerJoined: mocks.followerJoined(),
      close: mocks.relayClose,
      takeSpeech: () => mocks.speech.splice(0),
      clearSpeech: () => {
        mocks.speech.length = 0;
      },
    }),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
  vi.clearAllMocks();
  mocks.speech.length = 0;
});

// Fakes the clock so the multi-second NVDA confirmation window finishes instantly.
async function underFakeClock<T>(action: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
  let done = false;
  const result = action().finally(() => {
    done = true;
  });
  result.catch(() => undefined);
  while (!done) await vi.advanceTimersByTimeAsync(100);
  return result;
}

describe("classifyProbe", () => {
  it.each([
    ["", "empty"],
    ["  ", "empty"],
    ["Bell Tester amber birch - Google Chrome for Testing", "marker"],
    ["Bell A 11y session fixture - Google Chrome for Testing", "ourBrowser"],
    ["Inbox - Outlook", "other"],
    ["Bell - Google Chrome", "other"],
  ])("classifies %j as %s", async (spoken, expected) => {
    const { classifyProbe } = await import("./NvdaDriver.js");
    expect(classifyProbe(spoken, "bell tester amberbirch")).toBe(expected);
  });
});

describe("assertKnownKey", () => {
  it.each(["constructor", "toString", "Control+constructor", "NotAKey"])("rejects %s", async (key) => {
    const { assertKnownKey } = await import("./NvdaDriver.js");
    expect(() => assertKnownKey(key)).toThrow(/^Unknown key/);
  });

  it.each(["Shift+Tab", "Control+Home", "Tab", "Shift+1"])("accepts %s", async (key) => {
    const { assertKnownKey } = await import("./NvdaDriver.js");
    expect(() => assertKnownKey(key)).not.toThrow();
  });
});

describe("NVDA_SESSION_SETTINGS", () => {
  it("shares no section with the real relay settings", async () => {
    const relay = await vi.importActual<typeof import("../nvda/loopbackRelay.js")>("../nvda/loopbackRelay.js");
    const { NVDA_SESSION_SETTINGS } = await import("./NvdaDriver.js");
    const relaySections = Object.keys(relay.nvdaLoopbackSettings("ab:cd"));
    expect(relaySections).toEqual(["remote"]);
    expect(relaySections.filter((section) => Object.hasOwn(NVDA_SESSION_SETTINGS, section))).toEqual([]);
  });
});

describe.runIf(process.platform === "win32")("NvdaDriver.start settings", () => {
  it("passes the session settings merged with the relay settings to nvda.start", async () => {
    mocks.nvdaStart.mockResolvedValue(undefined);
    const { NvdaDriver } = await import("./NvdaDriver.js");

    await expect(new NvdaDriver().start()).rejects.toThrow("NVDA did not connect");
    expect(mocks.nvdaStart).toHaveBeenCalledWith({
      settings: {
        mouse: { enableMouseTracking: false },
        presentation: { reportHelpBalloons: false, reportTooltips: false },
        speech: { symbolLevel: 100 },
        documentFormatting: { reportLinkType: true },
        remote: { controlServer: { host: "relay" } },
      },
      capture: true,
    });
  });
});

describe.runIf(process.platform === "win32")("NvdaDriver.start notification warning", () => {
  it("warns once per process on stderr that NVDA reads Windows notifications", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.nvdaStart.mockResolvedValue(undefined);
    const { NvdaDriver } = await import("./NvdaDriver.js");

    await expect(new NvdaDriver().start()).rejects.toThrow("NVDA did not connect");
    await expect(new NvdaDriver().start()).rejects.toThrow("NVDA did not connect");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatch(/Do not disturb/);
    warn.mockRestore();
  });
});

describe.runIf(process.platform === "win32")("NvdaDriver.start one-shot guard", () => {
  it("refuses any later start while guidepup's start never settled", async () => {
    mocks.nvdaStart.mockReturnValue(new Promise<void>(() => undefined));
    const { NvdaDriver } = await import("./NvdaDriver.js");

    await expect(new NvdaDriver().start()).rejects.toThrow("NVDA did not connect");
    await expect(new NvdaDriver().start()).rejects.toThrow(
      "A previous NVDA start never completed; restart the process.",
    );
    expect(mocks.nvdaStart).toHaveBeenCalledTimes(1);
  });

  it("refuses a second driver while the first is still starting", async () => {
    let resolveStart!: () => void;
    mocks.nvdaStart.mockReturnValue(new Promise<void>((resolve) => (resolveStart = resolve)));
    const { NvdaDriver } = await import("./NvdaDriver.js");

    const first = new NvdaDriver().start();
    await expect(new NvdaDriver().start()).rejects.toThrow("A previous NVDA start never completed");
    resolveStart();
    await expect(first).rejects.toThrow("NVDA did not connect");
  });

  it("allows a new start once guidepup's start has settled", async () => {
    mocks.nvdaStart.mockResolvedValue(undefined);
    const { NvdaDriver } = await import("./NvdaDriver.js");

    await expect(new NvdaDriver().start()).rejects.toThrow("NVDA did not connect");
    await expect(new NvdaDriver().start()).rejects.toThrow("NVDA did not connect");
    expect(mocks.nvdaStart).toHaveBeenCalledTimes(2);
  });
});

describe.runIf(process.platform === "win32")("NvdaDriver.focusWebContent", () => {
  // Simulates NVDA: it reports our marker title once an Alt+Escape activates our window placed right behind the foreground.
  async function startedDriver(options: {
    initiallyOurs?: boolean;
    altEscapeWorks?: boolean;
    places?: PlaceResult[];
    restoreFails?: boolean;
    url?: string;
    titles?: string[];
    foreground?: () => Promise<PlaceResult>;
    driverOptions?: { focusTimeoutMs?: number; waitForFocusTimeoutMs?: number };
  }) {
    mocks.nvdaStart.mockResolvedValue(undefined);
    mocks.followerJoined.mockResolvedValueOnce(undefined);
    const { nvda } = await import("@guidepup/guidepup");
    const { NvdaDriver } = await import("./NvdaDriver.js");
    const titles = options.titles ?? [];
    const events: string[] = [];
    let marker = "";
    let ours = options.initiallyOurs ?? false;
    let behind = false;
    mocks.foreground.mockReset();
    mocks.foreground.mockImplementation(async () => {
      events.push("place");
      const result = options.foreground ? await options.foreground() : (options.places?.shift() ?? "behind");
      behind = result === "behind" || result === "top-after-null" || result === "top-after-topmost";
      return result;
    });
    mocks.nvdaPerform.mockImplementation((command) => {
      if (command === nvda.keyboardCommands.reportTitle) {
        events.push("reportTitle");
        mocks.speech.push(titles.shift() ?? (ours ? `${marker} - Google Chrome for Testing` : "Other window"));
      } else if (command === nvda.keyboardCommands.exitFocusMode) events.push("exitFocusMode");
      else if (command === nvda.keyboardCommands.reportCurrentFocus) events.push("reportCurrentFocus");
      else events.push("other");
      return Promise.resolve();
    });
    mocks.nvdaPress.mockImplementation((key) => {
      events.push(`press:${key}`);
      if (key === "Alt+Escape") {
        if (behind && options.altEscapeWorks !== false) ours = true;
        behind = false;
      } else mocks.speech.push("Fixture start");
      return Promise.resolve();
    });
    const evaluate = vi.fn((_fn: unknown, arg: unknown) => {
      if (typeof arg === "string") {
        marker = arg;
        return Promise.resolve({ hadTitle: false, text: "" });
      }
      return options.restoreFails ? Promise.reject(new Error("page closed")) : Promise.resolve(undefined);
    });
    const page = {
      bringToFront: () => Promise.resolve(),
      url: () => options.url ?? "about:blank",
      evaluate,
      waitForFunction: () => Promise.resolve(),
    };
    const driver = new NvdaDriver(options.driverOptions);
    await driver.start();
    return { driver, evaluate, events, titles, page: page as unknown as Page, marker: () => marker };
  }

  const altEscapes = (events: string[]) => events.filter((e) => e === "press:Alt+Escape").length;

  it("confirms on the first probe without placing the window or pressing Alt+Escape", async () => {
    const { driver, events, page } = await startedDriver({ initiallyOurs: true });
    await driver.focusWebContent(page);
    expect(events).toEqual(["reportTitle", "exitFocusMode", "press:Control+Home"]);
    expect(mocks.foreground).not.toHaveBeenCalled();
    await driver.stop();
  });

  it("exitFocusMode performs only NVDA's exit focus mode command and logs no speech", async () => {
    const { driver, events } = await startedDriver({});
    await driver.exitFocusMode();
    expect(events).toEqual(["exitFocusMode"]);
    expect(mocks.escapeShield).not.toHaveBeenCalled();
    expect(await driver.spokenLog()).toEqual([]);
    await driver.stop();
    await expect(driver.exitFocusMode()).rejects.toThrow("NvdaDriver is not started.");
  });

  it("shields the page from Escape only around exitFocusMode", async () => {
    const { driver, events, page } = await startedDriver({ initiallyOurs: true });
    mocks.escapeShield.mockImplementationOnce(async (_page, fn) => {
      events.push("shield:on");
      try {
        return await fn();
      } finally {
        events.push("shield:off");
      }
    });
    await driver.focusWebContent(page);
    expect(events).toEqual(["reportTitle", "shield:on", "exitFocusMode", "shield:off", "press:Control+Home"]);
    expect(mocks.escapeShield).toHaveBeenCalledTimes(1);
    expect(mocks.escapeShield.mock.calls[0]?.[0]).toBe(page);
    await driver.stop();
  });

  it("removes the Escape shield and skips Control+Home when exitFocusMode throws", async () => {
    const { driver, events, page } = await startedDriver({ initiallyOurs: true });
    const { nvda } = await import("@guidepup/guidepup");
    const perform = mocks.nvdaPerform.getMockImplementation();
    mocks.nvdaPerform.mockImplementation((command, options) => {
      if (command !== nvda.keyboardCommands.exitFocusMode) return perform?.(command, options) ?? Promise.resolve();
      events.push("exitFocusMode");
      return Promise.reject(new Error("exit failed"));
    });
    mocks.escapeShield.mockImplementationOnce(async (_page, fn) => {
      events.push("shield:on");
      try {
        return await fn();
      } finally {
        events.push("shield:off");
      }
    });
    await expect(driver.focusWebContent(page)).rejects.toThrow("exit failed");
    expect(events).toEqual(["reportTitle", "shield:on", "exitFocusMode", "shield:off"]);
    await driver.stop();
  });

  it("places the window behind the foreground, presses Alt+Escape once, then leaves focus mode and goes to the top", async () => {
    const { driver, events, page, marker } = await startedDriver({});
    await driver.focusWebContent(page);
    expect(events).toEqual(["reportTitle", "place", "press:Alt+Escape", "reportTitle", "exitFocusMode", "press:Control+Home"]);
    expect(mocks.foreground).toHaveBeenCalledWith(marker(), 10_000);
    expect(marker()).toMatch(/^Bell Tester [a-z]+ [a-z]+ [a-z]+$/);
    await driver.stop();
  });

  it("when Windows already has our window in front, switches away, re-places, and switches back (2 presses)", async () => {
    const { driver, events, page } = await startedDriver({ places: ["already-foreground", "behind"] });
    await driver.focusWebContent(page);
    expect(events).toEqual([
      "reportTitle",
      "place",
      "press:Alt+Escape",
      "place",
      "press:Alt+Escape",
      "reportTitle",
      "exitFocusMode",
      "press:Control+Home",
    ]);
    await driver.stop();
  });

  it("does not press a second Alt+Escape if the re-place does not report behind", async () => {
    const { driver, events, page } = await startedDriver({
      places: ["already-foreground", "already-foreground", "behind"],
    });
    await underFakeClock(() => driver.focusWebContent(page));
    expect(events.slice(0, 4)).toEqual(["reportTitle", "place", "press:Alt+Escape", "place"]);
    expect(events.slice(4, 7)).toEqual(["reportTitle", "reportTitle", "reportTitle"]);
    await driver.stop();
  });

  it("probes up to 3 times after a switch and presses Escape only after confirmation", async () => {
    const { driver, events, page } = await startedDriver({ titles: ["Other window", "", "Search"] });
    await underFakeClock(() => driver.focusWebContent(page));
    expect(events).toEqual([
      "reportTitle",
      "place",
      "press:Alt+Escape",
      "reportTitle",
      "reportTitle",
      "reportTitle",
      "exitFocusMode",
      "press:Control+Home",
    ]);
    await driver.stop();
  });

  it("retries placement while the window title has not propagated yet", async () => {
    const { driver, events, page } = await startedDriver({ places: ["not-found", "not-found", "behind"] });
    await underFakeClock(() => driver.focusWebContent(page));
    expect(events).toEqual([
      "reportTitle",
      "place",
      "place",
      "place",
      "press:Alt+Escape",
      "reportTitle",
      "exitFocusMode",
      "press:Control+Home",
    ]);
    await driver.stop();
  });

  it("retries placement without Alt+Escape after a shell flyout and counts it as system panel", async () => {
    vi.stubEnv("BELL_A11Y_DEBUG_FOCUS", "1");
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { driver, events, page } = await startedDriver({ places: ["shell-flyout", "behind"] });
    await underFakeClock(() => driver.focusWebContent(page));
    expect(events).toEqual([
      "reportTitle",
      "place",
      "place",
      "press:Alt+Escape",
      "reportTitle",
      "exitFocusMode",
      "press:Control+Home",
    ]);
    expect(error.mock.calls[0]?.[0]).toMatch(/pressed Alt\+Escape 1 times, .*foreground topmost 0 times, system panel 1 times$/);
    error.mockRestore();
    vi.unstubAllEnvs();
    await driver.stop();
  });

  it("gives up after 3 not-found results and reports counts only", async () => {
    const { driver, events, evaluate, page } = await startedDriver({ foreground: () => Promise.resolve("not-found") });
    const error = (await underFakeClock(() => driver.focusWebContent(page)).catch((e: unknown) => e)) as Error;
    expect(error.message).toMatch(
      /after 1 probes .*; pressed Alt\+Escape 0 times, window not found 3 times, foreground null 0 times, foreground topmost 0 times, system panel 0 times\.$/,
    );
    expect(events).toEqual(["reportTitle", "place", "place", "place"]);
    expect(evaluate).toHaveBeenCalledTimes(2);
    await driver.stop();
  });

  it.each(["top-after-null", "top-after-topmost"] as const)(
    "after %s presses Alt+Escape exactly once, then confirms",
    async (placed) => {
      const { driver, events, page } = await startedDriver({ places: [placed] });
      await driver.focusWebContent(page);
      expect(events).toEqual(["reportTitle", "place", "press:Alt+Escape", "reportTitle", "exitFocusMode", "press:Control+Home"]);
      expect(altEscapes(events)).toBe(1);
      await driver.stop();
    },
  );

  it("accepts a top-after result on the re-place after switching away from our own window", async () => {
    const { driver, events, page } = await startedDriver({ places: ["already-foreground", "top-after-topmost"] });
    await driver.focusWebContent(page);
    expect(events).toEqual([
      "reportTitle",
      "place",
      "press:Alt+Escape",
      "place",
      "press:Alt+Escape",
      "reportTitle",
      "exitFocusMode",
      "press:Control+Home",
    ]);
    await driver.stop();
  });

  const PANEL_HINT = " A system panel such as Windows Search or Start may be open; close it and retry.";

  it.each([
    ["top-after-null", "foreground null 3 times, foreground topmost 0 times, system panel 0 times."],
    ["top-after-topmost", `foreground null 0 times, foreground topmost 3 times, system panel 0 times.${PANEL_HINT}`],
  ] as const)("keeps the 3-attempt cap when every place returns %s and reports separate counts", async (placed, counts) => {
    const { driver, events, page } = await startedDriver({ altEscapeWorks: false, foreground: () => Promise.resolve(placed) });
    const error = (await underFakeClock(() => driver.focusWebContent(page)).catch((e: unknown) => e)) as Error;
    expect(mocks.foreground).toHaveBeenCalledTimes(3);
    expect(altEscapes(events)).toBe(3);
    expect(error.message.endsWith(`pressed Alt+Escape 3 times, window not found 0 times, ${counts}`)).toBe(true);
    expect(error.message.includes(PANEL_HINT)).toBe(placed === "top-after-topmost");
    expect(events).not.toContain("exitFocusMode");
    await driver.stop();
  });

  it("passes the remaining time to the helper, but never less than the 1s floor", async () => {
    const waits = [2_000, 1_900, 0];
    const { driver, page } = await startedDriver({
      driverOptions: { focusTimeoutMs: 5_000 },
      foreground: async () => {
        await new Promise((resolve) => setTimeout(resolve, waits.shift()));
        return "not-found";
      },
    });
    await expect(underFakeClock(() => driver.focusWebContent(page))).rejects.toThrow(/window not found 3 times/);
    // 5000 at start; 5000 - 2000 - 300 backoff; 5000 - 4200 - 600 backoff = 200, floored.
    expect(mocks.foreground.mock.calls.map(([, timeoutMs]) => timeoutMs)).toEqual([5_000, 2_700, 1_000]);
    await driver.stop();
  });

  it("skips the second place and second Alt+Escape once the deadline passes", async () => {
    const { driver, events, page } = await startedDriver({
      driverOptions: { focusTimeoutMs: 3_000 },
      foreground: async () => {
        await new Promise((resolve) => setTimeout(resolve, 2_999));
        return "already-foreground";
      },
    });
    const press = mocks.nvdaPress.getMockImplementation()!;
    mocks.nvdaPress.mockImplementation(async (key) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return press(key);
    });
    await expect(underFakeClock(() => driver.focusWebContent(page))).rejects.toThrow(/pressed Alt\+Escape 1 times/);
    expect(events).toEqual(["reportTitle", "place", "press:Alt+Escape", "reportTitle"]);
    expect(mocks.foreground).toHaveBeenCalledTimes(1);
    expect(mocks.foreground.mock.calls[0]?.[1]).toBe(3_000);
    await driver.stop();
  });

  it("fails without retrying when several windows carry the marker title", async () => {
    const { driver, events, evaluate, page } = await startedDriver({ foreground: () => Promise.resolve("multiple") });
    const error = (await driver.focusWebContent(page).catch((e: unknown) => e)) as Error;
    expect(error.message).toBe("More than one visible window has the test browser's marker title.");
    expect(events).toEqual(["reportTitle", "place"]);
    expect(evaluate).toHaveBeenCalledTimes(2);
    await driver.stop();
  });

  it("does not retry helper failures and still restores the title", async () => {
    const { driver, events, evaluate, page } = await startedDriver({
      foreground: () => Promise.reject(new Error("Could not place the test browser behind the foreground window (code 4).")),
    });
    await expect(driver.focusWebContent(page)).rejects.toThrow("(code 4)");
    expect(events).toEqual(["reportTitle", "place"]);
    expect(evaluate).toHaveBeenCalledTimes(2);
    await driver.stop();
  });

  it("caps Alt+Escape at 2 per attempt and 6 in total, and never leaves focus mode unconfirmed", async () => {
    const cycle: PlaceResult[] = ["already-foreground", "behind"];
    let calls = 0;
    const { driver, events, page } = await startedDriver({
      altEscapeWorks: false,
      foreground: () => Promise.resolve(cycle[calls++ % 2]!),
    });
    const error = (await underFakeClock(() => driver.focusWebContent(page)).catch((e: unknown) => e)) as Error;
    const attempt = ["place", "press:Alt+Escape", "place", "press:Alt+Escape", "reportTitle", "reportTitle", "reportTitle"];
    expect(events).toEqual(["reportTitle", ...attempt, ...attempt, ...attempt]);
    expect(altEscapes(events)).toBe(6);
    expect(error.message).toMatch(
      /after 10 probes .*; pressed Alt\+Escape 6 times, window not found 0 times, foreground null 0 times, foreground topmost 0 times, system panel 0 times\.$/,
    );
    expect(events).not.toContain("exitFocusMode");
    expect(events).not.toContain("press:Control+Home");
    await driver.stop();
  });

  it("presses Alt+Escape once per attempt on the behind path when NVDA never follows", async () => {
    const { driver, events, page } = await startedDriver({ altEscapeWorks: false });
    await expect(underFakeClock(() => driver.focusWebContent(page))).rejects.toThrow(/pressed Alt\+Escape 3 times/);
    expect(mocks.foreground).toHaveBeenCalledTimes(3);
    expect(altEscapes(events)).toBe(3);
    await driver.stop();
  });

  it("stops at the wall-clock deadline even before the attempt cap", async () => {
    const { driver, page } = await startedDriver({ driverOptions: { focusTimeoutMs: 0 } });
    await expect(driver.focusWebContent(page)).rejects.toThrow(/after 1 probes in \d+s .*pressed Alt\+Escape 0 times/);
    expect(mocks.foreground).not.toHaveBeenCalled();
    await driver.stop();
  });

  it("reports probe class counts but never the titles NVDA spoke", async () => {
    const { driver, page } = await startedDriver({
      altEscapeWorks: false,
      titles: ["", "Secret inbox - Google Chrome for Testing", "Private chat - Teams"],
    });
    const error = (await underFakeClock(() => driver.focusWebContent(page)).catch((e: unknown) => e)) as Error;
    expect(error.message).toContain("(probes: empty=1, marker=0, ourBrowserOtherTitle=1, otherWindow=8)");
    expect(error.message).not.toMatch(/Secret|inbox|Private|Teams|Other window/);
    await driver.stop();
  });

  it("with BELL_A11Y_DEBUG_FOCUS=1 prints counts but never titles to stderr", async () => {
    vi.stubEnv("BELL_A11Y_DEBUG_FOCUS", "1");
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { driver, page } = await startedDriver({});
    await driver.focusWebContent(page);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]?.[0]).toMatch(
      /focused after 2 probes in \d+s \(probes: empty=0, marker=1, ourBrowserOtherTitle=0, otherWindow=1\); pressed Alt\+Escape 1 times, window not found 0 times, foreground null 0 times, foreground topmost 0 times, system panel 0 times$/,
    );
    expect(error.mock.calls[0]?.[0]).not.toMatch(/Other window|Bell Tester|Chrome/);
    error.mockRestore();
    vi.unstubAllEnvs();
    await driver.stop();
  });

  it("keeps reportTitle probes out of spokenLog()", async () => {
    const { driver, page } = await startedDriver({});
    await driver.focusWebContent(page);
    expect(await driver.spokenLog()).toEqual(["Fixture start"]);
    await driver.stop();
  });

  it("keeps window-title speech arriving after its own Control+Home out of spokenLog()", async () => {
    const { driver, page } = await startedDriver({ initiallyOurs: true });
    await driver.focusWebContent(page);
    mocks.speech.push("Fixture - Google Chrome for Testing");
    expect(await driver.press("Tab")).toEqual(["Fixture start"]);
    expect(await driver.spokenLog()).toEqual(["Fixture start", "Fixture start"]);
    await driver.stop();
  });

  it("restores the title once more after a successful focus", async () => {
    const { driver, evaluate, page } = await startedDriver({});
    await driver.focusWebContent(page);
    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(evaluate.mock.calls[1]?.[1]).toEqual({ hadTitle: false, text: "" });
    await driver.stop();
  });

  it("keeps query and fragment of http(s) URLs out of the focus error", async () => {
    const { driver, page } = await startedDriver({
      url: "https://x.test/p?token=secret#frag",
      driverOptions: { focusTimeoutMs: 0 },
    });
    const error = (await driver.focusWebContent(page).catch((e: unknown) => e)) as Error;
    expect(error.message).toContain("https://x.test/p ");
    expect(error.message).not.toMatch(/secret|frag|token/);
    await driver.stop();
  });

  it("reports only the scheme of data: URLs in the focus error", async () => {
    const { driver, page } = await startedDriver({
      url: "data:text/html,<p>secret</p>",
      driverOptions: { focusTimeoutMs: 0 },
    });
    const error = (await driver.focusWebContent(page).catch((e: unknown) => e)) as Error;
    expect(error.message).toContain("for data: after");
    expect(error.message).not.toMatch(/secret|text\/html/);
    await driver.stop();
  });

  it("throws an AggregateError when focusing and restoring both fail", async () => {
    const { driver, page } = await startedDriver({ restoreFails: true, driverOptions: { focusTimeoutMs: 0 } });
    const error: unknown = await driver.focusWebContent(page).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors.map((e: Error) => e.message)).toEqual([
      expect.stringMatching(/did not report the test browser window/),
      "page closed",
    ]);
    await driver.stop();
  });

  it("throws the restore error when focusing succeeded", async () => {
    const { driver, page } = await startedDriver({ restoreFails: true });
    await expect(driver.focusWebContent(page)).rejects.toThrow(/^page closed$/);
    await driver.stop();
  });

  it("waitForFocus skips the reportTitle reset after the final probe", async () => {
    const { driver } = await startedDriver({});
    await expect(driver.waitForFocus("Bell Tester amber")).rejects.toThrow(/after 20 probes/);
    const { nvda } = await import("@guidepup/guidepup");
    const commands = mocks.nvdaPerform.mock.calls.map(([command]) => command);
    expect(commands.filter((c) => c === nvda.keyboardCommands.reportCurrentFocus)).toHaveLength(20);
    expect(commands.filter((c) => c === nvda.keyboardCommands.reportTitle)).toHaveLength(19);
    expect(commands.at(-1)).toBe(nvda.keyboardCommands.reportCurrentFocus);
    expect(mocks.foreground).not.toHaveBeenCalled();
    await driver.stop();
  });

  it("waitForFocus without a recovery never places the window or presses Alt+Escape, even when NVDA reports another window", async () => {
    const { driver, page, titles } = await startedDriver({});
    await driver.focusWebContent(page);
    mocks.foreground.mockClear();
    mocks.nvdaPress.mockClear();
    titles.push(...Array<string>(20).fill("Search"));
    const error = (await driver.waitForFocus("Bell Tester amber").catch((e: unknown) => e)) as Error;
    expect(error.message).toMatch(/after 20 probes in \d+s \(probes: [^)]*\)\.$/);
    expect(error.message).not.toContain("Search");
    expect(mocks.foreground).not.toHaveBeenCalled();
    expect(mocks.nvdaPress).not.toHaveBeenCalled();
    await driver.stop();
  });
});

describe.runIf(process.platform === "win32")("NvdaDriver.waitForFocus", () => {
  async function startedDriver(reports: string[], driverOptions?: { waitForFocusTimeoutMs?: number }) {
    mocks.nvdaStart.mockResolvedValue(undefined);
    mocks.followerJoined.mockResolvedValueOnce(undefined);
    const { nvda } = await import("@guidepup/guidepup");
    const { NvdaDriver } = await import("./NvdaDriver.js");
    mocks.nvdaPerform.mockImplementation((command) => {
      if (command === nvda.keyboardCommands.reportCurrentFocus) mocks.speech.push(reports.shift() ?? "Old focus");
      return Promise.resolve();
    });
    const driver = new NvdaDriver(driverOptions);
    await driver.start();
    return { driver, nvda };
  }

  it("probes until the marker is reported and keeps probes out of spokenLog()", async () => {
    const { driver, nvda } = await startedDriver(["Watch now link", "Bell Tester amber birch cobalt grouping"]);
    await driver.waitForFocus("bell tester amberbirch cobalt");
    const commands = mocks.nvdaPerform.mock.calls.map(([command]) => command);
    expect(commands).toEqual([
      nvda.keyboardCommands.reportCurrentFocus,
      nvda.keyboardCommands.reportTitle,
      nvda.keyboardCommands.reportCurrentFocus,
    ]);
    expect(await driver.spokenLog()).toEqual([]);
    await driver.stop();
  });

  it("fails after capped probes without echoing what NVDA spoke", async () => {
    const { driver, nvda } = await startedDriver([]);
    const error = (await driver.waitForFocus("Bell Tester amber").catch((e: unknown) => e)) as Error;
    expect(error.message).toMatch(/did not report focus .* after 20 probes/);
    expect(error.message).toContain("(probes: empty=0, marker=0, ourBrowserOtherTitle=0, otherWindow=20)");
    expect(error.message).not.toContain("Old focus");
    const probes = mocks.nvdaPerform.mock.calls.filter(([command]) => command === nvda.keyboardCommands.reportCurrentFocus);
    expect(probes).toHaveLength(20);
    await driver.stop();
  });

  it("stops at the wall-clock deadline even before the attempt cap", async () => {
    const { driver } = await startedDriver([], { waitForFocusTimeoutMs: 0 });
    await expect(driver.waitForFocus("Bell Tester amber")).rejects.toThrow(/after 1 probes in \d+s/);
    await driver.stop();
  });
});

describe.runIf(process.platform === "win32")("NvdaDriver.waitForFocus recovery", () => {
  const FOCUS_MARKER = "Bell Tester amber birch cobalt";

  // Simulates NVDA after another window stole the foreground: focus/title probes report that window until we switch back.
  async function startedDriver(options: {
    places?: PlaceResult[];
    altEscapeWorks?: boolean;
    stolenAgainAfterRefocus?: boolean;
    focusSpeech?: (state: { ours: boolean; refocused: boolean }) => string;
    titleWhenOurs?: string;
    initiallyOurs?: boolean;
  }) {
    mocks.nvdaStart.mockResolvedValue(undefined);
    mocks.followerJoined.mockResolvedValueOnce(undefined);
    const { nvda } = await import("@guidepup/guidepup");
    const { NvdaDriver } = await import("./NvdaDriver.js");
    const events: string[] = [];
    const state = { ours: options.initiallyOurs ?? false, refocused: false };
    let behind = false;
    let windowMarker = "";
    mocks.foreground.mockReset();
    mocks.foreground.mockImplementation(() => {
      events.push("place");
      const result = options.places?.shift() ?? "behind";
      behind = result === "behind" || result === "top-after-null" || result === "top-after-topmost";
      return Promise.resolve(result);
    });
    mocks.nvdaPerform.mockImplementation((command) => {
      if (command === nvda.keyboardCommands.reportCurrentFocus) {
        events.push("reportCurrentFocus");
        const fallback = state.ours && state.refocused ? `${FOCUS_MARKER} grouping` : "Search edit";
        mocks.speech.push(options.focusSpeech?.(state) ?? fallback);
      } else if (command === nvda.keyboardCommands.reportTitle) {
        events.push("reportTitle");
        const ourTitle = windowMarker || (options.titleWhenOurs ?? "Fixture");
        mocks.speech.push(state.ours ? `${ourTitle} - Google Chrome for Testing` : "Inbox - Outlook");
      } else events.push("other");
      return Promise.resolve();
    });
    mocks.nvdaPress.mockImplementation((key) => {
      events.push(`press:${key}`);
      if (key === "Alt+Escape") state.ours = behind && options.altEscapeWorks !== false;
      behind = false;
      return Promise.resolve();
    });
    const evaluate = vi.fn((_fn: unknown, arg: unknown) => {
      if (typeof arg === "string") {
        windowMarker = arg;
        return Promise.resolve({ hadTitle: true, text: "Fixture" });
      }
      windowMarker = "";
      return Promise.resolve(undefined);
    });
    const page = {
      bringToFront: vi.fn(() => Promise.resolve()),
      url: () => "about:blank",
      evaluate,
      waitForFunction: () => Promise.resolve(),
    };
    const refocus = vi.fn(() => {
      events.push("refocus");
      state.refocused = true;
      if (options.stolenAgainAfterRefocus) state.ours = false;
      return Promise.resolve();
    });
    const driver = new NvdaDriver();
    await driver.start();
    return { driver, events, evaluate, page, recovery: { page: page as unknown as Page, refocus } };
  }

  const pressedKeys = () => mocks.nvdaPress.mock.calls.map(([key]) => key);

  it("brings the browser back once with one Alt+Escape, re-focuses the sentinel, then finds the marker", async () => {
    const { driver, events, evaluate, page, recovery } = await startedDriver({});
    await driver.waitForFocus(FOCUS_MARKER, recovery);
    expect(page.bringToFront).toHaveBeenCalledTimes(1);
    expect(page.bringToFront.mock.invocationCallOrder[0]).toBeLessThan(mocks.foreground.mock.invocationCallOrder[0]!);
    expect(events).toEqual([
      "reportCurrentFocus",
      "reportTitle",
      "reportTitle",
      "place",
      "press:Alt+Escape",
      "reportTitle",
      "refocus",
      "reportCurrentFocus",
    ]);
    expect(mocks.foreground).toHaveBeenCalledTimes(1);
    expect(mocks.foreground.mock.calls[0]?.[0]).toMatch(/^Bell Tester [a-z]+ [a-z]+ [a-z]+$/);
    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(evaluate.mock.calls[1]?.[1]).toEqual({ hadTitle: true, text: "Fixture" });
    expect(pressedKeys()).toEqual(["Alt+Escape"]);
    expect(await driver.spokenLog()).toEqual([]);
    await driver.stop();
  });

  it("when Windows already has our window in front, switches away, re-places, and switches back (2 presses)", async () => {
    const { driver, events, recovery } = await startedDriver({ places: ["already-foreground", "behind"] });
    await driver.waitForFocus(FOCUS_MARKER, recovery);
    expect(events.slice(2)).toEqual([
      "reportTitle",
      "place",
      "press:Alt+Escape",
      "place",
      "press:Alt+Escape",
      "reportTitle",
      "refocus",
      "reportCurrentFocus",
    ]);
    expect(pressedKeys()).toEqual(["Alt+Escape", "Alt+Escape"]);
    expect(recovery.refocus).toHaveBeenCalledTimes(1);
    await driver.stop();
  });

  it.each(["top-after-null", "top-after-topmost"] as const)(
    "after %s brings the browser back with exactly one Alt+Escape",
    async (placed) => {
      const { driver, events, recovery } = await startedDriver({ places: [placed] });
      await driver.waitForFocus(FOCUS_MARKER, recovery);
      expect(events.slice(2)).toEqual(["reportTitle", "place", "press:Alt+Escape", "reportTitle", "refocus", "reportCurrentFocus"]);
      expect(pressedKeys()).toEqual(["Alt+Escape"]);
      expect(recovery.refocus).toHaveBeenCalledTimes(1);
      await driver.stop();
    },
  );

  it("recovers at most once and reports counts only, mentioning the recovery", async () => {
    const { driver, recovery } = await startedDriver({ stolenAgainAfterRefocus: true });
    const error = (await driver.waitForFocus(FOCUS_MARKER, recovery).catch((e: unknown) => e)) as Error;
    expect(mocks.foreground).toHaveBeenCalledTimes(1);
    expect(recovery.refocus).toHaveBeenCalledTimes(1);
    expect(pressedKeys()).toEqual(["Alt+Escape"]);
    expect(error.message).toMatch(
      /after 21 probes in \d+s \(probes: empty=0, marker=0, ourBrowserOtherTitle=0, otherWindow=21\); recovery attempted once: browser window confirmed, pressed Alt\+Escape 1 times, window not found 0 times, foreground null 0 times, foreground topmost 0 times, system panel 0 times\.$/,
    );
    expect(error.message).not.toMatch(/Search|Inbox|Outlook|Fixture|Bell Tester/);
    await driver.stop();
  });

  it("stops without re-focusing when the browser window cannot be confirmed", async () => {
    const { driver, events, recovery } = await startedDriver({ altEscapeWorks: false });
    const error = (await underFakeClock(() => driver.waitForFocus(FOCUS_MARKER, recovery)).catch((e: unknown) => e)) as Error;
    expect(recovery.refocus).not.toHaveBeenCalled();
    expect(events.filter((e) => e === "reportCurrentFocus")).toHaveLength(1);
    expect(error.message).toMatch(
      /after 1 probes .*; recovery attempted once: browser window not confirmed, pressed Alt\+Escape 3 times, window not found 0 times, foreground null 0 times, foreground topmost 0 times, system panel 0 times\.$/,
    );
    expect(error.message).not.toMatch(/Search|Inbox|Outlook/);
    await driver.stop();
  });

  it("adds the system panel hint when recovery fails with a topmost foreground", async () => {
    const { driver, recovery } = await startedDriver({
      altEscapeWorks: false,
      places: ["top-after-topmost", "top-after-topmost", "top-after-topmost"],
    });
    const error = (await underFakeClock(() => driver.waitForFocus(FOCUS_MARKER, recovery)).catch((e: unknown) => e)) as Error;
    expect(recovery.refocus).not.toHaveBeenCalled();
    expect(
      error.message.endsWith(
        "browser window not confirmed, pressed Alt+Escape 3 times, window not found 0 times, foreground null 0 times, " +
          "foreground topmost 3 times, system panel 0 times. A system panel such as Windows Search or Start may be open; close it and retry.",
      ),
    ).toBe(true);
    await driver.stop();
  });

  it("retries without Alt+Escape when a shell flyout stays in front, then recovers on the next attempt", async () => {
    const { driver, events, recovery } = await startedDriver({ places: ["shell-flyout", "behind"] });
    await underFakeClock(() => driver.waitForFocus(FOCUS_MARKER, recovery));
    expect(events.slice(2)).toEqual([
      "reportTitle",
      "place",
      "place",
      "press:Alt+Escape",
      "reportTitle",
      "refocus",
      "reportCurrentFocus",
    ]);
    expect(pressedKeys()).toEqual(["Alt+Escape"]);
    expect(recovery.refocus).toHaveBeenCalledTimes(1);
    await driver.stop();
  });

  it("counts shell flyouts as system panel and adds the hint when only flyouts were seen", async () => {
    const { driver, recovery } = await startedDriver({
      altEscapeWorks: false,
      places: ["shell-flyout", "behind", "behind"],
    });
    const error = (await underFakeClock(() => driver.waitForFocus(FOCUS_MARKER, recovery)).catch((e: unknown) => e)) as Error;
    expect(recovery.refocus).not.toHaveBeenCalled();
    expect(pressedKeys()).toEqual(["Alt+Escape", "Alt+Escape"]);
    expect(
      error.message.endsWith(
        "browser window not confirmed, pressed Alt+Escape 2 times, window not found 0 times, foreground null 0 times, " +
          "foreground topmost 0 times, system panel 1 times. A system panel such as Windows Search or Start may be open; close it and retry.",
      ),
    ).toBe(true);
    await driver.stop();
  });

  it.each([
    ["the title is our browser", { initiallyOurs: true }],
    ["the focus report is our browser window", { focusSpeech: () => "Fixture - Google Chrome for Testing" }],
  ])("never recovers when %s", async (_case, options) => {
    const { driver, recovery } = await startedDriver(options);
    await expect(driver.waitForFocus(FOCUS_MARKER, recovery)).rejects.toThrow(/after 20 probes .*\)\.$/);
    expect(mocks.foreground).not.toHaveBeenCalled();
    expect(mocks.nvdaPress).not.toHaveBeenCalled();
    expect(recovery.refocus).not.toHaveBeenCalled();
    await driver.stop();
  });

  it("never recovers when the marker is reported on the first probe", async () => {
    const { driver, events, recovery } = await startedDriver({ focusSpeech: () => `${FOCUS_MARKER} grouping` });
    await driver.waitForFocus(FOCUS_MARKER, recovery);
    expect(events).toEqual(["reportCurrentFocus"]);
    expect(mocks.foreground).not.toHaveBeenCalled();
    expect(recovery.refocus).not.toHaveBeenCalled();
    await driver.stop();
  });

  it("never presses Escape or leaves focus mode, with or without recovery", async () => {
    const { nvda } = await import("@guidepup/guidepup");
    const { driver, recovery } = await startedDriver({ stolenAgainAfterRefocus: true });
    await driver.waitForFocus(FOCUS_MARKER, recovery).catch(() => undefined);
    await driver.waitForFocus(FOCUS_MARKER).catch(() => undefined);
    expect(pressedKeys().filter((key) => key !== "Alt+Escape")).toEqual([]);
    expect(mocks.nvdaPerform.mock.calls.map(([command]) => command)).not.toContain(nvda.keyboardCommands.exitFocusMode);
    await driver.stop();
  });
});

describe.runIf(process.platform === "win32")("NvdaDriver late speech", () => {
  async function startedDriver() {
    mocks.nvdaStart.mockResolvedValue(undefined);
    mocks.followerJoined.mockResolvedValueOnce(undefined);
    mocks.nvdaPress.mockImplementation((key) => {
      mocks.speech.push(`${key} said`);
      return Promise.resolve();
    });
    mocks.nvdaPerform.mockImplementation(() => Promise.resolve());
    const { NvdaDriver } = await import("./NvdaDriver.js");
    const driver = new NvdaDriver();
    await driver.start();
    return driver;
  }

  async function timedListen(driver: { listen(ms: number): Promise<string[]> }, timeoutMs: number, late: [number, string][] = []) {
    return underFakeClock(async () => {
      for (const [at, text] of late) setTimeout(() => mocks.speech.push(text), at);
      const startedAt = Date.now();
      const heard = await driver.listen(timeoutMs);
      return { heard, elapsed: Date.now() - startedAt };
    });
  }

  it("keeps speech that arrived between actions in spokenLog(), in order, but not in the next action's result", async () => {
    const driver = await startedDriver();
    expect(await driver.press("Tab")).toEqual(["Tab said"]);
    mocks.speech.push("Ottawa, option");
    expect(await driver.press("ArrowDown")).toEqual(["ArrowDown said"]);
    expect(await driver.spokenLog()).toEqual(["Tab said", "Ottawa, option", "ArrowDown said"]);
    await driver.stop();
  });

  it("keeps speech that arrives after exitFocusMode out of spokenLog()", async () => {
    const driver = await startedDriver();
    await driver.exitFocusMode();
    mocks.speech.push("browse mode");
    await driver.press("Tab");
    expect(await driver.spokenLog()).toEqual(["Tab said"]);
    await driver.stop();
  });

  it("listen returns pending and arriving speech once NVDA has been quiet for 300 ms", async () => {
    const driver = await startedDriver();
    await driver.press("ArrowDown");
    mocks.speech.push("Ottawa, option");
    const { heard, elapsed } = await timedListen(driver, 1_500, [[200, "1 of 3"]]);
    expect(heard).toEqual(["Ottawa, option", "1 of 3"]);
    expect(elapsed).toBeGreaterThanOrEqual(500);
    expect(elapsed).toBeLessThan(1_500);
    expect(await driver.spokenLog()).toEqual(["ArrowDown said", "Ottawa, option", "1 of 3"]);
    expect(mocks.nvdaPress).toHaveBeenCalledTimes(1);
    await driver.stop();
  });

  it("listen waits for speech that has not arrived yet", async () => {
    const driver = await startedDriver();
    const { heard, elapsed } = await timedListen(driver, 1_500, [[400, "expanded"]]);
    expect(heard).toEqual(["expanded"]);
    expect(elapsed).toBeGreaterThanOrEqual(700);
    expect(elapsed).toBeLessThan(1_000);
    await driver.stop();
  });

  it("listen times out with [] when nothing is spoken, capped at 3 s", async () => {
    const driver = await startedDriver();
    const short = await timedListen(driver, 1_000);
    expect(short.heard).toEqual([]);
    expect(short.elapsed).toBeGreaterThanOrEqual(1_000);
    expect(short.elapsed).toBeLessThan(1_200);
    const capped = await timedListen(driver, 10_000);
    expect(capped.heard).toEqual([]);
    expect(capped.elapsed).toBeGreaterThanOrEqual(3_000);
    expect(capped.elapsed).toBeLessThan(3_200);
    expect(await driver.spokenLog()).toEqual([]);
    expect(mocks.nvdaPress).not.toHaveBeenCalled();
    await driver.stop();
  });

  it("listen stops at the hard ceiling when NVDA never goes quiet, leaving no timers", async () => {
    const driver = await startedDriver();
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    let stopped = false;
    const pushEvery100 = (i: number) => {
      if (stopped || i >= 100) return;
      mocks.speech.push(`chatter ${i}`);
      setTimeout(() => pushEvery100(i + 1), 100);
    };
    setTimeout(() => pushEvery100(0), 100);
    const startedAt = Date.now();
    let elapsed: number | undefined;
    const heard = driver.listen(1_500).then((h) => {
      elapsed = Date.now() - startedAt;
      return h;
    });
    while (elapsed === undefined && Date.now() - startedAt < 10_000) await vi.advanceTimersByTimeAsync(100);
    stopped = true;
    // Lets the pusher's last scheduled tick run without rescheduling.
    await vi.advanceTimersByTimeAsync(100);
    expect(elapsed).toBeDefined();
    expect(elapsed).toBeLessThanOrEqual(4_600);
    expect((await heard).length).toBeGreaterThan(0);
    expect(vi.getTimerCount()).toBe(0);
    await driver.stop();
  });

  it("listen after exitFocusMode drops the pending 'browse mode' and logs nothing", async () => {
    const driver = await startedDriver();
    await driver.exitFocusMode();
    mocks.speech.push("browse mode");
    const { heard } = await timedListen(driver, 500);
    expect(heard).toEqual([]);
    expect(await driver.spokenLog()).toEqual([]);
    await driver.stop();
  });

  it("listen before start throws", async () => {
    const { NvdaDriver } = await import("./NvdaDriver.js");
    await expect(new NvdaDriver().listen(100)).rejects.toThrow("NvdaDriver is not started.");
  });
});
