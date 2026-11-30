@echo off
rem Stop the server
setlocal
set "CF_ARGS=%*"
call "%~dp0scripts\windows\run.bat" stop
exit /b %ERRORLEVEL%
