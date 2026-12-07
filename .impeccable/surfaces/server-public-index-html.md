---
version: 1
slug: "server-public-index-html"
primary_target: "server/public/index.html"
related_targets: []
---

# Surface Brief: LAN Render Farm (`server/public/index.html`)

- **Mode**: operate
- **Audience**: Solo creator / developer on a slower client PC and GT 710 host PC over local LAN (`http://192.168.1.5:8787`)
- **Task**: Dispatch video render archives, monitor live frame-by-frame progress without reading raw logs, preview/download outputs, and cleanly manage jobs & npm cache.
- **Pinned Aesthetic**: Swiss Timetable Broadsheet with full newspaper/newsprint paper texturing (subtle SVG fiber/grain + hairline broadsheet rules, while keeping tabular telemetry razor-sharp and legible).

## Direction contract

THESIS: Replace the generic dark developer console with a tactile Swiss Railway Timetable Broadsheet printed on textured newsprint stock, where every render job reads like a live departure line and the Inspector surfaces structured frame, FPS, GPU, and media telemetry without log diving.

OWN-WORLD: Warm newsprint paper (`#F4F1EA`) with subtle tactile paper-grain texture (`#EDE8DD` secondary bands, `#FFFFFF` crisp inset spec sheets), deep printer's ink (`#141518`) and slate secondary (`#4E4C46`), ruled by sharp 1px/2px broadsheet hairlines (`#141518` / `#CFC8BA`). Signal Vermilion (`#D9381E`) marks live active rendering and primary dispatch actions; Forest Emerald (`#157A4A`) marks verified outputs; Ochre (`#B45309`) marks queued states. Display headings use crisp condensed grotesk (`Archivo` / `Barlow`) paired with `JetBrains Mono` / `ui-monospace` `tabular-nums`.

STORY: Within two seconds, the operator sees host health (GT 710 ANGLE, live RAM, `libx264`), which job is actively rendering (`912 / 1,425 frames · 64% · 4.4 fps · 0.13x · ETA 1m 56s`), and full structured media & timing specs in the Inspector—with raw logs tucked cleanly below as a secondary Copy/Filter drawer.

FIRST VIEWPORT: Top broadsheet masthead (`LAN RENDER FARM · 192.168.1.5:8787`, `Reset npm Cache`, `Refresh`); 4-column ruled KPI ticker (Host CPU/RAM, GT 710 GPU/Encoder, Active/Queued, Completed/Failed); two-column workspace with left Dispatch Form (archive dropzone + presets) and right Deep Job Inspector (5-stage timetable bar, 4-tile live Frame/FPS/Media/Cache telemetry strip, structured spec table + video preview + collapsible Clean/Raw log drawer); full-width Render Timetable Queue below with `Delete All Jobs` and per-row `Delete`.

FORM: Candidate 1 of grounded list (Swiss Timetable Broadsheet with full newsprint texture), seed:53ec2a3b6e0ff48a.

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.
