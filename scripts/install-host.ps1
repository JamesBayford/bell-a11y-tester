<#
Registers the Bell A11y Tester helper with Chrome for the current user (no admin rights).
Chrome starts the helper when the extension asks for it.

  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-host.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-host.ps1 -Uninstall
#>
param(
  [string]$ExtensionId = "",
  [switch]$Uninstall
)
$ErrorActionPreference = "Stop"

$name = "com.bell.a11y_tester"
$regKey = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$name"
$dir = Join-Path $env:LOCALAPPDATA "BellA11yTester"

if ($Uninstall) {
  Remove-Item $regKey -ErrorAction SilentlyContinue
  Remove-Item (Join-Path $dir "$name.json"), (Join-Path $dir "host.bat") -ErrorAction SilentlyContinue
  Write-Output "Helper removed."
  exit 0
}

$repo = Split-Path -Parent $PSScriptRoot
if ($ExtensionId -eq "") {
  $ExtensionId = (Get-Content -Raw (Join-Path $repo "packages\extension\extension-id.txt")).Trim()
}
if ($ExtensionId -notmatch '^[a-p]{32}$') { throw "Extension id must be 32 letters a-p (got '$ExtensionId')." }

$entry = Join-Path $repo "packages\host\dist\index.js"
if (-not (Test-Path $entry)) { throw "Build first: npm run build ($entry is missing)." }
$node = (Get-Command node -ErrorAction Stop).Source

New-Item -ItemType Directory -Force $dir | Out-Null
$bat = Join-Path $dir "host.bat"
Set-Content -Path $bat -Encoding ascii -Value "@echo off`r`n`"$node`" `"$entry`" %*"

$manifest = [ordered]@{
  name            = $name
  description     = "Bell A11y Tester helper (runs NVDA tests for the extension)"
  path            = $bat
  type            = "stdio"
  allowed_origins = @("chrome-extension://$ExtensionId/")
}
$manifestPath = Join-Path $dir "$name.json"
# No BOM: Chrome reads this file as plain UTF-8 JSON.
[IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json), (New-Object Text.UTF8Encoding $false))

New-Item -Path $regKey -Force | Out-Null
Set-Item -Path $regKey -Value $manifestPath

Write-Output "Helper registered for extension $ExtensionId."
Write-Output "  manifest: $manifestPath"
Write-Output "  runs:     $entry"
