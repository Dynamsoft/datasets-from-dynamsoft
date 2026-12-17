/**
 * ORVMB Compare Lab — interactive Dynamsoft vs Scandit comparison.
 * Pure ES modules + local vendor SDKs; no build step.
 */
import { DynamsoftEngine, ScanditEngine, scanditFormatName } from "./sdk.js";
import {
  APP_VERSION, buildReportData, canonicalFormat, classifyDetection, describeGT,
  getGTFrame, matchGT, normalizeText, parseGroundTruth, scoreDecoder,
} from "./groundtruth.js";
import { buildReportHtml, downloadText, reportStem } from "./report.js";

const $ = (id) => document.getElementById(id);
const sleepRaw = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round2 = (n) => (Number.isFinite(n) ? Math.round(n * 100) / 100 : null);
const fmtMB = (bytes) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function fmtClock(sec, withMs = true) {
  const s = Math.max(0, Number(sec) || 0);
  const m = Math.floor(s / 60);
  const rem = s - m * 60;
  const whole = Math.floor(rem);
  const frac = rem - whole;
  const base = `${String(m).padStart(2, "0")}:${String(whole).padStart(2, "0")}`;
  return withMs ? `${base}.${String(Math.floor(frac * 100)).padStart(2, "0")}` : base;
}
function fmtMs(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return "— ms";
  const v = Number(ms);
  return v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${Math.round(v)} ms`;
}

/* ------------------------------------------------------------------------- */
/* State                                                                      */
/* ------------------------------------------------------------------------- */
const DEFAULT_INTERVAL = 400;
const STORAGE_KEY = "orvmb_compare_overrides_v1";
const ENABLED_KEY = "orvmb_compare_enabled_v1";
const DEFAULT_DBR_TEMPLATE = "ReadBarcodes_SpeedFirst";
function readEnabledPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(ENABLED_KEY) || "{}") || {};
    return { dynamsoft: raw.dynamsoft !== false, scandit: raw.scandit !== false };
  } catch { return { dynamsoft: true, scandit: true }; }
}
function saveEnabledPrefs() {
  try { localStorage.setItem(ENABLED_KEY, JSON.stringify(state.enabled)); } catch { /* noop */ }
}
const DBR_HINTS = {
  ReadBarcodes_SpeedFirst: "SpeedFirst caps hard frames at ~500 ms (template Timeout=500).",
  ReadBarcodes_Default: "Default searches longer on hard frames — accurate but can take 0.6–1.7 s when no code is found.",
  ReadSingleBarcode: "Single barcode: fastest, stops after one code per frame.",
  ReadBarcodes_Balance: "Balance: slower; favors difficult 1D codes.",
  ReadBarcodes_ReadRateFirst: "ReadRateFirst: slowest; aims for maximum read rate, not responsiveness.",
};
function setDbrTemplateSelect(template) {
  const sel = $("dbr-template");
  const value = [...sel.options].some((o) => o.value === template) ? template : DEFAULT_DBR_TEMPLATE;
  sel.value = value;
  $("dbr-template-hint").textContent = DBR_HINTS[value] || "";
  return value;
}

const state = {
  config: null,
  mode: "video",
  enabled: readEnabledPrefs(), // which SDKs run in the next comparison (checkboxes in panel headers)
  sdk: {
    dynamsoft: { ready: false, error: null, version: null, template: "ReadBarcodes_SpeedFirst", info: null },
    scandit: { ready: false, error: null, version: null, info: null },
  },
  engines: { dynamsoft: null, scandit: null },
  media: { videos: [], images: [] },
  image: null,            // {name, url, width, height, file, blobUrl, size}
  video: {                // {name, url, isLocal, size, width, height, duration, fps, blobUrl, sampleName}
    loaded: false, name: "", url: "", isLocal: false, size: null,
    width: 0, height: 0, duration: 0, fps: 30, blobUrl: null, sampleName: null,
  },
  live: {
    stream: null, deviceId: "", deviceLabel: "", active: false,
    // Native pipeline state for Live / Camera mode (DCE CameraEnhancer / Scandit Camera):
    native: null, nativeActive: false, previewEl: null, previewWidth: 0, previewHeight: 0,
    nativeUiScheduled: false, closing: null,
  },
  gt: null,               // normalized ground truth object
  gtSource: null,         // {name, raw, ...}
  gtMeta: null,
  showGtBoxes: true,
  defaultIntervalMs: DEFAULT_INTERVAL,
  previewSnapshot: null,  // {canvas, t, frameIndex, width, height}
  latestResults: null,    // {dynamsoft:{detections,decodeMs,error}, scandit:{...}, t, frameIndex, wallMs}
  run: {
    active: false, paused: false, token: 0, wake: null, finishing: false,
    session: null, kind: null,
  },
  lastSession: null,
  report: null,           // {data, html, saved, stem, sessionId}
  pendingImageAuto: false,
  settingsLoaded: false,
  cameraStarting: false,
  seekDragging: false,
  lastCanvasInfo: { width: 0, height: 0, sourceKey: "" },
};

const DOM = {
  stage: $("stage"), sourceVideo: $("source-video"), liveVideo: $("live-video"), sourceImage: $("source-image"),
  dynCanvas: $("canvas-dynamsoft"), sndCanvas: $("canvas-scandit"),
  dynWrap: $("wrap-dynamsoft"), sndWrap: $("wrap-scandit"),
  dynEmpty: $("empty-dynamsoft"), sndEmpty: $("empty-scandit"),
  dynBadge: $("badge-dynamsoft"), sndBadge: $("badge-scandit"),
  dynCtx: $("canvas-dynamsoft").getContext("2d", { willReadFrequently: true }),
  sndCtx: $("canvas-scandit").getContext("2d", { willReadFrequently: true }),
  snapshot: document.createElement("canvas"),
};
DOM.snapshotCtx = DOM.snapshot.getContext("2d", { willReadFrequently: true });

/* ------------------------------------------------------------------------- */
/* Toasts                                                                     */
/* ------------------------------------------------------------------------- */
function toast(message, type = "info", ms = 3600) {
  const stack = $("toast-stack");
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = message;
  while (stack.children.length >= 3) stack.firstElementChild.remove();
  stack.appendChild(el);
  setTimeout(() => { el.style.opacity = "0"; el.style.transform = "translateY(6px)"; el.style.transition = "all .2s ease"; setTimeout(() => el.remove(), 240); }, ms);
}

/* ------------------------------------------------------------------------- */
/* Config + settings                                                          */
/* ------------------------------------------------------------------------- */
function readOverrides() {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") || {}; } catch { return {}; }
}
async function loadConfig() {
  let fileCfg = {};
  try {
    const resp = await fetch("./config.json", { cache: "no-store" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    fileCfg = await resp.json();
  } catch (err) {
    console.warn("[config] using defaults:", err);
  }
  const overrides = readOverrides();
  state.config = {
    dbrTemplate: DEFAULT_DBR_TEMPLATE,
    defaultSampleIntervalMs: DEFAULT_INTERVAL,
    versions: {
      dynamsoft: window.__ORVMB_CDN__?.dynamsoft || "11.6.6000",
      scandit: window.__ORVMB_CDN__?.scandit || "8.7.5",
    },
    ...fileCfg,
    dynamsoftLicenseKey: (overrides.dynamsoftLicenseKey ?? fileCfg.dynamsoftLicenseKey ?? "").trim(),
    scanditLicenseKey: (overrides.scanditLicenseKey ?? fileCfg.scanditLicenseKey ?? "").trim(),
    defaultSampleIntervalMs: Number(overrides.defaultSampleIntervalMs ?? fileCfg.defaultSampleIntervalMs ?? DEFAULT_INTERVAL),
  };
  state.defaultIntervalMs = [200, 400, 600, 1000].includes(state.config.defaultSampleIntervalMs)
    ? state.config.defaultSampleIntervalMs : DEFAULT_INTERVAL;
  $("sample-interval-video").value = String(state.defaultIntervalMs);
  state.config.dbrTemplate = setDbrTemplateSelect(state.config.dbrTemplate || DEFAULT_DBR_TEMPLATE);
  fillSettingsDialog();
}
async function changeDbrTemplate(template) {
  if (state.run.active) { setDbrTemplateSelect(state.sdk.dynamsoft.template || DEFAULT_DBR_TEMPLATE); toast("Stop the run before changing the DBR template.", "warn"); return; }
  const prev = state.sdk.dynamsoft.template || state.config.dbrTemplate || DEFAULT_DBR_TEMPLATE;
  setDbrTemplateSelect(template);
  if (!state.engines.dynamsoft?.ready) {
    state.config.dbrTemplate = template;
    toast(`DBR template set to ${template}; it will apply when Dynamsoft initializes.`, "info", 3200);
    return;
  }
  try {
    const info = await state.engines.dynamsoft.setTemplate(template);
    state.sdk.dynamsoft.template = info.template;
    state.sdk.dynamsoft.info = info;
    state.config.dbrTemplate = info.template;
    setDbrTemplateSelect(info.template);
    setPill("dynamsoft", "ready", `Ready · v${info.version} · ${info.template}`);
    $("dyn-version").textContent = `Barcode Reader Web ${info.version} · template ${info.template} · ${info.formats}`;
    toast(`Dynamsoft template → ${info.template}`, "ok", 2400);
  } catch (err) {
    setDbrTemplateSelect(prev);
    toast(`Could not switch DBR template: ${err.message || err}`, "error", 4200);
  }
  refreshControls();
}
function fillSettingsDialog() {
  if (!state.config) return;
  $("set-dyn-key").value = state.config.dynamsoftLicenseKey || "";
  $("set-snd-key").value = state.config.scanditLicenseKey || "";
  const opts = [200, 400, 600, 1000];
  if (!opts.includes(Number($("set-interval").value))) $("set-interval").value = String(state.defaultIntervalMs);
  else $("set-interval").value = String(state.defaultIntervalMs);
}

/* ------------------------------------------------------------------------- */
/* SDK init                                                                   */
/* ------------------------------------------------------------------------- */
function setPill(which, cls, text) {
  const pill = $(which === "dynamsoft" ? "pill-dynamsoft" : "pill-scandit");
  pill.classList.remove("loading", "ready", "error");
  pill.classList.add(cls);
  const statusEl = $(which === "dynamsoft" ? "status-dynamsoft" : "status-scandit");
  statusEl.textContent = text;
  pill.title = text;
}
function updateLicenseWarning() {
  const errs = [];
  if (!state.sdk.dynamsoft.ready && state.sdk.dynamsoft.error) errs.push(`Dynamsoft: ${state.sdk.dynamsoft.error.replace(/^Dynamsoft (error: )?/i, "")}`);
  if (!state.sdk.scandit.ready && state.sdk.scandit.error) errs.push(`Scandit: ${state.sdk.scandit.error.replace(/^Scandit (license )?error\s*\d+:\s*/i, "").replace(/^Scandit\s+/i, "")}`);
  const el = $("license-warning");
  if (errs.length) {
    el.hidden = false;
    $("license-warning-text").textContent = `${errs.join("  ·  ")} — set your license keys in Settings (Scandit requires a Web-platform key; the bundled Dynamsoft key is a 24-hour trial), then reload.`;
  } else el.hidden = true;
}
async function initEngines() {
  state.engines.dynamsoft = new DynamsoftEngine(state.config);
  state.engines.scandit = new ScanditEngine(state.config);
  state.engines.scandit.onStatus = (status) => {
    if (status && !status.isValid && state.sdk.scandit.ready) {
      const msg = `Scandit license error ${status.code}: ${status.message}`;
      state.sdk.scandit.ready = false;
      state.sdk.scandit.error = msg;
      setPill("scandit", "error", msg);
      $("snd-version").textContent = `License error · ${msg}`;
      toast(msg, "error", 7000);
      updateLicenseWarning();
      refreshControls();
      refreshSessionBar();
    }
  };
  setPill("dynamsoft", "loading", "Initializing…");
  setPill("scandit", "loading", "Initializing…");
  const dynP = state.engines.dynamsoft.init().then((info) => {
    state.sdk.dynamsoft = { ready: true, error: null, version: info.version, template: info.template, info };
    state.config.dbrTemplate = info.template;
    setDbrTemplateSelect(info.template);
    setPill("dynamsoft", "ready", `Ready · v${info.version} · ${info.template}`);
    $("dyn-version").textContent = `Barcode Reader Web ${info.version} · template ${info.template} · ${info.formats}`;
  }).catch((err) => {
    const msg = String(err?.message || err);
    state.sdk.dynamsoft = { ready: false, error: msg, version: null, template: state.config?.dbrTemplate || DEFAULT_DBR_TEMPLATE, info: null };
    setPill("dynamsoft", "error", msg);
    $("dyn-version").textContent = `Initialization failed · ${msg}`;
    console.error("[Dynamsoft init]", err);
    toast(`Dynamsoft init failed: ${msg}`, "error", 7000);
  });
  const sndP = state.engines.scandit.init().then((info) => {
    state.sdk.scandit = { ready: true, error: null, version: info.version, info };
    setPill("scandit", "ready", `Ready · v${info.version}`);
    $("snd-version").textContent = `Data Capture SDK Web ${info.version} · BarcodeBatch (MatrixScan)`;
  }).catch((err) => {
    const msg = String(err?.message || err);
    state.sdk.scandit = { ready: false, error: msg, version: null, info: null };
    setPill("scandit", "error", msg);
    $("snd-version").textContent = `Initialization failed · ${msg}`;
    console.error("[Scandit init]", err);
    toast(`Scandit init failed: ${msg}`, "error", 7000);
  });
  await Promise.allSettled([dynP, sndP]);
  // A failed SDK cannot run; uncheck it so the remaining SDK can still be used alone.
  for (const key of ["dynamsoft", "scandit"]) if (!state.sdk[key].ready) state.enabled[key] = false;
  updateLicenseWarning();
  updateSdkToggles();
  updatePanelEnabledState();
  refreshControls();
  refreshSessionBar();
  if (state.pendingImageAuto) {
    state.pendingImageAuto = false;
    if (state.mode === "image" && state.image && enabledReady()) analyzeImage().catch((e) => toast(String(e.message || e), "error"));
  }
}
const SDK_KEYS = ["dynamsoft", "scandit"];
const enabledKeys = () => SDK_KEYS.filter((k) => state.enabled[k] && state.sdk[k].ready);
const enabledReady = () => enabledKeys().length > 0;
const enabledLabel = (en) => {
  const d = en?.dynamsoft, s = en?.scandit;
  if (d && s) return "Dynamsoft + Scandit";
  if (d) return "Dynamsoft only";
  if (s) return "Scandit only";
  return "no SDK";
};
function updateSdkToggles() {
  const active = state.run?.active;
  for (const key of SDK_KEYS) {
    const chk = $(key === "dynamsoft" ? "enable-dynamsoft" : "enable-scandit");
    const lab = $(key === "dynamsoft" ? "enable-dynamsoft-label" : "enable-scandit-label");
    const st = state.sdk[key];
    chk.checked = !!state.enabled[key] && st.ready;
    chk.disabled = active || !st.ready;
    lab.textContent = active ? (state.enabled[key] ? "Enabled" : (st.ready ? "Off" : "Unavailable")) : (st.ready ? (state.enabled[key] ? "Enabled" : "Disabled") : (st.error ? "Unavailable" : "Loading…"));
  }
}
function updatePanelEnabledState() {
  const active = state.run.active;
  const flags = active && state.run.session?.enabled ? state.run.session.enabled : state.enabled;
  const meta = [["dynamsoft", "side-dynamsoft", "off-dynamsoft", "Dynamsoft"], ["scandit", "side-scandit", "off-scandit", "Scandit"]];
  for (const [key, sideId, offPrefix, name] of meta) {
    const disabled = !flags[key] || !state.sdk[key].ready;
    $(sideId).classList.toggle("disabled", disabled);
    if (disabled) {
      const ready = state.sdk[key].ready;
      $(`${offPrefix}-title`).textContent = ready ? `${name} disabled` : `${name} unavailable`;
      $(`${offPrefix}-text`).textContent = ready
        ? "Not rendered and not decoded in this run. Tick “Enabled” in the header to include it next time."
        : "This SDK is not initialized (license or asset error — see the banner above). The other SDK can still run alone.";
    }
  }
}
function setSdkEnabled(key, value) {
  if (state.run.active) return;
  if (value && !state.sdk[key].ready) {
    toast(`${key === "dynamsoft" ? "Dynamsoft" : "Scandit"} is not initialized: ${state.sdk[key].error || "loading"}`, "warn", 4200);
    updateSdkToggles();
    return;
  }
  state.enabled[key] = !!value;
  saveEnabledPrefs();
  clearPreview();
  updateSdkToggles();
  updatePanelEnabledState();
  updateResultBars(state.gt);
  refreshControls();
  refreshSessionBar();
  drawBoth();
  const keys = enabledKeys();
  if (keys.length === 1) {
    const label = keys[0] === "dynamsoft" ? "Dynamsoft only — Scandit off. Faster on camera." : "Scandit only — Dynamsoft off.";
    toast(label, "info", 2200);
  } else if (!keys.length) {
    toast("No SDK is enabled. Check Dynamsoft and/or Scandit to run a comparison.", "warn", 3000);
  }
}

/* ------------------------------------------------------------------------- */
/* Media list / samples / cameras                                             */
/* ------------------------------------------------------------------------- */
async function loadMediaList() {
  try {
    const resp = await fetch("./media.json", { cache: "no-store" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    state.media = { videos: data.videos || [], images: data.images || [] };
    renderSampleChips();
  } catch (err) {
    state.media = { videos: [], images: [] };
    $("sample-videos").innerHTML = `<span class="hint">No media manifest loaded — use “Choose video…” or import GT manually.</span>`;
  }
}
function renderSampleChips() {
  const wrap = $("sample-videos");
  wrap.replaceChildren();
  if (!state.media.videos.length) {
    wrap.innerHTML = `<span class="hint">No local videos found in this folder.</span>`;
    return;
  }
  for (const v of state.media.videos) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "sample-chip" + (state.video.sampleName === v.name ? " active" : "");
    btn.title = v.gtName ? `${v.name} — ground truth ${v.gtName} auto-loads` : `${v.name} — no adjacent ground truth`;
    btn.innerHTML = `${v.gtName ? '<span class="gt-dot"></span>' : ""}<span>${esc(v.name)}</span><small>${esc(fmtMB(v.size))}${v.gtName ? " · GT" : ""}</small>`;
    btn.addEventListener("click", () => {
      if (state.run.active) { toast("Stop the current run before loading another video.", "warn"); return; }
      switchMode("video").then(() => loadSampleVideo(v)).catch((e) => toast(String(e.message || e), "error"));
    });
    wrap.appendChild(btn);
  }
}
function populateCameraSelect(devices) {
  const sel = $("camera-select");
  const prev = sel.value || state.live.deviceId || "";
  const cams = (devices || []).filter((d) => d.kind === "videoinput");
  sel.replaceChildren();
  const def = document.createElement("option");
  def.value = "";
  def.textContent = cams.length ? "Default camera" : "No camera found yet";
  sel.appendChild(def);
  cams.forEach((d, i) => {
    const o = document.createElement("option");
    o.value = d.deviceId;
    o.textContent = d.label || `Camera ${i + 1}`;
    sel.appendChild(o);
  });
  if (prev && cams.some((d) => d.deviceId === prev)) sel.value = prev;
}
async function refreshCameras() {
  if (!navigator.mediaDevices?.enumerateDevices) { populateCameraSelect([]); return; }
  try { populateCameraSelect(await navigator.mediaDevices.enumerateDevices()); } catch { populateCameraSelect([]); }
}

/* ------------------------------------------------------------------------- */
/* Mode switching + workspace reset                                           */
/* ------------------------------------------------------------------------- */
function stopVideoPlayback() {
  try { DOM.sourceVideo.pause(); } catch { /* noop */ }
}
function stopLiveStream() {
  try { if (DOM.liveVideo.srcObject) { for (const t of DOM.liveVideo.srcObject.getTracks()) t.stop(); } } catch { /* noop */ }
  try { DOM.liveVideo.srcObject = null; } catch { /* noop */ }
  state.live.stream = null;
  state.live.active = false;
}
function releaseObjectUrls() {
  if (state.video.blobUrl) { URL.revokeObjectURL(state.video.blobUrl); state.video.blobUrl = null; }
  if (state.image?.blobUrl) { URL.revokeObjectURL(state.image.blobUrl); state.image.blobUrl = null; }
}
function clearPreview() {
  state.previewSnapshot = null;
  state.latestResults = null;
}
function resetWorkspaceState({ keepGT = false } = {}) {
  stopVideoPlayback();
  if (state.live.native || state.live.nativeActive) {
    closeNativeLive({ freeze: false }).catch((err) => console.warn("[native live close]", err));
  }
  stopLiveStream();
  clearPreview();
  state.run.active = false;
  state.run.paused = false;
  state.run.token++;
  state.run.session = null;
  state.run.finishing = false;
  state.lastSession = null;
  state.report = null;
  state.pendingImageAuto = false;
  DOM.sourceVideo.removeAttribute("src");
  DOM.sourceVideo.load();
  DOM.sourceImage.removeAttribute("src");
  state.image = null;
  state.video = { loaded: false, name: "", url: "", isLocal: false, size: null, width: 0, height: 0, duration: 0, fps: 30, blobUrl: null, sampleName: null };
  state.lastCanvasInfo = { width: 0, height: 0, sourceKey: "" };
  $("image-name").textContent = "No image loaded";
  $("image-name").classList.remove("strong");
  $("video-name").textContent = "";
  $("video-seek").max = "0";
  $("video-seek").value = "0";
  $("video-time").textContent = "00:00.00 / 00:00.00";
  $("live-hint").innerHTML = '<b>Native stream callbacks:</b> Dynamsoft uses CameraEnhancer + startCapturing; Scandit uses Camera + BarcodeBatch. Select a camera/virtual camera and click Start. Uncheck one SDK in the headers to run a single native pipeline.';
  if (!keepGT) clearGroundTruth({ silent: true });
  else refreshGTUI();
  markCanvasesEmpty();
  resetResultBars();
  refreshControls();
  refreshSessionBar();
  closeReportDialog();
}
function markCanvasesEmpty() {
  for (const wrap of [DOM.dynWrap, DOM.sndWrap]) wrap.classList.add("empty");
  DOM.dynBadge.hidden = true;
  DOM.sndBadge.hidden = true;
  DOM.dynEmpty.innerHTML = `<div class="empty-icon">▧</div><b>Load an image, video or live stream</b><span>Dynamsoft detections and overlays appear here.</span>`;
  DOM.sndEmpty.innerHTML = `<div class="empty-icon">▧</div><b>Load an image, video or live stream</b><span>Scandit detections and overlays appear here.</span>`;
}
function resetResultBars() {
  for (const side of ["dyn", "snd"]) {
    $(`${side}-results`).innerHTML = `<div class="result-empty">Detections will appear here after analysis.</div>`;
    $(`${side}-frame-info`).textContent = "No frame analyzed yet";
    $(`${side}-ms`).textContent = "— ms";
    $(`${side}-count`).textContent = "0 codes";
    $(`${side}-foot-unique`).textContent = "Session: 0 detections · 0 unique";
    $(`${side}-foot-gt`).hidden = true;
  }
}
async function switchMode(mode) {
  if (mode === state.mode) { updateModeUI(); return; }
  if (state.run.active) { toast("Stop the current run before switching modes.", "warn"); return; }
  state.mode = mode;
  resetWorkspaceState({ keepGT: false });
  updateModeUI();
}
function updateModeUI() {
  document.querySelectorAll(".mode-tab").forEach((t) => {
    const active = t.dataset.mode === state.mode;
    t.classList.toggle("active", active);
    t.setAttribute("aria-selected", active ? "true" : "false");
  });
  document.querySelectorAll(".source-pane").forEach((p) => p.classList.toggle("active", p.dataset.pane === state.mode));
  document.querySelectorAll(".controls").forEach((p) => p.classList.toggle("active", p.dataset.controls === state.mode));
  refreshControls();
  refreshSessionBar();
}

/* ------------------------------------------------------------------------- */
/* Ground truth                                                               */
/* ------------------------------------------------------------------------- */
function refreshGTUI() {
  const panel = $("gt-panel");
  const loaded = !!state.gt;
  panel.classList.toggle("loaded", loaded);
  $("btn-clear-gt").hidden = !loaded;
  const hasFrames = !!(state.gt?.frames?.length);
  $("chk-gt-boxes").disabled = !hasFrames;
  $("gt-boxes-label").title = hasFrames ? "Draw ground-truth target boxes for the displayed frame" : "This ground truth does not include per-frame boxes";
  if (loaded) {
    $("gt-name").textContent = `${state.gt.sourceName} · ${state.gt.format}`;
    $("gt-note").textContent = `${state.gt.title ? state.gt.title + " · " : ""}${describeGT(state.gt)} · ${
      hasFrames ? (state.showGtBoxes ? "GT target boxes visible" : "GT boxes hidden") : "text-only scoring (no frame boxes in this GT)"
    } · reports will be generated after comparison.`;
  } else {
    $("gt-name").textContent = "No ground truth loaded";
    $("gt-note").textContent = "No ground truth → visual comparison only. No report will be generated.";
  }
  refreshSessionBar();
  refreshControls();
}
function setGroundTruth(gt, raw, { auto = false } = {}) {
  state.gt = gt;
  state.gtSource = raw;
  state.report = null;
  refreshGTUI();
  updateResultBars(gt);
  updateSessionFootStats();
  if (state.gt) {
    const note = describeGT(gt);
    toast(`${auto ? "Auto-loaded" : "Loaded"} GT ${gt.sourceName}: ${note}.`, "ok", 2800);
  }
  // If a comparison already finished before GT was imported, generate the report now.
  const sess = state.run.active ? null : state.lastSession;
  if (sess && sessionHasData(sess) && !state.report) {
    generateReport({ auto: true, autoOpen: false }).catch((e) => console.warn("[report]", e));
  }
}
function clearGroundTruth({ silent = false } = {}) {
  state.gt = null;
  state.gtSource = null;
  state.report = null;
  state.run.session && (state.run.session.gtName = null);
  closeReportDialog();
  refreshGTUI();
  hideReportButtons();
  if (!silent) {
    updateResultBars(null);
    updateSessionFootStats();
    refreshSessionBar();
    toast("Ground truth cleared — visual comparison only; no report will be generated.", "info", 2800);
  }
}
async function fetchGroundTruth(url, sourceName) {
  const resp = await fetch(url, { cache: "no-store" });
  if (!resp.ok) throw new Error(`HTTP ${resp.status} loading ground truth`);
  const raw = await resp.json();
  return { gt: parseGroundTruth(raw, sourceName), raw };
}
function gtCompatibleWithVideo(gt) {
  if (!gt || !state.video.loaded) return { ok: true, reasons: [] };
  const reasons = [];
  const gv = gt.video || {};
  if (gv.fps && state.video.fps && Math.abs(gv.fps - state.video.fps) > 0.01) reasons.push(`fps ${gv.fps} vs video ~${state.video.fps}`);
  if (gv.width && state.video.width && (gv.width !== state.video.width || (gv.height && gv.height !== state.video.height))) reasons.push(`resolution ${gv.width}×${gv.height} vs ${state.video.width}×${state.video.height}`);
  return { ok: reasons.length === 0, reasons };
}
async function importGTFile(file) {
  try {
    const text = await file.text();
    let raw;
    try { raw = JSON.parse(text); } catch (e) { throw new Error("Not valid JSON: " + e.message); }
    const gt = parseGroundTruth(raw, file.name);
    setGroundTruth(gt, raw, { auto: false });
    if (state.mode === "video" && state.video.loaded) {
      const compat = gtCompatibleWithVideo(gt);
      if (!compat.ok) toast(`GT loaded, but note: ${compat.reasons.join("; ")}. Check that it belongs to this video.`, "warn", 5200);
    }
  } catch (err) {
    toast(`Could not import ground truth: ${err.message || err}`, "error", 5200);
  }
}

/* ------------------------------------------------------------------------- */
/* Source loading                                                             */
/* ------------------------------------------------------------------------- */
async function ensureImageMode() {
  if (state.mode !== "image") { await switchModeSilently("image"); }
}
async function switchModeSilently(mode) {
  if (mode === state.mode) return;
  resetWorkspaceState({ keepGT: false });
  state.mode = mode;
  updateModeUI();
}
async function loadImageFile(file) {
  if (state.run.active) { toast("Stop the current run before loading another image.", "warn"); return; }
  if (!file || !file.type.startsWith("image/")) { toast("Please choose an image file.", "warn"); return; }
  await ensureImageMode();
  resetWorkspaceState({ keepGT: false });
  const url = URL.createObjectURL(file);
  state.image = { name: file.name, url, blobUrl: url, file, size: file.size, width: 0, height: 0 };
  state.video.sampleName = null;
  renderSampleChips();
  $("image-name").textContent = `${file.name} · ${fmtMB(file.size)}`;
  $("image-name").classList.add("strong");
  DOM.sourceImage.src = url;
  try {
    await DOM.sourceImage.decode();
  } catch {
    await new Promise((resolve, reject) => { DOM.sourceImage.onload = resolve; DOM.sourceImage.onerror = () => reject(new Error("Image failed to load")); });
  }
  state.image.width = DOM.sourceImage.naturalWidth;
  state.image.height = DOM.sourceImage.naturalHeight;
  $("image-name").textContent = `${file.name} · ${state.image.width}×${state.image.height} · ${fmtMB(file.size)}`;
  markCanvasesEmpty();
  // canvases show image only after drawBoth; mark non-empty via wrapper class on first draw
  DOM.dynWrap.classList.remove("empty");
  DOM.sndWrap.classList.remove("empty");
  setBadgesHidden();
  clearPreview();
  refreshControls();
  refreshSessionBar();
  if (enabledReady()) {
    await analyzeImage();
  } else {
    state.pendingImageAuto = true;
    toast("No enabled SDK is ready yet — the image will be analyzed automatically when one is available.", "info", 3200);
  }
}
async function loadImageUrl(url, name) {
  const resp = await fetch(url, { cache: "no-store" });
  if (!resp.ok) throw new Error(`HTTP ${resp.status} loading image`);
  const blob = await resp.blob();
  const file = new File([blob], name || "image", { type: blob.type || "image/png" });
  await loadImageFile(file);
}
async function loadSampleVideo(entry) {
  if (state.run.active) { toast("Stop the current run before loading another video.", "warn"); return; }
  await ensureVideoMode();
  resetWorkspaceState({ keepGT: false });
  state.video.sampleName = entry.name;
  renderSampleChips();
  if (entry.gtUrl) {
    try {
      const { gt, raw } = await fetchGroundTruth(entry.gtUrl, entry.gtName);
      setGroundTruth(gt, raw, { auto: true });
    } catch (err) {
      toast(`Could not load adjacent GT ${entry.gtName || ""}: ${err.message || err}`, "warn", 4200);
    }
  }
  await attachVideoUrl(entry.url, { name: entry.name, isLocal: false, size: entry.size, sampleName: entry.name });
}
async function ensureVideoMode() {
  if (state.mode !== "video") await switchModeSilently("video");
}
async function loadVideoFile(file) {
  if (state.run.active) { toast("Stop the current run before loading another video.", "warn"); return; }
  if (!file) return;
  await ensureVideoMode();
  resetWorkspaceState({ keepGT: false });
  const url = URL.createObjectURL(file);
  state.video.blobUrl = url;
  state.video.sampleName = null;
  renderSampleChips();
  const match = state.media.videos.find((v) => v.name === file.name && v.size === file.size);
  if (match?.gtUrl) {
    try {
      const { gt, raw } = await fetchGroundTruth(match.gtUrl, match.gtName);
      setGroundTruth(gt, raw, { auto: true });
    } catch (err) { console.warn("auto GT", err); }
  }
  await attachVideoUrl(url, { name: file.name, isLocal: true, size: file.size, sampleName: match?.name || null });
  if (match) { state.video.sampleName = match.name; renderSampleChips(); }
}
async function attachVideoUrl(url, { name, isLocal, size, sampleName }) {
  const v = DOM.sourceVideo;
  state.video = {
    loaded: false, name, url, isLocal, size, width: 0, height: 0, duration: 0, fps: 30,
    blobUrl: isLocal ? state.video.blobUrl : null, sampleName: sampleName || null,
  };
  $("video-name").textContent = `${name} · loading…`;
  $("video-name").classList.add("strong");
  v.src = url;
  v.load();
  await new Promise((resolve, reject) => {
    const onMeta = () => { cleanup(); resolve(); };
    const onErr = () => { cleanup(); reject(new Error("This video could not be loaded by the browser.")); };
    const cleanup = () => { v.removeEventListener("loadedmetadata", onMeta); v.removeEventListener("error", onErr); };
    v.addEventListener("loadedmetadata", onMeta, { once: true });
    v.addEventListener("error", onErr, { once: true });
  }).catch((err) => { toast(String(err.message || err), "error"); throw err; });
  state.video.loaded = true;
  state.video.width = v.videoWidth;
  state.video.height = v.videoHeight;
  state.video.duration = Number.isFinite(v.duration) ? v.duration : 0;
  state.video.fps = 30;
  $("video-name").textContent = `${name} · ${state.video.width}×${state.video.height} · ${fmtClock(state.video.duration, false)} · ${fmtMB(size || 0)}`;
  $("video-seek").min = "0";
  $("video-seek").max = String(state.video.duration);
  $("video-seek").value = "0";
  try { v.currentTime = 0; } catch { /* noop */ }
  await sleepRaw(60);
  prepareCanvasSize(state.video.width, state.video.height);
  clearPreview();
  refreshControls();
  refreshSessionBar();
  // renderTick draws the first frame
}

/* ------------------------------------------------------------------------- */
/* Canvas sizing + drawing                                                    */
/* ------------------------------------------------------------------------- */
function prepareCanvasSize(width, height) {
  if (!width || !height) return;
  if (DOM.dynCanvas.width !== width || DOM.dynCanvas.height !== height) {
    DOM.dynCanvas.width = width; DOM.dynCanvas.height = height;
    DOM.sndCanvas.width = width; DOM.sndCanvas.height = height;
    if (DOM.snapshot.width !== width || DOM.snapshot.height !== height) {
      DOM.snapshot.width = width; DOM.snapshot.height = height;
    }
  }
  DOM.dynWrap.classList.remove("empty");
  DOM.sndWrap.classList.remove("empty");
}
function setBadgesHidden() { DOM.dynBadge.hidden = true; DOM.sndBadge.hidden = true; }
function sourceDrawInfo() {
  // Returns what should be drawn on the canvases right now.
  if (state.previewSnapshot) {
    const snap = state.previewSnapshot;
    prepareCanvasSize(snap.width, snap.height);
    return { kind: "snapshot", el: snap.canvas, t: snap.t, w: snap.width, h: snap.height, overlays: state.latestResults || null };
  }
  if (state.mode === "image" && state.image && DOM.sourceImage.complete && DOM.sourceImage.naturalWidth) {
    prepareCanvasSize(state.image.width, state.image.height);
    return { kind: "image", el: DOM.sourceImage, t: 0, w: state.image.width, h: state.image.height, overlays: null };
  }
  if (state.mode === "video" && state.video.loaded && DOM.sourceVideo.readyState >= 2 && DOM.sourceVideo.videoWidth) {
    prepareCanvasSize(DOM.sourceVideo.videoWidth, DOM.sourceVideo.videoHeight);
    return { kind: "video", el: DOM.sourceVideo, t: DOM.sourceVideo.currentTime, w: DOM.sourceVideo.videoWidth, h: DOM.sourceVideo.videoHeight, overlays: null };
  }
  if (state.mode === "live" && state.live.nativeActive && state.live.previewEl && state.live.previewEl.readyState >= 2 && state.live.previewEl.videoWidth) {
    const el = state.live.previewEl;
    prepareCanvasSize(el.videoWidth, el.videoHeight);
    return {
      kind: "live-native", el, t: (performance.now() - (state.run.session?.startedPerf || performance.now())) / 1000,
      w: el.videoWidth, h: el.videoHeight, overlays: state.latestResults || null,
    };
  }
  if (state.mode === "live" && state.live.stream && DOM.liveVideo.readyState >= 2 && DOM.liveVideo.videoWidth) {
    prepareCanvasSize(DOM.liveVideo.videoWidth, DOM.liveVideo.videoHeight);
    return { kind: "live", el: DOM.liveVideo, t: (performance.now() - (state.lastSession?.startedPerf || performance.now())) / 1000, w: DOM.liveVideo.videoWidth, h: DOM.liveVideo.videoHeight, overlays: null };
  }
  return null;
}

function quadPath(ctx, pts) {
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
  ctx.closePath();
}
function drawDashedQuad(ctx, pts, color, lw, dash) {
  if (!pts || pts.length < 3) return;
  ctx.save();
  ctx.strokeStyle = color; ctx.lineWidth = lw; ctx.setLineDash(dash);
  quadPath(ctx, pts); ctx.stroke();
  ctx.restore();
}
function drawGTBoxes(ctx, t, w) {
  if (!state.gt || !state.showGtBoxes || !state.gt.frames) return;
  const frame = getGTFrame(state.gt, t);
  if (!frame) return;
  const lw = Math.max(2.2, w / 500);
  for (const b of frame.barcodes) {
    const meta = state.gt.barcodes.find((x) => x.id === b.id);
    if (!meta || meta.role !== "target") continue;
    if (b.visible < 0.35) continue;
    const pts = b.points.map((p) => ({ x: p[0], y: p[1] }));
    // White halo + violet dashes keeps GT targets readable over both light labels
    // and dark video without colliding with decoder colours (amber / blue / green).
    drawDashedQuad(ctx, pts, "rgba(4, 9, 14, 0.58)", lw + 2.4, []);
    drawDashedQuad(ctx, pts, "rgba(216, 200, 255, 0.98)", lw, [lw * 2.6, lw * 1.9]);
  }
}
function drawDetectionOverlay(ctx, detections, gt, color, bg, w, label) {
  if (!detections || !detections.length) return;
  const lw = Math.max(2.2, w / 460);
  const fontSize = Math.max(13, Math.round(w / 72));
  const padX = Math.round(fontSize * 0.5);
  const chipH = Math.round(fontSize * 1.55);
  ctx.save();
  ctx.lineJoin = "round";
  ctx.font = `700 ${fontSize}px ui-monospace, "Cascadia Mono", Consolas, monospace`;
  ctx.textBaseline = "middle";
  let chipOrder = 0;
  for (const det of detections) {
    const pts = det.points;
    if (!pts || pts.length < 3) continue;
    const cls = classifyDetection(gt, det);
    let stroke = color;
    if (gt && cls.cls === "target") stroke = "#5ee6a8";
    else if (gt && cls.cls === "false") stroke = "#ff6b6b";
    // polygon fill + stroke
    ctx.save();
    quadPath(ctx, pts);
    ctx.fillStyle = gt && cls.cls === "false" ? "rgba(255,107,107,0.12)" : (gt && cls.cls === "target" ? "rgba(94,230,168,0.12)" : bg);
    ctx.fill();
    ctx.strokeStyle = stroke; ctx.lineWidth = lw;
    ctx.shadowColor = "rgba(0,0,0,0.55)"; ctx.shadowBlur = 4;
    ctx.stroke();
    ctx.restore();
    // label chip above top edge (or below if too close to top)
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of pts) { minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y); }
    let txt = `${det.format || canonicalFormat(det.formatRaw)} · ${String(det.text ?? "")}`;
    if (gt) txt = `${cls.cls === "target" ? "TARGET" : cls.cls === "distractor" ? "DISTR" : "FALSE"} · ` + txt;
    const maxW = Math.max(w * 0.46, 260);
    while (ctx.measureText(txt).width + padX * 2 > maxW && txt.length > 12) txt = txt.slice(0, -2);
    if (txt.length < `${det.text}`.length) txt = txt.slice(0, -1) + "…";
    const tw = Math.min(maxW, ctx.measureText(txt).width + padX * 2);
    let cx = Math.max(2, Math.min(w - tw - 2, minX));
    let cy = minY - chipH - 3;
    if (cy < 2 + chipOrder * 2) cy = Math.min(maxY + 3, minY + 4);
    chipOrder++;
    ctx.fillStyle = stroke === color ? "rgba(6, 12, 18, 0.9)" : "rgba(6, 14, 12, 0.92)";
    if (stroke === "#ff6b6b") ctx.fillStyle = "rgba(32, 8, 8, 0.92)";
    ctx.strokeStyle = stroke; ctx.lineWidth = Math.max(1, lw * 0.55);
    const r = Math.min(7, chipH * 0.28);
    ctx.beginPath();
    ctx.roundRect(cx, cy, tw, chipH, r);
    ctx.fill(); ctx.stroke();
    ctx.fillStyle = "#f2f8fa";
    ctx.fillText(txt, cx + padX, cy + chipH / 2 + 0.5, tw - padX * 2);
  }
  ctx.restore();
}
function drawBadge(side, info, result) {
  const badge = side === "dyn" ? DOM.dynBadge : DOM.sndBadge;
  if (info.kind === "live-native") {
    badge.hidden = false;
    badge.textContent = side === "dyn" ? "LIVE · Dynamsoft native camera callback" : "LIVE · Scandit native camera callback";
    return;
  }
  if (!state.previewSnapshot || !result) { badge.hidden = true; return; }
  badge.hidden = false;
  badge.textContent = result.nativeLive
    ? `LAST LIVE FRAME @ ${fmtClock(info.t, true)}`
    : `ANALYZED @ ${fmtClock(info.t, true)} · ${result ? Math.round(result.wallMs ?? 0) : 0} ms wall`;
}
let lastDrawLog = 0;
function sameDrawKey(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
function drawKeyFor(info) {
  const flags = [
    state.enabled.dynamsoft && state.sdk.dynamsoft.ready, state.enabled.scandit && state.sdk.scandit.ready,
    state.sdk.dynamsoft.ready, state.sdk.scandit.ready, state.gt, state.showGtBoxes, state.mode,
  ];
  if (info.kind === "snapshot") return ["snap", state.previewSnapshot, state.latestResults, ...flags];
  if (info.kind === "image") return ["image", state.image, ...flags];
  // A paused raw video frame is static too; skip redundant redraws while idle.
  if (info.kind === "video" && state.video.loaded && DOM.sourceVideo.paused) {
    return ["videoPaused", +Number(info.t).toFixed(4), state.video.name, ...flags];
  }
  return null; // playing raw video / raw live preview: advance every frame
}
function drawBoth() {
  const info = sourceDrawInfo();
  if (!info) { state._lastDrawKey = null; return; }
  const dkey = drawKeyFor(info);
  if (dkey && sameDrawKey(dkey, state._lastDrawKey)) return;
  state._lastDrawKey = dkey;
  const flags = {
    dynamsoft: !!(state.enabled.dynamsoft && state.sdk.dynamsoft.ready),
    scandit: !!(state.enabled.scandit && state.sdk.scandit.ready),
  };
  for (const side of ["dyn", "snd"]) {
    const sdkKey = side === "dyn" ? "dynamsoft" : "scandit";
    const badge = side === "dyn" ? DOM.dynBadge : DOM.sndBadge;
    // A disabled / unavailable SDK is not drawn at all (no per-frame video copy
    // for its canvas, no decode). CSS shows a static placeholder instead.
    if (!flags[sdkKey]) { badge.hidden = true; continue; }
    const canvas = side === "dyn" ? DOM.dynCanvas : DOM.sndCanvas;
    const ctx = side === "dyn" ? DOM.dynCtx : DOM.sndCtx;
    const W = canvas.width, H = canvas.height;
    if (!W || !H) continue;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, W, H);
    try { ctx.drawImage(info.el, 0, 0, W, H); } catch { ctx.restore(); continue; }
    ctx.restore();
    // GT boxes for the displayed frame
    drawGTBoxes(ctx, info.t, W);
    const enabledForSnapshot = !((info.kind === "snapshot" || info.kind === "live-native") && info.overlays?.enabled && info.overlays.enabled[sdkKey] === false);
    // Detection overlays: on analyzed snapshots and on live native stream previews.
    if ((info.kind === "snapshot" || info.kind === "live-native") && info.overlays && enabledForSnapshot) {
      const res = info.overlays[sdkKey];
      if (res && !res.stale && !res.skipped) {
        const color = side === "dyn" ? "#ffb020" : "#6ea8ff";
        const bg = side === "dyn" ? "rgba(255,176,32,0.12)" : "rgba(110,168,255,0.13)";
        drawDetectionOverlay(ctx, res.detections || [], state.gt, color, bg, W, side);
      }
    }
    if (enabledForSnapshot) drawBadge(side, info, state.latestResults);
    else badge.hidden = true;
  }
}
let rafBusy = false;
function renderTick() {
  if (!rafBusy) {
    rafBusy = true;
    try { drawBoth(); } catch (err) { if (performance.now() - lastDrawLog > 4000) { console.warn("[draw]", err); lastDrawLog = performance.now(); } }
    rafBusy = false;
  }
  requestAnimationFrame(renderTick);
}

/* ------------------------------------------------------------------------- */
/* Snapshot + decode                                                          */
/* ------------------------------------------------------------------------- */
function captureSnapshotFrom(el, width, height) {
  if (!width || !height) throw new Error("Frame has no dimensions");
  const c = DOM.snapshot;
  if (c.width !== width || c.height !== height) { c.width = width; c.height = height; }
  DOM.snapshotCtx.setTransform(1, 0, 0, 1, 0, 0);
  DOM.snapshotCtx.drawImage(el, 0, 0, width, height);
  return c;
}
function makeSnapshotInfo(canvas, t, width, height, fps) {
  const frameIndex = Math.max(0, Math.round(t * (fps || 30)));
  return { canvas, t: Math.max(0, t), frameIndex, width, height };
}
async function decodeSnapshot(snap, token = null, enabled = null) {
  const en = enabled || { dynamsoft: !!(state.enabled.dynamsoft && state.sdk.dynamsoft.ready), scandit: !!(state.enabled.scandit && state.sdk.scandit.ready) };
  const skipped = () => ({ detections: [], decodeMs: 0, error: null, skipped: true });
  const result = {
    dynamsoft: skipped(), scandit: skipped(),
    enabled: { dynamsoft: !!en.dynamsoft, scandit: !!en.scandit },
    t: snap.t, frameIndex: snap.frameIndex, wallMs: 0, token,
  };
  const keys = [];
  const tasks = [];
  if (en.dynamsoft) {
    keys.push("dynamsoft");
    tasks.push(state.engines.dynamsoft.detect(snap.canvas));
  }
  if (en.scandit) {
    const ctx2 = snap.canvas.getContext("2d", { willReadFrequently: true });
    const imageData = ctx2.getImageData(0, 0, snap.width, snap.height);
    keys.push("scandit");
    tasks.push(state.engines.scandit.detect(snap.canvas, imageData));
  }
  const wallBegin = performance.now();
  if (tasks.length) {
    const settled = await Promise.allSettled(tasks);
    settled.forEach((r, i) => {
      result[keys[i]] = r.status === "fulfilled" ? r.value : { detections: [], decodeMs: 0, error: String(r.reason?.message || r.reason) };
    });
  }
  result.wallMs = performance.now() - wallBegin;
  return result;
}
function applyResult(snap, result) {
  const preview = { canvas: snap.canvas, t: snap.t, frameIndex: snap.frameIndex, width: snap.width, height: snap.height };
  state.previewSnapshot = preview;
  state.latestResults = {
    dynamsoft: result.dynamsoft, scandit: result.scandit,
    enabled: result.enabled || { dynamsoft: !result.dynamsoft?.skipped, scandit: !result.scandit?.skipped },
    t: snap.t, frameIndex: snap.frameIndex, wallMs: result.wallMs,
  };
  updateResultBars(state.gt);
  updateFrameBadgeOnly();
  drawBoth();
}
function updateFrameBadgeOnly() {
  const info = sourceDrawInfo();
  if (!info || info.kind !== "snapshot" || !state.latestResults) { setBadgesHidden(); return; }
  const en = state.latestResults.enabled;
  for (const side of ["dyn", "snd"]) {
    const key = side === "dyn" ? "dynamsoft" : "scandit";
    const badge = side === "dyn" ? DOM.dynBadge : DOM.sndBadge;
    if (en && en[key] === false) { badge.hidden = true; continue; }
    badge.hidden = false;
    badge.textContent = `ANALYZED @ ${fmtClock(info.t, true)} · ${Math.round(state.latestResults.wallMs || 0)} ms wall`;
  }
}

/* ------------------------------------------------------------------------- */
/* Result bars + session UI                                                   */
/* ------------------------------------------------------------------------- */
function renderDetectionList(side, result, hasGT, enabled = true, noResultText = "Detections will appear here after analysis.") {
  const list = $(`${side}-results`);
  if (!enabled) {
    list.innerHTML = `<div class="result-empty">${esc(noResultText || "Disabled — not run.")}</div>`;
    return;
  }
  if (!result) {
    list.innerHTML = `<div class="result-empty">${esc(noResultText || "Detections will appear here after analysis.")}</div>`;
    return;
  }
  if (result.pending) {
    list.innerHTML = `<div class="result-empty">Waiting for first native callback…</div>`;
    return;
  }
  if (result.skipped) {
    list.innerHTML = `<div class="result-empty">Not run in this snapshot.</div>`;
    return;
  }
  if (result.error) {
    list.innerHTML = `<div class="result-empty" style="color:#ff9d9d">${esc(result.error)}</div>`;
    return;
  }
  const dets = result.detections || [];
  if (!dets.length) {
    list.innerHTML = `<div class="result-empty">No barcodes detected in this frame.</div>`;
    return;
  }
  const html = dets.map((det) => {
    const cls = hasGT ? classifyDetection(state.gt, det) : null;
    const tag = hasGT
      ? `<span class="tag ${cls.cls}">${esc(cls.label)}</span>`
      : "";
    return `<div class="det-item"><span class="fmt">${esc(det.format || canonicalFormat(det.formatRaw))}</span><span class="txt">${esc(String(det.text ?? ""))}</span>${tag}</div>`;
  }).join("");
  list.innerHTML = html;
}
function updateResultBars(gt) {
  const res = state.latestResults;
  const hasGT = !!gt;
  for (const side of ["dyn", "snd"]) {
    const key = side === "dyn" ? "dynamsoft" : "scandit";
    const r = res ? res[key] : null;
    const resEnabled = res ? (res.enabled || { dynamsoft: !res.dynamsoft?.skipped, scandit: !res.scandit?.skipped }) : null;
    const activeHere = res ? !!resEnabled[key] : !!state.enabled[key];
    if (!activeHere) {
      $(`${side}-ms`).textContent = "off";
      $(`${side}-count`).textContent = "off";
      $(`${side}-frame-info`).textContent = res ? "Not run in this snapshot" : (!state.sdk[key].ready ? "Unavailable" : "Disabled for next run");
      renderDetectionList(side, null, hasGT, false, state.sdk[key].ready ? "Disabled — enable this SDK before running." : "SDK unavailable — see the banner above.");
      continue;
    }
    if (r && res) {
      $(`${side}-ms`).textContent = r.decodeMs == null ? "native" : fmtMs(r.decodeMs);
      $(`${side}-count`).textContent = `${r.detections?.length || 0} code${(r.detections?.length || 0) === 1 ? "" : "s"}`;
      const modeTag = res.nativeLive ? "native" : (state.mode === "image" ? "image" : (state.run.session?.sourceType === "live" ? "live" : "video"));
      $(`${side}-frame-info`).textContent = res.nativeLive
        ? (res.t && r.updateIndex ? `native · ${fmtClock(res.t, true)} · update #${r.updateIndex}` : (res.t ? `native · ${fmtClock(res.t, true)}` : "Native camera · waiting for callback…"))
        : `${modeTag} · ${fmtClock(res.t, true)} · frame ${res.frameIndex}`;
      renderDetectionList(side, r, hasGT, true, "");
    } else {
      $(`${side}-ms`).textContent = "— ms";
      $(`${side}-count`).textContent = "0 codes";
      $(`${side}-frame-info`).textContent = "No frame analyzed yet";
      renderDetectionList(side, null, hasGT, true, "Detections will appear here after analysis.");
    }
  }
  updateSessionFootStats();
}
function sessionQuickStats(session, key) {
  if (!session) return null;
  const frames = session.frames[key] || [];
  let totalEvents = 0;
  const unique = new Set();
  const targetIds = new Set();
  const distractorIds = new Set();
  let falseEvents = 0;
  for (const fr of frames) {
    const seenFrame = new Set();
    for (const det of fr.detections || []) {
      const k = normalizeText(det.text);
      if (!k || seenFrame.has(k)) continue;
      seenFrame.add(k);
      totalEvents++;
      unique.add(k);
      if (state.gt) {
        const b = matchGT(state.gt, det.text);
        if (!b) falseEvents++;
        else if (b.role === "target") targetIds.add(b.id);
        else distractorIds.add(b.id);
      }
    }
  }
  return { frames: frames.length, totalEvents, unique: unique.size, targetIds: targetIds.size, targetsTotal: state.gt?.targets?.length || 0, distractorIds: distractorIds.size, falseEvents };
}
function updateSessionFootStats() {
  const session = state.run.session || state.lastSession;
  for (const side of ["dyn", "snd"]) {
    const key = side === "dyn" ? "dynamsoft" : "scandit";
    const foot = $(`${side}-foot-unique`);
    const gtFoot = $(`${side}-foot-gt`);
    if (session && session.enabled && session.enabled[key] === false) {
      foot.textContent = "Not enabled for this session";
      gtFoot.hidden = true;
      continue;
    }
    const q = session ? sessionQuickStats(session, key) : null;
    if (!session && !state.enabled[key]) {
      foot.textContent = state.sdk[key].ready ? "Disabled for next run" : "Unavailable";
      gtFoot.hidden = true;
      continue;
    }
    const nativeSession = !!session?.nativeLive;
    const unit = nativeSession ? "update" : "sample";
    if (q && (q.frames > 0 || nativeSession)) {
      foot.textContent = `${q.frames} ${unit}${q.frames === 1 ? "" : "s"} · ${q.totalEvents} detection${q.totalEvents === 1 ? "" : "s"} · ${q.unique} unique`;
    } else {
      const r = state.latestResults?.[key];
      foot.textContent = r && !r.skipped && !r.pending
        ? `Current frame: ${r.detections?.length || 0} detection${(r.detections?.length || 0) === 1 ? "" : "s"}`
        : "Session: 0 detections · 0 unique";
    }
    if (state.gt && q && (q.frames > 0 || nativeSession)) {
      gtFoot.hidden = false;
      gtFoot.textContent = `GT targets ${q.targetIds} / ${q.targetsTotal}` + (state.gt.distractors.length ? ` · false ${q.falseEvents}` : "");
    } else {
      gtFoot.hidden = true;
    }
  }
}
function hideReportButtons() {
  $("btn-view-report").hidden = true;
  $("btn-generate-report").hidden = true;
  $("btn-generate-report").disabled = true;
}
function nativeUpdateSummary(session) {
  const parts = [];
  for (const key of ["dynamsoft", "scandit"]) {
    if (session.enabled && session.enabled[key] === false) continue;
    const upd = session.nativeUpdates?.[key] || 0;
    const det = session.detectionUpdates?.[key] || 0;
    parts.push(`${key === "dynamsoft" ? "Dynamsoft" : "Scandit"} ${upd} update${upd === 1 ? "" : "s"} (${det} with detections)`);
  }
  return parts.join(" · ") || "no callback updates yet";
}
function refreshSessionBar() {
  const bar = $("session-bar");
  const dotClass = bar.classList;
  dotClass.remove("running", "done", "error");
  const run = state.run;
  const session = run.session || state.lastSession;
  const title = $("session-title"), sub = $("session-sub");
  if (run.active && session) {
    bar.classList.add("running");
    const frames = Math.max(session.frames.dynamsoft.length, session.frames.scandit.length);
    const lastT = session.frames.dynamsoft.at(-1)?.t ?? session.frames.scandit.at(-1)?.t ?? session.startMediaT ?? 0;
    const enLabel = enabledLabel(session.enabled);
    if (session.sourceType === "live") {
      title.textContent = run.paused ? "Live run paused" : `Live run running · ${enLabel}`;
      sub.textContent = session.nativeLive
        ? `Native stream callbacks · ${nativeUpdateSummary(session)} · ${((performance.now() - session.startedPerf) / 1000).toFixed(1)} s elapsed · camera ${state.live.deviceLabel || "selected device"}`
        : `${frames} sample${frames === 1 ? "" : "s"} analyzed · ${((performance.now() - session.startedPerf) / 1000).toFixed(1)} s elapsed · camera ${state.live.deviceLabel || "selected device"}`;
    } else {
      title.textContent = run.paused ? "Analysis paused" : `Analyzing ${session.sourceName}…`;
      sub.textContent = `${enLabel} · ${frames} samples analyzed · media ${fmtClock(lastT, true)} / ${fmtClock(state.video.duration, false)} · playback ${$("video-speed").value}× · sample ${session.sampleIntervalMs} ms`;
    }
  } else if (enabledKeys().length === 0) {
    title.textContent = "Ready · no SDK enabled";
    sub.textContent = "Tick Dynamsoft and/or Scandit in the panel headers to run. Both checked = side-by-side comparison; one checked = that SDK only (faster on camera).";
  } else if (session && session.finished) {
    bar.classList.add("done");
    const frames = Math.max(session.frames.dynamsoft.length, session.frames.scandit.length);
    title.textContent = `Comparison finished — ${session.sourceName}`;
    const reportNote = state.gt ? (state.report ? "report generated" : "ready to generate report") : "no ground truth · visual only";
    const endNote = session.endReason === "single-frame" ? "single frame" : (session.endReason === "stopped" ? "stopped early" : session.endReason === "ended" ? "played to end" : "finished");
    sub.textContent = session.nativeLive
      ? `${enabledLabel(session.enabled)} · native stream callbacks · ${nativeUpdateSummary(session)} · ${endNote} · ${reportNote}`
      : `${enabledLabel(session.enabled)} · ${frames} sample${frames === 1 ? "" : "s"} analyzed · ${endNote} · ${reportNote}`;
  } else {
    const hints = {
      image: "Choose an image file (or drop one here). With ground truth loaded, a report is generated after analysis.",
      video: "Pick a local sample video (its adjacent GT auto-loads), or load your own video. Run comparison analyzes while playing.",
      live: "Choose a camera or virtual camera and click Start live comparison. Uncheck one SDK in the panel headers to avoid running both at once.",
    };
    const keys = enabledKeys();
    let hintText = hints[state.mode] || "";
    if (!keys.length) hintText = "No SDK enabled — tick Dynamsoft and/or Scandit in the panel headers to run. " + hintText;
    else if (keys.length === 1) hintText = `Only ${keys[0] === "dynamsoft" ? "Dynamsoft" : "Scandit"} will run (other SDK unchecked). ` + hintText;
    title.textContent = keys.length ? `Ready · ${enabledLabel({ dynamsoft: keys.includes("dynamsoft"), scandit: keys.includes("scandit") })}` : "Ready · no SDK enabled";
    sub.textContent = hintText;
  }
  const hint = $("session-gt-hint");
  const reportSess = state.report?.sessionId === session?.id;
  if (state.gt) {
    hint.classList.add("ok");
    hint.textContent = state.report
      ? `Report ready · ${state.report.stem}.html (download available)`
      : `${state.gt.targets.length} GT targets loaded · report ${run.active ? "will generate when the run finishes" : "auto-generates after a completed comparison"}.`;
  } else {
    hint.classList.remove("ok");
    hint.textContent = "No ground truth — visual comparison only; no report is generated.";
  }
  const hasGt = !!state.gt;
  const hasFrames = sessionHasData(session);
  const genBtn = $("btn-generate-report");
  genBtn.hidden = !hasGt;
  genBtn.disabled = !hasGt || !hasFrames || run.active;
  genBtn.textContent = reportSess ? "Regenerate report" : "Generate report";
  const viewBtn = $("btn-view-report");
  viewBtn.hidden = !(state.report && reportSess);
  viewBtn.disabled = !hasGt;
}
function updateLiveRunningStats() {
  // Kept light enough to call from the run loop; full refresh keeps buttons/tabs in sync.
  refreshSessionBar();
  refreshControls();
}

