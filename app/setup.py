# SPDX-License-Identifier: MIT

"""Setup mode (easy startup), drive enable, jog and the automatic control loop setting (autotune, C1800) of one axis,
all through DRIVE Connect's parameter nodes. The axis moves: every call is a user action from the page.

Facts from the reference book R911425449 Ed. 02 and the functions manual R911425358 Ed. 02 (8.5.3):
  P-0-4085  C4700 Easy Startup: activate mode. Started = setup mode on, cleared = off (the previous state and master
            communication come back). Starting it switches OFF master communication (the master's command values
            are ignored); in PM the drive goes to OM itself. Needs: no error, drive ready ("bb").
  P-0-0115  bit 11 = setup mode active per the manual, BUT on the XCS2 over DRIVE Connect (X3 .22, 2026-11-08) it stays
            off while setup mode is on (DRIVE Engineering's start: P-0-4085 0b11, dataState 7, bit 11 off; bit 11 came on
            only with drive enable). Setup mode = C4700 running (drive.setup_active), as DRIVE Engineering shows it.
  P-0-0120  control word in setup mode: bits 12/11/9/8 internal operation mode (10x00 velocity, 10x01 torque,
            10x11 drive-controlled positioning; bit 12 is set by the drive), bit 13 Drive Halt (1 = inactive),
            bit 14 drive enable (1 -> 0 torque off at once), bit 15 Drive On (1 -> 0 best possible deceleration).
  P-0-1450..1456  positioning in setup mode: command value, velocity, acceleration, deceleration, control word,
            acknowledgment, jerk. Control word P-0-1454: bit 0 toggled = take the command value and the ramps;
            bits 8/2/1 = 000 positioning, 001 jog +, 010 jog -, 011 stop; bit 3 relative, bit 4 relative to the actual
            position (S-0-0386) instead of the last target.
  C2200 (S-0-0264) must not run in setup mode: the setup settings would be stored and active after the next power on.
  P-0-0162  C1800 automatic control loop setting; P-0-0165 what it does (bit 0 with drive enable = the axis moves,
            1 velocity loop, 2 position loop, 3 frequency response -> P-0-0181/0182, 4 filters, 5 load inertia ->
            P-0-4010, 6 acceleration feedforward, 7 max. acceleration -> P-0-0168, 8 offset, 9 travel distance
            P-0-0169 instead of the end positions P-0-0166/0167), P-0-0163 damping (0.5 max .. 10 min dynamics),
            P-0-0164 application, P-0-0170 acceleration, P-0-0171 velocity.

NOT YET SEEN ON A DEVICE (decided by the first test with the user present): whether DRIVE Connect accepts P-0-0120 /
P-0-1454 writes while setup mode is on, the dataState of C4700 while it stays active (the app waits for P-0-0115
bit 11 instead), whether C1800 needs drive enable from us (the page switches it on by default), how ctrlX MOTION and
the PLC react to losing the axis, and the jog watchdog timing over EoE.
"""

import json
import math
import os
import threading
import time

from app import drive as d
from app.framework.bus import BusError

ES_CMD = "P-0-4085.0.0"          # C4700 setup mode
ES_CTRL = "P-0-0120.0.0"         # control word in setup mode
POS_VALUE = "P-0-1450.0.0"       # positioning command value
POS_VEL = "P-0-1451.0.0"         # positioning velocity
POS_CTRL = "P-0-1454.0.0"        # positioning control word
POS_ACK = "P-0-1455.0.0"         # positioning acknowledgment
SAVE_MEMORY = "S-0-0264.0.0"     # C2200 backup working memory
TUNE_CMD = "P-0-0162.0.0"        # C1800
TUNE_CTRL = "P-0-0165.0.0"


CTRL_POSITIONING = 0x1300        # P-0-0120 bits 12/9/8: internal operation mode 11, drive-controlled positioning
CTRL_RUN = 0x2000                # bit 13: Drive Halt inactive
CTRL_ENABLE = 0x4000             # bit 14
CTRL_ON = 0x8000                 # bit 15
CTRL_OFF = CTRL_POSITIONING | CTRL_RUN
CTRL_POWER = CTRL_OFF | CTRL_ENABLE | CTRL_ON

