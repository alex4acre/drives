// SPDX-License-Identifier: MIT
// Drive Engineering tools: Commissioning (the essential parameters in one page, or step by step), Parameter backup
// (save / load parameter files through DRIVE Connect) and the drive Oscilloscope. Built from the controls in de.js.
//
// Commissioning: the parameters that are usually set by hand when an axis is put into operation (motor for
//   non-Rexroth motors, brake, mechanics, scaling, polarity, limits, loops, homing, error reaction). A row whose
//   parameter differs from its default (in P-0-0013) is tagged "changed". The bits:
//   P-0-0525 brake: 0 type (0 self-holding / applied at 0 V, 1 electrically clamping / closed at 24 V), 1 principle
//            (0 servo brake, 1 main drive brake), 2 holding brake present. Bits 7-0 writable in PM only; Rexroth
//            motors with encoder memory set bits 0, 2, 3 themselves
//   S-0-0147 homing: 0 direction (0 positive, 1 negative), 3 encoder (0 encoder 1, 1 encoder 2)
//   S-0-0403 position status: 0 reference encoder, 1 motor encoder, 2 external encoder homed
// Motor detection (first step): P-0-4014 bit 10 = the motor has an encoder data memory. The drive then loads motor,
//   motor encoder and brake data itself at boot and every time it enters OM (phase 4); rows it sets are tagged
//   "motor memory" and locked unless "Edit motor-memory values" is on, the Motor step is skipped. S-0-1300.20.4 =
//   motor in the memory, S-0-0141 = motor the parameters are for (they differ: F2008, clearing it runs C0700 unless
//   P-0-0556 bit 3). Load defaults sets P-0-4090 first (app/core.py load_defaults): 0x0000 C0700, 0x0001 C0750.
// Backup: DRIVE Connect 4.6.3 export-parameter (All | Backup) and import-parameter (file, set 0..2); "Modified" is an
//   Backup export filtered by P-0-0013 in the app (an All export fails on the XCS2 at P-0-3908.10.3). Files stay in DRIVE Connect's folder of the active configuration.
// Oscilloscope (reference book 0x2BC0..0x2BCA, read on the XCS2 2026-11-07):
//   P-0-0023/0024/0147/0148 signal of channel 1-4 (an IDN of P-0-0149), lists P-0-0021/0022/0145/0146 (4-byte hex,
//   raw values of the signal: scaled with the signal's decimals here), P-0-0031 time resolution (µs), P-0-0032 values
//   to record, P-0-0026 trigger signal (S-0-0000 = none: start refused), P-0-0027 level, P-0-0030 edge (0 rising,
//   1 falling, 2 equal), P-0-0033 values after the trigger, P-0-0150 valid values, P-0-0028 control (bit 0 start),
//   P-0-0029 status (0 recording, 1 trigger armed, 2 internal trigger, 3 trigger done, 4 values ready, 7 trigger error)
// Uses dePage/gb/deValue/... from de.js, listOf/statusRows from pages-drive.js, val/ready/READY/MODE_TEXT from pages.js.

"use strict";

// a box shown open (pages whose boxes hold buttons or few parameters)
function deOpenBox(f) {
  f.classList.remove("folded");
  const b = f.querySelector(".gb-fold");
  if (b) b.setAttribute("aria-expanded", "true");
  return f;
}

// tag a row "changed" when one of its parameters is in P-0-0013 (differs from its default)
function deChanged(tr, idns) {
  const tag = el("span", "de-tag");
  tag.hidden = true;
  tr.querySelector("th").append(" ", tag);
  DE.controls.push({ update() {
    const p = DE.vals[full("P-0-0013")];
    if (!p || p.error) { tag.hidden = true; return; }
    const set = new Set(listOf("P-0-0013").map(full));
    const on = idns.some((i) => set.has(full(i)));
    tag.hidden = !on;
    tag.textContent = "changed";
    tag.title = "Differs from its default value (listed in P-0-0013)";
  } });
  return tr;
}

// deValue with the "changed" tag
const cv = (o) => deChanged(deValue(o), [o.idn]);

// a button that runs a drive command (Cxxxx); confirmText asks first
function deCommand(idn, text, hint, confirmText) {
  const b = el("button", "btn", text);
  b.title = hint;
  b.onclick = async () => {
    if (confirmText && !window.confirm(confirmText)) return;
    b.disabled = true;
    try {
      const r = await api("POST", axisUrl(S.sel.drive, S.sel.sub) + "/commands/" + encodeURIComponent(full(idn)));
      const d = r.diagnosis || {};
      banner(`${text}: ${r.result}` + (d.number ? ` – ${d.number} ${d.text}` : ""), r.result === "done");
    } catch (e) {
      banner(`${text}: ${e.message}`);
    } finally {
      b.disabled = false;
      pollStatus();
      fillPage([...DE.idns]);
    }
  };
  return b;
}

// a button that POSTs to an axis action (path below the axis URL); confirmText asks first, when() enables it
function deAction(text, path, body, hint, confirmText, when, whenHint) {
  const b = el("button", "btn", text);
  let busy = false;
  b.onclick = async () => {
    if (confirmText && !window.confirm(typeof confirmText === "function" ? confirmText() : confirmText)) return;
    busy = true;
    b.disabled = true;
    try {
      const r = await api("POST", axisUrl(S.sel.drive, S.sel.sub) + path, body);
      const d = r.diagnosis || {};
      banner(`${text}: ${r.result}` + (d.number ? ` – ${d.number} ${d.text}` : ""), r.result === "done");
    } catch (e) {
      banner(`${text}: ${e.message}`);
    } finally {
      busy = false;
      await pollStatus();
      fillPage([...DE.idns]);
    }
  };
  DE.controls.push({ update() {
    const off = when && !when();
    b.disabled = busy || !!off;
    b.title = off ? (typeof whenHint === "function" ? whenHint() : whenHint) : hint;
  } });
  return b;
}

const linkTo = (text, fn, hint) => {
  const a = el("button", "linkbtn", text + " ›");
  a.title = hint || text;
  a.onclick = fn;
  return a;
};

// --- commissioning ------------------------------------------------------------------------------------------

const MODE_NAME = (m) => MODE_TEXT[m] || "–";
const axisSt = () => (S.sel && S.status[key(S.sel.drive, S.sel.sub)]) || {};
const inCM = () => parseIntText(val("S-0-0424")) === 1;

// --- motor with encoder data memory (P-0-4014 bit 10) ---
const motorMem = () => deBit("P-0-4014", 0x400);          // true / false / null (not read yet)
let commEditAxis = null;                                    // "Edit motor-memory values" is on for this axis only
const commEdit = () => !!S.sel && commEditAxis === key(S.sel.drive, S.sel.sub);
const memFree = () => motorMem() !== true || commEdit();
const MEM_HINT = "Set by the drive from the motor's encoder data memory: switch on “Edit motor-memory values” in Motor detection to change it";

