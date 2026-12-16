#!/usr/bin/env node

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { createWriteStream } from "fs";
import { createReadStream } from "fs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(__dirname, "..");
const extensionDir = path.join(rootDir, "packages", "extension");
const distDir = path.join(rootDir, "dist");
const outputFile = path.join(distDir, "bell-a11y-extension.zip");

// Simple recursive directory reader for creating zip
function walkDir(dir, files = []) {
  const dirents = fs.readdirSync(dir, { withFileTypes: true });
  for (const dirent of dirents) {
    const res = path.resolve(dir, dirent.name);
    if (dirent.isDirectory()) {
      walkDir(res, files);
    } else {
      files.push(res);
    }
  }
  return files;
}

async function main() {
  try {
    // Create dist directory if it doesn't exist
    if (!fs.existsSync(distDir)) {
      fs.mkdirSync(distDir, { recursive: true });
    }

    // Remove existing zip if present
    if (fs.existsSync(outputFile)) {
      fs.unlinkSync(outputFile);
    }

    console.log(`📦 Building extension from ${extensionDir}`);
    console.log(`📍 Output: ${outputFile}`);

    // Use Node's built-in archiver if available, otherwise use a simpler approach
    try {
      const archiver = (await import("archiver")).default;
      const output = createWriteStream(outputFile);
      const archive = archiver("zip", { zlib: { level: 9 } });

      return new Promise((resolve, reject) => {
        output.on("close", () => {
          const stats = fs.statSync(outputFile);
          console.log(`\n✅ Extension built successfully!`);
          console.log(`   File: bell-a11y-extension.zip`);
          console.log(`   Size: ${(stats.size / 1024).toFixed(2)} KB`);
          console.log(`\n📥 Ready for GitHub Release upload`);
          resolve();
        });

        archive.on("error", (err) => {
          reject(err);
        });

        archive.pipe(output);
        archive.directory(extensionDir + "/", "bell-a11y-extension");
        archive.finalize();
      });
    } catch (e) {
      // Fallback: Use PowerShell via shell escape
      console.log("Using PowerShell fallback...");
      
      // Write a temporary PowerShell script
      const psScript = `
Add-Type -Assembly 'System.IO.Compression.FileSystem'
[System.IO.Compression.ZipFile]::CreateFromDirectory('${extensionDir}', '${outputFile}')
Write-Host "Done"
`;
      
      const scriptPath = path.join(distDir, "build-zip.ps1");
      fs.writeFileSync(scriptPath, psScript);
      
      const { execSync } = await import("child_process");
      try {
        execSync(`powershell -NoProfile -ExecutionPolicy Bypass -File "${scriptPath}"`, {
          stdio: "pipe",
        });
      } finally {
        // Clean up script
        if (fs.existsSync(scriptPath)) {
          fs.unlinkSync(scriptPath);
        }
      }

      if (!fs.existsSync(outputFile)) {
        throw new Error("Failed to create extension zip file");
      }

      const stats = fs.statSync(outputFile);
      console.log(`\n✅ Extension built successfully!`);
      console.log(`   File: bell-a11y-extension.zip`);
      console.log(`   Size: ${(stats.size / 1024).toFixed(2)} KB`);
      console.log(`\n📥 Ready for GitHub Release upload`);
    }
  } catch (error) {
    console.error("❌ Build failed:", error.message);
    process.exit(1);
  }
}

main();
