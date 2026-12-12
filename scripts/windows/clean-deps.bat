@echo off
REM Windows equivalent of: make clean-deps
REM Removes ALL node_modules so the next install is from scratch
setlocal
cd /d "%~dp0..\.."
echo Removing node_modules...
REM The rest are leftovers of the trees #4984 Part 1 deleted.
for %%d in (
    packages\engine\mcp-server\node_modules
    node_modules
    apps\web
    apps\electron
    apps\mcp-viewer
    packages\schema
    packages\viewer-ui
    eval\app
    .turbo
) do (
    if exist "%%d" (
        echo   removing %%d
        rmdir /s /q "%%d"
    )
)
echo Done. Run scripts\windows\install.bat to reinstall from scratch.