// a row whose value the motor's encoder memory sets: tagged "motor memory" and locked unless edited anyway
function deMem(tr) {
  const tag = el("span", "de-tag mem", "motor memory");
  tag.hidden = true;
  tag.title = "Set by the drive from the motor's encoder data memory (P-0-4014 bit 10)";
  tr.querySelector("th").append(" ", tag);
  DE.controls.push({ update() { tag.hidden = motorMem() !== true; } });
  return tr;
}
const mv = (o) => deMem(cv(Object.assign({ enabled: memFree, hint: MEM_HINT }, o)));

// a box that comes from the motor's encoder memory: tag in its title
function deMemBox(f) {
  const tag = el("span", "de-tag mem", "from motor memory");
  tag.hidden = true;
  tag.title = "The drive loads these values from the motor's encoder data memory; step by step skips this section";
  f.querySelector("legend").append(tag);
  DE.controls.push({ update() { tag.hidden = motorMem() !== true; } });
  return f;
}

function motorResult() {
  const mem = motorMem();
  if (mem === null) return "…";
  const diag = String(val("S-0-0095") || "").trim();
  const noAuto = deBit("P-0-0556", 8);
  if (/^F2008/.test(diag)) {
    return [noAuto ? "Motor changed (F2008): Clear error, then Load controller values (auto-load is off)"
      : "Motor changed (F2008): Clear error loads the new motor's controller values", "warn"];
  }
  if (!mem) return ["No encoder memory: enter the motor and brake data in the next steps", "warn"];
  const inMem = String(val("S-0-1300.20.4") || "").trim();
  const cfg = String(val("S-0-0141") || "").trim();
  if (inMem && cfg && inMem !== cfg) return ["Another motor than configured: Re-read motor, then Clear error", "warn"];
  return ["Loaded from the motor's encoder memory", "good"];
}

function memEditSwitch() {
  const lab = el("label", "de-radio");
  const inp = el("input");
  inp.type = "checkbox";
  inp.id = "mem-edit";
  inp.checked = commEdit();
  inp.onchange = () => { commEditAxis = inp.checked ? key(S.sel.drive, S.sel.sub) : null; deUpdate(); };
  lab.append(inp, " Edit motor-memory values");
  DE.controls.push({ update() {
    inp.disabled = motorMem() !== true;
    lab.title = inp.disabled ? "Only for motors with an encoder data memory"
      : "Unlocks the values the drive takes from the motor's encoder memory (the drive overwrites them again when it starts or enters OM)";
  } });
  return lab;
}

const reread = () => deAction("Re-read motor (PM → OM)", "/reread-motor", undefined,
  "Switches to PM and back to OM (P-0-0504, then S-0-0422): entering OM the drive reads the motor's encoder memory again",
  () => `Re-read motor switches ${S.sel.label} to PM and back to OM; the drive then reads the motor's encoder memory again.\n\nThe control (master communication) sees the mode change. Re-read now?`,
  () => { const st = axisSt(); return !!st.online && st.state !== "AF" && st.state !== "AH"; },
  () => { const st = axisSt(); return st.online ? `Not while drive enable is on (${st.state}): switch it off first` : "Axis not readable"; });

const motorValues = () => deAction("Load controller values (C0700)", "/load-defaults", { kind: "motor" },
  "Loads the motor's default controller values from its encoder memory (P-0-4090 = 0x0000, S-0-0262 C0700)",
  () => `Load controller values sets the current, velocity and position loop of ${S.sel.label} to the motor's defaults from its encoder memory.\n\nYour tuned gains are lost. Load now?`,
  () => motorMem() === true, "Only for motors with an encoder data memory");

