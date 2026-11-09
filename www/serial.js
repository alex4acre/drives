// SPDX-License-Identifier: MIT
// Serial commissioning (its own ctrlX menu entry /drive-engineering/serial, embedded; not in the Drive Engineering
// window): one job over many drives / axes through DRIVE Connect (app/serial.py), all at the same time (user
// 2026-11-08). The drives table is where everything is chosen:
//   - each axis row: a parameter file (a single file, or a set and then which axis of the set) -> Restore
//   - each drive row: a firmware file (or "Apply to all") -> Download, restart automatically or with Restart drives
//   - backup: option buttons pick a Back up button per axis row, or check axes and back them up as one set
// Files window: upload / download .par, .fwa and .ibf over the ctrlX solutions WebDAV share
// (/solutions/webdav/appdata/DRIVEConnect/<file>, user: ctrlX standard processes); the app only lists the folder.
// REST: GET /serial, /parsets, /parfiles, /firmware-files; POST /serial/{backup,restore,firmware,restart};
// one axis: POST /axes/<d>/<s>/backup, GET .../parjob.

"use strict";

const SER = { pick: new Set(), job: null, sets: {}, files: [], fw: [], timer: null, polls: 0,
  backupMode: "axis", map: {}, fwmap: {}, axisJobs: {} };
const WEBDAV = "/solutions/webdav/appdata/DRIVEConnect/";
const serKey = (d, s) => d + "/" + s;
const serStamp = () => { const t = new Date(); const p = (n) => String(n).padStart(2, "0"); return `${t.getFullYear()}${p(t.getMonth() + 1)}${p(t.getDate())}-${p(t.getHours())}${p(t.getMinutes())}`; };
const serAxisLabel = (drv, ax) => `${drv.deviceType || drv.id} · ${ax.name}`;

function serAxes() {
  const out = [];
  for (const drv of S.drives) for (const ax of drv.axes || []) {
    if (SER.pick.has(serKey(drv.id, ax.id))) out.push({ drive: drv.id, sub: ax.id, label: serAxisLabel(drv, ax) });
  }
  return out;
}
const serBusy = () => SER.job && SER.job.state === "running";
const ecOf = (drv) => Math.max(0, ...(drv.axes || []).map((a) => parseInt(a.ethercat, 10) || 0)) || null;
const serDriveName = (id) => { const d = S.drives.find((x) => x.id === id); return d ? `${d.deviceType || ""} ${d.serialNumber || d.id}`.trim() : id; };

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

function serSelect(hint, label) {
  const s = el("select", "de-select ser-sel");
  s.title = hint;
  s.setAttribute("aria-label", label);
  return s;
}

function serOption(value, text, title) {
  const o = el("option", "", text);
  o.value = value;
  if (title) o.title = title;
  return o;
}

// --- parameter file mapping ------------------------------------------------------------------------------------
// SER.map[axis key] = {src: "set:<name>" | "file:<name>" | "", entry: "<file of the set>"}

const serSetFiles = () => new Set(Object.values(SER.sets).flatMap((s) => (s.files || []).map((f) => f.file)));

function serSrcOptions(sel) {
  const keep = sel.value;
  const inSets = serSetFiles();
  const none = serOption("", "–");
  const gs = el("optgroup");
  gs.label = "Sets (one file per axis)";
  for (const [n, s] of Object.entries(SER.sets).sort((a, b) => b[1].made - a[1].made)) {
    gs.appendChild(serOption("set:" + n, `${n} (${(s.files || []).length} axes)`, `Saved ${fmtTime(s.made)}`));
  }
  const gf = el("optgroup");
  gf.label = "Single files";
  for (const f of SER.files) {
    if (inSets.has(f.name)) continue;
    gf.appendChild(serOption("file:" + f.name, f.name, `${f.motor || ""}${f.count ? `, ${f.count} parameters` : ""}`));
  }
  sel.replaceChildren(none, ...(gs.children.length ? [gs] : []), ...(gf.children.length ? [gf] : []));
  sel.value = keep;
  if (sel.value !== keep) sel.value = "";
}

