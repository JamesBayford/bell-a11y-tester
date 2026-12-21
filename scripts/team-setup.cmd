@echo off
rem Bell A11y Tester - double-click to install or update. Always runs the installer from the latest release.
title Bell A11y Tester setup
powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12; $ProgressPreference = 'SilentlyContinue'; try { $c = (Invoke-WebRequest -UseBasicParsing 'https://github.com/JamesBayford/bell-a11y-tester/releases/latest/download/bell-a11y-setup.ps1').Content } catch { Write-Host ('Could not download the installer: ' + $_.Exception.Message) -ForegroundColor Red; Read-Host 'Press Enter to close'; exit 1 }; if ($c -is [byte[]]) { $c = [Text.Encoding]::UTF8.GetString($c) }; & ([scriptblock]::Create($c.TrimStart([char]0xFEFF)))"