const COMM_STEPS = [
  { id: "detect", title: "Motor detection", hint: "Does the motor bring its own data (encoder data memory)? Decides which steps follow",
    box: () => { deUse(["S-0-0095", "S-0-0141", "S-0-1300.20.4"], true); return gb("Motor detection", { note: "Rexroth motors with an encoder data memory (MS2N, MS2S, MSK, …) bring their motor, motor encoder and brake data: the drive reads it when it starts and every time it enters OM. Then the Motor step is skipped and those values are locked. Third-party motors and motors without memory need the Motor and Holding brake steps." },
      ...statusRows("P-0-4014", [[0x400, "Encoder data memory"]], { on: "Available", off: "Not available", live: false }),
      deOut({ label: "Result", idns: ["P-0-4014"], fn: motorResult, hint: "From P-0-4014 bit 10, S-0-1300.20.4, S-0-0141 and the diagnosis (S-0-0095)" }),
      deValue({ idn: "S-0-1300.20.4", label: "Motor in the encoder memory", readonly: true }),
      deValue({ idn: "S-0-0141", label: "Motor the parameters are for", readonly: true }),
      deValue({ idn: "P-0-3100", label: "Memory data version", readonly: true }),
      deValue({ idn: "S-0-0602.10.1", label: "Motor encoder type", readonly: true }),
      deOut({ label: "Clear F2008 loads values", idns: ["P-0-0556"], hint: "P-0-0556 bit 3: clearing F2008 (motor type changed) runs C0700",
        fn: () => (deBit("P-0-0556", 8) ? "No (P-0-0556 bit 3 set)" : "Yes") }),
      tRow("Read again", reread(), "The drive reads the encoder memory entering OM"),
      tRow("Controller values", motorValues(), "Overwrites the loop gains"),
      tRow("Locked values", memEditSwitch(), "Rows tagged “motor memory”")); } },
  { id: "start", title: "Start", hint: "Check the mode, make a backup, load factory settings if the axis's history is unknown",
    box: () => gb("Start", { note: "Scaling, motor, encoder and most brake settings can only be changed in CM or PM: switch with the CM/PM buttons at the top. Factory settings load in CM only." },
      deOut({ label: "Mode", idns: ["S-0-0424"], live: true, hint: "S-0-0424 (0 OM, 1 CM, 2 PM)",
        fn: () => { const m = parseIntText(val("S-0-0424")); return m === null ? "–" : MODE_NAME(m); } }),
      deOut({ label: "Axis state", idns: ["P-0-0115"], live: true, hint: "Bits 15/14 of P-0-0115",
        fn: () => { const r = ready("P-0-0115"); return r === null ? "–" : READY[r]; } }),
      tRow("Backup first", linkTo("Parameter backup", () => openBackup(), "Save the parameters of this axis before changing them"),
        "Save the current parameters to a file on the controller first"),
      tRow("Factory settings", deAction("Load factory settings (C0750)", "/load-defaults", { kind: "factory" },
        "Resets every parameter of this axis to its factory value (P-0-4090 = 0x0001, S-0-0262 C0750)",
        () => `Load factory settings resets ALL parameters of ${S.sel.label} to factory values.\n\nScaling, limits, motor, encoder, brake and communication settings are lost. Make a backup first.\n\nLoad factory settings now?`,
        inCM, "Only in CM: switch to CM with the button at the top"),
        "Only when the axis's history is unknown: everything is reset")) },
  { id: "motor", title: "Motor", mem: true, hint: "Motor data: from the encoder memory, or from the data sheet of a third-party motor",
    box: () => deMemBox(gb("Motor", { note: "Motors with an encoder data memory: the drive sets these values (tagged “motor memory”). A third-party motor needs every value from its data sheet. MSK motors: set the cooling type." },
      deValue({ idn: "S-0-0141", label: "Motor type", readonly: true }),
      mv({ idn: "P-0-4014", label: "Type of construction" }),
      mv({ idn: "S-0-0109", label: "Peak current" }),
      mv({ idn: "S-0-0111", label: "Rated current" }),
      mv({ idn: "S-0-0113", label: "Maximum velocity" }),
      mv({ idn: "P-0-0051", label: "Torque/force constant" }),
      mv({ idn: "P-0-0018", label: "Pole pairs / pole pair distance" }),
      mv({ idn: "P-0-0510", label: "Rotor inertia" }),
      mv({ idn: "P-0-4048", label: "Stator resistance" }),
      mv({ idn: "P-0-4016", label: "Direct-axis inductance" }),
      mv({ idn: "P-0-4017", label: "Quadrature-axis inductance" }),
      cv({ idn: "P-0-0640", label: "Cooling type" }))) },
  { id: "brake", title: "Holding brake", hint: "Brake present, its type and torque; safety-relevant for vertical axes",
    box: () => gb("Holding brake", { note: "P-0-0525 bits 0-7 can only be written in PM. Rexroth motors with an encoder data memory set bits 0, 2 and 3 themselves. Check the brake on vertical axes." },
      deMem(deChanged(tRow("Holding brake", deCheck({ idns: ["P-0-0525"], bit: 4, label: "Present", when: memFree, hint: "Bit 2 of P-0-0525: a motor or external holding brake is controlled by the drive" })), ["P-0-0525"])),
      deMem(tRow("Brake type", deRadios({ idns: ["P-0-0525"], mask: 1, when: memFree, hint: "Bit 0 of P-0-0525",
        options: [{ label: "Self-holding (applied at 0 V)", bits: 0 }, { label: "Electrically clamping (closed at 24 V)", bits: 1 }] }))),
      tRow("Applied", deRadios({ idns: ["P-0-0525"], mask: 2, hint: "Bit 1 of P-0-0525",
        options: [{ label: "At once (servo brake)", bits: 0 }, { label: "At standstill (main drive brake)", bits: 2 }] })),
      mv({ idn: "P-0-0540", label: "Nominal brake torque" }),
      deValue({ idn: "P-0-0539", label: "Brake status word", live: true })) },
  { id: "mechanics", title: "Encoder and mechanics", hint: "Encoder type, gear ratio, feed constant, load inertia",
    box: () => gb("Encoder and mechanics", { link: ["Measuring systems", () => openMeasuring(), "Encoder dialog: evaluation, gearbox, monitoring"],
      note: "Gear and feed constant decide the position scaling at the load. A realistic load inertia (P-0-4010) gives the automatic control loop setting better values." },
      deValue({ idn: "S-0-0277", label: "Encoder 1 properties", readonly: true }),
      deValue({ idn: "S-0-0378", label: "Absolute range, encoder 1", readonly: true }),
      cv({ idn: "S-0-0121", label: "Gear: motor revolutions" }),
      cv({ idn: "S-0-0122", label: "Gear: output revolutions" }),
      cv({ idn: "S-0-0123", label: "Feed constant" }),
      cv({ idn: "P-0-0121", label: "Encoder 1 gearbox: mechanical side" }),
      cv({ idn: "P-0-0122", label: "Encoder 1 gearbox: encoder side" }),
      cv({ idn: "P-0-4010", label: "Load inertia" })) },
  { id: "scaling", title: "Scaling and polarity", hint: "Units of position, velocity, acceleration; direction of motion",
    box: () => gb("Scaling and polarity", { link: ["Scaling", () => openScaling(), "Scaling dialog: every unit, preferred or parameter scaling"],
      note: "Scaling can only be changed in CM. Polarity inverts position, velocity and torque together." },
      deChanged(deOut({ label: "Position", idns: ["S-0-0076"], fn: () => scaling(deWord("S-0-0076"), "position"), hint: "S-0-0076" }), ["S-0-0076"]),
      deChanged(deOut({ label: "Velocity", idns: ["S-0-0044"], fn: () => scaling(deWord("S-0-0044"), "velocity"), hint: "S-0-0044" }), ["S-0-0044"]),
      deChanged(deOut({ label: "Acceleration", idns: ["S-0-0160"], fn: () => scaling(deWord("S-0-0160"), "acceleration"), hint: "S-0-0160" }), ["S-0-0160"]),
      deChanged(tRow("Polarity", deCheck({ idns: ["S-0-0055", "S-0-0043", "S-0-0085"], bit: 1, label: "Inverted",
        hint: "Bit 0 of S-0-0055 (position), S-0-0043 (velocity), S-0-0085 (torque/force)" })), ["S-0-0055", "S-0-0043", "S-0-0085"]),
      tRow("Travel limits", deCheck({ idns: ["S-0-0055"], bit: 16, label: "Position limits active", hint: "Bit 4 of S-0-0055: S-0-0049/S-0-0050 are monitored" }))) },
  { id: "limits", title: "Limits and monitoring", hint: "Velocity, acceleration, torque, travel range, windows",
    box: () => gb("Limits and monitoring", { link: ["Limits", () => openLimits(), "Motion limit values and current limitation"] },
      cv({ idn: "S-0-0091", label: "Velocity limit" }),
      cv({ idn: "S-0-0138", label: "Acceleration limit" }),
      cv({ idn: "S-0-0092", label: "Torque/force limit", prefix: "±" }),
      deValue({ idn: "P-0-4046", label: "Active peak current", readonly: true }),
      cv({ idn: "S-0-0049", label: "Travel range, positive" }),
      cv({ idn: "S-0-0050", label: "Travel range, negative" }),
      cv({ idn: "S-0-0159", label: "Following error window" }),
      cv({ idn: "S-0-0057", label: "Position window" }),
      cv({ idn: "S-0-0124", label: "Standstill window" })) },
  { id: "loops", title: "Control loops", hint: "Current, velocity and position controller",
    box: () => gb("Control loops", { link: ["Drive control loops", () => openLoops(), "Velocity and position loop, filters"],
      note: "The current loop comes from the motor data: leave it. Start with the velocity loop, then the position loop (Kv). Load controller values (Motor detection) resets all of them to the motor's defaults." },
      mv({ idn: "S-0-0106", label: "Current loop: gain" }),
      mv({ idn: "S-0-0107", label: "Current loop: integral time" }),
      cv({ idn: "S-0-0100", label: "Velocity loop: gain" }),
      cv({ idn: "S-0-0101", label: "Velocity loop: integral time" }),
      cv({ idn: "P-0-0004", label: "Velocity loop: filter time" }),
      cv({ idn: "S-0-0104", label: "Position loop: Kv" })) },
  { id: "homing", title: "Position reference", hint: "Homed state, homing settings, set absolute position",
    box: () => gb("Position reference", { note: "Absolute encoder: move to the reference position, enter the offset (S-0-0177) and run Set absolute position. Drive-controlled homing (C0600) moves the axis: run it from the parameter list (S-0-0148)." },
      ...statusRows("S-0-0403", [[1, "Reference encoder homed"], [2, "Motor encoder homed"], [4, "External encoder homed"]], { on: "Yes", off: "No" }),
      deChanged(tRow("Homing direction", deRadios({ idns: ["S-0-0147"], mask: 1, hint: "Bit 0 of S-0-0147",
        options: [{ label: "Positive", bits: 0 }, { label: "Negative", bits: 1 }] })), ["S-0-0147"]),
      tRow("Homing encoder", deRadios({ idns: ["S-0-0147"], mask: 8, hint: "Bit 3 of S-0-0147",
        options: [{ label: "Encoder 1", bits: 0 }, { label: "Encoder 2", bits: 8 }] })),
      cv({ idn: "S-0-0150", label: "Reference offset" }),
      cv({ idn: "S-0-0052", label: "Home offset" }),
      cv({ idn: "S-0-0177", label: "Absolute position offset" }),
      tRow("Absolute encoder", deCommand("S-0-0447", "Set absolute position (C0300)",
        "Sets the actual position of an absolute encoder to S-0-0177 (S-0-0447, C0300); the axis does not move"))) },
  { id: "errors", title: "Error reaction and supply", hint: "What the drive does on an error; DC bus and braking resistor",
    box: () => gb("Error reaction and supply", { link: ["Power supply", () => openPower(), "Mains, DC bus, braking resistor"] },
      cv({ idn: "P-0-0119", label: "Best possible shutdown" }),
      cv({ idn: "S-0-0273", label: "Max. drive-off delay" }),
      cv({ idn: "P-0-0117", label: "External error reaction" }),
      cv({ idn: "P-0-0860", label: "Supply configuration" }),
      cv({ idn: "P-0-0114", label: "DC bus undervoltage threshold" }),
      cv({ idn: "P-0-0833", label: "Braking resistor threshold" })) },
  { id: "finish", title: "Finish", hint: "Save the parameters in the drive's memory and make a backup",
    box: () => gb("Finish", { note: "Save to drive memory keeps the values after power off (S-0-0264, C2200). Then save a backup file on the controller." },
      deOut({ label: "Changed parameters", idns: ["P-0-0013"], hint: "Parameters that differ from their default (P-0-0013)",
        fn: () => String(listOf("P-0-0013").length) }),
      tRow("Drive memory", deCommand("S-0-0264", "Save to drive memory (C2200)",
        "Stores the current parameters in the drive's non-volatile memory (S-0-0264, C2200)")),
      tRow("Backup", linkTo("Parameter backup", () => openBackup(), "Save the parameters to a file on the controller"))) },
];

