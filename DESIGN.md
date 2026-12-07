# Design System — LAN Render Farm

## Direction

**Swiss Timetable Broadsheet — Textured Newsprint Edition** (`mode: operate`, `seed:53ec2a3b6e0ff48a`).
A high-contrast, tactile broadsheet console inspired by Swiss railway departure boards printed on archival newsprint stock, surfacing structured frame, FPS, GPU, and `ffprobe` media specs upfront while keeping raw logs secondary.

## Color Tokens

- `--paper`: `#c4945c` (aged crusty brown newsprint base via seamless 512×512 fiber/foxing texture `/textures/newsprint-aged.png`)
- `--paper-alt`: `rgba(164, 116, 62, 0.34)` (aged fold/drawer tint)
- `--paper-card`: `rgba(218, 178, 124, 0.36)` (aged broadsheet inset tint)
- `--ink`: `#191008` (deep umber printer's ink)
- `--ink-muted`: `#382413` (aged secondary ink)
- `--rule`: `#6e4b28` / `--rule-strong`: `#22160b` (1px/2px broadsheet hairlines)
- `--vermilion`: `#9b2210` / `--vermilion-soft`: `rgba(155, 34, 16, 0.16)` (active rendering, primary dispatch, focus outline)
- `--emerald`: `#13542d` / `--emerald-soft`: `rgba(19, 84, 45, 0.16)` (completed output & verified stage)
- `--ochre`: `#6b3806` / `--ochre-soft`: `rgba(168, 108, 28, 0.24)` (queued state & GT 710 hardware notice)
- `--crimson`: `#8a1810` / `--crimson-soft`: `rgba(138, 24, 16, 0.16)` (failure / destructive delete actions)

## Typography

- **Display & UI**: `"Archivo"` (self-hosted WOFF2 in `server/public/fonts/archivo-latin*.woff2`), fallback `"Segoe UI", system-ui, sans-serif`.
- **Telemetry & Code**: `"JetBrains Mono"` (self-hosted WOFF2 in `server/public/fonts/jetbrains-mono-latin*.woff2`), always paired with `font-variant-numeric: tabular-nums` on frame counts, FPS, bitrates, timings, and file sizes.
- **Scale**: `h1` `24px` (`700`, uppercase), `h2` `17px` (`700`, uppercase), `body` `13.5px`, `mono` `11.5–12.5px`.

## Layout & Components

- Single ruled `.paper-sheet` (`max-width: 1440px`) divided by 1px/2px borders instead of nested cards.
- Native `<progress>` elements styled with `appearance: none`, `::-webkit-progress-value`, `::-moz-progress-bar`, and `prefers-reduced-motion` compliant indeterminate animation.
- Inline 2-step confirmation (`armTwoStepButton`) for destructive bulk actions (`Delete All Jobs`, `Reset npm Cache`).
- Collapsible `<details>` log drawer with Clean (`\r` deduplication) vs Raw toggle, Errors-only filter, HTTP-safe `Copy Logs`, and `.log` download.
