// SPDX-License-Identifier: MIT
// Drives UI: device tree (drives -> axes -> parameter folders), status bar of the selected axis,
// parameter table with in-place writes, search and "read all parameters".
// TOKEN, api(), banner(), $() and every() come from framework/ctrlx.js.

"use strict";

const CHUNK = 40;              // parameters per read request (the backend reads them in parallel; the table fills while they come)
const PAGE = 100;              // rows per page in "All parameters" and long folders
const LIVE_MAX = 50;           // read-only rows refreshed by "Live values"

const S = {
  catalog: { names: {}, folders: [] },
  config: { status_ms: 1000, values_ms: 2000 },
  drives: [],
  axisIdns: {},                // "drive/sub" -> [idn] (what the axis really has)
  status: {},                  // "drive/sub" -> last status
  sel: null,                   // { drive, sub, label }
  view: null,                  // { title, idns, page, kind }
  lastView: null,              // view to go back to when the search is emptied
  rows: {},                    // idn -> { tr, param }
  gen: 0,                      // increases with each new view; older loads stop
  cmp: {},                     // "drive/sub" -> last compare job (app/compare.py): reference column in the lists
};

const key = (drive, sub) => drive + "/" + sub;
const axisUrl = (drive, sub) => "/axes/" + encodeURIComponent(drive) + "/" + encodeURIComponent(sub);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const svg = (path) => {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 24 24");
  s.setAttribute("aria-hidden", "true");
  const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
  p.setAttribute("d", path);
  s.appendChild(p);
  return s;
};
const LOCK = "M18 8h-1V6a5 5 0 0 0-10 0v2H6a2 2 0 0 0-2 2v10c0 1.1.9 2 2 2h12a2 2 0 0 0 2-2V10a2 2 0 0 0-2-2zM9 6a3 3 0 0 1 6 0v2H9V6zm3 11a2 2 0 1 1 0-4 2 2 0 0 1 0 4z";

// --- connection chip ----------------------------------------------------------------------------------

async function pollState() {
  try {
    const s = await api("GET", "/state");
    $("conn").textContent = s.connected ? "Data Layer connected" : "Data Layer offline";
    $("conn").className = "chip " + (s.connected ? "ok" : "bad");
  } catch (e) {
    $("conn").textContent = "App not reachable";
    $("conn").className = "chip bad";
  }
}

// --- tree -----------------------------------------------------------------------------------------------

async function loadDrives() {
  const body = $("tree-body");
  try {
    S.drives = await api("GET", "/drives");
  } catch (e) {
    body.replaceChildren(el("p", "hint pad", "Drives could not be read: " + e.message));
    return;
  }
  if (!S.drives.length) {
    body.replaceChildren(el("p", "hint pad",
      "DRIVE Connect lists no drives. The EtherCAT master and the drives must be in PreOP or higher."));
    return;
  }
  const ul = el("ul");
  for (const drv of S.drives) ul.appendChild(driveNode(drv));
  body.replaceChildren(ul);
  if (S.sel) {
    const n = document.querySelector(`[data-axis="${CSS.escape(key(S.sel.drive, S.sel.sub))}"]`);
    if (n) n.classList.add("sel");
  }
}

function node(label, opts = {}) {
  const li = el("li");
  const row = el("div", "node");
  row.style.paddingLeft = (8 + 16 * (opts.depth || 0)) + "px";
  const tw = el("span", "twisty", opts.leaf ? "" : "▶");
  row.appendChild(tw);
  if (opts.dot) row.appendChild(opts.dot);
  const lab = el("span", "label", label);
  row.appendChild(lab);
  if (opts.sub) row.appendChild(el("span", "sub", opts.sub));
  if (opts.count !== undefined) row.appendChild(el("span", "count", String(opts.count)));
  if (opts.title) row.title = opts.title;
  li.appendChild(row);
  const children = el("ul");
  children.hidden = true;
  li.appendChild(children);
  li.expand = async (open) => {
    if (opts.leaf) return;
    const show = open === undefined ? children.hidden : open;
    if (show && !children.childElementCount && opts.fill) await opts.fill(children);
    children.hidden = !show;
    tw.textContent = show ? "▼" : "▶";
  };
  row.onclick = async (ev) => {
    ev.stopPropagation();
    if (opts.onclick) await opts.onclick(li, row);
    else await li.expand();
  };
  tw.onclick = async (ev) => { ev.stopPropagation(); await li.expand(); };
  return li;
}

function driveNode(drv) {
  const label = drv.deviceType ? `${drv.deviceType} · ${drv.serialNumber || ""}` : drv.id;
  const title = drv.error ? "This drive could not be read: " + drv.error
    : `Drive ${drv.id}\nInterface ${drv.interface || "-"}, protocol ${drv.commProtocol || "-"}, address ${drv.address || "-"}`;
  const li = node(label, {
    sub: drv.interface || "", title: title + (drv.error ? "" : "\nClick for the drive's overview"),
    fill: (ul) => { for (const ax of drv.axes) ul.appendChild(axisNode(drv, ax)); },
    // the drive's overview: type plate, connectors, supply, its axes (user 2026-11-08)
    onclick: drv.error ? undefined : async (item) => { openDriveOverview(drv.id); await item.expand(true); },
  });
  li.firstChild.dataset.drive = drv.id;
  if (drv.error) li.appendChild(el("div", "drive-err", drv.error));
  li.expand(true);
  return li;
}

