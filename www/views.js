// SPDX-License-Identifier: MIT
// Drive Engineering, stage 2: the pages that show a few chosen parameters instead of long lists
//   - Drives: one row per axis like DRIVE Connect's Drive Overview (type, axis, diagnosis, interface, state),
//     a row expands to the type plate
//   - Axis overview: Device tab (drive drawing with its connectors) and Axis tab (live actual values, limits)
//   - Dialogs: Scaling, Limits
// Parameters and names as read from the XCS2-W0007 (AXS-V-0610) on the X3, 2026-11-06.
// Uses api(), banner(), $(), el(), svg() and the state S from app.js (loaded after this file's functions are used).

"use strict";

// --- what each page shows ------------------------------------------------------------------------------

const TYPE_PLATE = [
  ["S-0-1300.0.4", "Device"], ["S-0-1300.0.11", "Order number"], ["S-0-1300.0.12", "Serial number"],
  ["S-0-0030", "Firmware"], ["S-0-0141", "Motor"], ["P-0-0190", "Operating hours"],
];

// Device tab: the connectors of a ctrlX DRIVE as DRIVE Engineering shows them (manual Fig. 125, XCS),
// each with the values behind it and the page it opens.
const CONNECTORS = [
  { id: "XD01", title: "Mains connection", side: "left", y: 330, idns: [["S-0-1707.0.1", "DC bus (supply)"]], open: "folder:Power supply" },
  { id: "XD02", title: "DC bus connection", side: "left", y: 70, idns: [["S-0-0380", "DC bus voltage"]], open: "folder:Power supply" },
  { id: "XD03", title: "Motor", side: "left", y: 270, idns: [["S-0-0141", "Type"], ["S-0-0111", "Rated current"], ["S-0-0383", "Temperature"]], open: "folder:Motor, drive mechanics, measuring systems" },
  { id: "XG20", title: "Motor encoder", side: "right", y: 290, idns: [["S-0-0051", "Position"], ["S-0-0040", "Velocity"]], open: "folder:Motor, drive mechanics, measuring systems" },
  { id: "XF21/22", title: "Master communication", side: "right", y: 190, idns: [], props: true, open: "folder:Master communication" },
  { id: "XG31", title: "Local I/Os", side: "right", y: 110, idns: [], open: "folder:Local I/Os" },
];

const AXIS_TAB = [
  { title: "Actual values", live: true, rows: [["S-0-0051", "Position"], ["S-0-0040", "Velocity"], ["S-0-0084", "Torque/force"],
    ["P-0-0440", "Output current"], ["S-0-0380", "DC bus voltage"], ["S-0-0383", "Motor temperature"], ["S-0-0384", "Heat sink temperature"]] },
  { title: "Operation", rows: [["S-0-0032", "Primary operation mode"], ["S-0-0142", "Application type"], ["S-0-0403", "Position feedback status"]] },
  { title: "Limits", link: "dialog:limits", rows: [["S-0-0091", "Max. velocity"], ["S-0-0092", "Torque/force limit, bipolar"],
    ["S-0-0049", "Travel range, positive"], ["S-0-0050", "Travel range, negative"]] },
  { title: "Scaling", link: "dialog:scaling", rows: [["S-0-0076", "Position scaling"], ["S-0-0044", "Velocity scaling"], ["S-0-0123", "Feed constant"]] },
];

