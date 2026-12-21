<#
Bell A11y Tester - team installer and updater (Windows, no admin rights needed).
Published with every release as bell-a11y-setup.ps1; bell-a11y-setup.cmd downloads and runs the latest copy.
Running it again updates everything in place.

It sets up, under %LOCALAPPDATA%\BellA11yTester:
  - Node.js (uses the installed one if new enough, otherwise a private copy)
  - the helper (prebuilt from the release) and its Chrome registration
  - Guidepup's NVDA copy (the tool drives its own NVDA, separate from any NVDA you already have)
  - the Playwright browser the tests run in
  - the Chrome extension folder

  -SourceDir   use bell-a11y-helper.zip / bell-a11y-extension.zip from a local folder (testing)
  -InstallRoot install somewhere other than %LOCALAPPDATA%\BellA11yTester (testing)
  -NoPause     do not wait for Enter at the end
#>
param(
  [string]$SourceDir = "",
  [string]$InstallRoot = (Join-Path $env:LOCALAPPDATA "BellA11yTester"),
  [switch]$NoPause
)
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$Repo = "JamesBayford/bell-a11y-tester"
$ExtensionId = "jligaihnefjbcpblgpnakefpidgkkdna"
$HostName = "com.bell.a11y_tester"
# Node >= 22.15 understands --use-system-ca, which lets downloads work behind Bell's TLS inspection.
$MinNode = [version]"22.15.0"
$FallbackNode = "v26.15.1"

$AppDir = Join-Path $InstallRoot "app"
$ExtDir = Join-Path $InstallRoot "extension"
$NodeDir = Join-Path $InstallRoot "node"
$TempDir = Join-Path $InstallRoot "download"

function Step([string]$text) { Write-Host ""; Write-Host "==> $text" -ForegroundColor Cyan }
function Ok([string]$text) { Write-Host "    OK  $text" -ForegroundColor Green }
function Info([string]$text) { Write-Host "    $text" }

# Antivirus briefly locks freshly extracted files (notably nvda.exe), so renames are retried.
function Rename-WithRetry([string]$path, [string]$newName) {
  for ($i = 1; ; $i++) {
    try { Rename-Item -LiteralPath $path -NewName $newName; return }
    catch { if ($i -ge 30) { throw }; Start-Sleep -Seconds 2 }
  }
}

function Get-Asset([string]$name) {
  if ($SourceDir -ne "") {
    $local = Join-Path $SourceDir $name
    if (-not (Test-Path -LiteralPath $local)) { throw "Missing $local" }
    return $local
  }
  $dest = Join-Path $TempDir $name
  Info "Downloading $name..."
  Invoke-WebRequest -Uri "https://github.com/$Repo/releases/latest/download/$name" -OutFile $dest -UseBasicParsing
  return $dest
}

# Extracts to a sibling folder first so a failed download never leaves a half-replaced install.
function Expand-Fresh([string]$zip, [string]$target) {
  $staging = "$target.new"
  $old = "$target.old"
  foreach ($d in @($staging, $old)) { if (Test-Path -LiteralPath $d) { Remove-Item -LiteralPath $d -Recurse -Force } }
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [IO.Compression.ZipFile]::ExtractToDirectory($zip, $staging)
  if (Test-Path -LiteralPath $target) { Rename-WithRetry $target (Split-Path -Leaf $old) }
  Rename-WithRetry $staging (Split-Path -Leaf $target)
  if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue }
}

function Get-NodeVersion([string]$exe) {
  $ErrorActionPreference = "Continue"
  try {
    $v = (& $exe --version 2>$null) -replace '^v', ''
    if ($LASTEXITCODE -eq 0 -and $v) { return [version]$v }
  } catch { }
  return $null
}