// the set entry an axis gets by default: its own drive + axis, then its own drive, then the first
function serDefaultEntry(setName, drive, sub) {
  const files = ((SER.sets[setName] || {}).files) || [];
  const f = files.find((x) => x.drive === drive && x.sub === sub) || files.find((x) => x.drive === drive) || files[0];
  return f ? f.file : "";
}

function serSetSrc(drive, sub, src) {
  const k = serKey(drive, sub);
  if (!src) { delete SER.map[k]; return; }
  const entry = src.startsWith("set:") ? serDefaultEntry(src.slice(4), drive, sub) : "";
  SER.map[k] = { src, entry };
}

// the file an axis would get, "" if none
function serMappedFile(drive, sub) {
  const m = SER.map[serKey(drive, sub)];
  if (!m || !m.src) return "";
  if (m.src.startsWith("file:")) return m.src.slice(5);
  return m.entry || "";
}

function serRestoreItems() {
  const out = [];
  for (const drv of S.drives) for (const ax of drv.axes || []) {
    const file = serMappedFile(drv.id, ax.id);
    if (file) out.push({ drive: drv.id, sub: ax.id, label: serAxisLabel(drv, ax), file });
  }
  return out;
}

function serFirmwareItems() {
  return S.drives.filter((d) => SER.fwmap[d.id]).map((d) => ({ drive: d.id, label: serDriveName(d.id), file: SER.fwmap[d.id] }))
    .sort((a, b) => (ecOf(S.drives.find((d) => d.id === b.drive)) || -1) - (ecOf(S.drives.find((d) => d.id === a.drive)) || -1));
}

// --- one axis's own backup (Back up button in its row) ---------------------------------------------------------

function serAxisBackup(drv, ax, kind) {
  const b = el("button", "btn", "Back up");
  b.dataset.act = "Back up axis";
  b.dataset.axis = serKey(drv.id, ax.id);
  const out = el("span", "ser-axis-job");
  const k = serKey(drv.id, ax.id);
  b.onclick = async () => {
    const name = `${drv.deviceType || "drive"}_${drv.serialNumber || drv.id}_${ax.id}-${serStamp()}`.replace(/[^A-Za-z0-9._-]/g, "_");
    b.disabled = true;
    try {
      SER.axisJobs[k] = await api("POST", axisUrl(drv.id, ax.id) + "/backup", { name, kind: kind() });
      serAxisPoll(drv.id, ax.id);
    } catch (e) {
      banner("Back up axis: " + e.message);
    }
    serUpdate();
  };
  return { b, out, update() {
    const j = SER.axisJobs[k];
    const running = j && j.state === "running";
    b.disabled = serBusy() || running;
    b.title = serBusy() ? "A serial job is running" : running ? "Backup of this axis is running" : "Saves this axis to its own file in DRIVE Connect's folder";
    out.className = "ser-axis-job" + (j && j.state === "failed" ? " k-error" : "");
    out.textContent = !j ? "" : running ? `${j.progress || 0} %` : j.state === "done" ? `✓ ${j.file}` : j.state === "failed" ? "failed" : "";
    out.title = j && j.error ? j.error : j && j.file ? j.file : "";
  } };
}

async function serAxisPoll(drive, sub) {
  const k = serKey(drive, sub);
  try {
    SER.axisJobs[k] = await api("GET", axisUrl(drive, sub) + "/parjob");
  } catch (e) {
    return;
  }
  serUpdate();
  if (SER.axisJobs[k].state === "running") setTimeout(() => serAxisPoll(drive, sub), 700);
  else serLoadLists().catch(() => {});
}

// --- the drives table: selection, state, parameter file, firmware file, own backup -------------------------------

