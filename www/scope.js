// SPDX-License-Identifier: MIT
// Oscilloscope over several drives (user 2026-11-08): each axis records up to 4 signals with the drive's own
// oscilloscope; the first axis (the lead) holds the trigger, the app triggers the others when the lead has triggered
// (P-0-0136) and puts every trace on one time axis by the drives' trigger times (P-0-0035.0.1). The backend runs the
// recording (app/scope.py: POST/GET/DELETE /scope, POST /scope/trigger, GET /scope/recording); this page sets it up,
// shows its state and draws the result: one lane per channel, shared time axis (0 = the lead's trigger), a crosshair,
// cursors A and B with Δt, values and min/max/mean between them, saved recordings.
// Uses el/api/banner/$ (app.js, framework), gb/tRow/deGrid (de.js), deOpenBox/fmtTime/deSelectRow (pages-tools.js).

"use strict";

const SCO = {
  axes: [],              // [{ drive, sub, label, signals: [4 IDNs, "S-0-0000" = off] }]; [0] = lead
  trig: { signal: "manual", level: "0", edge: 1 },
  dt_us: 1000, values: 2000, after: 1000,
  sigs: {},              // "drive/sub" -> [IDN] (P-0-0149 of the axis)
  job: { state: "idle" },
  rec: null,             // version 2: { t_from_ms, t_to_ms, channels: [{ axis, channel, signal, name, unit, dt_us, t0_ms, values }] }
  cur: { A: null, B: null, place: "A", hover: null },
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
  try {
    localStorage.setItem("de-scope", JSON.stringify({ axes: SCO.axes, trig: SCO.trig, dt_us: SCO.dt_us, values: SCO.values, after: SCO.after }));
  } catch (e) { /* no storage */ }
}

function scLoad() {
  try {
    const s = JSON.parse(localStorage.getItem("de-scope") || "null");
    if (s && Array.isArray(s.axes)) Object.assign(SCO, s);
  } catch (e) { /* none */ }
  const known = new Set(scAllAxes().map(scKey));
  SCO.axes = SCO.axes.filter((a) => known.has(scKey(a)));
}

// --- page --------------------------------------------------------------------------------------------------------------

function openScopePage(pre) {
  resetPage();
  deReset();
  DE.page = "multiscope";
  showPanel("page-view");
  document.querySelectorAll(".tree .node.sel").forEach((n) => { if (!n.dataset.axis) n.classList.remove("sel"); });
  $("drives-head").classList.remove("sel");
  $("scope-head").classList.add("sel");
  pageHead("Oscilloscope", "The drives' own oscilloscopes, several drives on one time axis. The first axis (lead) holds the trigger; the app triggers the others when it fires and lines the traces up by the drives' trigger times.");
  if (!SCO.axes.length && !SCO._loaded) { scLoad(); SCO._loaded = true; }
  if (pre && !SCO.axes.some((a) => scKey(a) === key(pre.drive, pre.sub))) {
    const a = scAllAxes().find((x) => scKey(x) === key(pre.drive, pre.sub));
    if (a) SCO.axes.push({ ...a, signals: [SC_OFF, SC_OFF, SC_OFF, SC_OFF] });
  }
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
  trigSel.onchange = () => { SCO.trig.signal = trigSel.value; scSave(); scUpdate(); };
  const level = el("input", "de-box");
  level.id = "sc-level";
  level.value = SCO.trig.level;
  level.title = "Trigger level in the signal's unit (P-0-0027)";
  level.onchange = () => { SCO.trig.level = level.value.trim() || "0"; scSave(); };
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
  clear.onclick = () => { SCO.cur.A = SCO.cur.B = null; scDraw(); };
  const curRow = el("div", "de-btnrow sc-currow");
  curRow.append(place, clear);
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
      scRow("Level", level, "", "Trigger level in the signal's unit (P-0-0027)"),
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

  SCO.ui = { addSel, addBtn, trigSel, level, start, stop, trigNow, state, axState, dur, before };
  scAxesTable(gen);
  refreshRecs();
  scDraw();
  scPoll(gen, true);
  window.onresize = () => { if ($("scope-chart")) scDraw(); };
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
      s.onchange = () => { a.signals[c] = s.value; scSave(); scUpdate(); };
      const td = el("td");
      td.appendChild(s);
      r.appendChild(td);
      return s;
    });
    const rm = el("button", "icon-btn", "×");
    rm.title = "Remove this axis from the scope";
    rm.setAttribute("aria-label", "Remove " + a.label);
    rm.onclick = () => { SCO.axes.splice(i, 1); scSave(); scAxesTable(gen); };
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
  for (const x of [u.level, ...document.querySelectorAll("#sc-edge input")]) x.disabled = run || manual;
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
    trigger: { signal: SCO.trig.signal, level: SCO.trig.level, edge: SCO.trig.edge }, dt_us: SCO.dt_us, values: SCO.values, after: SCO.after };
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

