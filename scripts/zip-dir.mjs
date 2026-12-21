// Zips a folder's contents (files at the zip root) with standard forward-slash entry names.
// Windows PowerShell's ZipFile.CreateFromDirectory writes backslashes, which other unzip tools mangle.
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const quote = (s) => `'${s.replaceAll("'", "''")}'`;

export function zipDir(sourceDir, outputFile) {
  fs.rmSync(outputFile, { force: true });
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
$src = (Resolve-Path -LiteralPath ${quote(sourceDir)}).Path.TrimEnd('\\')
$zip = [IO.Compression.ZipFile]::Open(${quote(outputFile)}, 'Create')
try {
  Get-ChildItem -LiteralPath $src -Recurse -File -Force | ForEach-Object {
    $name = $_.FullName.Substring($src.Length + 1).Replace('\\', '/')
    [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $name, 'Optimal')
  }
} finally { $zip.Dispose() }
`;
  execFileSync("powershell", ["-NoProfile", "-Command", script], { stdio: "inherit" });
}