let commTab = "page";
let commStep = 0;

function openCommissioning(tab) {
  if (!S.sel) return;
  commTab = tab || commTab;
  const body = dePage("commissioning", "Commissioning",
    "The parameters that are usually set by hand when an axis is put into operation. Rows marked “changed” differ from their default value.",
    [["page", "All sections", "Every section on one page; open a box to read its parameters"],
      ["steps", "Step by step", "One section at a time, in commissioning order"]],
    commTab, openCommissioning);
  if (commTab === "page") {
    body.appendChild(deGrid(...COMM_STEPS.map((s) => s.box())));
  } else {
    commStep = Math.max(0, Math.min(commStep, COMM_STEPS.length - 1));
    const step = COMM_STEPS[commStep];
    const last = COMM_STEPS.length - 1;
    // a step whose values all come from the motor's encoder memory is skipped by Back / Next (still clickable)
    const skip = (i) => !!COMM_STEPS[i].mem && motorMem() === true && !commEdit();
    const go = (dir) => { let i = commStep + dir; while (i > 0 && i < last && skip(i)) i += dir; return i; };
    const nav = el("nav", "de-steps");
    nav.setAttribute("aria-label", "Commissioning steps");
    const list = el("ol", "de-steplist");
    COMM_STEPS.forEach((s, i) => {
      const li = el("li", i === commStep ? "on" : i < commStep ? "done" : "");
      const b = el("button", "linkbtn", `${i + 1}. ${s.title}`);
      if (i === commStep) b.setAttribute("aria-current", "step");
      b.onclick = () => { commStep = i; openCommissioning("steps"); };
      li.appendChild(b);
      list.appendChild(li);
      DE.controls.push({ update() {
        li.classList.toggle("skip", skip(i));
        b.title = s.hint + (skip(i) ? " (from the motor's encoder memory: Next skips it)" : "");
      } });
    });
    nav.appendChild(list);
    const bar = el("div", "de-stepbar");
    const back = el("button", "btn", "‹ Back");
    back.disabled = commStep === 0;
    back.onclick = () => { commStep = go(-1); openCommissioning("steps"); };
    const next = el("button", "btn primary", commStep === last ? "Done" : "Next ›");
    next.onclick = () => { commStep = commStep < last ? go(1) : 0; openCommissioning("steps"); };
    DE.controls.push({ update() {
      back.title = commStep ? "Previous step: " + COMM_STEPS[go(-1)].title : "This is the first step";
      next.title = commStep < last ? "Next step: " + COMM_STEPS[go(1)].title : "Back to the first step";
    } });
    bar.append(back, el("span", "de-stepinfo", `Step ${commStep + 1} of ${COMM_STEPS.length}: ${step.hint}`), next);
    body.append(nav, deGrid(deOpenBox(step.box())), bar);
  }
  deUse(["P-0-0013", "P-0-4014"]);     // outside every box: always read (the "changed" tags, motor memory)
  deFinish(body, "Commissioning");
}

// --- parameter backup ----------------------------------------------------------------------------------------

const KIND_TEXT = { all: "All parameters", backup: "Backup parameters", modified: "Modified parameters" };
const fmtTime = (s) => (s ? new Date(s * 1000).toLocaleString() : "–");