function axisNode(drv, ax) {
  const k = key(drv.id, ax.id);
  const dot = el("span", "dot");
  dot.dataset.dot = k;
  dot.title = "Current diagnosis: not read yet";
  const li = node(ax.name, {
    depth: 1, dot, sub: ax.id.replace("subdevice-", "#"),
    title: `${ax.name} (${ax.id}) of ${drv.id}` +
      (ax.hardware ? `\nHardware ${ax.hardware}, firmware ${ax.firmware || "-"}` : "") +
      (ax.ip ? `\nEoE IP ${ax.ip}` : "") + (ax.ethercat ? `, EtherCAT address ${ax.ethercat}` : "") +
      "\nClick to select it",
    fill: (ul) => fillAxis(drv, ax, ul),
    onclick: async (item, row) => {
      selectAxis(drv, ax, row);
      document.querySelectorAll(".tree .node[data-axis]").forEach((n) => {
        if (n !== row && n.parentElement.expand) n.parentElement.expand(false);
      });
      await item.expand(true);
    },
  });
  li.firstChild.dataset.axis = k;
  return li;
}

async function axisIdns(drive, sub, refresh) {
  const k = key(drive, sub);
  if (!S.axisIdns[k] || refresh) {
    S.axisIdns[k] = await api("GET", axisUrl(drive, sub) + "/idns" + (refresh ? "?refresh=1" : ""));
  }
  return S.axisIdns[k];
}

async function fillAxis(drv, ax, ul) {
  let idns;
  try {
    idns = await axisIdns(drv.id, ax.id);
  } catch (e) {
    ul.appendChild(el("li", "drive-err", "Parameter list not readable: " + e.message));
    return;
  }
  const have = new Set(idns);
  for (const [label, title, open] of [
    ["My page", "Your own page: the boxes you pinned (pin icon in a box title) from the other pages, for this axis", () => openMyPage()],
    ["Overview", "The main values of every page of this axis, each with a link to its page", () => openOverview()],
    ["Commissioning", "The essential parameters for putting the axis into operation: on one page or step by step", () => openDialog("commissioning")],
    ["Scaling", "Dialog: units of position, velocity, acceleration, torque; gear and feed constant", () => openDialog("scaling")],
    ["Limits", "Motion limit values and current limitation", () => openDialog("limits")],
    ["Master communication", "EtherCAT state, timing, control and status word, process data", () => openDialog("mastercomm")],
    ["Diagnostics", "Diagnosis, error, warning and message bits, operating hours, error memory", () => openDialog("diagnostics")],
    ["Measuring systems", "Encoders: type, evaluation, gearbox, homed state, monitoring", () => openDialog("measuring")],
    ["Drive control loops", "Velocity and position controller, feedforward, filters, following error", () => openDialog("loops")],
    ["Power supply", "Mains, DC bus, braking resistor, power and energy", () => openDialog("power")],
    ["Safety", "Safe Torque Off, SafeMotion state, checksums, E-Stop and the holding brake check (read-only)", () => openDialog("safety")],
    ["Setup mode", "Move the axis from this page without the control (easy startup): drive enable, jog, steps", () => openDialog("setup")],
    ["Autotune", "Automatic control loop setting (C1800) with the values before and after, and Undo", () => openDialog("autotune")],
    ["Parameter backup", "Save the parameters to a file on the controller (all, backup, modified) or load a file", () => openDialog("backup")],
    ["Compare", "Compare this axis with a parameter file or another axis: only the differences, and a Compared column in the parameter lists", () => openDialog("compare")],
  ]) {
    const n = node(label, { depth: 2, leaf: true, title, onclick: (_, row) => { selectAxis(drv, ax, row.closest("li").parentElement.previousElementSibling, true); markSelected(row); open(); } });
    n.firstChild.dataset.page = label.toLowerCase();
    n.firstChild.classList.add("page-node");
    ul.appendChild(n);
  }
  // "Parameters": the parameter lists (all parameters and the manual's folders) under the structured pages
  ul.appendChild(node("Parameters", {
    depth: 2, count: idns.length, title: "Parameter lists: all parameters of this axis and the folders of the functions manual",
    fill: (pul) => fillParameters(pul, idns, have),
  }));
  roTreePages(ul);          // the user's page order + grips (www/reorder.js, 0.14)
}

function fillParameters(ul, idns, have) {
  const all = node("All parameters", {
    depth: 3, leaf: true, count: idns.length, title: "Every parameter the drive has, in IDN order",
    onclick: (_, row) => openView(row, { kind: "all", title: "All parameters", idns: idns.slice() }),
  });
  ul.appendChild(all);
  for (const f of S.catalog.folders) {
    const sections = f.children.map((c) => ({ ...c, idns: c.idns.filter((i) => have.has(i)) }))
      .filter((c) => c.idns.length);
    if (!sections.length) continue;
    const total = new Set(sections.flatMap((c) => c.idns)).size;
    ul.appendChild(node(f.title, {
      depth: 3, count: total, title: `${f.title}: ${total} parameters of this axis`,
      fill: (sub) => {
        for (const c of sections) {
          sub.appendChild(node(c.title, {
            depth: 4, leaf: true, count: c.idns.length,
            title: `${c.title} (manual chapter ${c.section})`,
            onclick: (_, row) => openView(row, { kind: "folder", title: `${f.title} › ${c.title}`, idns: c.idns }),
          }));
        }
      },
    }));
  }
}

function markSelected(row) {
  document.querySelectorAll(".tree .node.sel").forEach((n) => {
    if (n !== row && !n.dataset.axis) n.classList.remove("sel");
  });
  if (row) row.classList.add("sel");
}

// --- selection and status bar -----------------------------------------------------------------------

function selectAxis(drv, ax, row, keepPage) {
  const changed = !S.sel || S.sel.drive !== drv.id || S.sel.sub !== ax.id;
  S.drivePage = null;
  document.querySelectorAll(".tree .node[data-axis], .tree .node[data-drive]").forEach((n) => n.classList.remove("sel"));
  if (row) row.classList.add("sel");
  S.sel = { drive: drv.id, sub: ax.id, label: `${drv.deviceType || drv.id} · ${ax.name}` };
  $("statusbar").hidden = false;
  $("st-axis").textContent = S.sel.label;
  nameEditEnd();
  axisBar();
  if (changed) {
    S.view = null;
    S.lastView = null;
    S.gen += 1;                // stop loads for the previous axis
    S.rows = {};
    $("params-body").replaceChildren();
    banner("");
    $("search").value = "";
    showStatus(S.status[key(drv.id, ax.id)]);
    cmpLoad(drv.id, ax.id);                 // a comparison made earlier: the lists show it
    pollStatus();
    pollReadAll();
  }
  if (!keepPage) openOverview();             // a click on the axis always shows its overview
}

