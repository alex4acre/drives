// SPDX-License-Identifier: MIT
// Oscilloscope over several drives (user 2026-11-08): each axis records up to 4 signals with the drive's own
// oscilloscope; the first axis (the lead) holds the trigger, the app triggers the others when the lead has triggered
// (P-0-0136) and puts every trace on one time axis by the drives' trigger times (P-0-0035.0.1). The backend runs the
// recording (app/scope.py: POST/GET/DELETE /scope, POST /scope/trigger, GET /scope/recording); this page sets it up,
// in its own browser window (/drivesapp/scope, own ctrlX sidebar entry, user 2026-11-08). The drives hold the setup: the page reads every
// axis's channels (P-0-0023/0024/0147/0148) when it opens and when its window gets the focus again, writes a changed
// channel at once, and "Add to oscilloscope" (right-click a parameter in the main window, scAddFromDrive) writes the
// signal into the axis's first free channel. Trigger and recording settings come from the lead's drive when the page opens.
// shows its state and draws the result: every channel in one uPlot chart (www/lib/uplot, each channel its own scale, box
// and wheel zoom, channels on/off), time 0 = the lead's trigger, cursors A and B with Δt, values and min/max/mean between
// them, saved recordings.
// Uses el/api/banner/$ (app.js, framework), gb/tRow/deGrid (de.js), deOpenBox/fmtTime/deSelectRow (pages-tools.js), uPlot.

"use strict";

const SCO = {
  axes: [],              // [{ drive, sub, label, signals: [4 IDNs, "S-0-0000" = off] }]; [0] = lead
  trig: { signal: "manual", level: "0", edge: 1, mask: "" },
  trigFmt: null,         // the trigger signal's { format, decimals, length, unit } (scTrigFormat)
  dt_us: 1000, values: 2000, after: 1000,
  sigs: {},              // "drive/sub" -> [IDN] (P-0-0149 of the axis)
  job: { state: "idle" },
  rec: null,             // version 2: { t_from_ms, t_to_ms, channels: [{ axis, channel, signal, name, unit, dt_us, t0_ms, values }] }
  cur: { A: null, B: null, place: "A", hover: null },
  plot: null,            // the uPlot chart
  view: {},              // { rec, hide: Set of channel indexes, yaxis, x, y }: zoom and choices for the recording shown
  cells: [],             // the table's Value cells
  gen: 0,
};
const SC_OFF = "S-0-0000";
const SC_RUNNING = ["setup", "armed", "triggered"];
const SC_GAP_MS = 300;   // the other drives are triggered up to ~0.3 s after the lead: they need that much "before"
const scKey = (a) => a.drive + "/" + a.sub;
const scSigName = (idn) => (idn === SC_OFF ? "– off –" : `${idn} ${S.catalog.names[full(idn)] || ""}`.trim());

function scAxisLabel(drv, ax) {
  return `${ax.name} · ${drv.deviceType || drv.id}${drv.serialNumber ? " " + drv.serialNumber : ""}`;
}

function scAllAxes() {
  const out = [];
  for (const drv of S.drives || []) for (const ax of drv.axes || []) out.push({ drive: drv.id, sub: ax.id, label: scAxisLabel(drv, ax) });
  return out;
}

async function scSignals(a) {
  const k = scKey(a);
  if (!SCO.sigs[k]) {
    const ps = await api("GET", axisUrl(a.drive, a.sub) + "/params?idns=P-0-0149");
    const v = ps[0] && !ps[0].error ? String(ps[0].value || "") : "";
    SCO.sigs[k] = v.split(/[\s,;]+/).filter((x) => /^[SP]-\d-\d{4}/.test(x));
    if (!SCO.sigs[k].length) throw new Error(`${a.label}: no signal list (P-0-0149) ${ps[0] && ps[0].error ? "– " + ps[0].error : ""}`);
  }
  return SCO.sigs[k];
}

// --- settings stay for this viewer (layout, signals), never needed ----------------------------------------------------

function scSave() {
  if (SCO.axes[0]) SCO.leadKey = scKey(SCO.axes[0]);
  try {
    localStorage.setItem("de-scope", JSON.stringify({ lead: SCO.leadKey, trig: SCO.trig, dt_us: SCO.dt_us, values: SCO.values, after: SCO.after }));
  } catch (e) { /* no storage */ }
}

function scLoad() {
  try {
    const s = JSON.parse(localStorage.getItem("de-scope") || "null");
    if (!s) return;
    for (const k of ["trig", "dt_us", "values", "after"]) if (s[k] !== undefined) SCO[k] = s[k];
    SCO.leadKey = s.lead || (Array.isArray(s.axes) && s.axes[0] ? scKey(s.axes[0]) : null);
  } catch (e) { /* none */ }
}

// --- the setup lives in the drives ---------------------------------------------------------------------------------

const SC_SEL = ["P-0-0023", "P-0-0024", "P-0-0147", "P-0-0148"];             // signal of channel 1-4
const SC_SETUP = ["P-0-0026", "P-0-0027", "P-0-0030", "P-0-0031", "P-0-0032", "P-0-0033", "P-0-0025"];   // trigger, level, edge, dt, values, after, mask

// --- trigger level and mask in the trigger signal's own form (user 0.13) ---------------------------------------
// The drive gives P-0-0027 the trigger signal's unit and format when P-0-0026 is chosen (reference book), so the page
// shows the level the way the signal looks: binary 0b..., hex 0x..., or decimal with the signal's decimals and unit.
// P-0-0025 (mask) is ANDed onto signal and level before the compare, for binary / hex / decimal integer signals only.
const SC_MASKABLE = ["binary", "hex", "unsigned", "signed"];

function scParseNum(text) {                  // "0b1010.0000", "0x00FF", "12.5", "-3" -> number (null if none)
  const t = String(text ?? "").trim().replace(/[_ ]/g, "");
  if (!t) return null;
  if (/^0b[01.]+$/i.test(t)) return parseInt(t.slice(2).replace(/\./g, ""), 2);
  if (/^0x[0-9a-f.]+$/i.test(t)) return parseInt(t.slice(2).replace(/\./g, ""), 16);
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
}

function scFmtNum(n, f) {                    // number -> text in the signal's format
  if (n === null || n === undefined || !f) return n === null || n === undefined ? "" : String(n);
  const bytes = parseInt(String(f.length || "").split(" ")[0], 10) || 2;
  if (f.format === "binary") {
    const bits = (n >>> 0).toString(2).padStart(bytes * 8, "0").slice(-bytes * 8);
    return "0b" + bits.match(/.{1,4}/g).join(".");
  }
  if (f.format === "hex") return "0x" + (n >>> 0).toString(16).toUpperCase().padStart(bytes * 2, "0");
  if (f.format === "float" || f.decimals) return Number(n).toFixed(f.decimals || 0);
  return String(Math.round(n));
}

