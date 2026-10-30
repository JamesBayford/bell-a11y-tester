import { afterEach, describe, expect, it, vi } from "vitest";

type Callback = (error: unknown, result?: { stdout: string; stderr: string }) => void;

const mocks = vi.hoisted(() => ({
  execFile: vi.fn<(file: string, args: string[], options: { env: NodeJS.ProcessEnv; windowsHide?: boolean; timeout?: number }, cb: Callback) => void>(),
}));

vi.mock("node:child_process", () => ({ execFile: mocks.execFile }));

const MARKER = "Bell Tester amber birch cobalt";

function exitWith(code: number | null, extra: Record<string, unknown> = {}) {
  mocks.execFile.mockImplementation((_file, _args, _options, cb) => {
    if (code === 0) cb(null, { stdout: "", stderr: "" });
    else cb(Object.assign(new Error(`Command failed: ${MARKER}`), { code, ...extra }));
  });
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("placeBehindForeground", () => {
  it("passes the title only through the environment, never in argv or the script", async () => {
    exitWith(0);
    const { placeBehindForeground, FOREGROUND_TITLE_ENV } = await import("./foregroundWindow.js");
    await placeBehindForeground(MARKER);

    const [file, args, options] = mocks.execFile.mock.calls[0]!;
    expect(file).toBe("powershell.exe");
    expect(args.slice(0, 5)).toEqual(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"]);
    expect(args.join(" ")).not.toContain("amber");
    expect(args.at(-1)).toContain(`$env:${FOREGROUND_TITLE_ENV}`);
    expect(options.env[FOREGROUND_TITLE_ENV]).toBe(MARKER);
    expect(Object.keys(options.env).filter((k) => k.startsWith("BELL_A11Y_FOREGROUND"))).toEqual([FOREGROUND_TITLE_ENV]);
    expect(options.windowsHide).toBe(true);
  });

  it("only reorders behind the foreground window and never activates or injects input", async () => {
    exitWith(0);
    const { placeBehindForeground } = await import("./foregroundWindow.js");
    await placeBehindForeground(MARKER);
    const script = mocks.execFile.mock.calls[0]![1].at(-1)!;
    expect(script).toContain("if (foreground == found) return 10;");
    expect(script).toContain("SetWindowPos(found, foreground, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE) ? 0 : 4");
    expect(script).toContain("const uint SWP_NOACTIVATE = 0x0010;");
    expect(script).not.toMatch(/SetForegroundWindow|SendInput|ShowWindow|SW_MINIMIZE|keybd_event/);
  });

  it("raises to HWND_TOP without activating when the foreground is null or topmost, never using a topmost anchor", async () => {
    exitWith(0);
    const { placeBehindForeground } = await import("./foregroundWindow.js");
    await placeBehindForeground(MARKER);
    const script = mocks.execFile.mock.calls[0]![1].at(-1)!;
    const nullCase = "if (foreground == IntPtr.Zero) return RaiseToTop(found) ? 11 : 4;";
    const topmostCase = "if ((GetWindowLong(foreground, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0) return RaiseToTop(found) ? 12 : 4;";
    expect(script).toContain("static readonly IntPtr HWND_TOP = IntPtr.Zero;");
    expect(script).toContain("return SetWindowPos(hWnd, HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);");
    expect(script).toContain(nullCase);
    expect(script).toContain(topmostCase);
    expect(script).toContain("const int GWL_EXSTYLE = -20;");
    expect(script).toContain("const int WS_EX_TOPMOST = 0x00000008;");
    expect(script.indexOf(nullCase)).toBeLessThan(script.indexOf("return SetWindowPos(found, foreground"));
    expect(script.indexOf(topmostCase)).toBeLessThan(script.indexOf("return SetWindowPos(found, foreground"));
    expect(script).not.toMatch(/HWND_TOPMOST|HWND_NOTOPMOST|\(IntPtr\)\s*\(?-|new IntPtr\(\s*-/);
    // Declaration, the HWND_TOP call, and the behind-foreground call.
    expect(script.split("SetWindowPos(")).toHaveLength(4);
    expect(script.split("SWP_NOACTIVATE)")).toHaveLength(3);
  });

  it("uses the default helper timeout unless given one", async () => {
    exitWith(0);
    const { placeBehindForeground, FOREGROUND_TIMEOUT_MS } = await import("./foregroundWindow.js");
    await placeBehindForeground(MARKER);
    await placeBehindForeground(MARKER, 1_234);
    expect(mocks.execFile.mock.calls.map(([, , options]) => options.timeout)).toEqual([FOREGROUND_TIMEOUT_MS, 1_234]);
  });

  it("uses the same fixed script for every title", async () => {
    exitWith(0);
    const { placeBehindForeground } = await import("./foregroundWindow.js");
    await placeBehindForeground(MARKER);
    await placeBehindForeground("Bell Tester delta ember fjord");
    expect(mocks.execFile.mock.calls[0]![1]).toEqual(mocks.execFile.mock.calls[1]![1]);
  });

  it.each([
    [0, "behind"],
    [2, "not-found"],
    [3, "multiple"],
    [10, "already-foreground"],
    [11, "top-after-null"],
    [12, "top-after-topmost"],
  ])("maps exit code %i to %s", async (code, expected) => {
    exitWith(code);
    const { placeBehindForeground } = await import("./foregroundWindow.js");
    await expect(placeBehindForeground(MARKER)).resolves.toBe(expected);
  });

  it.each([4, 1])("throws a title-free error for exit code %i", async (code) => {
    exitWith(code);
    const { placeBehindForeground } = await import("./foregroundWindow.js");
    const error = (await placeBehindForeground(MARKER).catch((e: unknown) => e)) as Error;
    expect(error.message).toBe(`Could not place the test browser behind the foreground window (code ${code}).`);
    expect(error.cause).toBeUndefined();
  });

  it("reports a timeout without details", async () => {
    exitWith(null, { killed: true });
    const { placeBehindForeground } = await import("./foregroundWindow.js");
    await expect(placeBehindForeground(MARKER)).rejects.toThrow(
      /^Could not place the test browser behind the foreground window \(timed out\)\.$/,
    );
  });

  it("refuses an empty prefix, which would match any window", async () => {
    const { placeBehindForeground } = await import("./foregroundWindow.js");
    await expect(placeBehindForeground("")).rejects.toThrow(/non-empty/);
    expect(mocks.execFile).not.toHaveBeenCalled();
  });
});