function serDrivesBox(kindSel) {
  const t = el("table", "de-conn ser-drives");
  const head = el("tr");
  const HEAD = [["", "Check axes for Back up as a set and for Apply to selected"], ["Drive / axis", ""], ["EtherCAT", "EtherCAT address"],
    ["Hardware", ""], ["Firmware", "Firmware now"], ["Mode", "Drive mode (S-0-0424)"], ["State", "Axis state and diagnosis"],
    ["Parameter file", "File or set to restore into this axis"], ["Axis in file", "For a set: which axis's file of the set"],
    ["Firmware file", "Firmware to download into this drive"], ["Back up", "This axis on its own, to its own file"]];
  for (const [h, tip] of HEAD) { const th = el("th", h === "Back up" ? "ser-col-backup" : "", h); if (tip) th.title = tip; head.appendChild(th); }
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
    const fwSel = serSelect("Firmware file (*.fwa / *.ibf) for this drive; empty = no download", "Firmware file for " + drv.id);
    fwSel.dataset.drive = drv.id;
    fwSel.onchange = () => { if (fwSel.value) SER.fwmap[drv.id] = fwSel.value; else delete SER.fwmap[drv.id]; serUpdate(); };
    const fwTd = el("td");
    fwTd.appendChild(fwSel);
    dr.append(td0, el("td", "", serDriveName(drv.id)), el("td", "", ecOf(drv) ? String(ecOf(drv)) : "–"),
      el("td", "", (axes[0] && axes[0].hardware) || "–"), el("td", "", (axes[0] && axes[0].firmware) || "–"), el("td"), el("td"),
      el("td"), el("td"), fwTd, el("td", "ser-col-backup"));
    dr.dataset.drive = drv.id;
    tb.appendChild(dr);
    checks.push({ update() {
      const n = axes.filter((ax) => SER.pick.has(serKey(drv.id, ax.id))).length;
      dc.checked = !!n && n === axes.length;
      dc.indeterminate = !!n && n < axes.length;
      dc.disabled = serBusy();
      const keep = SER.fwmap[drv.id] || "";
      fwSel.replaceChildren(serOption("", "–"), ...SER.fw.map((f) => serOption(f.name, f.name, `${(f.size / 1048576).toFixed(1)} MB`)));
      fwSel.value = keep;
      if (fwSel.value !== keep) delete SER.fwmap[drv.id];
      fwSel.disabled = serBusy();
    } });
    for (const ax of axes) {
      const k = serKey(drv.id, ax.id);
      const r = el("tr");
      r.dataset.axis = k;
      const c = el("input");
      c.type = "checkbox";
      c.dataset.axis = k;
      c.setAttribute("aria-label", `Select ${drv.id} ${ax.name}`);
      c.title = "Include this axis";
      c.onchange = () => { c.checked ? SER.pick.add(k) : SER.pick.delete(k); serUpdate(); };
      const td = el("td");
      td.appendChild(c);
      const mode = el("td"), state = el("td");
      const src = serSelect("Parameter file or set to restore into this axis; empty = not restored", `Parameter file for ${drv.id} ${ax.name}`);
      src.dataset.axis = k;
      src.onchange = () => { serSetSrc(drv.id, ax.id, src.value); serUpdate(); };
      const entry = serSelect("Which axis's file of the set goes into this axis", `Axis in file for ${drv.id} ${ax.name}`);
      entry.dataset.axis = k;
      entry.onchange = () => { if (SER.map[k]) SER.map[k].entry = entry.value; serUpdate(); };
      const srcTd = el("td"), entryTd = el("td");
      srcTd.appendChild(src);
      entryTd.appendChild(entry);
      const own = serAxisBackup(drv, ax, () => kindSel.value);
      const bTd = el("td", "ser-col-backup");
      const bWrap = el("div", "de-btns");
      bWrap.append(own.b, own.out);
      bTd.appendChild(bWrap);
      r.append(td, el("td", "ser-axis", ax.name), el("td", "", ax.ethercat || "–"), el("td", "", ax.hardware || "–"), el("td", "", ax.firmware || "–"),
        mode, state, srcTd, entryTd, el("td"), bTd);
      tb.appendChild(r);
      checks.push(own, { update() {
        c.checked = SER.pick.has(k);
        c.disabled = serBusy();
        const st = S.status[key(drv.id, ax.id)] || {};
        mode.textContent = st.mode || "–";
        state.textContent = st.state ? st.state + (st.diagnosis && st.diagnosis.number ? " · " + st.diagnosis.number : "") : "–";
        state.title = st.diagnosis ? `${st.diagnosis.number || ""} ${st.diagnosis.text || ""}`.trim() : "";
        state.className = st.error ? "k-error" : "";
        serSrcOptions(src);
        const m = SER.map[k];
        src.value = (m && m.src) || "";
        if (m && m.src && src.value !== m.src) delete SER.map[k];
        src.disabled = serBusy();
        const set = m && m.src && m.src.startsWith("set:") ? SER.sets[m.src.slice(4)] : null;
        if (set) {
          entry.replaceChildren(...(set.files || []).map((f) => serOption(f.file, `${f.axis || f.sub} · ${serDriveName(f.drive)}`,
            `${f.file}${f.hardware ? " (" + f.hardware + ")" : ""}`)));
          entry.value = m.entry;
          entry.disabled = serBusy();
        } else {
          entry.replaceChildren(serOption("", "–"));
          entry.disabled = true;
        }
        const f = serMappedFile(drv.id, ax.id);
        const info = f && SER.files.find((x) => x.name === f);
        entry.title = set ? "Which axis's file of the set goes into this axis" : info ? `${f}: ${info.motor || ""}` : "Only for a set";
      } });
    }
  }
  SER_CONTROLS.push(...checks);
  const all = serButton("All", "Select all", () => { for (const d of S.drives) for (const a of d.axes || []) SER.pick.add(serKey(d.id, a.id)); serUpdate(); return null; }, "Check every axis");
  const none = serButton("None", "Select none", () => { SER.pick.clear(); serUpdate(); return null; }, "Uncheck every axis");
  const info = el("output", "de-out");
  SER_CONTROLS.push(all, none, { update() {
    const a = serAxes();
    info.textContent = `${a.length} axes checked · ${serRestoreItems().length} axes with a parameter file · ${serFirmwareItems().length} drives with a firmware file`;
    t.classList.toggle("ser-per-axis", SER.backupMode === "axis");
  } });
  return serBox("Drives and axes", t, serTable([serRow("Check", btnRow(all, none), "Check or uncheck every axis"), serRow("Chosen", info)]));
}

