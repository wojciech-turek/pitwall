@echo off
rem Stub Codex CLI for tests on Windows: runs codex.mjs (the Node stub) with every argument.
node "%~dp0codex.mjs" %*
exit /b %errorlevel%