// --- chart ---------------------------------------------------------------------------------------------------------------

const LANE_H = 120;
const PAD = { l: 72, r: 16, t: 22, b: 6 };
const NS = "http://www.w3.org/2000/svg";
const sv = (tag, attrs) => {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) e.setAttribute(k, v);
  return e;
};
const nice = (x) => {
  if (!Number.isFinite(x)) return "–";
  if (x === 0) return "0";
  const a = Math.abs(x);
  return a >= 1000 ? x.toFixed(0) : a >= 10 ? x.toFixed(1) : a >= 1 ? x.toFixed(2) : x.toFixed(4);
};
// the channel's sample nearest to t (ms), or -1 outside it
function scIndex(c, t) {
  const i = Math.round(((t - c.t0_ms) * 1000) / c.dt_us);
  return i >= 0 && i < c.values.length ? i : -1;
}
const scAt = (c, t) => { const i = scIndex(c, t); return i < 0 ? NaN : c.values[i]; };

function scDraw() {
  const box = $("scope-chart");
  const read = $("scope-readout");
  if (!box) return;
  box.replaceChildren();
  read.replaceChildren();
  const rec = SCO.rec;
  if (!rec || !rec.channels.length) {
    box.appendChild(el("p", "muted", "No recording yet: add axes, choose signals and a trigger, then Start."));
    return;
  }
  const W = Math.max(320, box.clientWidth || 800);
  const from = rec.t_from_ms, to = rec.t_to_ms > from ? rec.t_to_ms : from + 1;
  const plotW = W - PAD.l - PAD.r;
  const xOf = (t) => PAD.l + ((t - from) / (to - from)) * plotW;
  const tOf = (x) => from + ((x - PAD.l) / plotW) * (to - from);
  const lanes = [];
  rec.channels.forEach((c, li) => {
    const vals = c.values.filter(Number.isFinite);
    let lo = vals.length ? Math.min(...vals) : 0;
    let hi = vals.length ? Math.max(...vals) : 1;
    if (hi === lo) { hi += 1; lo -= 1; }
    const H = LANE_H;
    const yOf = (v) => PAD.t + (1 - (v - lo) / (hi - lo)) * (H - PAD.t - PAD.b);
    const ch = `ch${((c.channel || li + 1) - 1) % 4 + 1}`;
    const s = sv("svg", { width: W, height: H, class: "scope-lane", role: "img",
      "aria-label": `${c.axis} channel ${c.channel}: ${c.name} (${c.signal}), ${nice(lo)} to ${nice(hi)} ${c.unit}` });
    for (const v of [lo, (lo + hi) / 2, hi]) {
      s.appendChild(sv("line", { x1: PAD.l, x2: W - PAD.r, y1: yOf(v), y2: yOf(v), class: "scope-grid" }));
      const t = sv("text", { x: PAD.l - 6, y: yOf(v) + 4, class: "scope-tick", "text-anchor": "end" });
      t.textContent = nice(v);
      s.appendChild(t);
    }
    if (from <= 0 && to >= 0) s.appendChild(sv("line", { x1: xOf(0), x2: xOf(0), y1: PAD.t, y2: H - PAD.b, class: "scope-trig" }));
    // straight lines from value to value (no smoothing); a dot on every value once they are 5 px or more apart
    const pts = [];
    c.values.forEach((v, i) => { if (Number.isFinite(v)) pts.push([xOf(c.t0_ms + (i * c.dt_us) / 1000), yOf(v)]); });
    s.appendChild(sv("polyline", { points: pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" "), class: `scope-line ${ch}` }));
    if (pts.length > 1 && (pts[pts.length - 1][0] - pts[0][0]) / (pts.length - 1) >= 5) {
      for (const [x, y] of pts) s.appendChild(sv("circle", { cx: x.toFixed(1), cy: y.toFixed(1), r: 2, class: `scope-pt ${ch}` }));
    }
    const title = sv("text", { x: PAD.l, y: 14, class: "scope-title" });
    title.textContent = `${c.axis ? c.axis + " · " : ""}Ch ${c.channel} · ${c.name} (${c.signal})${c.unit ? " in " + c.unit : ""}`;
    s.appendChild(sv("rect", { x: PAD.l - 14, y: 5, width: 10, height: 10, rx: 2, class: `scope-key ${ch}` }));
    s.appendChild(title);
    const curs = {};
    for (const k of ["A", "B"]) {
      const t = SCO.cur[k];
      if (t === null) continue;
      s.appendChild(sv("line", { x1: xOf(t), x2: xOf(t), y1: PAD.t, y2: H - PAD.b, class: "sc-cur" }));
      if (li === 0) {
        const lab = sv("text", { x: xOf(t) + 3, y: PAD.t + 10, class: "sc-curlab" });
        lab.textContent = k;
        s.appendChild(lab);
      }
      curs[k] = true;
    }
    const cross = sv("line", { y1: PAD.t, y2: H - PAD.b, class: "scope-cross", visibility: "hidden" });
    const dot = sv("circle", { r: 4, class: `scope-dot ${ch}`, visibility: "hidden" });
    s.append(cross, dot);
    lanes.push({ c, yOf, cross, dot });
    box.appendChild(s);
  });
  // time axis
  const ax = sv("svg", { width: W, height: 28, class: "scope-axis", "aria-hidden": "true" });
  for (let k = 0; k <= 8; k++) {
    const t = from + (k / 8) * (to - from);
    const x = xOf(t);
    ax.appendChild(sv("line", { x1: x, x2: x, y1: 0, y2: 5, class: "scope-grid" }));
    const tx = sv("text", { x, y: 18, class: "scope-tick", "text-anchor": k === 0 ? "start" : k === 8 ? "end" : "middle" });
    tx.textContent = nice(t) + (k === 8 ? " ms" : "");
    ax.appendChild(tx);
  }
  box.appendChild(ax);

  // readout table: the values under the crosshair and at the cursors; statistics between the cursors (or over all)
  const { A, B } = SCO.cur;
  const both = A !== null && B !== null;
  const [ta, tb] = both ? [Math.min(A, B), Math.max(A, B)] : [from, to];
  const t = el("table", "de-conn scope-table");
  t.id = "sc-table";
  const th = el("tr");
  for (const h of ["Channel", "Signal", "Value", "A", "B", "B − A", "Min", "Max", "Mean"]) th.appendChild(el("th", "", h));
  const thead = el("thead");
  thead.appendChild(th);
  const tbody = el("tbody");
  const fmt = (v, u) => (Number.isFinite(v) ? `${nice(v)} ${u}`.trim() : "–");
  const cells = rec.channels.map((c, li) => {
    const inWin = c.values.filter((v, i) => { const tt = c.t0_ms + (i * c.dt_us) / 1000; return Number.isFinite(v) && tt >= ta - 1e-9 && tt <= tb + 1e-9; });
    const va = A === null ? NaN : scAt(c, A), vb = B === null ? NaN : scAt(c, B);
    const r = el("tr");
    const key = el("td", "");
    key.append(el("span", `scope-sw ch${((c.channel || li + 1) - 1) % 4 + 1}`), ` ${c.axis ? c.axis + " · " : ""}${c.channel}`);
    const vc = el("td", "mono", "–");
    const mean = inWin.length ? inWin.reduce((x, y) => x + y, 0) / inWin.length : NaN;
    r.append(key, el("td", "", `${c.name} (${c.signal})`), vc, el("td", "mono", fmt(va, c.unit)), el("td", "mono", fmt(vb, c.unit)),
      el("td", "mono", fmt(vb - va, c.unit)),
      el("td", "mono", inWin.length ? fmt(Math.min(...inWin), c.unit) : "–"), el("td", "mono", inWin.length ? fmt(Math.max(...inWin), c.unit) : "–"),
      el("td", "mono", fmt(mean, c.unit)));
    tbody.appendChild(r);
    return vc;
  });
  const dt = both ? Math.abs(B - A) : NaN;
  const curText = `A ${A === null ? "–" : nice(A) + " ms"}, B ${B === null ? "–" : nice(B) + " ms"}` +
    (both ? `, Δt ${nice(dt)} ms${dt > 0 ? ` (1/Δt ${nice(1000 / dt)} Hz)` : ""}; min/max/mean between A and B` : "; min/max/mean over the whole recording");
  const cap = el("caption", "", "");
  cap.id = "sc-caption";
  const head = `${nice(to - from)} ms shown, time 0 = trigger of the lead (${rec.lead || (rec.axes[0] || {}).label || ""}). `;
  const offs = (rec.axes || []).slice(1).filter((a) => a.offset_ms !== undefined).map((a) => `${a.label} +${nice(a.offset_ms)} ms${a.time_from === "app" ? " (no drive time stamp)" : ""}`);
  cap.textContent = head + curText + (offs.length ? ". Triggered after the lead: " + offs.join(", ") : "") + (rec.warning ? ". " + rec.warning : "");
  t.append(cap, thead, tbody);
  read.appendChild(t);

  const show = (tt) => {
    lanes.forEach(({ c, yOf, cross, dot }, k) => {
      const v = scAt(c, tt);
      const x = xOf(tt);
      cross.setAttribute("x1", x);
      cross.setAttribute("x2", x);
      cross.setAttribute("visibility", "visible");
      if (Number.isFinite(v)) {
        dot.setAttribute("cx", x);
        dot.setAttribute("cy", yOf(v));
        dot.setAttribute("visibility", "visible");
      } else dot.setAttribute("visibility", "hidden");
      cells[k].textContent = fmt(v, c.unit);
    });
  };
  const tAt = (ev) => {
    const r = box.getBoundingClientRect();
    const x = ev.clientX - r.left;
    return x < PAD.l || x > W - PAD.r ? null : tOf(x);
  };
  box.onmousemove = (ev) => { const tt = tAt(ev); if (tt !== null) { SCO.cur.hover = tt; show(tt); } };
  box.onmouseleave = () => lanes.forEach(({ cross, dot }) => { cross.setAttribute("visibility", "hidden"); dot.setAttribute("visibility", "hidden"); });
  box.onclick = (ev) => {
    const tt = tAt(ev);
    if (tt === null) return;
    SCO.cur[SCO.cur.place] = tt;
    if (SCO.cur.place === "A") {                    // next click places B
      SCO.cur.place = "B";
      const b = document.querySelector('#sc-place input[value="B"]');
      if (b) b.checked = true;
    }
    scDraw();
    show(tt);
  };
  box.title = "Move over the chart to read values; a click places the chosen cursor";
}
