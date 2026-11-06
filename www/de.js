// SPDX-License-Identifier: MIT
// Drive Engineering: dialogs in the layout of ctrlX DRIVE Engineering (framed groups, radio buttons and check boxes
// bound to parameter bits, compact value boxes with units), drawn in ctrlX OS colours.
//
// Scaling dialog = DRIVE Engineering's "Axis mechanics / scaling" (functions manual R911425358, Fig. 326 and 327).
// Every bit from the parameter reference R911425449 Edition 02 (ctrlX DRIVE AXS-V-06RS), e.g.
//   S-0-0076 position scaling: bits 2-0 type (001 linear, 010 rotary, 000 incremental), 3 preferred/parameter,
//            4 unit (linear m/in), 6 data reference (motor shaft/load), 7 absolute/modulo
//   S-0-0044 velocity: 2-0 type, 3, 4 unit (linear mm/in, rotary rev/deg), 5 time (min/s), 6 reference
//   S-0-0160 acceleration: 2-0 (001 linear, 010 rotary, 011 ramp time), 3, 4 (m/in, rad), 6 reference
//   S-0-0086 torque/force: 2-0 (000 percent, 001 force, 010 torque), 3, 4 (N|Nm / lbf|inlbf), 6 reference
//   S-0-0208 temperature: bit 0 (°C/°F)
//   S-0-0055 / S-0-0043 / S-0-0085 polarity: only bit 0 counts (bits 1-3 copy it); S-0-0055 bit 4 = position limits active
//   S-0-0121 / S-0-0122 load gear (motor / output revolutions), S-0-0123 feed constant
// Uses P, showValue, parseIntText, full, fieldValue from views.js and api, banner, el, protectedNow, S from app.js.

"use strict";

const DE = { vals: {}, controls: [] };          // the dialog's last read values and its controls (each has update())

function deReset() {
  DE.vals = {};
  DE.controls = [];
}

function deWord(idn) {
  const p = DE.vals[full(idn)];
  return p && !p.error ? parseIntText(p.value) : null;
}

function deLocked(idns) {
  return idns.some((i) => {
    const p = DE.vals[full(i)];
    return !p || p.error || (p.attribute && (p.attribute.readonly || protectedNow(p.attribute)));
  });
}

function deLockTitle(idns) {
  const mode = (S.status[key(S.sel.drive, S.sel.sub)] || {}).mode || "?";
  return deLocked(idns) ? `Write-protected in the drive's current mode (${mode}); scaling is set in configuration mode (CM)` : "";
}

// a number in the parameter's own display form ("0b0000.0000.0000.0010" stays binary with dots)
function formatLike(current, n) {
  const cur = (current || "").trim();
  if (cur.toLowerCase().startsWith("0b")) {
    const groups = cur.slice(2).split(".").map((g) => g.length);
    const total = groups.reduce((a, b) => a + b, 0);
    const bits = n.toString(2).padStart(total, "0");
    if (cur.includes(".") && bits.length === total) {
      const out = [];
      let i = 0;
      for (const g of groups) { out.push(bits.slice(i, i + g)); i += g; }
      return "0b" + out.join(".");
    }
    return "0b" + bits;
  }
  if (cur.toLowerCase().startsWith("0x")) return "0x" + n.toString(16).toUpperCase().padStart(cur.length - 2, "0");
  return String(n);
}

async function dePut(idn, text) {
  const np = await api("PUT", axisUrl(S.sel.drive, S.sel.sub) + "/params/" + encodeURIComponent(full(idn)), { value: text });
  if (np.error) throw new Error(np.error);
  showValue(full(idn), np);
  return np;
}