// the mask in the trigger signal's own form (user 0.14): binary stays 0b…, hex 0x…, a whole-number signal a plain number
// (unsigned: a mask has no sign)
function scMaskFmt(f) {
  if (!f) return { format: "hex" };
  return { ...f, decimals: 0, format: f.format === "binary" || f.format === "hex" ? f.format : "unsigned" };
}

// the lead's trigger signal: its format, unit and decimals (read from the drive)
async function scTrigFormat() {
  const lead = SCO.axes[0];
  const sig = SCO.trig.signal;
  if (!lead || !sig || sig === "manual") { SCO.trigFmt = null; scShowTrigFmt(); return; }
  try {
    const [p] = await api("GET", axisUrl(lead.drive, lead.sub) + "/params?idns=" + encodeURIComponent(sig));
    const a = (p && p.attribute) || {};
    SCO.trigFmt = p && !p.error ? { format: a.format, decimals: a.decimals || 0, length: a.length, unit: p.unit && p.unit !== "--" ? p.unit : "" } : null;
  } catch (e) {
    SCO.trigFmt = null;
  }
  scShowTrigFmt();
}

function scShowTrigFmt() {
  const u = SCO.ui;
  if (!u) return;
  const f = SCO.trigFmt;
  const lv = scParseNum(SCO.trig.level);
  if (f && lv !== null) { SCO.trig.level = scFmtNum(lv, f); u.level.value = SCO.trig.level; }
  u.levelUnit.textContent = f ? f.unit : "";
  u.level.title = f ? `Trigger level as the signal shows it (${f.format === "binary" ? "binary 0b…" : f.format === "hex" ? "hex 0x…" : f.unit || "number"}) (P-0-0027)` : "Trigger level in the signal's unit (P-0-0027)";
  u.level.placeholder = f ? scFmtNum(0, f) : "0";
  const maskable = !!f && SC_MASKABLE.includes(f.format) && (f.format === "binary" || f.format === "hex" || !f.decimals);   // whole numbers only
  u.maskRow.hidden = !maskable;
  const mv = scParseNum(SCO.trig.mask);
  u.mask.value = maskable && mv ? scFmtNum(mv, scMaskFmt(f)) : "";
  u.mask.placeholder = maskable ? "none" : "";
  if (maskable) u.mask.title = `Bit mask over signal and level before the compare (P-0-0025), in the signal's form (${f.format === "binary" ? "binary 0b…" : f.format === "hex" ? "hex 0x…" : "whole number"}): only the 1-bits count. Empty = no mask`;
  u.mask.placeholder = maskable ? "none" : "";
}
const scSig = (v) => { const m = String(v || "").match(/[SP]-\d-\d{4}(\.\d+\.\d+)?/); return m ? m[0].replace(/\.0\.0$/, "") : SC_OFF; };
const scNum = (v) => {
  const t = String(v === null || v === undefined ? "" : v).trim();
  if (/^0b/i.test(t)) return parseInt(t.slice(2).replace(/\./g, ""), 2);
  return parseFloat(t);
};

async function scAxisParams(a, idns) {
  const ps = await api("GET", axisUrl(a.drive, a.sub) + "/params?idns=" + encodeURIComponent(idns.join(",")));
  return Object.fromEntries(ps.map((p) => [p.idn.replace(/\.0\.0$/, ""), p.error ? null : p.value]));
}

// read every axis's channels; axes with a signal set join the page, axes on the page get their drive's signals.
// full (page opened): also the lead's trigger and recording settings
async function scReadDrives(full) {
  const idns = full ? [...SC_SEL, ...SC_SETUP] : SC_SEL;
  const res = await Promise.all(scAllAxes().map((a) => scAxisParams(a, idns).then((v) => ({ a, v }), (e) => ({ a, err: e.message }))));
  for (const { a, v } of res) {
    if (!v) continue;
    const sigs = SC_SEL.map((i) => (v[i] === null ? SC_OFF : scSig(v[i])));
    let cur = SCO.axes.find((x) => scKey(x) === scKey(a));
    if (!cur && sigs.some((x) => x !== SC_OFF) && SCO.axes.length < 8) SCO.axes.push((cur = { ...a, signals: sigs }));
    else if (cur) cur.signals = sigs;
    if (cur) cur.setup = v;
  }
  const li = SCO.leadKey ? SCO.axes.findIndex((x) => scKey(x) === SCO.leadKey) : -1;
  if (li > 0) SCO.axes.unshift(...SCO.axes.splice(li, 1));
  const v = full && SCO.axes[0] && SCO.axes[0].setup;
  if (v) {
    const ts = scSig(v["P-0-0026"]);
    if (ts !== SC_OFF && ts !== "P-0-0136") {
      const m = scParseNum(v["P-0-0025"]);
      SCO.trig = { signal: ts, level: String(v["P-0-0027"] === null ? "0" : v["P-0-0027"]).trim() || "0", edge: (scNum(v["P-0-0030"]) & 7) || 1,
        mask: m && m !== 0xFFFFFFFF ? String(v["P-0-0025"]).trim() : "" };
    } else SCO.trig = { ...SCO.trig, signal: "manual" };                 // P-0-0136 = the app's manual trigger
    const dt = scNum(v["P-0-0031"]), n = scNum(v["P-0-0032"]), after = scNum(v["P-0-0033"]);
    if (dt >= 125) SCO.dt_us = Math.round(dt);
    if (n >= 2 && n <= 8192) SCO.values = Math.round(n);
    if (after >= 0 && after < SCO.values) SCO.after = Math.round(after);
  }
  const bad = res.filter((r) => r.err);
  if (bad.length) banner("Oscilloscope channels not read: " + bad.map((r) => `${r.a.label}: ${r.err}`).join("; "));
}

function scWriteChannel(a, c, sig) {
  return api("PUT", axisUrl(a.drive, a.sub) + "/params/" + encodeURIComponent(SC_SEL[c] + ".0.0"), { value: sig });
}

// "Add to oscilloscope" in the main window: the signal goes into the axis's first free channel on the drive
async function scAddFromDrive(drive, sub, idn) {
  const a = scAllAxes().find((x) => scKey(x) === key(drive, sub));
  if (!a) throw new Error("unknown axis");
  const sig = idn.replace(/\.0\.0$/, "");
  if (!(await scSignals(a)).includes(sig)) throw new Error(`${sig} can't be recorded: the drive's oscilloscope only takes the signals of its list P-0-0149`);
  const v = await scAxisParams(a, SC_SEL);
  const cur = SC_SEL.map((i) => (v[i] === null ? SC_OFF : scSig(v[i])));
  if (cur.includes(sig)) return `${sig} is already on channel ${cur.indexOf(sig) + 1} of ${a.label}`;
  const c = cur.indexOf(SC_OFF);
  if (c < 0) throw new Error(`all 4 channels of ${a.label} are in use: free one in the oscilloscope window`);
  await scWriteChannel(a, c, sig);
  return `${sig} added to channel ${c + 1} of ${a.label}: open the Oscilloscope window to record it`;
}

