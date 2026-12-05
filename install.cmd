@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
set "PS_SCRIPT=%SCRIPT_DIR%scripts\install.ps1"

if not exist "%PS_SCRIPT%" (
    echo ERROR: Installer script not found at "%PS_SCRIPT%"
    pause
    exit /b 1
)

rem Prefer PowerShell 7 (pwsh) if installed, otherwise fall back to Windows PowerShell
where pwsh.exe >nul 2>&1
if %errorlevel%==0 (
    set "PS_EXE=pwsh.exe"
) else (
    set "PS_EXE=powershell.exe"
)

rem Check for Administrator privileges; self-elevate with UAC prompt if needed
net session >nul 2>&1
if not %errorlevel%==0 (
    echo Requesting Administrator privileges to install Gen-Audio and dependencies...
    "%PS_EXE%" -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%PS_EXE%' -Verb RunAs -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-NoExit','-File','%PS_SCRIPT%') + @(%*)"
    exit /b %errorlevel%
)

"%PS_EXE%" -NoProfile -ExecutionPolicy Bypass -File "%PS_SCRIPT%" %*
set "RC=%errorlevel%"
if not "%RC%"=="0" (
    echo.
    echo Installer exited with code %RC%.
    pause
)
exit /b %RC%