// set the bits in mask to bits in each of idns (one write per parameter that changes)
async function deWriteBits(idns, mask, bits) {
  const done = [];
  try {
    for (const idn of idns) {
      const cur = deWord(idn);
      if (cur === null) continue;
      const nw = (cur & ~mask) | (bits & mask);
      if (nw === cur) continue;
      await dePut(idn, formatLike(DE.vals[full(idn)].value, nw));
      done.push(idn);
    }
    if (done.length) banner("Written: " + done.join(", "), true);
  } catch (e) {
    banner("Not written: " + e.message);
  }
  deUpdate();
}

function deUpdate() {
  for (const c of DE.controls) c.update();
}

function deListen(idns) {
  for (const idn of idns.map(full)) {
    (P.fields[idn] = P.fields[idn] || []).push((p) => {
      DE.vals[idn] = p;
      deUpdate();
    });
  }
}

// --- controls -------------------------------------------------------------------------------------------

function gb(title, ...children) {
  const f = el("fieldset", "gb");
  f.appendChild(el("legend", "", title));
  for (const c of children) if (c) f.appendChild(c);
  return f;
}

let radioSeq = 0;

// radio buttons for the bits in mask of one or several parameters; "not uniform" when they differ
function deRadios({ idns, mask, options, notUniform, when, hint }) {
  const box = el("div", "de-radios");
  const name = "r" + (radioSeq += 1);
  const inputs = options.map((o) => {
    const lab = el("label", "de-radio");
    const inp = el("input");
    inp.type = "radio";
    inp.name = name;
    inp.onchange = () => { if (inp.checked) deWriteBits(idns, mask, o.bits); };
    lab.append(inp, " " + o.label);
    lab.title = `${o.label}: ${idns.map((i) => i).join(", ")} ${o.hint || ""}`.trim();
    box.appendChild(lab);
    return inp;
  });
  let nu = null;
  if (notUniform) {
    const lab = el("label", "de-radio muted");
    nu = el("input");
    nu.type = "radio";
    nu.name = name;
    nu.disabled = true;
    lab.append(nu, " " + notUniform);
    lab.title = "The parameters " + idns.join(", ") + " are set differently";
    box.appendChild(lab);
  }
  DE.controls.push({ update() {
    const words = idns.map(deWord);
    const known = words.filter((w) => w !== null);
    const vals = [...new Set(known.map((w) => w & mask))];
    const locked = deLocked(idns) || (when && !when());
    options.forEach((o, i) => {
      inputs[i].checked = vals.length === 1 && vals[0] === (o.bits & mask);
      inputs[i].disabled = locked || (o.when && !o.when());
      inputs[i].parentElement.title = (deLockTitle(idns) || `Sets ${idns.join(", ")}`) + (hint ? "\n" + hint : "");
    });
    if (nu) nu.checked = vals.length > 1;
  } });
  return box;
}

function deCheck({ idns, bit, label, hint }) {
  const lab = el("label", "de-radio");
  const inp = el("input");
  inp.type = "checkbox";
  inp.onchange = () => deWriteBits(idns, bit, inp.checked ? bit : 0);
  lab.append(inp, " " + label);
  DE.controls.push({ update() {
    const words = idns.map(deWord).filter((w) => w !== null);
    const vals = [...new Set(words.map((w) => w & bit))];
    inp.checked = vals.length === 1 && vals[0] === bit;
    inp.indeterminate = vals.length > 1;
    inp.disabled = deLocked(idns);
    lab.title = (deLockTitle(idns) || `Sets bit ${Math.log2(bit)} of ${idns.join(", ")}`) + (hint ? "\n" + hint : "");
  } });
  return lab;
}