function Find-Node {
  $private = Join-Path $NodeDir "node.exe"
  if (Test-Path -LiteralPath $private) {
    $v = Get-NodeVersion $private
    if ($v -and $v -ge $MinNode) { return @{ Exe = $private; Version = $v; Private = $true } }
  }
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmd) {
    $v = Get-NodeVersion $cmd.Source
    if ($v -and $v -ge $MinNode) { return @{ Exe = $cmd.Source; Version = $v; Private = $false } }
    if ($v) { Info "Installed Node.js $v is older than $MinNode; using a private copy instead." }
  }
  return $null
}

function Install-PrivateNode {
  $version = $FallbackNode
  try {
    # Assign first: Windows PowerShell passes a JSON array down the pipeline as one object.
    $releases = Invoke-RestMethod -Uri "https://nodejs.org/dist/index.json" -UseBasicParsing
    $latest = @($releases) | Where-Object { $_.lts -and $_.version -match '^v\d+\.\d+\.\d+$' } | Select-Object -First 1
    if ($latest) { $version = $latest.version }
  } catch { Info "Could not look up the latest Node.js; using $version." }
  $name = "node-$version-win-x64"
  $zip = Join-Path $TempDir "$name.zip"
  Info "Downloading Node.js $version (about 35 MB)..."
  Invoke-WebRequest -Uri "https://nodejs.org/dist/$version/$name.zip" -OutFile $zip -UseBasicParsing
  $unpacked = Join-Path $TempDir "node-unpacked"
  if (Test-Path -LiteralPath $unpacked) { Remove-Item -LiteralPath $unpacked -Recurse -Force }
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [IO.Compression.ZipFile]::ExtractToDirectory($zip, $unpacked)
  if (Test-Path -LiteralPath $NodeDir) { Remove-Item -LiteralPath $NodeDir -Recurse -Force }
  Move-Item -LiteralPath (Join-Path $unpacked $name) -Destination $NodeDir
}

