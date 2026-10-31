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

  it("only reorders behind the foreground window, never activates, and injects no key but the flyout Escape", async () => {
    exitWith(0);
    const { placeBehindForeground } = await import("./foregroundWindow.js");
    await placeBehindForeground(MARKER);
    const script = mocks.execFile.mock.calls[0]![1].at(-1)!;
    expect(script).toContain("if (foreground == found) return 10;");
    expect(script).toContain("SetWindowPos(found, foreground, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE) ? 0 : 4");
    expect(script).toContain("const uint SWP_NOACTIVATE = 0x0010;");
    expect(script).not.toMatch(/SetForegroundWindow|ShowWindow|SW_MINIMIZE|keybd_event|VK_MENU/);
    // TapKey's declaration and the single Escape call.
    expect(script.split("TapKey(")).toHaveLength(3);
    expect(script.split("TapKey(VK_ESCAPE);")).toHaveLength(2);
  });

  it("dismisses a shell flyout with one guarded Escape before the foreground checks and returns 13 if it stays", async () => {
    exitWith(0);
    const { placeBehindForeground } = await import("./foregroundWindow.js");
    await placeBehindForeground(MARKER);
    const script = mocks.execFile.mock.calls[0]![1].at(-1)!;
    const block = [
      "    IntPtr foreground = GetForegroundWindow();",
      "    if (IsShellFlyout(foreground)) {",
      "      if (AnyModifierHeld()) return 13;",
      "      // NVDA may consume this injected Escape; then the panel stays and we return 13.",
      "      if (GetForegroundWindow() == foreground) TapKey(VK_ESCAPE);",
      "      for (int i = 0; i < 10 && IsShellFlyout(GetForegroundWindow()); i++) Thread.Sleep(50);",
      "      foreground = GetForegroundWindow();",
      "      if (IsShellFlyout(foreground)) return 13;",
      "    }",
      "    if (foreground == found) return 10;",
    ].join("\n");
    expect(script).toContain(block);
    expect(script).toContain("using System.Threading;");
    expect(script.indexOf("if (AnyModifierHeld()) return 13;")).toBeLessThan(script.indexOf("TapKey(VK_ESCAPE);"));
    expect(script.indexOf(block)).toBeLessThan(script.indexOf("if (foreground == IntPtr.Zero) return RaiseToTop"));
    expect(script.indexOf(block)).toBeLessThan(script.indexOf("& WS_EX_TOPMOST) != 0) return RaiseToTop"));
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
    [13, "shell-flyout"],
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

describe("SHELL_FLYOUT_CS", () => {
  it("is embedded exactly once in each script", async () => {
    exitWith(0);
    const { activateWindow, placeBehindForeground, SHELL_FLYOUT_CS } = await import("./foregroundWindow.js");
    await placeBehindForeground(MARKER);
    await activateWindow(MARKER);
    const scripts = mocks.execFile.mock.calls.map(([, args]) => args.at(-1)!);
    expect(scripts).toHaveLength(2);
    expect(SHELL_FLYOUT_CS).toContain("static bool IsShellFlyout(IntPtr hWnd) {");
    expect(SHELL_FLYOUT_CS).toContain("static bool AnyModifierHeld() {");
    expect(SHELL_FLYOUT_CS).toContain("static void TapKey(ushort vk) {");
    for (const script of scripts) {
      expect(script.split(SHELL_FLYOUT_CS)).toHaveLength(2);
      expect(script.split("static bool IsShellFlyout(")).toHaveLength(2);
    }
  });
});

describe("activateWindow", () => {
  it("passes the title only through the environment, never in argv or the script", async () => {
    exitWith(0);
    const { activateWindow, FOREGROUND_TITLE_ENV, FOREGROUND_TIMEOUT_MS } = await import("./foregroundWindow.js");
    await activateWindow(MARKER);

    const [file, args, options] = mocks.execFile.mock.calls[0]!;
    expect(file).toBe("powershell.exe");
    expect(args.slice(0, 5)).toEqual(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"]);
    expect(args.join(" ")).not.toContain("amber");
    expect(args.at(-1)).toContain(`exit [BellA11yActivate]::Run($env:${FOREGROUND_TITLE_ENV})`);
    expect(options.env[FOREGROUND_TITLE_ENV]).toBe(MARKER);
    expect(Object.keys(options.env).filter((k) => k.startsWith("BELL_A11Y_FOREGROUND"))).toEqual([FOREGROUND_TITLE_ENV]);
    expect(options.windowsHide).toBe(true);
    expect(options.timeout).toBe(FOREGROUND_TIMEOUT_MS);
  });

  it("restores a minimized window, taps Alt, sets the foreground and verifies it, never using topmost", async () => {
    exitWith(0);
    const { activateWindow } = await import("./foregroundWindow.js");
    await activateWindow(MARKER, 1_234);
    expect(mocks.execFile.mock.calls[0]![2].timeout).toBe(1_234);
    const script = mocks.execFile.mock.calls[0]![1].at(-1)!;
    const steps = [
      "if (count == 0) return 2;",
      "if (count > 1) return 3;",
      "if (IsIconic(found)) ShowWindow(found, SW_RESTORE);",
      "TapKey(VK_MENU);",
      "SetForegroundWindow(found);",
      "if (GetForegroundWindow() == found) return 0;",
      "return 5;",
    ];
    const positions = steps.map((step) => script.indexOf(step));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(script).toContain("const ushort VK_MENU = 0x12;");
    expect(script).toContain("const uint KEYEVENTF_KEYUP = 0x0002;");
    expect(script).toContain("inputs[1].u.ki.dwFlags = KEYEVENTF_KEYUP;");
    expect(script).toContain("SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));");
    expect(script).toContain("for (int i = 0; i < 20; i++) {");
    expect(script).toContain("Thread.Sleep(50);");
    expect(script).not.toMatch(/HWND_TOPMOST|SetWindowPos|WS_EX_TOPMOST/);
  });

  it("skips the Alt tap while Shift, Ctrl, Alt or either Win key is held, but still sets and verifies the foreground", async () => {
    exitWith(0);
    const { activateWindow } = await import("./foregroundWindow.js");
    await activateWindow(MARKER);
    const script = mocks.execFile.mock.calls[0]![1].at(-1)!;
    expect(script).toContain('[DllImport("user32.dll")] static extern short GetAsyncKeyState(int vKey);');
    expect(script).toContain("static readonly int[] MODIFIER_VKS = { 0x10, 0x11, 0x12, 0x5B, 0x5C };");
    expect(script).toContain("if ((GetAsyncKeyState(vk) & 0x8000) != 0) return true;");
    const block = [
      "    // Alt with a held modifier is a shortcut (Alt+Shift switches EN-CA/FR-CA layouts), so skip the tap.",
      "    if (!AnyModifierHeld()) {",
      "      TapKey(VK_MENU);",
      "      // Let the Alt key-up reach the old foreground window, not Chrome (where it opens the menu).",
      "      Thread.Sleep(50);",
      "    }",
      "    SetForegroundWindow(found);",
      "    for (int i = 0; i < 20; i++) {",
      "      if (GetForegroundWindow() == found) return 0;",
    ].join("\n");
    expect(script).toContain(block);
    expect(script.split("TapKey(VK_MENU);")).toHaveLength(2);
  });

  it("recognises Windows Search, Start and shell flyouts by process name and CoreWindow class", async () => {
    exitWith(0);
    const { activateWindow } = await import("./foregroundWindow.js");
    await activateWindow(MARKER);
    const script = mocks.execFile.mock.calls[0]![1].at(-1)!;
    expect(script).toContain(
      'static readonly string[] SHELL_FLYOUT_PROCESSES = { "SearchHost", "SearchApp", "StartMenuExperienceHost", "ShellExperienceHost" };',
    );
    expect(script).toContain('if (className.ToString() != "Windows.UI.Core.CoreWindow") return false;');
    expect(script).toContain("GetWindowThreadProcessId(hWnd, out pid);");
    expect(script).toContain("System.Diagnostics.Process.GetProcessById((int)pid)");
    expect(script).toContain("} catch {\n      return false;\n    }");
  });

  it("sends Escape only to a shell flyout, never while a modifier is held, and returns 6 if the flyout stays", async () => {
    exitWith(0);
    const { activateWindow } = await import("./foregroundWindow.js");
    await activateWindow(MARKER);
    const script = mocks.execFile.mock.calls[0]![1].at(-1)!;
    const block = [
      "    if (IsIconic(found)) ShowWindow(found, SW_RESTORE);",
      "    IntPtr flyout = GetForegroundWindow();",
      "    if (IsShellFlyout(flyout)) {",
      "      // Escape with a held modifier is a shortcut too, so only report the flyout.",
      "      if (AnyModifierHeld()) return 6;",
      "      // The process lookup takes a moment; never let Escape reach a window that took over meanwhile.",
      "      if (GetForegroundWindow() == flyout) TapKey(VK_ESCAPE);",
      "      for (int i = 0; i < 10 && IsShellFlyout(GetForegroundWindow()); i++) Thread.Sleep(50);",
      "      if (IsShellFlyout(GetForegroundWindow())) return 6;",
      "    }",
      "    // Alt with a held modifier is a shortcut (Alt+Shift switches EN-CA/FR-CA layouts), so skip the tap.",
    ].join("\n");
    expect(script).toContain(block);
    expect(script).toContain("const ushort VK_ESCAPE = 0x1B;");
    expect(script.split("TapKey(VK_ESCAPE);")).toHaveLength(2);
    expect(script.split("VK_ESCAPE")).toHaveLength(3);
    expect(script.indexOf("if (AnyModifierHeld()) return 6;")).toBeLessThan(script.indexOf("TapKey(VK_ESCAPE);"));
  });

  it("sleeps between the Alt tap and SetForegroundWindow so the key-up reaches the old foreground window", async () => {
    exitWith(0);
    const { activateWindow } = await import("./foregroundWindow.js");
    await activateWindow(MARKER);
    const script = mocks.execFile.mock.calls[0]![1].at(-1)!;
    const tap = script.indexOf("TapKey(VK_MENU);");
    const sleep = script.indexOf("Thread.Sleep(50);", tap);
    expect(tap).toBeGreaterThan(0);
    expect(sleep).toBeGreaterThan(tap);
    expect(sleep).toBeLessThan(script.indexOf("SetForegroundWindow(found);"));
  });

  it("uses the same fixed script for every title", async () => {
    exitWith(0);
    const { activateWindow } = await import("./foregroundWindow.js");
    await activateWindow(MARKER);
    await activateWindow("Bell Tester delta ember fjord");
    expect(mocks.execFile.mock.calls[0]![1]).toEqual(mocks.execFile.mock.calls[1]![1]);
  });

  it.each([
    [0, "activated"],
    [2, "not-found"],
    [3, "multiple"],
    [6, "shell-flyout"],
    [5, "failed"],
    [1, "failed"],
  ])("maps exit code %i to %s", async (code, expected) => {
    exitWith(code);
    const { activateWindow } = await import("./foregroundWindow.js");
    await expect(activateWindow(MARKER)).resolves.toBe(expected);
  });

  it.each([
    ["a timeout", { killed: true }],
    ["a helper that did not start", { code: "ENOENT" }],
  ])("returns failed for %s instead of throwing", async (_name, extra) => {
    exitWith(null, extra);
    const { activateWindow } = await import("./foregroundWindow.js");
    await expect(activateWindow(MARKER)).resolves.toBe("failed");
  });

  it("refuses an empty prefix, which would match any window", async () => {
    const { activateWindow } = await import("./foregroundWindow.js");
    await expect(activateWindow("")).rejects.toThrow(/non-empty/);
    expect(mocks.execFile).not.toHaveBeenCalled();
  });
});
