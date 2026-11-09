// SPDX-License-Identifier: MIT
// Drives pages built from the controls in de.js: Overview, Limits, Master communication (more in
// pages-drive.js).
// Grouped like ctrlX DRIVE Engineering's dialogs (functions manual R911425358: Overview Fig. 125, Motion limit values
// Fig. 76, Current limitation Fig. 258, EtherCAT §8.6), drawn as tables with native HTML status elements.
// Bits from the parameter reference R911425449 Ed. 02:
//   P-0-0115 axis status: 15/14 00 not ready, 01 bb, 10 Ab, 11 AF; 13 error; 2 warning; 4 Drive Halt acknowledged
//   S-0-0403 position feedback: 0 reference encoder homed, 1 motor encoder homed, 2 ext. encoder homed
//   S-0-0478 travel range status: 0/1 pos./neg. position limit exceeded, 2/3 pos./neg. limit switch triggered
//   S-0-0532 travel range configuration: 0 inputs inverted (0 V = exceeded), 1 limit switches active, 2 warning (not error)
//   P-0-0222 limit switch inputs: 0 "+", 1 "-" (1 = 24 V)
//   P-0-0445 torque/current limitation status: 1 peak current reduced by motor overload, 2 amplifier overload warning
//            (E2061), 8 Imax limited by amplifier temperature model, 9 by motor temperature model, 10 Iq limited (speed)
//   S-0-0014 MCI interface status: 2-0 EtherCAT state (000 Init, 010 PreOp, 011 SafeOp, 100 Op, 111 Bootstrap),
//            3-13 communication errors F4001..F4019 (cleared by C0500 once the cause is gone)
//   S-0-0134 control word (ServoDrive profile): 15 Drive On, 14 Drive enable, 13 Drive Halt (0 = halt), 11/9/8 operation mode
//   S-0-0135 status word: 15/14 ready, 13 error, 12 warning, 11 message, 10-8 actual operation mode, 5 command change,
//            3 command value processing
// Uses the controls of de.js and currentDrive/currentAxis/scaling from views.js.

"use strict";

const READY = ["Not ready for power on", "Ready for power on (bb)", "Control and power section ready (Ab)", "In operation, torque on (AF)"];
const READY_SHORT = ["--", "bb", "Ab", "AF"];
const MODE_TEXT = { 0: "Operating mode (OM)", 1: "Configuration mode (CM)", 2: "Parameter mode (PM)" };
const ECAT_STATE = { 0: "Init (A0004)", 2: "Pre-Operational (A0005)", 3: "Safe-Operational (A0006)", 4: "Operational (A0007)", 7: "Bootstrap (A0029)" };

const ready = (idn) => { const w = deWord(idn); return w === null ? null : (w >> 14) & 3; };
const val = (idn) => (DE.vals[full(idn)] || {}).value;

// --- overviews (user 2026-11-08): a drive's overview holds what the device has once (type plate, connectors, supply,
// its axes); an axis's overview has one summary box per page of the axis, each with the main values and a link ----

// a link button to a page (of another axis: select it first)
function ovLink(text, open, hint) {
  const b = el("button", "linkbtn", text + " ›");
  b.title = hint || `Open ${text}`;
  b.onclick = open;
  return b;
}

function ovAxis(drv, ax, then) {
  return () => {
    const row = document.querySelector(`[data-axis="${CSS.escape(key(drv.id, ax.id))}"]`);
    selectAxis(drv, ax, row, true);
    if (row && row.parentElement.expand) row.parentElement.expand(true);
    then();
  };
}

const PS_WORD = "S-0-1720.0.2";

