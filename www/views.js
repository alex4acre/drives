// SPDX-License-Identifier: MIT
// Drives, stage 2: the pages that show a few chosen parameters instead of long lists
//   - Drives: one row per axis like DRIVE Connect's Drive Overview (type, axis, diagnosis, interface, state),
//     a row expands to the type plate
//   - the axis pages (Overview, Scaling, Limits, Master communication) are in pages.js and de.js
// Parameters and names as read from the XCS2-W0007 (AXS-V-0610) on the X3, 2026-11-06.
// Uses api(), banner(), $(), el(), svg() and the state S from app.js (loaded after this file's functions are used).

"use strict";

// --- what each page shows ------------------------------------------------------------------------------

const TYPE_PLATE = [
  ["S-0-1300.0.4", "Device"], ["S-0-1300.0.11", "Order number"], ["S-0-1300.0.12", "Serial number"],
  ["S-0-0030", "Firmware"], ["S-0-0141", "Motor"], ["P-0-0190", "Operating hours"],
];

// --- bit fields (Sercos scaling types) ------------------------------------------------------------------

// the meaning of a Sercos scaling type word (S-0-0076, S-0-0044, S-0-0160)
function scaling(w, what) {
  const m = w & 7;
  if (m === 0) return "No scaling";
  const kind = { 1: "linear", 2: "rotational" }[m] || "reserved";
  let unit;
  if (what === "position") unit = m === 1 ? (w & 16 ? "inch" : "mm") : "degrees";
  else if (what === "velocity") unit = (m === 1 ? (w & 16 ? "inch" : "m") : "rev") + (w & 32 ? "/s" : "/min");
  else unit = m === 1 ? (w & 16 ? "inch/s²" : "m/s²") : "rad/s²";
  const parts = [kind, w & 8 ? "parameter scaling" : "preferred scaling", unit, w & 64 ? "at the load" : "at the motor shaft"];
  if (what === "position") parts.push(w & 128 ? "modulo" : "absolute");
  return parts.join(", ");
}

function parseIntText(t) {
  if (typeof t !== "string") return null;
  const s = t.trim().toLowerCase().replace(/[._ ]/g, "");
  if (s.startsWith("0b")) return parseInt(s.slice(2), 2);
  if (s.startsWith("0x")) return parseInt(s.slice(2), 16);
  return /^-?\d+$/.test(s) ? parseInt(s, 10) : null;
}

const full = (idn) => (idn.split(".").length === 3 ? idn : idn + ".0.0");

// --- reading for a page -----------------------------------------------------------------------------------

async function readIdns(drive, sub, idns) {
  const out = {};
  const list = [...new Set(idns.map(full))];
  for (let i = 0; i < list.length; i += 40) {
    const part = list.slice(i, i + 40);
    const ps = await api("GET", axisUrl(drive, sub) + "/params?idns=" + encodeURIComponent(part.join(",")));
    for (const p of ps) out[p.idn] = p;
  }
  return out;
}

// The page's listeners per IDN; a page registers them here so live updates and writes find them.
const P = { fields: {}, live: [], gen: 0, key: "" };

function resetPage() {
  P.fields = {};
  P.live = [];
  P.gen += 1;
}

function fieldValue(p) {
  if (!p) return "…";
  if (p.error) return "–";
  return String(p.value ?? "");
}

function showValue(idn, p) {
  for (const f of P.fields[idn] || []) f(p);
}

async function fillPage(idns) {
  const gen = P.gen;
  const { drive, sub } = S.sel;
  try {
    const ps = await readIdns(drive, sub, idns);
    if (gen !== P.gen) return;
    for (const [idn, p] of Object.entries(ps)) showValue(idn, p);
  } catch (e) {
    if (gen === P.gen) banner("Reading: " + e.message);
  }
}

// live values of the page shown (only those marked live: a handful, not whole folders)
async function pageLive() {
  if ($("page-view").hidden || !P.live.length || !S.sel) return;
  const gen = P.gen;
  const ps = await readIdns(S.sel.drive, S.sel.sub, P.live);
  if (gen !== P.gen) return;
  for (const [idn, p] of Object.entries(ps)) if (!p.error) showValue(idn, p);
}