// --- backup ------------------------------------------------------------------------------------------------------

function serBackupBox(kind) {
  const mode = el("div", "de-radios");
  for (const [v, t, h] of [["axis", "Each axis on its own (Back up in its row)", "One file per axis, made when you press its row's Back up"],
    ["set", "Checked axes as one set", "Every checked axis at once, saved together as a set (pick the axis from it when restoring)"]]) {
    const lab = el("label", "de-radio");
    const r = el("input");
    r.type = "radio";
    r.name = "ser-backup";
    r.value = v;
    r.checked = SER.backupMode === v;
    r.onchange = () => { SER.backupMode = v; serUpdate(); };
    lab.append(r, " " + t);
    lab.title = h;
    mode.appendChild(lab);
  }
  const name = el("input", "de-box");
  name.value = "set-" + serStamp();
  name.setAttribute("aria-label", "Set name");
  name.title = "Name of the set; each axis's file is <set>_<drive>_<axis>.par in DRIVE Connect's folder";
  const go = serButton("Back up", "Back up set", () => ["POST", "/serial/backup", { axes: serAxes(), name: name.value.trim(), kind: kind.value }],
    "Saves every checked axis at the same time, each to its own file, as one set", () => serAxes().length > 0, "Check axes first", "btn primary");
  const rows = { name: serRow("Set name", name), go: serRow("Back up", btnRow(go), "One file per checked axis") };
  SER_CONTROLS.push(go, { update() { rows.name.hidden = rows.go.hidden = SER.backupMode !== "set"; } });
  return serBox("Back up", serTable([serRow("How", mode), serRow("Content", kind), rows.name, rows.go]));
}

// --- restore -----------------------------------------------------------------------------------------------------