/* ------------------------------------------------------------------------- */
/* Controls state                                                             */
/* ------------------------------------------------------------------------- */
function refreshControls() {
  const active = state.run.active;
  const ready = enabledReady();
  // tabs blocked while active (prevent accidental source switch / data loss)
  document.querySelectorAll(".mode-tab").forEach((t) => { t.disabled = active; });
  // source inputs
  $("btn-choose-image").disabled = active;
  $("btn-choose-video").disabled = active;
  const runKind = active ? (state.run.session?.sourceType === "live" ? "live" : "video") : null;
  const liveActive = runKind === "live";
  const videoActive = runKind === "video";
  $("btn-run-live").disabled = active || !ready || state.cameraStarting;
  $("btn-run-live").hidden = liveActive;
  $("btn-stop-live").disabled = !liveActive;
  $("btn-stop-live").hidden = !liveActive;
  $("camera-select").disabled = active;
  $("btn-refresh-cameras").disabled = active;
  // image
  $("btn-analyze-image").disabled = !(state.mode === "image" && state.image && ready && !active);
  // video
  const hasVideo = state.mode === "video" && state.video.loaded;
  $("btn-run-video").disabled = !(hasVideo && ready && !active);
  $("btn-run-video").hidden = videoActive;
  $("btn-pause-video").disabled = !videoActive;
  $("btn-pause-video").hidden = false;
  $("btn-pause-video").textContent = state.run.paused ? "Resume" : "Pause";
  $("btn-stop-video").disabled = !videoActive;
  $("btn-stop-video").hidden = false;
  $("btn-analyze-frame").disabled = !(hasVideo && ready && !active);
  $("btn-analyze-frame").hidden = false;
  $("btn-prev-frame").disabled = !(hasVideo && !active);
  $("btn-next-frame").disabled = !(hasVideo && !active);
  $("video-seek").disabled = !(hasVideo && !active);
  $("video-speed").disabled = !(hasVideo && !active);
  $("sample-interval-video").disabled = videoActive || liveActive || !hasVideo;
  $("dbr-template").disabled = active || !state.sdk.dynamsoft.ready;
  updateSdkToggles();
  updatePanelEnabledState();
  const gen = $("btn-generate-report");
  gen.hidden = !state.gt;
  const sess = state.run.session || state.lastSession;
  const hasFrames = sessionHasData(sess);
  gen.disabled = !state.gt || !hasFrames || active;
  gen.textContent = state.report && state.report.sessionId === sess?.id ? "Regenerate report" : "Generate report";
  const v = $("btn-view-report");
  v.hidden = !(state.report && state.report.sessionId === sess?.id);
}
function updateVideoClock() {
  const v = DOM.sourceVideo;
  if (!state.video.loaded) return;
  const cur = Number.isFinite(v.currentTime) ? v.currentTime : 0;
  if (!state.seekDragging) $("video-seek").value = String(cur);
  $("video-time").textContent = `${fmtClock(cur)} / ${fmtClock(state.video.duration, true)}`;
}

