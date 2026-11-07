// SPDX-License-Identifier: MIT
// More Drive Engineering pages built from the controls in de.js: Diagnostics, Measuring systems, Drive control loops,
// Power supply. Same layout as pages.js: groups as tables, native HTML status elements.
// Bits and lists from the parameter reference R911425449 Ed. 02:
//   S-0-0011 class 1 (errors): 0 overload, 1 amplifier overtemp., 2 motor shutdown temp., 4 control voltage, 5 encoder,
//            7 overcurrent, 8 overvoltage, 9 undervoltage power section, 11 excessive deviation, 12 communication,
//            13 position limit exceeded, 15 manufacturer-specific. Cleared by C0500 once the cause is gone.
//   S-0-0012 class 2 (warnings): 0 overload, 1 amplifier overtemp., 2 motor overtemp., 5 positioning velocity > nlimit,
//            9 DC bus undervoltage, 13 target outside position limits, 15 manufacturer-specific
//   S-0-0013 class 3 (messages): 0 n act = n cmd, 1 standstill, 2 n < nx, 3 T >= Tx, 4 T >= Tlimit, 5 n cmd > nlimit,
//            6 in position, 7 P >= Px, 11 in coarse position, 12 target position reached
//   P-0-0192 / P-0-0193 error memory: diagnostic numbers / control section operating hours of the last 50 errors,
//            newest first (list format through DRIVE Connect not yet seen on a device)
//   S-0-0277 / S-0-0115 encoder 1 / 2 properties: 0 linear (else rotary), 1 distance-coded marks, 3 direction inverted,
//            6 absolute evaluation possible (display), 8/7 evaluation: 7 = relative evaluation of an absolute encoder,
//            8 = forced absolute evaluation of a relative encoder
//   S-0-0403 homing status: 0 reference encoder, 1 motor encoder, 2 external encoder homed
//   P-0-1120 velocity loop filter type, 8 elements (0 off, 1 low pass, 2 band stop, 3 2nd order, 4 notch with reduction);
//            P-0-1121..1125 / 1140..1143 are lists of 8 too (element n = filter n)
//   S-0-1720.0.2 power supply status (supply unit): 4 mains OK, 5 hardware enable, 6 DC bus charging/charged,
//            7 Bb contact closed, 10 DC bus discharged, 11 braking resistor active, 12 warning, 13 error,
//            14 ready for enabling, 15 enabling
// Uses the controls of de.js, currentDrive/currentAxis from views.js, READY/ready() from pages.js.

"use strict";

// a parameter's list elements (DRIVE Connect gives lists as text; separators not yet seen for numbers)
const listOf = (idn) => {
  const v = val(idn);
  return v === undefined || v === null ? [] : String(v).split(/[\s,;]+/).filter((x) => x !== "");
};

// seconds as hours (operating hours parameters count seconds)
const asHours = (idn) => {
  const p = DE.vals[full(idn)];
  const n = parseFloat(p && p.value);
  if (!Number.isFinite(n)) return "–";
  return (p.unit || "").trim() === "s" ? (n / 3600).toFixed(1) : String(n);
};

// a group of status rows for the set bits of a word: [[bit value, text]]
const statusRows = (idn, bits, { alarm, warn, on = "Present", off = "–", live = true } = {}) =>
  bits.map(([bit, text]) => deStatus({ idn, bit, label: text, on, off, alarm, warn, live }));

// --- diagnostics -------------------------------------------------------------------------------------------

const CLASS1 = [[1, "Overload shutdown"], [2, "Amplifier overtemperature"], [4, "Motor shutdown temperature"],
  [16, "Control voltage error"], [32, "Encoder error"], [128, "Overcurrent"], [256, "Overvoltage"],
  [512, "Undervoltage, power section"], [2048, "Excessive deviation"], [4096, "Communication error"],
  [8192, "Position limit value exceeded"], [32768, "Manufacturer-specific error"]];
const CLASS2 = [[1, "Overload warning"], [2, "Amplifier overtemperature"], [4, "Motor overtemperature"],
  [32, "Positioning velocity > limit"], [512, "Undervoltage in DC bus"], [8192, "Target outside position limits"],
  [32768, "Manufacturer-specific warning"]];
