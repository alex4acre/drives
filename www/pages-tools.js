// SPDX-License-Identifier: MIT
// Drives tools: Commissioning (the essential parameters in one page, or step by step), Parameter backup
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
// Motor encoder (first step, user 2026-11-08: critical, the motor data can only be read through it): P-0-0077 =
//   interface of encoder 1 / motor encoder (10 XG20 onboard, 2 XG21 optional, 0 none); S-0-0602.10.1 / S-0-0602.2.1 =
//   encoder type on XG20 / XG21 (65535 encoder scan: the drive detects HIPERFACE, ACURO link, EnDat 2.2, MSM and
//   ctrlX SENSE at boot and on CM -> PM; 112 ctrlX SENSE, 105 ACURO link, 106 EnDat 2.2 ...). Writable in CM/PM.
//   Scan encoder = CM, PM, OM (app/core.py scan_encoder). XCS2 on .22: P-0-0077 10, S-0-0602.10.1 112, MS2S02.
// Motor detection (second step): P-0-4014 bit 10 = the motor has an encoder data memory. The drive then loads motor,
//   motor encoder and brake data itself at boot and every time it enters OM (phase 4); rows it sets are tagged
//   "motor memory" and locked unless "Edit motor-memory values" is on, the Motor step is skipped. S-0-1300.20.4 =
//   motor in the memory, S-0-0141 = motor the parameters are for (they differ: F2008, clearing it runs C0700 unless
//   P-0-0556 bit 3). Load defaults sets P-0-4090 first (app/core.py load_defaults): 0x0000 C0700, 0x0001 C0750.
// Backup: DRIVE Connect 4.6.3 export-parameter (All | Backup) and import-parameter (file, set 0..2); "Modified" is an
//   Backup export filtered by P-0-0013 in the app (an All export fails on the XCS2 at P-0-3908.10.3). Files stay in DRIVE Connect's folder of the active configuration.
// Oscilloscope: www/scope.js (several drives on one scope).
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
  const b = deTag(el("button", "btn", text), idn);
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

// motor encoder: interface (P-0-0077) and encoder type per interface (S-0-0602.<interface>.1), reference book R911425449
const ENC_IF = [[10, "XG20 (onboard)"], [2, "XG21 (optional)"], [0, "No interface"]];
// short names (they fit the select); S-0-0602.2.1 in the reference book has the full ones
const ENC_TYPES = [[65535, "Encoder scan"], [112, "ctrlX SENSE"], [105, "ACURO link"], [106, "EnDat 2.2"], [4, "Sine + HIPERFACE"],
  [6, "Sine + EnDat 2.1"], [109, "MSM motor encoder"], [2, "Sine 1 Vpp"], [5, "Square-wave TTL"], [10, "Resolver"],
  [26, "Sine + SSI"], [107, "SSI"], [1000, "Virtual encoder"], [0, "No encoder"]];
const encName = (list, v) => (list.find(([x]) => x === v) || [v, `Other (${v})`])[1];
// the select's choices; a value the list doesn't know is shown as "Other"
const encOpts = (list, idn) => () => {
  const cur = deWord(idn);
  const out = list.map(([bits, label]) => ({ bits, label }));
  if (cur !== null && !list.some(([x]) => x === cur)) out.push({ bits: cur, label: `Other (${cur})` });
  return out;
};
function encoderResult() {
  const itf = deWord("P-0-0077");
  if (itf === 0) return ["No interface for the motor encoder: the drive can't read the motor's data", "bad"];
  const typeIdn = itf === 2 ? "S-0-0602.2.1" : "S-0-0602.10.1";
  const t = deWord(typeIdn);
  const where = encName(ENC_IF, itf);
  if (t === 0) return [`${where}: “No encoder”: set the encoder type or Encoder scan`, "bad"];
  if (t === 65535) return [`${where}: encoder scan: the drive detects the encoder when it starts and on CM → PM`, "warn"];
  return [`${where}: ${encName(ENC_TYPES, t)}`, "good"];
}
const scanEncoder = () => deAction("Scan encoder (CM → PM → OM)", "/scan-encoder", undefined,
  "Switches to CM, PM and OM (S-0-0420, P-0-0504, S-0-0422): CM → PM scans the encoder interfaces, entering OM reads the motor's encoder memory",
  () => `Scan encoder switches ${S.sel.label} to CM, PM and back to OM: the drive detects the encoder and reads the motor's data memory again.\n\nThe control (master communication) sees the mode changes. Scan now?`,
  () => { const st = axisSt(); return !!st.online && st.state !== "AF" && st.state !== "AH"; },
  () => { const st = axisSt(); return st.online ? `Not while drive enable is on (${st.state}): switch it off first` : "Axis not readable"; });

