/** Self-contained HTML report builder + download helpers (no external network assets). */

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
const pct = (v, d = 1) => (v == null ? "—" : `${(v * 100).toFixed(d)}%`);
const num = (v, d = 1) => (v == null || !Number.isFinite(Number(v)) ? "—" : Number(v).toFixed(d));
const sec = (v, d = 2) => (v == null ? "—" : `${Number(v).toFixed(d)} s`);
const msNum = (v) => (v == null ? "—" : `${Number(v).toFixed(1)} ms`);

function fmtDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return esc(iso);
  return d.toLocaleString("en-US", { year: "numeric", month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function deltaClass(a, b, higherIsBetter) {
  if (a == null || b == null || a === b) return ["", ""];
  const aBetter = higherIsBetter ? a > b : a < b;
  return aBetter ? ["better", "worse"] : ["worse", "better"];
}

function markdownishText(text) {
  return esc(String(text ?? "").replace(/\u001d/g, "<GS>").replace(/\u001e/g, "<RS>"));
}

function comparisonRows(d, s) {
  const defs = [
    { key: "targetsRead", label: "Targets read", hint: "out of total targets", fmt: (v, dec) => `${v ?? "—"} / ${dec.targetsTotal ?? "—"}`, val: (x) => x.targetsRead, higher: true },
    { key: "recall", label: "Target recall", hint: "higher is better", fmt: (v) => pct(v), val: (x) => x.recall, higher: true },
    { key: "distractorsRead", label: "Known distractors read", hint: "unintended scans, lower is better", fmt: (v, dec) => `${v ?? "—"} / ${dec.distractorsTotal ?? "—"}`, val: (x) => x.distractorsTotal ? x.distractorsRead : null, higher: false },
    { key: "falseReadEvents", label: "False-read events", hint: "outputs matching no GT code, lower is better", fmt: (v) => String(v ?? "—"), val: (x) => x.falseReadEvents, higher: false },
    { key: "falseReadDistinct", label: "Distinct false texts", hint: "lower is better", fmt: (v) => String(v ?? "—"), val: (x) => x.falseReadDistinct, higher: false },
    { key: "falseReadRate", label: "False-read share of events", hint: "false events / all events, lower is better", fmt: (v) => pct(v, 2), val: (x) => x.totalDecodeEvents ? x.falseReadRate : null, higher: false },
    { key: "medianFirstReadDelayS", label: "Median first-read delay", hint: "vs first visible frame, lower is better", fmt: (v) => v == null ? "—" : `${num(v, 2)} s`, val: (x) => x.medianFirstReadDelayS, higher: false },
    { key: "firstTargetReadT", label: "First target read at", hint: "media / run time, lower is better", fmt: (v) => sec(v), val: (x) => x.firstTargetReadT, higher: false },
    { key: "allTargetsReadT", label: "All targets read by", hint: "lower is better; — if incomplete", fmt: (v) => sec(v), val: (x) => x.allTargetsReadT, higher: false },
    { key: "avgDecodeMs", label: "Mean decode time", hint: "per processed frame, lower is better", fmt: (v) => msNum(v), val: (x) => x.avgDecodeMs, higher: false },
    { key: "medianDecodeMs", label: "Median decode time", hint: "lower is better", fmt: (v) => msNum(v), val: (x) => x.medianDecodeMs, higher: false },
    { key: "p95DecodeMs", label: "P95 decode time", hint: "lower is better", fmt: (v) => msNum(v), val: (x) => x.p95DecodeMs, higher: false },
    { key: "framesProcessed", label: "Frames analyzed", hint: "informational", fmt: (v) => String(v ?? "—"), val: () => null, higher: true },
    { key: "avgDetectionsPerFrame", label: "Detections per frame", hint: "mean, informational", fmt: (v) => num(v, 2), val: () => null, higher: true },
  ];
  return defs.map((def) => {
    const dv = d ? d[def.key] : null, sv = s ? s[def.key] : null;
    let dc = "", sc = "";
    if (d && s && def.val(d) != null && def.val(s) != null) [dc, sc] = deltaClass(def.val(d), def.val(s), def.higher);
    const dCell = d ? esc(def.fmt(dv, d)) : "— not run";
    const sCell = s ? esc(def.fmt(sv, s)) : "— not run";
    return `<tr><th>${esc(def.label)}<small>${esc(def.hint)}</small></th>
      <td class="dyn ${dc}">${dCell}</td><td class="snd ${sc}">${sCell}</td></tr>`;
  }).join("");
}

function verdictLine(d, s, enabled) {
  const en = enabled || { dynamsoft: true, scandit: true };
  if (!en.dynamsoft || !en.scandit) {
    if (!en.dynamsoft && !en.scandit) return "No SDK was enabled for this session. Enable Dynamsoft and/or Scandit and run again.";
    const name = en.dynamsoft ? "Dynamsoft Barcode Reader" : "Scandit Data Capture";
    const other = en.dynamsoft ? "Scandit Data Capture" : "Dynamsoft Barcode Reader";
    const x = en.dynamsoft ? d : s;
    const extra = x.falseReadEvents ? ` False reads: ${x.falseReadEvents}.` : " No false reads observed.";
    return `Only <strong>${esc(name)}</strong> was enabled for this run. It read ${x.targetsRead}/${x.targetsTotal} ground-truth targets (${pct(x.recall)}) in ${x.framesProcessed} frame${x.framesProcessed === 1 ? "" : "s"}. ${esc(other)} was not run.${extra}`;
  }
  const dt = d.targetsTotal ?? 0, st = s.targetsTotal ?? 0;
  if (d.targetsRead === s.targetsRead) {
    return `Both SDKs read ${s.targetsRead}/${st} ground-truth targets. See false reads, timing and per-scenario results below.`;
  }
  const [hi, lo] = s.targetsRead > d.targetsRead ? [s, d] : [d, s];
  return `Higher target recall: <strong>${esc(hi === d ? "Dynamsoft" : "Scandit")}</strong> read ${hi.targetsRead}/${st} (${pct(hi.recall)}) vs ${esc(lo === d ? "Dynamsoft" : "Scandit")} ${lo.targetsRead}/${dt} (${pct(lo.recall)}). False reads: Dynamsoft ${d.falseReadEvents}, Scandit ${s.falseReadEvents}.`;
}

function perTargetTable(data) {
  const en = data.enabled || { dynamsoft: true, scandit: true };
  const rows = data.perTarget.map((r) => {
    const cell = (c) => c.read
      ? `<span class="yes">✓</span> <b>${sec(c.firstT)}</b>${c.delayS != null ? ` <small>(+${num(c.delayS, 2)} s vs first visible)</small>` : ""}${c.count > 1 ? ` <small>×${c.count}</small>` : ""}`
      : `<span class="no">— missed</span>`;
    const sideCell = (key, c) => {
      if (!en[key]) return `<td class="muted">not run</td>`;
      return `<td class="${c.read ? "cell-ok" : "cell-miss"}">${cell(c)}</td>`;
    };
    return `<tr>
      <td>${esc(r.scenario || "—")}</td><td class="mono">${esc(r.id)}</td><td>${esc(r.format)}</td>
      <td class="mono payload">${markdownishText(r.text)}</td>
      ${sideCell("dynamsoft", r.dynamsoft)}
      ${sideCell("scandit", r.scandit)}</tr>`;
  }).join("");
  return `<table class="data"><thead><tr><th>Scenario</th><th>ID</th><th>Format</th><th>Expected payload</th><th>Dynamsoft</th><th>Scandit</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function scenarioTable(data) {
  if (!data.perScenario?.length) return "";
  const en = data.enabled || { dynamsoft: true, scandit: true };
  const targetCell = (x) => x ? `${x.targetsRead ?? "—"} / ${x.targetsTotal ?? "—"} <small>(${pct(x.recall)})</small>` : `<span class="muted">not run</span>`;
  const rows = data.perScenario.map((s) => {
    const d = s.dynamsoft, n = s.scandit;
    const fr = (d ? d.falseReadEvents : null);
    const fr2 = (n ? n.falseReadEvents : null);
    const avg = `${d ? msNum(d.avgDecodeMs) : "off"} / ${n ? msNum(n.avgDecodeMs) : "off"}`;
    const miss = [];
    if (d) miss.push(`<div><b>D</b> ${d.missedIds?.length ? esc(d.missedIds.join(", ")) : "—"}</div>`);
    if (n) miss.push(`<div><b>S</b> ${n.missedIds?.length ? esc(n.missedIds.join(", ")) : "—"}</div>`);
    return `<tr><td><div>${esc(s.name)}</div><small>${num(s.startS, 1)}–${num(s.endS, 1)} s</small></td>
      <td>${targetCell(d)}</td>
      <td>${targetCell(n)}</td>
      <td>${d ? fr : "off"} / ${n ? fr2 : "off"}</td>
      <td>${avg}</td>
      <td class="mono small">${miss.join("") || "—"}</td></tr>`;
  }).join("");
  return `<h2>Scenario breakdown</h2>
    <table class="data compact"><thead><tr><th>Scenario</th><th>Dynamsoft targets</th><th>Scandit targets</th><th>False reads<br><small>Dyn / Snd</small></th><th>Avg decode<br><small>Dyn / Snd</small></th><th>Missed targets</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function falseReadsBlock(data) {
  const block = (dec, cls) => {
    const name = dec.short;
    if (dec.ran === false || !dec.summary) return `<div class="fr-col"><h3 class="${cls}">${esc(name)}</h3><p class="muted">Not enabled for this session — no data.</p></div>`;
    const summary = dec.summary;
    if (!summary.falseReads.length) return `<div class="fr-col"><h3 class="${cls}">${esc(name)}</h3><p class="muted">No false reads observed in the analyzed frames.</p></div>`;
    const items = summary.falseReads.map((f) => `<li><code>${markdownishText(f.text)}</code><span>${esc(f.format)} · ×${f.count} · first at ${sec(f.firstT, 2)}</span></li>`).join("");
    return `<div class="fr-col"><h3 class="${cls}">${esc(name)} <small>${summary.falseReadEvents} event${summary.falseReadEvents === 1 ? "" : "s"} · ${summary.falseReadDistinct} distinct</small></h3><ul class="false-list">${items}</ul></div>`;
  };
  return `<h2>False reads <small>(outputs that match no known code in the ground truth)</small></h2>
    <div class="fr-grid">${block(data.comparison.dynamsoft, "dyn")}${block(data.comparison.scandit, "snd")}</div>`;
}

function methodBlock(data) {
  const m = data.method, s = data.source, gt = data.groundTruth;
  const en = data.enabled || { dynamsoft: true, scandit: true };
  const enabledText = [en.dynamsoft ? "Dynamsoft" : null, en.scandit ? "Scandit" : null].filter(Boolean).join(" + ") || "none";
  const native = !!s.nativeLive || m.samplingMode === "native stream callbacks";
  const execution = native
    ? `${m.decoderOrder || "—"}. Decode latency is not measured in native stream callback mode.`
    : `${m.decoderOrder || "—"}${m.decodersRunConcurrently ? " — latency is shared-CPU wall-clock decode call time." : " — latency is wall-clock decode call time."}`;
  const rows = [
    ["Source", `${s.name} · ${s.type}${native ? " (native stream callbacks)" : ""}${s.width ? ` · ${s.width}×${s.height}` : ""}${s.fps ? ` · ${s.fps} fps` : ""}`],
    ["Enabled SDKs", enabledText],
    ["Media time analyzed", `${num(s.startMediaT, 2)}–${num(s.endMediaT, 2)} s${s.analyzedSpanS != null ? ` (${num(s.analyzedSpanS, 2)} s span)` : ""} · end reason: ${s.endReason || "—"}`],
    ["Ground truth", `${gt.name} · ${gt.format} · ${gt.targets} targets${gt.distractors ? ` + ${gt.distractors} distractors` : ""}${gt.hasFrameBoxes ? " · per-frame boxes" : ""}`],
    [native ? "Callback updates recorded" : "Frames analyzed", `Dynamsoft ${m.framesAnalyzed.dynamsoft}${en.dynamsoft ? "" : " (not run)"} · Scandit ${m.framesAnalyzed.scandit}${en.scandit ? "" : " (not run)"}`],
    [native ? "Sampling" : "Sampling interval (target)", native ? "Native camera pipeline callbacks (no snapshot sampling)" : `${m.sampleIntervalMs} ms`],
    ["Execution", execution],
    ["Dynamsoft", `Barcode Reader Web bundle ${m.versions.dynamsoft || "—"} · template ${m.dbrTemplate}${native ? " · CameraEnhancer + CaptureVisionRouter.startCapturing → onCapturedResultReceived" : ""}${en.dynamsoft ? "" : " · disabled for this session"}`],
    ["Scandit", `Data Capture SDK Web ${m.versions.scandit || "—"} · BarcodeBatch (MatrixScan) on ${native ? "Camera frame source → didUpdateSession" : "ImageFrameSource"}${en.scandit ? "" : " · disabled for this session"}`],
    ["Browser", m.runtime.userAgent || "—"],
    ["Generated", fmtDate(data.generatedAt)],
  ];
  const notes = (m.notes || []).map((n) => `<li>${esc(n)}</li>`).join("");
  return `<h2>Method &amp; configuration</h2>
    <table class="meta">${rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join("")}</table>
    <div class="notes"><b>How to read this report</b><ul>${notes}</ul></div>`;
}

export function buildReportHtml(data) {
  const d = data.comparison.dynamsoft, s = data.comparison.scandit;
  const ds = d.summary, ss = s.summary;
  const en = data.enabled || { dynamsoft: d.ran !== false, scandit: s.ran !== false };
  const g = data.groundTruth, src = data.source, m = data.method;
  const enabledText = [en.dynamsoft ? "Dynamsoft" : null, en.scandit ? "Scandit" : null].filter(Boolean).join(" + ") || "none";
  const card = (dec, cls) => {
    if (dec.ran === false || !dec.summary) {
      return `<div class="dec-card ${cls} dec-off">
        <div class="dec-name"><span class="dot"></span>${esc(dec.name)}</div>
        <div class="big off">Not run</div>
        <div class="card-sub">Disabled for this session (checkbox off) — enable it in the panel header and run again to compare.</div>
      </div>`;
    }
    const summary = dec.summary;
    return `<div class="dec-card ${cls}">
      <div class="dec-name"><span class="dot"></span>${esc(dec.name)}</div>
      <div class="big">${pct(summary.recall)}<small>target recall</small></div>
      <div class="card-sub">${summary.targetsRead} / ${summary.targetsTotal} targets read${summary.distractorsTotal ? ` · ${summary.distractorsRead} / ${summary.distractorsTotal} distractors` : ""}</div>
      <div class="mini-grid">
        <div><b>${summary.falseReadEvents}</b><span>false reads</span></div>
        <div><b>${msNum(summary.avgDecodeMs)}</b><span>mean decode</span></div>
        <div><b>${summary.medianFirstReadDelayS == null ? "—" : num(summary.medianFirstReadDelayS, 2) + " s"}</b><span>median first-read delay</span></div>
        <div><b>${summary.framesProcessed}</b><span>frames analyzed</span></div>
      </div>
    </div>`;
  };
  const date = new Date(data.generatedAt);
  const generated = Number.isNaN(date.getTime()) ? data.generatedAt : date.toISOString();
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(data.title)} — ${esc(src.name)}</title>
<style>
  :root { --ink:#0f172a; --muted:#5b6b7f; --line:#dbe3ec; --bg:#f3f6fa; --paper:#ffffff; --dyn:#c2710c; --dyn-bg:#fff4df; --snd:#245fd6; --snd-bg:#eaf1ff; --ok:#15803d; --ok-bg:#ecfdf3; --bad:#b91c1c; --bad-bg:#fef2f2; }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--ink); font:14px/1.5 Inter, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
  .page { max-width:1180px; margin:0 auto; padding:28px 28px 48px; }
  header.top { display:flex; justify-content:space-between; gap:24px; align-items:flex-start; padding-bottom:18px; border-bottom:2px solid var(--ink); }
  .brand { font-weight:800; letter-spacing:.12em; font-size:12px; color:var(--muted); text-transform:uppercase; }
  h1 { margin:6px 0 4px; font-size:30px; line-height:1.15; letter-spacing:-.02em; }
  .sub { color:var(--muted); font-size:14px; }
  .stamp { text-align:right; font-size:12px; color:var(--muted); white-space:nowrap; }
  .stamp b { display:block; color:var(--ink); font-size:13px; }
  .chips { display:flex; flex-wrap:wrap; gap:8px; margin:16px 0 0; }
  .chip { background:var(--paper); border:1px solid var(--line); border-radius:999px; padding:4px 11px; font-size:12px; color:#334155; }
  .chip b { color:var(--ink); }
  .verdict { margin:18px 0 0; padding:12px 16px; border-left:4px solid var(--ink); background:var(--paper); border-radius:0 8px 8px 0; font-size:14px; }
  .cards { display:grid; grid-template-columns:1fr 1fr; gap:16px; margin:18px 0 4px; }
  .dec-card { background:var(--paper); border:1px solid var(--line); border-radius:14px; padding:18px 20px 16px; border-top:4px solid; }
  .dec-card.dyn { border-top-color:var(--dyn); background:linear-gradient(180deg,var(--dyn-bg),var(--paper) 90px); }
  .dec-card.snd { border-top-color:var(--snd); background:linear-gradient(180deg,var(--snd-bg),var(--paper) 90px); }
  .dec-card.dec-off { border-top-color:#94a3b8; background:repeating-linear-gradient(135deg,#f8fafc,#f8fafc 10px,#f1f5f9 10px,#f1f5f9 20px); }
  .dec-card.dec-off .dec-name { color:#64748b; } .dec-card.dec-off .big.off { color:#64748b; font-size:34px; margin-top:18px; } .dec-card.dec-off .card-sub { max-width:420px; }
  .dec-name { font-weight:700; font-size:15px; display:flex; align-items:center; gap:8px; }
  .dec-name .dot { width:9px; height:9px; border-radius:50%; background:currentColor; display:inline-block; }
  .dyn .dec-name, h3.dyn { color:var(--dyn); } .snd .dec-name, h3.snd { color:var(--snd); }
  .big { font-size:48px; font-weight:800; letter-spacing:-.03em; line-height:1.1; margin-top:10px; }
  .big small { font-size:13px; font-weight:600; color:var(--muted); letter-spacing:0; margin-left:8px; }
  .card-sub { color:var(--muted); font-size:13px; margin-top:2px; }
  .mini-grid { display:grid; grid-template-columns:repeat(4,1fr); gap:10px; margin-top:16px; border-top:1px solid var(--line); padding-top:12px; }
  .mini-grid div b { display:block; font-size:18px; font-weight:800; } .mini-grid div span { font-size:11px; color:var(--muted); text-transform:uppercase; letter-spacing:.04em; }
  h2 { margin:30px 0 10px; font-size:18px; letter-spacing:-.01em; } h2 small { font-weight:500; color:var(--muted); font-size:12px; }
  table { width:100%; border-collapse:collapse; background:var(--paper); border:1px solid var(--line); border-radius:10px; overflow:hidden; }
  table.data th, table.data td { padding:8px 10px; border-bottom:1px solid var(--line); text-align:left; vertical-align:top; font-size:12.5px; }
  table.data thead th { background:#eef2f7; font-size:11px; text-transform:uppercase; letter-spacing:.05em; color:#475569; }
  table.data tr:last-child td { border-bottom:none; }
  table.compare th { width:47%; font-weight:600; padding:9px 12px; border-bottom:1px solid var(--line); text-align:left; background:var(--paper); }
  table.compare th small { display:block; font-weight:400; color:var(--muted); font-size:11px; }
  table.compare td { padding:9px 12px; border-bottom:1px solid var(--line); font-weight:700; font-size:14px; border-left:1px solid var(--line); width:26.5%; }
  table.compare td.dyn { color:var(--dyn); } table.compare td.snd { color:var(--snd); }
  table.compare td.better { background:var(--ok-bg); box-shadow:inset 4px 0 0 var(--ok); }
  table.compare td.worse { color:#64748b; }
  table.meta { border:none; background:transparent; } table.meta th { text-align:left; width:190px; padding:5px 12px 5px 0; font-size:12px; color:var(--muted); font-weight:600; vertical-align:top; border-bottom:1px solid var(--line); }
  table.meta td { padding:5px 0; font-size:12.5px; border-bottom:1px solid var(--line); word-break:break-word; }
  .mono, code { font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; }
  .payload { word-break:break-all; max-width:340px; font-size:12px; }
  .small { font-size:11px; color:var(--muted); } td small { color:var(--muted); font-weight:400; }
  .yes { color:var(--ok); font-weight:800; } .no { color:var(--bad); font-weight:600; }
  .cell-ok { background:#f6fef9; } .cell-miss { background:#fff7f7; }
  .fr-grid { display:grid; grid-template-columns:1fr 1fr; gap:16px; }
  .fr-col { background:var(--paper); border:1px solid var(--line); border-radius:10px; padding:12px 16px; }
  .fr-col h3 { margin:0 0 8px; font-size:13px; } .fr-col h3 small { color:var(--muted); font-weight:500; margin-left:4px; }
  .fr-col p { margin:4px 0; }
  ul.false-list { margin:0; padding:0; list-style:none; } ul.false-list li { padding:6px 0; border-top:1px dashed var(--line); display:flex; flex-direction:column; gap:2px; }
  ul.false-list code { font-size:12px; word-break:break-all; } ul.false-list span { font-size:11px; color:var(--muted); }
  .muted { color:var(--muted); font-size:12px; }
  .notes { margin-top:14px; background:#eef2f7; border-radius:10px; padding:12px 16px; font-size:12px; color:#334155; }
  .notes ul { margin:6px 0 0; padding-left:18px; } .notes li { margin:3px 0; }
  footer { margin-top:28px; padding-top:12px; border-top:1px solid var(--line); display:flex; justify-content:space-between; gap:16px; color:var(--muted); font-size:11px; flex-wrap:wrap; }
  @media (max-width:820px) { .cards, .fr-grid { grid-template-columns:1fr; } .page { padding:16px; } header.top { flex-direction:column; } .stamp { text-align:left; } table.compare th { width:40%; } }
  @media print { body { background:#fff; } .page { max-width:none; padding:0; } .dec-card, table, .fr-col { break-inside:avoid; } h2 { break-after:avoid; } }
</style>
</head>
<body>
<div class="page">
  <header class="top">
    <div>
      <div class="brand">ORVMB Compare Lab · Dynamsoft vs Scandit</div>
      <h1>${esc(data.title)}</h1>
      <div class="sub">${esc(src.name)} · ${esc(src.type)}${src.width ? ` · ${src.width}×${src.height}` : ""}${src.fps ? ` · ${src.fps} fps` : ""}</div>
    </div>
    <div class="stamp"><b>Generated ${fmtDate(data.generatedAt)}</b>ORVMB Compare Lab v${esc(data.tool.version)} · schema ${esc(data.schema)}</div>
  </header>
  <div class="chips">
    <span class="chip">Enabled for this run: <b>${esc(enabledText)}</b></span>
    <span class="chip"><b>${g.targets}</b> GT targets${g.distractors ? ` + <b>${g.distractors}</b> distractors` : ""}</span>
    <span class="chip">Ground truth: <b>${esc(g.name)}</b> (${esc(g.format)})</span>
    <span class="chip">${(src.nativeLive || m.samplingMode === "native stream callbacks") ? "Callback updates" : "Frames"}: <b>${en.dynamsoft ? m.framesAnalyzed.dynamsoft : "off"}</b> Dynamsoft / <b>${en.scandit ? m.framesAnalyzed.scandit : "off"}</b> Scandit</span>
    <span class="chip">${(src.nativeLive || m.samplingMode === "native stream callbacks") ? "Pipeline: <b>native camera stream callbacks</b>" : `Sampling target: <b>${esc(m.sampleIntervalMs)} ms</b>`}</span>
    <span class="chip">Dynamsoft <b>${esc(m.versions.dynamsoft || "—")}</b>${en.dynamsoft ? "" : " (off)"} · Scandit <b>${esc(m.versions.scandit || "—")}</b>${en.scandit ? "" : " (off)"}</span>
  </div>
  <div class="verdict">${verdictLine(ds, ss, en)}</div>
  <div class="cards">${card(d, "dyn")}${card(s, "snd")}</div>

  <h2>Head-to-head</h2>
  <table class="compare"><thead><tr><th>Metric</th><th>Dynamsoft Barcode Reader</th><th>Scandit Data Capture</th></tr></thead>
  <tbody>${comparisonRows(ds, ss)}</tbody></table>

  ${scenarioTable(data)}

  <h2>Per-target results <small>(${data.perTarget.length} required targets; ✓ read, — missed; timestamps are media / run seconds)</small></h2>
  ${perTargetTable(data)}

  ${falseReadsBlock(data)}

  ${methodBlock(data)}

  <footer>
    <span>Generated by ORVMB Compare Lab v${esc(data.tool.version)} · local interactive comparison report.</span>
    <span>Use Download HTML / Download JSON in the app to keep a machine-readable copy. Keep raw settings and the ground truth when sharing results.</span>
  </footer>
</div>
</body>
</html>`;
}

export function reportStem(data) {
  const base = String(data.source?.name || "comparison").replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9._-]+/g, "_");
  return `report_${base}_${data.source?.type || "run"}`;
}

export function downloadText(filename, text, mime = "text/plain;charset=utf-8") {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