// --- page --------------------------------------------------------------------------------------------------------------

function openScopePage() {
  resetPage();
  deReset();
  DE.page = "multiscope";
  showPanel("page-view");
  document.querySelectorAll(".tree .node.sel").forEach((n) => { if (!n.dataset.axis) n.classList.remove("sel"); });
  $("drives-head").classList.remove("sel");
  pageHead("Oscilloscope", "The drives' own oscilloscopes, several drives on one time axis. The first axis (lead) holds the trigger; the app triggers the others when it fires and lines the traces up by the drives' trigger times. The channels are read from the drives and written to them at once; right-click a parameter in the main window to add it.");
  if (!SCO._loaded) { scLoad(); SCO._loaded = true; }
  const gen = (SCO.gen += 1);
  const body = $("page-body");
  body.replaceChildren();

  // axes and signals
  const axesBox = el("div", "sc-axes");
  axesBox.id = "sc-axes";
  const addSel = el("select", "de-select");
  addSel.id = "sc-add-axis";
  const addBtn = el("button", "btn", "Add axis");
  addBtn.id = "sc-add";
  addBtn.title = "Add the chosen axis to the scope (up to 8)";
  addBtn.onclick = () => {
    const a = scAllAxes().find((x) => scKey(x) === addSel.value);
    if (!a || SCO.axes.length >= 8) return;
    SCO.axes.push({ ...a, signals: [SC_OFF, SC_OFF, SC_OFF, SC_OFF] });
    scSave();
    scAxesTable(gen);
  };
  const addRow = el("div", "de-btnrow");
  addRow.append(addSel, addBtn);

  // recording
  const num = (id, getv, setv, hint, unit) => {
    const inp = el("input", "de-box");
    inp.id = id;
    inp.inputMode = "numeric";
    inp.value = String(getv());
    inp.title = hint;
    inp.onchange = () => {
      const v = parseInt(inp.value, 10);
      if (Number.isFinite(v)) setv(v);
      inp.value = String(getv());
      scSave();
      scUpdate();
    };
    return scRow(inp.title.split(":")[0], inp, unit, hint);
  };
  const dur = el("output", "de-out");
  dur.id = "sc-duration";
  const before = el("output", "de-out");
  before.id = "sc-before";
  // trigger
  const trigSel = el("select", "de-select");
  trigSel.id = "sc-trig";
  trigSel.title = "What the lead axis triggers on: one of its signals (P-0-0026), or Manual = the Trigger now button";
  trigSel.onchange = () => { SCO.trig.signal = trigSel.value; scSave(); scUpdate(); scTrigFormat(); };
  const level = el("input", "de-box");
  level.id = "sc-level";
  level.value = SCO.trig.level;
  level.title = "Trigger level in the signal's unit (P-0-0027)";
  level.onchange = () => {
    const n = scParseNum(level.value);
    if (level.value.trim() && n === null) { level.classList.add("bad"); banner("Trigger level: enter a number (0b…, 0x… or decimal)"); return; }
    level.classList.remove("bad");
    SCO.trig.level = SCO.trigFmt ? scFmtNum(n ?? 0, SCO.trigFmt) : (level.value.trim() || "0");
    level.value = SCO.trig.level;
    scSave();
  };
  const levelUnit = el("span", "", "");
  const mask = el("input", "de-box");
  mask.id = "sc-mask";
  mask.title = "Bit mask over signal and level before the compare (P-0-0025): only the 1-bits count. Empty = no mask";
  mask.setAttribute("aria-label", "Trigger mask");
  mask.onchange = () => {
    const t = mask.value.trim();
    const n = scParseNum(t);
    if (t && (n === null || !Number.isInteger(n) || n < 0)) { mask.classList.add("bad"); banner("Trigger mask: 0b…, 0x… or a whole number; empty = no mask"); return; }
    mask.classList.remove("bad");
    SCO.trig.mask = n ? scFmtNum(n, scMaskFmt(SCO.trigFmt)) : "";
    mask.value = SCO.trig.mask;
    scSave();
  };
  const maskRow = scRow("Mask", mask, "", "P-0-0025: only for binary, hex and whole-number trigger signals; 0 or empty = no mask");
  maskRow.id = "sc-mask-row";
  maskRow.hidden = true;
  const edges = el("div", "de-radios");
  edges.id = "sc-edge";
  for (const [bit, text, h] of [[1, "Rising", "From ≤ level to > level"], [2, "Falling", "From ≥ level to < level"], [4, "Equal", "When the signal equals the level"]]) {
    const lab = el("label", "de-radio");
    const inp = el("input");
    inp.type = "checkbox";
    inp.dataset.bit = bit;
    inp.checked = !!(SCO.trig.edge & bit);
    inp.onchange = () => {
      const e = (SCO.trig.edge & ~bit) | (inp.checked ? bit : 0);
      SCO.trig.edge = e || 1;
      edges.querySelectorAll("input").forEach((x) => { x.checked = !!(SCO.trig.edge & x.dataset.bit); });
      scSave();
    };
    lab.title = h + " (P-0-0030 bit " + Math.log2(bit) + ")";
    lab.append(inp, " " + text);
    edges.appendChild(lab);
  }
  // control
  const start = el("button", "btn primary", "Start");
  start.id = "sc-start";
  start.onclick = () => scStart(gen);
  const stop = el("button", "btn", "Stop");
  stop.id = "sc-stop";
  stop.title = "Stop the recording on every axis";
  stop.onclick = async () => {
    try { SCO.job = await api("DELETE", "/scope"); banner("Oscilloscope stopped", true); } catch (e) { banner("Not stopped: " + e.message); }
    scUpdate();
  };
  const trigNow = el("button", "btn", "Trigger now");
  trigNow.id = "sc-trigger";
  trigNow.title = "Fire the manual trigger of the lead axis (P-0-0136)";
  trigNow.onclick = async () => {
    try { await api("POST", "/scope/trigger"); } catch (e) { banner("Trigger: " + e.message); }
  };
  const btns = el("div", "de-btnrow");
  btns.append(start, stop, trigNow);
  const state = el("output", "de-out");
  state.id = "sc-state";
  const axState = el("div", "sc-axstate");
  axState.id = "sc-axstate";

  // chart, cursors
  const chart = el("div", "scope-chart");
  chart.id = "scope-chart";
  const place = el("div", "de-radios");
  place.id = "sc-place";
  for (const c of ["A", "B"]) {
    const lab = el("label", "de-radio");
    const inp = el("input");
    inp.type = "radio";
    inp.name = "sc-place";
    inp.value = c;
    inp.checked = SCO.cur.place === c;
    inp.onchange = () => { SCO.cur.place = c; };
    lab.title = `A click in the chart places cursor ${c}`;
    lab.append(inp, ` Click places cursor ${c}`);
    place.appendChild(lab);
  }
  const clear = el("button", "linkbtn", "Clear cursors");
  clear.title = "Remove cursors A and B";
  clear.onclick = () => { SCO.cur.A = SCO.cur.B = null; scRefresh(); };
  const all = el("button", "linkbtn", "Show all");
  all.id = "sc-reset";
  all.title = "Zoom out to the whole recording (same as a double-click in the chart)";
  all.onclick = scShowAll;
  const hint = el("span", "muted sc-hint", "Drag a box to zoom · wheel: time · Shift + wheel: values · double-click: all");
  const curRow = el("div", "de-btnrow sc-currow");
  curRow.append(place, clear, all, hint);
  const readout = el("div", "scope-readout");
  readout.id = "scope-readout";

  // saved recordings
  const recName = el("input", "de-box");
  recName.id = "scope-rec-name";
  recName.placeholder = "Name of the recording";
  const saveRec = el("button", "btn", "Save recording");
  saveRec.id = "scope-save";
  saveRec.title = "Keep the recording shown on the controller (app data of the active configuration)";
  const recSel = el("select", "de-select");
  recSel.id = "scope-recs";
  const openRec = el("button", "btn", "Open");
  openRec.id = "scope-open";
  openRec.title = "Show the chosen saved recording";
  const refreshRecs = async () => {
    try {
      const rs = await api("GET", "/recordings");
      if (gen !== SCO.gen) return;
      recSel.replaceChildren(...rs.map((r) => { const o = el("option", "", `${r.name} (${r.axis}, ${fmtTime(r.saved)})`); o.value = r.name; return o; }));
      openRec.disabled = !rs.length;
    } catch (e) { banner("Recordings: " + e.message); }
  };
  saveRec.onclick = async () => {
    if (!SCO.rec) { banner("No recording to save"); return; }
    try {
      const r = await api("POST", "/recordings", { ...SCO.rec, name: recName.value || undefined });
      banner(`Recording saved: ${r.name}`, true);
      refreshRecs();
    } catch (e) { banner("Recording not saved: " + e.message); }
  };
  openRec.onclick = async () => {
    try {
      SCO.rec = scV2(await api("GET", "/recordings/" + encodeURIComponent(recSel.value)));
      SCO.cur.A = SCO.cur.B = null;
      scDraw();
    } catch (e) { banner("Recording: " + e.message); }
  };
  const recRow = el("div", "de-btnrow");
  recRow.append(recName, saveRec);
  const openRow = el("div", "de-btnrow");
  openRow.append(recSel, openRec);

  const boxes = [
    gb("Axes and signals", { wide: true, note: "Up to 4 signals per axis (the drive's channels), from each axis's signal list (P-0-0149). The lead axis holds the trigger." },
      axesBox, addRow),
    gb("Recording", { note: "The same setting goes to every axis; each drive rounds the time resolution to its cycle." },
      num("sc-dt", () => SCO.dt_us, (v) => { SCO.dt_us = Math.min(8000000, Math.max(125, v)); }, "Time resolution: time between two values (P-0-0031)", "µs"),
      num("sc-values", () => SCO.values, (v) => { SCO.values = Math.min(8192, Math.max(2, v)); SCO.after = Math.min(SCO.after, SCO.values - 1); }, "Values to record: per signal, at most 8192 (P-0-0032)", ""),
      num("sc-after", () => SCO.after, (v) => { SCO.after = Math.min(SCO.values - 1, Math.max(0, v)); }, "Values after the trigger: the rest is recorded before it (P-0-0033)", ""),
      scRow("Duration", dur, "ms", "Time resolution × values to record"),
      scRow("Before the trigger", before, "ms", `The other axes are triggered up to ~${SC_GAP_MS} ms after the lead: they need at least that much before the trigger`)),
    gb("Trigger", { note: "Manual: Start, then Trigger now. The other axes always follow the lead." },
      deSelectRow("Signal of the lead", trigSel, true),
      (() => { const r = scRow("Level", level, "", "Trigger level as the trigger signal shows it (P-0-0027)"); r.lastChild.appendChild(levelUnit); return r; })(),
      maskRow,
      tRow("Edge", edges, "P-0-0030: when the trigger fires")),
    gb("Control",
      tRow("Recording", btns),
      scRow("State", state, "", "State of the recording"),
      tRow("Axes", axState, "P-0-0029 of each axis")),
    gb("Chart", { wide: true }, curRow, chart, readout),
    gb("Saved recordings", { note: "Recordings are kept on the controller with this app's data." },
      tRow("Save", recRow), tRow("Open", openRow)),
  ];
  boxes.forEach(deOpenBox);
  body.appendChild(deGrid(...boxes));

  SCO.ui = { addSel, addBtn, trigSel, level, levelUnit, mask, maskRow, edges, start, stop, trigNow, state, axState, dur, before };
  scAxesTable(gen);
  scReadDrives(true).then(() => { if (gen === SCO.gen) { scFillSetup(); scAxesTable(gen); } });
  // channels added from the main window: read them again when this window gets the focus back
  window.onfocus = () => {
    if (gen !== SCO.gen || !$("sc-start") || SC_RUNNING.includes(SCO.job.state)) return;
    scReadDrives(false).then(() => { if (gen === SCO.gen) scAxesTable(gen); });
  };
  refreshRecs();
  scDraw();
  scPoll(gen, true);
  window.onresize = () => {
    const box = $("scope-chart");
    if (box && SCO.plot) SCO.plot.setSize({ width: Math.max(320, box.clientWidth), height: SC_H });
  };
}

