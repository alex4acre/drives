// SPDX-License-Identifier: MIT
// Setup mode (easy startup, C4700), drive enable, jog (hold to run) and steps, and Autotune (C1800) with before/after
// and Undo. The backend does the drive side (app/setup.py); this page only calls it:
//   GET/POST setup {active}, POST setup/power {on}, POST jog {direction} every 200 ms while held, POST step {distance},
//   GET/POST/DELETE autotune, POST autotune/undo.
// Bits: setup mode = C4700 (P-0-4085) running (backend drive.setup_active; P-0-0115 bit 11 stays off on the XCS2); P-0-0165 = what autotune does (bit 0 the axis moves, 1 velocity loop,
// 2 position loop, 3 frequency response, 4 filters, 5 load inertia, 6 acceleration feedforward, 7 max. acceleration,
// 8 offset, 9 travel distance instead of end positions). P-0-0164 application 0..4.
// User's choices (2026-11-08): when the control (ctrlX MOTION / PLC) has the axis, warn and ask, don't refuse; jog is
// hold-to-run with a backend watchdog AND fixed steps; autotune shows before/after and can be undone.
// Uses dePage/gb/deValue/... from de.js, deOpenBox/axisSt from pages-tools.js, ready/READY from pages.js.

"use strict";

const SETUP_CMD_BIT = 0b10;                                // P-0-4085 bit 1: C4700 started (0b11) = setup mode on
const inSetup = () => !!axisSt().setup;
const isOn = () => axisSt().state === "AF";
const setupUrl = (path) => axisUrl(S.sel.drive, S.sel.sub) + path;

