/**
 * Ground-truth parsing, barcode matching and scoring shared by the UI + report.
 *
 * Supported formats:
 *   1. video-stream-benchmark/1.0  (e.g. a Codepool video-stream-mobile reel GT):
 *        { barcodes:[{id,text,text_alt,gs1_hri,format,role,...}], frames:[{i,t,scenario,barcodes:[{id,points,...}]}], segments:[...] }
 *   2. ORVMB v1.0                  (e.g. orvmb.gt.json):
 *        { benchmark, version, video, master_timeline, scenes:[{key,title_en,targets:[...]}] }
 *   3. Generic: { barcodes:[...] } / { targets:[...] } / bare array of {text, format?, role?, id?}.
 */

export const APP_VERSION = "1.0.0";

const FORMAT_ALIASES = new Map(Object.entries({
  EAN13: "EAN-13", EAN13UPCA: "EAN-13 / UPC-A", EAN8: "EAN-8", UPCA: "UPC-A", UPCE: "UPC-E",
  CODE128: "Code 128", GS1128: "GS1-128", CODE39: "Code 39", CODE39EXT: "Code 39", CODE39EXTENDED: "Code 39",
  CODE93: "Code 93", CODABAR: "Codabar", ITF: "ITF", ITF14: "ITF", INTERLEAVED2OF5: "ITF", IATA2OF5: "IATA 2 of 5",
  QRCODE: "QR Code", QR: "QR Code", MICROQR: "Micro QR", MICROQRCODE: "Micro QR",
  DATAMATRIX: "Data Matrix", GS1DATAMATRIX: "GS1 Data Matrix", PDF417: "PDF417", PDF417COMPACT: "PDF417",
  AZTEC: "Aztec", MAXICODE: "MaxiCode", DOTCODE: "DotCode", MSI: "MSI", MSIPLESSEY: "MSI",
  DATABAR: "GS1 DataBar", GS1DATABAR: "GS1 DataBar", DATABAREXPANDED: "GS1 DataBar Expanded",
  DATABARLIMITED: "GS1 DataBar Limited", PHARMACODE: "Pharmacode", PHARMACODEONETRACK: "Pharmacode",
  PHARMACODETWOTRACK: "Pharmacode", GS1DATABAROMNI: "GS1 DataBar", UNKNOWN: "Unknown",
}));

export function canonicalFormat(fmt) {
  const raw = String(fmt ?? "").trim();
  if (!raw) return "Unknown";
  const key = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return FORMAT_ALIASES.get(key) || raw.replace(/_/g, " ");
}

/** Canonical text key used for matching. Tolerant to GS1 separators / HRI parentheses / AIM prefix. */
export function normalizeText(text) {
  if (text == null) return "";
  return String(text)
    .replace(/^\][A-Za-z]\d/, "")
    .replace(/\{GS\}/gi, "")
    .replace(/[\u001c\u001d\u001e\u001f]/g, "")
    .replace(/[()\s]/g, "")
    .trim();
}

function safeId(value, fallback) {
  return value == null || value === "" ? fallback : String(value);
}

function makeBarcode(item, index) {
  const text = item.text ?? item.value ?? item.code ?? "";
  const altRaw = item.text_alt ?? item.alt ?? null;
  const hri = item.gs1_hri ?? item.hri ?? null;
  return {
    id: safeId(item.id, `T${String(index + 1).padStart(2, "0")}`),
    text: String(text),
    text_alt: altRaw == null ? null : String(altRaw),
    gs1_hri: hri == null ? null : String(hri),
    format: canonicalFormat(item.format ?? item.symbology ?? item.symbologyString),
    formatRaw: item.format ?? item.symbology ?? "",
    role: item.role === "distractor" ? "distractor" : "target",
    scenario: item.scenario ?? null,
    label: item.label ?? null,
    moduleMm: item.module_mm ?? null,
    firstVisibleT: null,
    lastVisibleT: null,
  };
}