const COMM_STEPS = [
  { id: "encoder", title: "Motor encoder", hint: "Where the motor encoder is connected and which type it is: the drive reads the motor's data through it",
    box: () => { deUse(["S-0-1300.20.4"], true); return gb("Motor encoder", { note: "Set this first: the drive reads a Rexroth motor's data (motor, encoder, brake) from the encoder's data memory, so the interface (P-0-0077) and the encoder type on it must be right. “Encoder scan” detects HIPERFACE, ACURO link, EnDat 2.2, MSM and ctrlX SENSE encoders. Changeable in CM or PM; then Scan encoder." },
      deSelect({ idns: ["P-0-0077"], mask: 0xFFFF, options: encOpts(ENC_IF, "P-0-0077"), label: "Interface of the motor encoder",
        hint: "P-0-0077: the interface encoder 1 (motor encoder) is evaluated on; CM/PM only" }),
      deSelect({ idns: ["S-0-0602.10.1"], mask: 0xFFFF, options: encOpts(ENC_TYPES, "S-0-0602.10.1"), label: "Encoder type on XG20 (onboard)",
        hint: "S-0-0602.10.1: encoder type on the onboard interface XG20; CM/PM only" }),
      deSelect({ idns: ["S-0-0602.2.1"], mask: 0xFFFF, options: encOpts(ENC_TYPES, "S-0-0602.2.1"), label: "Encoder type on XG21 (optional)",
        hint: "S-0-0602.2.1: encoder type on the optional interface XG21; CM/PM only" }),
      deOut({ label: "Motor encoder", idns: ["P-0-0077", "S-0-0602.10.1", "S-0-0602.2.1"], fn: encoderResult,
        hint: "The encoder type on the interface P-0-0077 points to" }),
      deValue({ idn: "S-0-1300.20.4", label: "Motor in the encoder memory", readonly: true }),
      tRow("Scan", scanEncoder(), "Detect the encoder and read the motor's data again")); } },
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
      tRow("First motion", linkTo("Setup mode", () => openSetup(), "Drive enable and jog from this page, without the control"),
        "Move the axis without the control (easy startup mode)"),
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
      cv({ idn: "S-0-0104", label: "Position loop: Kv" }),
      tRow("Automatic setting", linkTo("Autotune", () => openAutotune(), "Automatic control loop setting (C1800) in setup mode"),
        "Let the drive set the velocity and position loop")) },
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
          + (j.warning ? ` – ${j.warning}` : "")
          : `${what}: failed – ${j.error || ""}`;
    progText.className = "de-out" + (j.state === "failed" ? " bad" : j.state === "done" ? (j.missing && j.missing.length || j.warning ? " warn" : " good") : "");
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
    if (!window.confirm(`Load ${f} into ${S.sel.label} (parameter set ${setSel.value})?\n\nThe file's values overwrite the axis's parameters. The axis is switched to parameter mode (PM) for the load and stays in PM.`)) return;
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
    deOpenBox(gb("Load into the drive", { note: "Loading overwrites the axis's parameters with the file's values. The drive takes a file only in PM (in OM it answers 94: Parameter device error): the app switches the axis to PM first, and it stays in PM. Drive enable must be off." },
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


// --- parameter compare (user 0.11): this axis against a file or another axis --------------------------------------
// The backend exports both sides as DRIVE Connect "Backup" files and compares them record by record (app/compare.py).
// The result is kept per axis: every parameter list shows the reference value in a "Compared" column and marks the
// rows that differ; this page shows only the differences.

const CMP_KIND = { differs: "Differs", "only here": "Only on this axis", "only in reference": "Only in the reference" };

async function cmpLoad(drive, sub) {
  try {
    const j = await api("GET", axisUrl(drive, sub) + "/compare");
    S.cmp[key(drive, sub)] = j;
    return j;
  } catch (e) {
    return null;
  }
}

function cmpOf(drive, sub) {
  const j = S.cmp[key(drive, sub)];
  return j && j.state === "done" ? j : null;
}

function openCompare() {
  if (!S.sel) return;
  const body = dePage("compare", "Compare",
    "Compare this axis's parameters with a parameter file on the controller or with another axis. The parameter lists then show the other value in a Compared column and mark what differs.");
  const gen = P.gen;
  const { drive, sub } = S.sel;
  const url = axisUrl(drive, sub);

  const src = el("select", "de-select");
  src.id = "cmp-src";
  src.title = "What to compare this axis with";
  src.setAttribute("aria-label", "Compare with");
  const go = el("button", "btn primary", "Compare");
  go.id = "cmp-go";
  go.title = "Exports this axis (and the other axis) through DRIVE Connect and compares the Backup parameters (S-0-0192)";
  const clear = el("button", "btn", "Clear");
  clear.id = "cmp-clear";
  clear.title = "Forget the comparison: the parameter lists show no Compared column";
  const state = el("output", "de-out");
  state.id = "cmp-state";
  const onlyDiff = el("input");
  onlyDiff.type = "checkbox";
  onlyDiff.id = "cmp-values-only";
  onlyDiff.title = "Leave out parameters that are only on one side";
  const onlyLab = el("label", "de-radio");
  onlyLab.append(onlyDiff, " Only parameters on both sides");
  onlyLab.title = onlyDiff.title;

  const table = el("table", "de-conn de-cmp-diffs");
  table.id = "cmp-table";
  const hr = el("tr");
  for (const [h, t] of [["IDN", "Parameter number"], ["Name", ""], ["This axis", "The value on this axis"], ["Reference", "The value in the file or on the other axis"],
    ["Unit", ""], ["", "Differs, or only on one side"]]) { const th = el("th", "", h); if (t) th.title = t; hr.appendChild(th); }
  const thead = el("thead");
  thead.appendChild(hr);
  const tbody = el("tbody");
  table.append(thead, tbody);

  async function fillSources() {
    let files = [];
    try { files = await api("GET", "/parfiles"); } catch (e) { banner("Parameter files: " + e.message); }
    if (gen !== P.gen) return;
    const keep = src.value;
    const gf = el("optgroup");
    gf.label = "Parameter files";
    for (const f of files) { const o = el("option", "", f.name); o.value = "file:" + f.name; o.title = `${f.motor || ""}${f.count ? `, ${f.count} parameters` : ""}`; gf.appendChild(o); }
    const ga = el("optgroup");
    ga.label = "Other axes (online)";
    for (const d of S.drives) for (const a of d.axes || []) {
      if (d.id === drive && a.id === sub) continue;
      const o = el("option", "", `${d.deviceType || d.id} · ${a.name}`);
      o.value = "axis:" + d.id + "/" + a.id;
      o.title = `${d.id} ${a.id}`;
      ga.appendChild(o);
    }
    src.replaceChildren(...(gf.children.length ? [gf] : []), ...(ga.children.length ? [ga] : []));
    if ([...src.options].some((o) => o.value === keep)) src.value = keep;
    const j = S.cmp[key(drive, sub)];
    if (j && j.state !== "idle" && !keep) src.value = j.refFile ? "file:" + j.refFile : j.refAxis ? `axis:${j.refAxis.drive}/${j.refAxis.sub}` : src.value;
    go.disabled = !src.options.length || (j && j.state === "running");
  }

  function show(j) {
    const running = j.state === "running";
    go.disabled = running || !src.options.length;
    clear.disabled = running || j.state === "idle";
    state.className = "de-out" + (j.state === "failed" ? " bad" : j.state === "done" ? (j.diffs.length ? " warn" : " good") : "");
    state.textContent = j.state === "idle" ? "Nothing compared yet"
      : running ? `Comparing with ${j.ref}: ${j.info || "…"}`
        : j.state === "failed" ? `Compare with ${j.ref} failed: ${j.error || ""}`
          : `${j.ref}: ${j.diffs.length ? j.diffs.length + " differences" : "no differences"} in ${j.counts.mine} / ${j.counts.ref} parameters (${fmtTime(j.finished)})`;
    tbody.replaceChildren();
    const rows = j.state === "done" ? j.diffs.filter((x) => !onlyDiff.checked || x.kind === "differs") : [];
    if (!rows.length) {
      const r = el("tr");
      const td = el("td", "muted", j.state === "done" ? "No differences" : "Choose what to compare with and press Compare");
      td.colSpan = 6;
      r.appendChild(td);
      tbody.appendChild(r);
    }
    for (const x of rows) {
      const r = el("tr", "cmp-diff");
      r.dataset.idn = x.idn;
      const idnTd = el("td", "mono", x.idn);
      const mine = el("td", "mono", x.mine ?? "–");
      const ref = el("td", "mono cmp-ref", x.ref ?? "–");
      mine.title = x.mine ?? "Not on this axis";
      ref.title = x.ref ?? "Not in the reference";
      r.append(idnTd, el("td", "", x.name), mine, ref, el("td", "", x.unit || ""), el("td", "", CMP_KIND[x.kind] || x.kind));
      tbody.appendChild(r);
    }
  }

  async function poll() {
    while (gen === P.gen) {
      const j = await cmpLoad(drive, sub);
      if (!j || gen !== P.gen) return;
      show(j);
      if (j.state !== "running") {
        if (j.state === "done") banner(state.textContent, true);
        else if (j.state === "failed") banner(state.textContent);
        return;
      }
      await new Promise((r) => setTimeout(r, 700));
    }
  }

  go.onclick = async () => {
    const v = src.value;
    if (!v) return;
    const bodyJ = v.startsWith("file:") ? { file: v.slice(5) } : { axis: { drive: v.slice(5).split("/")[0], sub: v.slice(5).split("/").slice(1).join("/") } };
    try {
      S.cmp[key(drive, sub)] = await api("POST", url + "/compare", bodyJ);
      show(S.cmp[key(drive, sub)]);
      poll();
    } catch (e) {
      banner("Not compared: " + e.message);
    }
  };
  clear.onclick = async () => {
    try {
      S.cmp[key(drive, sub)] = await api("DELETE", url + "/compare");
      show(S.cmp[key(drive, sub)]);
    } catch (e) {
      banner("Not cleared: " + e.message);
    }
  };
  onlyDiff.onchange = () => show(S.cmp[key(drive, sub)] || { state: "idle" });

  body.appendChild(deGrid(
    deOpenBox(gb("Compare with", { wide: true, note: "Both sides are DRIVE Connect Backup exports (the drive's backup list S-0-0192), compared record by record. An export takes about 15 s per axis." },
      deSelectRow("Reference", src, true), tRow("", btnRow(go, clear)), tRow("State", state, "The last comparison of this axis"))),
    deOpenBox(gb("Differences", { wide: true, note: "Only the parameters that differ. The parameter lists (Show these parameters as a list, Parameters) show the reference value next to the axis's value and mark these rows." },
      tRow("", onlyLab), table))));
  deFinish(body);
  show(S.cmp[key(drive, sub)] || { state: "idle" });
  fillSources();
  cmpLoad(drive, sub).then((j) => { if (j && gen === P.gen) { show(j); fillSources(); if (j.state === "running") poll(); } });
}