function openBackup() {
  if (!S.sel) return;
  const body = dePage("backup", "Parameter backup",
    "Save this axis's parameters to a file on the controller, or load a file into it. The files are kept in DRIVE Connect's folder of the active configuration.");
  const gen = P.gen;
  const { drive, sub } = S.sel;
  const url = axisUrl(drive, sub);

  // save
  const name = el("input", "de-box");
  name.id = "bk-name";
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
  name.value = `${S.sel.label}-${stamp}`.replace(/[^A-Za-z0-9._ -]/g, "_");
  name.title = "File name (letters, digits, '.', '_', '-', spaces); .par is added";
  const kinds = el("div", "de-radios");
  for (const [k, hint] of [["all", "Every parameter of the axis"],
    ["backup", "The parameters the drive lists for a backup (S-0-0192): what is needed to restore it"],
    ["modified", "Only the parameters that differ from their default (P-0-0013)"]]) {
    const lab = el("label", "de-radio");
    const r = el("input");
    r.type = "radio";
    r.name = "bk-kind";
    r.value = k;
    r.checked = k === "backup";
    lab.append(r, " " + KIND_TEXT[k]);
    lab.title = hint;
    kinds.appendChild(lab);
  }
  const save = el("button", "btn primary", "Save to the controller");
  save.id = "bk-save";
  save.title = "Exports the parameters through DRIVE Connect (export-parameter) into a file on the controller";
  const prog = el("progress");
  prog.max = 100;
  prog.value = 0;
  const progText = el("output", "de-out");
  const progBox = el("div", "de-progress");
  progBox.append(prog, progText);

  // load
  const fileSel = el("select", "de-select");
  fileSel.id = "bk-file";
  fileSel.title = "The parameter file to load";
  const setSel = el("select", "de-select");
  setSel.id = "bk-set";
  for (const i of [0, 1, 2]) {
    const o = el("option", "", i === 0 ? "Parameter set 0 (normal)" : `Parameter set ${i}`);
    o.value = String(i);
    setSel.appendChild(o);
  }
  setSel.title = "The parameter set the file is loaded into (set 0 unless parameter set switching is used)";
  const load = el("button", "btn", "Load into the drive");
  load.id = "bk-load";
  load.title = "Loads the file into this axis through DRIVE Connect (import-parameter); it overwrites the axis's parameters";

  // files
  const table = el("table", "de-conn");
  table.id = "bk-files";
  const thead = el("thead");
  const hr = el("tr");
  for (const h of ["File", "Content", "Parameters", "Device", "Motor", "Saved"]) hr.appendChild(el("th", "", h));
  thead.appendChild(hr);
  const tbody = el("tbody");
  table.append(thead, tbody);

  let files = [];
  async function refreshFiles() {
    try {
      files = await api("GET", "/parfiles");
    } catch (e) {
      banner("Parameter files: " + e.message);
      return;
    }
    if (gen !== P.gen) return;
    tbody.replaceChildren();
    if (!files.length) {
      const r = el("tr");
      const td = el("td", "muted", "No parameter files on the controller yet");
      td.colSpan = 6;
      r.appendChild(td);
      tbody.appendChild(r);
    }
    for (const f of files) {
      const r = el("tr");
      const nm = el("td", "mono", f.name);
      nm.title = `${f.name}, ${Math.round(f.size / 1024)} kB` + (f.drive ? `\nSaved from ${f.drive} ${f.sub}` : "");
      r.append(nm, el("td", "", KIND_TEXT[f.kind] || "–"), el("td", "", f.error ? "not readable" : String(f.count ?? "–")),
        el("td", "mono", (f.device || "").split("-").slice(0, 2).join("-") || "–"), el("td", "mono", f.motor || "–"),
        el("td", "", f.created ? new Date(f.created).toLocaleString() : fmtTime(f.modified)));
      if (f.device) r.cells[3].title = f.device;
      r.onclick = () => { fileSel.value = f.name; };
      tbody.appendChild(r);
    }
    const cur = fileSel.value;
    fileSel.replaceChildren(...files.map((f) => { const o = el("option", "", f.name); o.value = f.name; return o; }));
    if (files.some((f) => f.name === cur)) fileSel.value = cur;
    load.disabled = !files.length || running;
  }

  let running = false;
  function showJob(j) {
    running = j.state === "running";
    save.disabled = running;
    load.disabled = running || !files.length;
    prog.hidden = j.state === "idle";
    prog.value = j.progress || 0;
    const what = j.action === "load" ? `Loading ${j.file} into set ${j.set}` : j.action === "backup" ? `Saving ${j.file} (${KIND_TEXT[j.kind] || j.kind})` : "";
    progText.textContent = j.state === "idle" ? "No backup or load since the app started"
      : j.state === "running" ? `${what}: ${j.progress || 0} %${j.info ? " – " + j.info : ""}`
        : j.state === "done" ? `${what}: done${j.count !== undefined ? `, ${j.count} parameters` : ""} (${fmtTime(j.finished)})`
          + (j.missing && j.missing.length ? ` – not in DRIVE Connect's Backup export, so not saved: ${j.missing.join(", ")}` : "")
          : `${what}: failed – ${j.error || ""}`;
    progText.className = "de-out" + (j.state === "failed" ? " bad" : j.state === "done" ? (j.missing && j.missing.length ? " warn" : " good") : "");
  }
  async function pollJob() {
    while (gen === P.gen) {
      let j;
      try {
        j = await api("GET", url + "/parjob");
      } catch (e) {
        banner("Backup state: " + e.message);
        return;
      }
      if (gen !== P.gen) return;
      showJob(j);
      if (j.state !== "running") {
        if (j.state === "done") banner(progText.textContent, true);
        else if (j.state === "failed") banner(progText.textContent);
        refreshFiles();
        if (j.action === "load" && j.state === "done") pollStatus();
        return;
      }
      await new Promise((r) => setTimeout(r, 700));
    }
  }
  save.onclick = async () => {
    const kind = (body.querySelector("input[name=bk-kind]:checked") || {}).value;
    try {
      showJob(await api("POST", url + "/backup", { name: name.value, kind }));
      pollJob();
    } catch (e) {
      banner("Not saved: " + e.message);
    }
  };
  load.onclick = async () => {
    const f = fileSel.value;
    if (!f) return;
    if (!window.confirm(`Load ${f} into ${S.sel.label} (parameter set ${setSel.value})?\n\nThe file's values overwrite the axis's parameters. Loading usually needs parameter mode (PM).`)) return;
    try {
      showJob(await api("POST", url + "/load", { name: f, set: parseInt(setSel.value, 10) }));
      pollJob();
    } catch (e) {
      banner("Not loaded: " + e.message);
    }
  };

  body.appendChild(deGrid(
    deOpenBox(gb("Save parameters", { note: "Backup parameters (S-0-0192) are what the drive needs to be restored. Modified keeps only what differs from the defaults (P-0-0013): short, but needs defaults loaded first when restoring." },
      tRow("File name", name, "Name of the new file in DRIVE Connect's folder"),
      tRow("Content", kinds, "Which parameters go into the file"),
      tRow("", save))),
    deOpenBox(gb("Load into the drive", { note: "Loading overwrites the axis's parameters with the file's values. It usually needs parameter mode (PM): switch with the PM button at the top. Not yet tried on a device." },
      deSelectRow("File", fileSel), deSelectRow("Parameter set", setSel), tRow("", load))),
    deOpenBox(gb("Progress", tRow("State", progBox, "The last backup or load of this axis"))),
    deOpenBox(gb("Files on the controller", { wide: true, link: ["Refresh", () => refreshFiles(), "Read the folder again"],
      note: "DRIVE Connect's folder (DRIVEConnect) in the active configuration; also visible under Settings › Configuration. Click a row to choose it for loading." }, table))));
  deFinish(body);
  refreshFiles();
  api("GET", url + "/parjob").then((j) => { if (gen === P.gen) { showJob(j); if (j.state === "running") pollJob(); } }).catch(() => {});
}