function buildLookup(barcodes) {
  const lookup = new Map();
  const known = new Set();
  const add = (raw, barcode) => {
    if (raw == null) return;
    for (const key of [String(raw).trim(), normalizeText(raw)]) {
      if (!key) continue;
      known.add(key);
      if (!lookup.has(key)) lookup.set(key, barcode);
      else if (lookup.get(key).role !== "target" && barcode.role === "target") lookup.set(key, barcode);
    }
  };
  for (const b of barcodes) {
    add(b.text, b);
    add(b.text_alt, b);
    add(b.gs1_hri, b);
  }
  return { lookup, known };
}

function parseRichVideoGT(raw, sourceName) {
  const fps = Number(raw.video?.fps) || 30;
  const rawBarcodes = Array.isArray(raw.barcodes) ? raw.barcodes : [];
  const barcodes = rawBarcodes.map(makeBarcode);
  const byId = new Map(barcodes.map((b) => [b.id, b]));

  // segments (scenario windows) in seconds
  let segments = [];
  if (Array.isArray(raw.segments) && raw.segments.length) {
    segments = raw.segments.map((s) => {
      const startFrame = Number(s.first_frame ?? 0);
      const nFrames = Number(s.frames ?? raw.frames?.length ?? 0);
      return {
        name: String(s.scenario ?? s.name ?? `segment-${startFrame}`),
        key: String(s.scenario ?? s.name ?? ""),
        startS: Number.isFinite(Number(s.start_t)) ? Number(s.start_t) : startFrame / fps,
        endS: Number.isFinite(Number(s.start_t)) ? Number(s.start_t) + nFrames / fps : (startFrame + nFrames) / fps,
      };
    }).sort((a, b) => a.startS - b.startS);
  }

  // frame boxes: compact normal form
  let frames = null;
  const visCount = new Map(); // id -> Map(scenario -> count)
  let firstT = new Map();
  let lastT = new Map();
  if (Array.isArray(raw.frames) && raw.frames.length) {
    const sorted = raw.frames.slice().sort((a, b) => (a.i ?? 0) - (b.i ?? 0));
    frames = new Array(sorted.length);
    for (let idx = 0; idx < sorted.length; idx++) {
      const f = sorted[idx];
      const i = Number.isFinite(Number(f.i)) ? Number(f.i) : idx;
      const t = Number.isFinite(Number(f.t)) ? Number(f.t) : i / fps;
      const scenario = f.scenario ?? null;
      const boxes = [];
      for (const b of f.barcodes ?? []) {
        const meta = byId.get(b.id);
        if (!meta) continue;
        const visible = Number(b.visible ?? b.in_frame ?? 1);
        const points = Array.isArray(b.points) ? b.points : null;
        if (!points || points.length < 4) continue;
        boxes.push({
          id: b.id,
          points,
          visible,
          modulePx: b.module_px ?? null,
          glare: b.glare ?? null,
          distanceCm: b.distance_cm ?? null,
        });
        if (visible > 0.25) {
          if (!visCount.has(b.id)) visCount.set(b.id, new Map());
          const m = visCount.get(b.id);
          const key = scenario ?? "__default__";
          m.set(key, (m.get(key) || 0) + 1);
          if (!firstT.has(b.id) || t < firstT.get(b.id)) firstT.set(b.id, t);
          if (!lastT.has(b.id) || t > lastT.get(b.id)) lastT.set(b.id, t);
        }
      }
      frames[idx] = { i, t, scenario, barcodes: boxes };
    }
    // ensure frame index equals array index; fall back to position lookup when needed
    const maxI = frames[frames.length - 1].i;
    if (maxI !== frames.length - 1) {
      const dense = new Array(maxI + 1).fill(null);
      for (const f of frames) dense[f.i] = f;
      frames = dense;
    }
  }

  if (!segments.length && frames) {
    const names = [];
    for (const f of frames) if (f?.scenario && !names.includes(f.scenario)) names.push(f.scenario);
    segments = names.map((name) => {
      const fs = frames.filter((f) => f && f.scenario === name);
      return { name, key: name, startS: Math.min(...fs.map((f) => f.t)), endS: Math.max(...fs.map((f) => f.t)) + 1 / fps };
    });
  }
  const scenarioName = (key) => {
    if (key === "__default__") return segments[0]?.name ?? null;
    return key;
  };
  for (const b of barcodes) {
    const counts = visCount.get(b.id);
    if (counts && counts.size) {
      let best = null;
      let bestCount = -1;
      for (const [sc, count] of counts) {
        if (count > bestCount) { best = sc; bestCount = count; }
      }
      b.scenario = scenarioName(best);
    } else if (!b.scenario && segments.length === 1) {
      b.scenario = segments[0].name;
    }
    if (firstT.has(b.id)) b.firstVisibleT = +firstT.get(b.id).toFixed(3);
    if (lastT.has(b.id)) b.lastVisibleT = +lastT.get(b.id).toFixed(3);
  }
  // if a segment has no assigned targets (e.g. barcode never visible) leave it empty
  return finalizeGT({
    sourceName,
    format: String(raw.format || "video-stream-benchmark/1.0"),
    formatKind: "video-stream-benchmark",
    title: raw.dataset || raw.scenario || sourceName,
    video: {
      width: raw.video?.width ?? null, height: raw.video?.height ?? null,
      fps, durationS: raw.video?.duration_s ?? (frames ? frames.length / fps : (raw.video?.frames ?? 0) / fps),
      frames: raw.video?.frames ?? frames?.length ?? null,
      sha256: raw.video?.sha256 ?? null,
    },
    barcodes, segments, frames, raw,
  });
}