// the band above the page and the watchlist (user 0.10): search + axis status, only while an axis page or list is
// shown (not on the drives list or a drive's overview). The band is never moved in the page: moving it would take the
// cursor out of the search box while typing (0.9.0 bug).
function axisBar() {
  const onAxis = (S.panel === "page-view" || S.panel === "params-view") && !$("statusbar").hidden;
  $("axisbar").hidden = !onAxis;
}

// one panel at a time in the work area
function showPanel(id) {
  for (const p of ["empty", "drives-view", "page-view", "params-view"]) $(p).hidden = p !== id;
  S.panel = id;
  axisBar();
  if (id !== "params-view") {
    S.gen += 1;                // stop list loads
    S.rows = {};
  }
}

function markPage(name) {
  document.querySelectorAll(".tree .node.sel").forEach((n) => { if (!n.dataset.axis) n.classList.remove("sel"); });
  if (name === "drives") {
    $("drives-head").classList.add("sel");
    return;
  }
  $("drives-head").classList.remove("sel");
  if (!S.sel) return;
  const axisRow = document.querySelector(`[data-axis="${CSS.escape(key(S.sel.drive, S.sel.sub))}"]`);
  const li = axisRow && axisRow.parentElement;
  const n = li && li.querySelector(`.node[data-page="${name}"]`);
  if (n) n.classList.add("sel");
}

// select an axis from the drives table and open its overview
async function selectByKey(drive, sub, tab) {
  const drv = S.drives.find((x) => x.id === drive);
  const ax = drv && drv.axes.find((a) => a.id === sub);
  if (!ax) return;
  const row = document.querySelector(`[data-axis="${CSS.escape(key(drive, sub))}"]`);
  selectAxis(drv, ax, row, true);
  if (row && row.parentElement.expand) {
    document.querySelectorAll(".tree .node[data-axis]").forEach((n) => {
      if (n !== row && n.parentElement.expand) n.parentElement.expand(false);
    });
    await row.parentElement.expand(true);
  }
  openOverview();
}

function showStatus(st) {
  const state = $("st-state");
  const diag = $("st-diag");
  if (!st) {
    state.textContent = "--";
    state.className = "state";
    diag.textContent = "";
    diag.className = "diag";
    showModes(null);
    updateReboot();
    return;
  }
  state.textContent = st.state;
  state.className = "state s-" + st.state + (st.error ? " err" : "");
  state.title = `Axis state (P-0-0115): ${st.stateText}${st.error ? ", drive error" : ""}` +
    `\nbb ready for power on, Ab drive ready, AF drive enabled, AH Drive Halt, -- not ready`;
  diag.replaceChildren();
  if (!st.online) {
    diag.className = "diag k-error";
    diag.textContent = "Axis not readable: " + Object.values(st.errors || {})[0];
  } else {
    diag.className = "diag k-" + (st.diagnosis.kind || "status");
    if (st.diagnosis.number) diag.appendChild(el("b", "", st.diagnosis.number));
    diag.appendChild(document.createTextNode(st.diagnosis.text || ""));
  }
  diag.title = "Current diagnosis (S-0-0095): " + diag.textContent;
  showModes(st);
  $("clear-error").disabled = !st.online;
  updateReboot();
  updateLocks();
  if (typeof deUpdate === "function" && !$("page-view").hidden) deUpdate();   // locks follow the drive's mode
}

function setDot(k, st) {
  const dot = document.querySelector(`[data-dot="${CSS.escape(k)}"]`);
  if (!dot) return;
  if (!st || !st.online) {
    dot.className = "dot k-error";
    dot.title = "Axis not readable";
    return;
  }
  const kind = st.error ? "error" : (st.diagnosis.kind || "status");
  dot.className = "dot k-" + kind;
  dot.title = `State ${st.state}, ${st.mode || "?"}: ${st.diagnosis.number} ${st.diagnosis.text}`.trim();
}

async function pollStatus() {
  if (!S.sel) return;
  const { drive, sub } = S.sel;
  try {
    const st = await api("GET", axisUrl(drive, sub) + "/status");
    S.status[key(drive, sub)] = st;
    if (S.sel && S.sel.drive === drive && S.sel.sub === sub) showStatus(st);
    setDot(key(drive, sub), st);
  } catch (e) {
    banner("Status: " + e.message);
  }
}

async function pollDots() {
  for (const drv of S.drives) {
    for (const ax of drv.axes || []) {
      const k = key(drv.id, ax.id);
      if (S.sel && k === key(S.sel.drive, S.sel.sub)) continue;
      try {
        const st = await api("GET", axisUrl(drv.id, ax.id) + "/status");
        S.status[k] = st;
        setDot(k, st);
      } catch (e) {
        setDot(k, null);
      }
    }
  }
}

// --- drive mode buttons (CM / PM / OM): one click runs the mode command, no confirm (user's choice 2026-11-07) ---

const MODE_CMD = { CM: ["S-0-0420.0.0", "C0400", "configuration mode"], PM: ["P-0-0504.0.0", "C1100", "parameterization mode"],
  OM: ["S-0-0422.0.0", "C0200", "operating mode"] };
let modeBusy = null;

