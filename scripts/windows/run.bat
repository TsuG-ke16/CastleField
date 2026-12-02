@echo off
rem CastleField v2: Windows -> WSL launcher. Called from the root .bat files.
rem   run.bat <script-name>   (CF_ARGS = extra args, CF_HOLD=1 keeps log window open)
rem Optional env: CF_WSL_DISTRO (distro name, e.g. Ubuntu), CF_NO_PAUSE=1
setlocal EnableExtensions
chcp 65001 >nul

where wsl.exe >nul 2>&1
if errorlevel 1 (
  echo [castlefield] ERROR: wsl.exe not found. Install WSL2 first: wsl --install -d Ubuntu
  if not "%CF_NO_PAUSE%"=="1" pause
  exit /b 2
)

set "WSLOPT="
if defined CF_WSL_DISTRO set "WSLOPT=-d %CF_WSL_DISTRO%"
rem If started from \\wsl.localhost\DISTRO\... or \\wsl$\DISTRO\..., use that distro.
if not defined CF_WSL_DISTRO (
  for /f "tokens=1,2 delims=\" %%A in ("%~dp0") do (
    if /i "%%A"=="wsl.localhost" set "WSLOPT=-d %%B"
    if /i "%%A"=="wsl$" set "WSLOPT=-d %%B"
  )
)

rem Convert this folder to a Linux path. Works for C:\... and \\wsl.localhost\Ubuntu\...
set "REPO="
for /f "usebackq delims=" %%P in (`wsl.exe %WSLOPT% -e wslpath -a -u "%~dp0..\.."`) do set "REPO=%%P"
if not defined REPO (
  echo [castlefield] ERROR: could not convert the path to a WSL path: %~dp0
  echo Is the distro installed and started? Try: wsl -l -v   (set CF_WSL_DISTRO if needed^)
  if not "%CF_NO_PAUSE%"=="1" pause
  exit /b 2
)

wsl.exe %WSLOPT% --cd ~ -e bash "%REPO%/scripts/wsl/%~1.sh" %CF_ARGS%
set "RC=%ERRORLEVEL%"

if not "%RC%"=="0" (
  echo.
  echo [castlefield] FAILED (exit code %RC%^). Read the messages above.
  if not "%CF_NO_PAUSE%"=="1" pause
  exit /b %RC%
)

if not defined CF_WIN_PORT set "CF_WIN_PORT=8787"
if "%CF_HOLD%"=="1" (
  rem Check from the Windows side too, warning only. Catches an old server using the port on Windows,
  rem or WSL localhost forwarding being off. Set CF_WIN_PORT if you changed PORT in config.env.
  where curl.exe >nul 2>&1
  if not errorlevel 1 (
    curl.exe -fsS --max-time 3 "http://localhost:%CF_WIN_PORT%/healthz" 2>nul | findstr /c:"uptimeSec" >nul
    if errorlevel 1 (
      echo [castlefield] WARNING: cannot reach the new server from Windows at http://localhost:%CF_WIN_PORT%/healthz
      echo   - another program on Windows may be using port %CF_WIN_PORT%: netstat -ano ^| findstr :%CF_WIN_PORT%
      echo   - or WSL localhost forwarding is off. If you use Cloudflare Tunnel on Windows, check where it points.
    ) else (
      echo [castlefield] Windows side check OK: http://localhost:%CF_WIN_PORT%
    )
  )
  wsl.exe %WSLOPT% --cd ~ -e bash "%REPO%/scripts/wsl/hold.sh"
  exit /b 0
)

echo.
echo [castlefield] Done.
if not "%CF_NO_PAUSE%"=="1" pause
exit /b 0