// the trigger and recording settings read from the lead's drive into the page
function scFillSetup() {
  const u = SCO.ui;
  for (const [id, k] of [["sc-dt", "dt_us"], ["sc-values", "values"], ["sc-after", "after"]]) { const i = $(id); if (i) i.value = String(SCO[k]); }
  u.level.value = SCO.trig.level;
  scTrigFormat();
  u.edges.querySelectorAll("input").forEach((x) => { x.checked = !!(SCO.trig.edge & x.dataset.bit); });
  scTrigOptions();
  scUpdate();
}

// label | control | unit (the layout of every page)
function scRow(label, control, unit, hint) {
  const tr = el("tr");
  const th = el("th", "", label);
  th.scope = "row";
  const td = el("td", "de-v");
  td.appendChild(control);
  const u = el("td", "de-unit", unit || "");
  tr.append(th, td, u);
  if (hint) tr.title = hint;
  return tr;
}

// the axes table: Lead | Axis | Channel 1-4 | remove
async function scAxesTable(gen) {
  const box = $("sc-axes");
  if (!box) return;
  const t = el("table", "de-conn sc-axtable");
  const hr = el("tr");
  for (const h of ["Lead", "Axis", "Channel 1", "Channel 2", "Channel 3", "Channel 4", ""]) hr.appendChild(el("th", "", h));
  const thead = el("thead");
  thead.appendChild(hr);
  const tb = el("tbody");
  t.append(thead, tb);
  box.replaceChildren(t);
  if (!SCO.axes.length) {
    const r = el("tr");
    const td = el("td", "muted", "No axis yet: add one below.");
    td.colSpan = 7;
    r.appendChild(td);
    tb.appendChild(r);
  }
  SCO.axes.forEach((a, i) => {
    const r = el("tr");
    r.dataset.axis = scKey(a);
    const lead = el("input");
    lead.type = "radio";
    lead.name = "sc-lead";
    lead.checked = i === 0;
    lead.title = "The lead axis holds the trigger";
    lead.onchange = () => {
      SCO.axes.unshift(...SCO.axes.splice(i, 1));
      scSave();
      scAxesTable(gen);
    };
    const tdLead = el("td");
    tdLead.appendChild(lead);
    r.append(tdLead, el("td", "", a.label));
    const sels = a.signals.map((sig, c) => {
      const s = el("select", "de-select");
      s.dataset.ch = c + 1;
      s.title = `Signal of channel ${c + 1} of ${a.label}`;
      const o = el("option", "", sig === SC_OFF ? "– off –" : sig);
      o.value = sig;
      s.appendChild(o);
      s.onchange = async () => {                                   // the drive holds the setup: write at once
        const old = a.signals[c];
        a.signals[c] = s.value;
        s.disabled = true;
        try {
          await scWriteChannel(a, c, s.value);
        } catch (e) {
          a.signals[c] = old;
          s.value = old;
          banner(`${a.label}: channel ${c + 1} not written: ${e.message}`);
        }
        s.disabled = false;
        if (c === 0 || i === 0) scTrigOptions();
        scSave();
        scUpdate();
      };
      const td = el("td");
      td.appendChild(s);
      r.appendChild(td);
      return s;
    });
    const rm = el("button", "icon-btn", "×");
    rm.title = "Remove this axis from the scope: its channels are switched off on the drive";
    rm.setAttribute("aria-label", "Remove " + a.label);
    rm.onclick = async () => {
      try {
        for (const [c, sig] of a.signals.entries()) if (sig !== SC_OFF) await scWriteChannel(a, c, SC_OFF);
      } catch (e) {
        banner(`${a.label}: channels not switched off: ${e.message}`);
        return;
      }
      SCO.axes.splice(SCO.axes.indexOf(a), 1);
      scSave();
      scAxesTable(gen);
    };
    const tdRm = el("td");
    tdRm.appendChild(rm);
    r.appendChild(tdRm);
    tb.appendChild(r);
    scSignals(a).then((list) => {
      if (gen !== SCO.gen) return;
      for (const [c, s] of sels.entries()) {
        const cur = a.signals[c];
        const all = list.includes(cur) ? list : [cur, ...list];
        s.replaceChildren(...all.map((x) => { const o = el("option", "", scSigName(x)); o.value = x; return o; }));
        s.value = cur;
      }
      if (i === 0) scTrigOptions();
      scUpdate();
    }).catch((e) => banner(e.message));
  });
  const used = new Set(SCO.axes.map(scKey));
  const free = scAllAxes().filter((x) => !used.has(scKey(x)));
  SCO.ui.addSel.replaceChildren(...free.map((x) => { const o = el("option", "", x.label); o.value = scKey(x); return o; }));
  scTrigOptions();
  scUpdate();
}