const CLASS3 = [[1, "Actual = command velocity"], [2, "Standstill"], [4, "Velocity < threshold"],
  [8, "Torque ≥ threshold"], [16, "Torque ≥ limit"], [32, "Command velocity > limit"], [64, "In position"],
  [128, "Power ≥ threshold"], [2048, "In coarse position"], [4096, "Target position reached"]];

let diagTab = "status";

function openDiagnostics(tab) {
  if (!S.sel) return;
  diagTab = tab || diagTab;
  const body = dePage("diagnostics", "Diagnostics",
    "What the drive reports now: diagnosis, errors (class 1), warnings (class 2) and status messages (class 3); the error memory keeps the last 50 errors.",
    [["status", "Status", "Current diagnosis, error, warning and message bits, operating hours"],
      ["memory", "Error memory", "The last 50 errors with the operating hours when they occurred"]],
    diagTab, openDiagnostics);
  body.appendChild(diagTab === "status" ? diagStatus() : errorMemory());
  deFinish(body, "Diagnostics");
}

function diagStatus() {
  const st = () => S.status[key(S.sel.drive, S.sel.sub)] || {};
  const clr = el("button", "linkbtn", "Clear error (C0500) ›");
  clr.title = "Clears the errors whose cause is gone (C0500), like the button in the status bar";
  clr.onclick = () => $("clear-error").click();
  const count = (idn, bits) => bits.filter(([b]) => deBit(idn, b)).length;
  return deGrid(
    gb("Current diagnosis",
      deOut({ label: "Diagnosis", idns: ["P-0-0115"], live: true, hint: "Current diagnosis (S-0-0095)",
        fn: () => { const d = st().diagnosis || {}; return [`${d.number || ""} ${d.text || ""}`.trim() || "–", st().error ? "bad" : ""]; } }),
      deOut({ label: "Axis state", idns: ["P-0-0115"], live: true, hint: "Bits 15/14 of P-0-0115",
        fn: () => { const r = ready("P-0-0115"); return r === null ? "–" : [READY[r], "st-" + READY_SHORT[r]]; } }),
      deOut({ label: "Errors (class 1)", idns: ["S-0-0011"], live: true, hint: "Set bits of S-0-0011",
        fn: () => { const n = count("S-0-0011", CLASS1); return n ? [`${n} present`, "bad"] : ["None", "good"]; } }),
      deOut({ label: "Warnings (class 2)", idns: ["S-0-0012"], live: true, hint: "Set bits of S-0-0012",
        fn: () => { const n = count("S-0-0012", CLASS2); return n ? [`${n} present`, "warn"] : ["None", "good"]; } }),
      tRow("Reset", clr, "Errors stay set until their cause is gone and Clear error has run")),
    gb("Operating hours",
      deOut({ label: "Control section", idns: ["P-0-0190"], unit: "h", hint: "P-0-0190 (counts seconds), in hours", fn: () => asHours("P-0-0190") }),
      deOut({ label: "Motor", idns: ["P-0-2051"], unit: "h", hint: "P-0-2051 (counts seconds), in hours", fn: () => asHours("P-0-2051") }),
      deValue({ idn: "S-0-1305.0.1", label: "System time", live: true })),
    gb("Errors (class 1)", { note: "Bits of S-0-0011. They stay set until the cause is gone and Clear error has run." },
      ...statusRows("S-0-0011", CLASS1, { alarm: true })),
    gb("Warnings (class 2)", { note: "Bits of S-0-0012." }, ...statusRows("S-0-0012", CLASS2, { warn: true })),
    gb("Status messages (class 3)", { note: "Bits of S-0-0013." }, ...statusRows("S-0-0013", CLASS3, { on: "Yes", off: "No" })));
}