// a button that calls the backend; fn returns [method, path, body], or null to do nothing (a cancelled confirm)
// text = [shown, name]: buttons carry a short label (all the same width), the status message uses the full name
function setupButton(text, fn, hint, when, whenHint, cls, done) {
  const [shown, name] = Array.isArray(text) ? text : [text, text];
  const b = el("button", cls || "btn", shown);
  b.dataset.act = name;
  text = name;
  let busy = false;
  b.onclick = async () => {
    const call = fn();
    if (!call) return;
    busy = true;
    deUpdate();
    try {
      const r = await api(call[0], setupUrl(call[1]), call[2]);
      const d = r.diagnosis || {};
      const res = r.result || r.state || (r.failed ? `${r.failed} not written` : "done");
      const ok = ["active", "off", "on", "started", "done", "running"].includes(res);
      banner(`${text}: ${res}` + (d.number ? ` – ${d.number} ${d.text}` : ""), ok);
      if (done) done(r);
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

const btnRow = (...bs) => { const d = el("div", "de-btns"); d.append(...bs); return d; };

function startSetupText() {
  const st = axisSt();
  const lines = [`Start setup mode on ${S.sel.label}?`, ""];
  if (st.state === "AF") {
    lines.push("WARNING: drive enable is ON from the control (ctrlX MOTION or a PLC). Setup mode switches the control's",
      "master communication off: the axis is switched off at once and the control loses it (it may report an error).", "");
  } else {
    lines.push("Setup mode switches the control's master communication off: ctrlX MOTION or a PLC can no longer command this axis.", "");
  }
  lines.push("Make sure the emergency stop works and the axis's travel range is clear.");
  return lines.join("\n");
}

// the setup mode box: shown on Setup mode and Autotune
function setupBox() {
  const start = setupButton(["Start", "Start setup mode"], () => (window.confirm(startSetupText()) ? ["POST", "/setup", { active: true }] : null),
    "P-0-4085 C4700: the drive takes its commands from this page (P-0-0120); master communication is switched off",
    () => axisSt().online && !inSetup() && !axisSt().error,
    () => (!axisSt().online ? "Axis not readable" : inSetup() ? "Setup mode is on" : "The axis has an error: clear it first"), "btn primary");
  const exit = setupButton(["Exit", "Exit setup mode"], () => (window.confirm(`Exit setup mode on ${S.sel.label}?\n\nDrive enable is switched off and the control (ctrlX MOTION or a PLC) gets the axis back. If the control's drive enable is still on, it switches the axis on again right away.`)
    ? ["POST", "/setup", { active: false }] : null),
    "Drive enable off, then C4700 off: master communication again", inSetup, "Setup mode is off");
  const on = setupButton(["On", "Drive enable on"], () => ["POST", "/setup/power", { on: true }],
    "P-0-0120 bits 15/14 (Drive On, enable), positioning mode; the axis holds its position",
    () => inSetup() && !isOn() && !axisSt().error, () => (!inSetup() ? "Start setup mode first" : isOn() ? "Drive enable is on" : "The axis has an error: clear it first"));
  const off = setupButton(["Off", "Drive enable off"], () => ["POST", "/setup/power", { on: false }],
    "Drive On off (best possible deceleration), then enable off", () => inSetup() && isOn(), "Drive enable is off");
  return deOpenBox(gb("Setup mode", { note: "Setup mode (easy startup) moves the axis from this page without the control. Don't save to drive memory (C2200) while it is on: the drive would start in setup mode after the next power on (the app refuses it)." },
    deStatus({ idn: "P-0-4085", bit: SETUP_CMD_BIT, label: "Setup mode", on: "On: master communication is off", off: "Off", warn: true,
      hint: "P-0-4085 (C4700) started = setup mode on, as DRIVE Engineering shows it. P-0-0115 bit 11 is not used: on the XCS2 it stays off until drive enable (X3, 0.11)" }),
    deOut({ label: "Axis state", idns: ["P-0-0115"], live: true, hint: "Bits 15/14 of P-0-0115",
      fn: () => { const r = ready("P-0-0115"); return r === null ? "–" : [READY[r], r === 3 ? "warn" : ""]; } }),
    tRow("Setup mode", btnRow(start, exit), "Start / exit setup mode (P-0-4085, C4700)"),
    tRow("Drive enable", btnRow(on, off), "Drive enable in setup mode (P-0-0120)")));
}

// --- jog ----------------------------------------------------------------------------------------------------

// hold-to-run: the page confirms every 200 ms, the backend stops the axis after 0.5 s without a confirmation
const JOG = { stop: null };

function holdButton(text, dir, hint) {
  const b = el("button", "btn jog", text);
  b.dataset.dir = dir;
  let timer = null;
  let url = null;
  let busy = false;
  const send = async (d) => {
    if (busy && d !== "stop") return;
    busy = true;
    try {
      await api("POST", url, { direction: d });
    } catch (e) {
      if (d !== "stop") { stop(); banner(`Jog ${dir}: ${e.message}`); }
      else banner("Jog stop: " + e.message);
    } finally {
      busy = false;
    }
  };
  const go = (ev) => {
    if (b.disabled || timer) return;
    if (ev) ev.preventDefault();
    url = setupUrl("/jog");                                  // this axis, even if another one gets selected
    b.classList.add("on");
    b.setAttribute("aria-pressed", "true");
    send(dir);
    timer = setInterval(() => { if (!b.isConnected) stop(); else send(dir); }, 200);
    JOG.stop = stop;
  };
  const stop = () => {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
    b.classList.remove("on");
    b.setAttribute("aria-pressed", "false");
    if (JOG.stop === stop) JOG.stop = null;
    busy = false;
    send("stop");
  };
  b.setAttribute("aria-pressed", "false");
  b.addEventListener("pointerdown", (ev) => { if (ev.button !== 0) return; try { b.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ } go(ev); });
  for (const t of ["pointerup", "pointercancel", "lostpointercapture"]) b.addEventListener(t, stop);
  b.addEventListener("keydown", (ev) => { if ((ev.key === " " || ev.key === "Enter") && !ev.repeat) go(ev); });
  b.addEventListener("keyup", (ev) => { if (ev.key === " " || ev.key === "Enter") stop(); });
  b.addEventListener("blur", stop);
  b.addEventListener("contextmenu", (ev) => ev.preventDefault());
  b.onclick = (ev) => ev.preventDefault();
  DE.controls.push({ update() {
    const ok = inSetup() && isOn();
    b.disabled = !ok;
    if (!ok) stop();
    b.title = ok ? hint : !inSetup() ? "Start setup mode first" : "Switch drive enable on first";
  } });
  return b;
}

// leaving the page or the window stops a held jog at once (the watchdog would stop it 0.5 s later anyway)
window.addEventListener("blur", () => JOG.stop && JOG.stop());
document.addEventListener("visibilitychange", () => { if (document.hidden && JOG.stop) JOG.stop(); });

function stepRow() {
  deUse("P-0-1450");
  const tr = el("tr");
  tr.dataset.idn = full("P-0-1450");
  const th = el("th", "", "Step");
  th.scope = "row";
  const td = el("td", "de-v");
  const inp = el("input", "de-box de-step");
  inp.type = "number";
  inp.step = "any";
  inp.value = "10";
  inp.setAttribute("aria-label", "Step distance");
  inp.title = "Distance of one step, in the position unit; written to P-0-1450 when a step starts";
  const u = el("td", "de-unit");
  const step = (sign) => setupButton(sign > 0 ? ["Step +", "Step +"] : ["Step −", "Step −"], () => {
    const n = parseFloat(inp.value);
    if (!Number.isFinite(n) || !n) { banner("Step: enter a distance other than 0"); return null; }
    return ["POST", "/step", { distance: sign * Math.abs(n) }];
  }, `Moves ${sign > 0 ? "forward" : "back"} by the distance from the actual position (P-0-1454 relative positioning)`,
  () => inSetup() && isOn(), () => (!inSetup() ? "Start setup mode first" : "Switch drive enable on first"));
  td.append(inp);
  tr.append(th, td, u);
  th.textContent = "Step distance";
  DE.controls.push({ update() { const p = DE.vals[full("P-0-1450")]; u.textContent = (p && p.unit) || ""; } });
  return [tr, tRow("Step", btnRow(step(-1), step(1)), "Move the step distance once")];
}

function jogBox() {
  const stop = setupButton(["Stop", "Jog stop"], () => ["POST", "/jog", { direction: "stop" }], "Stops the axis (P-0-1454 positioning stop)",
    () => inSetup() && isOn(), "Drive enable is off");
  return deOpenBox(gb("Jog", { note: "Jog moves while the button is held (mouse, touch, or Space on the focused button) and stops when it is released. If this page stops confirming (network, closed window), the app stops the axis after 0.5 s. Steps move the distance once. The velocity and ramps apply at the next start." },
    deValue({ idn: "P-0-1451", label: "Velocity" }),
    deValue({ idn: "P-0-1452", label: "Acceleration" }),
    deValue({ idn: "P-0-1453", label: "Deceleration" }),
    tRow("Jog", btnRow(holdButton("◀ Jog −", "-", "Hold to move in the negative direction (P-0-1454 jog −)"),
      holdButton("Jog + ▶", "+", "Hold to move in the positive direction (P-0-1454 jog +)"), stop), "Hold to run"),
    ...stepRow(),
    deValue({ idn: "S-0-0051", label: "Actual position", live: true }),
    deValue({ idn: "S-0-0040", label: "Actual velocity", live: true }),
    deValue({ idn: "S-0-0084", label: "Torque/force", live: true })));
}

function openSetup() {
  if (!S.sel) return;
  const body = dePage("setup mode", "Setup mode",
    "Move the axis from this page without the control (easy startup mode): drive enable, jog and steps");
  body.appendChild(deGrid(setupBox(), jogBox()));
  deUse(["P-0-0115"], true);
  deFinish(body, "Setup mode");
}

// --- autotune -----------------------------------------------------------------------------------------------

const TUNE = { job: null, timer: null, enable: true, axis: null };
const TUNE_BITS = [[0, "Optimize with drive enable (the axis moves)"], [1, "Velocity loop"], [2, "Position loop"],
  [3, "Frequency response (resonances)"], [4, "Filters for resonances"], [5, "Determine load inertia (P-0-4010)"],
  [6, "Acceleration feedforward"], [7, "Max. acceleration (P-0-0168)"], [8, "Offset for the inertia test"]];
const APPLICATIONS = [[0, "Machine tool: good load stability"], [1, "Nibbling machine: short settling times"],
  [2, "Travelling separator: less dynamic"], [3, "Roll feed: very high load inertia"], [4, "Handling axis: vibration-prone systems"]];
const travelMode = () => deBit("P-0-0165", 0x200);
const fmtSecs = (s) => (s < 60 ? `${Math.round(s)} s` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`);

async function tuneLoad() {
  if (!S.sel) return;
  const k = key(S.sel.drive, S.sel.sub);
  try {
    const job = await api("GET", setupUrl("/autotune"));
    if (TUNE.axis !== k) return;
    TUNE.job = job;
  } catch (e) {
    banner("Autotune: " + e.message);
  }
  deUpdate();
  clearTimeout(TUNE.timer);
  if (TUNE.job && TUNE.job.state === "running" && $("tune-state") && $("tune-state").isConnected) {
    TUNE.timer = setTimeout(tuneLoad, 500);
  } else if (TUNE.job && TUNE.job.state !== "running") {
    pollStatus();
  }
}

function tuneRunBox() {
  const enable = el("input");
  enable.type = "checkbox";
  enable.checked = TUNE.enable;
  enable.onchange = () => { TUNE.enable = enable.checked; };
  const enLab = el("label", "de-radio");
  enLab.append(enable, " Switch drive enable on for the run (and off after it)");
  enLab.title = "Whether C1800 needs drive enable from the page is not known yet for this drive: leave it on";
  const running = () => TUNE.job && TUNE.job.state === "running";
  const start = setupButton(["Start", "Start autotune (C1800)"], () => {
    const moves = deBit("P-0-0165", 1);
    const range = travelMode() ? `the travel distance P-0-0169 (${fieldValue(DE.vals[full("P-0-0169")] || {})})`
      : `the end positions P-0-0166..P-0-0167`;
    if (!window.confirm(`Start autotune on ${S.sel.label}?\n\n` + (moves
      ? `The axis MOVES BY ITSELF within ${range}, with the velocity P-0-0171 and acceleration P-0-0170. Overshoots can go beyond it. Keep the travel range clear and the emergency stop at hand.\n\n`
      : "The axis does not move (P-0-0165 bit 0 is off): the values are calculated from the parameters.\n\n")
      + "The loop values change. Undo puts the old ones back.")) return null;
    return ["POST", "/autotune", { enable: TUNE.enable }];
  }, "Runs P-0-0162 (C1800) with the options above; the values before and after are kept for Undo",
  () => inSetup() && !running() && !axisSt().error,
  () => (!inSetup() ? "Start setup mode first" : running() ? "Autotune is running" : "The axis has an error: clear it first"), "btn primary",
  (r) => { TUNE.job = r; tuneLoad(); });
  const cancel = setupButton(["Cancel", "Cancel autotune"], () => ["DELETE", "/autotune"], "Aborts C1800 (the command is cleared) and switches drive enable off",
    running, "Autotune is not running", undefined, () => tuneLoad());
  const stTr = el("tr");
  const th = el("th", "", "State");
  th.scope = "row";
  const td = el("td");
  td.colSpan = 2;
  const out = el("output", "de-out");
  out.id = "tune-state";
  td.appendChild(out);
  stTr.append(th, td);
  DE.controls.push({ update() {
    const j = TUNE.job;
    if (!j) { out.textContent = "…"; return; }
    const d = (j.state === "failed" && j.failure && j.failure.number ? j.failure : j.diagnosis) || {};   // the drive's reason (C18xx)
    const age = j.started ? fmtSecs(((j.finished || Date.now() / 1000) - j.started)) : "";
    const text = { idle: "Not run on this axis yet", running: `Running ${age}${j.info ? ": " + j.info : ""}`,
      done: `Done in ${age} (${fmtTime(j.finished)})`, failed: `Failed (${j.result || "error"}) after ${age}` }[j.state] || j.state;
    out.textContent = text + (j.error ? ` – ${j.error}` : d.number ? ` – ${d.number} ${d.text}` : "") + (j.undone ? " · undone " + fmtTime(j.undone) : "");
    out.className = "de-out" + (j.state === "failed" ? " bad" : j.state === "running" ? " warn" : "");
  } });
  return deOpenBox(gb("Run", { note: "Autotune runs in setup mode. It can take minutes (a frequency response longer); the page shows the drive's diagnosis meanwhile." },
    tRow("Drive enable", enLab), tRow("Autotune", btnRow(start, cancel)), stTr));
}

function tuneResultBox() {
  const table = el("table", "de-t de-cmp");
  const head = el("thead");
  const hr = el("tr");
  for (const h of ["Parameter", "Before", "After", "Unit"]) hr.appendChild(el("th", "", h));
  head.appendChild(hr);
  const tb = el("tbody");
  table.append(head, tb);
  const undo = setupButton(["Undo", "Undo autotune"], () => (window.confirm(`Write the values from before the last autotune back to ${S.sel.label}?`)
    ? ["POST", "/autotune/undo"] : null),
  "Writes the values from before the last autotune back (only those that changed and that can be written)",
  () => TUNE.job && TUNE.job.before && Object.keys(TUNE.job.before).length && TUNE.job.state !== "running",
  "No autotune result on this axis", undefined, () => tuneLoad());
  DE.controls.push({ update() {
    const j = TUNE.job || {};
    const b = j.before || {}, a = j.after || {};
    const idns = Object.keys(b);
    tb.replaceChildren();
    if (!idns.length) {
      const tr = el("tr");
      const td = el("td", "muted", "No autotune result on this axis yet");
      td.colSpan = 4;
      tr.appendChild(td);
      tb.appendChild(tr);
      return;
    }
    for (const idn of idns) {
      const tr = deTag(el("tr"), idn);
      const after = a[idn] ? a[idn].value : "";
      const changed = a[idn] && String(after) !== String(b[idn].value);
      tr.classList.toggle("changed", !!changed);
      const name = el("th", "", `${b[idn].name || S.catalog.names[idn] || idn}`);
      name.scope = "row";
      name.title = idn.replace(/\.0\.0$/, "") + (b[idn].readonly ? " – result only: Undo doesn't write it" : "");
      tr.append(name, el("td", "", String(b[idn].value)), el("td", changed ? "chg" : "", a[idn] ? String(after) : "–"), el("td", "de-unit", b[idn].unit || ""));
      tb.appendChild(tr);
    }
  } });
  return deOpenBox(gb("Result", { note: "Values before and after the last autotune of this axis (kept in the app's data). Changed values are marked. Save to drive memory (Commissioning, Finish) after leaving setup mode to keep them after power off." },
    table, tRow("Undo", undo)));
}

function openAutotune() {
  if (!S.sel) return;
  TUNE.axis = key(S.sel.drive, S.sel.sub);
  TUNE.job = null;
  const body = dePage("autotune", "Autotune",
    "Automatic control loop setting (C1800): the drive moves the axis, measures it and sets the velocity and position loop");
  const opts = gb("What to optimize", { note: "P-0-0165. Without the first option the axis does not move and the values are calculated from the motor data and the load inertia (P-0-4010)." },
    ...TUNE_BITS.map(([bit, label]) => tRow(label, deCheck({ idns: ["P-0-0165"], bit: 1 << bit, label: "On", hint: `P-0-0165 bit ${bit}` }))));
  const range = gb("Motion range", { note: "Where the axis may move during autotune. Overshoots can exceed it: never set the mechanical limits here." },
    tRow("Range given by", deRadios({ idns: ["P-0-0165"], mask: 0x200, hint: "P-0-0165 bit 9",
      options: [{ label: "End positions", bits: 0 }, { label: "Travel distance from here", bits: 0x200 }] })),
    deValue({ idn: "P-0-0166", label: "End position negative", enabled: () => travelMode() === false, hint: "Used with “End positions”" }),
    deValue({ idn: "P-0-0167", label: "End position positive", enabled: () => travelMode() === false, hint: "Used with “End positions”" }),
    deValue({ idn: "P-0-0169", label: "Travel distance", enabled: () => travelMode() === true, hint: "Used with “Travel distance”; the sign gives the direction" }),
    deValue({ idn: "P-0-0171", label: "Velocity" }),
    deValue({ idn: "P-0-0170", label: "Acceleration" }),
    deValue({ idn: "S-0-0051", label: "Actual position", live: true }));
  const dyn = gb("Dynamics",
    deValue({ idn: "P-0-0163", label: "Damping (0.5 max. … 10 min. dynamics)" }),
    deSelect({ idns: ["P-0-0164"], mask: 0xFFFF, label: "Application", hint: "P-0-0164: control strategy for the velocity loop",
      options: () => APPLICATIONS.map(([v, label]) => ({ bits: v, label })) }));
  body.appendChild(deGrid(setupBox(), deOpenBox(opts), deOpenBox(range), dyn, tuneRunBox(), tuneResultBox()));
  deUse(["P-0-0115", "P-0-0165"], false);
  deFinish(body, "Autotune");
  tuneLoad();
}