function parseOrvmbGT(raw, sourceName) {
  const fps = Number(raw.video?.fps) || 30;
  const segments = [];
  const barcodes = [];
  const timeline = raw.master_timeline || {};
  const scenes = Array.isArray(raw.scenes) ? raw.scenes.slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0)) : [];
  let idx = 0;
  for (const scene of scenes) {
    const win = timeline[scene.key] || {};
    const name = `${String(scene.order ?? segments.length + 1).padStart(2, "0")} · ${scene.title_en || scene.title_zh || scene.key}`;
    const seg = {
      name, key: scene.key,
      startS: Number(win.start ?? 0), endS: Number(win.end ?? raw.video?.duration_s ?? 0),
    };
    segments.push(seg);
    for (const t of scene.targets || []) {
      const b = makeBarcode({
        id: t.id, text: t.text, format: t.symbology, role: "target",
        scenario: seg.name, label: t.label ?? t.placement ?? null,
      }, idx++);
      b.scenario = seg.name;
      b.placement = t.placement ?? null;
      b.sceneKey = scene.key;
      barcodes.push(b);
    }
  }
  return finalizeGT({
    sourceName,
    format: `ORVMB v${raw.version || "1.0.0"}`,
    formatKind: "orvmb",
    title: raw.title_en || raw.benchmark || sourceName,
    video: {
      width: raw.video?.width ?? null, height: raw.video?.height ?? null, fps,
      durationS: raw.video?.duration_s ?? null, frames: raw.video?.frames ?? null, sha256: null,
    },
    barcodes, segments, frames: null, raw,
  });
}

function parseGenericGT(raw, sourceName) {
  let items = [];
  let segments = [];
  let frames = null;
  if (Array.isArray(raw)) items = raw;
  else if (Array.isArray(raw.barcodes)) items = raw.barcodes;
  else if (Array.isArray(raw.targets)) items = raw.targets;
  else if (raw && (raw.text || raw.value)) items = [raw];
  const barcodes = items.map(makeBarcode);
  if (raw && !Array.isArray(raw)) {
    if (Array.isArray(raw.segments)) segments = raw.segments.map((s, i) => ({ name: String(s.name ?? s.scenario ?? `segment-${i + 1}`), key: s.key ?? null, startS: Number(s.start_s ?? s.startS ?? 0), endS: Number(s.end_s ?? s.endS ?? 0) }));
    if (Array.isArray(raw.frames)) frames = null; // don't fetch pixel boxes for unknown formats
    for (const b of barcodes) if (!b.scenario && segments.length) b.scenario = segments[0].name;
  }
  return finalizeGT({
    sourceName, format: String(raw?.format || "generic ground truth"), formatKind: "generic",
    title: raw?.title || raw?.name || sourceName,
    video: {
      width: raw?.video?.width ?? null, height: raw?.video?.height ?? null,
      fps: Number(raw?.video?.fps) || 30, durationS: raw?.video?.duration_s ?? null,
      frames: raw?.video?.frames ?? null, sha256: raw?.video?.sha256 ?? null,
    },
    barcodes, segments, frames, raw,
  });
}