const DIALOGS = {
  scaling: {
    title: "Scaling (unit values)",
    hint: "How the drive shows and takes positions, velocities, accelerations and torques. The type parameters are bit fields; the line under each tells what they mean.",
    sections: [
      { title: "Position", rows: ["S-0-0076", "S-0-0077", "S-0-0078", "S-0-0079", "S-0-0103", "S-0-0278"] },
      { title: "Velocity", rows: ["S-0-0044", "S-0-0045", "S-0-0046"] },
      { title: "Acceleration", rows: ["S-0-0160", "S-0-0161"] },
      { title: "Torque/force", rows: ["S-0-0086", "S-0-0093", "S-0-0094"] },
      { title: "Mechanics and polarity", rows: ["S-0-0121", "S-0-0122", "S-0-0123", "S-0-0055", "S-0-0043", "S-0-0085"] },
    ],
  },
  limits: {
    title: "Limits",
    hint: "Limit values of the axis. Blue values are what the drive applies right now (read-only, updated live); grey fields are write-protected in the current mode.",
    sections: [
      { title: "Travel range", rows: ["S-0-0049", "S-0-0050", "S-0-0278"] },
      { title: "Velocity", rows: ["S-0-0091", "S-0-0113"] },
      { title: "Acceleration", rows: ["S-0-0138"] },
      { title: "Torque/force", rows: ["S-0-0092", "S-0-0082", "S-0-0083", "P-0-0109"], live: ["P-0-0442", "P-0-0443", "P-0-0444"] },
      { title: "Current", rows: ["S-0-0111", "S-0-0109", "S-0-0110"] },
      { title: "Monitoring windows", rows: ["S-0-0159", "S-0-0057", "S-0-0124", "S-0-0201", "S-0-0204"] },
    ],
  },
};

// --- bit fields (Sercos scaling types) ------------------------------------------------------------------

const DECODE = {
  "S-0-0076.0.0": (w) => scaling(w, "position"),
  "S-0-0044.0.0": (w) => scaling(w, "velocity"),
  "S-0-0160.0.0": (w) => scaling(w, "acceleration"),
  "S-0-0086.0.0": (w) => {
    const m = w & 7;
    const kind = { 0: "percentage", 1: "linear (force)", 2: "rotational (torque)" }[m] || "reserved";
    if (m === 0) return "Percentage scaling (% of the motor's rated torque/force)";
    return `${kind}, ${w & 8 ? "parameter scaling" : "preferred scaling"}, ${w & 16 ? "lbf / in·lbf" : "N / Nm"}, ` +
      `${w & 64 ? "at the load" : "at the motor shaft"}`;
  },
  "S-0-0055.0.0": (w) => polarity(w), "S-0-0043.0.0": (w) => polarity(w), "S-0-0085.0.0": (w) => polarity(w),
};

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

