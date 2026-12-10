@echo off
cd /d "%~dp0"

call "%~dp0_CheckSync.bat" || exit /b 1

echo === Cowork Genealogy Eval Setup ===
echo.

echo Checking Node.js and npm versions...
where node >nul 2>nul
if %errorlevel% neq 0 (
  echo.
  echo ERROR: Node.js was not found on PATH. Install Node 26 LTS from https://nodejs.org
  echo and run Setup.bat again.
  pause
  exit /b 1
)
call node "%~dp0..\scripts\check-node-floor.mjs"
if %errorlevel% neq 0 (
  echo.
  echo Setup aborted.
  pause
  exit /b 1
)

echo Allowing local PowerShell scripts for the current user...
powershell -NoProfile -Command "Set-ExecutionPolicy RemoteSigned -Scope CurrentUser -Force"
if %errorlevel% neq 0 (
  echo.
  echo ERROR: Could not set the PowerShell execution policy.
  echo The uv installer cannot run until this succeeds. Setup aborted.
  pause
  exit /b 1
)

echo.
echo Installing Python package manager (uv)...
powershell -NoProfile -Command "$ErrorActionPreference='Stop'; irm https://astral.sh/uv/install.ps1 | iex"
if %errorlevel% neq 0 (
  echo.
  echo ERROR: uv installation failed. Setup aborted.
  pause
  exit /b 1
)

REM The uv installer updates the *persistent* user PATH, but this already-
REM running cmd session won't see it. Add uv's install dir to PATH for the
REM rest of this script so the "uv sync" step below can find it.
set "PATH=%USERPROFILE%\.local\bin;%PATH%"

echo.
echo Installing MCP server dependencies...
cd ..\packages\engine\mcp-server
call npm install
if %errorlevel% neq 0 (
  echo.
  echo ERROR: npm install in mcp-server failed. Setup aborted.
  cd ..\..\..\eval
  pause
  exit /b 1
)

echo.
echo Building MCP server...
call npm run build
if %errorlevel% neq 0 (
  echo.
  echo ERROR: MCP server build failed. Setup aborted.
  cd ..\..\..\eval
  pause
  exit /b 1
)
cd ..\..\..\eval

echo.
echo Installing Claude Code CLI globally (required by the test harness)...
call npm install -g @anthropic-ai/claude-code
if %errorlevel% neq 0 (
  echo.
  echo ERROR: Claude Code CLI install failed. Setup aborted.
  echo If npm reported a permissions error, re-open cmd as Administrator
  echo and rerun Setup.bat -- or install manually with:
  echo   npm install -g @anthropic-ai/claude-code
  pause
  exit /b 1
)

echo.
echo Installing Python dependencies...
cd harness
call uv sync
if %errorlevel% neq 0 (
  echo.
  echo ERROR: uv sync failed. Setup aborted.
  cd ..
  pause
  exit /b 1
)
cd ..

echo.
set /p APIKEY="Paste your Anthropic API key: "
echo ANTHROPIC_API_KEY=%APIKEY%> .env
set /p ORKEY="Paste your OpenRouter API key (from https://openrouter.ai/keys, for image_transcribe OCR): "
echo OPENROUTER_API_KEY=%ORKEY%>> .env

echo.
echo === Setup complete! ===
echo.
echo Before your first RunE2E.bat run, run this once to authenticate
echo the Claude Code CLI (browser login or paste an API key):
echo   claude
echo.
echo Then double-click RunE2E.bat to run one e2e fixture.
pause