function serRestoreBox() {
  const src = serSelect("File or set to give the checked axes", "Parameter file for the checked axes");
  const psel = el("select", "de-select");
  for (const n of [0, 1, 2]) psel.appendChild(serOption(String(n), "Parameter set " + n));
  psel.title = "The drive's parameter set the files are loaded into";
  const apply = serButton("Apply", "Apply to checked", () => {
    for (const a of serAxes()) serSetSrc(a.drive, a.sub, src.value);
    serUpdate();
    return null;
  }, "Gives every checked axis this file or set (for a set each axis gets its own drive's file)", () => serAxes().length > 0, "Check axes first");
  const clear = serButton("Clear", "Clear parameter files", () => { SER.map = {}; serUpdate(); return null; }, "No parameter file for any axis",
    () => serRestoreItems().length > 0, "No axis has a parameter file");
  const files = el("button", "btn", "Files");
  files.dataset.act = "Parameter files window";
  files.title = "Upload or download parameter files (DRIVE Connect's folder, over ctrlX WebDAV)";
  files.onclick = () => serFilesWindow("par");
  const go = serButton("Restore", "Restore parameters", () => {
    const items = serRestoreItems();
    if (!window.confirm(`Restore ${items.length} axes at the same time?\n\n${items.map((a) => `${a.label} ← ${a.file}`).join("\n")}\n\n`
      + "DRIVE Connect switches each axis to CM for the load; the axes stay in CM. Their parameters are overwritten.")) return null;
    return ["POST", "/serial/restore", { items, set: +psel.value }];
  }, "Loads every axis's parameter file, all at once", () => serRestoreItems().length > 0, "Choose a parameter file in an axis row first", "btn primary");
  const count = el("output", "de-out");
  SER_CONTROLS.push(apply, clear, go, { update() { serSrcOptions(src); const n = serRestoreItems().length; count.textContent = n ? `${n} axes` : "No axis has a parameter file"; } });
  return serBox("Restore parameters", serTable([serRow("File for checked", src), serRow("", btnRow(apply, clear, files)), serRow("Into", psel),
    serRow("Axes", count), serRow("Restore", btnRow(go), "Axes stay in CM afterwards")]));
}

// --- firmware ----------------------------------------------------------------------------------------------------

