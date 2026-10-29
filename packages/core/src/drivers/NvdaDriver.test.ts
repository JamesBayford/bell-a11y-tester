import type { Page } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  nvdaStart: vi.fn<(options: unknown) => Promise<void>>(),
  nvdaPerform: vi.fn<(command: unknown, options?: unknown) => Promise<void>>(),
  nvdaPress: vi.fn<(key: string) => Promise<void>>(),
  relayClose: vi.fn(() => Promise.resolve()),
  followerJoined: vi.fn<() => Promise<void>>(() => Promise.reject(new Error("NVDA did not connect"))),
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
  vi.resetModules();
  vi.clearAllMocks();
  mocks.speech.length = 0;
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
  // NVDA reports another window first, then ours, i.e. the marker title set by the first evaluate().
  async function startedDriver(options: { findsWindow: boolean; restoreFails?: boolean; url?: string }) {
    mocks.nvdaStart.mockResolvedValue(undefined);
    mocks.followerJoined.mockResolvedValueOnce(undefined);
    const { nvda } = await import("@guidepup/guidepup");
    const { NvdaDriver } = await import("./NvdaDriver.js");
    let marker = "";
    let probes = 0;
    mocks.nvdaPerform.mockImplementation((command) => {
      if (command === nvda.keyboardCommands.reportTitle) {
        probes++;
        mocks.speech.push(options.findsWindow && probes > 1 ? `${marker} - Chromium` : "Other window");
      }
      return Promise.resolve();
    });
    mocks.nvdaPress.mockImplementation(() => {
      mocks.speech.push("Fixture start");
      return Promise.resolve();
    });
    const evaluate = vi.fn((_fn: unknown, arg: unknown) => {
      if (typeof arg === "string") {
        marker = arg;
        return Promise.resolve({ hadTitle: false, text: "" });
      }
      return options.restoreFails ? Promise.reject(new Error("page closed")) : Promise.resolve(undefined);
    });
    const page = { bringToFront: () => Promise.resolve(), url: () => options.url ?? "about:blank", evaluate };
    const driver = new NvdaDriver();
    await driver.start();
    return { driver, evaluate, page: page as unknown as Page };
  }

  it("keeps reportTitle probes out of spokenLog()", async () => {
    const { driver, page } = await startedDriver({ findsWindow: true });
    await driver.focusWebContent(page);
    expect(await driver.spokenLog()).toEqual(["Fixture start"]);
    await driver.stop();
  });

  it("restores the title once more after a successful focus", async () => {
    const { driver, evaluate, page } = await startedDriver({ findsWindow: true });
    await driver.focusWebContent(page);
    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(evaluate.mock.calls[1]?.[1]).toEqual({ hadTitle: false, text: "" });
    await driver.stop();
  });

  it("tries MAX_FOCUS_ATTEMPTS times even when every title is the same", async () => {
    const { driver, page } = await startedDriver({ findsWindow: false });
    await expect(driver.focusWebContent(page)).rejects.toThrow(/after 30 attempts/);
    const { nvda } = await import("@guidepup/guidepup");
    const probes = mocks.nvdaPerform.mock.calls.filter(([command]) => command === nvda.keyboardCommands.reportTitle);
    expect(probes).toHaveLength(30);
    await driver.stop();
  });

  it("keeps query and fragment of http(s) URLs out of the focus error", async () => {
    const { driver, page } = await startedDriver({ findsWindow: false, url: "https://x.test/p?token=secret#frag" });
    const error = (await driver.focusWebContent(page).catch((e: unknown) => e)) as Error;
    expect(error.message).toContain("https://x.test/p ");
    expect(error.message).not.toMatch(/secret|frag|token/);
    await driver.stop();
  });

  it("reports only the scheme of data: URLs in the focus error", async () => {
    const { driver, page } = await startedDriver({ findsWindow: false, url: "data:text/html,<p>secret</p>" });
    const error = (await driver.focusWebContent(page).catch((e: unknown) => e)) as Error;
    expect(error.message).toContain("for data: after");
    expect(error.message).not.toMatch(/secret|text\/html/);
    await driver.stop();
  });

  it("throws an AggregateError when focusing and restoring both fail", async () => {
    const { driver, page } = await startedDriver({ findsWindow: false, restoreFails: true });
    const error: unknown = await driver.focusWebContent(page).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors.map((e: Error) => e.message)).toEqual([
      expect.stringMatching(/could not focus/),
      "page closed",
    ]);
    await driver.stop();
  });

  it("throws the restore error when focusing succeeded", async () => {
    const { driver, page } = await startedDriver({ findsWindow: true, restoreFails: true });
    await expect(driver.focusWebContent(page)).rejects.toThrow(/^page closed$/);
    await driver.stop();
  });

  it("waitForFocus skips the reportTitle reset after the final probe", async () => {
    const { driver } = await startedDriver({ findsWindow: false });
    await expect(driver.waitForFocus("Bell Tester amber")).rejects.toThrow(/after 20 attempts/);
    const { nvda } = await import("@guidepup/guidepup");
    const commands = mocks.nvdaPerform.mock.calls.map(([command]) => command);
    expect(commands.filter((c) => c === nvda.keyboardCommands.reportCurrentFocus)).toHaveLength(20);
    expect(commands.filter((c) => c === nvda.keyboardCommands.reportTitle)).toHaveLength(19);
    expect(commands.at(-1)).toBe(nvda.keyboardCommands.reportCurrentFocus);
    await driver.stop();
  });
});

describe.runIf(process.platform === "win32")("NvdaDriver.waitForFocus", () => {
  async function startedDriver(reports: string[]) {
    mocks.nvdaStart.mockResolvedValue(undefined);
    mocks.followerJoined.mockResolvedValueOnce(undefined);
    const { nvda } = await import("@guidepup/guidepup");
    const { NvdaDriver } = await import("./NvdaDriver.js");
    mocks.nvdaPerform.mockImplementation((command) => {
      if (command === nvda.keyboardCommands.reportCurrentFocus) mocks.speech.push(reports.shift() ?? "Old focus");
      return Promise.resolve();
    });
    const driver = new NvdaDriver();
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

  it("fails after capped attempts without echoing what NVDA spoke", async () => {
    const { driver, nvda } = await startedDriver([]);
    const error = (await driver.waitForFocus("Bell Tester amber").catch((e: unknown) => e)) as Error;
    expect(error.message).toMatch(/did not report focus .* after 20 attempts/);
    expect(error.message).not.toContain("Old focus");
    const probes = mocks.nvdaPerform.mock.calls.filter(([command]) => command === nvda.keyboardCommands.reportCurrentFocus);
    expect(probes).toHaveLength(20);
    await driver.stop();
  });
});
