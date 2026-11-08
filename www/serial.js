// SPDX-License-Identifier: MIT
// Serial commissioning (its own ctrlX menu entry /drive-engineering/serial, embedded; not in the Drive Engineering window): one job over a set of drives / axes through DRIVE Connect
// (app/serial.py): back up a set (one file per axis), load = clone one file into every selected axis OR restore a
// saved set onto its own axes, firmware download one drive at a time from the LAST drive on the EtherCAT line back to
// the nearest, each restarted with C6400 (user 2026-11-08). REST: GET /serial, /parsets, /parfiles, /firmware-files,
// PUT /firmware-files/<name>, POST /serial/{backup,clone,restore,firmware}.

"use strict";

const SER = { pick: new Set(), job: null, sets: {}, files: [], fw: [], timer: null, loadMode: "clone" };
const serKey = (d, s) => d + "/" + s;
const serStamp = () => { const t = new Date(); const p = (n) => String(n).padStart(2, "0"); return `set-${t.getFullYear()}${p(t.getMonth() + 1)}${p(t.getDate())}-${p(t.getHours())}${p(t.getMinutes())}`; };

function serAxes() {
  const out = [];
  for (const drv of S.drives) for (const ax of drv.axes || []) {
    if (SER.pick.has(serKey(drv.id, ax.id))) out.push({ drive: drv.id, sub: ax.id, label: `${drv.deviceType || drv.id} · ${ax.name}` });
  }
  return out;
}
const serDrives = () => [...new Set(serAxes().map((a) => a.drive))];
const serBusy = () => SER.job && SER.job.state === "running";
const ecOf = (drv) => Math.max(0, ...(drv.axes || []).map((a) => parseInt(a.ethercat, 10) || 0)) || null;

// a button of the serial page (all the same width, like the setup page)
function serButton(text, name, fn, hint, when, whenHint, cls) {
  const b = el("button", cls || "btn", text);
  b.dataset.act = name;
  b.onclick = async () => {
    const call = fn();
    if (!call) return;
    b.disabled = true;
    try {
      SER.job = await api(call[0], call[1], call[2], call[3]);
      banner(`${name}: started`, true);
      serPoll();
    } catch (e) {
      banner(`${name}: ${e.message}`);
    } finally {
      serUpdate();
    }
  };
  b.update = () => {
    const off = serBusy() || (when && !when());
    b.disabled = !!off;
    b.title = serBusy() ? "A serial job is running" : off ? (typeof whenHint === "function" ? whenHint() : whenHint) : hint;
  };
  return b;
}

const SER_CONTROLS = [];
function serUpdate() { for (const c of SER_CONTROLS) c.update(); }

function serRow(label, control, hint) {
  const tr = el("tr");
  const th = el("th", "", label);
  th.scope = "row";
  const td = el("td");
  td.colSpan = 2;
  td.appendChild(control);
  tr.append(th, td);
  if (hint) tr.title = hint;
  return tr;
}

function serTable(rows) {
  const t = el("table", "de-t");
  const cols = el("colgroup");
  for (const c of ["c-l", "c-v", "c-u"]) cols.appendChild(el("col", c));
  const tb = el("tbody");
  rows.forEach((r) => tb.appendChild(r));
  t.append(cols, tb);
  return t;
}

function serBox(title, ...kids) {
  const f = el("fieldset", "gb wide");
  const lg = el("legend");
  lg.appendChild(el("span", "gb-title", title));
  f.appendChild(lg);
  for (const k of kids) if (k) f.appendChild(k);
  return f;
}

// --- the drives table with check boxes ----------------------------------------------------------------------

