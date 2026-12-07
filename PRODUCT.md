# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

A solo video creator / developer running a dedicated host render PC (Intel Core i7-3770, 12 GB RAM, NVIDIA GeForce GT 710 2 GB VRAM, Windows, drives `C:` and `R:`) and connecting over local LAN (`http://192.168.1.5:8787`) from a slower client PC (and AI coding agents via CLI `lan-render`) to offload, monitor, preview, and download video renders.

## Product Purpose

Offload CPU/WebGL-heavy video rendering (Playwright + Three.js, Remotion, FFmpeg pipelines, and custom Node.js scripts) from a slow client machine to a dedicated LAN host PC without cloud upload delays or heavy dependencies, giving clear live progress and structured job inspection without forcing users to decipher raw FFmpeg/stdout logs.

## Positioning

Zero-dependency, LAN-first distributed render server tuned specifically for low-VRAM GPUs (GT 710 ANGLE/D3D11 WebGL + automatic `libx264` fallback), pairing 4 MB resumable chunked uploads and HTTP Range video streaming with lockfile-hashed `node_modules` junction caching so repeat renders start in seconds.

## Operating Context

- Accessed over plain HTTP on the local network (`http://192.168.1.5:8787`) from another PC as well as locally, plus via the `lan-render` CLI.
- Equal mix of submitting jobs from the browser (drag-and-drop archive upload + presets) and from CLI/agent workflows, then watching live progress, inspecting structured details, previewing rendered MP4/WebM outputs inline, and downloading finished videos.
- Jobs frequently run for several minutes; the host server stays live across active renders and must never lose state or orphan uploaded archives.
- Users expect clear, structured telemetry in the Job Inspector (frames completed/total, percentage, render FPS, encode speed, bitrate, ETA, pipeline stage, active GPU/WebGL renderer, dependency cache hit/miss, queue/prep/render timing, and output resolution/codec/audio specs) rather than having to hunt through noisy raw log lines.

## Capabilities and Constraints

- Existing zero-build vanilla HTML, CSS, and ES module JavaScript frontend served directly from `server/public/` by `server/server.mjs` (`node:http`, no bundler, no framework dependencies).
- Single-job `Delete` must remove the entire session from disk (`data/jobs/<id>/`, `data/uploads/` archive, `jobs.json` entry) and reset the Inspector, without touching `data/npm-cache/`.
- Bulk `Delete All Jobs` must clear all finished/non-active jobs and orphaned upload files, without touching `data/npm-cache/`.
- Dedicated `Reset npm Cache` control clears `data/npm-cache/` explicitly when no job is active.
- Clipboard actions (`Copy Logs`) must work reliably over non-HTTPS LAN origins (`http://192.168.1.5:8787`).
- GT 710 constraints: no NVENC hardware encoding (`libx264` CPU encode), conservative concurrency (`1`) for 2 GB VRAM ANGLE/D3D11 rendering.

## Brand Commitments

- Product name: **LAN Render Farm** (`lan-render`).
- Zero-dependency simplicity; no external CDN runtime requirements for core operation.

## Evidence on Hand

- Live render jobs (`data/jobs/mxczci4q-3a2ee8`, `mx6baarj-f9b223`) emitting `Renderer: ANGLE (...)`, frame counters (`frame 59/1424 (4.2%, 4.4 fps, elapsed 13.7s)`), FFmpeg `Stream #0:0` specs (`1080x1920`, `30 fps`, `libx264`), and live FFmpeg progress (`frame=`, `fps=`, `size=`, `time=`, `bitrate=`, `speed=`).
- Local `ffprobe` (`9.1-essentials_build-www.gyan.dev`) available on host `R:\Programs\ffmpeg\bin` for exact post-render output media inspection.

## Product Principles

1. **Structured telemetry over log diving**: Surface frames, FPS, speed, stage, ETA, GPU/renderer, and output media specs as primary readable UI; keep raw logs clean and secondary.
2. **Respect the active render**: Never interrupt running jobs or silently leave broken files/caches behind; make destructive actions (Delete, Delete All, Reset npm Cache) explicit and complete.
3. **LAN-first reliability**: Everything—uploads, downloads, live updates, clipboard copy—must work seamlessly over plain HTTP on a local IP.
4. **Hardware honesty**: Surface real host constraints and capabilities (GT 710 ANGLE vs `libx264`, live free RAM, cache reuse) accurately.