function serFirmwareBox() {
  const sel = serSelect("Firmware file (*.fwa / *.ibf) in DRIVE Connect's folder", "Firmware file for every drive");
  const apply = serButton("Apply to all", "Apply firmware to all", () => {
    for (const d of S.drives) { if (sel.value) SER.fwmap[d.id] = sel.value; else delete SER.fwmap[d.id]; }
    serUpdate();
    return null;
  }, "Gives every drive this firmware file", () => S.drives.length > 0, "No drives");
  const files = el("button", "btn", "Files");
  files.dataset.act = "Firmware files window";
  files.title = "Upload or download firmware files (DRIVE Connect's folder, over ctrlX WebDAV)";
  files.onclick = () => serFilesWindow("fw");
  const restart = el("div", "de-radios");
  SER.restart = SER.restart || "auto";
  for (const [v, t, h] of [["auto", "Automatically when all are downloaded", "Every drive restarts (C6400) once all downloads are done"],
    ["manual", "Manually (Restart drives button)", "The drives wait in CM with the new firmware until you press Restart drives"]]) {
    const lab = el("label", "de-radio");
    const r = el("input");
    r.type = "radio";
    r.name = "ser-restart";
    r.value = v;
    r.checked = SER.restart === v;
    r.onchange = () => { SER.restart = v; serUpdate(); };
    lab.append(r, " " + t);
    lab.title = h;
    restart.appendChild(lab);
  }
  const order = el("output", "de-out");
  order.id = "ser-fw-order";
  const go = serButton("Download", "Firmware download", () => {
    const items = serFirmwareItems();
    if (!window.confirm(`Download firmware into ${items.length} drives at the same time?\n\n${items.map((it) => `${it.label}: ${it.file}`).join("\n")}\n\n`
      + "Each drive is switched to CM and downloads (can't be stopped). Drive enable must be off. "
      + (SER.restart === "auto" ? "When all are done they restart (C6400), last drive on the EtherCAT line first." : "They restart when you press Restart drives."))) return null;
    return ["POST", "/serial/firmware", { items, restart: SER.restart }];
  }, "All drives at once; restart afterwards", () => serFirmwareItems().length > 0, "Choose a firmware file for a drive first", "btn primary");
  const pending = () => (SER.job && SER.job.action === "firmware" && SER.job.state !== "running" && SER.job.restart_pending) || [];
  const reboot = serButton("Restart", "Restart drives", () => {
    const list = pending();
    if (!window.confirm(`Restart ${list.length} drives (C6400) now?\n\n${list.map(serDriveName).join("\n")}\n\nLast drive on the EtherCAT line first.`)) return null;
    return ["POST", "/serial/restart", { drives: list }];
  }, "Restarts the drives that got new firmware (C6400), last drive on the line first", () => pending().length > 0, "No drive waits for a restart", "btn primary");
  SER_CONTROLS.push(apply, go, reboot, { update() {
    const keep = sel.value;
    sel.replaceChildren(serOption("", "–"), ...SER.fw.map((f) => serOption(f.name, `${f.name} (${(f.size / 1048576).toFixed(1)} MB)`)));
    sel.value = keep;
    const items = serFirmwareItems();
    order.textContent = items.length ? items.map((it) => { const d = S.drives.find((x) => x.id === it.drive); return `${(d && d.deviceType) || it.drive}${d && ecOf(d) ? " @" + ecOf(d) : ""}`; }).join(" → ") : "–";
  } });
  return serBox("Firmware", serTable([serRow("File for all", sel), serRow("", btnRow(apply, files)), serRow("Restart", restart),
    serRow("Restart order", order, "Last drive on the EtherCAT line first: a drive restarting in the middle cuts off the drives behind it"),
    serRow("Download", btnRow(go, reboot))]));
}

// --- files window: upload / download over ctrlX WebDAV ------------------------------------------------------------

const SER_KINDS = {
  par: { title: "Parameter files", accept: ".par", re: /\.par$/i },
  fw: { title: "Firmware", accept: ".fwa,.ibf", re: /\.(fwa|ibf)$/i },
};
const SER_NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,120}$/;

function serFilesWindow(kind) {
  let dlg = $("ser-files");
  if (!dlg) {
    dlg = el("dialog", "ser-dialog");
    dlg.id = "ser-files";
    dlg.setAttribute("aria-label", "Files in DRIVE Connect's folder");
    document.body.appendChild(dlg);
  }
  SER.filesKind = kind;
  serFilesFill(dlg);
  if (!dlg.open) dlg.showModal();
}