// a row with a select in the value column (same width as an input box)
function deSelectRow(label, sel, wide) {
  const tr = el("tr");
  const th = el("th", "", label);
  th.scope = "row";
  const td = el("td", "de-v");
  td.appendChild(sel);
  tr.append(th, td);
  if (wide) td.colSpan = 2;              // long option texts (signal names) take the unit column too
  else tr.appendChild(el("td", "de-unit"));
  return tr;
}

// --- oscilloscope ---------------------------------------------------------------------------------------------

const SCOPE = {
  sel: ["P-0-0023", "P-0-0024", "P-0-0147", "P-0-0148"],
  data: ["P-0-0021", "P-0-0022", "P-0-0145", "P-0-0146"],
  rec: null,               // the recording shown: { dt_us, trig, axis, channels: [{ signal, name, unit, values }] }
  cursor: null,            // index of the sample under the crosshair
};
const scopeRunning = () => deBit("P-0-0029", 1) === true;
const sigName = (idn) => (idn === "S-0-0000" ? "– off –" : `${idn} ${S.catalog.names[full(idn)] || ""}`.trim());

// a signal (IDN of P-0-0149) as a select; writes the selection parameter at once
function scopeSignal(selIdn, label, hint) {
  deUse([selIdn, "P-0-0149"]);
  const s = el("select", "de-select");
  let shown = "";
  s.onchange = async () => {
    try {
      await dePut(selIdn, s.value);
      banner(`${label}: ${sigName(s.value)}`, true);
    } catch (e) {
      banner(`${label} not written: ${e.message}`);
    }
    deUpdate();
  };
  DE.controls.push({ update() {
    const opts = listOf("P-0-0149");
    const cur = String(val(selIdn) || "").trim();
    const k = opts.join(",") + "|" + cur;
    if (k !== shown) {
      shown = k;
      const all = opts.includes(cur) || !cur ? opts : [cur, ...opts];
      s.replaceChildren(...all.map((i) => { const o = el("option", "", sigName(i)); o.value = i; return o; }));
      s.value = cur;
    }
    s.disabled = deLocked([selIdn]) || scopeRunning() || !opts.length;
    s.title = scopeRunning() ? "Not while recording" : deLockTitle([selIdn]) || hint;
  } });
  const tr = deSelectRow(label, s, true);
  tr.title = hint;
  return tr;
}

// list element text -> number: hex/decimal raw values are scaled with the signal's decimals; text with a point is kept
function scopeValue(t, sig) {
  if (/^-?\d+\.\d+$/.test(t)) return parseFloat(t);
  let n = /^0x/i.test(t) ? parseInt(t.slice(2), 16) : parseInt(t, 10);
  if (!Number.isFinite(n)) return NaN;
  const a = (sig && sig.attribute) || {};
  if (a.format === "signed") {
    if (a.length === "2 bytes") { n &= 0xFFFF; if (n >= 0x8000) n -= 0x10000; } else if (n >= 0x80000000) n -= 0x100000000;
  }
  return n / Math.pow(10, a.decimals || 0);
}

async function scopeReadRecording() {
  const { drive, sub } = S.sel;
  const ps = await readIdns(drive, sub, ["P-0-0150", "P-0-0031", "P-0-0033", "P-0-0032", ...SCOPE.sel, ...SCOPE.data]);
  const v = (i) => (ps[full(i)] || {}).value;
  const n = parseInt(v("P-0-0150"), 10) || 0;
  const signals = SCOPE.sel.map((i) => String(v(i) || "").trim());
  const used = signals.filter((x) => x && x !== "S-0-0000");
  const sp = used.length ? await readIdns(drive, sub, used) : {};
  const channels = [];
  signals.forEach((sig, c) => {
    if (!sig || sig === "S-0-0000") return;
    const p = ps[full(SCOPE.data[c])] || {};
    const meta = sp[full(sig)] || {};
    const raw = String(p.value || "").split(/[\s,;]+/).filter((x) => x);
    channels.push({ channel: c + 1, signal: sig, name: meta.name || S.catalog.names[full(sig)] || sig, unit: meta.unit || "",
      values: raw.slice(0, n || raw.length).map((t) => scopeValue(t, meta)), error: p.error || meta.error || "" });
  });
  const after = parseInt(v("P-0-0033"), 10) || 0;
  const len = channels.length ? Math.max(...channels.map((c) => c.values.length)) : 0;
  return { dt_us: parseInt(v("P-0-0031"), 10) || 1000, trig: Math.max(0, len - after), axis: S.sel.label, channels };
}

async function scopePoll(gen) {
  while (gen === P.gen) {
    await new Promise((r) => setTimeout(r, 500));
    if (gen !== P.gen) return;
    let ps;
    try {
      ps = await readIdns(S.sel.drive, S.sel.sub, ["P-0-0029"]);
    } catch (e) {
      banner("Oscilloscope status: " + e.message);
      return;
    }
    if (gen !== P.gen) return;
    showValue(full("P-0-0029"), ps[full("P-0-0029")]);
    const w = deWord("P-0-0029");
    if (w === null) continue;
    if (w & 128) { banner("Oscilloscope: trigger error – choose a trigger signal (P-0-0026)"); return; }
    if (w & 16) {
      try {
        SCOPE.rec = await scopeReadRecording();
        if (gen !== P.gen) return;
        scopeDraw();
        banner(`Oscilloscope: ${SCOPE.rec.channels.length} channels, ${SCOPE.rec.channels[0] ? SCOPE.rec.channels[0].values.length : 0} values read`, true);
      } catch (e) {
        banner("Oscilloscope: reading the values: " + e.message);
      }
      return;
    }
    if (!(w & 1)) return;            // stopped
  }
}

