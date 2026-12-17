@echo off
REM Windows equivalent of: make install
REM Installs the server venv and the engine (build + deps)
setlocal
cd /d "%~dp0..\.."

echo [install] Installing server Python venv...
call "%~dp0server-install.bat"
if errorlevel 1 exit /b %errorlevel%

echo [install] Building genealogy engine...
call "%~dp0engine-build.bat"
if errorlevel 1 exit /b 1

REM NOTE: git hooks are NOT installed here, because eval\InstallHooks.bat
REM prompts and pauses -- wrong for a non-interactive install. Run it once
REM per clone yourself (double-click it, or call it from here).
REM Without the post-checkout hook, eval\.env is NOT auto-populated after
REM a branch switch, so every harness run fails on a judge error unless you
REM set ANTHROPIC_API_KEY in your shell first.

echo.
echo All done -- install complete.
echo NOTICE: git hooks were NOT installed. Run eval\InstallHooks.bat once per clone.