function scTrigOptions() {
  const sel = SCO.ui.trigSel;
  const lead = SCO.axes[0];
  const list = lead ? (SCO.sigs[scKey(lead)] || []).filter((x) => x !== SC_OFF && x !== "P-0-0136") : [];
  const opts = [["manual", "Manual (Trigger now button)"], ...list.map((x) => [x, scSigName(x)])];
  if (SCO.trig.signal !== "manual" && !list.includes(SCO.trig.signal) && list.length) SCO.trig.signal = "manual";
  sel.replaceChildren(...opts.map(([v, t]) => { const o = el("option", "", t); o.value = v; return o; }));
  sel.value = SCO.trig.signal;
}

function scUpdate() {
  const u = SCO.ui;
  if (!u || !$("sc-start")) return;
  const run = SC_RUNNING.includes(SCO.job.state);
  const nsig = SCO.axes.reduce((n, a) => n + a.signals.filter((s) => s !== SC_OFF).length, 0);
  u.start.disabled = run || !nsig;
  u.start.title = run ? "A recording is running" : !nsig ? "Choose at least one signal" : "Set up every axis and start recording";
  u.stop.disabled = !run;
  u.trigNow.disabled = !(SCO.job.state === "armed" && SCO.job.config && SCO.job.config.trigger.signal === "manual");
  u.trigNow.title = u.trigNow.disabled ? "Only while a recording with the manual trigger waits for it" : "Fire the manual trigger of the lead axis (P-0-0136)";
  // nothing of the setup changes while recording; level and edge only matter for a signal trigger
  const manual = SCO.trig.signal === "manual";
  document.querySelectorAll("#sc-axes select, #sc-axes input, #sc-axes button, #sc-trig, #sc-dt, #sc-values, #sc-after")
    .forEach((x) => { x.disabled = run; });
  for (const x of [u.level, u.mask, ...document.querySelectorAll("#sc-edge input")]) x.disabled = run || manual;
  const noAdd = run || !u.addSel.options.length || SCO.axes.length >= 8;
  u.addSel.disabled = u.addBtn.disabled = noAdd;
  u.dur.textContent = nice((SCO.dt_us * SCO.values) / 1000);
  const pre = ((SCO.values - SCO.after) * SCO.dt_us) / 1000;
  u.before.textContent = nice(pre);
  const short = SCO.axes.length > 1 && pre < SC_GAP_MS;
  u.before.className = "de-out" + (short ? " warn" : "");
  u.before.closest("tr").title = short
    ? `Less than ${SC_GAP_MS} ms before the trigger: the other axes may not cover the lead's trigger moment`
    : `The other axes are triggered up to ~${SC_GAP_MS} ms after the lead: they need at least that much before the trigger`;
  // state
  const j = SCO.job;
  const text = { idle: "No recording since the app started", setup: "Setting up the drives …", armed: "Waiting for the trigger",
    triggered: "Triggered: recording the values after it", done: "Done", stopped: "Stopped", failed: "Failed: " + (j.error || "") }[j.state] || j.state;
  u.state.textContent = text;
  u.state.className = "de-out" + (j.state === "failed" ? " bad" : j.state === "done" ? " good" : SC_RUNNING.includes(j.state) ? " live" : "");
  u.axState.replaceChildren(...(j.axes || []).map((a, i) => {
    const w = a.status || 0;
    const s = w & 128 ? "trigger error" : w & 16 ? "values ready" : w & 8 ? "triggered" : w & 2 ? "waiting for the trigger" : w & 1 ? "recording" : "off";
    return el("div", "sc-axline" + (w & 128 ? " bad" : ""), `${i === 0 ? "Lead · " : ""}${a.label}: ${s}${a.dt_us ? ` (${a.dt_us} µs)` : ""}`);
  }));
}

