@echo off
rem Pull latest + rebuild only what changed. Server untouched. Example: update.bat -b main
setlocal
set "CF_ARGS=%*"
call "%~dp0scripts\windows\run.bat" update
exit /b %ERRORLEVEL%
