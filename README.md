# LAN Render Farm (`lan-render`)

Zero-dependency distributed video render server, Swiss Timetable broadsheet web console, and LLM-ready CLI for offloading video rendering to a dedicated PC on your local network (tuned for GT 710 / low-VRAM GPUs).

## Quick Start

### 1. On the Render Host PC (GT 710 / Faster PC)
**Easiest (1-line PowerShell, nothing to download first):**
```powershell
irm https://raw.githubusercontent.com/Arman4464/lan-video-render/main/setup-gt710.ps1 | iex
```
Or clone this repo and double-click `SETUP-GT710-PC.bat` (installs Node.js & FFmpeg if missing, opens firewall port `8787`, creates a Desktop shortcut, and starts the server).

Note the LAN URL printed in the console (e.g., `http://192.168.1.5:8787`). Open it in any browser on your network to access the **Web Console**.

---

### 2. On Connector / Client PCs (Other PCs & LLMs)

1. **Install Node.js 18+** (and make sure `tar` is available — built into Windows 10/11, macOS, and Linux).
2. **Pull or clone this repo on the connector PC**, then link the CLI globally:
   ```powershell
   git clone https://github.com/Arman4464/lan-video-render.git
   cd lan-video-render
   npm link
   ```
   *(If already cloned earlier, run `git pull` inside the folder — `npm link` updates automatically.)*
3. **Point the connector PC to the host PC's LAN URL:**
   ```powershell
   lan-render config --url http://192.168.1.5:8787
   lan-render doctor
   lan-render status
   ```
4. **Install the LLM skill on the connector PC** (for Antigravity / Gemini / Codex / Cursor agents):
   Copy [`skills/lan-video-render/SKILL.md`](./skills/lan-video-render/SKILL.md) to:
   - Windows: `%USERPROFILE%\.gemini\config\skills\lan-video-render\SKILL.md` (or `.agents\skills\lan-video-render\SKILL.md` in any workspace)
   - macOS/Linux: `~/.gemini/config/skills/lan-video-render/SKILL.md`

---

## LLM-Ready CLI Commands

Every operational command supports `--json` (including structured JSON errors):

```powershell
lan-render schema --json                 # Machine-readable CLI + worker contract
lan-render doctor --json                 # Verify client tar/node + host GPU/FFmpeg/cache
lan-render status --json                 # Host CPU, live free RAM, GPU, queue & cache stats
lan-render submit --dir . --cmd "node render.mjs full" --out out/final.mp4 --json
lan-render inspect <jobId> --json        # Live frames, FPS, speed, ETA, stage & ffprobe media specs
lan-render wait <jobId> --out out/final.mp4 --json
lan-render download <jobId> --out out/final.mp4 --json
lan-render delete <jobId> --json         # Deletes full job + uploaded archive (keeps npm-cache)
lan-render cleanup --json                # Deletes all finished jobs + orphaned uploads (keeps npm-cache)
lan-render cache-reset --json            # Clears server data/npm-cache when idle
```

## GT 710 Notes
- GT 710 (Kepler GK208) does **not** have a working NVENC hardware encoder. The server automatically probes `h264_nvenc` on startup and falls back to CPU `libx264`.
- WebGL / Chromium rendering (Playwright, Remotion, Three.js) benefits from GT 710 via ANGLE/D3D11 (`--gl=angle`) with conservative concurrency (`1`).
