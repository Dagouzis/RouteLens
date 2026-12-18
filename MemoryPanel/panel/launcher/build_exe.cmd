@echo off
cd /d "%~dp0"

set "CSC=C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if not exist "%CSC%" set "CSC=C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe"
if not exist "%CSC%" (
    echo [ERROR] .NET Framework csc.exe not found.
    exit /b 1
)

"%CSC%" /nologo /optimize+ /codepage:65001 /target:winexe /win32icon:"app.ico" /out:"..\MemoryPanel.exe" /reference:System.dll /reference:System.Drawing.dll /reference:System.Windows.Forms.dll "MemoryPanelLauncher.cs"

if errorlevel 1 (
    echo [ERROR] Build failed.
    exit /b 1
)

echo [OK] Built ..\MemoryPanel.exe