// label, value box, unit (Enter writes); readonly or enabled() decide whether it can be edited
function deValue({ idn, label, unit, readonly, enabled, prefix, hint }) {
  idn = full(idn);
  const row = el("div", "de-row");
  const lab = el("span", "de-label", label);
  const box = el("input", "de-box");
  const u = el("span", "de-unit");
  if (prefix) row.append(lab, el("span", "de-pm", prefix), box, u);
  else row.append(lab, box, u);
  box.onkeydown = async (ev) => {
    if (ev.key === "Escape") { box.value = box.dataset.orig || ""; box.classList.remove("dirty", "bad"); }
    if (ev.key !== "Enter") return;
    box.disabled = true;
    try {
      const np = await dePut(idn, box.value);
      box.classList.remove("dirty", "bad");
      banner(`${idn} written: ${np.value}${np.unit ? " " + np.unit : ""}`, true);
    } catch (e) {
      box.classList.add("bad");
      banner(`${idn} not written: ${e.message}`);
    } finally {
      box.disabled = false;
      deUpdate();
    }
  };
  box.oninput = () => box.classList.toggle("dirty", box.value !== box.dataset.orig);
  DE.controls.push({ update() {
    const p = DE.vals[idn];
    u.textContent = unit !== undefined ? (typeof unit === "function" ? unit() : unit) : (p && p.unit) || "";
    if (!p) return;
    if (box !== document.activeElement && !box.classList.contains("dirty")) {
      box.value = fieldValue(p);
      box.dataset.orig = box.value;
    }
    const ro = readonly || (enabled && !enabled()) || deLocked([idn]);
    box.readOnly = ro;
    box.classList.toggle("ro", ro);
    box.title = `${p.name || idn} (${idn})` + (ro ? (readonly ? " – read-only" : enabled && !enabled() ? " – " + (hint || "not used with this setting") : " – " + deLockTitle([idn])) : " – Enter writes it to the drive");
  } });
  lab.title = idn;
  return row;
}

function deSelect({ idns, mask, options, label, hint }) {
  const row = el("div", "de-row");
  const lab = el("span", "de-label", label || "Unit");
  const sel = el("select", "de-select");
  row.append(lab, sel);
  sel.onchange = () => {
    const o = options().find((x) => String(x.bits) === sel.value);
    if (o) deWriteBits(idns, mask, o.bits);
  };
  DE.controls.push({ update() {
    const opts = options();
    const w = deWord(idns[0]);
    const cur = w === null ? null : w & mask;
    sel.replaceChildren(...opts.map((o) => {
      const op = el("option", "", o.label);
      op.value = String(o.bits);
      return op;
    }));
    if (cur !== null) sel.value = String(cur);
    sel.disabled = deLocked(idns) || opts.length < 2;
    sel.title = deLockTitle(idns) || hint || `Sets ${idns.join(", ")}`;
  } });
  return row;
}

// resolution = factor x 10^exponent
function deResolution(factorIdn, expIdn, unit) {
  const row = el("div", "de-row");
  const box = el("span", "de-box ro de-out");
  const u = el("span", "de-unit");
  row.append(el("span", "de-label", "Resolution"), box, u);
  row.title = `Smallest step: ${factorIdn} × 10^${expIdn}`;
  DE.controls.push({ update() {
    const f = parseFloat((DE.vals[full(factorIdn)] || {}).value);
    const e = parseInt((DE.vals[full(expIdn)] || {}).value, 10);
    box.textContent = Number.isFinite(f) && Number.isFinite(e) ? String(+(f * Math.pow(10, e)).toPrecision(6)) : "–";
    u.textContent = typeof unit === "function" ? unit() : unit || "";
  } });
  return row;
}

// --- scaling dialog --------------------------------------------------------------------------------------

const SC = {
  pos: "S-0-0076", vel: "S-0-0044", acc: "S-0-0160", trq: "S-0-0086", temp: "S-0-0208",
  pol: ["S-0-0055", "S-0-0043", "S-0-0085"],
};
const SCALING_IDNS = ["S-0-0076", "S-0-0077", "S-0-0078", "S-0-0079", "S-0-0103", "S-0-0278", "S-0-0044", "S-0-0045",
  "S-0-0046", "S-0-0160", "S-0-0161", "S-0-0162", "S-0-0086", "S-0-0093", "S-0-0094", "S-0-0208", "S-0-0055",
  "S-0-0043", "S-0-0085", "S-0-0121", "S-0-0122", "S-0-0123"];