function errorMemory() {
  deUse(["P-0-0192", "P-0-0193"]);
  const t = el("table", "de-conn");
  const head = el("tr");
  for (const h of ["#", "Diagnostic number", "Operating hours (control section)"]) head.appendChild(el("th", "", h));
  const thead = el("thead");
  thead.appendChild(head);
  const tbody = el("tbody");
  t.append(thead, tbody);
  let shown = null;
  DE.controls.push({ update() {
    const a = DE.vals[full("P-0-0192")];
    const b = DE.vals[full("P-0-0193")];
    const k = JSON.stringify([a && (a.error || a.value), b && (b.error || b.value), b && b.unit]);
    if (k === shown) return;
    shown = k;
    tbody.replaceChildren();
    const msg = (text) => { const r = el("tr"); const td = el("td", "", text); td.colSpan = 3; r.appendChild(td); tbody.appendChild(r); };
    if (!a || !b) return msg("…");
    if (a.error) return msg("Not readable: " + a.error);
    const nums = listOf("P-0-0192");
    const hrs = listOf("P-0-0193");
    const inHours = (b.unit || "").trim() === "s";
    const rows = nums.map((n, i) => [n, hrs[i]]).filter(([n]) => !/^0+$|^0x0+$/i.test(n));
    if (!rows.length) return msg("No errors stored");
    rows.forEach(([n, h], i) => {
      const r = el("tr");
      const hv = parseFloat(h);
      const ht = !Number.isFinite(hv) ? "–" : inHours ? (hv / 3600).toFixed(1) + " h" : `${h} ${(b.unit || "").trim()}`;
      // shown like the status bar (F2028); the raw list element is in the hint
      const shownNum = n.replace(/^0x0*/i, "").toUpperCase();
      const nc = el("td", "mono", shownNum);
      nc.title = `P-0-0192 element ${i + 1}: ${n}`;
      r.append(el("td", "", String(i + 1)), nc, el("td", "", ht));
      r.title = i === 0 ? "Newest error" : "";
      tbody.appendChild(r);
    });
  } });
  return deGrid(gb("Error memory", { wide: true,
    note: "P-0-0192 (diagnostic numbers) and P-0-0193 (operating hours of the control section), newest first. The drive keeps the last 50 errors." }, t));
}

// --- measuring systems ---------------------------------------------------------------------------------------

function encoderGroup(n) {
  const e1 = n === 1;
  const prop = e1 ? "S-0-0277" : "S-0-0115";
  const homedBit = e1 ? 2 : 4;
  const rows = [
    deOut({ label: "Encoder type", idns: [prop], hint: `Bit 0 of ${prop}`,
      fn: () => { const w = deWord(prop); return w === null ? "–" : w & 1 ? "Linear" : "Rotary"; } }),
    deStatus({ idn: prop, bit: 64, label: "Absolute evaluation", on: "Possible (absolute encoder)", off: "Not possible (relative)", live: false,
      hint: "Display bit: depends on the encoder range and the travel range or modulo value" }),
    tRow("Evaluation", deRadios({ idns: [prop], mask: 384, options: [
      { label: "Standard", bits: 0 }, { label: "Relative", bits: 128 }, { label: "Forced absolute", bits: 256 }],
      hint: "Bits 8/7: relative evaluation of an absolute encoder (7) or forced absolute evaluation of a relative one (8)" })),
    tRow("Rotational direction", deCheck({ idns: [prop], bit: 8, label: "Inverted", hint: `Bit 3 of ${prop}` })),
    deValue({ idn: e1 ? "S-0-0378" : "S-0-0379", label: "Absolute encoder range", readonly: true }),
    deValue({ idn: e1 ? "P-0-0121" : "P-0-0124", label: "Gearbox: mechanical side" }),
    deValue({ idn: e1 ? "P-0-0122" : "P-0-0125", label: "Gearbox: encoder side" }),
  ];
  if (!e1) rows.push(deValue({ idn: "P-0-0123", label: "Feed constant" }));
  rows.push(
    deStatus({ idn: "S-0-0403", bit: homedBit, label: "Position data reference", on: "Homed", off: "Not homed",
      hint: `Bit ${Math.log2(homedBit)} of S-0-0403` }),
    deValue({ idn: e1 ? "S-0-0051" : "S-0-0053", label: "Actual position", live: true }),
    deValue({ idn: e1 ? "S-0-0040" : "S-0-0156", label: "Actual velocity", live: true }));
  return gb(e1 ? "Encoder 1 (motor encoder)" : "Encoder 2 (external encoder)",
    e1 ? {} : { note: "Values show \"not readable\" when the drive has no external encoder." }, ...rows);
}