function showModes(st) {
  for (const m of Object.keys(MODE_CMD)) {
    const b = $("st-" + m.toLowerCase());
    const [idn, cmd, text] = MODE_CMD[m];
    const current = !!st && st.mode === m;
    const enabled = !!st && st.online && (st.state === "AF" || st.state === "AH");
    b.classList.toggle("on", current);
    b.classList.toggle("busy", modeBusy === m);
    b.setAttribute("aria-pressed", String(current));
    b.disabled = !st || !st.online || current || !!modeBusy || enabled;
    b.title = current ? `The drive is in ${text} (${m})`
      : !st || !st.online ? `Switch to ${text}: no axis selected or not readable`
        : modeBusy ? `Switching to ${modeBusy}…`
          : enabled ? `Switch to ${text}: not while the drive is enabled (${st.state}); switch drive enable off first`
            : `Switch to ${text} (${m}): runs command ${cmd} (${idn.replace(/\.0\.0$/, "")}) at once`;
  }
}

document.querySelectorAll(".modes .mode").forEach((b) => {
  b.onclick = async () => {
    if (!S.sel || modeBusy) return;
    const m = b.dataset.mode;
    const [idn, cmd, text] = MODE_CMD[m];
    modeBusy = m;
    showModes(S.status[key(S.sel.drive, S.sel.sub)]);
    try {
      const r = await api("POST", axisUrl(S.sel.drive, S.sel.sub) + "/commands/" + encodeURIComponent(idn));
      const d = r.diagnosis || {};
      if (r.result === "done") banner(`Switched to ${text} (${cmd} done): ${d.number || ""} ${d.text || ""}`.trim(), true);
      else banner(`Switch to ${m} (${cmd}): ${r.result} – ${d.number || ""} ${d.text || ""}`.trim());
    } catch (e) {
      banner(`Switch to ${m} (${cmd}): ${e.message}`);
    } finally {
      modeBusy = null;
      await pollStatus();
      showModes(S.status[key(S.sel.drive, S.sel.sub)]);
    }
  };
});

$("clear-error").onclick = async () => {
  if (!S.sel) return;
  const btn = $("clear-error");
  btn.disabled = true;
  try {
    const r = await api("POST", axisUrl(S.sel.drive, S.sel.sub) + "/clear-error");
    const d = r.diagnosis;
    if (r.result === "done") banner(`Clear error done: ${d.number} ${d.text}`.trim(), true);
    else banner(`Clear error: ${r.result} – ${d.number} ${d.text}`);
  } catch (e) {
    banner("Clear error: " + e.message);
  } finally {
    btn.disabled = false;
    pollStatus();
  }
};

// --- axis name (S-0-1302.0.3, user 0.10): click the name in the status bar, Enter writes it -------------

const AXIS_NAME_IDN = "S-0-1302.0.3";

function nameEditStart() {
  if (!S.sel) return;
  const ax = currentAxis() || {};
  const inp = $("st-name-edit");
  inp.value = ax.customName || "";
  inp.placeholder = ax.defaultName || "Axis name";
  $("st-axis").hidden = true;
  $("st-rename").hidden = true;
  inp.hidden = false;
  inp.focus();
  inp.select();
}

function nameEditEnd() {
  $("st-name-edit").hidden = true;
  $("st-axis").hidden = false;
  $("st-rename").hidden = false;
}

async function nameWrite() {
  const inp = $("st-name-edit");
  const text = inp.value.trim();
  if (new TextEncoder().encode(text).length > 40) { banner("Axis name: at most 40 bytes (UTF-8)"); return; }
  const sel = S.sel;
  inp.disabled = true;
  try {
    await api("PUT", axisUrl(sel.drive, sel.sub) + "/params/" + AXIS_NAME_IDN, { value: text || "default" });
    banner(`Axis name written: ${text || "(none: " + ((currentAxis() || {}).defaultName || "Axis N") + ")"}`, true);
    nameEditEnd();
    S.drives = await api("GET", "/drives");   // names everywhere; the tree keeps its open folders (label in place)
    for (const d of S.drives) for (const a of d.axes || []) {
      const n = document.querySelector(`.tree .node[data-axis="${CSS.escape(key(d.id, a.id))}"] .label`);
      if (n) n.textContent = a.name;
    }
    const drv = S.drives.find((x) => x.id === sel.drive);
    const ax = drv && drv.axes.find((a) => a.id === sel.sub);
    if (drv && ax && S.sel && S.sel.drive === sel.drive && S.sel.sub === sel.sub) {
      S.sel.label = `${drv.deviceType || drv.id} · ${ax.name}`;
      $("st-axis").textContent = S.sel.label;
    }
  } catch (e) {
    banner("Axis name: " + e.message);
  } finally {
    inp.disabled = false;
  }
}

$("st-axis").onclick = nameEditStart;
$("st-rename").onclick = nameEditStart;
$("st-name-edit").onkeydown = (ev) => {
  if (ev.key === "Enter") { ev.preventDefault(); nameWrite(); }
  if (ev.key === "Escape") nameEditEnd();
};
$("st-name-edit").onblur = () => { if (!$("st-name-edit").disabled) setTimeout(nameEditEnd, 150); };

// --- reboot (C6400, user 0.10): restarts the whole drive -------------------------------------------------

let rebootBusy = false;
$("st-reboot").onclick = async () => {
  if (!S.sel || rebootBusy) return;
  const drv = currentDrive() || {};
  const axes = (drv.axes || []).map((a) => a.name).join(", ");
  if (!window.confirm(`Reboot ${drv.deviceType || ""} ${drv.serialNumber || S.sel.drive}?\n\nC6400 restarts the whole drive (${axes}). `
    + "It drops off EoE for a while: ctrlX MOTION and the PLC lose it until it is back.")) return;
  rebootBusy = true;
  updateReboot();
  try {
    await api("POST", axisUrl(S.sel.drive, S.sel.sub) + "/reboot");
    banner("Reboot: restarting the drive …", true);
    for (;;) {
      await new Promise((r) => setTimeout(r, 1500));
      const j = await api("GET", "/serial");
      if (j.state !== "running") {
        const it = (j.items || [])[0] || {};
        if (j.state === "done") banner(`Reboot done: ${it.info || "the drive answers again"}`, true);
        else banner(`Reboot: ${it.error || j.error || "failed"}`);
        break;
      }
    }
  } catch (e) {
    banner("Reboot: " + e.message);
  } finally {
    rebootBusy = false;
    updateReboot();
    pollStatus();
  }
};

