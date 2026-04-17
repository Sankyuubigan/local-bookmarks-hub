@echo off
echo ========================================
echo Downloading the latest version of yt-dlp...
echo ========================================

set "BIN_DIR=src-tauri\binaries"
if not exist "%BIN_DIR%" mkdir "%BIN_DIR%"

REM Tauri requires strict architecture postfix for sidecar
set "DEST=%BIN_DIR%\yt-dlp-x86_64-pc-windows-msvc.exe"

echo Downloading from GitHub...
curl -L -o "%DEST%" "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe"

if exist "%DEST%" (
    echo.
    echo [SUCCESS] yt-dlp downloaded and ready to use!
    echo Path: %DEST%
) else (
    echo.
    echo [ERROR] Failed to download yt-dlp. Check your internet connection.
)
echo.
pause