function openLink(link) {
  if (link.startsWith("dialog:")) return openDialog(link.slice(7));
  if (link.startsWith("folder:")) {
    const title = link.slice(7);
    const f = S.catalog.folders.find((x) => x.title === title);
    if (!f) return;
    const have = new Set(S.axisIdns[key(S.sel.drive, S.sel.sub)] || []);
    const idns = [...new Set(f.children.flatMap((c) => c.idns))].filter((i) => !have.size || have.has(i));
    openView(null, { kind: "folder", title, idns });
  }
}

function pageHead(title, hint) {
  $("page-title").textContent = title;
  $("page-hint").textContent = hint || "";
  $("page-hint").hidden = !hint;
}

// --- dialogs (pages.js, de.js) ------------------------------------------------------------------------------

function openDialog(id) {
  if (id === "scaling") return openScaling();
  if (id === "limits") return openLimits();
  if (id === "mastercomm") return openMasterComm();
  if (id === "diagnostics") return openDiagnostics();
  if (id === "measuring") return openMeasuring();
  if (id === "loops") return openLoops();
  if (id === "power") return openPower();
  if (id === "commissioning") return openCommissioning();
  if (id === "backup") return openBackup();
  if (id === "compare") return openCompare();
  if (id === "setup") return openSetup();
  if (id === "safety") return openSafety();
  if (id === "autotune") return openAutotune();
  return openOverview();
}

// --- drives table (DRIVE Connect style) -------------------------------------------------------------------

const expanded = new Set();

function openDrives() {
  resetPage();
  showPanel("drives-view");
  markPage("drives");
  renderDrives();
}

function renderDrives() {
  const body = $("drives-body");
  const q = ($("drives-filter").value || "").trim().toLowerCase();
  body.replaceChildren();
  let shown = 0;
  for (const drv of S.drives) {
    for (const ax of drv.axes || []) {
      const k = key(drv.id, ax.id);
      const st = S.status[k];
      const text = [drv.id, drv.deviceType, ax.name, ax.hardware, ax.firmware, ax.ip, drv.interface,
        st && st.diagnosis.number, st && st.diagnosis.text].join(" ").toLowerCase();
      if (q && !text.includes(q)) continue;
      shown += 1;
      const tr = el("tr", "drow");
      const tw = el("button", "twist", expanded.has(k) ? "▼" : "▶");
      tw.title = expanded.has(k) ? "Hide the type plate" : "Show the type plate";
      tw.onclick = () => { expanded.has(k) ? expanded.delete(k) : expanded.add(k); renderDrives(); };
      const td0 = el("td");
      td0.appendChild(tw);
      const type = el("button", "linkbtn", ax.hardware || drv.deviceType || drv.id);
      type.title = "Open the device overview of this drive";
      type.onclick = () => selectByKey(drv.id, ax.id, "device");
      const tdType = el("td");
      tdType.appendChild(type);
      const name = el("button", "linkbtn", `${ax.name} · ${drv.id}`);
      name.title = "Open the axis overview";
      name.onclick = () => selectByKey(drv.id, ax.id, "axis");
      const tdName = el("td");
      tdName.appendChild(name);
      const tdDiag = el("td");
      const diag = el("span", "dcell");
      if (st && st.online) {
        diag.classList.add("k-" + (st.error ? "error" : st.diagnosis.kind || "status"));
        diag.append(el("b", "", st.diagnosis.number || ""), " " + (st.diagnosis.text || ""));
      } else {
        diag.textContent = st ? "not readable" : "…";
      }
      diag.title = "Current diagnosis (S-0-0095)";
      tdDiag.appendChild(diag);
      const tdIf = el("td", "num", drv.interface || "-");
      tdIf.title = "Interface DRIVE Connect reaches the drive on";
      const tdSt = el("td");
      const badge = el("span", "state small s-" + (st ? st.state : "") + (st && st.error ? " err" : ""), st ? st.state : "--");
      badge.title = "Axis state (P-0-0115)" + (st ? ": " + st.stateText : "");
      const mode = el("span", "mode-chip", st ? st.mode || "?" : "");
      mode.title = "Drive mode (S-0-0424)";
      tdSt.append(badge, " ", mode);
      const tdAct = el("td", "acts");
      const clr = el("button", "icon-btn danger-outline");
      clr.appendChild(svg("M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 2a8 8 0 0 1 6.32 12.9L7.1 5.68A7.96 7.96 0 0 1 12 4zm0 16a8 8 0 0 1-6.32-12.9L16.9 18.32A7.96 7.96 0 0 1 12 20z"));
      clr.title = "Clear error (C0500) on this axis";
      clr.disabled = !(st && st.error);
      clr.onclick = async () => {
        clr.disabled = true;
        try {
          const r = await api("POST", axisUrl(drv.id, ax.id) + "/clear-error");
          banner(`Clear error ${r.result}: ${r.diagnosis.number} ${r.diagnosis.text}`.trim(), r.result === "done");
        } catch (e) {
          banner("Clear error: " + e.message);
        }
        pollTable();
      };
      const open = el("button", "icon-btn");
      open.appendChild(svg("M10 6 8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z"));
      open.title = "Open the axis overview";
      open.onclick = () => selectByKey(drv.id, ax.id, "axis");
      tdAct.append(clr, open);
      tr.append(td0, tdType, tdName, tdDiag, tdIf, tdSt, tdAct);
      body.appendChild(tr);
      if (expanded.has(k)) body.appendChild(plateRow(drv, ax));
    }
  }
  if (!shown) {
    const tr = el("tr");
    const td = el("td", "hint", S.drives.length ? "No axis matches the filter." :
      "DRIVE Connect lists no drives. The EtherCAT master and the drives must be in PreOP or higher, and EoE must be on.");
    td.colSpan = 7;
    tr.appendChild(td);
    body.appendChild(tr);
  }
}

