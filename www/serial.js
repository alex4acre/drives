// SPDX-License-Identifier: MIT
// Serial commissioning (its own ctrlX menu entry /drives/serial, embedded; not in the Drives
// window): one job over many drives / axes through DRIVE Connect (app/serial.py), all at the same time (user
// 2026-11-08). The drives table is where everything is chosen:
//   - each axis row: a parameter file (a single file, or a set and then which axis of the set) -> Restore
//   - each drive row: a firmware file (or "Apply to all") -> Download, restart automatically or with Restart drives
//   - every axis row has its own Back up and Restore; the Back up / Restore boxes act on the CHECKED axes
// Files box (bottom): upload (drop area) / download / delete .par, .fwa and .ibf over the ctrlX solutions WebDAV share
// (/solutions/webdav/appdata/DRIVEConnect/<file>, user: ctrlX standard processes); the app only lists the folder.
// REST: GET /serial, /parsets, /parfiles, /firmware-files; POST /serial/{backup,restore,firmware,restart};
// one axis: POST /axes/<d>/<s>/backup, GET .../parjob.

"use strict";

const SER = { pick: new Set(), job: null, sets: {}, files: [], fw: [], timer: null, polls: 0,
  parset: 0, map: {}, fwmap: {}, axisJobs: {}, projects: [], loaded: null };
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

function serAxisBackup(drv, ax) {
  const kindSel = el("select", "de-select ser-kind");
  for (const [v, t] of [["backup", "Backup"], ["all", "All"]]) kindSel.appendChild(serOption(v, t));
  kindSel.title = "What this axis's file holds: Backup = the drive's backup list (S-0-0192, recommended); All = every parameter (fails on some drives, XCS2: P-0-3908.10.3)";
  kindSel.setAttribute("aria-label", `Backup type for ${drv.id} ${ax.name}`);
  kindSel.dataset.axis = serKey(drv.id, ax.id);
  const kind = () => kindSel.value;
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
  return { b, out, kindSel, update() {
    const j = SER.axisJobs[k];
    const running = j && j.state === "running";
    b.disabled = serBusy() || running;
    kindSel.disabled = b.disabled;
    b.title = serBusy() ? "A serial job is running" : running ? "A backup or restore of this axis is running" : "Saves this axis to its own file in DRIVE Connect's folder";
    out.className = "ser-axis-job" + (j && j.state === "failed" ? " k-error" : "");
    out.textContent = !j || running ? "" : j.state === "done" ? `✓ ${j.file}` : j.state === "failed" ? "failed" : "";
    out.title = j && j.error ? j.error : j && j.file ? j.file : "";
  } };
}

