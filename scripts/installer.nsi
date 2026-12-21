; Bell A11y Tester - Windows Installer
; NSIS Installer Script
; This creates a simple one-click installer for non-technical users

!include "MUI2.nsh"
!include "x64.nsh"

; Basic settings
Name "Bell A11y Tester"
OutFile "bell-a11y-installer.exe"
InstallDir "$LOCALAPPDATA\BellA11yTester"
RequestExecutionLevel user

; MUI Settings
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_LANGUAGE "English"

; Installer sections
Section "Install Bell A11y Tester Helper"
  SetOutPath "$INSTDIR"
  
  ; Extract all files from the archive
  File /r "bell-a11y-host\*.*"
  
  ; Register the helper with Chrome
  ; This writes the native messaging manifest to the Windows registry
  WriteRegStr HKCU "Software\Google\Chrome\NativeMessagingHosts\com.bell.a11y_tester" "" "$INSTDIR\com.bell.a11y_tester.json"
  
  ; Create the manifest file
  FileOpen $0 "$INSTDIR\com.bell.a11y_tester.json" w
  FileWrite $0 "{$\n"
  FileWrite $0 '  "name": "com.bell.a11y_tester",$\n'
  FileWrite $0 '  "description": "Bell A11y Tester helper (runs NVDA tests for the extension)",$\n'
  FileWrite $0 '  "path": "$INSTDIR\host.bat",$\n'
  FileWrite $0 '  "type": "stdio",$\n'
  FileWrite $0 '  "allowed_origins": ["chrome-extension://jligaihnefjbcpblgpnakefpidgkkdna/"]$\n'
  FileWrite $0 "}"
  FileClose $0
  
  ; Create the host.bat launcher script
  FileOpen $0 "$INSTDIR\host.bat" w
  FileWrite $0 "@echo off$\r$\n"
  ; Find node.exe and run the helper
  FileWrite $0 "FOR /F "tokens=*" %%i IN ('where node') DO SET NODE_PATH=%%i$\r$\n"
  FileWrite $0 "IF NOT DEFINED NODE_PATH ($\r$\n"
  FileWrite $0 '  echo Error: Node.js not found. Please install Node.js from https://nodejs.org/$\r$\n'
  FileWrite $0 "  exit /b 1$\r$\n"
  FileWrite $0 ")$\r$\n"
  FileWrite $0 ""$\"%NODE_PATH%"" ""$INSTDIR\index.js"" %%*$\r$\n"
  FileClose $0
  
  SetDetailsPrint textonly
  DetailPrint "Helper installed to: $INSTDIR"
  DetailPrint "Register with Chrome: Done"
SectionEnd

Section "Uninstall"
  ; Remove registry entry
  DeleteRegKey HKCU "Software\Google\Chrome\NativeMessagingHosts\com.bell.a11y_tester"
  
  ; Remove files
  Delete "$INSTDIR\host.bat"
  Delete "$INSTDIR\com.bell.a11y_tester.json"
  Delete "$INSTDIR\index.js"
  
  ; Remove directory if empty
  RMDir "$INSTDIR"
SectionEnd
