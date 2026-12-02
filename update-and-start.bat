@echo off
rem Update, then (only if the build succeeds) restart the server
setlocal
set "CF_ARGS=%*"
set "CF_HOLD=1"
call "%~dp0scripts\windows\run.bat" update-and-start
exit /b %ERRORLEVEL%
