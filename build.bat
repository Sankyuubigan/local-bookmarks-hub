@echo off
cd /d "%~dp0"

echo ========================================
echo Updating version to Year.Month.Build...
echo ========================================
powershell -Command "$confPath='src-tauri\tauri.conf.json'; $confText=[System.IO.File]::ReadAllText($confPath); $confText -match '\"version\"\s*:\s*\"(\d+)\.(\d+)\.(\d+)\"' | Out-Null; $oldMaj=$matches[1]; $oldMin=$matches[2]; $oldPat=[int]$matches[3]; $newMaj=(Get-Date).ToString('yy'); $newMin=[int]((Get-Date).ToString('MM')); if ($oldMaj -eq $newMaj -and $oldMin -eq $newMin) { $newPat = $oldPat + 1 } else { $newPat = 1 }; $version=\"$newMaj.$newMin.$newPat\"; $utf8NoBom = New-Object System.Text.UTF8Encoding $false; $confText=$confText -replace '\"version\"\s*:\s*\".*?\"', \"`\"version`\": `\"$version`\"\";[System.IO.File]::WriteAllText($confPath, $confText, $utf8NoBom); $cargoPath='src-tauri\Cargo.toml'; $cargoText=[System.IO.File]::ReadAllText($cargoPath); $cargoText=$cargoText -replace '(?m)^version\s*=\s*\".*?\"', \"version = `\"$version`\"\"; [System.IO.File]::WriteAllText($cargoPath, $cargoText, $utf8NoBom); Write-Host \"Local version updated to: $version\""

echo.
echo ========================================
echo Initializing MSVC environment...
echo ========================================
if defined VSINSTALLDIR (
  echo MSVC environment already loaded.
) else (
  if exist "D:\Programs\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat" (
    call "D:\Programs\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat" >nul
  ) else (
    call "C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul 2>nul
  )
)

REM Reset sccache wrappers so cargo can find cl.exe (rules.md 6.1)
set "CC="
set "CXX="
set "CMAKE_C_COMPILER_LAUNCHER="
set "RUSTC_WRAPPER="
set "CARGO_BUILD_RUSTC_WRAPPER="

REM Keys for local build
set "TAURI_PRIVATE_KEY=%~dp0~\.tauri\bookmarks.key"
set "TAURI_KEY_PASSWORD=123"

echo.
echo ========================================
echo Dev build (no installer)...
echo ========================================
call cargo build --manifest-path src-tauri\Cargo.toml
if errorlevel 1 goto build_error

echo.
echo ========================================
echo Launching GUI (detached from this console)...
echo ========================================
set "APP_EXE=%~dp0src-tauri\target\debug\bookmarks-tauri.exe"
if not exist "%APP_EXE%" set "APP_EXE=%~dp0src-tauri\target\debug\LocalBookmarksHub.exe"
start "" "%APP_EXE%"

echo Waiting for GUI to become ready...
powershell -NoProfile -Command "$ok=$false; for($i=0;$i -lt 30;$i++){ try { $c=New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1',14253); $c.Close(); $ok=$true; break } catch { Start-Sleep -Milliseconds 500 } }; if(-not $ok){ exit 1 }"
if errorlevel 1 goto launch_error

echo.
echo ========================================
echo GUI started successfully. Closing build console.
echo The application window stays open and runs independently.
echo ========================================
goto :eof

:build_error
echo.
echo ========================================
echo ERROR: Build failed!
echo ========================================
pause
exit /b 1

:launch_error
echo.
echo ========================================
echo ERROR: GUI failed to start (port 14253 not reachable).
echo ========================================
pause
exit /b 1
