@echo off
cd /d "%~dp0"
echo Starting LAN Render Server on port 8787...
node server/server.mjs
pause