function openMeasuring() {
  if (!S.sel) return;
  const body = dePage("measuring systems", "Measuring systems",
    "Encoders, their evaluation and monitoring. Type and evaluation can only be changed in configuration mode (CM).");
  body.appendChild(deGrid(
    encoderGroup(1),
    encoderGroup(2),
    gb("Position data reference",
      deStatus({ idn: "S-0-0403", bit: 1, label: "Reference encoder", on: "Homed", off: "Not homed", hint: "Bit 0 of S-0-0403" }),
      deValue({ idn: "S-0-0278", label: "Max. travel range", prefix: "±" }),
      deValue({ idn: "P-0-0019", label: "Position initialization value" }),
      deValue({ idn: "S-0-0147", label: "Homing configuration", readonly: true })),
    gb("Monitoring",
      deValue({ idn: "P-0-0095", label: "Abs. window, encoder 1" }),
      deValue({ idn: "P-0-0096", label: "Abs. window, encoder 2" }),
      deValue({ idn: "S-0-0391", label: "Position difference window" }),
      deValue({ idn: "P-0-0391", label: "Position difference now", live: true }),
      deValue({ idn: "P-0-0244", label: "Encoder slip window" }),
      deMeter({ idn: "P-0-0242", label: "Encoder slip now", max: "P-0-0244", high: "P-0-0244", abs: true,
        hint: "Red at the slip window (P-0-0244)" }),
      deValue({ idn: "P-0-0243", label: "Max. slip occurred", readonly: true }))));
  deFinish(body, "Measuring systems");
}

// --- drive control loops -----------------------------------------------------------------------------------

const FILTER_TYPE = { 0: "Off", 1: "Low pass", 2: "Band stop", 3: "2nd order", 4: "Notch with reduction" };

// the velocity loop filter cascade: one row per filter from the 8-element list parameters (read-only here)
function filterCascade() {
  const cols = [["P-0-1120", "Type"], ["P-0-1121", "Low pass cutoff"], ["P-0-1122", "Bandwidth"], ["P-0-1123", "Center frequency"],
    ["P-0-1124", "Notch depth"], ["P-0-1125", "Reduction"]];
  deUse(cols.map(([i]) => i));
  const t = el("table", "de-conn");
  const head = el("tr");
  head.appendChild(el("th", "", "Filter"));
  for (const [idn, h] of cols) {
    const th = el("th", "", h);
    th.title = idn;
    head.appendChild(th);
  }
  const thead = el("thead");
  thead.appendChild(head);
  const tbody = el("tbody");
  t.append(thead, tbody);
  let shown = null;
  DE.controls.push({ update() {
    const ps = cols.map(([i]) => DE.vals[full(i)]);
    const k = JSON.stringify(ps.map((p) => p && (p.error || p.value)));
    if (k === shown) return;
    shown = k;
    tbody.replaceChildren();
    if (ps.some((p) => !p)) return;
    if (ps[0].error) {
      const r = el("tr");
      const td = el("td", "", "Not readable: " + ps[0].error);
      td.colSpan = cols.length + 1;
      r.appendChild(td);
      tbody.appendChild(r);
      return;
    }
    const lists = cols.map(([i]) => listOf(i));
    const types = lists[0];
    for (let f = 0; f < Math.max(types.length, 1); f++) {
      const ty = parseIntText(types[f] || "");
      const r = el("tr");
      r.appendChild(el("td", "", String(f + 1)));
      const tyCell = el("td", "", ty === null ? types[f] || "–" : FILTER_TYPE[ty] || `type ${ty}`);
      if (ty) tyCell.className = "de-on";
      r.appendChild(tyCell);
      // only the values the filter type uses (manual P-0-1120)
      const used = { 1: [1], 2: [2, 3], 3: [], 4: [2, 3, 4, 5] }[ty] || [];
      for (let c = 1; c < cols.length; c++) {
        const p = ps[c];
        const v = lists[c][f];
        const td = el("td", used.includes(c) ? "" : "muted", used.includes(c) && v !== undefined ? `${v} ${(p.unit || "").replace("--", "").trim()}` : "–");
        r.appendChild(td);
      }
      r.title = ty ? `Filter ${f + 1}: ${FILTER_TYPE[ty] || ty}` : `Filter ${f + 1} is off`;
      tbody.appendChild(r);
    }
  } });
  return t;
}

