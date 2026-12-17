/**
 * Web SDK adapters for the comparison app.
 *  - Dynamsoft Barcode Reader (dbr.bundle.js, loaded online from jsDelivr)
 *  - Scandit Data Capture SDK (ES modules via CDN import map + sdc-lib wasm from jsDelivr)
 *
 * Each adapter exposes init() and detect(canvas) -> { detections, decodeMs, error }.
 * Both return polygon points in the input canvas' pixel coordinates.
 */
import {
  Camera,
  CameraSettings,
  VideoResolution,
  DataCaptureContext,
  ImageFrameSource,
  FrameSourceState,
} from "@scandit/web-datacapture-core";
import {
  barcodeCaptureLoader,
  BarcodeBatch,
  BarcodeBatchSettings,
  Checksum,
  Symbology,
} from "@scandit/web-datacapture-barcode";
import { canonicalFormat } from "./groundtruth.js";

const SCANDIT_SYMBOLOGIES = [
  Symbology.EAN13UPCA, Symbology.UPCE, Symbology.EAN8,
  Symbology.Code39, Symbology.Code93, Symbology.Code128,
  Symbology.Codabar, Symbology.InterleavedTwoOfFive, Symbology.IATATwoOfFive,
  Symbology.QR, Symbology.DataMatrix, Symbology.Aztec,
  Symbology.PDF417, Symbology.KIX, Symbology.RoyalMail4state,
  Symbology.USPSIntelligentMail, Symbology.DotCode, Symbology.MSIPlessey,
  Symbology.MaxiCode, Symbology.MicroQR,
];

