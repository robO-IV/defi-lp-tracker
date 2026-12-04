@echo off
REM ============================================================================
REM  commit-lineage.bat — move the newest lineage export into the repo, commit,
REM  push. Double-click after clicking "Export lineage.json" in the app.
REM
REM  A .bat is just command-line commands Windows runs top-to-bottom. This is the
REM  same block documented in COMMIT_LINEAGE.md, saved as a clickable file.
REM
REM  If you move the repo, edit the REPO line below.
REM ============================================================================

set "REPO=%USERPROFILE%\OneDrive\Desktop\defi-lp-tracker"
set "DL=%USERPROFILE%\Downloads"

cd /d "%REPO%" || (echo Could not find the repo at %REPO% & pause & exit /b 1)

REM --- find the newest lineage*.json in Downloads (handles "lineage (1).json") ---
set "LATEST="
for /f "delims=" %%F in ('dir /b /o-d "%DL%\lineage*.json" 2^>nul') do (
    set "LATEST=%DL%\%%F"
    goto :found
)

echo No lineage*.json found in %DL%.
echo Click "Export lineage.json" in the app first, then run this again.
pause
exit /b 1

:found
echo Found export: %LATEST%
move /Y "%LATEST%" "pi-fetcher\lineage.json" || (echo Move failed. & pause & exit /b 1)

git add pi-fetcher/lineage.json
git commit -m "Lineage ledger: export %DATE%"
git push

REM --- cleanup: the processed file was MOVED (already gone); delete any stale
REM     lineage*.json left in Downloads from earlier exports, so no "(1).json" pile-up ---
del /q "%DL%\lineage*.json" 2>nul

echo.
echo Done. On the Pi: git pull, then re-run the snapshot (or wait for the cron).
pause
