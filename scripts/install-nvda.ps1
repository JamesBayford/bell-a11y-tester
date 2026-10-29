# Installs Guidepup's NVDA into the Guidepup cache using Windows TLS (SChannel), for networks
# where Node's OpenSSL rejects the TLS-inspection chain. Then lets `guidepup install nvda`
# register the installation and prune old versions.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$repoRoot = Split-Path -Parent $PSScriptRoot
$manifestPath = Join-Path $repoRoot 'node_modules\@guidepup\guidepup\manifest.json'
if (-not (Test-Path -LiteralPath $manifestPath)) {
    Write-Error "Guidepup manifest not found at $manifestPath. Run 'npm install' first."
}

$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
$nvda = $manifest.screenReaders | Where-Object { $_.id -eq 'nvda' }
# Mirrors @guidepup/setup selectAsset: no platformVersion, or one matching the OS major version.
$osMajor = [string][Environment]::OSVersion.Version.Major
$asset = @($nvda.assets | Where-Object { -not $_.platformVersion -or $_.platformVersion -eq $osMajor })[0]
if (-not $asset) {
    Write-Error "No NVDA asset in the Guidepup manifest for Windows $osMajor."
}
$platformVersion = if ($asset.platformVersion) { $asset.platformVersion } else { 'all' }

$cacheRoot = if ($env:GUIDEPUP_SCREEN_READERS_PATH) {
    [IO.Path]::GetFullPath($env:GUIDEPUP_SCREEN_READERS_PATH)
} else {
    Join-Path $env:LOCALAPPDATA 'guidepup'
}
$versionDir = Join-Path $cacheRoot "nvda\$platformVersion\$($asset.version)"
$zipPath = Join-Path $versionDir $asset.asset
$tempZipPath = "$zipPath.download"
$extractedDir = Join-Path $versionDir 'extracted'
$tempExtractedDir = "$extractedDir.tmp"
$nvdaExe = Join-Path $extractedDir 'nvda.exe'

function Test-ZipHash {
    param([string]$Path)
    (Test-Path -LiteralPath $Path -PathType Leaf) -and
        ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -eq $asset.sha256)
}

Write-Host "NVDA $($asset.version) -> $versionDir"
New-Item -ItemType Directory -Force -Path $versionDir | Out-Null

if (Test-ZipHash $zipPath) {
    Write-Host "Zip already present with matching SHA256."
} else {
    $source = "https://github.com/$($asset.repository)/releases/download/$($asset.version)/$($asset.asset)"
    Write-Host "Downloading $source"
    Remove-Item -LiteralPath $tempZipPath -Force -ErrorAction SilentlyContinue
    Invoke-WebRequest -Uri $source -OutFile $tempZipPath -UseBasicParsing
    if (-not (Test-ZipHash $tempZipPath)) {
        Remove-Item -LiteralPath $tempZipPath -Force
        Write-Host "SHA256 mismatch for $($asset.asset); expected $($asset.sha256). Download deleted."
        exit 1
    }
    Move-Item -LiteralPath $tempZipPath -Destination $zipPath -Force
    # A new zip invalidates any previous extraction.
    if (Test-Path -LiteralPath $extractedDir) { Remove-Item -LiteralPath $extractedDir -Recurse -Force }
    Write-Host "Downloaded and verified $zipPath"
}

if (Test-Path -LiteralPath $nvdaExe -PathType Leaf) {
    Write-Host "Already extracted at $extractedDir"
} else {
    Write-Host "Extracting to $extractedDir"
    foreach ($dir in @($extractedDir, $tempExtractedDir)) {
        if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force }
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    # Same layout as guidepup's unzipper Extract: archive root -> extracted\ (nvda.exe at extracted\nvda.exe).
    [IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $tempExtractedDir)
    Rename-Item -LiteralPath $tempExtractedDir -NewName 'extracted'
    if (-not (Test-Path -LiteralPath $nvdaExe -PathType Leaf)) {
        Write-Host "Extraction did not produce $nvdaExe"
        exit 1
    }
}

Write-Host "Running 'guidepup install nvda' to register the installation and prune the cache..."
Push-Location $repoRoot
try {
    $output = & npx.cmd --no guidepup install nvda
    $code = $LASTEXITCODE
} finally {
    Pop-Location
}
$output | ForEach-Object { Write-Host $_ }
if ($code -ne 0) {
    Write-Host "guidepup install nvda exited with $code"
    exit $code
}
if (-not ($output -match 'already in cache')) {
    Write-Host "guidepup install nvda did not report 'already in cache'; the cache layout may not match."
    exit 1
}
Write-Host "NVDA install complete."
exit 0
