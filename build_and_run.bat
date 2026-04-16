@echo off
chcp 65001 >nul
echo Сборка Tauri приложения...
cargo tauri build
echo.
echo ✅ Сборка завершена! Запуск приложения...
start "" "src-tauri\target\release\bookmarks-tauri.exe"
exit