@echo off
rem First-time setup inside WSL (installs tools, first build)
setlocal
set "CF_ARGS=%*"
call "%~dp0scripts\windows\run.bat" setup
exit /b %ERRORLEVEL%
