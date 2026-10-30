import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// The title travels only via this variable so it is never parsed as PowerShell code.
export const FOREGROUND_TITLE_ENV = "BELL_A11Y_FOREGROUND_TITLE";
export const FOREGROUND_TIMEOUT_MS = 10_000;

export type PlaceResult = "behind" | "already-foreground" | "not-found" | "multiple" | "unsafe-foreground";

// Exit 0 means "behind"; other unlisted codes are failures.
const EXIT_RESULTS = new Map<number, PlaceResult>([
  [2, "not-found"],
  [3, "multiple"],
  [10, "already-foreground"],
  [11, "unsafe-foreground"],
]);

const SCRIPT = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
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
    if (foreground == found) return 10;
    // insertAfter = null means HWND_TOP and a topmost anchor would make our window topmost.
    if (foreground == IntPtr.Zero || (GetWindowLong(foreground, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0) return 11;
    // NVDA ignores foreground changes made by other processes, so only reorder; NVDA's own Alt+Escape activates it.
    return SetWindowPos(found, foreground, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE) ? 0 : 4;
  }
}
'@
exit [BellA11yForeground]::Run($env:${FOREGROUND_TITLE_ENV})
`;

/** Puts the only visible top-level window whose title starts with titlePrefix directly behind the foreground window, without activating it. */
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
