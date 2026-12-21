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
        "\n💡 For now, using comprehensive PowerShell installer...\n"
      );
      copyPowerShellInstaller(distDir);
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

// Fallback: Copy comprehensive PowerShell installer
function copyPowerShellInstaller(distDir) {
  const sourceInstaller = path.join(__dirname, "..", "dist", "bell-a11y-complete-setup.ps1");
  const destInstaller = path.join(distDir, "bell-a11y-complete-setup.ps1");
  
  if (fs.existsSync(sourceInstaller)) {
    fs.copyFileSync(sourceInstaller, destInstaller);
    console.log("✅ Copied comprehensive installer");
    console.log("   File: bell-a11y-complete-setup.ps1");
    console.log("   This installer includes:");
    console.log("     • Node.js auto-installation (if missing)");
    console.log("     • NVDA auto-installation (if missing)");
    console.log("     • Bell A11y Tester Helper registration");
  } else {
    console.warn("⚠️  Comprehensive installer not found at:", sourceInstaller);
  }
}

main();
