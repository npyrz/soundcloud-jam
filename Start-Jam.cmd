@echo off
title SoundCloud Jam
cd /d "%~dp0"
where node >nul 2>nul || (
  echo Node.js isn't installed on this computer. Get it from https://nodejs.org, then run this again.
  pause
  exit /b 1
)
if not exist node_modules (
  echo Setting up for the first time...
  call npm ci --no-fund --no-audit || (pause & exit /b 1)
)
node server\index.js --open
pause
