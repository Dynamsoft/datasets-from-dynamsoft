# ORVMB Compare Lab — Dynamsoft vs Scandit (Web)

A static browser benchmark comparing **Dynamsoft Barcode Reader Web** and **Scandit Data Capture Web** across three capture paths: **Image file**, **Video file**, and **Live camera** stream.

**Live benchmark page:** https://dynamsoft.github.io/datasets-from-dynamsoft/synthetic-benchmark/video/

No backend or build step is required. Web SDK JavaScript and WASM are loaded from jsDelivr CDN, pinned in `index.html`: Dynamsoft Barcode Reader `11.6.6000`, Scandit `@scandit/web-datacapture-core` / `barcode` `8.7.5`.

## Results — recorded Live run

Recorded with both SDKs enabled simultaneously on a 1920×1080 virtual-camera stream playing `orvmb.mp4` (72.47 s run, stopped after all targets were read). Saved report: `report.html` (JSON: `reports/20261217073512_Live_Virtual_Camera_live.json`).

| Metric | Dynamsoft Barcode Reader 11.6.6000 | Scandit Data Capture 8.7.5 |
|---|---:|---:|
| Targets read | 33 / 33 (100% recall) | 33 / 33 (100% recall) |
| False reads | 4 (Pharmacode noise) | 1 (Code 128 misread) |
| First target read at | 0.77 s | 0.51 s |
| All 33 targets read by | 70.33 s | 71.62 s |
| Callback updates (native Live) | 252 | 975 |
| Detections per update | 4.21 | 5.09 |

This is one run on one AI-generated 33-target clip; repeated runs vary in isolated false reads and callback counts. `Frames analyzed` in native Live reports means callback updates, not synchronized frames or FPS; decode latency is not measured in native Live mode (use Image or Video-file mode for per-frame `decodeMs`).

## Three capture modes

| Mode | Pipeline | Notes |
|---|---|---|
| **Image file** | Shared canvas snapshot → Dynamsoft `router.capture(canvas, template)` + Scandit `ImageFrameSource.fromImageData()` → `BarcodeBatch` | Both SDKs decode the exact same still frame; one report frame per SDK |
| **Video file** | HTML video playback → shared frame snapshot at the chosen sample interval → same snapshot decoder for both SDKs (`Promise.allSettled`) | Comparable decode ms on identical frames; Pause/Resume/Stop, single-frame Analyze, frame stepping, 0.5×–4× speed, 200/400/600/1000 ms interval |
| **Live camera** | Native streams + callbacks: Dynamsoft `CameraView` + `CameraEnhancer` + `CaptureVisionRouter.startCapturing()` → `onCapturedResultReceived`; Scandit `Camera` `switchToDesiredState(On)` + `BarcodeBatch` → `didUpdateSession` | Each SDK consumes its own camera stream; not frame-locked; default camera is resolved to a concrete `deviceId` shared by both SDKs |

Live camera reproduction needs a virtual camera when testing on a desktop: use [yushulx/virtual-camera](https://github.com/yushulx/virtual-camera) to play `orvmb.mp4` looped at 1920×1080 / 30 fps, then select **Virtual Camera** in the app. OBS Virtual Camera also work.

## Licenses — set in browser Settings

- **Scandit:** no key is bundled. Paste your own **Scandit Web SDK (platform: Web)** license key in **Settings → Scandit license key → Save & reload**. Without it Scandit is marked unavailable and auto-unchecked; Dynamsoft still runs.
- **Dynamsoft:** the bundled `config.json` key is a **24-hour trial** and works out of the box. For a [30-day trial](https://www.dynamsoft.com/customer/license/trialLicense/?product=dcv&package=cross-platform), request your own Dynamsoft license and paste it in **Settings → Dynamsoft license key**.
- Keys saved in Settings are stored only in this browser's `localStorage`, never uploaded or committed. **Settings → Reset overrides** clears them.

## Run it

- **Hosted:** open https://dynamsoft.github.io/datasets-from-dynamsoft/synthetic-benchmark/video/ (HTTPS supports camera access).
- **Local static server** (any static server works):

```bash
cd synthetic-benchmark/video
python -m http.server 8787
# open http://127.0.0.1:8787/
```

Camera/Live mode requires a secure context: `http://127.0.0.1` / `localhost` or HTTPS.

### Reproduce each mode

1. Open **Settings**, paste your Scandit Web key (and optionally your own Dynamsoft key), save and reload.
2. **Image file:** open the Image tab, choose or drop an image; both enabled SDKs analyze it automatically. With GT loaded, a report is generated.
3. **Video file:** open the Video tab, click the `orvmb.mp4` sample chip (its GT auto-loads via `media.json`) or choose your own video; click **Run comparison**. Use **Analyze frame** for a single current frame.
4. **Live camera:** start [yushulx/virtual-camera](https://github.com/yushulx/virtual-camera) with `orvmb.mp4` looping; open the Live video tab, refresh cameras and select **Virtual Camera**, import `orvmb.gt.json` if needed, keep both SDKs enabled, click **Start live comparison**, then **Stop & finish** after 33/33.
5. Reports open in the modal; use **Download HTML**, **Download JSON**, or **Open report ↗**. Reports are generated only when ground truth is loaded; no GT means visual-only.

## Sample video and ground truth

- **`orvmb.mp4`** — AI-generated synthetic benchmark clip, 1920×1080, 30 fps, 96.0 s, 2,880 frames. 33 targets: 16 EAN-13, 13 Code 128, 4 QR Code.
  - `01` Shelf-edge ESL / far to close (0–34 s, 12 targets): small 1D codes, shelf clutter, handheld lateral motion, zoom.
  - `02` Poly-bagged apparel / moving glare (34–64 s, 9 targets): specular glare, film creases, contrast drop, push-in/pull-back.
  - `03` Low-light batch / AF hunt (64–96 s, 12 targets): low light, high-ISO noise, focus breathing, highlight clipping.
  - EAN-13 uses restricted-circulation prefix `200`; QR payloads use reserved `.example`; Code 128 uses synthetic IDs (`ESL-T2`, `ORVMB-AW-02`, …).
- **`orvmb.gt.json`** — ORVMB v1.0.0 text-only ground truth: 33 targets, 0 distractors, 3 scenarios; no per-frame boxes. Auto-pairs with `orvmb.mp4` by basename (`<name>.gt.json`).
- To add a sample, place `<name>.mp4` and optional `<name>.gt.json` here and add it to `media.json`.

