# Takes over keyboard and focus (NVDA + browser) for the whole soak: do not use this machine while it runs.
param([ValidateRange(1, 1000)][int]$Runs = 10)
$ErrorActionPreference = 'Stop'

if (@(Get-Process -Name nvda -ErrorAction SilentlyContinue).Count -gt 0) {
    Write-Error 'nvda.exe is already running. Close NVDA before starting the soak.'
}
if (@(Get-NetTCPConnection -ErrorAction SilentlyContinue |
        Where-Object { ($_.LocalPort -eq 6837 -or $_.RemotePort -eq 6837) -and $_.State -ne 'TimeWait' }).Count -gt 0) {
    Write-Error 'Port 6837 is in use. Close whatever holds it before starting the soak.'
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$outDir = Join-Path $env:TEMP 'bell-a11y-soak'
$summary = Join-Path $outDir 'summary.txt'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
Add-Content -LiteralPath $summary -Value "# soak started $(Get-Date -Format s) runs=$Runs"
Add-Content -LiteralPath $summary -Value 'timestamp run exit seconds passed failed nvda port6837'

$env:FORCE_COLOR = '0'
$ansi = [regex]"\x1b\[[0-9;]*m"
$exitCode = 0
Push-Location -LiteralPath $repoRoot
try {
    for ($run = 1; $run -le $Runs; $run++) {
        $log = Join-Path $outDir "run-$run.log"
        Write-Output "=== run $run/$Runs"
        $started = Get-Date
        # cmd redirection keeps PowerShell 5.1 from wrapping npm's stderr in error records.
        & cmd.exe /d /c "npm.cmd run test:nvda > `"$log`" 2>&1"
        $exitCode = $LASTEXITCODE
        $seconds = [int]((Get-Date) - $started).TotalSeconds

        $lines = @(Get-Content -LiteralPath $log -Encoding UTF8 | ForEach-Object { $ansi.Replace($_, '') })
        $counts = @($lines | Where-Object { $_ -match '^\s*(Test Files|Tests)\s{2,}' } | ForEach-Object { $_.Trim() })
        $fails = @($lines | Where-Object { $_ -match '^\s*\S?\s*FAIL\s' } | ForEach-Object { $_.Trim() } | Select-Object -Unique)
        $testsLine = @($counts | Where-Object { $_ -match '^Tests\s' }) | Select-Object -First 1
        $passed = '?'
        $failed = '?'
        if ($testsLine) {
            $passed = if ($testsLine -match '(\d+) passed') { $Matches[1] } else { '0' }
            $failed = if ($testsLine -match '(\d+) failed') { $Matches[1] } else { '0' }
        }

        $nvdaCount = @(Get-Process -Name nvda -ErrorAction SilentlyContinue).Count
        $portCount = @(Get-NetTCPConnection -ErrorAction SilentlyContinue |
            Where-Object { ($_.LocalPort -eq 6837 -or $_.RemotePort -eq 6837) -and $_.State -ne 'TimeWait' }).Count

        $counts | ForEach-Object { Write-Output "  $_" }
        $fails | ForEach-Object { Write-Output "  $_" }
        Add-Content -LiteralPath $summary -Value "$(Get-Date -Format s) $run $exitCode $seconds $passed $failed $nvdaCount $portCount"

        if ($exitCode -ne 0) {
            Write-Output "Stopped at run $run (exit $exitCode). Full output: $log"
            break
        }
    }
} finally {
    Pop-Location
}

Write-Output "Summary: $summary"
exit $exitCode
