@echo off
cd %~dp0

echo === Cowork Genealogy - Run a skill's cases ===
echo.
echo This runs every case of ONE skill (the folders under eval\tests\skills\ for that
echo skill) three times with the plugin's skills and three times without them, then
echo prints a table of which checks passed (docs\specs\e2e-test-spec.md section 18).
echo Every run hits LIVE FamilySearch and is billed: about a dollar a run.
echo.
set SKILL=
set /p SKILL="Which skill do you want to run? (e.g. search-records): "

if "%SKILL%"=="" (
  echo.
  echo No skill entered. Aborting.
  pause
  exit /b 1
)

set BASEFLAG=
set BASEANS=
set /p BASEANS="Also run without the skills (needed for a new or changed case)? [Y/n]: "
if /i "%BASEANS%"=="n" set BASEFLAG= --no-baseline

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

echo.
echo Make sure you are signed in to FamilySearch ^(Login.bat^): every run's tool
echo calls hit live FamilySearch and need a token.
echo.
echo Running the cases of %SKILL%...
echo.

cd harness
call uv run python -m e2e.skill_cases --skill %SKILL%%BASEFLAG%
set CASES_RC=%errorlevel%
cd ..

echo.
if "%CASES_RC%"=="0" (
  echo Every case passed. Copy the table above into your PR. The files are under
  echo eval\runlogs\skill-cases\%SKILL%\ and are not committed.
  pause
  exit /b 0
)
if "%CASES_RC%"=="1" (
  echo At least one case did not pass: read the line under the table for each case.
  echo Each run's tool calls are under eval\runlogs\skill-cases\%SKILL%\ in traces\.
  pause
  exit /b 1
)
echo ERROR: the cases did not run, or stopped early ^(exit code %CASES_RC%^). Check the
echo skill name, your Claude and FamilySearch sign-ins, and the messages above.
echo If a case ends in NO BASELINE, run the cases again.
pause
exit /b %CASES_RC%