function serDrivesBox() {
  const t = el("table", "de-conn ser-drives");
  const head = el("tr");
  for (const h of ["", "Drive / axis", "EtherCAT", "Hardware", "Firmware", "Mode", "State"]) head.appendChild(el("th", "", h));
  const thead = el("thead");
  thead.appendChild(head);
  const tb = el("tbody");
  t.append(thead, tb);
  const checks = [];
  for (const drv of S.drives) {
    const axes = drv.axes || [];
    const dr = el("tr", "ser-drive");
    const dc = el("input");
    dc.type = "checkbox";
    dc.setAttribute("aria-label", "Select every axis of " + drv.id);
    dc.title = "Select every axis of this drive";
    dc.onchange = () => { for (const ax of axes) dc.checked ? SER.pick.add(serKey(drv.id, ax.id)) : SER.pick.delete(serKey(drv.id, ax.id)); serUpdate(); };
    const td0 = el("td");
    td0.appendChild(dc);
    dr.append(td0, el("td", "", `${drv.deviceType || ""} ${drv.serialNumber || drv.id}`.trim()), el("td", "", ecOf(drv) ? String(ecOf(drv)) : "–"),
      el("td", "", (axes[0] && axes[0].hardware) || "–"), el("td", "", (axes[0] && axes[0].firmware) || "–"), el("td"), el("td"));
    dr.dataset.drive = drv.id;
    tb.appendChild(dr);
    checks.push({ update() {
      const n = axes.filter((ax) => SER.pick.has(serKey(drv.id, ax.id))).length;
      dc.checked = !!n && n === axes.length;
      dc.indeterminate = !!n && n < axes.length;
      dc.disabled = serBusy();
    } });
    for (const ax of axes) {
      const r = el("tr");
      const c = el("input");
      c.type = "checkbox";
      c.dataset.axis = serKey(drv.id, ax.id);
      c.setAttribute("aria-label", `Select ${drv.id} ${ax.name}`);
      c.title = "Include this axis";
      c.onchange = () => { c.checked ? SER.pick.add(serKey(drv.id, ax.id)) : SER.pick.delete(serKey(drv.id, ax.id)); serUpdate(); };
      const td = el("td");
      td.appendChild(c);
      const mode = el("td"), state = el("td");
      r.append(td, el("td", "ser-axis", ax.name), el("td", "", ax.ethercat || "–"), el("td", "", ax.hardware || "–"), el("td", "", ax.firmware || "–"), mode, state);
      tb.appendChild(r);
      checks.push({ update() {
        c.checked = SER.pick.has(serKey(drv.id, ax.id));
        c.disabled = serBusy();
        const st = S.status[key(drv.id, ax.id)] || {};
        mode.textContent = st.mode || "–";
        state.textContent = st.state ? st.state + (st.diagnosis && st.diagnosis.number ? " · " + st.diagnosis.number : "") : "–";
        state.className = st.error ? "k-error" : "";
      } });
    }
  }
  SER_CONTROLS.push(...checks);
  const all = serButton("All", "Select all", () => { for (const d of S.drives) for (const a of d.axes || []) SER.pick.add(serKey(d.id, a.id)); serUpdate(); return null; }, "Select every axis");
  const none = serButton("None", "Select none", () => { SER.pick.clear(); serUpdate(); return null; }, "Clear the selection");
  const info = el("output", "de-out");
  SER_CONTROLS.push(all, none, { update() { const a = serAxes(); info.textContent = `${a.length} axes on ${serDrives().length} drives selected`; } });
  return serBox("Drives and axes", t, serTable([serRow("Select", btnRow(all, none), "Select or clear every axis"), serRow("Selected", info)]));
}

// --- backup / load / firmware ---------------------------------------------------------------------------------

function serBackupBox() {
  const name = el("input", "de-box");
  name.value = serStamp();
  name.setAttribute("aria-label", "Set name");
  name.title = "Name of the set; each axis's file is <set>_<drive>_<axis>.par in DRIVE Connect's folder";
  const kind = el("select", "de-select");
  for (const [v, t] of [["backup", "Backup parameters (recommended)"], ["all", "All parameters"]]) { const o = el("option", "", t); o.value = v; kind.appendChild(o); }
  kind.title = "Backup = the drive's backup list (S-0-0192); All fails on some drives (XCS2: P-0-3908.10.3)";
  const go = serButton("Back up", "Back up set", () => ["POST", "/serial/backup", { axes: serAxes(), name: name.value.trim(), kind: kind.value }],
    "Saves every selected axis to its own file, one after the other", () => serAxes().length > 0, "Select axes first", "btn primary");
  SER_CONTROLS.push(go);
  return serBox("Backup a set", serTable([serRow("Set name", name), serRow("Content", kind), serRow("Back up", btnRow(go), "One file per selected axis")]));
}

