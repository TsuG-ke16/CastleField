@echo off
rem Show server / code / data status (read-only)
setlocal
set "CF_ARGS=%*"
call "%~dp0run.bat" status
exit /b %ERRORLEVEL%
