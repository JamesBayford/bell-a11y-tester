import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// The title travels only via this variable so it is never parsed as PowerShell code.
export const FOREGROUND_TITLE_ENV = "BELL_A11Y_FOREGROUND_TITLE";
export const FOREGROUND_TIMEOUT_MS = 10_000;

export type PlaceResult =
  | "behind"
  | "top-after-null"
  | "top-after-topmost"
  | "already-foreground"
  | "not-found"
  | "multiple"
  | "shell-flyout";

// Exit 0 means "behind"; other unlisted codes are failures.
const EXIT_RESULTS = new Map<number, PlaceResult>([
  [2, "not-found"],
  [3, "multiple"],
  [10, "already-foreground"],
  [11, "top-after-null"],
  [12, "top-after-topmost"],
  [13, "shell-flyout"],
]);

// C# class members shared by both scripts so the flyout detection and key guards cannot drift.
export const SHELL_FLYOUT_CS = `  [DllImport("user32.dll")] static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vKey);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hWnd, StringBuilder name, int max);
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  // MOUSEINPUT is the largest member, so it sets the size SendInput expects.
  [StructLayout(LayoutKind.Explicit)] struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public InputUnion u; }
  const uint INPUT_KEYBOARD = 1;
  const uint KEYEVENTF_KEYUP = 0x0002;
  const ushort VK_ESCAPE = 0x1B;

  static void TapKey(ushort vk) {
    INPUT[] inputs = new INPUT[2];
    inputs[0].type = INPUT_KEYBOARD;
    inputs[0].u.ki.wVk = vk;
    inputs[1].type = INPUT_KEYBOARD;
    inputs[1].u.ki.wVk = vk;
    inputs[1].u.ki.dwFlags = KEYEVENTF_KEYUP;
    SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
  }

  // Windows Search, Start and Action Center/quick settings: topmost panels that keep the foreground.
  static readonly string[] SHELL_FLYOUT_PROCESSES = { "SearchHost", "SearchApp", "StartMenuExperienceHost", "ShellExperienceHost" };

  static bool IsShellFlyout(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return false;
    StringBuilder className = new StringBuilder(256);
    GetClassName(hWnd, className, className.Capacity);
    if (className.ToString() != "Windows.UI.Core.CoreWindow") return false;
    uint pid;
    GetWindowThreadProcessId(hWnd, out pid);
    try {
      using (System.Diagnostics.Process process = System.Diagnostics.Process.GetProcessById((int)pid)) {
        foreach (string name in SHELL_FLYOUT_PROCESSES) {
          if (String.Equals(process.ProcessName, name, StringComparison.OrdinalIgnoreCase)) return true;
        }
      }
    } catch {
      return false;
    }
    return false;
  }

  // Shift, Ctrl, Alt, left Win, right Win.
  static readonly int[] MODIFIER_VKS = { 0x10, 0x11, 0x12, 0x5B, 0x5C };

  static bool AnyModifierHeld() {
    foreach (int vk in MODIFIER_VKS) if ((GetAsyncKeyState(vk) & 0x8000) != 0) return true;
    return false;
  }
`;

const SCRIPT = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class BellA11yForeground {
  delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int max);
  [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] static extern int GetWindowLong(IntPtr hWnd, int index);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hWnd, IntPtr insertAfter, int x, int y, int cx, int cy, uint flags);
  const int GWL_EXSTYLE = -20;
  const int WS_EX_TOPMOST = 0x00000008;
  const uint SWP_NOSIZE = 0x0001;
  const uint SWP_NOMOVE = 0x0002;
  const uint SWP_NOACTIVATE = 0x0010;
  static readonly IntPtr HWND_TOP = IntPtr.Zero;