function serLoadBox() {
  const mode = el("div", "de-radios");
  const fileSel = el("select", "de-select");
  fileSel.title = "Parameter file in DRIVE Connect's folder";
  const setSel = el("select", "de-select");
  setSel.title = "A set saved by Backup a set";
  const psel = el("select", "de-select");
  for (const n of [0, 1, 2]) { const o = el("option", "", "Parameter set " + n); o.value = String(n); psel.appendChild(o); }
  psel.title = "The drive's parameter set the file is loaded into";
  const rows = {};
  for (const [v, t, h] of [["clone", "Clone: one file into every selected axis", "Machines of the same type: the same file into many axes"],
    ["restore", "Restore a set: each axis gets its own file back", "The set's files go back onto the axes they were saved from"]]) {
    const lab = el("label", "de-radio");
    const r = el("input");
    r.type = "radio";
    r.name = "ser-load";
    r.value = v;
    r.checked = SER.loadMode === v;
    r.onchange = () => { SER.loadMode = v; serUpdate(); };
    lab.append(r, " " + t);
    lab.title = h;
    mode.appendChild(lab);
  }
  rows.file = serRow("File", fileSel);
  rows.set = serRow("Set", setSel);
  const go = serButton("Load", "Load parameters", () => {
    if (SER.loadMode === "clone") {
      const axes = serAxes();
      if (!window.confirm(`Load ${fileSel.value} into ${axes.length} axes?\n\n${axes.map((a) => a.label).join("\n")}\n\nTheir parameters are overwritten.`)) return null;
      return ["POST", "/serial/clone", { axes, file: fileSel.value, set: +psel.value }];
    }
    const s = SER.sets[setSel.value];
    if (!window.confirm(`Restore the set ${setSel.value} (${s.files.length} axes)?\n\n${s.files.map((f) => `${f.axis || f.sub} ← ${f.file}`).join("\n")}\n\nTheir parameters are overwritten.`)) return null;
    return ["POST", "/serial/restore", { name: setSel.value, set: +psel.value }];
  }, "Loads the parameters, one axis after the other",
  () => (SER.loadMode === "clone" ? serAxes().length > 0 && !!fileSel.value : !!setSel.value),
  () => (SER.loadMode === "clone" ? (!fileSel.value ? "No parameter file in DRIVE Connect's folder" : "Select axes first") : "No saved set"), "btn primary");
  SER_CONTROLS.push(go, { update() {
    rows.file.hidden = SER.loadMode !== "clone";
    rows.set.hidden = SER.loadMode !== "restore";
    const keepF = fileSel.value, keepS = setSel.value;
    fileSel.replaceChildren(...SER.files.map((f) => { const o = el("option", "", `${f.name}${f.count ? ` (${f.count} parameters)` : ""}`); o.value = f.name; return o; }));
    if (keepF) fileSel.value = keepF;
    setSel.replaceChildren(...Object.entries(SER.sets).sort((a, b) => b[1].made - a[1].made).map(([n, s]) => {
      const o = el("option", "", `${n} – ${s.files.length} axes, ${fmtTime(s.made)}`); o.value = n; return o;
    }));
    if (keepS) setSel.value = keepS;
  } });
  return serBox("Load parameters", serTable([serRow("Mode", mode), rows.file, rows.set, serRow("Into", psel), serRow("Load", btnRow(go))]));
}

function serFirmwareBox() {
  const sel = el("select", "de-select");
  sel.title = "Firmware file (*.fwa / *.ibf) in DRIVE Connect's folder";
  const file = el("input");
  file.type = "file";
  file.accept = ".fwa,.ibf";
  file.className = "ser-file";
  file.title = "Choose a firmware file to upload to DRIVE Connect's folder";
  const up = serButton("Upload", "Upload firmware", () => {
    const f = file.files && file.files[0];
    if (!f) { banner("Upload firmware: choose a file first"); return null; }
    (async () => {
      up.disabled = true;
      try {
        const r = await api("PUT", "/firmware-files/" + encodeURIComponent(f.name), f, { raw: true });
        await r.json();
        banner(`Upload firmware: ${f.name} uploaded`, true);
        await serLoadLists();
        sel.value = f.name;
      } catch (e) {
        banner("Upload firmware: " + e.message);
      } finally {
        serUpdate();
      }
    })();
    return null;
  }, "Copies the file into DRIVE Connect's folder of the active configuration");
  const order = el("output", "de-out");
  order.id = "ser-fw-order";
  const orderList = () => serDrives().map((id) => S.drives.find((d) => d.id === id)).filter(Boolean)
    .sort((a, b) => (ecOf(b) || -1) - (ecOf(a) || -1));
  const go = serButton("Download", "Firmware download", () => {
    const list = orderList();
    if (!window.confirm(`Download ${sel.value} to ${list.length} drives?\n\nOrder (last drive on the EtherCAT line first):\n${list.map((d, i) => `${i + 1}. ${d.deviceType || ""} ${d.id} (EtherCAT ${ecOf(d) || "?"}, now ${(d.axes[0] || {}).firmware || "?"})`).join("\n")}\n\nEach drive is switched to CM, downloads (can't be stopped), and restarts (C6400). Drive enable must be off. After a failure the remaining drives are skipped.`)) return null;
    return ["POST", "/serial/firmware", { drives: list.map((d) => d.id), file: sel.value }];
  }, "One drive at a time, last on the bus first; each restarts after its download",
  () => serDrives().length > 0 && !!sel.value, () => (!sel.value ? "Upload a firmware file first" : "Select axes first"), "btn primary");
  SER_CONTROLS.push(up, go, { update() {
    const keep = sel.value;
    sel.replaceChildren(...SER.fw.map((f) => { const o = el("option", "", `${f.name} (${(f.size / 1048576).toFixed(1)} MB)`); o.value = f.name; return o; }));
    if (keep) sel.value = keep;
    const list = orderList();
    order.textContent = list.length ? list.map((d) => `${d.deviceType || d.id}${ecOf(d) ? " @" + ecOf(d) : ""}`).join(" → ") : "–";
  } });
  return serBox("Firmware", serTable([serRow("File", sel), serRow("New file", btnRow(file, up)), serRow("Order", order,
    "Last drive on the EtherCAT line first: a drive restarting in the middle cuts off the drives behind it"), serRow("Download", btnRow(go))]));
}