function updateReboot() {
  const st = S.sel && S.status[key(S.sel.drive, S.sel.sub)];
  const b = $("st-reboot");
  const enabled = !!st && (st.state === "AF" || st.state === "AH");
  b.disabled = !st || rebootBusy || enabled;
  b.classList.toggle("busy", rebootBusy);
  b.title = rebootBusy ? "The drive is restarting …"
    : enabled ? `Reboot: not while the drive is enabled (${st.state}); switch drive enable off first`
      : "Reboot the drive: C6400 (S-0-1350) restarts the whole drive with all its axes; drive enable must be off";
}

// --- watchlist width (user 0.10): drag its left edge ------------------------------------------------------

(() => {
  const handle = $("watch-resize"), box = $("watch");
  const apply = (w) => box.style.setProperty("--watch-w", Math.round(Math.min(Math.max(w, 260), Math.max(320, window.innerWidth * 0.6))) + "px");
  try { const w = +localStorage.getItem("de-watch-width"); if (w) apply(w); } catch (e) { /* no storage */ }
  handle.onpointerdown = (ev) => {
    if (!box.classList.contains("open")) return;
    ev.preventDefault();
    try { handle.setPointerCapture(ev.pointerId); } catch (e) { /* synthetic events (UI check) */ }
    handle.classList.add("drag");
    const right = box.getBoundingClientRect().right;
    const move = (e) => apply(right - e.clientX);
    const up = () => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", up);
      handle.classList.remove("drag");
      try { localStorage.setItem("de-watch-width", String(parseInt(box.style.getPropertyValue("--watch-w"), 10))); } catch (e) { /* no storage */ }
    };
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", up);
  };
})();

// --- parameter table ---------------------------------------------------------------------------------

function openView(row, view) {
  markSelected(row);
  $("search").value = "";
  S.lastView = null;
  showView({ ...view, page: 0 });
}

function showView(view) {
  S.view = view;
  navRecord(view.kind === "search" ? "search" : "list:" + view.title, view.kind === "search" ? "the search" : view.title, () => showView(view));
  const gen = ++S.gen;
  showPanel("params-view");
  const pages = Math.max(1, Math.ceil(view.idns.length / PAGE));
  view.page = Math.min(view.page || 0, pages - 1);
  const shown = view.idns.slice(view.page * PAGE, (view.page + 1) * PAGE);
  $("view-title").textContent = view.title;
  const cmp = S.sel ? cmpOf(S.sel.drive, S.sel.sub) : null;
  S.cmpShown = cmp ? { values: cmp.values || {}, diff: new Set(cmp.diffs.map((x) => x.idn)), ref: cmp.ref } : null;
  $("th-cmp").hidden = !S.cmpShown;
  if (S.cmpShown) $("th-cmp").title = `The value in ${cmp.ref} (compared ${fmtTime(cmp.finished)}); differing rows are marked`;
  $("pager").hidden = pages <= 1;
  $("page-info").textContent =
    `${view.page * PAGE + 1}–${view.page * PAGE + shown.length} of ${view.idns.length}`;
  $("prev").disabled = view.page === 0;
  $("next").disabled = view.page >= pages - 1;
  const body = $("params-body");
  body.replaceChildren();
  S.rows = {};
  if (!shown.length) {
    const tr = el("tr");
    const td = el("td", "hint", view.kind === "search" ? "Nothing found on this axis." : "No parameters.");
    td.colSpan = S.cmpShown ? 8 : 7;
    tr.appendChild(td);
    body.appendChild(tr);
    return;
  }
  for (const idn of shown) {
    const tr = el("tr", "loading");
    tr.dataset.idn = idn;                     // right-click: add to the oscilloscope
    S.rows[idn] = { tr, param: null };
    fillRow(idn, { idn, name: S.catalog.names[idn] || "" }, true);
    body.appendChild(tr);
  }
  readRows(shown, gen);
}

async function readRows(idns, gen) {
  const { drive, sub } = S.sel;
  for (let i = 0; i < idns.length; i += CHUNK) {
    if (gen !== S.gen) return;
    const part = idns.slice(i, i + CHUNK);
    try {
      const params = await api("GET", axisUrl(drive, sub) + "/params?idns=" + encodeURIComponent(part.join(",")));
      if (gen !== S.gen) return;
      for (const p of params) fillRow(p.idn, p);
    } catch (e) {
      if (gen !== S.gen) return;
      banner("Reading parameters: " + e.message);
      for (const idn of part) fillRow(idn, { idn, name: S.catalog.names[idn] || "", error: e.message });
    }
  }
}

function currentMode() {
  const st = S.sel && S.status[key(S.sel.drive, S.sel.sub)];
  return st ? st.mode : "";
}

function protectedNow(attr) {
  if (!attr || attr.readonly === undefined) return false;
  if (attr.readonly) return true;
  const mode = currentMode();
  if (mode === "OM") return attr.ro_om;
  if (mode === "PM" || mode === "CM") return attr.ro_pm;
  return false;
}

function lockTitle(attr) {
  if (!attr || attr.readonly === undefined) return "";
  if (attr.readonly) return "Read-only";
  const where = [attr.ro_pm ? "PM/CM" : "", attr.ro_om ? "OM" : ""].filter(Boolean);
  return where.length ? "Write-protected in " + where.join(" and ") : "Writable in every mode";
}