// the drive: read through its first axis (device parameters are the same on every axis)
function openDriveOverview(driveId) {
  const drv = S.drives.find((x) => x.id === driveId);
  if (!drv || !(drv.axes || []).length) return;
  const ax0 = drv.axes[0];
  const label = drv.deviceType ? `${drv.deviceType} · ${drv.serialNumber || drv.id}` : drv.id;
  S.sel = { drive: drv.id, sub: ax0.id, label };
  S.drivePage = drv.id;
  $("statusbar").hidden = true;              // no axis chosen: the Axes table shows each axis's state
  axisBar();
  document.querySelectorAll(".tree .node[data-axis]").forEach((n) => n.classList.remove("sel"));
  const body = dePage("drive", "Drive", "What the device has once. Each axis has its own overview: click it in the tree or in the Axes table.");
  const dRow = document.querySelector(`[data-drive="${CSS.escape(drv.id)}"]`);
  if (dRow) dRow.classList.add("sel");

  const plate = gb("Type plate",
    deValue({ idn: "S-0-1300.0.4", label: "Device", readonly: true }),
    deValue({ idn: "S-0-1300.0.11", label: "Order number", readonly: true }),
    deValue({ idn: "S-0-1300.0.12", label: "Serial number", readonly: true }),
    deValue({ idn: "S-0-0030", label: "Firmware", readonly: true }),
    deValue({ idn: "P-0-0190", label: "Operating hours", readonly: true }));

  const dc = gb("DRIVE Connect", { note: "How DRIVE Connect reaches this drive." },
    deText("Hardware", ax0.hardware || "-", "From DRIVE Connect"),
    deText("Firmware", ax0.firmware || "-", "From DRIVE Connect"),
    deText("Interface", drv.interface || "-", "Interface DRIVE Connect reaches the drive on"),
    deText("Protocol", drv.commProtocol || drv.driver || "-", "From DRIVE Connect"),
    deText("MAC", ax0.mac || "-", "From DRIVE Connect"));

  const supply = gb("Power supply", { link: ["Power supply", () => openPower(), "Mains, DC bus, braking resistor, power and energy"] },
    deStatus({ idn: PS_WORD, bit: 16, label: "Mains", on: "Meets the connection conditions", off: "Not OK" }),
    deStatus({ idn: PS_WORD, bit: 64, label: "DC bus", on: "Charging or charged", off: "Not charged" }),
    deStatus({ idn: PS_WORD, bit: 16384, label: "Ready for enabling", on: "Yes", off: "No" }),
    deValue({ idn: "S-0-1707.0.1", label: "DC bus voltage (supply)", live: true }),
    deMeter({ idn: "S-0-1710.0.2", label: "Supply thermal load", low: "S-0-1710.0.4", high: 100, hint: "Yellow from the warning threshold (S-0-1710.0.4)" }),
    deMeter({ idn: "P-0-0844", label: "Braking resistor load", max: "P-0-0467", low: "P-0-0469", high: "P-0-0467",
      hint: "Yellow from the prewarning threshold (P-0-0469), red at the maximum load (P-0-0467)" }),
    deValue({ idn: "S-0-0384", label: "Heat sink temperature", live: true }));

  // the axes of this drive: state and diagnosis from the status polls, motor read once
  const at = el("table", "de-conn");
  at.id = "ov-axes";
  const ah = el("tr");
  for (const h of ["Axis", "State", "Diagnosis", "Motor", "EtherCAT", ""]) ah.appendChild(el("th", "", h));
  const athead = el("thead");
  athead.appendChild(ah);
  const atb = el("tbody");
  at.append(athead, atb);
  for (const ax of drv.axes) {
    const k = key(drv.id, ax.id);
    const tr = el("tr");
    tr.dataset.ax = k;
    const st = el("td"), dg = el("td"), mot = el("td", "", "…");
    const tdL = el("td");
    tdL.appendChild(ovLink("Axis overview", ovAxis(drv, ax, () => openOverview()), `Open the overview of ${ax.name}`));
    tr.append(el("td", "", `${ax.name} (${ax.id.replace("subdevice-", "#")})`), st, dg, mot, el("td", "mono", ax.ethercat || "-"), tdL);
    atb.appendChild(tr);
    DE.controls.push({ update() {
      const s = S.status[k] || {};
      st.textContent = s.state || "–";
      const d = s.diagnosis || {};
      dg.textContent = `${d.number || ""} ${d.text || ""}`.trim() || "–";
      dg.className = s.error ? "bad" : "";
    } });
    api("GET", axisUrl(drv.id, ax.id) + "/params?idns=S-0-0141").then((ps) => {
      mot.textContent = ps[0] && !ps[0].error ? String(ps[0].value || "–") : "not readable";
    }).catch(() => { mot.textContent = "not readable"; });
  }
  const axes = gb("Axes", { wide: true, note: "State and diagnosis are updated every few seconds. Motor, encoder, limits, control loops and communication are on each axis's overview." }, at);

  // connectors of the device; the per-axis ones open that axis's page
  const ct = el("table", "de-conn");
  const ch = el("tr");
  for (const h of ["Connector", "Function", "Open"]) ch.appendChild(el("th", "", h));
  const cthead = el("thead");
  cthead.appendChild(ch);
  const ctb = el("tbody");
  ct.append(cthead, ctb);
  const perAxis = (text, page) => drv.axes.map((ax) => ovLink(drv.axes.length > 1 ? `${ax.name}: ${text}` : text, ovAxis(drv, ax, page)));
  for (const [id, fn, links] of [
    ["XD01", "Mains connection", [ovLink("Power supply", () => openPower())]],
    ["XD02", "DC bus connection", [ovLink("Power supply", () => openPower())]],
    ["XD03", "Motor", perAxis("Current limitation", () => openLimits("current"))],
    ["XG20/21", "Motor encoder", perAxis("Measuring systems", () => openMeasuring())],
    ["XF21/22", "Master communication (EtherCAT)", perAxis("Master communication", () => openMasterComm())],
    ["XG31", "Local I/Os", [ovLink("Local I/Os", () => openLink("folder:Local I/Os"))]],
  ]) {
    const tr = el("tr");
    const td = el("td", "ov-links");
    td.append(...links);
    tr.append(el("td", "mono", id), el("td", "", fn), td);
    ctb.appendChild(tr);
  }
  const conns = gb("Connectors", ct);
  body.appendChild(deGrid(axes, plate, supply, conns, dc));
  deFinish(body, "Drive " + label);
}