const typeOf = (idn) => { const w = deWord(idn); return w === null ? null : w & 7; };
const isLinear = () => typeOf(SC.pos) === 1;
const isRotary = () => typeOf(SC.pos) === 2;
const bitOf = (idn, b) => { const w = deWord(idn); return w !== null && (w & b) === b; };

let scalingTab = "mechanics";

function openScaling(tab) {
  if (!S.sel) return;
  scalingTab = tab || scalingTab;
  resetPage();
  deReset();
  showPanel("page-view");
  markPage("scaling");
  pageHead("Axis mechanics / scaling – " + S.sel.label);
  const body = $("page-body");
  body.replaceChildren();
  const tabs = el("div", "tabs");
  for (const [id, label, hint] of [["mechanics", "Axis mechanics & scaling", "Scaling type, negation, data reference, travel range, gear"],
    ["extended", "Scaling extended", "Position, velocity, acceleration, torque/force and temperature scaling in detail"]]) {
    const b = el("button", "tab" + (scalingTab === id ? " on" : ""), label);
    b.title = hint;
    b.onclick = () => openScaling(id);
    tabs.appendChild(b);
  }
  body.appendChild(tabs);
  const note = el("p", "de-note");
  note.title = "Functions manual R911425358, 15.3.1";
  DE.controls.push({ update() {
    const mode = (S.status[key(S.sel.drive, S.sel.sub)] || {}).mode;
    note.hidden = mode === "CM";
    note.textContent = `The basic scaling settings can only be changed in configuration mode (CM). The drive is in ${mode || "?"}: the settings are shown but locked.`;
  } });
  body.appendChild(note);
  const dlg = el("div", "de-dialog");
  dlg.appendChild(scalingTab === "mechanics" ? mechanicsTab() : extendedTab());
  body.appendChild(dlg);
  const all = el("button", "linkbtn", "Show these parameters as a list ›");
  all.title = "The same parameters in the parameter table (all columns, min/max)";
  all.onclick = () => openView(null, { kind: "folder", title: "Axis mechanics / scaling", idns: SCALING_IDNS.map(full) });
  body.appendChild(all);
  deListen(SCALING_IDNS);
  deUpdate();
  fillPage(SCALING_IDNS);
}

function mechanicsTab() {
  const wrap = el("div");
  const top = el("div", "de-cols");
  const linUnit = deSelect({
    idns: [SC.pos, SC.vel, SC.acc], mask: 16, label: "Unit",
    options: () => (isLinear() ? [{ label: "mm", bits: 0 }, { label: "inch", bits: 16 }] : [{ label: isRotary() ? "deg" : "–", bits: deWord(SC.pos) & 16 }]),
    hint: "Unit for linear scaling (bit 4 of S-0-0076, S-0-0044, S-0-0160)",
  });
  top.append(
    gb("Scaling type",
      deRadios({ idns: [SC.pos, SC.vel, SC.acc], mask: 7, notUniform: "Scaling not uniform",
        options: [{ label: "Rotary", bits: 2 }, { label: "Linear", bits: 1 }],
        hint: "Bits 2-0 of S-0-0076 (position), S-0-0044 (velocity), S-0-0160 (acceleration)" }),
      linUnit),
    gb("Negation",
      deRadios({ idns: SC.pol, mask: 1, notUniform: "Negation not uniform",
        options: [{ label: "Yes", bits: 1 }, { label: "No", bits: 0 }],
        hint: "Bit 0 of S-0-0055 (position), S-0-0043 (velocity), S-0-0085 (torque/force); the other polarity bits copy bit 0" })),
    gb("Data reference",
      deRadios({ idns: [SC.pos, SC.vel, SC.acc, SC.trq], mask: 64, notUniform: "Data reference not uniform",
        options: [{ label: "Load", bits: 64 }, { label: "Motor shaft", bits: 0 }],
        hint: "Bit 6 of S-0-0076, S-0-0044, S-0-0160, S-0-0086" })),
  );
  const mid = el("div", "de-cols");
  mid.append(
    gb("Position data format",
      deRadios({ idns: [SC.pos], mask: 128, options: [{ label: "Absolute", bits: 0 }, { label: "Modulo", bits: 128 }],
        hint: "Bit 7 of S-0-0076" }),
      deValue({ idn: "S-0-0278", label: "Max. travel range", prefix: "±", enabled: () => !bitOf(SC.pos, 128),
        hint: "used with absolute format" }),
      deValue({ idn: "S-0-0103", label: "Modulo value", enabled: () => bitOf(SC.pos, 128), hint: "used with modulo format" })),
    gb("Velocity data",
      deSelect({ idns: [SC.vel], mask: 32, label: "Time unit",
        options: () => [{ label: "min", bits: 0 }, { label: "s", bits: 32 }], hint: "Bit 5 of S-0-0044" })),
  );
  wrap.append(top, mid, mechanicsDiagram());
  return wrap;
}