async function scStart(gen) {
  const cfg = { axes: SCO.axes.map((a) => ({ drive: a.drive, sub: a.sub, label: a.label, signals: a.signals })),
    trigger: { signal: SCO.trig.signal, level: SCO.trig.level, edge: SCO.trig.edge, mask: SCO.trig.signal === "manual" || SCO.ui.maskRow.hidden ? "" : SCO.trig.mask || "" }, dt_us: SCO.dt_us, values: SCO.values, after: SCO.after };
  try {
    SCO.job = await api("POST", "/scope", cfg);
    banner(SCO.trig.signal === "manual" ? "Oscilloscope started: press Trigger now" : "Oscilloscope started: waiting for the trigger", true);
  } catch (e) {
    banner("Oscilloscope not started: " + e.message);
    return;
  }
  scUpdate();
  scPoll(gen);
}

async function scPoll(gen, first) {
  let was = first ? null : SCO.job.state;
  while (gen === SCO.gen && $("sc-start")) {
    try {
      SCO.job = await api("GET", "/scope");
    } catch (e) {
      banner("Oscilloscope state: " + e.message);
      return;
    }
    if (gen !== SCO.gen) return;
    scUpdate();
    const st = SCO.job.state;
    if (st === "done" && (was !== "done" || (first && !SCO.rec))) {
      try {
        SCO.rec = scV2(await api("GET", "/scope/recording"));
        SCO.cur.A = SCO.cur.B = null;
        scDraw();
        if (!first) banner(`Oscilloscope: ${SCO.rec.channels.length} channels from ${SCO.rec.axes.length} axes` + (SCO.rec.warning ? " – " + SCO.rec.warning : ""), !SCO.rec.warning);
      } catch (e) { banner("Oscilloscope: " + e.message); }
    }
    if (st === "failed" && was && was !== "failed") banner("Oscilloscope: " + (SCO.job.error || "failed"));
    if (!SC_RUNNING.includes(st)) return;
    was = st;
    await new Promise((r) => setTimeout(r, 300));
  }
}

// a saved recording of 0.6.1 (one axis, sample index + trigger index) as version 2
function scV2(rec) {
  if (rec.version === 2) return rec;
  const dt = rec.dt_us || 1000;
  const t0 = -((rec.trig || 0) * dt) / 1000;
  const channels = (rec.channels || []).map((c) => ({ ...c, axis: rec.axis || "", dt_us: dt, t0_ms: t0 }));
  const n = Math.max(0, ...channels.map((c) => c.values.length));
  return { ...rec, version: 2, t_from_ms: t0, t_to_ms: t0 + ((n - 1) * dt) / 1000, axes: [{ label: rec.axis || "" }], channels };
}

// --- chart (uPlot 1.6.32, www/lib/uplot) ---------------------------------------------------------------------------------
// One chart for every channel (user 2026-11-08). Each channel has its own vertical scale, fitted to the full height (classic
// scope); the y axis shows the scale of the channel picked in the table ("Y axis"), the table gives every channel's values.
// Drag a box: zoom time and values. Mouse wheel: zoom time around the pointer; Shift + wheel: zoom the values.
// Double-click or "Show all": the whole recording. A click places a cursor. "Show" turns a channel on or off.

const SC_H = 420;          // chart height in px
const SC_COLORS = 8;       // categorical slots 1-8 (style.css --ch1..--ch8); channels 9+ repeat them dashed
const nice = (x) => {
  if (!Number.isFinite(x)) return "–";
  if (x === 0) return "0";
  const a = Math.abs(x);
  return a >= 1000 ? x.toFixed(0) : a >= 10 ? x.toFixed(1) : a >= 1 ? x.toFixed(2) : x.toFixed(4);
};
const scCss = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const scColor = (i) => scCss(`--ch${(i % SC_COLORS) + 1}`) || "#2a78d6";
const scDash = (i) => (i >= SC_COLORS ? [6, 4] : undefined);
// the channel's sample nearest to t (ms), or -1 outside it
function scIndex(c, t) {
  const i = Math.round(((t - c.t0_ms) * 1000) / c.dt_us);
  return i >= 0 && i < c.values.length ? i : -1;
}
const scAt = (c, t) => { const i = scIndex(c, t); return i < 0 ? NaN : c.values[i]; };
const scMinMax = (vs) => vs.reduce(([lo, hi], v) => [Math.min(lo, v), Math.max(hi, v)], [Infinity, -Infinity]);

// a channel's scale: its values over the full height, 5 % space above and below
function scFit(c) {
  let [lo, hi] = scMinMax(c.values.filter(Number.isFinite));
  if (!Number.isFinite(lo)) [lo, hi] = [0, 1];
  if (hi === lo) { hi += 1; lo -= 1; }
  const pad = (hi - lo) * 0.05;
  return [lo - pad, hi + pad];
}

// every channel on one time array: the union of the sample times (axes have their own offsets), null where a channel has none
function scJoin(chs) {
  const times = (c) => c.values.map((_, i) => c.t0_ms + (i * c.dt_us) / 1000);
  const groups = new Map();
  for (const c of chs) {
    const k = `${c.t0_ms}|${c.dt_us}|${c.values.length}`;
    if (!groups.has(k)) groups.set(k, times(c));
  }
  let xs = [...groups.values()][0];
  if (groups.size > 1) {
    xs = [];
    for (const t of [].concat(...groups.values()).sort((a, b) => a - b)) if (!xs.length || t - xs[xs.length - 1] > 1e-6) xs.push(t);
  }
  const ys = chs.map((c) => {
    const out = new Array(xs.length).fill(null);
    let j = 0;
    c.values.forEach((v, i) => {
      const t = c.t0_ms + (i * c.dt_us) / 1000;
      while (j < xs.length - 1 && xs[j] < t - 1e-6) j++;
      if (Number.isFinite(v)) out[j] = v;
    });
    return out;
  });
  return [xs, ...ys];
}

// px between two of a channel's values at the current zoom
function scPx(u, c) {
  const span = u.scales.x.max - u.scales.x.min;
  return span > 0 ? (c.dt_us / 1000 / span) * (u.bbox.width / (window.devicePixelRatio || 1)) : 0;
}

