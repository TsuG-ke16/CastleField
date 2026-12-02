@echo off
rem Start the server on port 8787
setlocal
set "CF_ARGS=%*"
set "CF_HOLD=1"
call "%~dp0scripts\windows\run.bat" start
exit /b %ERRORLEVEL%
