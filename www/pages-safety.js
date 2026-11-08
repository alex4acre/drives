// SPDX-License-Identifier: MIT
// Safety page (per axis): READ-ONLY view of the drive's safety option (user 2026-11-08: no safety writes). The only
// action is the holding brake check (C2100), which the user asked for; it confirms first.
// A box whose parameters the drive doesn't list says "not on this drive" and reads nothing.
// Bits (reference book R911425449 Ed. 02):
//   P-0-0106 STO operating status: 0 diagnosis complete, 1 STO selected (special mode), 2 output stage locked by STO,
//            3 error. P-0-0101 STO configuration: 0 selection in AF -> E8027 warning (else F8027 error), 1 restricted
//            diagnosis. XCS2 at .22 (2026-11-08): STO only, P-0-0106 = 0b0111, P-0-0101 does not answer (EOF).
//   P-0-3231 SMO operating status: 0 NO, 1 SMES, 2 SMST, 3-18 SMM1-16, 19-23 SMM number, 24 SMO OM, 25 NO safety error
//            (0 = error!), 26 transition, 27 parking axis, 28 SMO PM, 29 SMO CM, 31 SafeMotion NOT active.
//   P-0-3237 SMO status word: 0 axis safe, 1 output stage locked, 2 motor phase short circuit, 5 safe speed (SSM),
//            6 in a safe cam, 7 safe DC voltage level reached, 15 input dynamization.
//   P-0-3230 password level 0..3; P-0-3234.0.1/.0.4 configuration / parameterization checksum, .0.2/.0.5 operating
//            hours of the last change; P-0-3203.0.1/.0.2 detected / activated SMO packages (0x11200001 Speed, ...2
//            Position, ...3 SIL3+).
//   P-0-0008 E-Stop configuration: 0 active, 1 F6 instead of F4, 2 fatal warning instead of error; P-0-0223 bit 0 =
//            E-Stop input, 0-active.
//   P-0-0539 brake status: 0 output 24 V (released), 1 brake check OK, 2 release test OK, 3 holding torque OK.
//            P-0-0549 operating hours (s) of the last successful check, P-0-0550 interval (E3115 15 min before,
//            F3115 after), P-0-0190 control section operating hours (s). C2100 (P-0-0541) needs drive enable.
// Uses gb/deStatus/deOut/deValue from de.js, statusRows/listOf/asHours from pages-drive.js, setupButton/btnRow from
// pages-setup.js.

"use strict";

const SMO_PACKAGES = { 0x11200001: "SafeMotion Speed", 0x11200002: "SafeMotion Position", 0x11200003: "SafeMotion SIL3+",
  0x11200004: "None" };
const SAFETY_DIAG = /^(F3|E3|F7|C3)\d{3}|^[EF]8027/;      // safety technology messages, STO selected while enabled

const axisHas = (idns) => {
  const list = S.sel && S.axisIdns[key(S.sel.drive, S.sel.sub)];
  if (!list) return true;                                  // not known yet: try
  const set = new Set(list);
  return idns.some((i) => set.has(full(i)));
};

// a box, or "not on this drive" when the drive lists none of its parameters (then nothing is read)
function safetyBox(title, idns, build) {
  if (!axisHas(idns)) {
    return gb(title, { note: `Not on this drive: it lists none of ${idns.map((i) => i.replace(/\.0\.0$/, "")).join(", ")}.` });
  }
  return build();
}

const hoursOf = (idn) => {
  const p = DE.vals[full(idn)];
  const n = parseFloat(p && p.value);
  if (!Number.isFinite(n)) return null;
  const u = (p.unit || "").trim();
  return u === "s" ? n / 3600 : u === "min" ? n / 60 : n;
};

function smoState() {
  const w = deWord("P-0-3231");
  if (w === null) return "–";
  if (w & 0x80000000) return [(w & 0x40000000) ? "SafeMotion not active (functional commissioning)" : "SafeMotion not active", "warn"];
  if (!(w & (1 << 25))) return ["Safety technology error", "bad"];
  if (w & (1 << 29)) return ["SMO configuration mode", "warn"];
  if (w & (1 << 28)) return ["SMO parameterization mode", "warn"];
  if (w & 2) return ["Emergency stop (SMES)", "bad"];
  if (w & 4) return ["Safe standstill (SMST)", "warn"];
  const smm = (w >> 19) & 0x1F;
  if (smm) return [`Safe motion ${smm} (SMM${smm})`, "warn"];
  if (w & 1) return ["Normal operation (NO)", "good"];
  return "–";
}