${SHELL_FLYOUT_CS}
  // HWND_TOP raises within the non-topmost band, so unlike a topmost anchor it never makes our window topmost.
  static bool RaiseToTop(IntPtr hWnd) {
    return SetWindowPos(hWnd, HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
  }

  public static int Run(string prefix) {
    if (String.IsNullOrEmpty(prefix)) return 2;
    IntPtr found = IntPtr.Zero;
    int count = 0;
    EnumWindows((hWnd, lParam) => {
      if (!IsWindowVisible(hWnd)) return true;
      int length = GetWindowTextLength(hWnd);
      if (length < prefix.Length) return true;
      StringBuilder text = new StringBuilder(length + 1);
      GetWindowText(hWnd, text, text.Capacity);
      if (text.ToString().StartsWith(prefix, StringComparison.Ordinal)) { found = hWnd; count++; }
      return true;
    }, IntPtr.Zero);
    if (count == 0) return 2;
    if (count > 1) return 3;
    IntPtr foreground = GetForegroundWindow();
    if (IsShellFlyout(foreground)) {
      if (AnyModifierHeld()) return 13;
      // NVDA may consume this injected Escape; then the panel stays and we return 13.
      if (GetForegroundWindow() == foreground) TapKey(VK_ESCAPE);
      for (int i = 0; i < 10 && IsShellFlyout(GetForegroundWindow()); i++) Thread.Sleep(50);
      foreground = GetForegroundWindow();
      if (IsShellFlyout(foreground)) return 13;
    }
    if (foreground == found) return 10;
    if (foreground == IntPtr.Zero) return RaiseToTop(found) ? 11 : 4;
    if ((GetWindowLong(foreground, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0) return RaiseToTop(found) ? 12 : 4;
    // NVDA ignores foreground changes made by other processes, so only reorder; NVDA's own Alt+Escape activates it.
    return SetWindowPos(found, foreground, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE) ? 0 : 4;
  }
}
'@
exit [BellA11yForeground]::Run($env:${FOREGROUND_TITLE_ENV})
`;

/** Puts the only visible top-level window whose title starts with titlePrefix directly behind the foreground window (or at the top of the non-topmost band if the foreground is null or topmost), without activating it. A shell flyout in the foreground is first dismissed with one Escape. */
export async function placeBehindForeground(titlePrefix: string, timeoutMs = FOREGROUND_TIMEOUT_MS): Promise<PlaceResult> {
  if (titlePrefix === "") throw new Error("placeBehindForeground needs a non-empty title prefix.");
  try {
    await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", SCRIPT],
      {
        env: { ...process.env, [FOREGROUND_TITLE_ENV]: titlePrefix },
        timeout: timeoutMs,
        windowsHide: true,
      },
    );
    return "behind";
  } catch (error) {
    const { code, killed } = error as { code?: unknown; killed?: boolean };
    const result = typeof code === "number" ? EXIT_RESULTS.get(code) : undefined;
    if (result !== undefined) return result;
    const reason = typeof code === "number" ? `code ${code}` : killed ? "timed out" : "helper did not start";
    // eslint-disable-next-line preserve-caught-error -- the cause's message and stderr could carry window titles.
    throw new Error(`Could not place the test browser behind the foreground window (${reason}).`);
  }
}

export type ActivateResult = "activated" | "not-found" | "multiple" | "shell-flyout" | "failed";

// Exit 0 means "activated"; 5 (not foreground after 1s) and every other failure mean "failed".
const ACTIVATE_EXIT_RESULTS = new Map<number, ActivateResult>([
  [2, "not-found"],
  [3, "multiple"],
  [6, "shell-flyout"],
]);

// Only used while NVDA is NOT running: NVDA ignores foreground changes it didn't cause, and the foreground lock needs the Alt tap.
const ACTIVATE_SCRIPT = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class BellA11yActivate {
  delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int max);
  [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int cmd);
  const int SW_RESTORE = 9;
  const ushort VK_MENU = 0x12;
${SHELL_FLYOUT_CS}
  public static int Run(string prefix) {
    if (String.IsNullOrEmpty(prefix)) return 2;
    IntPtr found = IntPtr.Zero;
    int count = 0;
    EnumWindows((hWnd, lParam) => {
      if (!IsWindowVisible(hWnd)) return true;
      int length = GetWindowTextLength(hWnd);
      if (length < prefix.Length) return true;
      StringBuilder text = new StringBuilder(length + 1);
      GetWindowText(hWnd, text, text.Capacity);
      if (text.ToString().StartsWith(prefix, StringComparison.Ordinal)) { found = hWnd; count++; }
      return true;
    }, IntPtr.Zero);
    if (count == 0) return 2;
    if (count > 1) return 3;
    if (IsIconic(found)) ShowWindow(found, SW_RESTORE);
    IntPtr flyout = GetForegroundWindow();
    if (IsShellFlyout(flyout)) {
      // Escape with a held modifier is a shortcut too, so only report the flyout.
      if (AnyModifierHeld()) return 6;
      // The process lookup takes a moment; never let Escape reach a window that took over meanwhile.
      if (GetForegroundWindow() == flyout) TapKey(VK_ESCAPE);
      for (int i = 0; i < 10 && IsShellFlyout(GetForegroundWindow()); i++) Thread.Sleep(50);
      if (IsShellFlyout(GetForegroundWindow())) return 6;
    }
    // Alt with a held modifier is a shortcut (Alt+Shift switches EN-CA/FR-CA layouts), so skip the tap.
    if (!AnyModifierHeld()) {
      TapKey(VK_MENU);
      // Let the Alt key-up reach the old foreground window, not Chrome (where it opens the menu).
      Thread.Sleep(50);
    }
    SetForegroundWindow(found);
    for (int i = 0; i < 20; i++) {
      if (GetForegroundWindow() == found) return 0;
      Thread.Sleep(50);
    }
    return 5;
  }
}
'@
exit [BellA11yActivate]::Run($env:${FOREGROUND_TITLE_ENV})
`;

/** Makes the only visible top-level window whose title starts with titlePrefix the foreground window. Never throws for helper failures. */
export async function activateWindow(titlePrefix: string, timeoutMs = FOREGROUND_TIMEOUT_MS): Promise<ActivateResult> {
  if (titlePrefix === "") throw new Error("activateWindow needs a non-empty title prefix.");
  try {
    await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", ACTIVATE_SCRIPT],
      {
        env: { ...process.env, [FOREGROUND_TITLE_ENV]: titlePrefix },
        timeout: timeoutMs,
        windowsHide: true,
      },
    );
    return "activated";
  } catch (error) {
    const { code } = error as { code?: unknown };
    return (typeof code === "number" ? ACTIVATE_EXIT_RESULTS.get(code) : undefined) ?? "failed";
  }
}