function scDraw() {
  const box = $("scope-chart");
  const read = $("scope-readout");
  if (!box) return;
  const rec = SCO.rec;
  // keep the zoom when the chart is drawn again for the same recording (Y axis changed, page opened again)
  if (SCO.plot) {
    if (SCO.view.rec === rec) {
      SCO.view.x = [SCO.plot.scales.x.min, SCO.plot.scales.x.max];
      SCO.view.y = Object.fromEntries(Object.keys(SCO.plot.scales).filter((k) => k !== "x").map((k) => [k, [SCO.plot.scales[k].min, SCO.plot.scales[k].max]]));
    }
    SCO.plot.destroy();
    SCO.plot = null;
  }
  box.replaceChildren();
  read.replaceChildren();
  if (!rec || !rec.channels.length) {
    box.appendChild(el("p", "muted", "No recording yet: add axes, choose signals and a trigger, then Start."));
    return;
  }
  if (typeof uPlot === "undefined") {
    box.appendChild(el("p", "bad", "The chart library (lib/uplot) did not load."));
    return;
  }
  if (SCO.view.rec !== rec) SCO.view = { rec, hide: new Set(), yaxis: 0, x: null, y: null };
  const v = SCO.view;
  const chs = rec.channels;
  v.yaxis = Math.min(v.yaxis, chs.length - 1);
  const fits = chs.map(scFit);
  const from = rec.t_from_ms, to = rec.t_to_ms > from ? rec.t_to_ms : from + 1;
  const pr = window.devicePixelRatio || 1;
  const font = getComputedStyle(document.body).fontFamily || "sans-serif";
  const text = scCss("--text") || "#000", muted = scCss("--muted") || "#595e62", grid = scCss("--row") || "rgba(0,0,0,.12)";
  const ya = chs[v.yaxis];
  const ticks = (u, vals) => vals.map(nice);
  // uPlot passes every new x range through range(): keep it, the full recording only when there is none yet
  const scales = { x: { time: false, auto: false, range: (u, min, max) => (min === null || max === null ? [from, to] : [min, max]) } };
  chs.forEach((c, i) => { scales["s" + i] = { auto: false, range: () => fits[i] }; });

  let down = null;          // where the mouse button went down
  const opts = {
    width: Math.max(320, box.clientWidth || 800),
    height: SC_H,
    legend: { show: false },
    scales,
    series: [{ label: "ms" }, ...chs.map((c, i) => ({
      label: `${c.axis ? c.axis + " · " : ""}${c.channel} ${c.name}`,
      scale: "s" + i, stroke: scColor(i), width: 1.5, dash: scDash(i), spanGaps: true, show: !v.hide.has(i),
      // straight lines from value to value; a dot on every value once they are 5 px or more apart
      points: { show: (u) => scPx(u, c) >= 5, size: 5, width: 1, fill: scColor(i), stroke: scColor(i) },
    }))],
    axes: [
      { stroke: muted, font: `11px ${font}`, labelFont: `12px ${font}`, label: "ms (0 = trigger of the lead)", labelSize: 22,
        grid: { stroke: grid, width: 1 }, ticks: { stroke: grid, width: 1 }, values: ticks },
      { scale: "s" + v.yaxis, stroke: muted, font: `11px ${font}`, labelFont: `12px ${font}`, size: 64, labelSize: 22,
        label: ya.unit || ya.signal,
        grid: { stroke: grid, width: 1 }, ticks: { stroke: grid, width: 1 }, values: ticks },
    ],
    cursor: {
      // uPlot swallows the click that ends any drag; only a real box (pointer moved more than 4 px) should do that
      drag: { x: true, y: true, setScale: true, dist: 5,
        click: (u, e) => { if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 4) { e.stopPropagation(); e.stopImmediatePropagation(); } } },
      bind: { dblclick: () => (e) => { e.preventDefault(); scShowAll(); return null; } },
    },
    hooks: {
      draw: [scOverlay],
      setCursor: [scHover],
      setScale: [(u, k) => { if (k === "x") { box.dataset.from = u.scales.x.min; box.dataset.to = u.scales.x.max; } }],   // for the UI check
    },
  };
  // the channel whose scale the y axis shows (the axis itself only carries the unit)
  const yl = el("div", "sc-ylabel");
  yl.id = "sc-ylabel";
  const ysw = el("span", "scope-sw");
  ysw.style.background = scColor(v.yaxis);
  yl.append("Y axis: ", ysw, ` ${ya.axis ? ya.axis + " · " : ""}${ya.channel} · ${ya.name} (${ya.signal})${ya.unit ? " in " + ya.unit : ""}`);
  box.appendChild(yl);
  const u = new uPlot(opts, scJoin(chs), box);
  u._sc = { from, to, fits, text, muted, pr, font };
  SCO.plot = u;
  if (v.x || v.y) {
    u.batch(() => {
      if (v.x) u.setScale("x", { min: v.x[0], max: v.x[1] });
      for (const [k, [min, max]] of Object.entries(v.y || {})) if (u.scales[k]) u.setScale(k, { min, max });
    });
  }
  box.dataset.yaxis = yl.textContent;
  box.setAttribute("aria-label", `Oscilloscope chart: ${chs.length} channels, ${nice(to - from)} ms; the table below gives the values`);

  // a click (not a drag) places the chosen cursor; the next click places B
  u.over.addEventListener("mousedown", (e) => { down = [e.clientX, e.clientY]; });
  u.over.addEventListener("click", (e) => {
    if (down && Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 4) return;   // that was a box zoom
    const t = u.posToVal(e.clientX - u.over.getBoundingClientRect().left, "x");
    SCO.cur[SCO.cur.place] = t;
    if (SCO.cur.place === "A") {
      SCO.cur.place = "B";
      const b = document.querySelector('#sc-place input[value="B"]');
      if (b) b.checked = true;
    }
    scRefresh();
  });
  // mouse wheel: time around the pointer, never beyond the recording; Shift: every channel's values around the pointer
  u.over.addEventListener("wheel", (e) => {
    const d = e.deltaY || e.deltaX;
    if (!d) return;
    e.preventDefault();
    const r = u.over.getBoundingClientRect();
    const f = d < 0 ? 0.8 : 1.25;
    if (e.shiftKey) {
      u.batch(() => {
        for (const k of Object.keys(u.scales).filter((k) => k !== "x")) {
          const sc = u.scales[k];
          const at = u.posToVal(e.clientY - r.top, k);
          u.setScale(k, { min: at - (at - sc.min) * f, max: at + (sc.max - at) * f });
        }
      });
      return;
    }
    const sc = u.scales.x;
    const at = u.posToVal(e.clientX - r.left, "x");
    const span = Math.min((sc.max - sc.min) * f, to - from);
    let min = at - (at - sc.min) * (span / (sc.max - sc.min));
    min = Math.max(from, Math.min(min, to - span));
    u.setScale("x", { min, max: min + span });
  }, { passive: false });

  scTable();
}

// the whole recording: time and every channel's own scale
function scShowAll() {
  const u = SCO.plot;
  if (!u) return;
  const { from, to, fits } = u._sc;
  u.batch(() => {
    u.setScale("x", { min: from, max: to });
    fits.forEach(([min, max], i) => u.setScale("s" + i, { min, max }));
  });
}