function safetyDiag() {
  const d = (axisSt().diagnosis) || {};
  const text = `${d.number || ""} ${d.text || ""}`.trim();
  if (!text) return "–";
  return SAFETY_DIAG.test(d.number || "") ? [text, d.class === "error" ? "bad" : "warn"] : ["No safety message", "good"];
}

function safetyErrors() {
  deUse(["P-0-0192", "P-0-0193"]);
  const t = el("table", "de-conn");
  const head = el("tr");
  for (const h of ["#", "Diagnostic number", "Operating hours (control section)"]) head.appendChild(el("th", "", h));
  const thead = el("thead");
  thead.appendChild(head);
  const tbody = el("tbody");
  t.append(thead, tbody);
  DE.controls.push({ update() {
    const a = DE.vals[full("P-0-0192")];
    const b = DE.vals[full("P-0-0193")];
    tbody.replaceChildren();
    const msg = (text) => { const r = el("tr"); const td = el("td", "", text); td.colSpan = 3; r.appendChild(td); tbody.appendChild(r); };
    if (!a || !b) return msg("…");
    if (a.error) return msg("Not readable: " + a.error);
    const hrs = listOf("P-0-0193");
    const rows = listOf("P-0-0192").map((n, i) => [n.replace(/^0x0*/i, "").toUpperCase(), hrs[i], i]).filter(([n]) => SAFETY_DIAG.test(n));
    if (!rows.length) return msg("No safety errors in the error memory (last 50 errors)");
    for (const [n, h, i] of rows) {
      const r = el("tr");
      const hv = parseFloat(h);
      const ht = !Number.isFinite(hv) ? "–" : (b.unit || "").trim() === "s" ? (hv / 3600).toFixed(1) + " h" : `${h} ${(b.unit || "").trim()}`;
      r.append(el("td", "", String(i + 1)), el("td", "mono", n), el("td", "", ht));
      tbody.appendChild(r);
    }
  } });
  return t;
}

function brakeDue() {
  const last = hoursOf("P-0-0549"), now = hoursOf("P-0-0190"), every = hoursOf("P-0-0550");
  if (last === null || now === null || every === null) return "–";
  if (!every) return "No interval set (P-0-0550 = 0)";
  if (!last) return ["Never checked successfully", "warn"];
  const left = last + every - now;
  return left < 0 ? [`Overdue by ${(-left).toFixed(1)} h`, "bad"] : [`In ${left.toFixed(1)} h`, left < 0.25 ? "warn" : "good"];
}