// --- one axis's own restore (Restore button in its row, user 0.11): the row's parameter file, through the axis's
// load job (POST /axes/<d>/<s>/load); the axis goes to PM for it (the drive takes no file in OM) and stays in PM
function serAxisRestore(drv, ax) {
  const k = serKey(drv.id, ax.id);
  const b = el("button", "btn", "Restore");
  b.dataset.act = "Restore axis";
  b.dataset.axis = k;
  b.onclick = async () => {
    const file = serMappedFile(drv.id, ax.id);
    if (!file || !window.confirm(`Restore ${serAxisLabel(drv, ax)} from ${file}?\n\n`
      + "The axis is switched to PM for the load and stays in PM. Its parameters are overwritten.")) return;
    b.disabled = true;
    try {
      SER.axisJobs[k] = await api("POST", axisUrl(drv.id, ax.id) + "/load", { name: file, set: SER.parset });
      serAxisPoll(drv.id, ax.id);
    } catch (e) {
      banner("Restore axis: " + e.message);
    }
    serUpdate();
  };
  return { b, update() {
    const j = SER.axisJobs[k];
    const running = j && j.state === "running";
    const file = serMappedFile(drv.id, ax.id);
    b.disabled = serBusy() || running || !file;
    b.title = serBusy() ? "A serial job is running" : running ? "A backup or restore of this axis is running"
      : !file ? "Choose a parameter file in this row first" : `Loads ${file} into this axis`;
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

// --- progress in the row it belongs to (user 0.10) ------------------------------------------------------------
// the serial job's item for a drive (firmware, restart: sub null) or an axis (backup, restore)
function serJobItem(drive, sub) {
  const j = SER.job;
  if (!j || !j.items) return null;
  const it = j.items.find((x) => x.drive === drive && (sub === null ? !x.sub : x.sub === sub));
  return it ? { state: it.state, progress: it.progress || 0, text: it.error || it.warning || it.info || "", warn: !!it.warning, file: it.file || "",
    more: [it.error, it.warning, it.info && it.info !== it.warning ? it.info : "", it.before || it.after ? `Firmware ${it.before || "?"} → ${it.after || "?"}` : "",
      ...(it.refused || []).map((x) => `${x.idn}: ${x.code} ${x.text}`)].filter(Boolean),
    what: { backup: "Backup", restore: "Restore", firmware: "Firmware", restart: "Restart" }[j.action] || j.action } : null;
}

// the axis's own backup (Back up button in its row)
function serParjobItem(k) {
  const j = SER.axisJobs[k];
  return j && j.state && j.state !== "idle" ? { state: j.state, progress: j.state === "done" ? 100 : j.progress || 0,
    text: j.error || j.warning || (j.state === "done" ? (j.action === "load" ? "loaded" : `${j.count || ""} parameters`.trim()) : j.info || ""),
    warn: !!j.warning, file: j.file || "", what: j.action === "load" ? "Restore" : "Backup",
    refused: j.refused, more: [j.error, j.warning, ...(j.refused || []).map((x) => `${x.idn}: ${x.code} ${x.text}`),
      ...(j.missing || []).map((i) => `${i}: not in DRIVE Connect's Backup export`)].filter(Boolean) } : null;
}

function serProgressCell(get) {
  const td = el("td", "ser-row-prog");
  const bar = el("progress");
  bar.max = 100;
  const txt = el("span", "ser-row-prog-text");
  const detail = el("div", "ser-row-prog-detail");
  const line = el("div", "ser-row-prog-line");
  // the short line, plus a "Details" link (native <details>) when there is more: the whole error, the refused
  // parameters, firmware before -> after (user 0.10)
  const more = el("details", "ser-row-more");
  const sum = el("summary", "", "Details");
  sum.title = "Everything DRIVE Connect and the drive reported for this row";
  const list = el("ul");
  more.append(sum, list);
  line.append(bar, txt);
  td.append(line, detail, more);
  let shown = "";
  return { td, update() {
    const it = get();
    td.classList.toggle("idle", !it);
    if (!it) { txt.textContent = ""; detail.textContent = ""; td.title = ""; more.hidden = true; return; }
    const lines = it.more || [];
    const key = lines.join("\n");
    if (key !== shown) { list.replaceChildren(...lines.map((t) => el("li", "", t))); shown = key; }
    more.hidden = !lines.length;
    bar.value = it.progress;
    const label = { waiting: "waiting", running: `${it.progress} %`, done: "done", failed: "failed", skipped: "skipped", downloaded: "restart needed" }[it.state] || it.state;
    txt.textContent = `${it.what}: ${label}`;
    const cls = it.state === "failed" ? " k-error" : it.warn || it.state === "downloaded" ? " k-warning" : it.state === "done" ? " k-ok" : "";
    txt.className = "ser-row-prog-text" + cls;
    const short = it.state === "failed" ? "failed: see Details" : it.warn ? `${(it.refused || it.more.filter((m) => /^[SP]-\d-/.test(m))).length || ""} refused: see Details`.trim() : it.text;
    detail.textContent = [it.file, lines.length > 1 || (it.text || "").length > 60 ? short : it.text].filter(Boolean).join(" – ");
    detail.className = "ser-row-prog-detail" + (it.state === "failed" ? " k-error" : it.warn ? " k-warning" : "");
    td.title = "";
  } };
}

// --- the drives table: selection, state, parameter file, firmware file, own backup -------------------------------

function serDrivesBox() {
  const t = el("table", "de-conn ser-drives");
  const head = el("tr");
  const HEAD = [["", "Check axes for Back up and Restore below (the check box here checks or unchecks all)"], ["Drive / axis", ""],
    ["Progress", "What runs on this drive or axis (backup, restore, firmware, restart): state, file and result"], ["EtherCAT", "EtherCAT address"],
    ["Hardware", ""], ["Firmware", "Firmware now"], ["Mode", "Drive mode (S-0-0424)"], ["State", "Axis state and diagnosis"],
    ["Parameter file", "File or set to restore into this axis"], ["Axis in file", "For a set: which axis's file of the set"],
    ["Restore", "Loads this axis's parameter file into it"],
    ["Firmware file", "Firmware to download into this drive"], ["Back up", "This axis on its own, to its own file"]];
  // one check box in the header checks / unchecks every axis, like the Files list (user 0.11: no All/None buttons)
  const allBox = el("input");
  allBox.type = "checkbox";
  allBox.setAttribute("aria-label", "Check every axis");
  allBox.title = "Check or uncheck every axis";
  allBox.onchange = () => {
    if (allBox.checked) { for (const d of S.drives) for (const a of d.axes || []) SER.pick.add(serKey(d.id, a.id)); } else SER.pick.clear();
    serUpdate();
  };
  for (const [i, [h, tip]] of HEAD.entries()) {
    const th = el("th", "", h);
    if (i === 0) th.appendChild(allBox);
    if (tip) th.title = tip;
    head.appendChild(th);
  }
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
    const fwWrap = el("div", "ser-row-backup ser-row-fw");
    const inst = el("button", "btn", "Install");                // user 0.13: this drive's firmware on its own
    inst.dataset.act = "Install firmware";
    inst.dataset.drive = drv.id;
    inst.onclick = async () => {
      const file = SER.fwmap[drv.id];
      if (!file || !window.confirm(`Install ${file} into ${serDriveName(drv.id)}?\n\nThe drive is switched to CM and downloads (can't be stopped). Drive enable must be off. `
        + (SER.restart === "manual" ? "It restarts when you press Restart drives." : "It restarts (C6400) when the download is done."))) return;
      inst.disabled = true;
      try {
        SER.job = await api("POST", "/serial/firmware", { items: [{ drive: drv.id, label: serDriveName(drv.id), file }], restart: SER.restart || "auto" });
        banner("Install firmware: started", true);
        serPoll();
      } catch (e) {
        banner("Install firmware: " + e.message);
      }
      serUpdate();
    };
    fwWrap.append(fwSel, inst);
    fwTd.appendChild(fwWrap);
    const dProg = serProgressCell(() => serJobItem(drv.id, null));
    dr.append(td0, el("td", "", serDriveName(drv.id)), dProg.td, el("td", "", ecOf(drv) ? String(ecOf(drv)) : "–"),
      el("td", "", (axes[0] && axes[0].hardware) || "–"), el("td", "", (axes[0] && axes[0].firmware) || "–"), el("td"), el("td"),
      el("td"), el("td"), el("td"), fwTd, el("td"));
    checks.push(dProg);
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
      inst.disabled = serBusy() || !SER.fwmap[drv.id];
      inst.title = serBusy() ? "A serial job is running" : !SER.fwmap[drv.id] ? "Choose a firmware file for this drive first"
        : `Downloads ${SER.fwmap[drv.id]} into this drive, then restarts it (${(SER.restart || "auto") === "manual" ? "with Restart drives" : "automatically"})`;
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
      const td = el("td", "ser-axis-check");                      // indented like the axis name (user)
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
      const own = serAxisBackup(drv, ax);
      const bTd = el("td");
      const bWrap = el("div", "ser-row-backup");
      bWrap.append(own.kindSel, own.b, own.out);
      bTd.appendChild(bWrap);
      const aProg = serProgressCell(() => {         // the newer of the serial job's item and the row's own job
        const a = serJobItem(drv.id, ax.id), b = serParjobItem(k);
        if (!a || !b) return a || b;
        return ((SER.axisJobs[k] || {}).started || 0) > ((SER.job || {}).started || 0) ? b : a;
      });
      const rest = serAxisRestore(drv, ax);
      const rTd = el("td");
      const rWrap = el("div", "ser-row-backup");
      rWrap.append(rest.b);
      rTd.appendChild(rWrap);
      r.append(td, el("td", "ser-axis", ax.name), aProg.td, el("td", "", ax.ethercat || "–"), el("td", "", ax.hardware || "–"), el("td", "", ax.firmware || "–"),
        mode, state, srcTd, entryTd, rTd, el("td"), bTd);
      tb.appendChild(r);
      checks.push(own, rest, aProg, { update() {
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
  const info = el("output", "de-out");
  SER_CONTROLS.push({ update() {
    const a = serAxes(), n = S.drives.reduce((m, d) => m + (d.axes || []).length, 0);
    allBox.checked = !!n && a.length === n;
    allBox.indeterminate = !!a.length && a.length < n;
    allBox.disabled = serBusy();
    info.textContent = `${a.length} axes checked · ${serRestoreItems().length} axes with a parameter file · ${serFirmwareItems().length} drives with a firmware file`;
  } });
  return serBox("Drives and axes", t, serTable([serRow("Chosen", info)]));
}

// --- projects (user 0.12): Save = set backup of the checked axes + the machine around it (app/projects.py);
// Load = best guess for the drives present now, filled into the table (parameter file per axis, firmware per drive).
// Nothing runs on Load: Restore / Download stay the user's buttons.

function serApplyProject(r) {
  SER.map = {};
  SER.fwmap = {};
  SER.pick.clear();
  for (const a of r.axes) {
    if (!a.drive) continue;
    const k = serKey(a.drive, a.sub);
    SER.map[k] = SER.sets[a.set] && (SER.sets[a.set].files || []).some((f) => f.file === a.file)
      ? { src: "set:" + a.set, entry: a.file } : { src: "file:" + a.file, entry: "" };
    SER.pick.add(k);
  }
  for (const dr of r.drives) if (dr.drive && dr.firmwareFile) SER.fwmap[dr.drive] = dr.firmwareFile;
  SER.loaded = r;
  serUpdate();
}

function serProjectBox() {
  const name = el("input", "de-box");
  name.value = "project-" + serStamp();
  name.setAttribute("aria-label", "Project name");
  name.title = "Name of the project (letters, digits, '_', '-'); the set backup gets the same name";
  const kind = el("select", "de-select");
  for (const [v, t] of [["backup", "Backup parameters (recommended)"], ["all", "All parameters"]]) kind.appendChild(serOption(v, t));
  kind.setAttribute("aria-label", "Project backup content");
  kind.title = "Backup = the drive's backup list (S-0-0192); All fails on some drives (XCS2: P-0-3908.10.3)";
  const save = serButton("Save", "Save project", () => ["POST", "/projects", { axes: serAxes(), name: name.value.trim(), kind: kind.value }],
    "Backs up every checked axis as a set and saves the project: drives, EtherCAT addresses, axis names, files and firmware",
    () => serAxes().length > 0, "Check axes in the table first", "btn primary");
  const sel = el("select", "de-select");
  sel.id = "ser-project";
  sel.setAttribute("aria-label", "Saved project");
  sel.title = "A saved project (app data of the active configuration)";
  const load = el("button", "btn", "Load");
  load.dataset.act = "Load project";
  load.title = "Fills the table with the project's parameter files and firmware: best guess for the drives present now. Nothing runs until you press Restore or Download";
  const del = el("button", "icon-btn danger-outline");
  del.dataset.act = "Delete project";
  del.title = "Delete the project file (the set and its parameter files stay)";
  del.setAttribute("aria-label", "Delete project");
  del.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>';
  const fwWarn = el("p", "ser-project-fw k-warning");
  fwWarn.id = "ser-project-fw";
  fwWarn.hidden = true;
  sel.addEventListener("change", () => serUpdate());
  const out = el("table", "de-conn ser-project-match");
  out.id = "ser-project-match";
  out.hidden = true;
  load.onclick = async () => {
    if (!sel.value) return;
    try {
      const r = await api("POST", "/projects/" + encodeURIComponent(sel.value) + "/load");
      serApplyProject(r);
      const n = r.axes.filter((a) => a.drive).length;
      banner(`Project ${r.name} loaded: ${n} of ${r.axes.length} axes matched. Check the table, then press Restore / Download`, n === r.axes.length);
    } catch (e) {
      banner("Load project: " + e.message);
    }
  };
  del.onclick = async () => {
    if (!sel.value || !window.confirm(`Delete project ${sel.value}?\n\nThe set and its parameter files stay.`)) return;
    try {
      await api("DELETE", "/projects/" + encodeURIComponent(sel.value));
      if (SER.loaded && SER.loaded.name === sel.value) SER.loaded = null;
      await serLoadLists();
    } catch (e) {
      banner("Delete project: " + e.message);
    }
  };
  SER_CONTROLS.push(save, { update() {
    const keep = sel.value;
    sel.replaceChildren(...SER.projects.map((p) => serOption(p.name,
      `${p.name} (${p.drives} drives, ${p.axes} axes)${p.firmwareMissing && p.firmwareMissing.length ? " ⚠ firmware file missing" : ""}`,
      `Saved ${fmtTime(p.made)}${p.source && p.source.serial ? " on ctrlX " + p.source.serial : ""}` +
      (p.firmwareMissing && p.firmwareMissing.length ? `\nFirmware file not in DRIVE Connect's folder: ${p.firmwareMissing.join(", ")}` +
        "\n(DRIVE Connect can't read firmware from a drive: upload the .fwa/.ibf in the Files box)" : ""))));
    const cur = SER.projects.find((p) => p.name === sel.value);
    fwWarn.hidden = !(cur && cur.firmwareMissing && cur.firmwareMissing.length);
    if (!fwWarn.hidden) fwWarn.textContent = `⚠ Firmware file missing for ${cur.firmwareMissing.join(", ")}: DRIVE Connect can't read firmware from a drive, upload the file in the Files box.`;
    if (SER.projects.some((p) => p.name === keep)) sel.value = keep;
    load.disabled = del.disabled = serBusy() || !SER.projects.length;
    const r = SER.loaded;
    out.hidden = !r;
    if (!r) return;
    const head = el("tr");
    for (const [h, t] of [["Saved drive", "Drive in the project"], ["Now", "The drive it was matched to here"], ["Matched by", "How the drive was found"],
      ["Axes", "The project's axes of this drive and their files"], ["Firmware", "Firmware file filled into the drive row"]]) { const th = el("th", "", h); th.title = t; head.appendChild(th); }
    const thead = el("thead");
    thead.appendChild(head);
    const tb = el("tbody");
    for (const dr of r.drives) {
      const tr = el("tr", dr.drive ? "" : "k-warning");
      const ax = r.axes.filter((a) => a.saved.drive === dr.saved.drive);
      const fw = el("td", dr.firmwareNote ? "k-warning" : "", dr.firmwareFile || dr.firmwareNote || "–");
      fw.title = dr.saved.firmware ? `Saved firmware: ${dr.saved.firmware}` : "";
      tr.append(el("td", "", `${dr.saved.deviceType} ${dr.saved.serialNumber} @${dr.saved.ethercat ?? "?"}`), el("td", "", dr.drive ? serDriveName(dr.drive) : "no match"),
        el("td", "", dr.howText), el("td", "", ax.map((a) => `${a.saved.name || a.saved.sub} → ${a.file}${a.fileMissing ? " (file missing)" : ""}`).join(", ")), fw);
      tr.dataset.saved = dr.saved.drive;
      tb.appendChild(tr);
    }
    out.replaceChildren(thead, tb);
  } });
  // Save shares its line with the project name, like Load with the saved project (user 0.14)
  const saveWrap = el("div", "de-btns ser-project-load ser-project-save");
  saveWrap.append(name, save);
  const loadWrap = el("div", "de-btns ser-project-load");
  loadWrap.append(sel, load, del);
  return serBox("Projects", serTable([serRow("Content", kind), serRow("Save", saveWrap, "Set backup of the checked axes + the project file, under this name"),
    serRow("Load", loadWrap, "Best guess: serial number, then EtherCAT address, then bus position (same type and hardware only)")]), fwWarn, out);
}

// --- backup ------------------------------------------------------------------------------------------------------

function serBackupBox() {
  // each axis row has its own Back up; this one backs up every CHECKED axis at once as a set (user 0.11)
  const kind = el("select", "de-select");
  for (const [v, t] of [["backup", "Backup parameters (recommended)"], ["all", "All parameters"]]) kind.appendChild(serOption(v, t));
  kind.title = "Backup = the drive's backup list (S-0-0192); All fails on some drives (XCS2: P-0-3908.10.3)";
  kind.setAttribute("aria-label", "Backup content");
  const name = el("input", "de-box");
  name.value = "set-" + serStamp();
  name.setAttribute("aria-label", "Set name");
  name.title = "Name of the set; each axis's file is <set>_<drive>_<axis>.par in DRIVE Connect's folder";
  const go = serButton("Back up", "Back up set", () => ["POST", "/serial/backup", { axes: serAxes(), name: name.value.trim(), kind: kind.value }],
    "Saves every checked axis at the same time, each to its own file, as one set", () => serAxes().length > 0, "Check axes in the table first", "btn primary");
  const count = el("output", "de-out");
  SER_CONTROLS.push(go, { update() { const n = serAxes().length; count.textContent = n ? `${n} checked axes` : "No axis checked"; } });
  return serBox("Back up checked axes", serTable([serRow("Content", kind), serRow("Set name", name), serRow("Axes", count),
    serRow("Back up", btnRow(go), "One file per checked axis, saved together as a set")]));
}

// --- restore -----------------------------------------------------------------------------------------------------

function serRestoreBox() {
  // no file selector here (user 0.11): each axis row has its parameter file and its own Restore; this one restores
  // every CHECKED axis that has a parameter file, all at once
  const items = () => { const pick = new Set(serAxes().map((a) => serKey(a.drive, a.sub))); return serRestoreItems().filter((a) => pick.has(serKey(a.drive, a.sub))); };
  const go = serButton("Restore", "Restore parameters", () => {
    const it = items();
    if (!window.confirm(`Restore ${it.length} axes at the same time?\n\n${it.map((a) => `${a.label} ← ${a.file}`).join("\n")}\n\n`
      + "Each axis is switched to PM for the load and stays in PM. Their parameters are overwritten.")) return null;
    return ["POST", "/serial/restore", { items: it, set: SER.parset }];
  }, "Loads every checked axis's parameter file, all at once", () => items().length > 0, "Check axes that have a parameter file in their row", "btn primary");
  const count = el("output", "de-out");
  SER_CONTROLS.push(go, { update() {
    const n = items().length, all = serRestoreItems().length;
    count.textContent = n ? `${n} checked axes with a parameter file` : all ? `${all} axes have a file, none of them checked` : "No axis has a parameter file";
  } });
  return serBox("Restore checked axes", serTable([serRow("Axes", count),
    serRow("Restore", btnRow(go), "Axes are switched to PM for the load and stay in PM")]));
}

// --- firmware ----------------------------------------------------------------------------------------------------

function serFirmwareBox() {
  const sel = serSelect("Firmware file (*.fwa / *.ibf) in DRIVE Connect's folder", "Firmware file for every drive");
  const apply = serButton("Apply to all", "Apply firmware to all", () => {
    for (const d of S.drives) { if (sel.value) SER.fwmap[d.id] = sel.value; else delete SER.fwmap[d.id]; }
    serUpdate();
    return null;
  }, "Gives every drive this firmware file", () => S.drives.length > 0, "No drives");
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
  return serBox("Firmware", serTable([serRow("File for all", sel), serRow("", btnRow(apply)), serRow("Restart", restart),
    serRow("Restart order", order, "Last drive on the EtherCAT line first: a drive restarting in the middle cuts off the drives behind it"),
    serRow("Download", btnRow(go, reboot))]));
}

// --- files window: upload / download over ctrlX WebDAV ------------------------------------------------------------

const SER_KINDS = {
  par: { title: "Parameter files", accept: ".par", re: /\.par$/i },
  fw: { title: "Firmware", accept: ".fwa,.ibf", re: /\.(fwa|ibf)$/i },
};
const SER_NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,120}$/;

// a small icon button (user 0.10: simple icons on the files)
const SER_ICONS = {
  download: "M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z",
  delete: "M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z",
  upload: "M5 20h14v-2H5v2zm0-10h4v6h6v-6h4l-7-7-7 7z",
  refresh: "M17.65 6.35A7.96 7.96 0 0 0 12 4a8 8 0 1 0 7.75 10h-2.08A6 6 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z",
};
function serIcon(name, title, cls) {
  const b = el("button", "icon-btn ser-icon" + (cls ? " " + cls : ""));
  b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${SER_ICONS[name]}"/></svg>`;
  b.title = title;
  b.setAttribute("aria-label", title);
  return b;
}

// the Files box at the bottom of the page (user 0.10): tabs, a drop area, the list with icons
function serFilesBox() {
  SER.filesKind = SER.filesKind || "par";
  SER.filePick = SER.filePick || new Set();
  const box = serBox("Files");
  box.id = "ser-files";
  const tabs = el("div", "tabs ser-file-tabs");
  for (const [k, v] of Object.entries(SER_KINDS)) {
    const b = el("button", "tab", v.title);
    b.dataset.kind = k;
    b.onclick = () => { SER.filesKind = k; SER.filePick.clear(); serUpdate(); };
    tabs.appendChild(b);
  }
  const input = el("input");
  input.type = "file";
  input.multiple = true;
  input.hidden = true;
  const drop = el("div", "ser-drop");
  drop.tabIndex = 0;
  drop.setAttribute("role", "button");
  drop.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${SER_ICONS.upload}"/></svg><span></span>`;
  drop.title = "Drop files here or click to choose them; they go into DRIVE Connect's folder of the active configuration (ctrlX WebDAV)";
  drop.onclick = () => input.click();
  drop.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); input.click(); } };
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add("over"); };
  drop.ondragleave = () => drop.classList.remove("over");
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove("over"); serUploadAll([...e.dataTransfer.files]); };
  input.onchange = () => { serUploadAll([...input.files]); input.value = ""; };
  const uploads = el("div", "ser-uploads");
  uploads.id = "ser-uploads";
  const bar = el("div", "ser-file-bar");
  const dlAll = serIcon("download", "Download the checked files", "with-text");
  dlAll.append(" Download checked");
  dlAll.dataset.act = "Download checked files";
  dlAll.onclick = async () => { for (const n of [...SER.filePick]) await serDownload(n, dlAll); };
  const delAll = serIcon("delete", "Delete the checked files from DRIVE Connect's folder", "with-text danger");
  delAll.append(" Delete checked");
  delAll.dataset.act = "Delete checked files";
  delAll.onclick = () => serDelete([...SER.filePick]);
  const reload = serIcon("refresh", "Read the folder again");
  reload.onclick = () => serLoadLists().catch((e) => banner("Files: " + e.message));
  bar.append(dlAll, delAll, reload);
  const t = el("table", "de-conn ser-filelist");
  const thead = el("thead"), tb = el("tbody");
  t.append(thead, tb);
  const wrap = el("div", "ser-dlg-list");
  wrap.appendChild(t);
  box.append(tabs, drop, input, uploads, bar, wrap);
  SER_CONTROLS.push({ update() {
    const kind = SER.filesKind, K = SER_KINDS[kind];
    for (const b of tabs.children) b.classList.toggle("on", b.dataset.kind === kind);
    input.accept = K.accept;
    drop.querySelector("span").textContent = `Drop ${K.accept.replace(/,/g, " / ")} files here, or click to choose`;
    const list = kind === "par" ? SER.files : SER.fw;
    for (const n of [...SER.filePick]) if (!list.some((f) => f.name === n)) SER.filePick.delete(n);
    dlAll.disabled = !SER.filePick.size;
    delAll.disabled = !SER.filePick.size || serBusy();
    const cols = kind === "par" ? ["", "File", "Axis / motor", "Parameters", "Saved", ""] : ["", "File", "Size", "Saved", ""];
    const hr = el("tr");
    const all = el("input");
    all.type = "checkbox";
    all.title = "Check every file";
    all.setAttribute("aria-label", "Check every file");
    all.checked = !!list.length && list.every((f) => SER.filePick.has(f.name));
    all.onchange = () => { for (const f of list) all.checked ? SER.filePick.add(f.name) : SER.filePick.delete(f.name); serUpdate(); };
    cols.forEach((h, i) => { const th = el("th", "", h); if (i === 0) { th.textContent = ""; th.appendChild(all); } hr.appendChild(th); });
    thead.replaceChildren(hr);
    tb.replaceChildren();
    for (const f of list) {
      const r = el("tr");
      r.dataset.file = f.name;
      const c = el("input");
      c.type = "checkbox";
      c.checked = SER.filePick.has(f.name);
      c.setAttribute("aria-label", "Check " + f.name);
      c.onchange = () => { c.checked ? SER.filePick.add(f.name) : SER.filePick.delete(f.name); serUpdate(); };
      const cTd = el("td");
      cTd.appendChild(c);
      const dl = serIcon("download", "Download " + f.name);
      dl.dataset.act = "Download file";
      dl.dataset.file = f.name;
      dl.onclick = () => serDownload(f.name, dl);
      const del = serIcon("delete", "Delete " + f.name + " from DRIVE Connect's folder", "danger");
      del.dataset.act = "Delete file";
      del.dataset.file = f.name;
      del.disabled = serBusy();
      del.onclick = () => serDelete([f.name]);
      const aTd = el("td", "ser-file-acts");
      aTd.append(dl, del);
      const saved = f.created ? new Date(f.created).toLocaleString() : fmtTime(f.modified);
      if (kind === "par") {
        const who = f.drive ? `${serDriveName(f.drive)} ${f.sub || ""}` : "";
        r.append(cTd, el("td", "mono", f.name), el("td", "", [who, f.motor].filter(Boolean).join(" · ") || "–"), el("td", "", f.count ? String(f.count) : "–"), el("td", "", saved), aTd);
      } else {
        r.append(cTd, el("td", "mono", f.name), el("td", "", `${(f.size / 1048576).toFixed(1)} MB`), el("td", "", saved), aTd);
      }
      tb.appendChild(r);
    }
    if (!list.length) { const r = el("tr"); const td = el("td", "hint", "No files yet"); td.colSpan = cols.length; r.appendChild(td); tb.appendChild(r); }
  } });
  return box;
}