let loopTab = "velocity";

function openLoops(tab) {
  if (!S.sel) return;
  loopTab = tab || loopTab;
  const body = dePage("drive control loops", "Drive control loops",
    "Controller settings take a new value with Enter (Esc undoes). Blue values are what the drive applies now (updated live).",
    [["velocity", "Velocity loop", "Velocity controller, feedforward, inertia and the filter cascade"],
      ["position", "Position loop", "Position controller, feedforward and following error"]],
    loopTab, openLoops);
  body.appendChild(loopTab === "velocity" ? velocityLoop() : positionLoop());
  deFinish(body, loopTab === "velocity" ? "Velocity loop" : "Position loop");
}

function velocityLoop() {
  return deGrid(
    gb("Velocity controller",
      deValue({ idn: "S-0-0100", label: "Proportional gain (Kp)" }),
      deValue({ idn: "S-0-0101", label: "Integral action time (Tn)" }),
      deValue({ idn: "P-0-0004", label: "Filter time constant" }),
      deValue({ idn: "P-0-1222", label: "Velocity profile filter" }),
      deValue({ idn: "S-0-0124", label: "Standstill window" })),
    gb("Actual values",
      deValue({ idn: "P-0-0048", label: "Velocity command", live: true }),
      deValue({ idn: "S-0-0535", label: "Velocity actual", live: true }),
      deValue({ idn: "S-0-0347", label: "Velocity deviation", live: true }),
      deValue({ idn: "P-0-0049", label: "Torque demand", live: true }),
      deValue({ idn: "S-0-0084", label: "Torque actual", live: true })),
    gb("Feedforward and inertia",
      deValue({ idn: "P-0-1126", label: "Acceleration feedforward gain" }),
      deValue({ idn: "P-0-0180", label: "Feedforward smoothing" }),
      deValue({ idn: "P-0-0455", label: "Acceleration feedforward now", live: true }),
      deValue({ idn: "P-0-4010", label: "Load inertia" }),
      deValue({ idn: "P-0-0510", label: "Rotor inertia", readonly: true })),
    gb("Monitoring",
      deValue({ idn: "P-0-0474", label: "Overload tolerance time" }),
      deValue({ idn: "P-0-0474.0.1", label: "Overload time now", live: true })),
    gb("Filter cascade (velocity loop)", { wide: true,
      note: "From the list parameters P-0-1120 … P-0-1125 (element n = filter n); 3 filters standard, 8 with the premium package. Change them in the parameter list." },
    filterCascade()));
}

function positionLoop() {
  return deGrid(
    gb("Position controller",
      deValue({ idn: "S-0-0104", label: "Proportional gain (Kv)" }),
      deValue({ idn: "S-0-0105", label: "Integral action time (Tn)" }),
      deValue({ idn: "P-0-0240", label: "Balancing filter time constant" })),
    gb("Feedforward",
      deValue({ idn: "P-0-0040", label: "Velocity feedforward gain" }),
      deValue({ idn: "P-0-0454", label: "Velocity feedforward now", live: true }),
      deValue({ idn: "S-0-0348", label: "Acceleration feedforward gain" }),
      deValue({ idn: "P-0-0455", label: "Acceleration feedforward now", live: true })),
    gb("Actual values",
      deValue({ idn: "P-0-0434", label: "Position demand", live: true }),
      deValue({ idn: "S-0-0386", label: "Position actual", live: true }),
      deMeter({ idn: "S-0-0189", label: "Following error", max: "S-0-0159", high: "S-0-0159", abs: true,
        hint: "Absolute following error; red at the following error window (S-0-0159)" })),
    gb("Monitoring",
      deValue({ idn: "S-0-0159", label: "Following error window" }),
      deValue({ idn: "P-0-0098", label: "Max. model deviation" }),
      deValue({ idn: "P-0-0098.0.1", label: "Model deviation now", live: true })));
}