function fillRow(idn, p, loading) {
  const r = S.rows[idn];
  if (!r) return;
  const tr = r.tr;
  const input = tr.querySelector("input.value");
  if (input && (input === document.activeElement || input.classList.contains("dirty"))) {
    r.param = { ...r.param, ...p, value: r.param ? r.param.value : p.value };
    return;                    // don't overwrite what the user is typing
  }
  r.param = p;
  tr.className = loading ? "loading" : (p.error ? "err" : "");
  tr.replaceChildren();
  const tdIdn = el("td", "idn", idn);
  tdIdn.title = "IDN " + idn;
  const tdName = el("td", "", p.name || "");
  tdName.title = p.name || "";
  const tdVal = el("td", "val");
  const attr = p.attribute || {};
  if (loading) {
    tdVal.textContent = "reading …";
  } else if (p.error) {
    tdVal.textContent = p.error;
    tdVal.title = p.error;
  } else if (attr.command) {
    const span = el("span", "ro", String(p.value ?? ""));
    const btn = el("button", "secondary run", "Run");
    btn.title = `Run command ${p.name || idn}: start it, wait for the drive's acknowledgment, then clear it again`;
    btn.onclick = () => runCommand(idn, p, btn);
    tdVal.append(btn, " ", span);
  } else if (attr.readonly || p.list) {
    const span = el("span", "ro", String(p.value ?? ""));
    span.title = p.list ? "List parameter (shown as text; editing lists comes later)" : "Read-only value";
    tdVal.appendChild(span);
  } else {
    const inp = el("input", "value");
    inp.type = "text";
    inp.value = String(p.value ?? "");
    inp.dataset.orig = inp.value;
    inp.title = "Edit and press Enter to write it to the drive (Esc: undo). " + lockTitle(attr);
    inp.oninput = () => inp.classList.toggle("dirty", inp.value !== inp.dataset.orig);
    inp.onkeydown = (ev) => {
      if (ev.key === "Enter") writeParam(idn, inp);
      if (ev.key === "Escape") {
        inp.value = inp.dataset.orig;
        inp.classList.remove("dirty", "bad");
      }
    };
    tdVal.appendChild(inp);
  }
  const tdUnit = el("td", "num", p.unit || "");
  tdUnit.title = "Unit";
  const tdMin = el("td", "num", p.min ?? "");
  tdMin.title = "Smallest value the drive accepts";
  const tdMax = el("td", "num", p.max ?? "");
  tdMax.title = "Largest value the drive accepts";
  const tdLock = el("td", "lock");
  const c = S.cmpShown;
  if (c) {
    const ref = c.values[idn];
    const tdCmp = el("td", "cmp-ref mono", ref === undefined ? "–" : ref);
    tdCmp.title = ref === undefined ? `Not in ${c.ref} (only the backup list is compared)` : `${c.ref}: ${ref}`;
    if (c.diff.has(idn)) {
      tr.classList.add("cmp-diff");
      tdCmp.title += " – differs from this axis";
    }
    tr.append(tdIdn, tdName, tdVal, tdCmp, tdUnit, tdMin, tdMax, tdLock);
  } else {
    tr.append(tdIdn, tdName, tdVal, tdUnit, tdMin, tdMax, tdLock);
  }
  updateLock(idn);
}

function updateLock(idn) {
  const r = S.rows[idn];
  if (!r || !r.param || r.param.error) return;
  const td = r.tr.querySelector("td.lock");
  if (!td) return;
  const attr = r.param.attribute || {};
  td.replaceChildren();
  td.title = lockTitle(attr);
  if (protectedNow(attr)) td.appendChild(svg(LOCK));
}

function updateLocks() {
  for (const idn of Object.keys(S.rows)) updateLock(idn);
}

async function writeParam(idn, inp) {
  const { drive, sub } = S.sel;
  inp.disabled = true;
  try {
    const p = await api("PUT", axisUrl(drive, sub) + "/params/" + encodeURIComponent(idn), { value: inp.value });
    inp.classList.remove("dirty", "bad");
    inp.blur();
    if (p.error) throw new Error(p.error);
    fillRow(idn, p);
    const fresh = S.rows[idn] && S.rows[idn].tr.querySelector("input.value");
    if (fresh) {
      fresh.classList.add("saved");
      setTimeout(() => fresh.classList.remove("saved"), 1500);
    }
    banner(`${idn} written: ${p.value}${p.unit ? " " + p.unit : ""}`, true);
  } catch (e) {
    inp.classList.add("bad");
    inp.title = "Not written: " + e.message;
    banner(`${idn} not written: ${e.message}`);
  } finally {
    inp.disabled = false;
  }
}

async function runCommand(idn, p, btn) {
  const { drive, sub } = S.sel;
  btn.disabled = true;
  try {
    const r = await api("POST", axisUrl(drive, sub) + "/commands/" + encodeURIComponent(idn));
    const d = r.diagnosis;
    const text = `${p.name || idn}: ${r.result}` + (d.number ? ` – ${d.number} ${d.text}` : "");
    banner(text, r.result === "done");
  } catch (e) {
    banner(`${p.name || idn}: ${e.message}`);
  } finally {
    btn.disabled = false;
    pollStatus();
  }
}

async function liveValues() {
  if (!S.view || !S.sel || !$("auto").checked) return;
  const idns = Object.entries(S.rows)
    .filter(([, r]) => r.param && !r.param.error && r.param.attribute && r.param.attribute.readonly && !r.param.list)
    .map(([idn]) => idn)
    .slice(0, LIVE_MAX);
  if (!idns.length) return;
  const gen = S.gen;
  const params = await api("GET", axisUrl(S.sel.drive, S.sel.sub) + "/params?idns=" + encodeURIComponent(idns.join(",")));
  if (gen !== S.gen) return;
  for (const p of params) if (!p.error) fillRow(p.idn, p);
}

$("refresh").onclick = () => { if (S.view) showView(S.view); };
$("prev").onclick = () => { S.view.page -= 1; showView(S.view); };
$("next").onclick = () => { S.view.page += 1; showView(S.view); };
$("reload-drives").onclick = () => loadDrives();
$("drives-head").onclick = () => openDrives();
// 0.14 (user): no Oscilloscope button in the tree head; the scope opens from its ctrlX sidebar entry or the right-click menu