async function serUploadAll(files) {
  for (const f of files) {
    const K = Object.values(SER_KINDS).find((k) => k.re.test(f.name));
    if (!K) { banner(`${f.name}: only .par, .fwa and .ibf files`); continue; }
    await new Promise((done) => serUpload(f, K, done));
  }
}

async function serDelete(names) {
  if (!names.length) return;
  if (!window.confirm(`Delete ${names.length === 1 ? names[0] : names.length + " files"} from DRIVE Connect's folder?\n\n${names.join("\n")}\n\nThis can't be undone.`)) return;
  for (const n of names) {
    try {
      const r = await fetch(WEBDAV + encodeURIComponent(n), { method: "DELETE", headers: { Authorization: "Bearer " + TOKEN } });
      if (!r.ok && r.status !== 404) throw new Error(`${r.status} ${r.statusText}`);
      SER.filePick.delete(n);
    } catch (e) {
      banner(`Delete ${n}: ${e.message}`);
      break;
    }
  }
  try { await serLoadLists(); } catch (e) { /* the list shows the old state */ }
}

function serUpload(f, K, done) {
  let name = f.name;
  const taken = (n) => [...SER.files, ...SER.fw].some((x) => x.name.toLowerCase() === n.toLowerCase());
  while (taken(name)) {                                  // WebDAV would overwrite: ask for another name
    const ext = name.slice(name.lastIndexOf("."));
    const other = window.prompt(`${name} is in DRIVE Connect's folder already. Upload under another name:`, name.slice(0, -ext.length) + "-2" + ext);
    if (!other) { done(); return; }
    name = other.trim();
    if (!K.re.test(name)) name += f.name.slice(f.name.lastIndexOf("."));
  }
  if (!SER_NAME.test(name) || name.includes("..")) { banner(`${name}: letters, digits, '.', '_', '-' and spaces only`); done(); return; }
  const row = el("div", "ser-upload");
  const prog = el("progress");
  prog.max = 100;
  prog.value = 0;
  const msg = el("span", "", `${name}: uploading …`);
  row.append(prog, msg);
  $("ser-uploads").appendChild(row);
  const x = new XMLHttpRequest();
  x.open("PUT", WEBDAV + encodeURIComponent(name));
  x.setRequestHeader("Authorization", "Bearer " + TOKEN);
  x.upload.onprogress = (e) => { if (e.lengthComputable) prog.value = Math.round(100 * e.loaded / e.total); };
  x.onloadend = async () => {
    if (x.status >= 200 && x.status < 300) {
      prog.value = 100;
      msg.textContent = `${name}: uploaded`;
      row.classList.add("ok");
      setTimeout(() => row.remove(), 8000);
      try { await serLoadLists(); } catch (e) { /* the list shows the old state */ }
    } else {
      msg.textContent = `${name}: upload failed – ${x.status ? x.status + " " + x.statusText : "no connection"}${x.status === 401 || x.status === 403 ? " (your ctrlX user may not change the configuration)" : ""}`;
      row.classList.add("bad");
    }
    done();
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
  const [sets, files, fw, projects] = await Promise.all([api("GET", "/parsets"), api("GET", "/parfiles"), api("GET", "/firmware-files"),
    api("GET", "/projects")]);
  SER.projects = projects;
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
  body.appendChild(deGrid(serDrivesBox(), serProjectBox(), serBackupBox(), serRestoreBox(), serFirmwareBox(), serProgressBox(), serFilesBox()));
  serUpdate();
  serStatuses();
  try { await serLoadLists(); } catch (e) { banner("Serial commissioning: " + e.message); }
  serPoll();
}