JOG_BITS = {"+": 0b010, "-": 0b100, "stop": 0b110}     # P-0-1454 bits 2/1 (bit 8 = 0)
STEP_BITS = 0b11000                                    # positioning, relative (bit 3) to the actual position (bit 4)

# the parameters C1800 can change (shown before/after, put back by Undo)
TUNE_IDNS = ["S-0-0100.0.0", "S-0-0101.0.0", "P-0-0004.0.0", "S-0-0104.0.0", "S-0-0348.0.0", "P-0-4010.0.0",
             "P-0-0168.0.0", "P-0-0181.0.0", "P-0-0182.0.0", "P-0-1120.0.0", "P-0-1121.0.0", "P-0-1122.0.0",
             "P-0-1123.0.0", "P-0-1124.0.0", "P-0-1125.0.0"]
TUNE_INPUTS = ["P-0-0165.0.0", "P-0-0166.0.0", "P-0-0167.0.0", "P-0-0169.0.0", "P-0-0170.0.0", "P-0-0171.0.0"]


def _number(text):
    try:
        return float(str(text).split()[0])
    except (ValueError, IndexError):
        return None


def _too_short(vals, ctrl):
    """C1806 "Travel range exceeded" before the drive says it: speeding up to P-0-0171 and slowing down again at
    P-0-0170 needs v^2/a. X3 .22 2026-11-08: 1000 rpm at 10 rad/s^2 needs ~63000 deg, the travel was 360 deg -> C1806
    after 2 s. Checked only for rotary units (rpm, rad/s^2, deg); None if it fits or the units are others."""
    v, a = vals["P-0-0171.0.0"], vals["P-0-0170.0.0"]
    if str(v.get("unit")).strip() != "rpm" or str(a.get("unit")).strip() not in ("rad/s²", "rad/s^2", "rad/s2"):
        return None
    if ctrl & (1 << 9):
        t = vals["P-0-0169.0.0"]
        travel, unit = _number(t.get("value")), t.get("unit")
    else:
        lo, hi = vals["P-0-0166.0.0"], vals["P-0-0167.0.0"]
        travel, unit = (_number(hi.get("value")) or 0) - (_number(lo.get("value")) or 0), hi.get("unit")
    if str(unit).strip() not in ("°", "deg") or not travel:
        return None
    vel = _number(v.get("value")) * 2 * math.pi / 60          # rad/s
    acc = _number(a.get("value"))
    need = vel * vel / acc * 180 / math.pi                    # deg: up to speed and down again
    if need <= abs(travel):
        return None
    vmax = math.sqrt(acc * abs(travel) * math.pi / 180) * 60 / (2 * math.pi)
    amin = vel * vel / (abs(travel) * math.pi / 180)
    return (f"the travel ({abs(travel):g} deg) is too short for {_number(v.get('value')):g} rpm at {acc:g} rad/s² "
            f"(needs {need:.0f} deg, the drive would stop with C1806 Travel range exceeded): lower the velocity "
            f"P-0-0171 to at most {vmax:.0f} rpm, raise the acceleration P-0-0170 to at least {amin:.0f} rad/s², "
            f"or allow more travel")


