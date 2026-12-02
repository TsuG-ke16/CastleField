@echo off
rem Restore the database from an automatic backup (server must be stopped)
setlocal
set "CF_ARGS=%*"
call "%~dp0scripts\windows\run.bat" restore
exit /b %ERRORLEVEL%