// the axis: one summary box per page, each with its link
function openOverview() {
  if (!S.sel) return;
  if (S.drivePage) {                         // came from the drive page: show the axis again
    S.drivePage = null;
    const drv = currentDrive(), ax = currentAxis();
    if (drv && ax) selectAxis(drv, ax, document.querySelector(`[data-axis="${CSS.escape(key(drv.id, ax.id))}"]`), true);
  }
  const drv = currentDrive() || {};
  const ax = currentAxis() || {};
  const st = () => S.status[key(S.sel.drive, S.sel.sub)] || {};
  const body = dePage("overview", "Overview", "The main values of every page of this axis; each box links to its page. What the device has once is on the drive's overview.");

  const diag = deOut({ label: "Diagnosis", idns: ["P-0-0115"], live: true, hint: "Current diagnosis (S-0-0095)",
    fn: () => { const d = (st().diagnosis || {}); return [`${d.number || ""} ${d.text || ""}`.trim() || "–", st().error ? "bad" : ""]; } });
  diag.dataset.idn = "S-0-0095.0.0";         // right-click: the diagnosis text itself
  const state = gb("State", { link: ["Diagnostics", () => openDiagnostics(), "Status bits, error memory"] },
    deOut({ label: "Axis state", idns: ["P-0-0115"], live: true, hint: "Bits 15/14 of P-0-0115",
      fn: () => { const r = ready("P-0-0115"); return [READY[r], "st-" + READY_SHORT[r]]; } }),
    deStatus({ idn: "P-0-0115", bit: 8192, label: "Error", on: "Error present (class 1)", off: "No error", alarm: true }),
    deStatus({ idn: "P-0-0115", bit: 4, label: "Warning", on: "Warning present (class 2)", off: "No warning", warn: true }),
    deStatus({ idn: "P-0-0115", bit: 16, label: "Drive Halt", on: "Active, axis at standstill", off: "Not active" }),
    diag,
    deOut({ label: "Drive mode", idns: ["S-0-0424"], live: true, hint: "S-0-0424: 0 OM, 1 CM, 2 PM",
      fn: () => MODE_TEXT[parseInt(val("S-0-0424"), 10)] || val("S-0-0424") }));

  const act = gb("Actual values",
    deValue({ idn: "S-0-0051", label: "Position", live: true }),
    deValue({ idn: "S-0-0040", label: "Velocity", live: true }),
    deValue({ idn: "S-0-0084", label: "Torque/force", live: true }),
    deValue({ idn: "P-0-0440", label: "Output current", live: true }),
    deValue({ idn: "S-0-0380", label: "DC bus voltage", live: true }));

  const motor = gb("Motor and encoder", { link: ["Measuring systems", () => openMeasuring(), "Encoders: type, evaluation, gearbox, homed state"] },
    deValue({ idn: "S-0-0141", label: "Motor", readonly: true }),
    deValue({ idn: "S-0-1300.20.4", label: "Motor in the encoder memory", readonly: true }),
    deOut({ label: "Motor encoder", idns: ["P-0-0077", "S-0-0602.10.1", "S-0-0602.2.1"], fn: encoderResult,
      hint: "Interface (P-0-0077) and encoder type on it; set in Commissioning, step 1" }),
    deStatus({ idn: "S-0-0403", bit: 1, label: "Position", on: "Homed (absolute reference)", off: "Relative (not homed)", hint: "Reference encoder", live: false }));

  const lim = gb("Motion limits", { link: ["Limits", () => openLimits("motion"), "Motion limit values"] },
    deStatus({ idn: "S-0-0055", bit: 16, label: "Position limits", on: "Monitored", off: "Not monitored", live: false }),
    deValue({ idn: "S-0-0049", label: "Positive position limit", readonly: true }),
    deValue({ idn: "S-0-0050", label: "Negative position limit", readonly: true }),
    deValue({ idn: "S-0-0091", label: "Max. velocity", prefix: "±", readonly: true }),
    deValue({ idn: "S-0-0092", label: "Torque/force limit", prefix: "±", readonly: true }));

  const LIMBY = [[256, "drive temperature model"], [512, "motor temperature model"], [2, "motor overload"], [1024, "velocity (field weakening)"]];
  const cur = gb("Current limitation", { link: ["Current limitation", () => openLimits("current"), "Motor and drive currents, temperatures, what limits the current"] },
    deValue({ idn: "S-0-0109", label: "Motor peak current", readonly: true }),
    deValue({ idn: "S-0-0110", label: "Drive peak current", readonly: true }),
    deValue({ idn: "P-0-4046", label: "Effective peak current", live: true }),
    deOut({ label: "Limited by", idns: ["P-0-0445"], live: true, hint: "P-0-0445 bits 8, 9, 1, 10",
      fn: () => { const by = LIMBY.filter(([b]) => deBit("P-0-0445", b)).map(([, t]) => t); return by.length ? [by.join(", "), "warn"] : ["Nothing", "good"]; } }));

  const temp = gb("Temperatures and loads", { link: ["Current limitation", () => openLimits("current"), "Thresholds and the current limitation they cause"] },
    deMeter({ idn: "S-0-0383", label: "Motor temperature", max: "S-0-0204", low: "S-0-0201", high: "S-0-0204",
      hint: "Yellow from the warning threshold (S-0-0201), red at the shutdown threshold (S-0-0204)" }),
    deMeter({ idn: "P-0-0446", label: "Motor thermal load", low: "P-0-0468", high: 100, hint: "Yellow from the prewarning threshold (P-0-0468)" }),
    deMeter({ idn: "P-0-0141", label: "Drive thermal load", low: "P-0-0441", high: 100, hint: "Yellow from the load warning threshold (P-0-0441, E2061)" }));

  const loops = gb("Control loops", { link: ["Drive control loops", () => openLoops(), "Velocity and position loop, filters, feedforward"] },
    deValue({ idn: "S-0-0100", label: "Velocity loop Kp", readonly: true }),
    deValue({ idn: "S-0-0101", label: "Velocity loop Tn", readonly: true }),
    deValue({ idn: "S-0-0104", label: "Position loop Kv", readonly: true }),
    deMeter({ idn: "S-0-0189", label: "Following error", max: "S-0-0159", high: "S-0-0159", abs: true, hint: "Red at the monitoring window (S-0-0159)" }));

  const sc = gb("Scaling", { link: ["Scaling", () => openScaling(), "Units, gear, feed constant, polarity"] },
    deOut({ label: "Position", idns: ["S-0-0076"], fn: () => scaling(deWord("S-0-0076"), "position") }),
    deOut({ label: "Velocity", idns: ["S-0-0044"], fn: () => scaling(deWord("S-0-0044"), "velocity") }),
    deValue({ idn: "S-0-0103", label: "Modulo value", readonly: true }),
    deValue({ idn: "S-0-0123", label: "Feed constant", readonly: true }));

  const comm = gb("Master communication", { link: ["Master communication", () => openMasterComm(), "EtherCAT state, timing, control and status word, process data"] },
    deOut({ label: "EtherCAT state", idns: ["S-0-0014"], live: true, hint: "Bits 2-0 of S-0-0014",
      fn: () => { const w = deWord("S-0-0014"); const s = w & 7; return [ECAT_STATE[s] || "code " + s, s === 4 ? "good" : "warn"]; } }),
    deText("EtherCAT address", ax.ethercat || "-", "From DRIVE Connect"),
    deValue({ idn: "S-0-0134", label: "Control word", live: true }),
    deValue({ idn: "S-0-0135", label: "Status word", live: true }),
    deValue({ idn: "S-0-0032", label: "Primary operation mode", readonly: true }));

  const tools = gb("Tools",
    tRow("Commissioning", ovLink("Commissioning", () => openCommissioning(), "The essential parameters, on one page or step by step")),
    tRow("Safety", ovLink("Safety", () => openSafety(), "STO, SafeMotion state, checksums, E-Stop and brake check (read-only)")),
    tRow("Setup mode", ovLink("Setup mode", () => openSetup(), "Drive enable, jog and steps without the control (easy startup)")),
    tRow("Autotune", ovLink("Autotune", () => openAutotune(), "Automatic control loop setting (C1800) with before/after and Undo")),
    tRow("Parameter backup", ovLink("Parameter backup", () => openBackup(), "Save the parameters to a file on the controller or load one")),
    tRow("Oscilloscope", ovLink("Oscilloscope window", () => openScopeWindow(), "The drives' oscilloscopes in their own window")),
    tRow("Drive", ovLink(drv.deviceType || "Drive overview", () => openDriveOverview(S.sel.drive), "Type plate, connectors, supply and the other axes of this drive")));

  body.appendChild(deGrid(state, act, motor, cur, lim, temp, loops, sc, comm, tools));
  deFinish(body, "Overview " + S.sel.label);
}