// --- power supply ------------------------------------------------------------------------------------------

function openPower() {
  if (!S.sel) return;
  const body = dePage("power supply", "Power supply",
    "Mains connection, DC bus and braking resistor of the drive's supply. Blue values are updated live.");
  const PS = "S-0-1720.0.2";
  body.appendChild(deGrid(
    gb("Supply status", { note: "Bits of S-0-1720.0.2 (supply unit)." },
      deStatus({ idn: PS, bit: 16, label: "Mains", on: "Meets the connection conditions", off: "Not OK" }),
      deStatus({ idn: PS, bit: 32, label: "Hardware enable", on: "Ready for power on", off: "Prevented" }),
      deStatus({ idn: PS, bit: 64, label: "DC bus", on: "Charging or charged", off: "Not charged" }),
      deStatus({ idn: PS, bit: 128, label: "Bb contact", on: "Closed", off: "Open" }),
      deStatus({ idn: PS, bit: 16384, label: "Ready for enabling", on: "Yes", off: "No" }),
      deStatus({ idn: PS, bit: 2048, label: "Braking resistor", on: "Active", off: "Inactive" }),
      deStatus({ idn: PS, bit: 4096, label: "Warning", on: "Active", off: "–", warn: true }),
      deStatus({ idn: PS, bit: 8192, label: "Error", on: "Active", off: "–", alarm: true })),
    gb("Mains",
      deValue({ idn: "S-0-1702.0.17", label: "Voltage L1-L2 (RMS)", live: true }),
      deValue({ idn: "S-0-1702.0.18", label: "Voltage L2-L3 (RMS)", live: true }),
      deValue({ idn: "S-0-1702.0.19", label: "Voltage L3-L1 (RMS)", live: true }),
      deValue({ idn: "S-0-1702.0.12", label: "Frequency", live: true }),
      deValue({ idn: "S-0-1702.0.3", label: "Phase current L1", live: true }),
      deValue({ idn: "S-0-1702.0.4", label: "Phase current L2", live: true }),
      deValue({ idn: "S-0-1702.0.5", label: "Phase current L3", live: true })),
    gb("DC bus",
      deValue({ idn: "S-0-1707.0.1", label: "Voltage (supply)", live: true }),
      deValue({ idn: "S-0-0380", label: "Voltage (inverter)", live: true }),
      deValue({ idn: "S-0-0381", label: "Current", live: true }),
      deValue({ idn: "P-0-0114", label: "Undervoltage threshold" }),
      deValue({ idn: "S-0-1732.0.1", label: "Capacitance (measured)", readonly: true }),
      deMeter({ idn: "S-0-1710.0.2", label: "Supply thermal load", low: "S-0-1710.0.4", high: 100,
        hint: "Yellow from the warning threshold (S-0-1710.0.4)" })),
    gb("Braking resistor",
      deMeter({ idn: "P-0-0844", label: "Thermal load", max: "P-0-0467", low: "P-0-0469", high: "P-0-0467",
        hint: "Yellow from the prewarning threshold (P-0-0469), red at the maximum load (P-0-0467)" }),
      deValue({ idn: "P-0-0469", label: "Prewarning threshold" }),
      deValue({ idn: "S-0-1702.0.141", label: "Power", live: true }),
      deValue({ idn: "P-0-0833", label: "Switching threshold (effective)", readonly: true }),
      deValue({ idn: "S-0-1702.0.140", label: "Energy counter", readonly: true })),
    gb("Power and energy",
      deValue({ idn: "S-0-1702.0.13", label: "Mains power", live: true }),
      deValue({ idn: "S-0-0382", label: "DC bus power", live: true }),
      deValue({ idn: "S-0-0385", label: "Mechanical power", live: true }),
      deValue({ idn: "S-0-1702.0.14", label: "Energy, short term", readonly: true }),
      deValue({ idn: "S-0-1702.0.15", label: "Energy, long term", readonly: true }))));
  deFinish(body, "Power supply");
}
