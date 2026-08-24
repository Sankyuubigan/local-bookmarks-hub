@echo off
cd /d "%~dp0"

echo ========================================
echo Building installer via generate_installer.bat...
echo ========================================
call generate_installer.bat
if errorlevel 1 goto build_error

echo.
echo ========================================
echo Reading version from tauri.conf.json...
echo ========================================
for /f "tokens=*" %%v in ('powershell -Command "(Get-Content src-tauri\tauri.conf.json | ConvertFrom-Json).package.version"') do set VERSION=%%v
echo Version: %VERSION%

echo.
echo ========================================
echo Publishing GitHub release and git tag v%VERSION%...
echo ========================================
echo NOTE: git/gh steps run only on manual user invocation.
echo The AI agent will NOT execute git without explicit permission (core rules 1.1).

gh release create "v%VERSION%" --title "LocalBookmarksHub v%VERSION%" --generate-notes
if errorlevel 1 echo WARNING: gh release create failed, see output above.

git add -A
git commit -m "release: v%VERSION%"
git tag "v%VERSION%"
git push --follow-tags
if errorlevel 1 echo WARNING: git push failed, see output above.

echo.
echo ========================================
echo Release v%VERSION% done.
echo ========================================
goto :eof

:build_error
echo.
echo ========================================
echo ERROR: Release build failed!
echo ========================================
pause
exit /b 1
