# LAN Render Farm (`lan-render`)

Zero-dependency distributed video render server, web dashboard, and LLM-ready CLI for offloading video rendering to a faster PC on your local network (tuned for GT 710 / low-VRAM GPUs).

## Quick Start

### 1. On the Render PC (the better PC with GT 710)
**Easiest (1-line PowerShell, nothing to download first):**
```powershell
irm https://raw.githubusercontent.com/Arman4464/lan-video-render/main/setup-gt710.ps1 | iex
```
Or download/clone this repo and double-click `SETUP-GT710-PC.bat` (installs Node.js & FFmpeg if missing, opens firewall port `8787`, creates a Desktop shortcut, and starts the server).

Note the LAN URL printed in the console (e.g., `http://192.168.1.50:8787`). Open it in any browser on your network to access the **Web Dashboard**.

### 2. On Your Slow PC (Client & Antigravity)
1. Link the CLI globally (already done if built here):
   ```powershell
   npm link
   ```
2. Point the CLI to your render PC's IP:
   ```powershell
   lan-render config --url http://192.168.1.50:8787
   lan-render status
   ```

## GT 710 Notes
- GT 710 (Kepler GK208) does **not** have a working NVENC hardware encoder. The server automatically probes `h264_nvenc` on startup and falls back to CPU `libx264`.
- WebGL / Chromium rendering (Remotion, Three.js, Puppeteer/Playwright) still benefits from GT 710 via ANGLE/D3D11 (`--gl=angle`) with conservative concurrency (`1`–`2`).

## Antigravity Skill
Installed at `C:\Users\aatif\.gemini\config\skills\lan-video-render\SKILL.md` so Antigravity automatically checks `lan-render status --json` and offloads video renders to the LAN server.