class SetupTools:
    KEEPALIVE_S = 0.5       # hold-to-run: the page confirms every 200 ms; silence this long stops the jog
    START_S = 30.0          # C4700 until P-0-0115 bit 11 (15 s timed out on the X3 .22, 2026-11-08)
    ENABLE_S = 10.0         # drive enable until AF (relative encoders find the commutation first)
    TUNE_S = 900.0          # C1800 (a frequency response takes a while)

    def __init__(self, core, data_dir):
        self.core = core
        self.lock = threading.Lock()
        self.jogs = {}              # (drive, sub) -> {"dir", "seen", "token"}
        self.tunes = {}             # (drive, sub) -> job dict
        self.cancel = {}            # (drive, sub) -> threading.Event of the running autotune
        self.watchdog = None
        self.path = os.path.join(data_dir, "autotune.json")      # before/after of the last run per axis (Undo)
        self.log = core.log

    # --- small helpers ---------------------------------------------------------------------------------------

    def _path(self, drive, sub, idn):
        return self.core.param_path(drive, sub, idn)

    def _read(self, token, drive, sub, idn):
        with self.core.bus.session(token):
            raw = self.core.bus.read(self._path(drive, sub, idn))
        return raw.get("data") if isinstance(raw, dict) else raw

    def _read_state(self, token, drive, sub, idn):
        with self.core.bus.session(token):
            raw = self.core.bus.read(self._path(drive, sub, idn))
        return raw.get("dataState") if isinstance(raw, dict) else None

    def _write(self, token, drive, sub, idn, number, shown=None):
        """number written in the format the parameter shows (binary parameters as 0b...)."""
        if shown is None:
            shown = self._read(token, drive, sub, idn)
        with self.core.bus.session(token):
            self.core.bus.write(self._path(drive, sub, idn) + "/data", [d.format_like(shown, number)])

    def _write_text(self, token, drive, sub, idn, text):
        with self.core.bus.session(token):
            self.core.bus.write(self._path(drive, sub, idn) + "/data", [text])

    def _word(self, token, drive, sub, idn):
        return d.parse_int(self._read(token, drive, sub, idn)) or 0

    def _wait(self, test, timeout_s, step_s=0.1):
        end = time.monotonic() + timeout_s
        while True:
            if test():
                return True
            if time.monotonic() > end or self.core._stop.is_set():
                return False
            time.sleep(step_s)

    def _status(self, token, drive, sub):
        return self.core.status(token, drive, sub)       # "setup" = C4700 running (drive.setup_active)

    def _setup_on(self, token, drive, sub):
        with self.core.bus.session(token):
            raw = self.core.bus.read(self._path(drive, sub, ES_CMD))
        if not isinstance(raw, dict):
            return False
        return d.setup_active(raw.get("data"), raw.get("dataState"))

    def _need_setup(self, st, enabled=False):
        if not st["setup"]:
            raise ValueError("setup mode is off: start it first")
        if enabled and st["state"] != "AF":
            raise ValueError(f"drive enable is off ({st['state'] or 'not ready'}): switch it on first")

    # --- setup mode --------------------------------------------------------------------------------------

    def state(self, token, drive, sub) -> dict:
        st = self._status(token, drive, sub)
        key = (drive, sub)
        with self.lock:
            jog = self.jogs.get(key)
            tune = dict(self.tunes[key]) if key in self.tunes else None
        return {"setup": st["setup"], "state": st["state"], "mode": st["mode"], "error": st["error"],
                "diagnosis": st["diagnosis"], "jog": jog["dir"] if jog else None, "autotune": tune}

    def start(self, token, drive, sub) -> dict:
        """C4700 on. P-0-0120 is set to "positioning, enable off" first: a control word left with enable on from an
        earlier session would switch the drive on the moment setup mode starts."""
        st = self._status(token, drive, sub)
        if st["setup"]:
            return {"result": "active", "diagnosis": st["diagnosis"]}
        if st["error"]:
            raise ValueError(f"the axis has an error ({st['diagnosis'].get('number') or 'P-0-0115 bit 13'} "
                             f"{st['diagnosis'].get('text', '')}): clear it first")
        if self.core.clear_load_command(drive, sub):       # a load DRIVE Connect left in error blocks C4700 (C6704)
            st = self._status(token, drive, sub)
        if st["state"] not in ("bb", "Ab", "AF"):
            raise ValueError("the axis is not ready for operation (bb): setup mode needs it")
        self._write(token, drive, sub, ES_CTRL, CTRL_OFF)
        self._write(token, drive, sub, ES_CMD, d.CMD_START)
        failed = []

        def on():
            if d.command_status(self._read_state(token, drive, sub, ES_CMD)) == "error":
                failed.append(True)
                return True
            return self._setup_on(token, drive, sub)
        ok = self._wait(on, self.START_S, 0.2) and not failed
        if not ok and not failed and self._setup_on(token, drive, sub):
            ok = True                                                   # it came on just now: never call that a timeout
        diag = d.diagnosis(self._read(token, drive, sub, d.DIAG_TEXT))
        if not ok:
            self._write(token, drive, sub, ES_CMD, d.CMD_CLEAR)        # don't leave a half-started command
            return {"result": "error" if failed else "timeout", "diagnosis": diag}
        self._invalidate(drive, sub)
        return {"result": "active", "diagnosis": diag}

    def stop(self, token, drive, sub) -> dict:
        """Jog stop, drive enable off, then C4700 off: the master gets the axis back."""
        key = (drive, sub)
        with self.lock:
            if key in self.tunes and self.tunes[key].get("state") == "running":
                raise ValueError("autotune is running: cancel it first")
        st = self._status(token, drive, sub)
        if st["setup"]:
            self._jog_write(token, drive, sub, "stop")
            if st["state"] == "AF":
                self.power(token, drive, sub, False)
        self._write(token, drive, sub, ES_CMD, d.CMD_CLEAR)
        ok = self._wait(lambda: not self._setup_on(token, drive, sub), self.START_S, 0.2)
        self._invalidate(drive, sub)
        return {"result": "off" if ok else "timeout", "diagnosis": d.diagnosis(self._read(token, drive, sub, d.DIAG_TEXT))}

    def power(self, token, drive, sub, on: bool) -> dict:
        """Drive enable in setup mode (P-0-0120, positioning mode). Off = Drive On off first (best possible
        deceleration), then enable off."""
        st = self._status(token, drive, sub)
        self._need_setup(st)
        if on:
            self._jog_write(token, drive, sub, "stop")     # P-0-1454 "stop": nothing moves when the drive comes on
            self._write(token, drive, sub, ES_CTRL, CTRL_POWER)
            ok = self._wait(lambda: self.core.status(token, drive, sub)["state"] == "AF", self.ENABLE_S, 0.2)
        else:
            self._forget_jog(drive, sub)
            self._write(token, drive, sub, ES_CTRL, CTRL_OFF | CTRL_ENABLE)
            self._wait(lambda: self.core.status(token, drive, sub)["state"] != "AF", 5.0, 0.2)
            self._write(token, drive, sub, ES_CTRL, CTRL_OFF)
            ok = self._wait(lambda: self.core.status(token, drive, sub)["state"] != "AF", 2.0, 0.2)
        st = self.core.status(token, drive, sub)
        return {"result": ("on" if on else "off") if ok else "timeout", "state": st["state"], "diagnosis": st["diagnosis"]}

    def refuse_in_setup(self, token, drive, sub, idn):
        """C2200 (save to drive memory) would store the setup mode settings: refused while setup mode is on."""
        if d.normalize_idn(idn) == SAVE_MEMORY and self._setup_on(token, drive, sub):
            raise ValueError("not in setup mode: C2200 would store the setup settings in the drive (manual 8.5.3). "
                             "Exit setup mode first")

    def _invalidate(self, drive, sub):
        ax = self.core.axis(drive, sub)
        with ax.lock:
            ax.params.clear()

    # --- jog (hold to run) and steps -------------------------------------------------------------------------

    def _jog_write(self, token, drive, sub, direction):
        """P-0-1454 with the jog bits; bit 0 toggles so the drive takes the current velocity and ramps."""
        shown = self._read(token, drive, sub, POS_CTRL)
        cur = d.parse_int(shown) or 0
        toggle = (cur & 1) ^ 1 if direction != "stop" else cur & 1
        word = (cur & ~0b1_0000_0111 & 0xFFFF) | JOG_BITS[direction] | toggle
        self._write(token, drive, sub, POS_CTRL, word, shown)

    def _forget_jog(self, drive, sub):
        with self.lock:
            self.jogs.pop((drive, sub), None)

    def jog(self, token, drive, sub, direction) -> dict:
        """"+" / "-": start, or keep a running jog alive (the page calls every 200 ms while the button is held);
        "stop": stop. A jog that is not confirmed for KEEPALIVE_S is stopped by the watchdog."""
        if direction not in JOG_BITS:
            raise ValueError('"direction" must be "+", "-" or "stop"')
        key = (drive, sub)
        if direction == "stop":
            self._forget_jog(drive, sub)
            self._jog_write(token, drive, sub, "stop")
            return {"jog": None}
        with self.lock:
            run = self.jogs.get(key)
            if run and run["dir"] == direction:
                run["seen"] = time.monotonic()
                run["token"] = token
                return {"jog": direction}
        st = self._status(token, drive, sub)
        self._need_setup(st, enabled=True)
        vel = _number(self._read(token, drive, sub, POS_VEL))
        if not vel:
            raise ValueError("the jog velocity (P-0-1451) is 0: enter a velocity first")
        with self.lock:
            self.jogs[key] = {"dir": direction, "seen": time.monotonic(), "token": token}
        try:
            self._jog_write(token, drive, sub, direction)
        except Exception:
            self._forget_jog(drive, sub)
            raise
        self._start_watchdog()
        return {"jog": direction}

    def step(self, token, drive, sub, distance) -> dict:
        """Move a fixed distance from the actual position (relative positioning in setup mode)."""
        if isinstance(distance, bool) or not isinstance(distance, (int, float)) or not math.isfinite(distance) or not distance:
            raise ValueError('"distance" must be a number other than 0')
        with self.lock:
            if (drive, sub) in self.jogs:
                raise ValueError("a jog is running: release the jog button first")
        st = self._status(token, drive, sub)
        self._need_setup(st, enabled=True)
        if not _number(self._read(token, drive, sub, POS_VEL)):
            raise ValueError("the velocity (P-0-1451) is 0: enter a velocity first")
        self._write_text(token, drive, sub, POS_VALUE, f"{distance:g}")
        shown = self._read(token, drive, sub, POS_CTRL)
        cur = d.parse_int(shown) or 0
        word = (cur & ~0b1_0001_1111 & 0xFFFF) | STEP_BITS | ((cur & 1) ^ 1)
        self._write(token, drive, sub, POS_CTRL, word, shown)
        return {"result": "started", "distance": distance}

    def stop_jogs(self):
        """The app stops: stop every running jog."""
        with self.lock:
            runs = list(self.jogs.items())
            self.jogs.clear()
        for (drive, sub), run in runs:
            try:
                self._jog_write(run["token"], drive, sub, "stop")
            except Exception as e:
                self.log(f"jog {drive}/{sub}: stop failed: {e}")

    def _start_watchdog(self):
        with self.lock:
            if self.watchdog and self.watchdog.is_alive():
                return
            self.watchdog = threading.Thread(target=self._watch, name="jog-watchdog", daemon=True)
            self.watchdog.start()

    def _watch(self):
        while not self.core._stop.is_set():
            now = time.monotonic()
            with self.lock:
                late = [(k, dict(v)) for k, v in self.jogs.items() if now - v["seen"] > self.KEEPALIVE_S]
                if not self.jogs:
                    self.watchdog = None
                    return
            for (drive, sub), run in late:
                try:
                    self._jog_write(run["token"], drive, sub, "stop")
                    with self.lock:
                        if self.jogs.get((drive, sub), {}).get("seen") == run["seen"]:
                            del self.jogs[(drive, sub)]
                    self.log(f"jog {drive}/{sub}: not confirmed for {self.KEEPALIVE_S} s, stopped")
                except Exception as e:           # try again on the next tick
                    self.log(f"jog {drive}/{sub}: stop failed: {e}")
            time.sleep(0.05)

    # --- autotune (C1800) ------------------------------------------------------------------------------------

    def _load(self) -> dict:
        try:
            with open(self.path, encoding="utf-8") as f:
                return json.load(f)
        except (OSError, ValueError):
            return {}

    def _save(self, drive, sub, entry):
        data = self._load()
        data[f"{drive}/{sub}"] = entry
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        with open(self.path + ".tmp", "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
        os.replace(self.path + ".tmp", self.path)

    def _snapshot(self, token, drive, sub) -> dict:
        out = {}
        for p in self.core.read_params(token, drive, sub, TUNE_IDNS):
            if "error" not in p:
                out[p["idn"]] = {"value": p["value"], "name": p["name"], "unit": p["unit"],
                                 "readonly": bool((p.get("attribute") or {}).get("readonly"))}
        return out

    def autotune(self, drive, sub) -> dict:
        """The running job, or the last result (also after a restart, from app data)."""
        with self.lock:
            job = self.tunes.get((drive, sub))
            if job:
                return dict(job)
        last = self._load().get(f"{drive}/{sub}")
        return dict(last, state=last.get("state", "done")) if last else {"state": "idle"}

    def check_inputs(self, token, drive, sub) -> dict:
        vals = {p["idn"]: p for p in self.core.read_params(token, drive, sub, TUNE_INPUTS)}
        ctrl = d.parse_int(vals[TUNE_CTRL].get("value"))
        if ctrl is None:
            raise ValueError("P-0-0165 (what autotune does) is not readable")
        problems = []
        if ctrl & 1:                           # the axis moves
            if not _number(vals["P-0-0171.0.0"].get("value")):
                problems.append("velocity (P-0-0171) is 0")
            if not _number(vals["P-0-0170.0.0"].get("value")):
                problems.append("acceleration (P-0-0170) is 0")
            if ctrl & (1 << 9):
                if not _number(vals["P-0-0169.0.0"].get("value")):
                    problems.append("travel distance (P-0-0169) is 0")
            else:
                lo, hi = _number(vals["P-0-0166.0.0"].get("value")), _number(vals["P-0-0167.0.0"].get("value"))
                if lo is None or hi is None or not lo < hi:
                    problems.append("the end positions P-0-0166 < P-0-0167 are not set")
        if ctrl & 1 and not problems:
            short = _too_short(vals, ctrl)
            if short:
                problems.append(short)
        if problems:
            raise ValueError("autotune can't start: " + ", ".join(problems))
        return {"control": ctrl, "moves": bool(ctrl & 1)}

    def start_autotune(self, token, drive, sub, enable=True) -> dict:
        key = (drive, sub)
        with self.lock:
            if self.tunes.get(key, {}).get("state") == "running":
                raise ValueError("autotune is running already")
        st = self._status(token, drive, sub)
        self._need_setup(st)
        with self.lock:
            if key in self.jogs:
                raise ValueError("a jog is running: release the jog button first")
        inputs = self.check_inputs(token, drive, sub)
        before = self._snapshot(token, drive, sub)
        job = {"state": "running", "started": time.time(), "finished": None, "info": "starting",
               "diagnosis": st["diagnosis"], "moves": inputs["moves"], "before": before, "after": {}}
        cancel = threading.Event()
        with self.lock:
            self.tunes[key] = job
            self.cancel[key] = cancel
        threading.Thread(target=self._run_tune, args=(token, drive, sub, bool(enable), cancel), daemon=True,
                         name=f"autotune {drive}/{sub}").start()
        return dict(job)

    def cancel_autotune(self, drive, sub) -> dict:
        with self.lock:
            ev = self.cancel.get((drive, sub))
        if ev:
            ev.set()
        return self.autotune(drive, sub)

    def _job(self, drive, sub, **changes):
        with self.lock:
            self.tunes[(drive, sub)].update(changes)

    def _run_tune(self, token, drive, sub, enable, cancel):
        we_enabled = False
        result = "error"
        try:
            if enable and self.core.status(token, drive, sub)["state"] != "AF":
                self._job(drive, sub, info="switching drive enable on")
                r = self.power(token, drive, sub, True)
                if r["result"] != "on":
                    raise RuntimeError(f"drive enable did not come on ({r['state'] or 'not ready'}"
                                       f"{', ' + r['diagnosis'].get('number', '') if r['diagnosis'].get('number') else ''})")
                we_enabled = True
            self._job(drive, sub, info="C1800 running")
            self._write(token, drive, sub, TUNE_CMD, d.CMD_START)
            end = time.monotonic() + self.TUNE_S
            try:
                while True:
                    result = d.command_status(self._read_state(token, drive, sub, TUNE_CMD))
                    diag = d.diagnosis(self._read(token, drive, sub, d.DIAG_TEXT))
                    self._job(drive, sub, diagnosis=diag)
                    if result in ("error", "interrupted"):
                        # the drive's reason (C18xx) is only shown while the command is in error: keep it before
                        # clearing (X3 .22, 2026-11-08: only "A4003 setup mode active" was left afterwards)
                        if not str(diag.get("number", "")).startswith("C18"):
                            time.sleep(0.3)
                            diag = d.diagnosis(self._read(token, drive, sub, d.DIAG_TEXT))
                        self._job(drive, sub, failure=diag)
                        break
                    if result == "done":
                        break
                    if cancel.is_set():
                        result = "cancelled"
                        break
                    if time.monotonic() > end or self.core._stop.is_set():
                        result = "timeout"
                        break
                    time.sleep(0.25)
            finally:
                self._write(token, drive, sub, TUNE_CMD, d.CMD_CLEAR)       # clearing also aborts a running C1800
            diag = d.diagnosis(self._read(token, drive, sub, d.DIAG_TEXT))
            self._job(drive, sub, diagnosis=diag)
        except Exception as e:                       # shown on the page
            self.log(f"autotune {drive}/{sub}: {e}")
            self._job(drive, sub, error=str(e))
        finally:
            if we_enabled:
                try:
                    self.power(token, drive, sub, False)
                except Exception as e:
                    self.log(f"autotune {drive}/{sub}: drive enable off failed: {e}")
            self._invalidate(drive, sub)
            try:
                after = self._snapshot(token, drive, sub)
            except Exception:
                after = {}
            with self.lock:
                job = self.tunes[(drive, sub)]
                job.update(state="done" if result == "done" else "failed", result=result, after=after,
                           finished=time.time(), info="")
                entry = dict(job)
            try:
                self._save(drive, sub, entry)
            except OSError as e:
                self.log(f"autotune {drive}/{sub}: result not saved: {e}")

    def undo_autotune(self, token, drive, sub) -> dict:
        """Write the values from before the last autotune back (only those that changed)."""
        with self.lock:
            if self.tunes.get((drive, sub), {}).get("state") == "running":
                raise ValueError("autotune is running: cancel it first")
        last = self.autotune(drive, sub)
        before, after = last.get("before") or {}, last.get("after") or {}
        if not before:
            raise ValueError("no autotune result to undo for this axis")
        out = []
        for idn, b in before.items():
            if idn in after and str(after[idn]["value"]) == str(b["value"]):
                continue
            if b.get("readonly"):                  # a result only (e.g. P-0-0168): the drive doesn't take it back
                out.append({"idn": idn, "result": "result only"})
                continue
            try:
                self.core.write_param(token, drive, sub, idn, str(b["value"]))
                out.append({"idn": idn, "result": "restored"})
            except BusError as e:
                out.append({"idn": idn, "result": "failed", "error": str(e)})
        self._invalidate(drive, sub)
        entry = dict(last, undone=time.time(), after=self._snapshot(token, drive, sub))
        with self.lock:
            if (drive, sub) in self.tunes:
                self.tunes[(drive, sub)] = dict(entry)
        self._save(drive, sub, entry)
        return {"restored": out, "failed": sum(1 for o in out if o["result"] == "failed")}