function mechanicsDiagram() {
  const box = el("div", "de-mech");
  const ns = "http://www.w3.org/2000/svg";
  const svgEl = document.createElementNS(ns, "svg");
  svgEl.setAttribute("viewBox", "0 0 760 200");
  svgEl.setAttribute("class", "mech-svg");
  const add = (tag, attrs, text) => {
    const e = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    if (text) e.textContent = text;
    svgEl.appendChild(e);
    return e;
  };
  // motor, encoder 1 (= motor encoder), shaft, gear, load (own simple shapes, not Rexroth artwork)
  add("rect", { x: 20, y: 110, width: 110, height: 70, rx: 4, class: "m-motor" });
  add("text", { x: 75, y: 196, "text-anchor": "middle", class: "m-cap" }, "Motor");
  add("rect", { x: 55, y: 30, width: 40, height: 34, rx: 3, class: "m-enc" });
  add("text", { x: 20, y: 22, class: "m-cap" }, "Encoder 1 = motor encoder");
  add("line", { x1: 75, y1: 64, x2: 75, y2: 110, class: "m-link" });
  add("line", { x1: 130, y1: 145, x2: 330, y2: 145, class: "m-shaft" });
  add("rect", { x: 330, y: 105, width: 90, height: 80, rx: 6, class: "m-gear" });
  add("circle", { cx: 360, cy: 145, r: 18, class: "m-wheel" });
  add("circle", { cx: 398, cy: 132, r: 12, class: "m-wheel" });
  add("text", { x: 375, y: 98, "text-anchor": "middle", class: "m-cap" }, "Load gear");
  add("line", { x1: 420, y1: 145, x2: 600, y2: 145, class: "m-shaft" });
  const rotary = add("g", {});
  const disc = document.createElementNS(ns, "ellipse");
  for (const [k, v] of Object.entries({ cx: 650, cy: 145, rx: 20, ry: 40, class: "m-load" })) disc.setAttribute(k, v);
  rotary.appendChild(disc);
  const linear = add("g", {});
  for (const [tag, attrs] of [["rect", { x: 600, y: 138, width: 150, height: 14, class: "m-screw" }],
    ["rect", { x: 650, y: 112, width: 50, height: 24, class: "m-load" }]]) {
    const e = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    linear.appendChild(e);
  }
  const loadCap = add("text", { x: 670, y: 196, "text-anchor": "middle", class: "m-cap" }, "Rotary load");
  box.appendChild(svgEl);
  // value boxes over the drawing
  const enc = el("div", "m-field m-encgear");
  enc.textContent = "1 Rev : 1 Rev";
  enc.title = "The motor encoder sits on the motor shaft (fixed 1:1); a gear exists only for encoder 2";
  const gear = el("div", "m-field m-gearvals");
  gear.append(deValue({ idn: "S-0-0121", label: "In" }), deValue({ idn: "S-0-0122", label: "Out" }));
  gear.title = "Load gear: S-0-0121 motor shaft revolutions : S-0-0122 driving shaft revolutions";
  const feed = el("div", "m-field m-feed");
  feed.appendChild(deValue({ idn: "S-0-0123", label: "Feed constant", enabled: () => isLinear(), hint: "used with linear scaling" }));
  box.append(enc, gear, feed);
  DE.controls.push({ update() {
    const lin = isLinear();
    rotary.style.display = lin ? "none" : "";
    linear.style.display = lin ? "" : "none";
    loadCap.textContent = lin ? "Linear load (feed spindle)" : "Rotary load";
    feed.hidden = !lin;
  } });
  return box;
}