function cleanPoints(points) {
  if (!points || points.length < 3) return null;
  const out = [];
  for (const p of points) {
    const x = Number(p?.x), y = Number(p?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    out.push({ x, y });
  }
  return out;
}

function dedupeDetections(list) {
  const seen = new Set();
  const out = [];
  for (const d of list) {
    const key = `${String(d.text ?? "").trim()}|${d.formatRaw || d.format || ""}`;
    if (!String(d.text ?? "").trim() || seen.has(key)) continue;
    seen.add(key);
    out.push(d);
  }
  return out;
}

function sortDetections(list) {
  return list.slice().sort((a, b) => {
    const ay = a.points?.[0]?.y ?? 0, by = b.points?.[0]?.y ?? 0;
    if (Math.abs(ay - by) > 12) return ay - by;
    return (a.points?.[0]?.x ?? 0) - (b.points?.[0]?.x ?? 0);
  });
}

export function scanditFormatName(barcode) {
  const data = String(barcode.data || "");
  switch (barcode.symbology) {
    case Symbology.EAN13UPCA:
      if (/^\d{12}$/.test(data)) return "UPC_A";
      if (/^\d{8}$/.test(data)) return "EAN_8";
      return "EAN_13";
    case Symbology.UPCE: return "UPC_E";
    case Symbology.EAN8: return "EAN_8";
    case Symbology.Code39: return "CODE_39";
    case Symbology.Code93: return "CODE_93";
    case Symbology.Code128: return "CODE_128";
    case Symbology.Codabar: return "CODABAR";
    case Symbology.InterleavedTwoOfFive: return "ITF";
    case Symbology.IATATwoOfFive: return "IATA_2_OF_5";
    case Symbology.QR: return "QR_CODE";
    case Symbology.MicroQR: return "MICRO_QR";
    case Symbology.MaxiCode: return "MAXICODE";
    case Symbology.DotCode: return "DOTCODE";
    case Symbology.MSIPlessey: return "MSI_CODE";
    case Symbology.DataMatrix: return "DATAMATRIX";
    case Symbology.Aztec: return "AZTEC";
    case Symbology.PDF417: return "PDF_417";
    case Symbology.KIX: return "KIX";
    case Symbology.RoyalMail4state: return "ROYAL_MAIL";
    case Symbology.USPSIntelligentMail: return "USPS_INTELLIGENT_MAIL";
    default: return `symbology_${barcode.symbology}`;
  }
}

/* ------------------------------------------------------------------------- */
/* Dynamsoft                                                                  */
/* ------------------------------------------------------------------------- */
export class DynamsoftEngine {
  constructor(config) {
    this.config = config;
    this.name = "Dynamsoft Barcode Reader";
    this.version = config.versions?.dynamsoft || window.__ORVMB_CDN__?.dynamsoft || "11.6.6000";
    this.template = config.dbrTemplate || "ReadBarcodes_Default";
    this.router = null;
    this.ready = false;
    this.formats = "";
  }

  async init() {
    if (!window.Dynamsoft?.Core) throw new Error("Dynamsoft DBR bundle did not load (check /sdk/…).");
    const { Core, License, CVR, DBR } = window.Dynamsoft;
    if (!this.config.dynamsoftLicenseKey) throw new Error("Dynamsoft license key is not set. Open Settings and paste a Dynamsoft Barcode Reader Web license key.");
    // DBR appends package@version/dist/... to rootDirectory, so point it at the npm CDN.
    const jsdelivr = window.__ORVMB_CDN__?.jsdelivr || "https://cdn.jsdelivr.net/npm/";
    Core.CoreModule.engineResourcePaths.rootDirectory = jsdelivr;
    // Suppress the built-in DLS license dialog (e.g. 24h public-trial notice);
    // license status is shown in our own SDK pills instead.
    try { Core.CoreModule._bNeverShowDialog = true; } catch { /* noop */ }
    try { License.LicenseManager._bNeverShowDialog = true; } catch { /* noop */ }
    try { window.Dynamsoft.License._bNeverShowDialog = true; } catch { /* noop */ }
    await License.LicenseManager.initLicense(this.config.dynamsoftLicenseKey, true);
    await Core.CoreModule.loadWasm(["DBR"]);
    this.router = await CVR.CaptureVisionRouter.createInstance();
    const info = await this.setTemplate(this.template);
    this.ready = true;
    return info;
  }

  /** Switch the Dynamsoft preset template on the live router (all barcode formats kept enabled). */
  async setTemplate(template) {
    if (!this.router) throw new Error("Dynamsoft is not initialized");
    const available = ["ReadBarcodes_SpeedFirst", "ReadBarcodes_Default", "ReadSingleBarcode", "ReadBarcodes_Balance", "ReadBarcodes_ReadRateFirst"];
    if (!available.includes(template)) throw new Error(`Unknown DBR template: ${template}`);
    const { DBR } = window.Dynamsoft;
    const settings = await this.router.getSimplifiedSettings(template);
    settings.barcodeSettings.barcodeFormatIds = DBR.EnumBarcodeFormat.BF_ALL;
    await this.router.updateSettings(template, settings);
    const effective = await this.router.getSimplifiedSettings(template);
    this.formats = effective.barcodeSettings.barcodeFormatIds === DBR.EnumBarcodeFormat.BF_ALL ? "BF_ALL" : "custom";
    this.template = template;
    return { version: this.version, template, formats: this.formats };
  }

  async detect(canvas) {
    if (!this.ready || !this.router) return { detections: [], decodeMs: 0, error: "Dynamsoft is not initialized" };
    const begin = performance.now();
    try {
      const captured = await this.router.capture(canvas, this.template);
      const decodeMs = performance.now() - begin;
      const errCode = Number(captured?.errorCode || 0);
      const errText = String(captured?.errorString || "");
      // SpeedFirst (and other presets with a Timeout) report -10026 / "Operation timeout."
      // on frames where no code was found in time. That is an expected "no result"
      // outcome, not an error worth showing in the UI or report.
      const isTimeout = errCode === -10026 || /time\s*out|timed?\s*out|operation timeout|timeout/i.test(errText);
      if (errCode && errCode !== 0) {
        if (isTimeout) return { detections: [], decodeMs, error: null, timedOut: true };
        return { detections: [], decodeMs, error: `Dynamsoft error ${errCode}: ${errText}` };
      }
      if (isTimeout && !(captured?.getItems ? captured.getItems().length : captured?.items?.length)) {
        return { detections: [], decodeMs, error: null, timedOut: true };
      }
      const items = typeof captured?.getItems === "function" ? captured.getItems() : captured?.items || [];
      const critBarcode = window.Dynamsoft.Core.EnumCapturedResultItemType.CRIT_BARCODE;
      const detections = [];
      for (const item of items) {
        if (item.type !== undefined && item.type !== critBarcode) continue;
        const formatRaw = String(item.formatString || "");
        const points = cleanPoints(item.location?.points);
        detections.push({
          text: String(item.text ?? ""),
          formatRaw,
          format: canonicalFormat(formatRaw),
          confidence: typeof item.confidence === "number" ? item.confidence : null,
          points,
        });
      }
      return { detections: sortDetections(dedupeDetections(detections)), decodeMs, error: null };
    } catch (err) {
      const msg = String(err?.message || err);
      const decodeMs = performance.now() - begin;
      if (/time\s*out|timed?\s*out|operation timeout|timeout|-10026/i.test(msg)) {
        return { detections: [], decodeMs, error: null, timedOut: true };
      }
      return { detections: [], decodeMs, error: `Dynamsoft error: ${msg}` };
    }
  }

  /**
   * Native live pipeline: CameraView + CameraEnhancer + CaptureVisionRouter.startCapturing().
   * Frames are consumed directly from the camera stream by DBR; results arrive in
   * onCapturedResultReceived callbacks (no canvas snapshots involved).
   */
  async openLiveCamera({ device = null, template = null } = {}) {
    if (!this.ready) throw new Error("Dynamsoft is not initialized");
    const D = window.Dynamsoft;
    const DCE = D.DCE, CVR = D.CVR;
    if (!DCE?.CameraView || !DCE?.CameraEnhancer) throw new Error("Dynamsoft DCE camera module is not available");
    const tpl = template || this.template || "ReadBarcodes_SpeedFirst";
    let view = null, host = null, enhancer = null, router = null;
    const cleanup = async () => {
      for (const fn of [
        () => router?.dispose?.(),
        () => enhancer?.close?.(),
        () => view?.close?.(),
        () => enhancer?.dispose?.(),
        () => view?.dispose?.(),
      ]) {
        try { await fn(); } catch { /* noop */ }
      }
      try { host?.remove(); } catch { /* noop */ }
    };
    try {
      view = await DCE.CameraView.createInstance();
      host = document.createElement("div");
      host.id = "dce-live-host";
      host.className = "native-camera-host";
      host.setAttribute("aria-hidden", "true");
      host.appendChild(view.getUIElement());
      document.body.appendChild(host);
      enhancer = await DCE.CameraEnhancer.createInstance(view);
      if (device?.deviceId) {
        let matched = null;
        try {
          const cams = await view.getAllCameras();
          matched = (cams || []).find((c) => c.deviceId === device.deviceId) || null;
        } catch { /* permission prompt may happen here; open() will surface the error */ }
        try {
          if (matched) await enhancer.selectCamera({ deviceId: matched.deviceId, label: matched.label || device.label || "" });
          else await enhancer.requestCamera(device.deviceId);
        } catch (err) {
          console.warn("[DCE selectCamera]", err?.message || err);
        }
      }
      router = await CVR.CaptureVisionRouter.createInstance();
      router.setInput(enhancer);
      const settings = await router.getSimplifiedSettings(tpl);
      settings.barcodeSettings.barcodeFormatIds = D.DBR.EnumBarcodeFormat.BF_ALL;
      await router.updateSettings(tpl, settings);
      await enhancer.open();
      const videoEl = (typeof view.getVideoEl === "function" ? view.getVideoEl() : view.getVideoElement?.()) || null;
      const waitStart = performance.now();
      while (videoEl && !videoEl.videoWidth && performance.now() - waitStart < 3000) {
        await new Promise((r) => setTimeout(r, 40));
      }
      const res = (typeof view.getResolution === "function" ? view.getResolution() : null) || {};
      const width = videoEl?.videoWidth || res.width || 0;
      const height = videoEl?.videoHeight || res.height || 0;
      let started = false;
      return {
        view, enhancer, router, host, template: tpl, videoEl, width, height,
        async start(onResult, onError) {
          if (started) return;
          started = true;
          // onCapturedResultReceived fires for EVERY processed camera frame, including
          // frames where no barcode was found (items: []). The narrower decoded-only
          // callback fired only when a result existed, which left stale overlays on
          // screen whenever the code left the frame.
          router.addResultReceiver({
            onCapturedResultReceived: (result) => {
              try { onResult?.(result); } catch (err) { console.warn("[DCE result handler]", err); }
            },
          });
          router.onCaptureError = (err) => {
            try { onError?.(err); } catch (e) { /* noop */ }
          };
          await router.startCapturing(tpl);
        },
        async stop() {
          started = false;
          try { await router.stopCapturing(); } catch { /* noop */ }
          await cleanup();
        },
      };
    } catch (err) {
      await cleanup();
      throw err;
    }
  }
}

/* ------------------------------------------------------------------------- */
/* Scandit                                                                    */
/* ------------------------------------------------------------------------- */
export class ScanditEngine {
  constructor(config) {
    this.config = config;
    this.name = "Scandit Data Capture";
    this.version = config.versions?.scandit || window.__ORVMB_CDN__?.scandit || "8.7.5";
    this.context = null;
    this.batch = null;
    this.ready = false;
    this.licenseStatus = null;
  }

  async init() {
    if (!this.config.scanditLicenseKey) throw new Error("Scandit license key is not set. Open Settings and paste a Scandit Web SDK (platform: Web) license key.");
    const scanCdn = window.__ORVMB_CDN__ || { jsdelivr: "https://cdn.jsdelivr.net/npm/", scandit: "8.7.5" };
    this.context = await DataCaptureContext.forLicenseKey(this.config.scanditLicenseKey, {
      libraryLocation: `${scanCdn.jsdelivr}@scandit/web-datacapture-barcode@${scanCdn.scandit}/sdc-lib/`,
      moduleLoaders: [barcodeCaptureLoader()],
    });
    let resolveFirstStatus = null;
    const firstStatus = new Promise((resolve) => { resolveFirstStatus = resolve; });
    this.context.addListener({
      didChangeStatus: (_context, status) => {
        this.licenseStatus = status;
        if (resolveFirstStatus) { const r = resolveFirstStatus; resolveFirstStatus = null; r(status); }
        if (typeof this._statusHook === "function") { try { this._statusHook(status); } catch { /* noop */ } }
        if (typeof this.onStatus === "function") { try { this.onStatus(status); } catch { /* noop */ } }
        if (!status?.isValid) console.error(`Scandit status ${status?.code}: ${status?.message}`);
      },
    });
    const settings = new BarcodeBatchSettings();
    settings.enableSymbologies(SCANDIT_SYMBOLOGIES);
    settings.settingsForSymbology(Symbology.MSIPlessey).checksums = new Set([Checksum.Mod10]);
    this.batch = await BarcodeBatch.forContext(this.context, settings);
    await this.batch.setEnabled(false);
    // License validation is asynchronous. Wait briefly for the first status so an
    // expired / wrong-platform key fails at init with a readable error.
    // Scandit validates the license lazily when the first frame is processed.
    // Feed a tiny blank warm-up frame so an expired / wrong-platform key fails
    // here (before we show "Ready") and the worker is warm for the first snapshot.
    let statusInvalid = null;
    let resolveWarmDone = null;
    const warmDone = new Promise((resolve) => { resolveWarmDone = resolve; });
    const warmListener = { didUpdateSession: () => { if (resolveWarmDone) { const r = resolveWarmDone; resolveWarmDone = null; r(); } } };
    this._statusHook = (status) => {
      if (status && !status.isValid) {
        statusInvalid = status;
        if (resolveWarmDone) { const r = resolveWarmDone; resolveWarmDone = null; r(); }
      }
    };
    this.batch.addListener(warmListener);
    try {
      const blank = new ImageData(new Uint8ClampedArray(64 * 64 * 4).fill(255), 64, 64);
      const warmSource = await ImageFrameSource.fromImageData(blank);
      await this.context.setFrameSource(warmSource);
      await this.batch.setEnabled(true);
      await warmSource.switchToDesiredState(FrameSourceState.On);
      const timeoutP = new Promise((resolve) => setTimeout(() => resolve("timeout"), 4500));
      // Invalid license resolves warmDone via _statusHook; valid license resolves
      // when the warm-up frame finishes (or after the timeout, whichever first).
      await Promise.race([warmDone.then(() => "done"), timeoutP]);
    } catch (err) {
      // Warm-up failures are handled below by checking the license status.
    } finally {
      this._statusHook = null;
      try { this.batch.removeListener(warmListener); await this.batch.setEnabled(false); } catch { /* noop */ }
    }
    const status = statusInvalid || (this.licenseStatus && !this.licenseStatus.isValid ? this.licenseStatus : null);
    if (status) {
      this.ready = false;
      throw new Error(`Scandit license error ${status.code}: ${status.message}`);
    }
    this.ready = true;
    return { version: this.version, engine: "BarcodeBatch / ImageFrameSource", licenseStatus: this.licenseStatus ? { valid: this.licenseStatus.isValid, code: this.licenseStatus.code } : null };
  }

  async detect(canvas, imageData) {
    if (!this.ready || !this.batch || !this.context) return { detections: [], decodeMs: 0, error: "Scandit is not initialized" };
    const begin = performance.now();
    let listener = null;
    let timer = null;
    try {
      const data = imageData || canvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, canvas.width, canvas.height);
      const found = [];
      let resolveDone;
      let settled = false;
      const done = new Promise((resolve) => { resolveDone = () => { if (!settled) { settled = true; resolve(); } }; });
      listener = {
        didUpdateSession: (_batch, session) => {
          for (const tracked of session.addedTrackedBarcodes || []) found.push(tracked);
          resolveDone();
        },
      };
      this.batch.addListener(listener);
      const frameSource = await ImageFrameSource.fromImageData(data);
      await this.context.setFrameSource(frameSource);
      await this.batch.setEnabled(true);
      await frameSource.switchToDesiredState(FrameSourceState.On);
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(this.licenseStatus && !this.licenseStatus.isValid
          ? `Scandit status ${this.licenseStatus.code}: ${this.licenseStatus.message}`
          : "Scandit did not acknowledge the frame within 4 s")), 4000);
      });
      await Promise.race([done, timeout]);
      const decodeMs = performance.now() - begin;
      const detections = [];
      for (const tracked of found) {
        const barcode = tracked.barcode;
        const loc = tracked.location || barcode.location;
        const rawPts = loc ? [loc.topLeft, loc.topRight, loc.bottomRight, loc.bottomLeft] : null;
        const formatRaw = scanditFormatName(barcode);
        detections.push({
          text: String(barcode.data ?? ""),
          formatRaw,
          format: canonicalFormat(formatRaw),
          confidence: null,
          points: cleanPoints(rawPts),
        });
      }
      return { detections: sortDetections(dedupeDetections(detections)), decodeMs, error: null };
    } catch (err) {
      return { detections: [], decodeMs: performance.now() - begin, error: `Scandit error: ${err?.message || err}` };
    } finally {
      try {
        if (listener) this.batch.removeListener(listener);
        if (this.batch) await this.batch.setEnabled(false);
      } catch { /* keep the result */ }
      if (timer) clearTimeout(timer);
    }
  }

  /** Prepare a native Scandit Camera frame source for live streaming. */
  async prepareLiveCamera({ deviceId = "" } = {}) {
    if (!this.ready || !this.context || !this.batch) throw new Error("Scandit is not initialized");
    let camera = null;
    if (deviceId) {
      try {
        const cams = await Camera.getAll(false, false);
        camera = (cams || []).find((c) => c.deviceId === deviceId) || null;
      } catch { /* permission prompt / enumeration may fail; fall through */ }
      if (!camera) {
        try { camera = Camera.forDeviceId(deviceId); } catch { camera = null; }
      }
    }
    if (!camera) {
      // Default camera fallback: resolve a real enumerated camera first instead of
      // relying on pickBestGuess() (which can stay unmapped when another SDK already
      // holds the default camera). pickBestGuess() remains the last resort.
      try {
        const cams = await Camera.getAll(false, false);
        camera = (cams || []).find((c) => c.deviceId) || null;
      } catch { camera = null; }
      if (!camera) camera = Camera.pickBestGuess();
    }
    const settings = BarcodeBatch.recommendedCameraSettings || new CameraSettings();
    settings.preferredResolution = VideoResolution.FullHD;
    try { await camera.applySettings(settings); } catch { /* keep defaults */ }
    this._liveCamera = camera;
    return camera;
  }

  /**
   * Native live pipeline: Scandit Camera frame source + BarcodeBatch (MatrixScan).
   * didUpdateSession fires for processed camera frames; session.trackedBarcodes
   * holds the currently tracked barcodes for overlay/result callbacks.
   */
  async startLiveCapture({ camera, onUpdate = null, onCameraReady = null } = {}) {
    if (!this.ready || !this.context || !this.batch) throw new Error("Scandit is not initialized");
    const cam = camera || this._liveCamera;
    if (!cam) throw new Error("Scandit camera is not prepared");
    this._liveCamera = cam;
    try { await this.batch.setEnabled(false); } catch { /* noop */ }
    this.context.setFrameSource(cam);
    await cam.switchToDesiredState(FrameSourceState.On);
    let res = cam.currentResolution;
    const t0 = performance.now();
    while (!res && performance.now() - t0 < 2500) {
      await new Promise((r) => setTimeout(r, 50));
      res = cam.currentResolution;
    }
    const dims = { width: res?.width || null, height: res?.height || null };
    if (onCameraReady) { try { await onCameraReady(dims); } catch { /* noop */ } }
    const listener = {
      didUpdateSession: (_batch, session) => {
        try { onUpdate?.(session); } catch (err) { console.warn("[Scandit live handler]", err); }
      },
    };
    this._liveListener = listener;
    this.batch.addListener(listener);
    await this.batch.setEnabled(true);
    return { width: res?.width || null, height: res?.height || null };
  }

  async stopLiveCapture() {
    if (!this.batch) return;
    try { if (this._liveListener) this.batch.removeListener(this._liveListener); } catch { /* noop */ }
    this._liveListener = null;
    try { await this.batch.setEnabled(false); } catch { /* noop */ }
    try { if (this._liveCamera) await this._liveCamera.switchToDesiredState(FrameSourceState.Off); } catch { /* noop */ }
    this._liveCamera = null;
  }
}
