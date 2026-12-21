@echo off
rem The `pitwall` command for PowerShell and cmd, on a session's PATH (see PITWALL_CLI_DIR). Runs the client with the
rem app's own Node. (Git Bash runs the sh script beside this file.)
setlocal
if not defined PITWALL_NODE goto outside
if not defined PITWALL_CLI_JS goto outside
if not defined PITWALL_CLI_SOCKET goto outside
set ELECTRON_RUN_AS_NODE=1
"%PITWALL_NODE%" "%PITWALL_CLI_JS%" %*
exit /b %ERRORLEVEL%
:outside
echo pitwall: run this inside a Pitwall session. 1>&2
exit /b 2