function extendedTab() {
  const wrap = el("div", "de-ext");
  const notPercent = () => typeOf(SC.trq) !== 0;
  const posUnit = () => (isLinear() ? (bitOf(SC.pos, 16) ? "inch" : "mm") : isRotary() ? "deg" : "");
  const velUnits = () => {
    const t = typeOf(SC.vel);
    return t === 1
      ? [{ label: "mm/min", bits: 0 }, { label: "mm/s", bits: 32 }, { label: "inch/min", bits: 16 }, { label: "inch/s", bits: 48 }]
      : [{ label: "rpm", bits: 0 }, { label: "rps", bits: 32 }, { label: "deg/min", bits: 16 }, { label: "deg/s", bits: 48 }];
  };
  const accUnit = () => ({ 1: bitOf(SC.acc, 16) ? "inch/s²" : "m/s²", 2: "rad/s²", 3: "s" })[typeOf(SC.acc)] || "";
  const trqUnits = () => {
    const t = typeOf(SC.trq);
    if (t === 2) return [{ label: "Nm", bits: 0 }, { label: "inlbf", bits: 16 }];
    if (t === 1) return [{ label: "N", bits: 0 }, { label: "lbf", bits: 16 }];
    return [{ label: "%", bits: deWord(SC.trq) & 16 }];
  };
  const ref = (idn) => deRadios({ idns: [idn], mask: 64, options: [{ label: "Load reference", bits: 64 }, { label: "Motor shaft", bits: 0 }],
    hint: `Bit 6 of ${idn}` });
  const pref = (idn, when) => deRadios({ idns: [idn], mask: 8, when, options: [{ label: "Preferred scaling", bits: 0 }, { label: "User-defined", bits: 8 }],
    hint: `Bit 3 of ${idn}: with preferred scaling the drive sets factor and exponent itself` });
  const userDef = (idn) => () => bitOf(idn, 8);
  const neg = (idn) => deCheck({ idns: [idn], bit: 1, label: "Negation", hint: `Bit 0 of ${idn}` });

  const row = (...cols) => {
    const r = el("div", "de-ext-row");
    for (const c of cols) {
      const d = el("div", "de-ext-col");
      for (const x of [].concat(c)) if (x) d.appendChild(x);
      r.appendChild(d);
    }
    return r;
  };
  wrap.append(
    gb("Position scaling", row(
      [deRadios({ idns: [SC.pos], mask: 7, options: [{ label: "Rotary", bits: 2 }, { label: "Linear", bits: 1 }, { label: "Incremental", bits: 0 }], hint: "Bits 2-0 of S-0-0076" }),
        deRadios({ idns: [SC.pos], mask: 128, options: [{ label: "Absolute", bits: 0 }, { label: "Modulo", bits: 128 }], hint: "Bit 7 of S-0-0076" }),
        deValue({ idn: "S-0-0103", label: "Modulo value", enabled: () => bitOf(SC.pos, 128), hint: "used with modulo format" })],
      [ref(SC.pos), neg("S-0-0055")],
      [pref(SC.pos),
        deValue({ idn: "S-0-0079", label: "Rotational pos. resolution", enabled: () => isRotary() && userDef(SC.pos)(), hint: "set by the drive with preferred scaling" }),
        deValue({ idn: "S-0-0077", label: "Factor", enabled: userDef(SC.pos), hint: "set by the drive with preferred scaling" }),
        deValue({ idn: "S-0-0078", label: "Exponent", enabled: userDef(SC.pos), hint: "set by the drive with preferred scaling" }),
        deResolution("S-0-0077", "S-0-0078", posUnit),
        deSelect({ idns: [SC.pos], mask: 16, options: () => (isLinear() ? [{ label: "mm", bits: 0 }, { label: "inch", bits: 16 }] : [{ label: posUnit() || "–", bits: deWord(SC.pos) & 16 }]), hint: "Bit 4 of S-0-0076 (linear: m or inch)" })],
    )),
    gb("Velocity scaling", row(
      [deRadios({ idns: [SC.vel], mask: 7, options: [{ label: "Rotary", bits: 2 }, { label: "Linear", bits: 1 }], hint: "Bits 2-0 of S-0-0044" })],
      [ref(SC.vel), neg("S-0-0043")],
      [pref(SC.vel),
        deValue({ idn: "S-0-0045", label: "Factor", enabled: userDef(SC.vel), hint: "set by the drive with preferred scaling" }),
        deValue({ idn: "S-0-0046", label: "Exponent", enabled: userDef(SC.vel), hint: "set by the drive with preferred scaling" }),
        deResolution("S-0-0045", "S-0-0046", () => (velUnits().find((u) => u.bits === ((deWord(SC.vel) || 0) & 48)) || {}).label || ""),
        deSelect({ idns: [SC.vel], mask: 48, options: velUnits, hint: "Bits 4 (rev/deg, mm/inch) and 5 (min/s) of S-0-0044" })],
    )),
    gb("Acceleration scaling", row(
      [deRadios({ idns: [SC.acc], mask: 7, options: [{ label: "Rotary", bits: 2 }, { label: "Linear", bits: 1 }, { label: "Ramp time", bits: 3 }], hint: "Bits 2-0 of S-0-0160" })],
      [ref(SC.acc)],
      [pref(SC.acc),
        deValue({ idn: "S-0-0161", label: "Factor", enabled: userDef(SC.acc), hint: "set by the drive with preferred scaling" }),
        deValue({ idn: "S-0-0162", label: "Exponent", enabled: userDef(SC.acc), hint: "set by the drive with preferred scaling" }),
        deResolution("S-0-0161", "S-0-0162", accUnit)],
    )),
    gb("Torque/force data scaling", row(
      [deRadios({ idns: [SC.trq], mask: 7, options: [{ label: "In percent", bits: 0 }, { label: "Torque", bits: 2 }, { label: "Force", bits: 1 }], hint: "Bits 2-0 of S-0-0086" })],
      [ref(SC.trq), neg("S-0-0085")],
      [pref(SC.trq, notPercent),
        deValue({ idn: "S-0-0093", label: "Factor", enabled: () => notPercent() && userDef(SC.trq)(), hint: "not used with percentage scaling" }),
        deValue({ idn: "S-0-0094", label: "Exponent", enabled: () => notPercent() && userDef(SC.trq)(), hint: "not used with percentage scaling" }),
        deResolution("S-0-0093", "S-0-0094", () => (trqUnits().find((u) => u.bits === ((deWord(SC.trq) || 0) & 16)) || {}).label || ""),
        deSelect({ idns: [SC.trq], mask: 16, options: trqUnits, hint: "Bit 4 of S-0-0086 (N|Nm or lbf|inlbf)" })],
    )),
    gb("Temperature scaling", deRadios({ idns: [SC.temp], mask: 1, options: [{ label: "°C", bits: 0 }, { label: "°F", bits: 1 }], hint: "Bit 0 of S-0-0208" })),
  );
  return wrap;
}