// --- limits ------------------------------------------------------------------------------------------------

let limitsTab = "motion";

function openLimits(tab) {
  if (!S.sel) return;
  limitsTab = tab || limitsTab;
  const body = dePage("limits", "Limits",
    "Values in a field take a new value with Enter (Esc undoes); plain values are read-only or write-protected in the current mode. Blue values are what the drive applies now (updated live).",
    [["motion", "Motion limit values", "Position, travel range switches, velocity, acceleration and torque limits"],
      ["current", "Current limitation", "Motor and drive currents, temperatures and loads; what limits the current now"]],
    limitsTab, openLimits);
  body.appendChild(limitsTab === "motion" ? motionLimits() : currentLimits());
  deFinish(body, limitsTab === "motion" ? "Motion limit values" : "Current limitation");
}

function motionLimits() {
  const posOn = () => bitOf("S-0-0055", 16);
  return deGrid(
    gb("Position limit values",
      tRow("Monitoring", deCheck({ idns: ["S-0-0055"], bit: 16, label: "Active", hint: "Position limit value monitoring (bit 4 of S-0-0055)" })),
      deValue({ idn: "S-0-0051", label: "Actual position", live: true }),
      deValue({ idn: "S-0-0049", label: "Positive position limit", enabled: posOn, hint: "used when the monitoring is active" }),
      deStatus({ idn: "S-0-0478", bit: 1, label: "Positive limit", on: "Exceeded", off: "Not exceeded", alarm: true }),
      deValue({ idn: "S-0-0050", label: "Negative position limit", enabled: posOn, hint: "used when the monitoring is active" }),
      deStatus({ idn: "S-0-0478", bit: 2, label: "Negative limit", on: "Exceeded", off: "Not exceeded", alarm: true })),
    gb("Travel range limit switches",
      tRow("Monitoring", deCheck({ idns: ["S-0-0532"], bit: 2, label: "Active", hint: "Travel range limit switches (bit 1 of S-0-0532; the inputs must be assigned in P-0-0300/P-0-0301)" })),
      tRow("Switch type", deRadios({ idns: ["S-0-0532"], mask: 1,
        options: [{ label: "N/O (24 V = exceeded)", bits: 0 }, { label: "N/C (0 V = exceeded)", bits: 1 }], hint: "Bit 0 of S-0-0532" })),
      tRow("Reaction", deRadios({ idns: ["S-0-0532"], mask: 4,
        options: [{ label: "Error", bits: 0 }, { label: "Warning (decelerate)", bits: 4 }], hint: "Bit 2 of S-0-0532" })),
      deStatus({ idn: "P-0-0222", bit: 1, label: "Input limit switch +", on: "24 V", off: "0 V" }),
      deStatus({ idn: "P-0-0222", bit: 2, label: "Input limit switch −", on: "24 V", off: "0 V" }),
      deStatus({ idn: "S-0-0478", bit: 4, label: "Positive switch", on: "Triggered", off: "Not triggered", alarm: true }),
      deStatus({ idn: "S-0-0478", bit: 8, label: "Negative switch", on: "Triggered", off: "Not triggered", alarm: true })),
    gb("Velocity limit values",
      deValue({ idn: "S-0-0091", label: "Bipolar limit value", prefix: "±" }),
      deValue({ idn: "S-0-0038", label: "Limit value positive" }),
      deValue({ idn: "S-0-0039", label: "Limit value negative" }),
      deValue({ idn: "P-0-0421.0.3", label: "In torque control: positive", hint: "Torque/force control with velocity limitation" }),
      deValue({ idn: "P-0-0421.0.4", label: "In torque control: negative", hint: "Torque/force control with velocity limitation" }),
      deValue({ idn: "P-0-0113", label: "Mechanical limit (axis)", prefix: "±" }),
      deValue({ idn: "S-0-0113", label: "Max. motor speed", prefix: "±" }),
      deValue({ idn: "S-0-0124", label: "Standstill window" })),
    gb("Acceleration and jerk",
      deValue({ idn: "S-0-0138", label: "Bipolar acceleration limit", prefix: "±" }),
      deValue({ idn: "P-0-0564", label: "Motor acceleration limit" }),
      deValue({ idn: "S-0-0349", label: "Bipolar jerk limit", prefix: "±" })),
    gb("Torque/force limit values",
      deValue({ idn: "S-0-0092", label: "Bipolar limit value", prefix: "±" }),
      deValue({ idn: "S-0-0082", label: "Limit value positive" }),
      deValue({ idn: "S-0-0083", label: "Limit value negative" }),
      deValue({ idn: "P-0-0109", label: "Peak limit value" }),
      deValue({ idn: "P-0-0442", label: "Effective limit positive", live: true }),
      deValue({ idn: "P-0-0443", label: "Effective limit negative", live: true }),
      deValue({ idn: "P-0-0444", label: "Effective peak value", live: true })),
    gb("Monitoring windows",
      deValue({ idn: "S-0-0159", label: "Following error window" }),
      deValue({ idn: "S-0-0057", label: "Position window" })),
  );
}