function finalizeGT(gt) {
  gt.barcodes.forEach((b, i) => { if (b.scenario == null && gt.segments.length === 1) b.scenario = gt.segments[0].name; b.order = i; });
  gt.targets = gt.barcodes.filter((b) => b.role === "target");
  gt.distractors = gt.barcodes.filter((b) => b.role === "distractor");
  const { lookup, known } = buildLookup(gt.barcodes);
  gt.lookup = lookup;
  gt.knownKeys = known;
  gt.scenarioNames = gt.segments.map((s) => s.name);
  return gt;
}

/** Parse any supported ground truth JSON object. Throws Error with a readable reason. */
export function parseGroundTruth(raw, sourceName = "ground-truth.json") {
  if (!raw || typeof raw !== "object") throw new Error("Ground truth must be a JSON object or array.");
  let gt;
  if (Array.isArray(raw.frames) && Array.isArray(raw.barcodes)) gt = parseRichVideoGT(raw, sourceName);
  else if (Array.isArray(raw.scenes) && raw.scenes.every((s) => Array.isArray(s.targets))) gt = parseOrvmbGT(raw, sourceName);
  else gt = parseGenericGT(raw, sourceName);
  if (!gt.targets.length && !gt.distractors.length) throw new Error("Ground truth contains no barcodes/targets.");
  if (!gt.targets.length && gt.distractors.length) {
    // unusual: no role=target -> treat every known barcode as a target
    for (const b of gt.barcodes) b.role = "target";
    gt.targets = gt.barcodes.slice();
    gt.distractors = [];
  }
  return gt;
}

/** Find the GT barcode record matching a decoder's text (or null if not a known code). */
export function matchGT(gt, text) {
  if (!gt || text == null) return null;
  const raw = String(text).trim();
  return gt.lookup.get(normalizeText(raw)) || gt.lookup.get(raw) || null;
}

/** Return frame boxes for a media time (seconds), if the GT provides per-frame boxes. */
export function getGTFrame(gt, timeS) {
  if (!gt || !gt.frames || !gt.frames.length) return null;
  const fps = gt.video?.fps || 30;
  const idx = Math.max(0, Math.min(gt.frames.length - 1, Math.round((Number(timeS) || 0) * fps)));
  return gt.frames[idx] || null;
}