function scRefresh() {
  if (SCO.plot) SCO.plot.redraw(false);
  scTable();
}

// trigger line (time 0) and cursors A/B on top of the traces
function scOverlay(u) {
  const { ctx } = u;
  const { left, top, width, height } = u.bbox;
  const { text, muted, pr, font } = u._sc;
  ctx.save();
  ctx.beginPath();
  ctx.rect(left, top, width, height);
  ctx.clip();
  const line = (t, color, dash, label) => {
    const x = Math.round(u.valToPos(t, "x", true)) + 0.5;
    if (x < left || x > left + width) return;
    ctx.strokeStyle = color;
    ctx.lineWidth = pr;
    ctx.setLineDash(dash.map((d) => d * pr));
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, top + height);
    ctx.stroke();
    if (label) {
      ctx.fillStyle = color;
      ctx.font = `600 ${11 * pr}px ${font}`;
      ctx.fillText(label, x + 4 * pr, top + 12 * pr);
    }
  };
  line(0, muted, [4, 3], "");
  for (const k of ["A", "B"]) if (SCO.cur[k] !== null) line(SCO.cur[k], text, [2, 2], k);
  ctx.restore();
}

// the values under the pointer go into the table's Value column
function scHover(u) {
  const cells = SCO.cells || [];
  const l = u.cursor.left;
  const t = l === null || l === undefined || l < 0 ? null : u.posToVal(l, "x");
  SCO.cur.hover = t;
  SCO.rec.channels.forEach((c, i) => {
    if (cells[i]) cells[i].textContent = t === null ? "–" : scFmt(scAt(c, t), c.unit);
  });
}

const scFmt = (v, u) => (Number.isFinite(v) ? `${nice(v)} ${u}`.trim() : "–");

// readout table (also the chart's legend): Show | Y axis | Channel | Signal | Value | A | B | B − A | Min | Max | Mean;
// statistics between the cursors, or over the whole recording
function scTable() {
  const read = $("scope-readout");
  const rec = SCO.rec;
  if (!read || !rec || !rec.channels.length) return;
  const { A, B } = SCO.cur;
  const both = A !== null && B !== null;
  const from = rec.t_from_ms, to = rec.t_to_ms;
  const [ta, tb] = both ? [Math.min(A, B), Math.max(A, B)] : [from, to];
  const t = el("table", "de-conn scope-table");
  t.id = "sc-table";
  const th = el("tr");
  for (const [h, hint] of [["Show", "Show or hide the channel in the chart"], ["Y axis", "The y axis shows this channel's scale"], ["Channel", ""],
    ["Signal", ""], ["Value", "Under the mouse pointer"], ["A", "At cursor A"], ["B", "At cursor B"], ["B − A", ""],
    ["Min", ""], ["Max", ""], ["Mean", ""]]) {
    const c = el("th", "", h);
    if (hint) c.title = hint;
    th.appendChild(c);
  }
  const thead = el("thead");
  thead.appendChild(th);
  const tbody = el("tbody");
  SCO.cells = rec.channels.map((c, i) => {
    const inWin = c.values.filter((v, k) => { const tt = c.t0_ms + (k * c.dt_us) / 1000; return Number.isFinite(v) && tt >= ta - 1e-9 && tt <= tb + 1e-9; });
    const va = A === null ? NaN : scAt(c, A), vb = B === null ? NaN : scAt(c, B);
    const [lo, hi] = scMinMax(inWin);
    const r = el("tr");
    r.dataset.i = i;
    const show = el("input");
    show.type = "checkbox";
    show.className = "sc-show";
    show.checked = !SCO.view.hide.has(i);
    show.title = "Show this channel in the chart";
    show.setAttribute("aria-label", "Show " + c.name);
    show.onchange = () => {
      if (show.checked) SCO.view.hide.delete(i); else SCO.view.hide.add(i);
      if (SCO.plot) SCO.plot.setSeries(i + 1, { show: show.checked });
    };
    const yax = el("input");
    yax.type = "radio";
    yax.name = "sc-yaxis";
    yax.className = "sc-yaxis";
    yax.checked = SCO.view.yaxis === i;
    yax.title = "Show this channel's scale on the y axis";
    yax.setAttribute("aria-label", "Y axis: " + c.name);
    yax.onchange = () => { SCO.view.yaxis = i; scDraw(); };
    const tdShow = el("td");
    tdShow.appendChild(show);
    const tdY = el("td");
    tdY.appendChild(yax);
    const key = el("td", "");
    const sw = el("span", "scope-sw");
    const col = scColor(i);
    sw.style.background = i >= SC_COLORS ? `repeating-linear-gradient(90deg, ${col} 0 4px, transparent 4px 6px)` : col;
    key.append(sw, ` ${c.axis ? c.axis + " · " : ""}${c.channel}`);
    const vc = el("td", "mono", SCO.cur.hover === null || SCO.cur.hover === undefined ? "–" : scFmt(scAt(c, SCO.cur.hover), c.unit));
    const mean = inWin.length ? inWin.reduce((x, y) => x + y, 0) / inWin.length : NaN;
    r.append(tdShow, tdY, key, el("td", "", `${c.name} (${c.signal})`), vc, el("td", "mono", scFmt(va, c.unit)), el("td", "mono", scFmt(vb, c.unit)),
      el("td", "mono", scFmt(vb - va, c.unit)), el("td", "mono", inWin.length ? scFmt(lo, c.unit) : "–"),
      el("td", "mono", inWin.length ? scFmt(hi, c.unit) : "–"), el("td", "mono", scFmt(mean, c.unit)));
    tbody.appendChild(r);
    return vc;
  });
  const dt = both ? Math.abs(B - A) : NaN;
  const curText = `A ${A === null ? "–" : nice(A) + " ms"}, B ${B === null ? "–" : nice(B) + " ms"}` +
    (both ? `, Δt ${nice(dt)} ms${dt > 0 ? ` (1/Δt ${nice(1000 / dt)} Hz)` : ""}; min/max/mean between A and B` : "; min/max/mean over the whole recording");
  const cap = el("caption", "", "");
  cap.id = "sc-caption";
  const head = `${nice(to - from)} ms recorded, time 0 = trigger of the lead (${rec.lead || (rec.axes[0] || {}).label || ""}). `;
  const offs = (rec.axes || []).slice(1).filter((a) => a.offset_ms !== undefined).map((a) => `${a.label} +${nice(a.offset_ms)} ms${a.time_from === "app" ? " (no drive time stamp)" : ""}`);
  cap.textContent = head + curText + (offs.length ? ". Triggered after the lead: " + offs.join(", ") : "") + (rec.warning ? ". " + rec.warning : "");
  t.append(cap, thead, tbody);
  read.replaceChildren(t);
}
