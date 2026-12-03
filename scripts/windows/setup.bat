@echo off
rem First-time setup inside WSL (installs tools, first build)
setlocal
set "CF_ARGS=%*"
call "%~dp0run.bat" setup
exit /b %ERRORLEVEL%