# Runs node with the Windows certificate store trusted; throws with the output if it fails.
function Invoke-Node([string]$what, [string[]]$nodeArgs) {
  # Windows PowerShell turns any stderr line into a terminating error under "Stop".
  $ErrorActionPreference = "Continue"
  $env:NODE_OPTIONS = "--use-system-ca"
  Push-Location $AppDir
  try {
    $out = & $script:NodeExe @nodeArgs 2>&1 | ForEach-Object { "$_" }
    $code = $LASTEXITCODE
  } finally {
    Pop-Location
    Remove-Item Env:NODE_OPTIONS -ErrorAction SilentlyContinue
  }
  if ($code -ne 0) { throw "$what failed (exit $code):`n$($out -join "`n")" }
  return $out
}

# Same steps as scripts/install-nvda.ps1: download Guidepup's NVDA with Windows TLS, verify, extract, register.
function Install-GuidepupNvda {
  $manifest = Get-Content -LiteralPath (Join-Path $AppDir "node_modules\@guidepup\guidepup\manifest.json") -Raw | ConvertFrom-Json
  $nvda = $manifest.screenReaders | Where-Object { $_.id -eq "nvda" }
  $osMajor = [string][Environment]::OSVersion.Version.Major
  $asset = @($nvda.assets | Where-Object { -not $_.platformVersion -or $_.platformVersion -eq $osMajor })[0]
  if (-not $asset) { throw "No NVDA download is listed for Windows $osMajor." }
  $platformVersion = if ($asset.platformVersion) { $asset.platformVersion } else { "all" }
  $cacheRoot = if ($env:GUIDEPUP_SCREEN_READERS_PATH) { [IO.Path]::GetFullPath($env:GUIDEPUP_SCREEN_READERS_PATH) } else { Join-Path $env:LOCALAPPDATA "guidepup" }
  $versionDir = Join-Path $cacheRoot "nvda\$platformVersion\$($asset.version)"
  $zipPath = Join-Path $versionDir $asset.asset
  $extracted = Join-Path $versionDir "extracted"
  $nvdaExe = Join-Path $extracted "nvda.exe"
  $hashOk = { param($p) (Test-Path -LiteralPath $p -PathType Leaf) -and ((Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash -eq $asset.sha256) }

  if ((Test-Path -LiteralPath $nvdaExe) -and (& $hashOk $zipPath)) {
    Ok "NVDA $($asset.version) for testing is already installed"
  } else {
    New-Item -ItemType Directory -Force -Path $versionDir | Out-Null
    if (-not (& $hashOk $zipPath)) {
      $tmp = "$zipPath.download"
      Info "Downloading NVDA $($asset.version) for testing..."
      Invoke-WebRequest -Uri "https://github.com/$($asset.repository)/releases/download/$($asset.version)/$($asset.asset)" -OutFile $tmp -UseBasicParsing
      if (-not (& $hashOk $tmp)) { Remove-Item -LiteralPath $tmp -Force; throw "The NVDA download was corrupted (checksum mismatch). Please run setup again." }
      Move-Item -LiteralPath $tmp -Destination $zipPath -Force
      if (Test-Path -LiteralPath $extracted) { Remove-Item -LiteralPath $extracted -Recurse -Force }
    }
    if (-not (Test-Path -LiteralPath $nvdaExe)) {
      Info "Unpacking NVDA..."
      $tmpDir = "$extracted.tmp"
      if (Test-Path -LiteralPath $tmpDir) { Remove-Item -LiteralPath $tmpDir -Recurse -Force }
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      [IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $tmpDir)
      Rename-WithRetry $tmpDir "extracted"
    }
    Ok "NVDA $($asset.version) for testing installed"
  }
  $out = Invoke-Node "Registering NVDA" @((Join-Path $AppDir "node_modules\@guidepup\setup\lib\index.js"), "install", "nvda")
  if (-not ($out -match "already in cache")) { throw "NVDA registration did not find the downloaded copy:`n$($out -join "`n")" }
}

function Register-Helper {
  $entry = Join-Path $AppDir "packages\host\dist\index.js"
  $reports = Join-Path $InstallRoot "reports"
  New-Item -ItemType Directory -Force -Path $reports | Out-Null
  $bat = Join-Path $InstallRoot "host.bat"
  # Reports live outside app\ so updates never delete them.
  Set-Content -Path $bat -Encoding ascii -Value "@echo off`r`nset `"BELL_A11Y_REPORTS_DIR=$reports`"`r`nset `"NODE_OPTIONS=--use-system-ca`"`r`n`"$script:NodeExe`" `"$entry`" %*"
  $manifest = [ordered]@{
    name            = $HostName
    description     = "Bell A11y Tester helper (runs NVDA tests for the extension)"
    path            = $bat
    type            = "stdio"
    allowed_origins = @("chrome-extension://$ExtensionId/")
  }
  $manifestPath = Join-Path $InstallRoot "$HostName.json"
  [IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json), (New-Object Text.UTF8Encoding $false))
  foreach ($browser in @("Google\Chrome", "Microsoft\Edge")) {
    $key = "HKCU:\Software\$browser\NativeMessagingHosts\$HostName"
    New-Item -Path $key -Force | Out-Null
    Set-Item -Path $key -Value $manifestPath
  }
}

# Chrome records unpacked extensions (and their folder) in each profile's Secure Preferences.
function Get-LoadedExtensionPaths {
  $paths = @()
  $userData = Join-Path $env:LOCALAPPDATA "Google\Chrome\User Data"
  if (-not (Test-Path -LiteralPath $userData)) { return $paths }
  foreach ($profile in Get-ChildItem -LiteralPath $userData -Directory) {
    foreach ($file in @("Secure Preferences", "Preferences")) {
      $p = Join-Path $profile.FullName $file
      if (-not (Test-Path -LiteralPath $p)) { continue }
      try {
        $settings = (Get-Content -LiteralPath $p -Raw | ConvertFrom-Json).extensions.settings
        $entry = $settings.$ExtensionId
        if ($entry -and $entry.path) { $paths += [string]$entry.path }
      } catch { }
    }
  }
  return $paths
}

$failed = $false
try {
  Write-Host ""
  Write-Host "Bell A11y Tester setup" -ForegroundColor Cyan
  Write-Host "This takes a few minutes the first time. Please leave this window open."
  New-Item -ItemType Directory -Force -Path $InstallRoot, $TempDir | Out-Null

  Step "Checking Node.js"
  $node = Find-Node
  if (-not $node) {
    Install-PrivateNode
    $node = Find-Node
    if (-not $node) { throw "Node.js could not be set up." }
  }
  $script:NodeExe = $node.Exe
  Ok ("Node.js $($node.Version)" + $(if ($node.Private) { " (private copy for this tool)" } else { "" }))

  Step "Installing the Bell A11y Tester helper"
  Expand-Fresh (Get-Asset "bell-a11y-helper.zip") $AppDir
  $version = (Get-Content -LiteralPath (Join-Path $AppDir "package.json") -Raw | ConvertFrom-Json).version
  Ok "Helper version $version"

  Step "Checking NVDA (screen reader used for testing)"
  Install-GuidepupNvda

  Step "Checking the test browser"
  Info "This can take a few minutes the first time..."
  Invoke-Node "Installing the test browser" @((Join-Path $AppDir "node_modules\playwright\cli.js"), "install", "chromium") | Out-Null
  Ok "Test browser ready"

  Step "Connecting the helper to Chrome"
  Register-Helper
  Ok "Helper registered"

  Step "Updating the Chrome extension files"
  Expand-Fresh (Get-Asset "bell-a11y-extension.zip") $ExtDir
  Ok "Extension files are in $ExtDir"

  Remove-Item -LiteralPath $TempDir -Recurse -Force -ErrorAction SilentlyContinue

  $loaded = @(Get-LoadedExtensionPaths)
  $ours = $loaded | Where-Object { [IO.Path]::GetFullPath($_).TrimEnd('\') -ieq [IO.Path]::GetFullPath($ExtDir).TrimEnd('\') }
  $others = $loaded | Where-Object { $ours -notcontains $_ }

  Write-Host ""
  Write-Host "==========================================================" -ForegroundColor Green
  Write-Host " Setup complete - Bell A11y Tester $version" -ForegroundColor Green
  Write-Host "==========================================================" -ForegroundColor Green
  if ($ours -and -not $others) {
    Write-Host ""
    Write-Host "The extension is already in Chrome. To finish updating:"
    Write-Host "  Close ALL Chrome windows, then open Chrome again."
  } else {
    try { Set-Clipboard -Value $ExtDir } catch { }
    Write-Host ""
    Write-Host "One last step - add the extension to Chrome (only needed once):" -ForegroundColor Yellow
    if ($others) {
      Write-Host "  0. On the Extensions page, click Remove on the old 'Bell A11y Tester'."
    }
    Write-Host "  1. In Chrome, go to:  chrome://extensions"
    Write-Host "  2. Turn on 'Developer mode' (switch at the top right)."
    Write-Host "  3. Click 'Load unpacked'."
    Write-Host "  4. Click in the folder address bar, press Ctrl+V, then Enter, then 'Select Folder'."
    Write-Host "     (The folder location is already copied for you: $ExtDir)"
    Write-Host "  5. Click the puzzle icon in Chrome's toolbar and pin 'Bell A11y Tester'."
  }
  Write-Host ""
  Write-Host "Updates: when Chrome tells you a new version is out, run bell-a11y-setup.cmd again."
} catch {
  $failed = $true
  Write-Host ""
  Write-Host "Setup did not finish:" -ForegroundColor Red
  Write-Host "  $($_.Exception.Message)" -ForegroundColor Red
  Write-Host ""
  Write-Host "Running setup again usually fixes network hiccups. If it keeps failing,"
  Write-Host "send a screenshot of this window to James."
}

if (-not $NoPause) {
  Write-Host ""
  Read-Host "Press Enter to close" | Out-Null
}
if ($failed) { exit 1 }