const plateCache = {};

function plateRow(drv, ax) {
  const k = key(drv.id, ax.id);
  const tr = el("tr", "plate");
  const td = el("td");
  td.colSpan = 7;
  const grid = el("dl", "grid");
  const put = (label, value, title) => {
    const dt = el("dt", "", label);
    const dd = el("dd", "", value);
    dd.title = title || label;
    grid.append(dt, dd);
  };
  const st = S.status[k];
  put("Diagnosis", st ? `${st.diagnosis.number} ${st.diagnosis.text}`.trim() : "…");
  put("Firmware", ax.firmware || "-", "From DRIVE Connect");
  put("Hardware", ax.hardware || "-", "From DRIVE Connect");
  put("EoE IP / EtherCAT address", `${ax.ip || "-"} / ${ax.ethercat || "-"}`, "From DRIVE Connect");
  const plate = plateCache[k];
  for (const [idn, label] of TYPE_PLATE.slice(0, 5)) {
    const p = plate && plate[full(idn)];
    put(label, p ? fieldValue(p) : "…", "Parameter " + idn);
  }
  if (!plate) {
    readIdns(drv.id, ax.id, TYPE_PLATE.map((x) => x[0])).then((ps) => { plateCache[k] = ps; renderDrives(); })
      .catch((e) => banner("Type plate: " + e.message));
  }
  td.appendChild(grid);
  tr.appendChild(td);
  return tr;
}

async function pollTable() {
  if ($("drives-view").hidden) return;
  for (const drv of S.drives) {
    for (const ax of drv.axes || []) {
      try {
        S.status[key(drv.id, ax.id)] = await api("GET", axisUrl(drv.id, ax.id) + "/status");
      } catch (e) { /* shown as not readable */ }
    }
  }
  if (!$("drives-view").hidden && !document.activeElement?.closest?.("#drives-view .twist")) renderDrives();
}

// --- helpers used by app.js ---------------------------------------------------------------------------------

function currentDrive() {
  return S.sel && S.drives.find((x) => x.id === S.sel.drive);
}

function currentAxis() {
  const d = currentDrive();
  return d && (d.axes || []).find((a) => a.id === S.sel.sub);
}