function openSafety() {
  if (!S.sel) return;
  const body = dePage("safety", "Safety",
    "The drive's safety option, read-only: Safe Torque Off, SafeMotion state, identification and checksums, E-Stop and the holding brake check");

  const diag = safetyBox("Safety diagnostics", ["P-0-0106", "P-0-3231", "P-0-3237"], () => gb("Safety diagnostics",
    { note: "Safety messages are F3xxx/E3xxx (safety technology), F7xxx and F8027/E8027 (STO selected while the drive was enabled)." },
    deOut({ label: "Current safety message", idns: ["S-0-0095"], live: true, hint: "S-0-0095 when it is a safety message", fn: safetyDiag }),
    ...(axisHas(["P-0-0106"]) ? [
      deStatus({ idn: "P-0-0106", bit: 2, label: "STO selected", on: "Yes: special mode STO", off: "No: normal operation", warn: true, hint: "STO operating status" }),
      deStatus({ idn: "P-0-0106", bit: 4, label: "Output stage", on: "Locked by STO", off: "Enabled by STO", warn: true }),
      deStatus({ idn: "P-0-0106", bit: 8, label: "STO error", on: "Error", off: "No error", alarm: true }),
      deStatus({ idn: "P-0-0106", bit: 1, label: "STO diagnostic messages", on: "Complete", off: "Limited" })] : []),
    ...(axisHas(["P-0-3231"]) ? [
      deOut({ label: "SafeMotion state", idns: ["P-0-3231"], live: true, hint: "P-0-3231 SMO operating status", fn: smoState })] : []),
    ...(axisHas(["P-0-3237"]) ? statusRows("P-0-3237", [[1, "Axis safe"], [2, "Output stage locked"], [4, "Motor phase short circuit"],
      [32, "Within safe speed window"], [64, "In a safe cam"], [128, "Safe DC bus voltage (< 60 V)"]], { on: "Yes", off: "No" }) : [])));

  const memory = gb("Safety errors in the error memory", { note: "Entries of P-0-0192 / P-0-0193 that are safety messages, newest first." }, safetyErrors());

  const sto = safetyBox("STO configuration", ["P-0-0101"], () => gb("STO configuration",
    deOut({ label: "Selection while enabled (AF)", idns: ["P-0-0101"], hint: "P-0-0101 bit 0",
      fn: () => { const b = deBit("P-0-0101", 1); return b === null ? "–" : b ? "Fatal warning E8027" : "Fatal error F8027"; } }),
    deOut({ label: "Diagnostic messages", idns: ["P-0-0101"], hint: "P-0-0101 bit 1",
      fn: () => { const b = deBit("P-0-0101", 2); return b === null ? "–" : b ? "Restricted" : "Complete"; } })));

  const ident = safetyBox("Identification", ["P-0-3200", "P-0-3203.0.1", "P-0-3235.0.1"], () => gb("Identification",
    deValue({ idn: "P-0-3200", label: "Safety firmware", readonly: true }),
    deValue({ idn: "P-0-3200.0.5", label: "Module code", readonly: true }),
    deValue({ idn: "P-0-3200.0.6", label: "Circuit board code", readonly: true }),
    deOut({ label: "Packages detected", idns: ["P-0-3203.0.1"], hint: "P-0-3203.0.1",
      fn: () => { const w = deWord("P-0-3203.0.1"); return w === null ? "–" : SMO_PACKAGES[w] || "0x" + w.toString(16).toUpperCase(); } }),
    deOut({ label: "Packages activated", idns: ["P-0-3203.0.2"], hint: "P-0-3203.0.2",
      fn: () => { const w = deWord("P-0-3203.0.2"); return w === null ? "–" : SMO_PACKAGES[w] || "0x" + w.toString(16).toUpperCase(); } }),
    deValue({ idn: "P-0-3235.0.1", label: "Active axis identifier", readonly: true }),
    deValue({ idn: "P-0-3235.0.2", label: "Proposed axis identifier", readonly: true })));

  const LEVELS = ["0: write-protected, safety technology not active", "1: unlocked (safety parameters writable)",
    "2: write-protected, C0720 not allowed", "3: write-protected, C0720 allowed"];
  const integrity = safetyBox("Configuration integrity", ["P-0-3234.0.1", "P-0-3230", "P-0-3201"], () => gb("Configuration integrity",
    { note: "The checksums identify the validated safety configuration: compare them with the acceptance test report. The operating hours show when it was last changed." },
    deValue({ idn: "P-0-3234.0.1", label: "Configuration checksum", readonly: true }),
    deOut({ label: "Configuration changed at", idns: ["P-0-3234.0.2"], unit: "h", hint: "P-0-3234.0.2, operating hours", fn: () => asHours("P-0-3234.0.2") }),
    deValue({ idn: "P-0-3234.0.4", label: "Parameterization checksum", readonly: true }),
    deOut({ label: "Parameters changed at", idns: ["P-0-3234.0.5"], unit: "h", hint: "P-0-3234.0.5, operating hours", fn: () => asHours("P-0-3234.0.5") }),
    deOut({ label: "Control section now", idns: ["P-0-0190"], unit: "h", hint: "P-0-0190, operating hours", fn: () => asHours("P-0-0190") }),
    deOut({ label: "Password level", idns: ["P-0-3230"], hint: "P-0-3230",
      fn: () => { const v = parseIntText(val("P-0-3230")); return v === null ? "–" : [LEVELS[v] || String(v), v === 1 ? "warn" : ""]; } }),
    deValue({ idn: "P-0-3201", label: "Functional commissioning", readonly: true })));

  const io = safetyBox("Safe I/O and safety bus", ["P-0-3322", "P-0-3341", "P-0-3352", "P-0-3361", "P-0-3267"], () => gb("Safe I/O and safety bus",
    deValue({ idn: "P-0-3322", label: "Safe inputs", live: true }),
    deValue({ idn: "P-0-3322.0.1", label: "Functional inputs", live: true }),
    deValue({ idn: "P-0-3323", label: "Safe outputs", live: true }),
    deValue({ idn: "P-0-3341", label: "Safety bus status word", live: true }),
    deValue({ idn: "P-0-3352", label: "FSoE state", live: true }),
    deValue({ idn: "P-0-3361", label: "PROFIsafe F-device state", live: true }),
    deValue({ idn: "P-0-3267", label: "SAFETYlink master error", live: true })));

  const estop = safetyBox("E-Stop", ["P-0-0008", "P-0-0223"], () => gb("E-Stop",
    { note: "The drive's own E-Stop input (P-0-0223, 0-active), not the safety option. Assigned to a digital input or set by the control." },
    deOut({ label: "E-Stop function", idns: ["P-0-0008"], hint: "P-0-0008 bit 0",
      fn: () => { const b = deBit("P-0-0008", 1); return b === null ? "–" : b ? "Active" : "Not active"; } }),
    deOut({ label: "Reaction", idns: ["P-0-0008"], hint: "P-0-0008 bits 1-2",
      fn: () => { const w = deWord("P-0-0008"); return w === null ? "–" : w & 4 ? "Fatal warning" : w & 2 ? "Standstill with F6 error (F6034)" : "Standstill with F4 error (F4034)"; } }),
    deOut({ label: "E-Stop input", idns: ["P-0-0223"], live: true, hint: "P-0-0223 bit 0 (0 = E-Stop actuated)",
      fn: () => {
        const on = deBit("P-0-0008", 1), b = deBit("P-0-0223", 1);
        if (b === null) return "–";
        if (on === false) return "Not used (function not active)";
        return b ? ["Not actuated", "good"] : ["E-Stop actuated", "bad"];
      } }),
    deValue({ idn: "S-0-0429", label: "Emergency stop deceleration", readonly: true })));

  const check = setupButton(["Run check", "Brake check (C2100)"], () => (window.confirm(`Run the holding brake check on ${S.sel.label}?\n\nThe drive releases the brake and moves the motor with the test torque, then applies the brake and drives against it with the holding test torque (P-0-0547 × P-0-0553). Move the axis to a non-critical position first; on vertical axes make sure the load is secured.`)
    ? ["POST", "/commands/P-0-0541.0.0"] : null),
  "Runs P-0-0541 (C2100): brake release test, then holding torque test", () => axisSt().state === "AF",
  () => `Needs drive enable (AF): the axis is ${axisSt().state || "not ready"}. Use Setup mode to switch it on`);
  const brake = safetyBox("Holding brake check", ["P-0-0539", "P-0-0541"], () => gb("Holding brake check",
    { note: "The brake check releases the brake against a test torque, then drives against the applied brake. With interval monitoring on (P-0-0525), E3115 comes 15 min before the interval ends and F3115 after it." },
    deStatus({ idn: "P-0-0539", bit: 1, label: "Brake output", on: "24 V (released)", off: "0 V (applied)" }),
    deStatus({ idn: "P-0-0539", bit: 2, label: "Brake check", on: "Successful", off: "Not successful or due", live: true }),
    deStatus({ idn: "P-0-0539", bit: 4, label: "Release test", on: "Successful", off: "Not tested or due", live: true }),
    deStatus({ idn: "P-0-0539", bit: 8, label: "Holding torque", on: "Sufficient", off: "Too low, not tested or due", live: true }),
    deOut({ label: "Last successful check", idns: ["P-0-0549"], unit: "h", hint: "P-0-0549, operating hours of the control section", fn: () => asHours("P-0-0549") }),
    deOut({ label: "Check interval", idns: ["P-0-0550"], unit: "h", hint: "P-0-0550", fn: () => { const h = hoursOf("P-0-0550"); return h === null ? "–" : h.toFixed(1); } }),
    deOut({ label: "Next check due", idns: ["P-0-0549", "P-0-0550", "P-0-0190"], hint: "P-0-0549 + P-0-0550 − P-0-0190", fn: brakeDue }),
    deValue({ idn: "P-0-0554", label: "Torque reached in the last check", readonly: true }),
    deValue({ idn: "P-0-0546", label: "Static friction, brake released", readonly: true }),
    deValue({ idn: "P-0-0526", label: "Position displacement", readonly: true }),
    deValue({ idn: "P-0-0547", label: "Nominal load of the holding system", readonly: true }),
    deValue({ idn: "P-0-0553", label: "Test torque factor", readonly: true }),
    deValue({ idn: "P-0-0548", label: "Position window", readonly: true }),
    tRow("Brake check", btnRow(check), "C2100: needs drive enable")));

  body.appendChild(deGrid(deOpenBox(diag), deOpenBox(memory), sto, ident, integrity, io, estop, brake));
  deFinish(body, "Safety");
}