function serFilesFill(dlg) {
  const kind = SER.filesKind;
  const K = SER_KINDS[kind];
  const head = el("div", "ser-dlg-head");
  const tabs = el("div", "tabs");
  for (const [k, v] of Object.entries(SER_KINDS)) {
    const b = el("button", "tab" + (k === kind ? " on" : ""), v.title);
    b.dataset.kind = k;
    b.onclick = () => { SER.filesKind = k; serFilesFill(dlg); };
    tabs.appendChild(b);
  }
  const close = el("button", "icon-btn", "✕");
  close.title = "Close";
  close.setAttribute("aria-label", "Close");
  close.onclick = () => dlg.close();
  head.append(el("h3", "", "Files in DRIVE Connect's folder"), tabs, close);

  const file = el("input");
  file.type = "file";
  file.accept = K.accept;
  file.className = "ser-file";
  file.title = `Choose a ${K.accept} file on this computer`;
  const up = el("button", "btn primary", "Upload");
  up.dataset.act = "Upload file";
  up.title = "Copies the file into DRIVE Connect's folder of the active configuration (ctrlX WebDAV)";
  const prog = el("progress");
  prog.max = 100;
  prog.value = 0;
  prog.hidden = true;
  const msg = el("output", "de-out");
  msg.id = "ser-up-msg";
  up.onclick = () => serUpload(file, K, prog, msg, up, dlg);

  const t = el("table", "de-conn ser-filelist");
  const hr = el("tr");
  const cols = kind === "par" ? ["File", "Axis / motor", "Parameters", "Saved", ""] : ["File", "Size", "Saved", ""];
  for (const h of cols) hr.appendChild(el("th", "", h));
  const thead = el("thead");
  thead.appendChild(hr);
  const tb = el("tbody");
  const list = kind === "par" ? SER.files : SER.fw;
  for (const f of list) {
    const r = el("tr");
    const dl = el("button", "btn", "Download");
    dl.dataset.act = "Download file";
    dl.dataset.file = f.name;
    dl.title = "Saves " + f.name + " on this computer";
    dl.onclick = () => serDownload(f.name, dl);
    const dTd = el("td");
    dTd.appendChild(btnRow(dl));
    const saved = f.created ? new Date(f.created).toLocaleString() : fmtTime(f.modified);
    if (kind === "par") {
      const who = f.drive ? `${serDriveName(f.drive)} ${f.sub || ""}` : "";
      r.append(el("td", "mono", f.name), el("td", "", [who, f.motor].filter(Boolean).join(" · ") || "–"), el("td", "", f.count ? String(f.count) : "–"), el("td", "", saved), dTd);
    } else {
      r.append(el("td", "mono", f.name), el("td", "", `${(f.size / 1048576).toFixed(1)} MB`), el("td", "", saved), dTd);
    }
    tb.appendChild(r);
  }
  if (!list.length) { const r = el("tr"); const td = el("td", "hint", "No files yet"); td.colSpan = cols.length; r.appendChild(td); tb.appendChild(r); }
  t.append(thead, tb);
  const wrap = el("div", "ser-dlg-list");
  wrap.appendChild(t);
  dlg.replaceChildren(head, serTable([serRow("Upload", btnRow(file, up)), serRow("", prog), serRow("", msg)]), wrap);
}

function serUpload(input, K, prog, msg, btn, dlg) {
  const f = input.files && input.files[0];
  if (!f) { msg.textContent = "Choose a file first"; msg.className = "de-out bad"; return; }
  let name = f.name;
  if (!K.re.test(name)) { msg.textContent = `Only ${K.accept} files`; msg.className = "de-out bad"; return; }
  const taken = (n) => [...SER.files, ...SER.fw].some((x) => x.name.toLowerCase() === n.toLowerCase());
  while (taken(name)) {                                  // WebDAV would overwrite: ask for another name
    const ext = name.slice(name.lastIndexOf("."));
    const other = window.prompt(`${name} is in DRIVE Connect's folder already. Upload under another name:`, name.slice(0, -ext.length) + "-2" + ext);
    if (!other) return;
    name = other.trim();
    if (!K.re.test(name)) name += f.name.slice(f.name.lastIndexOf("."));
  }
  if (!SER_NAME.test(name) || name.includes("..")) { msg.textContent = "Name: letters, digits, '.', '_', '-' and spaces"; msg.className = "de-out bad"; return; }
  const x = new XMLHttpRequest();
  x.open("PUT", WEBDAV + encodeURIComponent(name));
  x.setRequestHeader("Authorization", "Bearer " + TOKEN);
  x.upload.onprogress = (e) => { if (e.lengthComputable) prog.value = Math.round(100 * e.loaded / e.total); };
  prog.hidden = false;
  prog.value = 0;
  btn.disabled = true;
  msg.textContent = `Uploading ${name} …`;
  msg.className = "de-out warn";
  x.onloadend = async () => {
    btn.disabled = false;
    if (x.status >= 200 && x.status < 300) {
      msg.textContent = `${name} uploaded`;
      msg.className = "de-out good";
      try { await serLoadLists(); } catch (e) { /* the list shows the old state */ }
      if (dlg.open) { serFilesFill(dlg); $("ser-up-msg").textContent = `${name} uploaded`; $("ser-up-msg").className = "de-out good"; }
    } else {
      msg.textContent = `Upload failed: ${x.status ? x.status + " " + x.statusText : "no connection"}${x.status === 401 || x.status === 403 ? " (your ctrlX user may not change the configuration)" : ""}`;
      msg.className = "de-out bad";
    }
  };
  x.send(f);
}

