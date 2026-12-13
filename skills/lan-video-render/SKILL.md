---
name: lan-video-render
description: Offload heavy video rendering (Playwright/Three.js, Remotion, FFmpeg, custom Node scripts) to a faster LAN render host using the `lan-render` CLI.
---

# LAN Video Render Offloading (`lan-render`)

Use this skill whenever the user needs to render a video, export stills/frames, or run heavy FFmpeg encoding so the job runs on the dedicated LAN Render PC instead of bogging down the local machine.

## 1. Check Host Availability First

```powershell
lan-render doctor --json
```

Or quick capabilities check:

```powershell
lan-render status --json
```

If `ok` is `true`, offload the render to the LAN server. Inspect `server.renderHints`:
- If `recommendedEncoder` is `libx264` (e.g. GT 710 host), never pass `h264_nvenc` (the server also auto-swaps `h264_nvenc` -> `libx264`).
- Keep WebGL/browser concurrency conservative (`1` on low-VRAM GPUs) and use `CHROMIUM_FLAGS` / `--gl=angle`.

## 2. Discover Exact CLI Options

```powershell
lan-render schema --json
```

## 3. Submit a Project Render

Never include `node_modules` in uploads unless required (`lan-render` excludes `node_modules`, `.git`, `.cache`, `dist`, `out` automatically and caches `node_modules` on the host by `package-lock.json` / `package.json` hash):

```powershell
# Blocking (streams logs and downloads finished video)
lan-render submit --dir . --type node --cmd "node render.mjs full" --out ./out/final.mp4 --json

# Non-blocking (returns job ID immediately for async polling)
lan-render submit --dir . --type node --cmd "node render.mjs full" --no-watch --json
```

## 4. Inspect Structured Telemetry (No Log Parsing Needed)

Check live frames, FPS, encode speed, stage, ETA, GPU renderer, and post-render `ffprobe` media specs:

```powershell
lan-render inspect <jobId> --json
```

Wait on an async job and download once complete:

```powershell
lan-render wait <jobId> --out ./out/final.mp4 --json
```

## 5. Run Standalone FFmpeg Pipelines on the Host

```powershell
lan-render ffmpeg --in input.mp4 --args "-i {in0} -c:v libx264 -preset medium -crf 18 -pix_fmt yuv420p {out}" --out ./rendered.mp4 --json
```

## 6. Optional Manual Cleanup (Only When User Requests It)

**Do NOT run `delete` or `cleanup` automatically after rendering or downloading.** Leave completed jobs on the host so the user can view stats, logs, and video previews on the Web UI.

Only run these when the user explicitly asks to delete jobs (never wipes `npm-cache`):

```powershell
# Delete one job + its uploaded archive
lan-render delete <jobId> --json

# Delete all finished jobs + orphaned archives
lan-render cleanup --json
```