export function segmentAt(gt, t) {
  if (!gt?.segments?.length) return null;
  let found = gt.segments[0];
  for (const seg of gt.segments) if (t >= seg.startS - 1e-6) found = seg;
  if (t < gt.segments[0].startS) return null;
  return found;
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function round(n, digits = 2) {
  if (n == null || !Number.isFinite(n)) return null;
  const m = 10 ** digits;
  return Math.round(n * m) / m;
}

/**
 * Score one decoder's recorded frames against the GT.
 * frames: [{t, frameIndex, decodeMs, error, detections:[{text, format, points, confidence}]}]
 */
export function scoreDecoder(gt, frames, { sourceType = "video" } = {}) {
  const frameList = (frames || []).slice().sort((a, b) => a.t - b.t);
  const events = [];
  const framesWithEvents = [];
  const decodeTimes = [];
  let framesWithError = 0;
  const seenPerFrame = new Set();
  for (const fr of frameList) {
    if (typeof fr.decodeMs === "number") decodeTimes.push(fr.decodeMs);
    if (fr.error) framesWithError++;
    const unique = new Map();
    for (const det of fr.detections || []) {
      const detText = String(det.text ?? "");
      const key = normalizeText(detText);
      if (!key) continue;
      if (unique.has(key)) continue;
      const hit = matchGT(gt, detText);
      const event = {
        t: +Number(fr.t || 0).toFixed(3),
        frameIndex: fr.frameIndex ?? null,
        decodeMs: fr.decodeMs ?? null,
        text: detText,
        format: det.format || canonicalFormat(det.formatRaw),
        formatRaw: det.formatRaw || det.format || "",
        confidence: det.confidence ?? null,
        known: !!hit,
        barcodeId: hit ? hit.id : null,
        role: hit ? hit.role : "false",
        scenario: hit ? hit.scenario : null,
        expected: hit ? { id: hit.id, format: hit.format, role: hit.role, scenario: hit.scenario } : null,
      };
      unique.set(key, event);
    }
    const list = Array.from(unique.values());
    events.push(...list);
    framesWithEvents.push({ t: fr.t, frameIndex: fr.frameIndex, count: list.length, events: list });
  }
  // first read per known barcode
  const firstById = new Map();
  for (const ev of events) {
    if (!ev.known) continue;
    if (!firstById.has(ev.barcodeId)) firstById.set(ev.barcodeId, ev);
  }
  // also keep first false read per distinct text
  const falseMap = new Map();
  for (const ev of events) {
    if (ev.known) continue;
    const key = normalizeText(ev.text) || ev.text;
    if (!falseMap.has(key)) falseMap.set(key, { text: ev.text, format: ev.format, count: 0, firstT: ev.t, events: [] });
    const rec = falseMap.get(key);
    rec.count++;
    rec.events.push({ t: ev.t, format: ev.format });
  }

  const targets = gt.targets.map((b) => {
    const ev = firstById.get(b.id) || null;
    const isRich = b.firstVisibleT != null && sourceType !== "live";
    return {
      id: b.id, text: b.text, format: b.format, role: "target", scenario: b.scenario || null,
      read: !!ev, firstT: ev ? ev.t : null,
      count: events.filter((e) => e.barcodeId === b.id).length,
      firstVisibleT: b.firstVisibleT ?? null,
      delayS: ev && isRich ? round(ev.t - b.firstVisibleT, 2) : null,
      hitFormat: ev?.format || null,
    };
  });
  const distractors = gt.distractors.map((b) => {
    const ev = firstById.get(b.id) || null;
    return {
      id: b.id, text: b.text, format: b.format, role: "distractor", scenario: b.scenario || null,
      read: !!ev, firstT: ev ? ev.t : null,
      count: events.filter((e) => e.barcodeId === b.id).length,
    };
  });

  const falseReads = Array.from(falseMap.values()).map((r) => ({
    text: r.text, format: r.format, count: r.count, firstT: r.firstT,
    times: r.events.map((e) => e.t),
  }));
  const falseEvents = falseReads.reduce((a, r) => a + r.count, 0);
  const targetsRead = targets.filter((t) => t.read);
  const distractorsRead = distractors.filter((d) => d.read);
  const delays = targets.map((t) => t.delayS).filter((v) => v != null).sort((a, b) => a - b);
  const timesSorted = decodeTimes.slice().sort((a, b) => a - b);
  const firstTargetT = targetsRead.length ? Math.min(...targetsRead.map((t) => t.firstT)) : null;
  const allTargetsT = targetsRead.length === targets.length && targets.length ? Math.max(...targetsRead.map((t) => t.firstT)) : null;

  // per-scenario breakdown
  const scenarios = (gt.segments || []).map((seg) => {
    const segTargets = targets.filter((t) => t.scenario === seg.name);
    const segRead = segTargets.filter((t) => t.read);
    const segFrames = frameList.filter((f) => f.t >= seg.startS - 1e-6 && f.t < seg.endS + 1e-6);
    const segEvents = events.filter((e) => e.t >= seg.startS - 1e-6 && e.t < seg.endS + 1e-6);
    const segTimes = segFrames.map((f) => f.decodeMs).filter((v) => typeof v === "number").sort((a, b) => a - b);
    return {
      name: seg.name, startS: round(seg.startS, 2), endS: round(seg.endS, 2),
      targetsTotal: segTargets.length, targetsRead: segRead.length,
      recall: segTargets.length ? round(segRead.length / segTargets.length, 4) : null,
      distractorsTotal: distractors.filter((d) => d.scenario === seg.name).length,
      distractorsRead: distractors.filter((d) => d.scenario === seg.name && d.read).length,
      falseReadEvents: segEvents.filter((e) => !e.known).length,
      decodeEvents: segEvents.length,
      framesProcessed: segFrames.length,
      avgDecodeMs: segTimes.length ? round(segTimes.reduce((a, b) => a + b, 0) / segTimes.length, 1) : null,
      firstTargetReadT: segRead.length ? Math.min(...segRead.map((t) => t.firstT)) : null,
      allTargetsReadT: segRead.length === segTargets.length && segTargets.length ? Math.max(...segRead.map((t) => t.firstT)) : null,
      missedIds: segTargets.filter((t) => !t.read).map((t) => t.id),
    };
  });

  return {
    framesProcessed: frameList.length,
    framesWithError,
    framesWithDetections: framesWithEvents.filter((f) => f.count > 0).length,
    avgDecodeMs: decodeTimes.length ? round(decodeTimes.reduce((a, b) => a + b, 0) / decodeTimes.length, 1) : null,
    medianDecodeMs: timesSorted.length ? round(percentile(timesSorted, 0.5), 1) : null,
    p95DecodeMs: timesSorted.length ? round(percentile(timesSorted, 0.95), 1) : null,
    totalDecodeEvents: events.length,
    avgDetectionsPerFrame: frameList.length ? round(events.length / frameList.length, 2) : 0,
    maxDetectionsPerFrame: framesWithEvents.reduce((m, f) => Math.max(m, f.count), 0),
    targetsTotal: targets.length, targetsRead: targetsRead.length,
    recall: targets.length ? round(targetsRead.length / targets.length, 4) : null,
    distractorsTotal: distractors.length, distractorsRead: distractorsRead.length,
    knownCodesTotal: gt.barcodes.length,
    knownCodesRead: new Set(events.filter((e) => e.known).map((e) => e.barcodeId)).size,
    falseReadEvents: falseEvents,
    falseReadDistinct: falseReads.length,
    falseReadRate: events.length ? round(falseEvents / events.length, 4) : 0,
    firstTargetReadT: firstTargetT == null ? null : round(firstTargetT, 2),
    allTargetsReadT: allTargetsT == null ? null : round(allTargetsT, 2),
    medianFirstReadDelayS: delays.length ? round(percentile(delays, 0.5), 2) : null,
    p95FirstReadDelayS: delays.length ? round(percentile(delays, 0.95), 2) : null,
    targets, distractors, falseReads, scenarios,
    missedTargetIds: targets.filter((t) => !t.read).map((t) => t.id),
    events, frames: framesWithEvents,
    firstReadsByScenario: Object.fromEntries(scenarios.map((s) => [s.name, s.firstTargetReadT])),
  };
}

/** Build the complete JSON data object that backs the HTML report. */
export function buildReportData({ gt, session, source, sdkInfo, sampleIntervalMs, runtime = {} }) {
  const enabled = { dynamsoft: session.enabled?.dynamsoft !== false, scandit: session.enabled?.scandit !== false };
  const dynamsoft = enabled.dynamsoft ? scoreDecoder(gt, session.frames.dynamsoft, { sourceType: session.sourceType }) : null;
  const scandit = enabled.scandit ? scoreDecoder(gt, session.frames.scandit, { sourceType: session.sourceType }) : null;
  const duration = session.endMediaT != null && session.startMediaT != null ? round(session.endMediaT - session.startMediaT, 2) : null;
  const nativeLive = !!session.nativeLive;
  const decBlock = (meta, score, isEnabled) => isEnabled
    ? { ...meta, ran: true, summary: stripDecoderForJson(score) }
    : { ...meta, ran: false, summary: null };
  const notes = nativeLive
    ? [
      "Live / Camera mode uses each SDK's native video-stream pipeline and callbacks: Dynamsoft CameraEnhancer + CaptureVisionRouter.startCapturing → onCapturedResultReceived; Scandit Camera frame source + BarcodeBatch → didUpdateSession. No snapshot canvas is decoded by either SDK in this mode.",
      "Callback updates per SDK are recorded as frames (including zero-detection captured frames, which clear the previous overlay). Each SDK consumes its own camera stream, so update cadence and frame timing are not frame-locked between engines; framesAnalyzed counts callback updates delivered by each SDK.",
      "Decode latency is not measured in native stream mode (shown as —); timestamps are run-relative seconds from the start of the live session.",
      "Text matching normalizes GS1 separators, HRI parentheses, spaces and known text_alt forms (e.g. UPC-A/Codabar leading variants).",
    ]
    : [
      "Both SDKs were initialized with their official Web SDK bundles and run concurrently on the same frame snapshots.",
      "Video/live runs are sampled (see sampleIntervalMs and framesAnalyzed); they are an interactive comparison, not a frame-exhaustive lab benchmark.",
      "Decode latency is wall-clock time while both SDKs share the same browser CPU; treat it as a relative/interactive signal.",
      "Text matching normalizes GS1 separators, HRI parentheses, spaces and known text_alt forms (e.g. UPC-A/Codabar leading variants).",
    ];
  return {
    schema: "orvmb-compare-report/1.0",
    tool: { name: "ORVMB Compare Lab", version: APP_VERSION },
    generatedAt: new Date().toISOString(),
    title: "Dynamsoft vs Scandit — Barcode Comparison Report",
    enabled,
    source: {
      type: session.sourceType, name: session.sourceName,
      nativeLive,
      width: source.width ?? null, height: source.height ?? null,
      fps: source.fps ?? null, durationS: source.durationS ?? null,
      startMediaT: session.startMediaT ?? null, endMediaT: session.endMediaT ?? null,
      analyzedSpanS: duration, endReason: session.endReason || null,
    },
    groundTruth: {
      name: gt.sourceName, format: gt.format, title: gt.title,
      targets: gt.targets.length, distractors: gt.distractors.length,
      totalBarcodes: gt.barcodes.length,
      hasFrameBoxes: !!gt.frames,
      scenarios: (gt.segments || []).map((s) => ({ name: s.name, startS: round(s.startS, 2), endS: round(s.endS, 2) })),
    },
    method: {
      sampleIntervalMs: nativeLive ? null : sampleIntervalMs,
      samplingMode: nativeLive ? "native stream callbacks" : "snapshot sampling",
      nativeLive,
      enabledSdks: enabled,
      framesAnalyzed: { dynamsoft: dynamsoft ? dynamsoft.framesProcessed : 0, scandit: scandit ? scandit.framesProcessed : 0 },
      decodersRunConcurrently: enabled.dynamsoft && enabled.scandit,
      decoderOrder: nativeLive
        ? (enabled.dynamsoft && enabled.scandit
          ? "each SDK consumes its own native camera stream + callback (Dynamsoft CameraEnhancer / CaptureVisionRouter; Scandit Camera / BarcodeBatch); no shared snapshots"
          : (enabled.dynamsoft ? "Dynamsoft only (CameraEnhancer + CaptureVisionRouter native callbacks; Scandit disabled for this session)" : (enabled.scandit ? "Scandit only (Camera + BarcodeBatch native callbacks; Dynamsoft disabled for this session)" : "no SDK enabled")))
        : (enabled.dynamsoft && enabled.scandit
          ? "parallel (Promise.allSettled) on the same snapshot"
          : (enabled.dynamsoft ? "Dynamsoft only (Scandit disabled for this session)" : (enabled.scandit ? "Scandit only (Dynamsoft disabled for this session)" : "no SDK enabled"))),
      dbrTemplate: sdkInfo.dynamsoft.template || "ReadBarcodes_Default",
      versions: { dynamsoft: sdkInfo.dynamsoft.version || null, scandit: sdkInfo.scandit.version || null },
      runtime: {
        userAgent: runtime.userAgent || null,
        hardwareConcurrency: runtime.hardwareConcurrency ?? null,
        capturedAt: new Date().toISOString(),
      },
      notes,
    },
    comparison: {
      dynamsoft: decBlock({ name: "Dynamsoft Barcode Reader", short: "Dynamsoft", color: "#f59e0b" }, dynamsoft, enabled.dynamsoft),
      scandit: decBlock({ name: "Scandit Data Capture", short: "Scandit", color: "#5b9dff" }, scandit, enabled.scandit),
    },
    perTarget: buildPerTargetTable(gt, dynamsoft, scandit, enabled),
    perScenario: (gt.segments || []).map((seg) => ({
      name: seg.name, startS: round(seg.startS, 2), endS: round(seg.endS, 2),
      dynamsoft: dynamsoft ? (dynamsoft.scenarios.find((s) => s.name === seg.name) || null) : null,
      scandit: scandit ? (scandit.scenarios.find((s) => s.name === seg.name) || null) : null,
    })),
  };
}

function stripDecoderForJson(score) {
  // Keep events in JSON (for reproducibility) but drop duplicated frame wrappers.
  return { ...score, events: score.events.map((e) => ({ t: e.t, frameIndex: e.frameIndex, text: e.text, format: e.format, known: e.known, barcodeId: e.barcodeId, role: e.role, decodeMs: e.decodeMs })) };
}

function buildPerTargetTable(gt, dyn, snd, enabled = { dynamsoft: true, scandit: true }) {
  const dById = new Map((dyn?.targets || []).map((t) => [t.id, t]));
  const sById = new Map((snd?.targets || []).map((t) => [t.id, t]));
  return gt.targets.map((b) => {
    const d = dById.get(b.id), s = sById.get(b.id);
    return {
      id: b.id, text: b.text, format: b.format, scenario: b.scenario || null,
      firstVisibleT: b.firstVisibleT ?? null,
      dynamsoft: { read: d?.read || false, firstT: d?.firstT ?? null, delayS: d?.delayS ?? null, count: d?.count || 0, hitFormat: d?.hitFormat || null },
      scandit: { read: s?.read || false, firstT: s?.firstT ?? null, delayS: s?.delayS ?? null, count: s?.count || 0, hitFormat: s?.hitFormat || null },
    };
  });
}

/** Small helper for UI: classify a single latest-frame detection against the GT. */
export function classifyDetection(gt, det) {
  if (!gt) return { cls: "neutral", label: canonicalFormat(det.formatRaw || det.format) };
  const b = matchGT(gt, det.text);
  if (!b) return { cls: "false", label: "Not in GT", barcode: null };
  return { cls: b.role === "target" ? "target" : "distractor", label: b.role === "target" ? "Target" : "Distractor", barcode: b };
}

/** Short UI note about a loaded ground truth. */
export function describeGT(gt) {
  if (!gt) return "";
  const parts = [];
  parts.push(`${gt.targets.length} target${gt.targets.length === 1 ? "" : "s"}`);
  if (gt.distractors.length) parts.push(`${gt.distractors.length} distractor${gt.distractors.length === 1 ? "" : "s"}`);
  if (gt.segments.length) parts.push(`${gt.segments.length} scenario${gt.segments.length === 1 ? "" : "s"}`);
  if (gt.frames) parts.push("frame boxes");
  else if (gt.formatKind === "orvmb") parts.push("no frame boxes");
  return parts.join(" · ");
}
