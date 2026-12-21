#!/usr/bin/env node

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { exec } from "child_process";
import { promisify } from "util";

const execAsync = promisify(exec);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(__dirname, "..");
const distDir = path.join(rootDir, "dist");
const hostDir = path.join(rootDir, "packages", "host");
const hostDistDir = path.join(hostDir, "dist");

async function main() {
  try {
    console.log("🔧 Building Windows Installer...\n");

    // Check if host is built
    if (!fs.existsSync(hostDistDir)) {
      throw new Error("Host not built. Run: npm run build");
    }

    console.log("✅ Host files found");

    // Create staging directory
    const stagingDir = path.join(distDir, "installer-staging");
    if (fs.existsSync(stagingDir)) {
      fs.rmSync(stagingDir, { recursive: true });
    }
    fs.mkdirSync(stagingDir, { recursive: true });

    // Copy host files to staging
    const hostStagingDir = path.join(stagingDir, "bell-a11y-host");
    fs.mkdirSync(hostStagingDir, { recursive: true });

    // Copy the index.js and node_modules
    const hostIndexJs = path.join(hostDistDir, "index.js");
    if (fs.existsSync(hostIndexJs)) {
      fs.copyFileSync(hostIndexJs, path.join(hostStagingDir, "index.js"));
      console.log("✅ Copied host index.js");
    }

    console.log("\n📦 Building NSIS installer...");

    // Check if NSIS is installed
    const nsisPath = "C:\\Program Files (x86)\\NSIS\\makensis.exe";
    const nsisPath64 = "C:\\Program Files\\NSIS\\makensis.exe";

    let nsis = nsisPath;
    if (!fs.existsSync(nsisPath) && fs.existsSync(nsisPath64)) {
      nsis = nsisPath64;
    }

    if (!fs.existsSync(nsis)) {
      console.warn(
        "⚠️  NSIS not found. Please install from: https://nsis.sourceforge.io/"
      );
      console.warn(`    Expected at: ${nsisPath}`);
      console.log(
        "\n💡 For now, creating a PowerShell installer alternative...\n"
      );
      createPowerShellInstaller(distDir);
      return;
    }

    // Run NSIS compiler
    const nsiFile = path.join(__dirname, "installer.nsi");
    const outputExe = path.join(distDir, "bell-a11y-installer.exe");

    // Update NSIS script with correct paths
    let nsiContent = fs.readFileSync(nsiFile, "utf-8");
    nsiContent = nsiContent.replace(/OutFile ".*"/g, `OutFile "${outputExe}"`);
    nsiContent = nsiContent.replace(
      /InstallDir ".*"/g,
      `InstallDir "$LOCALAPPDATA\\BellA11yTester"`
    );

    const tempNsi = path.join(distDir, "installer-temp.nsi");
    fs.writeFileSync(tempNsi, nsiContent);

    await execAsync(`"${nsis}" "${tempNsi}"`);

    // Check if exe was created
    if (!fs.existsSync(outputExe)) {
      throw new Error("NSIS compilation failed");
    }

    const stats = fs.statSync(outputExe);
    console.log("✅ Installer created successfully!");
    console.log(`   File: bell-a11y-installer.exe`);
    console.log(`   Size: ${(stats.size / 1024).toFixed(2)} KB`);
    console.log(`   Location: ${distDir}`);

    // Cleanup
    fs.unlinkSync(tempNsi);
    fs.rmSync(stagingDir, { recursive: true });

    console.log("\n📥 Ready for GitHub Release!");
  } catch (error) {
    console.error("❌ Build failed:", error.message);
    process.exit(1);
  }
}

// Fallback: Create PowerShell installer if NSIS not available
function createPowerShellInstaller(distDir) {
  const psInstaller = `
# Bell A11y Tester - Automatic Setup
# This script downloads and installs the helper with one click

Write-Host "🚀 Installing Bell A11y Tester Helper..." -ForegroundColor Green

$ErrorActionPreference = "Stop"

# Navigate to tool directory
$toolDir = Read-Host "Enter the path to bell-a11y-tester folder (default: current dir)"
if (-not $toolDir) {
  $toolDir = Get-Location
}

if (-not (Test-Path "$toolDir/scripts/install-host.ps1")) {
  Write-Host "❌ Error: install-host.ps1 not found in $toolDir" -ForegroundColor Red
  Write-Host "Make sure you're in the bell-a11y-tester directory" -ForegroundColor Yellow
  Read-Host "Press Enter to exit"
  exit 1
}

# Run the installer
Write-Host "Installing helper (this requires the bell-a11y-tester repo)..." -ForegroundColor Cyan
Push-Location $toolDir
try {
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-host.ps1
  Write-Host "✅ Installation complete!" -ForegroundColor Green
  Write-Host "You can now use the Bell A11y Tester extension." -ForegroundColor Green
} catch {
  Write-Host "❌ Installation failed: $_" -ForegroundColor Red
} finally {
  Pop-Location
}

Read-Host "Press Enter to close"
`;

  fs.writeFileSync(
    path.join(distDir, "bell-a11y-setup.ps1"),
    psInstaller
  );

  console.log("⚠️  NSIS not installed - created PowerShell alternative");
  console.log("   File: bell-a11y-setup.ps1");
  console.log("   Users can run this with: powershell -ExecutionPolicy Bypass -File bell-a11y-setup.ps1");
}

main();
