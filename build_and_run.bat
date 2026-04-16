@echo off
cd /d "%~dp0"

echo ========================================
echo Building Tauri application...
echo ========================================
call cargo tauri build
if errorlevel 1 goto build_error

echo.
echo ========================================
echo Build successful! Starting application...
echo ========================================
start "" "src-tauri\target\release\BookmarksPro.exe"
goto :eof

:build_error
echo.
echo ========================================
echo ERROR: Build failed!
echo Please check the error messages above.
echo ========================================
pause
exit /b 1