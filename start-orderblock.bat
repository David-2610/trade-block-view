@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

set "PORT=4600"
if exist ".env" (
  for /f "usebackq tokens=1,* delims==" %%A in (".env") do (
    if /i "%%A"=="PORT" if not "%%B"=="" set "PORT=%%B"
  )
)
for /f "tokens=* delims= " %%P in ("%PORT%") do set "PORT=%%P"

set "URL=http://localhost:%PORT%/app/orderblock"
set "HEALTH_URL=http://127.0.0.1:%PORT%/api/state"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js was not found in PATH. Install Node.js ^>= 22.5 and try again.
  pause
  exit /b 1
)

powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -Uri '%HEALTH_URL%' -TimeoutSec 2; if ($r.StatusCode -eq 200) { exit 0 } else { exit 1 } } catch { exit 1 }" >nul 2>nul
if errorlevel 1 (
  echo Starting Order Block server on port %PORT%...
  start "Tredye Order Block Server" /D "%~dp0" cmd /k node --env-file-if-exists=.env src/index.js

  set /a TRIES=0
  :wait_loop
  set /a TRIES+=1
  powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -Uri '%HEALTH_URL%' -TimeoutSec 2; if ($r.StatusCode -eq 200) { exit 0 } else { exit 1 } } catch { exit 1 }" >nul 2>nul
  if not errorlevel 1 goto server_ready
  if !TRIES! GEQ 25 (
    echo [WARN] Server is still starting on port %PORT%; opening browser anyway...
    goto server_ready
  )
  timeout /t 1 /nobreak >nul
  goto wait_loop
) else (
  echo Server is already running on port %PORT%.
)

:server_ready
set "CHROME_EXE="
if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" set "CHROME_EXE=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not defined CHROME_EXE if exist "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" set "CHROME_EXE=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not defined CHROME_EXE if exist "%LocalAppData%\Google\Chrome\Application\chrome.exe" set "CHROME_EXE=%LocalAppData%\Google\Chrome\Application\chrome.exe"
if not defined CHROME_EXE (
  for /f "delims=" %%C in ('where chrome 2^>nul') do if not defined CHROME_EXE set "CHROME_EXE=%%C"
)

if defined CHROME_EXE (
  echo Opening %URL% in Google Chrome...
  start "" "%CHROME_EXE%" "%URL%"
) else (
  echo Google Chrome not found; opening %URL% in default browser...
  start "" "%URL%"
)

endlocal
