@echo off
rem Coalesce daemon demo launcher (dummy credentials, no real panel).
rem Real demo: set COALESCE_PANEL_URL + COALESCE_LLM_API_KEY before running.
cd /d "%~dp0..\..\apps\daemon"
if "%COALESCE_JWT_SECRET%"=="" (
  for /f "delims=" %%I in ('powershell -NoProfile -Command "[guid]::NewGuid().ToString('N')"') do set COALESCE_JWT_SECRET=%%I
)
if "%COALESCE_PANEL_URL%"=="" set COALESCE_PANEL_URL=http://127.0.0.1
if "%COALESCE_LOG_LEVEL%"=="" set COALESCE_LOG_LEVEL=info
bun src/index.ts