function polarity(w) {
  return w ? "Inverted (bit pattern " + w.toString(2) + ")" : "Not inverted";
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

// One shown value: { el, label } per IDN; a page registers its fields here so live updates and writes find them.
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

// A label/value/unit row; editable when the parameter can be written (Enter writes, Esc undoes).
function fieldRow(idn, label, opts = {}) {
  idn = full(idn);
  const row = el("div", "field");
  const lab = el("span", "f-label", label || S.catalog.names[idn] || idn);
  const val = el("span", "f-value");
  const unit = el("span", "f-unit");
  const id = el("span", "f-idn", idn.replace(/\.0\.0$/, ""));
  id.title = "Parameter " + idn;
  const dec = el("div", "f-decode");
  dec.hidden = true;
  row.append(lab, val, unit, id, dec);
  const render = (p) => {
    if (!p) return;
    if (!label) lab.textContent = p.name || lab.textContent;
    lab.title = `${p.name || ""} (${idn})`;
    unit.textContent = p.unit || "";
    unit.title = "Unit";
    if (p.error) {
      val.replaceChildren(el("span", "f-err", "not readable"));
      val.title = p.error;
    } else {
      const attr = p.attribute || {};
      const input = val.querySelector("input");
      if (input && (input === document.activeElement || input.classList.contains("dirty"))) return;
      if (!opts.readonly && !attr.readonly && !attr.command && !p.list) {
        const inp = el("input", "value");
        inp.value = String(p.value ?? "");
        inp.dataset.orig = inp.value;
        inp.title = `Edit and press Enter to write ${idn} to the drive (Esc: undo). ${lockTitle(attr)}`;
        if (protectedNow(attr)) inp.classList.add("locked");
        inp.oninput = () => inp.classList.toggle("dirty", inp.value !== inp.dataset.orig);
        inp.onkeydown = async (ev) => {
          if (ev.key === "Escape") { inp.value = inp.dataset.orig; inp.classList.remove("dirty", "bad"); }
          if (ev.key !== "Enter") return;
          inp.disabled = true;
          try {
            const np = await api("PUT", axisUrl(S.sel.drive, S.sel.sub) + "/params/" + encodeURIComponent(idn), { value: inp.value });
            if (np.error) throw new Error(np.error);
            inp.classList.remove("dirty", "bad");
            inp.blur();
            showValue(idn, np);
            banner(`${idn} written: ${np.value}${np.unit ? " " + np.unit : ""}`, true);
          } catch (e) {
            inp.classList.add("bad");
            inp.title = "Not written: " + e.message;
            banner(`${idn} not written: ${e.message}`);
          } finally {
            inp.disabled = false;
          }
        };
        val.replaceChildren(inp);
      } else {
        const span = el("span", opts.live ? "f-ro live" : "f-ro", fieldValue(p));
        span.title = opts.live ? "Value the drive applies now (updated live)" : "Read-only";
        val.replaceChildren(span);
      }
    }
    const decode = DECODE[idn];
    const w = decode && !p.error ? parseIntText(p.value) : null;
    dec.hidden = w === null;
    if (w !== null) {
      dec.textContent = decode(w);
      dec.title = "Meaning of the bits (Sercos definition)";
    }
  };
  (P.fields[idn] = P.fields[idn] || []).push(render);
  if (opts.live) P.live.push(idn);
  return row;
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

function section(title, link) {
  const sec = el("section", "pcard");
  const h = el("h3", "", title);
  if (link) {
    const a = el("button", "linkbtn", "Open ›");
    a.title = `Open ${link.startsWith("dialog:") ? DIALOGS[link.slice(7)].title : link.slice(7)}`;
    a.onclick = () => openLink(link);
    h.appendChild(a);
  }
  sec.appendChild(h);
  return sec;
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

// --- axis overview ---------------------------------------------------------------------------------------

let overviewTab = "device";

function openOverview(tab) {
  if (!S.sel) return;
  overviewTab = tab || overviewTab;
  resetPage();
  showPanel("page-view");
  markPage("overview");
  pageHead("Overview – " + S.sel.label);
  const body = $("page-body");
  body.replaceChildren();
  const tabs = el("div", "tabs");
  for (const [id, label, hint] of [["device", "Device", "The drive with its connectors and type plate"],
    ["axis", "Axis", "Actual values, operation and limits of the axis"]]) {
    const b = el("button", "tab" + (overviewTab === id ? " on" : ""), label);
    b.title = hint;
    b.onclick = () => openOverview(id);
    tabs.appendChild(b);
  }
  body.appendChild(tabs);
  const idns = [];
  if (overviewTab === "device") {
    body.appendChild(deviceTab(idns));
  } else {
    const grid = el("div", "pgrid");
    for (const s of AXIS_TAB) {
      const sec = section(s.title, s.link);
      for (const [idn, label] of s.rows) {
        sec.appendChild(fieldRow(idn, label, { live: s.live, readonly: s.live }));
        idns.push(idn);
      }
      grid.appendChild(sec);
    }
    body.appendChild(grid);
  }
  fillPage(idns);
}

function deviceTab(idns) {
  const ax = currentAxis();
  const wrap = el("div", "device");
  // the drive drawing (own simple outline, not Rexroth artwork) with connector labels left and right
  const ns = "http://www.w3.org/2000/svg";
  const draw = document.createElementNS(ns, "svg");
  draw.setAttribute("viewBox", "0 0 220 420");
  draw.setAttribute("class", "drive-svg");
  draw.setAttribute("aria-label", "Drive outline with connectors");
  const add = (tag, attrs, text) => {
    const e = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    if (text) e.textContent = text;
    draw.appendChild(e);
    return e;
  };
  add("rect", { x: 40, y: 20, width: 140, height: 380, class: "body" });
  add("rect", { x: 120, y: 40, width: 50, height: 340, class: "front" });
  add("rect", { x: 128, y: 52, width: 34, height: 20, class: "panel" });
  add("text", { x: 145, y: 66, class: "panel-text", "text-anchor": "middle" }, S.status[key(S.sel.drive, S.sel.sub)]?.state || "--");
  add("text", { x: 80, y: 44, class: "type", "text-anchor": "middle" }, (ax && ax.hardware) || "ctrlX DRIVE");
  for (const c of CONNECTORS) {
    const x = c.side === "left" ? 40 : 180;
    add("rect", { x: c.side === "left" ? 40 : 162, y: c.y - 8, width: 18, height: 16, class: "conn" });
    add("text", { x: c.side === "left" ? 64 : 156, y: c.y + 4, class: "conn-label", "text-anchor": c.side === "left" ? "start" : "end" }, c.id);
    add("line", { x1: x, y1: c.y, x2: c.side === "left" ? 0 : 220, y2: c.y, class: "lead" });
  }
  const left = el("div", "callouts");
  const right = el("div", "callouts");
  for (const c of CONNECTORS) {
    const box = el("div", "callout");
    box.style.order = String(c.y);
    const head = el("button", "linkbtn callout-title", `${c.id}  ${c.title}`);
    head.title = `${c.title} (${c.id}): open its parameters`;
    head.onclick = () => openLink(c.open);
    box.appendChild(head);
    for (const [idn, label] of c.idns) {
      const live = ["S-0-0380", "S-0-1707.0.1", "S-0-0383", "S-0-0051", "S-0-0040"].includes(idn);
      box.appendChild(fieldRow(idn, label, { live, readonly: true }));
      idns.push(idn);
    }
    if (c.props && ax) {
      for (const [label, value] of [["Protocol", "EtherCAT, " + (currentDrive()?.commProtocol || "")],
        ["Interface", currentDrive()?.interface || "-"], ["EoE IP", ax.ip || "-"], ["EtherCAT address", ax.ethercat || "-"]]) {
        const r = el("div", "field");
        const l = el("span", "f-label", label);
        const v = el("span", "f-ro", value);
        v.title = label + " (from DRIVE Connect)";
        r.append(l, v);
        box.appendChild(r);
      }
    }
    (c.side === "left" ? left : right).appendChild(box);
  }
  const plate = section("Type plate");
  for (const [idn, label] of TYPE_PLATE) {
    plate.appendChild(fieldRow(idn, label, { readonly: true }));
    idns.push(idn);
  }
  const heat = section("Device");
  heat.appendChild(fieldRow("S-0-0384", "Heat sink temperature", { live: true, readonly: true }));
  idns.push("S-0-0384");
  const side = el("div", "device-side");
  side.append(plate, heat);
  wrap.append(left, draw, right, side);
  return wrap;
}

// --- dialogs ---------------------------------------------------------------------------------------------

function openDialog(id) {
  if (id === "scaling") return openScaling();          // DRIVE Engineering layout (de.js)
  const dlg = DIALOGS[id];
  if (!dlg || !S.sel) return;
  resetPage();
  showPanel("page-view");
  markPage(id);
  pageHead(dlg.title + " – " + S.sel.label, dlg.hint);
  const body = $("page-body");
  body.replaceChildren();
  const grid = el("div", "pgrid");
  const idns = [];
  for (const s of dlg.sections) {
    const sec = section(s.title);
    for (const idn of s.rows) {
      sec.appendChild(fieldRow(idn));
      idns.push(idn);
    }
    for (const idn of s.live || []) {
      sec.appendChild(fieldRow(idn, null, { live: true, readonly: true }));
      idns.push(idn);
    }
    grid.appendChild(sec);
  }
  body.appendChild(grid);
  const all = el("button", "linkbtn", "Show these parameters as a list ›");
  all.title = "The same parameters in the parameter table (all columns, min/max)";
  all.onclick = () => openView(null, { kind: "folder", title: dlg.title, idns: idns.map(full) });
  body.appendChild(all);
  fillPage(idns);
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