// --- oscilloscope window (user 2026-11-08: the scope is global, in its own window) ------------------------------------

// /<app>/scope (its own path: ctrlX tells sidebar entries apart by path, not by query)
const SCOPE_WINDOW = /\/scope\/?$/.test(location.pathname) || new URLSearchParams(location.search).get("view") === "scope";
// /<app>/serial: serial commissioning, its own ctrlX menu entry shown embedded in the ctrlX page (user 2026-11-08);
// not reachable from the Drives window
const SERIAL_VIEW = /\/serial\/?$/.test(location.pathname);

// open the oscilloscope window, or bring the open one to the front (a named window is reused, not reloaded)
function openScopeWindow() {
  const url = `${APP_BASE}/scope?token=${encodeURIComponent(TOKEN)}`;
  const w = window.open("", "de-scope");
  if (!w) {
    banner("The browser blocked the oscilloscope window: allow pop-ups for this page");
    return;
  }
  let blank = true;
  try { blank = !w.location.href || w.location.href === "about:blank"; } catch (e) { blank = false; }
  if (blank) w.location.href = url;
  w.focus();
}

// right-click a parameter of the selected axis (parameter lists, search results, page values): add it to the oscilloscope
function closeCtxMenu() {
  const m = $("ctx-menu");
  if (m) m.remove();
}

document.addEventListener("contextmenu", (ev) => {
  closeCtxMenu();
  const row = ev.target.closest && ev.target.closest("[data-idn]");
  if (SCOPE_WINDOW || !row || !S.sel || ev.target.closest("input, textarea")) return;
  ev.preventDefault();
  const { drive, sub } = S.sel;
  // a row can show several parameters (a computed value, a status word read from two IDNs): one pair each, up to 4
  const idns = [...new Set(row.dataset.idn.split(/\s+/).filter(Boolean).map((x) => x.replace(/\.0\.0$/, "")))].slice(0, 4);
  const menu = el("div", "ctx-menu");
  menu.id = "ctx-menu";
  menu.setAttribute("role", "menu");
  const a = scAllAxes().find((x) => scKey(x) === key(drive, sub));
  idns.forEach((idn, n) => {
    if (n) menu.appendChild(el("div", "ctx-sep"));
    const watch = el("button", "ctx-item ctx-watch", `Add ${idn} to the watchlist`);
    if (!n) watch.id = "ctx-watch-add";
    watch.dataset.idn = idn;
    watch.setAttribute("role", "menuitem");
    watch.title = "Show this parameter with its live value in the watchlist panel on the right";
    watch.onclick = () => { closeCtxMenu(); watchAdd(drive, sub, idn); };
    const add = el("button", "ctx-item ctx-scope", `Add ${idn} to the oscilloscope`);
    if (!n) add.id = "ctx-scope-add";
    add.dataset.idn = idn;
    add.setAttribute("role", "menuitem");
    add.disabled = true;
    add.title = "Checking the drive's oscilloscope signal list (P-0-0149) …";
    add.onclick = async () => {
      closeCtxMenu();
      try { banner(await scAddFromDrive(drive, sub, idn), true); } catch (e) { banner("Not added to the oscilloscope: " + e.message); }
    };
    scSignals(a).then((list) => {
      if (list.includes(idn)) {
        add.disabled = false;
        add.title = "Writes the signal into the first free channel of this axis's oscilloscope (P-0-0023/0024/0147/0148)";
      } else {
        add.textContent = `${idn} can't be recorded`;
        add.title = "The drive's oscilloscope only records the signals of its list P-0-0149";
      }
    }).catch((e) => { add.title = e.message; });
    menu.append(watch, add);
  });
  const open = el("button", "ctx-item", "Open the oscilloscope window");
  open.setAttribute("role", "menuitem");
  open.title = "The oscilloscope in its own window";
  open.onclick = () => { closeCtxMenu(); openScopeWindow(); };
  menu.append(el("div", "ctx-sep"), open);
  document.body.appendChild(menu);
  const r = menu.getBoundingClientRect();
  menu.style.left = Math.min(ev.clientX, innerWidth - r.width - 8) + "px";
  menu.style.top = Math.min(ev.clientY, innerHeight - r.height - 8) + "px";
});
document.addEventListener("click", (ev) => { if (!ev.target.closest || !ev.target.closest("#ctx-menu")) closeCtxMenu(); });
document.addEventListener("keydown", (ev) => { if (ev.key === "Escape") closeCtxMenu(); });
window.addEventListener("scroll", closeCtxMenu, true);
$("drives-filter").oninput = () => renderDrives();

// --- search -----------------------------------------------------------------------------------------

let searchTimer = null;
$("search").oninput = () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(doSearch, 300);
};

async function doSearch() {
  if (!S.sel) return;
  const q = $("search").value.trim();
  if (!q) {
    if (S.lastView) showView(S.lastView);
    else if (!S.view) openOverview();
    S.lastView = null;
    return;
  }
  if (!S.lastView && S.view && S.view.kind !== "search") S.lastView = S.view;
  try {
    const idns = await api("GET", axisUrl(S.sel.drive, S.sel.sub) + "/search?q=" + encodeURIComponent(q));
    if ($("search").value.trim() !== q) return;
    showView({ kind: "search", title: `Search “${q}”: ${idns.length}${idns.length >= 200 ? "+" : ""} found`, idns, page: 0 });
  } catch (e) {
    banner("Search: " + e.message);
  }
}

// --- read all parameters ------------------------------------------------------------------------------

let readAllTimer = null;