async function serDownload(name, btn) {
  btn.disabled = true;
  try {
    const r = await fetch(WEBDAV + encodeURIComponent(name), { headers: { Authorization: "Bearer " + TOKEN } });
    if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
    const url = URL.createObjectURL(await r.blob());
    const a = el("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  } catch (e) {
    banner(`Download ${name}: ${e.message}`);
  } finally {
    btn.disabled = false;
  }
}

// --- progress -------------------------------------------------------------------------------------------------

const SER_STATE = { waiting: "Waiting", running: "Running", done: "Done", failed: "Failed", skipped: "Skipped", downloaded: "Downloaded" };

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
    const what = { backup: `Backup of set ${j.set}`, restore: "Restore", firmware: "Firmware", restart: "Restart" }[j.action] || j.action;
    const pend = (j.restart_pending || []).length;
    sum.textContent = `${what}: ${j.state === "running" ? "running" : j.state === "done" ? "done " + fmtTime(j.finished) : `${j.failed || 0} failed or skipped`}`
      + (j.warnings ? `, ${j.warnings} with warnings` : "") + (pend && j.state !== "running" ? ` – ${pend} drives wait for Restart drives` : "") + (j.error ? " – " + j.error : "");
    sum.className = "de-out" + (j.state === "failed" ? " bad" : j.state === "running" || j.warnings || pend ? " warn" : "");
    for (const it of j.items || []) {
      const r = el("tr", "st-" + it.state + (it.warning ? " st-warn" : ""));
      const prog = el("td");
      const m = el("progress");
      m.max = 100;
      m.value = it.progress || 0;
      m.title = `${it.progress || 0} %`;
      prog.appendChild(m);
      const info = el("td", it.error ? "k-error" : it.warning ? "k-warning" : "", it.error || it.warning || it.info || "");
      if (it.refused) info.title = it.refused.map((x) => `${x.idn}: ${x.code} ${x.text}`).join("\n");
      r.append(el("td", "", it.label || `${it.drive} ${it.sub || ""}`), el("td", "mono", it.file || "–"),
        el("td", it.state === "failed" ? "k-error" : "", SER_STATE[it.state] || it.state), prog, info);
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
  const was = serBusy();
  try {
    SER.job = await api("GET", "/serial");
  } catch (e) {
    banner("Serial commissioning: " + e.message);
  }
  serUpdate();
  if (!$("ser-state") || !$("ser-state").isConnected) return;
  SER.polls += 1;
  if (serBusy()) {
    if (SER.polls % 4 === 0) serStatuses();            // modes change during a job (CM)
    SER.timer = setTimeout(serPoll, 700);
  } else {
    if (was) serStatuses();
    serLoadLists().catch(() => {});
  }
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
  pageHead("Serial commissioning", "Back up, restore and update firmware on many drives at the same time through DRIVE Connect. Choose each axis's parameter file and each drive's firmware in the table.");
  SER_CONTROLS.length = 0;
  const body = $("page-body");
  body.replaceChildren();
  const kind = el("select", "de-select");
  for (const [v, t] of [["backup", "Backup parameters (recommended)"], ["all", "All parameters"]]) kind.appendChild(serOption(v, t));
  kind.title = "Backup = the drive's backup list (S-0-0192); All fails on some drives (XCS2: P-0-3908.10.3)";
  kind.setAttribute("aria-label", "Backup content");
  body.appendChild(deGrid(serDrivesBox(kind), serBackupBox(kind), serRestoreBox(), serFirmwareBox(), serProgressBox()));
  serUpdate();
  serStatuses();
  try { await serLoadLists(); } catch (e) { banner("Serial commissioning: " + e.message); }
  serPoll();
}