async function scopeStart(gen) {
  const w = deWord("P-0-0028");
  const cur = (DE.vals[full("P-0-0028")] || {}).value;
  try {
    if (w !== null && w & 1) await dePut("P-0-0028", formatLike(cur, w & ~1));     // a new rising edge
    await dePut("P-0-0028", formatLike(cur, ((w || 0) & ~1) | 1));
    banner("Oscilloscope started: waiting for the trigger", true);
    scopePoll(gen);
  } catch (e) {
    banner("Oscilloscope not started: " + e.message);
  }
  deUpdate();
}

async function scopeStop() {
  const w = deWord("P-0-0028") || 0;
  try {
    await dePut("P-0-0028", formatLike((DE.vals[full("P-0-0028")] || {}).value, w & ~1));
    await fillPage(["P-0-0029"]);
    banner("Oscilloscope stopped", true);
  } catch (e) {
    banner("Oscilloscope not stopped: " + e.message);
  }
  deUpdate();
}

// --- chart: one lane per channel (each its own scale), shared time axis, crosshair with a readout table ---------

const LANE_H = 120;
const PAD = { l: 72, r: 16, t: 22, b: 6 };
const NS = "http://www.w3.org/2000/svg";
const sv = (tag, attrs) => {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) e.setAttribute(k, v);
  return e;
};
const nice = (x) => {
  if (!Number.isFinite(x)) return "–";
  if (x === 0) return "0";
  const a = Math.abs(x);
  return a >= 1000 ? x.toFixed(0) : a >= 10 ? x.toFixed(1) : a >= 1 ? x.toFixed(2) : x.toFixed(4);
};

function scopeDraw() {
  const box = $("scope-chart");
  const read = $("scope-readout");
  if (!box) return;
  box.replaceChildren();
  read.replaceChildren();
  const rec = SCOPE.rec;
  if (!rec || !rec.channels.length) {
    box.appendChild(el("p", "muted", "No recording yet: choose signals and a trigger, then Start."));
    return;
  }
  const W = Math.max(320, box.clientWidth || 800);
  const n = Math.max(...rec.channels.map((c) => c.values.length));
  const plotW = W - PAD.l - PAD.r;
  const tOf = (i) => ((i - rec.trig) * rec.dt_us) / 1000;          // ms, 0 = trigger
  const xOf = (i) => PAD.l + (n > 1 ? (i / (n - 1)) * plotW : 0);
  const lanes = [];
  rec.channels.forEach((c, li) => {
    const vals = c.values.filter(Number.isFinite);
    let lo = vals.length ? Math.min(...vals) : 0;
    let hi = vals.length ? Math.max(...vals) : 1;
    if (hi === lo) { hi += 1; lo -= 1; }
    const H = LANE_H;
    const yOf = (v) => PAD.t + (1 - (v - lo) / (hi - lo)) * (H - PAD.t - PAD.b);
    const s = sv("svg", { width: W, height: H, class: "scope-lane", role: "img",
      "aria-label": `Channel ${c.channel}: ${c.name} (${c.signal}), ${nice(lo)} to ${nice(hi)} ${c.unit}` });
    for (const v of [lo, (lo + hi) / 2, hi]) {
      s.appendChild(sv("line", { x1: PAD.l, x2: W - PAD.r, y1: yOf(v), y2: yOf(v), class: "scope-grid" }));
      const t = sv("text", { x: PAD.l - 6, y: yOf(v) + 4, class: "scope-tick", "text-anchor": "end" });
      t.textContent = nice(v);
      s.appendChild(t);
    }
    if (rec.trig > 0 && rec.trig < n) s.appendChild(sv("line", { x1: xOf(rec.trig), x2: xOf(rec.trig), y1: PAD.t, y2: H - PAD.b, class: "scope-trig" }));
    const pts = [];
    c.values.forEach((v, i) => { if (Number.isFinite(v)) pts.push(`${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`); });
    s.appendChild(sv("polyline", { points: pts.join(" "), class: `scope-line ch${c.channel}` }));
    const title = sv("text", { x: PAD.l, y: 14, class: "scope-title" });
    title.textContent = `Ch ${c.channel} · ${c.name} (${c.signal})${c.unit ? " in " + c.unit : ""}${c.error ? " – " + c.error : ""}`;
    s.appendChild(sv("rect", { x: PAD.l - 14, y: 5, width: 10, height: 10, rx: 2, class: `scope-key ch${c.channel}` }));
    s.appendChild(title);
    const cross = sv("line", { y1: PAD.t, y2: H - PAD.b, class: "scope-cross", visibility: "hidden" });
    const dot = sv("circle", { r: 4, class: `scope-dot ch${c.channel}`, visibility: "hidden" });
    s.append(cross, dot);
    lanes.push({ s, c, yOf, cross, dot });
    box.appendChild(s);
  });
  // time axis
  const ax = sv("svg", { width: W, height: 28, class: "scope-axis", "aria-hidden": "true" });
  for (let k = 0; k <= 8; k++) {
    const i = Math.round((k / 8) * (n - 1));
    const x = xOf(i);
    ax.appendChild(sv("line", { x1: x, x2: x, y1: 0, y2: 5, class: "scope-grid" }));
    const t = sv("text", { x, y: 18, class: "scope-tick", "text-anchor": k === 0 ? "start" : k === 8 ? "end" : "middle" });
    t.textContent = nice(tOf(i)) + (k === 8 ? " ms" : "");
    ax.appendChild(t);
  }
  box.appendChild(ax);
  // readout table (the values under the crosshair; the table view of the chart)
  const t = el("table", "de-conn scope-table");
  const th = el("tr");
  for (const h of ["Channel", "Signal", "Value", "Min", "Max"]) th.appendChild(el("th", "", h));
  const thead = el("thead");
  thead.appendChild(th);
  const tb = el("tbody");
  const cells = rec.channels.map((c) => {
    const vals = c.values.filter(Number.isFinite);
    const r = el("tr");
    const key = el("td", "");
    key.append(el("span", `scope-sw ch${c.channel}`), ` ${c.channel}`);
    const vc = el("td", "mono", "–");
    r.append(key, el("td", "", `${c.name} (${c.signal})`), vc,
      el("td", "mono", vals.length ? `${nice(Math.min(...vals))} ${c.unit}` : "–"), el("td", "mono", vals.length ? `${nice(Math.max(...vals))} ${c.unit}` : "–"));
    tb.appendChild(r);
    return vc;
  });
  const tcap = el("caption", "", `${n} values, ${rec.dt_us} µs apart (${nice((n * rec.dt_us) / 1000)} ms); time 0 = trigger. Move over the chart to read values.`);
  t.append(tcap, thead, tb);
  read.appendChild(t);
  const show = (i) => {
    SCOPE.cursor = i;
    lanes.forEach(({ c, yOf, cross, dot }, k) => {
      const v = c.values[i];
      const x = xOf(i);
      cross.setAttribute("x1", x);
      cross.setAttribute("x2", x);
      cross.setAttribute("visibility", "visible");
      if (Number.isFinite(v)) {
        dot.setAttribute("cx", x);
        dot.setAttribute("cy", yOf(v));
        dot.setAttribute("visibility", "visible");
      }
      cells[k].textContent = Number.isFinite(v) ? `${nice(v)} ${c.unit}` : "–";
    });
    tcap.textContent = `t = ${nice(tOf(i))} ms (value ${i + 1} of ${n}); time 0 = trigger`;
  };
  box.onmousemove = (ev) => {
    const r = box.getBoundingClientRect();
    const f = (ev.clientX - r.left - PAD.l) / plotW;
    if (f < 0 || f > 1) return;
    show(Math.round(f * (n - 1)));
  };
  box.onmouseleave = () => lanes.forEach(({ cross, dot }) => { cross.setAttribute("visibility", "hidden"); dot.setAttribute("visibility", "hidden"); });
  if (SCOPE.cursor !== null && SCOPE.cursor < n) show(SCOPE.cursor);
}