function showReadAll(job) {
  const btn = $("read-all");
  const st = $("read-all-state");
  if (job.state === "running") {
    btn.textContent = "Stop reading";
    btn.title = "Stop reading all parameters";
    st.textContent = `${job.done} / ${job.total}`;
  } else {
    btn.textContent = "Read all parameters";
    btn.title = "Read every parameter of this axis once in the background, so the search also finds names and values the manual doesn't list";
    st.textContent = job.state === "done" ? `${job.cached ?? job.done} read` + (job.errors ? `, ${job.errors} not readable` : "")
      : job.state === "cancelled" ? `stopped at ${job.done} / ${job.total}` : "";
  }
}

async function pollReadAll() {
  clearTimeout(readAllTimer);
  if (!S.sel) return;
  const { drive, sub } = S.sel;
  try {
    const job = await api("GET", axisUrl(drive, sub) + "/read-all");
    if (!S.sel || S.sel.drive !== drive || S.sel.sub !== sub) return;
    showReadAll(job);
    if (job.state === "running") readAllTimer = setTimeout(pollReadAll, 1000);
  } catch (e) {
    $("read-all-state").textContent = "";
  }
}

$("read-all").onclick = async () => {
  if (!S.sel) return;
  const url = axisUrl(S.sel.drive, S.sel.sub) + "/read-all";
  try {
    const running = $("read-all").textContent === "Stop reading";
    showReadAll(await api(running ? "DELETE" : "POST", url));
    pollReadAll();
  } catch (e) {
    banner("Read all parameters: " + e.message);
  }
};

// --- start ---------------------------------------------------------------------------------------------

// shown embedded in the ctrlX page (sidebar Configuration / Oscilloscope, user 0.13): a link to the same page in its
// own window near the top. Not in a page that already is its own window, not on the serial page (stays embedded).
function openWindowLink() {
  let embedded = true;
  try { embedded = window.self !== window.top; } catch (e) { embedded = true; }
  const a = $("open-window");
  if (!a) return;
  a.hidden = !embedded || SERIAL_VIEW;
  a.href = location.href;
}

async function start() {
  openWindowLink();
  try {
    S.config = await api("GET", "/config");
  } catch (e) { /* defaults */ }
  try {
    S.catalog = await api("GET", "/catalog");
  } catch (e) {
    banner("Parameter folders not loaded: " + e.message);
  }
  every(5000, pollState);
  if (SCOPE_WINDOW) {                         // the oscilloscope on its own: no tree, no axis status bar
    document.body.classList.add("scope-window");
    document.title = "Oscilloscope · Drives";
    document.querySelector("header h1").textContent = "Drives · Oscilloscope";
    await loadDrives();
    openScopePage();
    return;
  }
  if (SERIAL_VIEW) {                          // serial commissioning on its own: no tree, no axis status bar, no watchlist
    document.body.classList.add("scope-window", "serial-window");
    document.title = "Serial commissioning · Drives";
    document.querySelector("header h1").textContent = "Drives · Serial commissioning";
    await loadDrives();
    openSerial();
    every(5000, async () => serStatuses());
    return;
  }
  await loadDrives();
  openDrives();
  watchInit();
  every(S.config.status_ms, pollStatus);
  every(S.config.values_ms, () => liveValues().catch(() => {}));
  every(S.config.values_ms, () => pageLive().catch(() => {}));
  every(3000, () => pollTable().catch(() => {}));
  every(5000, pollDots);
}

// --- back: the pages and lists opened before, inside this window (user 2026-11-08) ------------------------------------

const NAV = { stack: [], cur: null, replay: false };

function navRecord(name, label, go) {
  const sel = S.sel ? { drive: S.sel.drive, sub: S.sel.sub } : null;
  const place = { key: `${name}@${sel ? sel.drive + "/" + sel.sub : ""}${S.drivePage ? "#drive" : ""}`, label, go, sel, drivePage: S.drivePage };
  if (NAV.cur && !NAV.replay && NAV.cur.key !== place.key) {
    NAV.stack.push(NAV.cur);
    if (NAV.stack.length > 40) NAV.stack.shift();
  }
  NAV.cur = place;                            // a tab change or another page of a list replaces the entry
  NAV.replay = false;
  navButtons();
}

function navBack() {
  const p = NAV.stack.pop();
  if (!p) return;
  NAV.replay = true;
  if (p.sel && !p.drivePage && (!S.sel || S.drivePage || S.sel.drive !== p.sel.drive || S.sel.sub !== p.sel.sub)) {
    const drv = S.drives.find((x) => x.id === p.sel.drive);
    const ax = drv && drv.axes.find((a) => a.id === p.sel.sub);
    if (ax) selectAxis(drv, ax, document.querySelector(`[data-axis="${CSS.escape(key(drv.id, ax.id))}"]`), true);
  }
  NAV.replay = true;
  p.go();
}

function navButtons() {
  const prev = NAV.stack[NAV.stack.length - 1];
  for (const id of ["page-back", "list-back"]) {
    const b = $(id);
    if (!b) continue;
    b.disabled = !prev;
    b.title = prev ? `Back to ${prev.label}` : "Nothing opened before";
  }
}

// every page opener records itself (tabs pass their tab, so Back reopens the same tab)
for (const [name, label] of [["openDrives", "Drives"], ["openDriveOverview", "the drive overview"], ["openOverview", "the overview"],
  ["openLimits", "Limits"], ["openMasterComm", "Master communication"], ["openDiagnostics", "Diagnostics"],
  ["openMeasuring", "Measuring systems"], ["openLoops", "Drive control loops"], ["openPower", "Power supply"],
  ["openCommissioning", "Commissioning"], ["openBackup", "Parameter backup"], ["openScaling", "Scaling"],
  ["openSetup", "Setup mode"], ["openAutotune", "Autotune"], ["openSafety", "Safety"], ["openCompare", "Compare"]]) {
  const f = window[name];
  window[name] = function (...args) {
    navRecord(name, label, () => window[name](...args));
    return f.apply(this, args);
  };
}
$("page-back").onclick = navBack;
$("list-back").onclick = navBack;

start();