/* ------------------------------------------------------------------------- */
/* Session + report                                                           */
/* ------------------------------------------------------------------------- */
function startSession(sourceType, sourceName, sourceInfo, sampleIntervalMs, extra = {}) {
  const token = state.run.token + 1;
  const session = {
    id: `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    sourceType, sourceName, sourceInfo,
    startedAt: Date.now(), startedPerf: performance.now(),
    startMediaT: 0, endMediaT: 0, endReason: null, finished: false,
    sampleIntervalMs,
    nativeLive: false, updateCount: 0,
    nativeUpdates: { dynamsoft: 0, scandit: 0 }, detectionUpdates: { dynamsoft: 0, scandit: 0 },
    dbrTemplate: state.sdk.dynamsoft.template || state.config.dbrTemplate || DEFAULT_DBR_TEMPLATE,
    enabled: enabledKeys().reduce((acc, k) => { acc[k] = true; return acc; }, { dynamsoft: false, scandit: false }),
    frames: { dynamsoft: [], scandit: [] },
    gtName: state.gt?.sourceName || null,
    pausedAccumMs: 0,
    ...extra,
  };
  state.run = { active: true, paused: false, token, wake: null, finishing: false, session, kind: sourceType };
  state.lastSession = null;
  state.previewSnapshot = null;
  state.latestResults = null;
  state.report = null;
  closeReportDialog();
  hideReportButtons();
  updateLiveRunningStats();
  return session;
}
function recordSessionFrame(session, snap, result) {
  for (const key of ["dynamsoft", "scandit"]) {
    if (session.enabled && session.enabled[key] === false) continue;
    const r = result[key] || { detections: [], decodeMs: 0, error: "missing result" };
    session.frames[key].push({
      t: +snap.t.toFixed(3), frameIndex: snap.frameIndex, decodeMs: round2(r.decodeMs),
      error: r.error || null, detections: r.detections || [],
    });
  }
  if (snap.t > session.endMediaT) session.endMediaT = snap.t;
}
function stopAllMediaForFinish() {
  stopVideoPlayback();
  if (state.mode === "live") stopLiveStream();
}
function sessionHasData(session) {
  return !!session && (!!session.nativeLive || (session.frames.dynamsoft.length + session.frames.scandit.length) > 0);
}
async function finishRun(reason, { endMediaT = null } = {}) {
  if (!state.run.active || state.run.finishing) return;
  state.run.finishing = true;
  const session = state.run.session;
  const token = state.run.token;
  state.run.active = false;
  if (state.run.wake) { try { state.run.wake(); } catch { /* noop */ } }
  state.run.finishing = false;
  session.finished = true;
  session.endReason = reason;
  if (endMediaT != null) session.endMediaT = endMediaT;
  else if (reason === "ended" && state.video.loaded) session.endMediaT = state.video.duration;
  else if (session.nativeLive) session.endMediaT = Math.max(session.endMediaT || 0, (performance.now() - session.startedPerf) / 1000);
  if (reason === "single-frame" && endMediaT == null) session.endMediaT = session.startMediaT;
  session.endMediaT = Number.isFinite(session.endMediaT) ? +session.endMediaT.toFixed(3) : 0;
  if (session.nativeLive) await closeNativeLive({ freeze: true, session });
  else stopAllMediaForFinish();
  state.lastSession = session;
  state.run.session = session;
  state.run.kind = null;
  state.run.paused = false;
  refreshControls();
  refreshSessionBar();
  updateSessionFootStats();
  if (state.gt) {
    const autoOpen = reason === "ended" || reason === "image" || reason === "stopped";
    try {
      await generateReport({ auto: true, autoOpen });
    } catch (err) {
      console.error("[report]", err);
      toast(`Comparison finished, but report generation failed: ${err.message || err}`, "error", 6000);
    }
  }
}
async function generateReport({ auto = false, autoOpen = true } = {}) {
  if (!state.gt) { toast("Import ground truth first — reports are only generated with ground truth.", "warn"); return null; }
  const session = state.run.session || state.lastSession;
  if (!sessionHasData(session)) {
    toast("No analyzed frames yet — run a comparison first.", "warn");
    return null;
  }
  const data = buildReportData({
    gt: state.gt, session,
    source: { ...session.sourceInfo, fps: session.sourceInfo.fps || (state.video.loaded ? state.video.fps : 30) },
    sdkInfo: {
      dynamsoft: { version: state.sdk.dynamsoft.version, template: session.dbrTemplate || state.sdk.dynamsoft.template },
      scandit: { version: state.sdk.scandit.version },
    },
    sampleIntervalMs: session.sampleIntervalMs,
    runtime: { userAgent: navigator.userAgent, hardwareConcurrency: navigator.hardwareConcurrency || null },
  });
  const html = buildReportHtml(data);
  const stem = reportStem(data);
  if (state.report?.htmlUrl) { try { URL.revokeObjectURL(state.report.htmlUrl); } catch { /* noop */ } }
  const htmlUrl = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
  state.report = { data, html, saved: null, htmlUrl, stem, sessionId: session.id };
  showReportInDialog({ open: autoOpen });
  refreshControls();
  refreshSessionBar();
  if (!autoOpen) {
    toast("Report generated. Use “View report” to open, download HTML/JSON, or open it in a new tab.", "ok", 4200);
  }
  return data;
}
function showReportInDialog({ open = false } = {}) {
  const rep = state.report;
  if (!rep) return;
  $("report-frame").srcdoc = rep.html;
  $("report-sub").textContent = `${rep.data.source.name} · ${rep.data.groundTruth.targets} GT targets · generated ${new Date(rep.data.generatedAt).toLocaleTimeString()} · use Download HTML / JSON or open in a new tab`;
  const link = $("report-open-link");
  if (rep.htmlUrl) { link.href = rep.htmlUrl; link.hidden = false; } else { link.hidden = true; link.removeAttribute("href"); }
  if (open) {
    const dlg = $("report-dialog");
    if (!dlg.open) { try { dlg.showModal(); } catch { dlg.setAttribute("open", ""); } }
  }
}
function closeReportDialog() {
  const dlg = $("report-dialog");
  if (dlg?.open) { try { dlg.close(); } catch { dlg.removeAttribute("open"); } }
}
function wireReportButtons() {
  $("btn-view-report").addEventListener("click", () => { if (state.report) showReportInDialog({ open: true }); });
  $("btn-generate-report").addEventListener("click", () => {
    generateReport({ auto: false, autoOpen: true }).catch((err) => toast(`Report failed: ${err.message || err}`, "error", 5200));
  });
  $("report-close").addEventListener("click", closeReportDialog);
  $("report-download-html").addEventListener("click", () => {
    if (!state.report) return;
    downloadText(`${state.report.stem}.html`, state.report.html, "text/html;charset=utf-8");
  });
  $("report-download-json").addEventListener("click", () => {
    if (!state.report) return;
    downloadText(`${state.report.stem}.json`, JSON.stringify(state.report.data, null, 2), "application/json;charset=utf-8");
  });
  $("report-dialog").addEventListener("click", (e) => { if (e.target === $("report-dialog")) closeReportDialog(); });
}

/* ------------------------------------------------------------------------- */
/* Image / manual frame analysis                                              */
/* ------------------------------------------------------------------------- */
async function analyzeImage() {
  if (state.mode !== "image" || !state.image || !enabledReady() || state.run.active) {
    if (!enabledReady()) toast("Enable at least one initialized SDK (Dynamsoft or Scandit) before analysis.", "warn");
    return;
  }
  stopVideoPlayback();
  captureImageThenAnalyze().catch((err) => { console.error(err); toast(`Image analysis failed: ${err.message || err}`, "error", 5200); });
}
async function captureImageThenAnalyze() {
  const img = DOM.sourceImage;
  const w = state.image.width, h = state.image.height;
  const snapCanvas = captureSnapshotFrom(img, w, h);
  const snap = makeSnapshotInfo(snapCanvas, 0, w, h, 30);
  const session = startSession("image", state.image.name, {
    name: state.image.name, width: w, height: h, fps: 30, durationS: null,
  }, state.defaultIntervalMs);
  updateLiveRunningStats();
  // Show the frozen snapshot immediately
  state.previewSnapshot = { canvas: snapCanvas, t: 0, frameIndex: 0, width: w, height: h };
  drawBoth();
  const result = await decodeSnapshot(snap, session, session.enabled);
  if (state.run.session?.id !== session.id) return;
  applyResult(snap, result);
  recordSessionFrame(session, snap, result);
  updateLiveRunningStats();
  await finishRun("image", { endMediaT: 0 });
}
async function analyzeCurrentVideoFrame() {
  if (state.mode !== "video" || !state.video.loaded || !enabledReady() || state.run.active) {
    if (!enabledReady()) toast("Enable at least one initialized SDK (Dynamsoft or Scandit) before analysis.", "warn");
    return;
  }
  const v = DOM.sourceVideo;
  stopVideoPlayback();
  await sleepRaw(30);
  const w = v.videoWidth, h = v.videoHeight, t = v.currentTime;
  const snapCanvas = captureSnapshotFrom(v, w, h);
  const snap = makeSnapshotInfo(snapCanvas, t, w, h, state.gt?.video?.fps || 30);
  const session = startSession("video", `${state.video.name} @ ${fmtClock(t)}`, {
    name: state.video.name, width: w, height: h, fps: state.gt?.video?.fps || 30, durationS: state.video.duration,
  }, state.defaultIntervalMs);
  session.startMediaT = +t.toFixed(3);
  session.endMediaT = +t.toFixed(3);
  updateLiveRunningStats();
  state.previewSnapshot = { canvas: snapCanvas, t, frameIndex: snap.frameIndex, width: w, height: h };
  drawBoth();
  try {
    const result = await decodeSnapshot(snap, session, session.enabled);
    if (state.run.session?.id !== session.id) return;
    applyResult(snap, result);
    recordSessionFrame(session, snap, result);
    updateLiveRunningStats();
    await finishRun("single-frame", { endMediaT: t });
  } catch (err) {
    await finishRun("single-frame", { endMediaT: t });
    throw err;
  }
}

/* ------------------------------------------------------------------------- */
/* Video run loop                                                             */
/* ------------------------------------------------------------------------- */
async function waitForVideoSeek(v, target, timeoutMs = 2500) {
  if (Math.abs((v.currentTime || 0) - target) < 0.0005) return;
  await new Promise((resolve) => {
    let done = false;
    const finish = () => { if (done) return; done = true; v.removeEventListener("seeked", finish); clearTimeout(timer); resolve(); };
    const timer = setTimeout(finish, timeoutMs);
    v.addEventListener("seeked", finish);
    try { v.currentTime = target; } catch { finish(); }
  });
}
async function runVideoComparison() {
  if (!state.video.loaded || !enabledReady() || state.run.active) {
    if (!state.video.loaded) toast("Load a video first.", "warn");
    else if (!enabledReady()) toast("Enable at least one initialized SDK (Dynamsoft or Scandit) before running.", "warn");
    return;
  }
  const v = DOM.sourceVideo;
  const interval = Number($("sample-interval-video").value) || state.defaultIntervalMs;
  const speed = Number($("video-speed").value) || 1;
  stopVideoPlayback();
  try { v.playbackRate = speed; } catch { /* noop */ }
  await waitForVideoSeek(v, 0);
  const fps = state.gt?.video?.fps || 30;
  const session = startSession("video", state.video.name, {
    name: state.video.name, width: v.videoWidth, height: v.videoHeight, fps, durationS: state.video.duration,
  }, interval);
  session.startMediaT = 0;
  const token = session.id;
  state.previewSnapshot = null;
  state.latestResults = null;
  setBadgesHidden();
  drawBoth();
  try { await v.play(); } catch (err) {
    toast(`Playback could not start: ${err.message || err}`, "error");
    await finishRun("stopped", { endMediaT: 0 });
    return;
  }
  loopVideo(token, interval, fps).catch(async (err) => {
    console.error("[video loop]", err);
    toast(`Video analysis error: ${err.message || err}`, "error", 5200);
    if (state.run.session?.id === token) await finishRun("stopped", { endMediaT: v.currentTime });
  });
}
async function interruptibleWait(ms, token, stopWhen = null) {
  const end = performance.now() + Math.max(0, ms);
  while (performance.now() < end) {
    if (!(state.run.active && state.run.session?.id === token)) return;
    if (stopWhen && stopWhen()) return;
    await sleepRaw(40);
  }
}
async function waitWhilePaused(token) {
  while (state.run.active && state.run.session?.id === token && state.run.paused) {
    await new Promise((resolve) => {
      let resolved = false;
      const done = () => { if (resolved) return; resolved = true; state.run.wake = null; clearTimeout(t); resolve(); };
      state.run.wake = done;
      const t = setTimeout(done, 150);
    });
  }
}
async function loopVideo(token, interval, fps) {
  const v = DOM.sourceVideo;
  let lastCaptureAt = 0;
  while (state.run.active && state.run.session?.id === token) {
    if (state.run.paused) {
      await waitWhilePaused(token);
      if (!(state.run.active && state.run.session?.id === token)) break;
      lastCaptureAt = 0;
    }
    if (v.ended || (state.video.duration && v.currentTime >= state.video.duration - 0.015)) break;
    if (v.readyState < 2) { await interruptibleWait(60, token); continue; }
    // pace snapshots
    if (lastCaptureAt) {
      const remaining = interval - (performance.now() - lastCaptureAt);
      if (remaining > 0) await interruptibleWait(remaining, token, () => v.ended);
      if (!(state.run.active && state.run.session?.id === token)) break;
      if (v.ended) break;
    }
    if (state.run.paused) continue;
    const w = v.videoWidth, h = v.videoHeight;
    if (!w || !h) { await interruptibleWait(50, token); continue; }
    const t = Number.isFinite(v.currentTime) ? v.currentTime : 0;
    const snapCanvas = captureSnapshotFrom(v, w, h);
    const snap = makeSnapshotInfo(snapCanvas, t, w, h, fps);
    lastCaptureAt = performance.now();
    const result = await decodeSnapshot(snap, token, state.run.session.enabled);
    if (!(state.run.active && state.run.session?.id === token)) break;
    const session = state.run.session;
    applyResult(snap, result);
    recordSessionFrame(session, snap, result);
    updateLiveRunningStats();
    if (v.ended) break;
  }
  if (state.run.active && state.run.session?.id === token) {
    await finishRun("ended", { endMediaT: DOM.sourceVideo.duration || state.run.session.endMediaT });
  }
}
function togglePauseVideo() {
  if (!state.run.active || state.run.session?.sourceType === "live") return;
  state.run.paused = !state.run.paused;
  if (state.run.paused) {
    stopVideoPlayback();
  } else {
    const v = DOM.sourceVideo;
    if (!v.ended) v.play().catch(() => {});
  }
  if (state.run.wake) { try { state.run.wake(); } catch { /* noop */ } }
  refreshControls();
  refreshSessionBar();
}
async function stopVideoRun() {
  if (!state.run.active) return;
  if (state.run.session?.sourceType === "live") return;
  await finishRun("stopped", { endMediaT: DOM.sourceVideo.currentTime });
}
function stepVideoFrame(deltaFrames) {
  if (!state.video.loaded || state.run.active) return;
  stopVideoPlayback();
  const v = DOM.sourceVideo;
  const fps = state.gt?.video?.fps || 30;
  const t = Math.max(0, Math.min(state.video.duration || 0, (Number.isFinite(v.currentTime) ? v.currentTime : 0) + deltaFrames / fps));
  // seek; seeked handler clears preview and draws raw frame with GT boxes
  state.seekDragging = true;
  v.currentTime = t;
  state.seekDragging = false;
  updateVideoClock();
}

/* ---- Native Live / Camera mode: SDK camera pipelines + callbacks ------------- */
function nativePendingResult() {
  return { detections: [], decodeMs: null, error: null, skipped: false, pending: true, native: true };
}
function nativeSkippedResult() {
  return { detections: [], decodeMs: null, error: null, skipped: true, native: true };
}
function scheduleNativeUiRefresh() {
  if (state.live.nativeUiScheduled) return;
  state.live.nativeUiScheduled = true;
  requestAnimationFrame(() => {
    state.live.nativeUiScheduled = false;
    updateResultBars(state.gt);
    refreshSessionBar();
  });
}
/** Freeze the last native preview frame so the side-by-side view keeps a final still. */
function freezeNativePreview(live, session) {
  const el = live?.previewEl;
  if (!el || !el.videoWidth || !session) return;
  try {
    const w = el.videoWidth, h = el.videoHeight;
    const c = DOM.snapshot;
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    DOM.snapshotCtx.setTransform(1, 0, 0, 1, 0, 0);
    DOM.snapshotCtx.drawImage(el, 0, 0, w, h);
    const tt = Number.isFinite(session.endMediaT) ? Math.max(0, session.endMediaT) : Math.max(0, (performance.now() - session.startedPerf) / 1000);
    state.previewSnapshot = { canvas: c, t: tt, frameIndex: Math.round(tt * 30), width: w, height: h };
    if (state.latestResults) state.latestResults.nativeLive = true;
    state._lastDrawKey = null;
  } catch (err) {
    console.warn("[native live freeze]", err);
  }
}
async function closeNativeLive({ freeze = false, session = null } = {}) {
  const live = state.live.native;
  if (!live) {
    state.live.nativeActive = false;
    state.live.previewEl = null;
    return;
  }
  const task = (async () => {
    if (live.elapsedTimer) { clearInterval(live.elapsedTimer); live.elapsedTimer = null; }
    if (freeze) freezeNativePreview(live, session || state.run.session);
    state.live.nativeActive = false;
    state.live.native = null;
    state.live.previewEl = null;
    state.live.previewWidth = 0;
    state.live.previewHeight = 0;
    // Stop our own preview stream (Scandit-only) synchronously before any awaits so a
    // subsequent live start cannot race with this close. DCE owns/closes its own stream.
    stopLiveStream();
    if (live.dyn) {
      try { await live.dyn.stop(); } catch (err) { console.warn("[DCE close]", err); }
    }
    if (live.sndCamera) {
      try { await state.engines.scandit.stopLiveCapture(); } catch (err) { console.warn("[Scandit live close]", err); }
    }
  })();
  state.live.closing = task;
  try { await task; } finally { if (state.live.closing === task) state.live.closing = null; }
}
function cleanNativePoints(points, sx = 1, sy = 1) {
  if (!points || points.length < 3) return null;
  const out = [];
  for (const p of points) {
    const x = Number(p?.x) * sx, y = Number(p?.y) * sy;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    out.push({ x, y });
  }
  return out;
}
function sortNativeDetections(list) {
  return list.slice().sort((a, b) => {
    const ay = a.points?.[0]?.y ?? 0, by = b.points?.[0]?.y ?? 0;
    if (Math.abs(ay - by) > 12) return ay - by;
    return (a.points?.[0]?.x ?? 0) - (b.points?.[0]?.x ?? 0);
  });
}
function convertDceResult(result) {
  const crit = window.Dynamsoft?.Core?.EnumCapturedResultItemType?.CRIT_BARCODE;
  const live = state.live.native;
  const sx = live?.dyn?.width ? live.previewWidth / live.dyn.width : 1;
  const sy = live?.dyn?.height ? live.previewHeight / live.dyn.height : 1;
  // Shapes:
  //  - CapturedResult (onCapturedResultReceived): { items, decodedBarcodesResult?, errorCode... }
  //  - DecodedBarcodesResult: { barcodeResultItems, ... }
  const rawItems = result?.decodedBarcodesResult?.barcodeResultItems
    || result?.barcodeResultItems
    || result?.items
    || [];
  const map = new Map();
  for (const item of rawItems) {
    if (crit !== undefined && item.type !== undefined && item.type !== crit) continue;
    const text = String(item.text ?? "").trim();
    if (!text) continue;
    const raw = String(item.formatString || "");
    const key = `${text}|${raw}`;
    if (map.has(key)) continue;
    map.set(key, {
      text, formatRaw: raw, format: canonicalFormat(raw),
      confidence: typeof item.confidence === "number" ? item.confidence : null,
      points: cleanNativePoints(item.location?.points, sx, sy),
    });
  }
  return sortNativeDetections(Array.from(map.values()));
}
function convertScanditSession(sess) {
  const live = state.live.native;
  const sx = live?.snd?.width ? live.previewWidth / live.snd.width : 1;
  const sy = live?.snd?.height ? live.previewHeight / live.snd.height : 1;
  let tracked = [];
  if (sess?.trackedBarcodes) tracked = Object.values(sess.trackedBarcodes || {});
  if (!tracked.length) tracked = [...(sess?.addedTrackedBarcodes || []), ...(sess?.updatedTrackedBarcodes || [])];
  const map = new Map();
  for (const tb of tracked) {
    const bc = tb.barcode || tb;
    const text = String(bc?.data ?? bc?.text ?? "").trim();
    if (!text) continue;
    let raw = "";
    try { raw = scanditFormatName(bc); } catch { raw = ""; }
    const key = `${text}|${raw}`;
    if (map.has(key)) continue;
    const loc = tb.location || bc?.location;
    const pts = loc?.topLeft ? [loc.topLeft, loc.topRight, loc.bottomRight, loc.bottomLeft] : null;
    map.set(key, {
      text, formatRaw: raw, format: canonicalFormat(raw), confidence: null,
      points: cleanNativePoints(pts, sx, sy),
    });
  }
  return sortNativeDetections(Array.from(map.values()));
}
function updateNativeResult(decoderKey, session, detections) {
  if (!state.run.active || !session || state.run.session?.id !== session.id || !state.live.nativeActive) return;
  const latest = state.latestResults;
  if (!latest) return;
  const clean = (detections || []).filter((d) => String(d.text ?? "").trim());
  const now = Math.max(0, (performance.now() - session.startedPerf) / 1000);
  if (!session.nativeUpdates) session.nativeUpdates = { dynamsoft: 0, scandit: 0 };
  session.nativeUpdates[decoderKey] = (session.nativeUpdates[decoderKey] || 0) + 1;
  const updateIndex = session.nativeUpdates[decoderKey];
  latest[decoderKey] = {
    detections: clean, decodeMs: null, error: null, skipped: false, pending: false, native: true, updateIndex,
  };
  latest.t = now;
  latest.frameIndex = updateIndex;
  latest.nativeLive = true;
  // One callback update == one recorded frame record (including empty/zero-detection
  // callbacks) so framesProcessed and avgDetectionsPerFrame stay honest.
  const frameIndex = Math.round(now * 30);
  session.frames[decoderKey].push({ t: +now.toFixed(3), frameIndex, decodeMs: null, error: null, detections: clean });
  if (clean.length) session.detectionUpdates[decoderKey] = (session.detectionUpdates[decoderKey] || 0) + 1;
  session.endMediaT = Math.max(session.endMediaT || 0, now);
  session.updateCount = (session.updateCount || 0) + 1;
  scheduleNativeUiRefresh();
}
function handleDceNativeResult(sessionId, result) {
  const session = state.run.session;
  if (!session || session.id !== sessionId) return;
  updateNativeResult("dynamsoft", session, convertDceResult(result));
}
function handleDceNativeError(sessionId, err) {
  const session = state.run.session;
  if (!session || session.id !== sessionId) return;
  const code = Number(err?.errorCode ?? err?.code ?? 0);
  const msg = String(err?.errorString || err?.message || err || "");
  // SpeedFirst timeout is a normal empty frame, not an error.
  if (code === -10026 || /time\s*out|timed?\s*out|operation timeout|timeout/i.test(msg)) return;
  if (!state.live.native) return;
  if (!state.live.native.dceErrorLogged) {
    state.live.native.dceErrorLogged = true;
    console.warn("[DCE live capture]", code, msg);
  }
}
function handleSndNativeSession(sessionId, sess) {
  const session = state.run.session;
  if (!session || session.id !== sessionId) return;
  updateNativeResult("scandit", session, convertScanditSession(sess));
}

/**
 * Resolve the "Default camera" dropdown option to a concrete browser deviceId.
 * Opening a default getUserMedia stream first tells us exactly which physical/virtual
 * camera Chrome picks for the default; we then pass that explicit deviceId to BOTH
 * native SDK pipelines so they agree on one camera (instead of Scandit's
 * Camera.pickBestGuess() possibly choosing another / failing to map when the
 * device is already held by Dynamsoft's CameraEnhancer).
 */
async function resolveDefaultCameraDeviceId() {
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { width: { ideal: 1920 }, height: { ideal: 1080 } } });
  } catch (err) {
    // Retry with plain constraints if the ideal resolution was rejected.
    if (err && (err.name === "OverconstrainedError" || err.name === "TypeError")) {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: true });
    } else throw err;
  }
  let id = "";
  try {
    const track = stream.getVideoTracks()[0];
    id = String(track?.getSettings?.().deviceId || "");
  } finally {
    for (const t of stream.getTracks()) { try { t.stop(); } catch { /* noop */ } }
  }
  if (!id) {
    try {
      const devs = await navigator.mediaDevices.enumerateDevices();
      id = devs.find((d) => d.kind === "videoinput" && d.deviceId)?.deviceId || "";
    } catch { /* noop */ }
  }
  // Give the browser a moment to release the probe stream before DCE/Scandit opens the camera.
  await sleepRaw(120);
  return id;
}
async function startLiveComparison() {
  if (state.run.active || state.cameraStarting || !enabledReady()) {
    if (!enabledReady()) toast("Enable at least one initialized SDK (Dynamsoft or Scandit) before starting live comparison.", "warn");
    return;
  }
  if (state.live.closing) { try { await state.live.closing; } catch { /* noop */ } }
  const keys = enabledKeys();
  const useDyn = keys.includes("dynamsoft");
  const useSnd = keys.includes("scandit");
  state.cameraStarting = true;
  refreshControls();
  const select = $("camera-select");
  let deviceId = select.value || "";
  const preselectedLabel = select.selectedOptions?.[0]?.textContent || "";
  const live = { dyn: null, snd: null, sndCamera: null, previewEl: null, previewWidth: 0, previewHeight: 0, deviceLabel: "", ownPreview: false, elapsedTimer: null };
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("getUserMedia is not available. Open the app via http://127.0.0.1 or localhost.");
    state.live.native = live;
    if (!deviceId) {
      deviceId = await resolveDefaultCameraDeviceId();
      if (!deviceId) throw new Error("Could not resolve the default camera device. Pick a specific camera from the dropdown.");
    }

    // 1) Dynamsoft native pipeline: CameraView + CameraEnhancer (own camera stream, DCE video for preview).
    if (useDyn) {
      const dyn = await state.engines.dynamsoft.openLiveCamera({
        device: { deviceId, label: preselectedLabel }, template: state.sdk.dynamsoft.template,
      });
      live.dyn = dyn;
      live.previewEl = dyn.videoEl;
    }

    // 2) Scandit native camera: its own Camera frame source (opens the camera itself).
    if (useSnd) {
      live.sndCamera = await state.engines.scandit.prepareLiveCamera({ deviceId });
    }

    // 3) Preview stream if Dynamsoft is not enabled (Scandit-only): our getUserMedia feed is display-only.
    if (!live.previewEl) {
      const constraints = {
        audio: false,
        video: deviceId
          ? { deviceId: { exact: deviceId }, width: { ideal: 1920 }, height: { ideal: 1080 } }
          : { width: { ideal: 1920 }, height: { ideal: 1080 } },
      };
      let stream;
      try { stream = await navigator.mediaDevices.getUserMedia(constraints); }
      catch (err) {
        if (deviceId && err && (err.name === "OverconstrainedError" || err.name === "NotFoundError")) {
          toast("Selected camera unavailable — trying the default camera.", "warn", 3200);
          stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { width: { ideal: 1920 }, height: { ideal: 1080 } } });
        } else throw err;
      }
      state.live.stream = stream;
      DOM.liveVideo.srcObject = stream;
      await DOM.liveVideo.play().catch(() => {});
      const t0 = performance.now();
      while ((DOM.liveVideo.readyState < 2 || !DOM.liveVideo.videoWidth) && performance.now() - t0 < 4000) await sleepRaw(50);
      if (!DOM.liveVideo.videoWidth) throw new Error("Camera stream did not produce frames.");
      live.previewEl = DOM.liveVideo;
      live.ownPreview = true;
    } else {
      const t0 = performance.now();
      while (live.previewEl && !live.previewEl.videoWidth && performance.now() - t0 < 3000) await sleepRaw(40);
    }
    if (!live.previewEl || !live.previewEl.videoWidth) throw new Error("Camera stream did not produce frames.");
    live.previewWidth = live.previewEl.videoWidth;
    live.previewHeight = live.previewEl.videoHeight;
    const previewTrack = live.ownPreview
      ? state.live.stream?.getVideoTracks?.()[0]
      : (live.previewEl?.srcObject?.getVideoTracks?.()[0] || live.sndCamera?.label || null);
    live.deviceLabel = previewTrack?.label || live.sndCamera?.label || preselectedLabel || "camera";
    state.live.previewEl = live.previewEl;
    state.live.previewWidth = live.previewWidth;
    state.live.previewHeight = live.previewHeight;
    state.live.deviceLabel = live.deviceLabel;
    state.live.deviceId = deviceId;

    // Create the session before starting callbacks so every update is recorded.
    const session = startSession("live", `Live · ${live.deviceLabel}`, {
      name: `Live · ${live.deviceLabel}`, width: live.previewWidth, height: live.previewHeight, fps: 30, durationS: null,
    }, null, { nativeLive: true });
    session.startedPerf = performance.now();
    live.sessionId = session.id;
    state.live.nativeActive = true;
    state.live.active = true;
    state.previewSnapshot = null;
    state.latestResults = {
      dynamsoft: useDyn ? nativePendingResult() : nativeSkippedResult(),
      scandit: useSnd ? nativePendingResult() : nativeSkippedResult(),
      enabled: { ...session.enabled }, t: 0, frameIndex: 0, wallMs: 0, nativeLive: true,
    };
    prepareCanvasSize(live.previewWidth, live.previewHeight);
    state._lastDrawKey = null;
    state.run.session = session;

    // 4) Start native decoders; results arrive asynchronously via callbacks.
    if (live.dyn) {
      await live.dyn.start(
        (result) => handleDceNativeResult(session.id, result),
        (err) => handleDceNativeError(session.id, err),
      );
    }
    if (live.sndCamera) {
      await state.engines.scandit.startLiveCapture({
        camera: live.sndCamera,
        onCameraReady: (dims) => { live.snd = { width: dims.width || live.previewWidth, height: dims.height || live.previewHeight }; },
        onUpdate: (sess) => handleSndNativeSession(session.id, sess),
      });
    }
    state.cameraStarting = false;
    live.elapsedTimer = setInterval(() => {
      if (state.run.active && state.run.session?.nativeLive) refreshSessionBar();
      else if (live.elapsedTimer) { clearInterval(live.elapsedTimer); live.elapsedTimer = null; }
    }, 250);
    const engineBits = [useDyn ? "Dynamsoft CameraEnhancer + callback" : null, useSnd ? "Scandit Camera + BarcodeBatch callback" : null].filter(Boolean).join(" · ");
    $("live-hint").innerHTML = `<b>Native stream callbacks:</b> ${esc(live.deviceLabel)} · ${live.previewWidth}×${live.previewHeight} · ${esc(enabledLabel(session.enabled))} · ${esc(engineBits)}. Click “Stop &amp; finish” to end${state.gt ? " and generate the report" : " (visual only — no ground truth)"}.`;
    refreshCameras().catch(() => {});
    updateModeUI();
    refreshControls();
    refreshSessionBar();
    updateResultBars(state.gt);
    scheduleNativeUiRefresh();
  } catch (err) {
    console.error("[native live]", err);
    state.cameraStarting = false;
    try { await closeNativeLive({ freeze: false }); } catch { /* noop */ }
    state.run.active = false;
    state.run.token++;
    state.run.session = null;
    state.lastSession = null;
    state.report = null;
    state.run.finishing = false;
    state.live.deviceLabel = "";
    state.live.active = false;
    clearPreview();
    markCanvasesEmpty();
    resetResultBars();
    const raw = String(err?.message || err);
    const msg = err?.name === "NotAllowedError"
      ? "Camera permission was denied — allow camera access for this local site and try again."
      : err?.name === "NotFoundError"
        ? "No camera device found. If you use a virtual camera, start it first, then refresh."
        : /license/i.test(raw)
          ? raw
          : `Could not start native camera mode: ${raw}. If both SDKs are enabled, try unchecking one (camera pipelines may not share a device).`;
    toast(msg, "error", 6500);
    refreshControls();
    refreshSessionBar();
  }
}
async function stopLiveRun() {
  if (!state.run.active || state.run.session?.sourceType !== "live") return;
  const elapsed = (performance.now() - state.run.session.startedPerf) / 1000;
  await finishRun("stopped", { endMediaT: elapsed });
}

/* ------------------------------------------------------------------------- */
/* Event wiring                                                               */
/* ------------------------------------------------------------------------- */
function wireEvents() {
  // mode tabs
  document.querySelectorAll(".mode-tab").forEach((tab) => tab.addEventListener("click", () => switchMode(tab.dataset.mode).catch((e) => toast(String(e.message || e), "error"))));
  // file pickers
  $("btn-choose-image").addEventListener("click", () => $("file-image").click());
  $("btn-choose-video").addEventListener("click", () => $("file-video").click());
  $("file-image").addEventListener("change", (e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) loadImageFile(f).catch((err) => toast(`Image failed: ${err.message || err}`, "error", 5200)); });
  $("file-video").addEventListener("change", (e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) loadVideoFile(f).catch((err) => toast(`Video failed: ${err.message || err}`, "error", 5200)); });
  $("file-gt").addEventListener("change", (e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) importGTFile(f); });
  $("btn-import-gt").addEventListener("click", () => $("file-gt").click());
  $("btn-clear-gt").addEventListener("click", () => clearGroundTruth({ silent: false }));
  $("chk-gt-boxes").addEventListener("change", (e) => {
    state.showGtBoxes = !!e.target.checked;
    refreshGTUI();
  });
  // analysis buttons
  $("btn-analyze-image").addEventListener("click", () => analyzeImage());
  $("btn-run-video").addEventListener("click", () => runVideoComparison());
  $("btn-pause-video").addEventListener("click", togglePauseVideo);
  $("btn-stop-video").addEventListener("click", () => stopVideoRun());
  $("btn-analyze-frame").addEventListener("click", () => analyzeCurrentVideoFrame().catch((err) => { console.error(err); toast(`Frame analysis failed: ${err.message || err}`, "error", 5200); }));
  $("btn-prev-frame").addEventListener("click", () => stepVideoFrame(-1));
  $("btn-next-frame").addEventListener("click", () => stepVideoFrame(1));
  $("btn-run-live").addEventListener("click", () => startLiveComparison());
  $("btn-stop-live").addEventListener("click", () => stopLiveRun().catch((err) => toast(String(err.message || err), "error")));
  $("btn-refresh-cameras").addEventListener("click", () => refreshCameras());
  $("dbr-template").addEventListener("change", (e) => changeDbrTemplate(e.target.value));
  $("enable-dynamsoft").addEventListener("change", (e) => setSdkEnabled("dynamsoft", e.target.checked));
  $("enable-scandit").addEventListener("change", (e) => setSdkEnabled("scandit", e.target.checked));
  // video transport
  const seek = $("video-seek");
  seek.addEventListener("pointerdown", () => { state.seekDragging = true; });
  seek.addEventListener("input", () => {
    if (!state.video.loaded || state.run.active) return;
    stopVideoPlayback();
    const t = Number(seek.value) || 0;
    state.seekDragging = true;
    try { DOM.sourceVideo.currentTime = t; } catch { /* noop */ }
    state.seekDragging = false;
    updateVideoClock();
  });
  seek.addEventListener("change", () => { state.seekDragging = false; });
  DOM.sourceVideo.addEventListener("timeupdate", () => { if (!state.seekDragging) updateVideoClock(); });
  DOM.sourceVideo.addEventListener("seeked", () => {
    updateVideoClock();
    if (state.run.active) return;
    if (state.seekDragging) state.seekDragging = false;
    clearPreview();
    updateResultBars(state.gt);
    drawBoth();
  });
  DOM.sourceVideo.addEventListener("ended", () => {
    // loopVideo/existing finish handles the report; this handler only updates the clock
    updateVideoClock();
  });
  DOM.sourceVideo.addEventListener("loadedmetadata", () => {
    if (state.video.loaded) {
      state.video.duration = Number.isFinite(DOM.sourceVideo.duration) ? DOM.sourceVideo.duration : state.video.duration;
      $("video-seek").max = String(state.video.duration);
    }
  });
  // drag & drop
  let dragDepth = 0;
  window.addEventListener("dragenter", (e) => { if (!e.dataTransfer?.types?.includes("Files")) return; e.preventDefault(); dragDepth++; document.body.classList.add("dragging"); });
  window.addEventListener("dragover", (e) => { if (e.dataTransfer?.types?.includes("Files")) e.preventDefault(); });
  window.addEventListener("dragleave", (e) => { if (!e.dataTransfer?.types?.includes("Files")) return; dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) document.body.classList.remove("dragging"); });
  window.addEventListener("drop", (e) => {
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault(); dragDepth = 0; document.body.classList.remove("dragging");
    const f = e.dataTransfer.files[0];
    const lower = f.name.toLowerCase();
    if (lower.endsWith(".json") || f.type === "application/json") { importGTFile(f); return; }
    if (f.type.startsWith("image/")) { loadImageFile(f).catch((err) => toast(String(err.message || err), "error")); return; }
    if (f.type.startsWith("video/") || /\.(mp4|m4v|webm|mov)$/.test(lower)) { loadVideoFile(f).catch((err) => toast(String(err.message || err), "error")); return; }
    toast("Unsupported file type. Drop an image, a video, or a ground-truth JSON.", "warn");
  });
  // settings modal
  $("btn-settings").addEventListener("click", () => { fillSettingsDialog(); $("settings-dialog").showModal(); });
  $("license-warning-settings").addEventListener("click", () => { fillSettingsDialog(); $("settings-dialog").showModal(); });
  $("settings-close").addEventListener("click", () => $("settings-dialog").close());
  $("settings-cancel").addEventListener("click", () => $("settings-dialog").close());
  $("settings-reset").addEventListener("click", () => { localStorage.removeItem(STORAGE_KEY); localStorage.removeItem(ENABLED_KEY); location.reload(); });
  $("settings-save").addEventListener("click", () => {
    const dyn = $("set-dyn-key").value.trim(), snd = $("set-snd-key").value.trim(), interval = Number($("set-interval").value) || DEFAULT_INTERVAL;
    const saved = { defaultSampleIntervalMs: interval };
    if (dyn) saved.dynamsoftLicenseKey = dyn;   // blank = fall back to bundled 24-hour trial key in config.json
    if (snd) saved.scanditLicenseKey = snd;    // no default Scandit key is bundled
    localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
    if (snd) {
      toast("Settings saved — reloading…", "ok", 1200);
      setTimeout(() => location.reload(), 250);
    } else {
      toast("Saved without a Scandit key — Scandit stays disabled; only Dynamsoft will run.", "info", 2200);
      setTimeout(() => location.reload(), 1300);
    }
  });
  // report wiring
  wireReportButtons();
  // keyboard shortcuts (space = pause/resume, arrow keys = step when video paused and not typing)
  window.addEventListener("keydown", (e) => {
    if (e.target && ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName)) return;
    if (document.querySelector("dialog[open]")) return;
    if (state.mode === "video" && state.run.active && e.code === "Space") { e.preventDefault(); togglePauseVideo(); }
    else if (state.mode === "video" && state.video.loaded && !state.run.active && (e.code === "ArrowLeft" || e.code === "ArrowRight")) { e.preventDefault(); stepVideoFrame(e.code === "ArrowLeft" ? -1 : 1); }
  });
}

/* ------------------------------------------------------------------------- */
/* Boot                                                                       */
/* ------------------------------------------------------------------------- */
async function boot() {
  wireEvents();
  try { await loadConfig(); } catch (err) {
    console.warn("[config]", err);
  }
  updateModeUI();
  markCanvasesEmpty();
  resetResultBars();
  refreshGTUI();
  $("dyn-version").textContent = `Barcode Reader Web ${state.config.versions?.dynamsoft || "11.6.6000"} · initializing…`;
  $("snd-version").textContent = `Data Capture SDK Web ${state.config.versions?.scandit || "8.7.5"} · initializing…`;
  requestAnimationFrame(renderTick);
  loadMediaList().catch((e) => console.warn("media list", e));
  refreshCameras().catch(() => {});
  // initialize SDKs after the first paint so the UI is responsive immediately
  setTimeout(() => { initEngines().catch((err) => console.error("[initEngines]", err)); }, 50);
}

// Small debug handle for local automation / inspection (not used by the UI).
window.__lab = {
  state, APP_VERSION,
  get engines() { return state.engines; },
  loadSampleVideo, loadImageFile, loadVideoFile, importGTFile, setGroundTruth, clearGroundTruth,
  analyzeImage, analyzeCurrentVideoFrame, runVideoComparison, stopVideoRun, togglePauseVideo,
  startLiveComparison, stopLiveRun, generateReport, switchMode, refreshControls, refreshSessionBar, updateLicenseWarning,
  drawBoth, drawGTBoxes, getGTFrame,
  ready: () => enabledReady(),
  enabledKeys, setSdkEnabled,
};

boot();