function currentLimits() {
  return deGrid(
    gb("Motor",
      deValue({ idn: "S-0-0109", label: "Motor peak current" }),
      deValue({ idn: "S-0-0111", label: "Motor current at standstill" }),
      deMeter({ idn: "S-0-0383", label: "Motor temperature", max: "S-0-0204", low: "S-0-0201", high: "S-0-0204",
        hint: "Yellow from the warning threshold, red at the shutdown threshold" }),
      deValue({ idn: "S-0-0201", label: "Temperature warning threshold" }),
      deValue({ idn: "S-0-0204", label: "Temperature shutdown threshold" }),
      deMeter({ idn: "P-0-0446", label: "Thermal motor load", low: "P-0-0468", high: 100 }),
      deValue({ idn: "P-0-0468", label: "Motor load prewarning threshold" })),
    gb("Drive (inverter)",
      deValue({ idn: "S-0-0110", label: "Drive peak current", readonly: true }),
      deValue({ idn: "S-0-0112", label: "Drive nominal current", readonly: true }),
      deMeter({ idn: "S-0-0384", label: "Heat sink temperature", max: 100, hint: "Scale 0–100 °C; the drive's own shutdown threshold is not shown here" }),
      deMeter({ idn: "P-0-0141", label: "Thermal drive load", low: "P-0-0441", high: 100 }),
      deValue({ idn: "P-0-0441", label: "Drive load warning threshold" })),
    gb("Current limitation active by",
      deStatus({ idn: "P-0-0445", bit: 256, label: "Drive temperature model", on: "Limits Imax", off: "Inactive", alarm: true }),
      deStatus({ idn: "P-0-0445", bit: 512, label: "Motor temperature model", on: "Limits Imax", off: "Inactive", alarm: true }),
      deStatus({ idn: "P-0-0445", bit: 2, label: "Motor overload", on: "Peak current reduced", off: "Inactive", alarm: true }),
      deStatus({ idn: "P-0-0445", bit: 1024, label: "Velocity", on: "Iq limited (field weakening)", off: "Inactive" }),
      deStatus({ idn: "P-0-0445", bit: 4, label: "Overload warning", on: "E2061 present", off: "No warning", warn: true })),
    gb("Effective values",
      deValue({ idn: "P-0-4046", label: "Effective peak current", live: true }),
      deValue({ idn: "P-0-0440", label: "Actual output current", live: true }),
      deValue({ idn: "S-0-0092", label: "Torque/force limit (bipolar)", prefix: "±" })),
  );
}

