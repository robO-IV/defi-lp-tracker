@echo off
REM ============================================================================
REM  commit-ledger.bat — move the newest ledger export into the repo, commit,
REM  push. Double-click after clicking "Export ledger.json" in the app.
REM
REM  ledger.json is the combined book of record (lineage + claims). A .bat is just
REM  command-line commands Windows runs top-to-bottom; same block as in
REM  COMMIT_LEDGER.md, saved as a clickable file.
REM
REM  If you move the repo, edit the REPO line below.
REM ============================================================================

set "REPO=%USERPROFILE%\OneDrive\Desktop\defi-lp-tracker"
set "DL=%USERPROFILE%\Downloads"

cd /d "%REPO%" || (echo Could not find the repo at %REPO% & pause & exit /b 1)

REM --- find the newest ledger*.json in Downloads (handles "ledger (1).json") ---
set "LATEST="
for /f "delims=" %%F in ('dir /b /o-d "%DL%\ledger*.json" 2^>nul') do (
    set "LATEST=%DL%\%%F"
    goto :found
)

echo No ledger*.json found in %DL%.
echo Click "Export ledger.json" in the app first, then run this again.
pause
exit /b 1

:found
echo Found export: %LATEST%
move /Y "%LATEST%" "pi-fetcher\ledger.json" || (echo Move failed. & pause & exit /b 1)

git add pi-fetcher/ledger.json
git commit -m "Ledger: export %DATE%"
git push

REM --- cleanup: the processed file was MOVED (already gone); delete any stale
REM     ledger*.json left in Downloads from earlier exports, so no "(1).json" pile-up ---
del /q "%DL%\ledger*.json" 2>nul

echo.
echo Done. On the Pi: git pull, then re-run the snapshot (or wait for the cron).
pause
