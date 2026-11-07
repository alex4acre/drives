// SPDX-License-Identifier: MIT
// Drive Engineering pages built from the controls in de.js: Overview, Limits, Master communication.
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

// --- overview --------------------------------------------------------------------------------------------

let overviewTab = "device";

function openOverview(tab) {
  if (!S.sel) return;
  overviewTab = tab || overviewTab;
  const body = dePage("overview", "Overview", "",
    [["device", "Device", "Type plate, connectors, temperatures and loads"],
      ["axis", "Axis", "State, actual values, limits and scaling of the axis"]],
    overviewTab, openOverview);
  body.appendChild(overviewTab === "device" ? deviceTab() : axisTab());
  deFinish(body, null);
}

function deviceTab() {
  const drv = currentDrive() || {};
  const ax = currentAxis() || {};
  const plate = gb("Type plate",
    deValue({ idn: "S-0-1300.0.4", label: "Device", readonly: true }),
    deValue({ idn: "S-0-1300.0.11", label: "Order number", readonly: true }),
    deValue({ idn: "S-0-1300.0.12", label: "Serial number", readonly: true }),
    deValue({ idn: "S-0-0030", label: "Firmware", readonly: true }),
    deValue({ idn: "S-0-0141", label: "Motor", readonly: true }),
    deValue({ idn: "P-0-0190", label: "Operating hours", readonly: true }));

  // the connectors of a ctrlX DRIVE (manual Fig. 125) as a table: connector | function | values | open
  const conns = el("table", "de-conn");
  const head = el("tr");
  for (const h of ["Connector", "Function", "Values", ""]) head.appendChild(el("th", "", h));
  const thead = el("thead");
  thead.appendChild(head);
  const tbody = el("tbody");
  conns.append(thead, tbody);
  const valueCell = (items) => {
    const td = el("td");
    for (const it of items) {
      const span = el("span", "de-kv");
      span.append(el("span", "k", it.label + " "));
      if (it.text !== undefined) {
        span.append(el("output", "de-out", it.text));
        span.title = it.label + " (from DRIVE Connect)";
      } else {
        deUse(it.idn, it.live);
        const o = el("output", "de-out" + (it.live ? " live" : ""));
        const u = el("span", "de-unit");
        span.append(o, " ", u);
        span.title = `${it.idn}${it.live ? " – updated live" : ""}`;
        DE.controls.push({ update() {
          const p = DE.vals[full(it.idn)];
          if (!p) return;
          o.textContent = it.fn ? it.fn() : p.error ? "not readable" : fieldValue(p);
          u.textContent = it.fn ? "" : p.unit || "";
        } });
      }
      td.appendChild(span);
    }
    return td;
  };
  const rows = [
    ["XD01", "Mains connection", [{ idn: "S-0-1707.0.1", label: "DC bus (supply)", live: true }], ["Power supply", () => openLink("folder:Power supply")]],
    ["XD02", "DC bus connection", [{ idn: "S-0-0380", label: "DC bus voltage", live: true }], ["Power supply", () => openLink("folder:Power supply")]],
    ["XD03", "Motor", [{ idn: "S-0-0141", label: "Type" }, { idn: "S-0-0111", label: "Rated current" }, { idn: "S-0-0383", label: "Temperature", live: true }],
      ["Current limitation", () => openLimits("current")]],
    ["XG20", "Motor encoder", [{ idn: "S-0-0051", label: "Position", live: true }, { idn: "S-0-0040", label: "Velocity", live: true }],
      ["Encoder parameters", () => openLink("folder:Motor, drive mechanics, measuring systems")]],
    ["XF21/22", "Master communication (EtherCAT)", [
      { idn: "S-0-0014", label: "State", live: true, fn: () => { const w = deWord("S-0-0014"); return w === null ? "–" : ECAT_STATE[w & 7] || "code " + (w & 7); } },
      { label: "EtherCAT address", text: ax.ethercat || "-" }, { label: "EoE IP", text: ax.ip || "-" }],
      ["Master communication", () => openMasterComm()]],
    ["XG31", "Local I/Os", [], ["Local I/Os", () => openLink("folder:Local I/Os")]],
  ];
  for (const [id, fn, items, [linkText, open]] of rows) {
    const tr = el("tr");
    const tdOpen = el("td");
    const b = el("button", "linkbtn", linkText + " ›");
    b.title = `Open ${linkText}`;
    b.onclick = open;
    tdOpen.appendChild(b);
    tr.append(el("td", "mono", id), el("td", "", fn), valueCell(items), tdOpen);
    tbody.appendChild(tr);
  }
  const connGroup = gb("Connectors", { wide: true }, conns);

  const thermal = gb("Temperatures and loads",
    deMeter({ idn: "S-0-0383", label: "Motor temperature", max: "S-0-0204", low: "S-0-0201", high: "S-0-0204",
      hint: "Yellow from the warning threshold (S-0-0201), red at the shutdown threshold (S-0-0204)" }),
    deMeter({ idn: "P-0-0446", label: "Motor thermal load", low: "P-0-0468", high: 100, hint: "Yellow from the prewarning threshold (P-0-0468)" }),
    deValue({ idn: "S-0-0384", label: "Heat sink temperature", live: true }),
    deMeter({ idn: "P-0-0141", label: "Drive thermal load", low: "P-0-0441", high: 100, hint: "Yellow from the load warning threshold (P-0-0441, E2061)" }));

  const dc = gb("DRIVE Connect", { note: "How DRIVE Connect reaches this drive." },
    deText("Hardware", ax.hardware || "-", "From DRIVE Connect"),
    deText("Firmware", ax.firmware || "-", "From DRIVE Connect"),
    deText("Interface", drv.interface || "-", "Interface DRIVE Connect reaches the drive on"),
    deText("Protocol", drv.commProtocol || drv.driver || "-", "From DRIVE Connect"),
    deText("MAC", ax.mac || "-", "From DRIVE Connect"));
  return deGrid(connGroup, plate, dc, thermal);   // connectors full width on top, then pairs
}

