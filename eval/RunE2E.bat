@echo off
cd %~dp0

echo === Cowork Genealogy E2E Benchmark — Run a lite test ===
echo.
echo This runs ONE e2e fixture as a lite run: Opus with the genealogy server's tools
echo and the plugin's skills, one turn, graded from its final reply
echo (docs\specs\e2e-test-spec.md section 17). A real run hits LIVE FamilySearch and
echo is billed. A dry run builds the run and prints what it would send, at no cost.
echo.
set SLUG=
set /p SLUG="Which fixture (slug) do you want to run? (e.g. kenneth-quass-parents): "

if "%SLUG%"=="" (
  echo.
  echo No fixture entered. Aborting.
  pause
  exit /b 1
)

set DRY=
set DRYANS=
set /p DRYANS="Dry run only (nothing sent, no cost)? [Y/n]: "
if /i not "%DRYANS%"=="n" set DRY= --dry-run

if not exist ..\packages\engine\mcp-server\node_modules\ (
  echo.
  echo ERROR: mcp-server dependencies are not installed.
  echo Please run Setup.bat once to install everything, then retry.
  pause
  exit /b 1
)

echo.
echo Building MCP server (picks up any code changes from the last git pull)...
cd ..\packages\engine\mcp-server
call npm run build
if %errorlevel% neq 0 (
  echo.
  echo ERROR: MCP server build failed. Aborting run.
  cd ..\..\..\eval
  pause
  exit /b 1
)
cd ..\..\..\eval

if "%DRY%"=="" (
  echo.
  echo Make sure you are signed in to FamilySearch ^(Login.bat^): the run's tool
  echo calls hit live FamilySearch and need a token.
)
echo.
echo Running e2e fixture %SLUG%...
echo.

cd harness
rem The Makefile's SKILLS=0 (--no-skills) runs the same test without the skills;
rem set SKILLS=0 in the shell before launching to mirror it. Its TOOL_SEARCH=1
rem (--tool-search) turns tool search on; set TOOL_SEARCH=1 the same way.
set LITE_FLAGS=%DRY%
if "%SKILLS%"=="0" set LITE_FLAGS=%LITE_FLAGS% --no-skills
if "%TOOL_SEARCH%"=="1" set LITE_FLAGS=%LITE_FLAGS% --tool-search
call uv run python -m e2e.run_lite --test %SLUG%%LITE_FLAGS%
set LITE_RC=%errorlevel%
cd ..

echo.
if "%LITE_RC%"=="1" (
  echo The run ended ungraded: no reply, the host slept, or the judge failed.
  echo Its files are under eval\runlogs\e2e-lite\%SLUG%\. Read the messages above
  echo before grading it; if the host slept, keep the machine awake and re-run.
  pause
  exit /b 1
)
if not "%LITE_RC%"=="0" (
  echo ERROR: the run did not happen ^(exit code %LITE_RC%^). Check the slug, your
  echo Claude and FamilySearch sign-ins, and the messages above.
  pause
  exit /b %LITE_RC%
)
if not "%DRY%"=="" (
  echo Dry run done: nothing was sent. Run again and answer n for a real run.
) else (
  echo Done. If the run finished, it wrote its run log and final reply under
  echo eval\runlogs\e2e-lite\%SLUG%\.
  echo Next, in Claude Code: /grade-e2e-run first, then read the run: docs\e2e-testing-guide.md, Step 7.
  echo Then commit the run log, its .final-reply.md and its .ann.json via GitHub Desktop.
)
pause