// --- progress -------------------------------------------------------------------------------------------------

const SER_STATE = { waiting: "Waiting", running: "Running", done: "Done", failed: "Failed", skipped: "Skipped" };

function serProgressBox() {
  const t = el("table", "de-conn ser-progress");
  const head = el("tr");
  for (const h of ["Drive / axis", "File", "State", "Progress", "Info"]) head.appendChild(el("th", "", h));
  const thead = el("thead");
  thead.appendChild(head);
  const tb = el("tbody");
  t.append(thead, tb);
  const sum = el("output", "de-out");
  sum.id = "ser-state";
  SER_CONTROLS.push({ update() {
    const j = SER.job;
    tb.replaceChildren();
    if (!j || j.state === "idle") { sum.textContent = "No serial job yet"; return; }
    const what = { backup: `Backup of set ${j.set}`, clone: `Clone of ${j.file}`, restore: `Restore of set ${j.set}`, firmware: `Firmware ${j.file}` }[j.action] || j.action;
    sum.textContent = `${what}: ${j.state === "running" ? "running" : j.state === "done" ? "done " + fmtTime(j.finished) : `${j.failed || 0} failed or skipped`}${j.error ? " – " + j.error : ""}`;
    sum.className = "de-out" + (j.state === "failed" ? " bad" : j.state === "running" ? " warn" : "");
    for (const it of j.items || []) {
      const r = el("tr", "st-" + it.state);
      const prog = el("td");
      const m = el("progress");
      m.max = 100;
      m.value = it.progress || 0;
      m.title = `${it.progress || 0} %`;
      prog.appendChild(m);
      r.append(el("td", "", it.label || `${it.drive} ${it.sub || ""}`), el("td", "mono", it.file || "–"),
        el("td", it.state === "failed" ? "k-error" : "", SER_STATE[it.state] || it.state), prog, el("td", "", it.error || it.info || ""));
      tb.appendChild(r);
    }
  } });
  return serBox("Progress", serTable([serRow("Job", sum)]), t);
}

async function serLoadLists() {
  const [sets, files, fw] = await Promise.all([api("GET", "/parsets"), api("GET", "/parfiles"), api("GET", "/firmware-files")]);
  SER.sets = sets;
  SER.files = files;
  SER.fw = fw;
  serUpdate();
}

async function serPoll() {
  clearTimeout(SER.timer);
  try {
    SER.job = await api("GET", "/serial");
  } catch (e) {
    banner("Serial commissioning: " + e.message);
  }
  serUpdate();
  if (!$("ser-state") || !$("ser-state").isConnected) return;
  if (serBusy()) SER.timer = setTimeout(serPoll, 700);
  else serLoadLists().catch(() => {});
}

// states of every axis (mode, state) for the table
function serStatuses() {
  for (const drv of S.drives) for (const ax of drv.axes || []) {
    api("GET", axisUrl(drv.id, ax.id) + "/status").then((st) => { S.status[key(drv.id, ax.id)] = st; serUpdate(); }).catch(() => {});
  }
}

async function openSerial() {
  resetPage();
  deReset();
  showPanel("page-view");
  pageHead("Serial commissioning", "Back up, load and update firmware on a set of drives at once, one after the other, through DRIVE Connect");
  SER_CONTROLS.length = 0;
  const body = $("page-body");
  body.replaceChildren();
  body.appendChild(deGrid(serDrivesBox(), serBackupBox(), serLoadBox(), serFirmwareBox(), serProgressBox()));
  serUpdate();
  serStatuses();
  try { await serLoadLists(); } catch (e) { banner("Serial commissioning: " + e.message); }
  serPoll();
}