function axisTab() {
  const st = () => S.status[key(S.sel.drive, S.sel.sub)] || {};
  const state = gb("State",
    deOut({ label: "Axis state", idns: ["P-0-0115"], live: true, hint: "Bits 15/14 of P-0-0115",
      fn: () => { const r = ready("P-0-0115"); return [READY[r], "st-" + READY_SHORT[r]]; } }),
    deStatus({ idn: "P-0-0115", bit: 8192, label: "Error", on: "Error present (class 1)", off: "No error", alarm: true }),
    deStatus({ idn: "P-0-0115", bit: 4, label: "Warning", on: "Warning present (class 2)", off: "No warning" }),
    deStatus({ idn: "P-0-0115", bit: 16, label: "Drive Halt", on: "Active, axis at standstill", off: "Not active" }),
    deOut({ label: "Diagnosis", idns: ["P-0-0115"], live: true, hint: "Current diagnosis (S-0-0095)",
      fn: () => { const d = (st().diagnosis || {}); return [`${d.number || ""} ${d.text || ""}`.trim() || "–", st().error ? "bad" : ""]; } }),
    deOut({ label: "Drive mode", idns: ["S-0-0424"], live: true, hint: "S-0-0424: 0 OM, 1 CM, 2 PM",
      fn: () => MODE_TEXT[parseInt(val("S-0-0424"), 10)] || val("S-0-0424") }),
    deStatus({ idn: "S-0-0403", bit: 1, label: "Position", on: "Homed (absolute reference)", off: "Relative (not homed)", hint: "Reference encoder" }));

  const act = gb("Actual values",
    deValue({ idn: "S-0-0051", label: "Position", live: true }),
    deValue({ idn: "S-0-0040", label: "Velocity", live: true }),
    deValue({ idn: "S-0-0084", label: "Torque/force", live: true }),
    deValue({ idn: "P-0-0440", label: "Output current", live: true }),
    deValue({ idn: "S-0-0380", label: "DC bus voltage", live: true }));

  const op = gb("Operation",
    deValue({ idn: "S-0-0032", label: "Primary operation mode", readonly: true }),
    deValue({ idn: "S-0-0142", label: "Application type", readonly: true }));

  const lim = gb("Limits", { link: ["Limits", () => openLimits("motion"), "Open the motion limit values"] },
    deStatus({ idn: "S-0-0055", bit: 16, label: "Position limits", on: "Monitored", off: "Not monitored", live: false }),
    deValue({ idn: "S-0-0049", label: "Positive position limit", readonly: true }),
    deValue({ idn: "S-0-0050", label: "Negative position limit", readonly: true }),
    deValue({ idn: "S-0-0091", label: "Max. velocity", prefix: "±", readonly: true }),
    deValue({ idn: "S-0-0092", label: "Torque/force limit", prefix: "±", readonly: true }));

  const sc = gb("Scaling", { link: ["Scaling", () => openScaling(), "Open the scaling dialog"] },
    deOut({ label: "Position", idns: ["S-0-0076"], fn: () => scaling(deWord("S-0-0076"), "position") }),
    deOut({ label: "Velocity", idns: ["S-0-0044"], fn: () => scaling(deWord("S-0-0044"), "velocity") }),
    deValue({ idn: "S-0-0103", label: "Modulo value", readonly: true }),
    deValue({ idn: "S-0-0123", label: "Feed constant", readonly: true }));
  return deGrid(state, act, lim, sc, op);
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
      deStatus({ idn: "P-0-0445", bit: 4, label: "Overload warning", on: "E2061 present", off: "No warning", alarm: true })),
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
      deStatus({ idn: "S-0-0135", bit: 4096, label: "Warning", on: "Class 2 warning", off: "No warning" }),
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