// --- master communication ------------------------------------------------------------------------------------

function openMasterComm() {
  if (!S.sel) return;
  const ax = currentAxis() || {};
  const drv = currentDrive() || {};
  const body = dePage("master communication", "Master communication",
    "EtherCAT (SoE). The EtherCAT master sets these values when it starts the bus, so they are shown read-only; only the watchdog can be changed here.");
  const errBits = [[8, "F4001 Bus synchronization failure"], [16, "F4002 Failure of a consumer connection"],
    [32, "F4003 Invalid communication phase shutdown"], [64, "F4004 Error during phase progression"],
    [128, "F4005 Error during phase regression"], [256, "F4006 Phase switching without ready signal"],
    [512, "F4009 Bus failure"], [1024, "F4009 PLC stop"], [2048, "F4009 Slave shutdown"],
    [4096, "F4017 Incorrect sequence during phase switching"], [8192, "F4019 Incorrect sequence upon phase start"]];
  const errs = errBits.map(([bit, text]) => deStatus({ idn: "S-0-0014", bit, label: text.slice(0, 5), on: text.slice(6), off: "–", alarm: true }));
  const opMode = (w, which) => {
    if (w === null) return "–";
    const n = which === "cw" ? ((w >> 8) & 3) | (((w >> 11) & 1) << 2) : (w >> 8) & 7;
    return n === 0 ? "Primary operation mode" : `Secondary operation mode ${n}`;
  };
  body.appendChild(deGrid(
    gb("Protocol and identity",
      deValue({ idn: "P-0-4089.0.1", label: "Protocol selection", readonly: true }),
      deValue({ idn: "P-0-4089.0.2", label: "Device name", readonly: true }),
      deValue({ idn: "S-0-1040", label: "Drive address", readonly: true }),
      deValue({ idn: "S-0-1042", label: "Topology index", readonly: true }),
      deText("EtherCAT address", ax.ethercat || "-", "From DRIVE Connect"),
      deText("EoE IP address", ax.ip || "-", "Set by the EtherCAT master (S-0-1020); from DRIVE Connect"),
      deText("MAC address", ax.mac || "-", "S-0-1019; from DRIVE Connect"),
      deText("Reached via", drv.interface || "-", "Interface DRIVE Connect uses")),
    gb("Interface state", { note: "Error bits stay set until the cause is gone and Clear error (C0500) has run." },
      deOut({ label: "EtherCAT state", idns: ["S-0-0014"], live: true, hint: "Bits 2-0 of S-0-0014",
        fn: () => { const w = deWord("S-0-0014"); const s = w & 7; return [ECAT_STATE[s] || "code " + s, s === 4 ? "good" : "warn"]; } }),
      deOut({ label: "Communication errors", idns: ["S-0-0014"], live: true, hint: "Bits 3-13 of S-0-0014",
        fn: () => { const n = errBits.filter(([b]) => deBit("S-0-0014", b)).length; return n ? [`${n} present`, "bad"] : ["None", "good"]; } }),
      deValue({ idn: "S-0-0029", label: "MDT error counter", live: true }),
      deValue({ idn: "P-0-4075", label: "Field bus watchdog" })),
    gb("Timing",
      deValue({ idn: "S-0-0001", label: "NC cycle time", readonly: true }),
      deValue({ idn: "S-0-0002", label: "Communication cycle time", readonly: true }),
      deValue({ idn: "S-0-0005", label: "Min. feedback acquisition time (T4min)", readonly: true }),
      deValue({ idn: "S-0-1007", label: "Feedback acquisition starting time", readonly: true })),
    gb("Control word (master → drive)",
      deValue({ idn: "S-0-0134", label: "Value", live: true }),
      deStatus({ idn: "S-0-0134", bit: 32768, label: "Drive On", on: "On", off: "Off" }),
      deStatus({ idn: "S-0-0134", bit: 16384, label: "Drive enable", on: "Enabled", off: "Not enabled" }),
      deStatus({ idn: "S-0-0134", bit: 8192, label: "Drive Halt", on: "Released (1)", off: "Halt (0)" }),
      deOut({ label: "Operation mode selected", idns: ["S-0-0134"], live: true, hint: "Bits 11/9/8 of S-0-0134 (ServoDrive profile)",
        fn: () => opMode(deWord("S-0-0134"), "cw") })),
    gb("Status word (drive → master)",
      deValue({ idn: "S-0-0135", label: "Value", live: true }),
      deOut({ label: "Ready for operation", idns: ["S-0-0135"], live: true, hint: "Bits 15/14 of S-0-0135",
        fn: () => { const r = ready("S-0-0135"); return [READY[r], "st-" + READY_SHORT[r]]; } }),
      deStatus({ idn: "S-0-0135", bit: 8192, label: "Drive error", on: "Class 1 error", off: "No error", alarm: true }),
      deStatus({ idn: "S-0-0135", bit: 4096, label: "Warning", on: "Class 2 warning", off: "No warning", warn: true }),
      deStatus({ idn: "S-0-0135", bit: 2048, label: "Message", on: "Class 3 message", off: "No message" }),
      deStatus({ idn: "S-0-0135", bit: 8, label: "Command values", on: "Drive follows them", off: "Drive ignores them" }),
      deOut({ label: "Actual operation mode", idns: ["S-0-0135"], live: true, hint: "Bits 10-8 of S-0-0135",
        fn: () => opMode(deWord("S-0-0135"), "sw") })),
    gb("Communication error bits", { wide: false }, ...errs),
    gb("Process data",
      deIdnList({ idn: "S-0-0024", label: "MDT (master → drive)", hint: "Configuration list of the MDT" }),
      deIdnList({ idn: "S-0-0016", label: "AT (drive → master)", hint: "Configuration list of the AT" }),
      deValue({ idn: "S-0-0186", label: "Max. MDT data length", readonly: true }),
      deValue({ idn: "S-0-0185", label: "Max. AT data length", readonly: true })),
  ));
  deFinish(body, "Master communication");
}