function openScope() {
  if (!S.sel) return;
  const body = dePage("scope", "Oscilloscope",
    "The drive's own oscilloscope: it records up to 4 signals at drive cycle time and the values are read afterwards. Choose the signals and a trigger, then Start.");
  const gen = P.gen;
  const start = el("button", "btn primary", "Start");
  start.id = "scope-start";
  start.onclick = () => scopeStart(gen);
  const stop = el("button", "btn", "Stop");
  stop.id = "scope-stop";
  stop.onclick = () => scopeStop();
  const read = el("button", "btn", "Read last recording");
  read.title = "Read the values of the last finished recording again";
  read.onclick = async () => {
    try { SCOPE.rec = await scopeReadRecording(); scopeDraw(); } catch (e) { banner("Oscilloscope: " + e.message); }
  };
  const btns = el("div", "de-btnrow");
  btns.append(start, stop, read);
  DE.controls.push({ update() {
    const run = scopeRunning();
    const noTrig = ["S-0-0000", ""].includes(String(val("P-0-0026") || "").trim());
    start.disabled = run || noTrig || deWord("P-0-0028") === null;
    start.title = run ? "Recording: waiting for the trigger" : noTrig ? "Choose a trigger signal first (P-0-0026)" : "Start recording (P-0-0028 bit 0)";
    stop.disabled = !run;
    stop.title = run ? "Stop recording (P-0-0028 bit 0 = 0)" : "Not recording";
  } });
  const dur = deOut({ label: "Duration", idns: ["P-0-0031", "P-0-0032"], unit: "ms", hint: "Time resolution × values to record",
    fn: () => nice((parseFloat(val("P-0-0031")) * parseFloat(val("P-0-0032"))) / 1000) });
  // saved recordings
  const recName = el("input", "de-box");
  recName.id = "scope-rec-name";
  recName.placeholder = "Name of the recording";
  const saveRec = el("button", "btn", "Save recording");
  saveRec.id = "scope-save";
  saveRec.title = "Keep the recording shown on the controller (app data of the active configuration)";
  const recSel = el("select", "de-select");
  recSel.id = "scope-recs";
  const openRec = el("button", "btn", "Open");
  openRec.title = "Show the chosen saved recording";
  const refreshRecs = async () => {
    try {
      const rs = await api("GET", "/recordings");
      if (gen !== P.gen) return;
      recSel.replaceChildren(...rs.map((r) => { const o = el("option", "", `${r.name} (${r.axis}, ${fmtTime(r.saved)})`); o.value = r.name; return o; }));
      openRec.disabled = !rs.length;
    } catch (e) { banner("Recordings: " + e.message); }
  };
  saveRec.onclick = async () => {
    if (!SCOPE.rec) { banner("No recording to save"); return; }
    try {
      const r = await api("POST", "/recordings", { ...SCOPE.rec, name: recName.value || undefined });
      banner(`Recording saved: ${r.name}`, true);
      refreshRecs();
    } catch (e) { banner("Recording not saved: " + e.message); }
  };
  openRec.onclick = async () => {
    try { SCOPE.rec = await api("GET", "/recordings/" + encodeURIComponent(recSel.value)); SCOPE.cursor = null; scopeDraw(); } catch (e) { banner("Recording: " + e.message); }
  };
  const recRow = el("div", "de-btnrow");
  recRow.append(recName, saveRec);
  const openRow = el("div", "de-btnrow");
  openRow.append(recSel, openRec);

  const chart = el("div", "scope-chart");
  chart.id = "scope-chart";
  const readout = el("div", "scope-readout");
  readout.id = "scope-readout";
  body.appendChild(deGrid(
    gb("Channels", { note: "Up to 4 signals from the drive's signal list (P-0-0149). Signals can't be changed while recording." },
      ...SCOPE.sel.map((idn, i) => scopeSignal(idn, `Channel ${i + 1}`, `Signal of channel ${i + 1} (${idn})`))),
    gb("Recording", cv({ idn: "P-0-0031", label: "Time resolution" }), cv({ idn: "P-0-0032", label: "Values to record" }), dur),
    gb("Trigger", { note: "A trigger signal is needed to start. Values after the trigger: 0 = the recording ends at the trigger." },
      scopeSignal("P-0-0026", "Trigger signal", "The signal compared with the level (P-0-0026)"),
      deValue({ idn: "P-0-0027", label: "Level" }),
      tRow("Edge", (() => { const d = el("div", "de-radios");
        d.append(deCheck({ idns: ["P-0-0030"], bit: 1, label: "Rising" }), deCheck({ idns: ["P-0-0030"], bit: 2, label: "Falling" }),
          deCheck({ idns: ["P-0-0030"], bit: 4, label: "Equal" })); return d; })(), "P-0-0030: when the trigger fires"),
      deValue({ idn: "P-0-0033", label: "Values after the trigger" })),
    deOpenBox(gb("Control", tRow("Recording", btns),
      ...statusRows("P-0-0029", [[1, "Recording"], [2, "Waiting for the trigger"], [8, "Triggered"], [16, "Values ready"]], { on: "Yes", off: "No" }),
      deStatus({ idn: "P-0-0029", bit: 128, label: "Trigger error", on: "Yes – no valid trigger signal", off: "No", alarm: true }))),
    deOpenBox(gb("Chart", { wide: true }, chart, readout)),
    deOpenBox(gb("Saved recordings", { note: "Recordings are kept on the controller with this app's data." },
      tRow("Save", recRow), tRow("Open", openRow)))));
  deUse(["P-0-0028", "P-0-0026", "P-0-0029"]);        // outside every box: always read (start/stop state)
  deFinish(body, "Oscilloscope");
  refreshRecs();
  scopeDraw();
  if (scopeRunning()) scopePoll(gen);
  window.onresize = () => { if (!$("scope-chart")) return; scopeDraw(); };
}
