# SPDX-License-Identifier: MIT

"""Oscilloscope over several drives: each axis records up to 4 signals with the drive's own oscilloscope, one axis
(the lead) holds the trigger, the others are triggered by the app when the lead has triggered, and the traces are put
on one time axis by each drive's trigger time.

The drive oscilloscope (reference book 0x2BC0..0x2BCA; read on the XCS2, X3 2026-11-08):
  P-0-0023/0024/0147/0148  signal of channel 1-4 (an IDN of P-0-0149; S-0-0000 = off)
  P-0-0021/0022/0145/0146  values of channel 1-4; DRIVE Connect gives them scaled ("10423.9098", unit and decimals of
                           the signal), the fake did raw hex before 0.6.2: both are read
  P-0-0031 time resolution (µs, rounded by the drive to a multiple of its cycle), P-0-0032 values to record (max.
  8192), P-0-0033 values after the trigger, P-0-0150 valid values
  P-0-0026 trigger signal (it also sets P-0-0027's unit and display format), P-0-0027 level, P-0-0025 mask,
  P-0-0030 edge bits (bit 0 rising: from <= level to > level, bit 1
  falling, bit 2 equal)
  P-0-0028 control (bit 0 start, bit 1 external trigger with offset measurement: not used here)
  P-0-0029 status (bit 0 recording, 1 trigger armed, 2 internal trigger, 3 trigger done, 4 values ready, 7 error)
  P-0-0136 manual trigger signal: the trigger of the following axes (trigger signal P-0-0136, level 0, rising)
  P-0-0035.0.1 trigger time "<fine> <coarse>": coarse = Unix seconds, fine = ns ("899965998 1794159179"); the drive
  clock (S-0-1305.0.3) equals the controller's to the second. How closely two drives agree is not measured yet.

The followers are triggered about one status poll plus one write after the lead (~0.1-0.3 s over EoE), so they need
at least that much recording before their trigger; the recording is cut to the time that every axis covers.
"""

import math
import re
import threading
import time

from app import drive as d
from app.framework.bus import BusError

SEL = ("P-0-0023.0.0", "P-0-0024.0.0", "P-0-0147.0.0", "P-0-0148.0.0")
DATA = ("P-0-0021.0.0", "P-0-0022.0.0", "P-0-0145.0.0", "P-0-0146.0.0")
CONTROL, STATUS, MANUAL = "P-0-0028.0.0", "P-0-0029.0.0", "P-0-0136.0.0"
TRIG_SIGNAL, LEVEL, EDGE, AFTER = "P-0-0026.0.0", "P-0-0027.0.0", "P-0-0030.0.0", "P-0-0033.0.0"
MASK = "P-0-0025.0.0"       # trigger mask: ANDed onto signal and level before the compare (binary/hex/decimal signals;
                            # 0 or 0xFFFFFFFF = no mask, reference book 0x2BCA:03)
DT, SIZE, VALID, TRIG_TIME = "P-0-0031.0.0", "P-0-0032.0.0", "P-0-0150.0.0", "P-0-0035.0.1"
OFF = "S-0-0000"
MAX_AXES, MAX_VALUES = 8, 8192
FOLLOW_GAP_S = 0.3          # what a follower must record before its trigger (lead's trigger -> follower's trigger)
POLL_S = 0.05

RECORDING, TRIGGERED, DONE, ERROR = 1, 8, 16, 128


def parse_trigger_time(text):
    """P-0-0035.0.1 "<fine> <coarse>" -> Unix time in s, or None when the drive has none ("0 0")."""
    parts = str(text or "").split()
    if len(parts) != 2:
        return None
    try:
        coarse = int(float(parts[1]))
        fine = float(parts[0]) * (1e-6 if "." in parts[0] else 1e-9)       # "860837.344" µs, or ns as read
    except ValueError:
        return None
    return None if coarse == 0 else coarse + fine


def level_text(shown, text):
    """The trigger level written the way P-0-0027 shows its value (the trigger signal's format): binary 0b..., hex
    0x..., else the decimal text as given. A level typed as 0b/0x for a decimal signal is written as its number."""
    t = str(text or "0").strip()
    cur = str(shown or "").strip().lower()
    n = d.parse_int(t)
    if cur.startswith(("0b", "0x")):
        if n is None:
            raise ValueError(f"trigger level {t!r}: the trigger signal is {'binary' if cur.startswith('0b') else 'hex'}, enter a whole number")
        return d.format_like(shown, n)
    if t.lower().startswith(("0b", "0x")) and n is not None:
        return str(n)
    return t


def scope_value(text, attribute=None):
    """A list element -> number: scaled text is kept, raw hex is scaled with the signal's decimals."""
    t = str(text)
    if re.match(r"^-?\d+\.\d+$", t):
        return float(t)
    try:
        n = int(t[2:], 16) if t.lower().startswith("0x") else int(t)
    except ValueError:
        return None
    a = attribute or {}
    if t.lower().startswith("0x") and a.get("format") == "signed":
        if a.get("length") == "2 bytes":
            n &= 0xFFFF
            n = n - 0x10000 if n >= 0x8000 else n
        elif n >= 0x80000000:
            n -= 0x100000000
    return n / 10 ** int(a.get("decimals") or 0) if t.lower().startswith("0x") else float(n)


def _num(value, what, lo, hi):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or int(value) != value or not lo <= value <= hi:
        raise ValueError(f'"{what}" must be a whole number from {lo} to {hi}')
    return int(value)


def short_idn(text) -> str:
    """S-0-0040 for S-0-0040.0.0, but S-0-1702.0.17 stays whole (0.6.7 cut 4 characters off every name and sent the
    drive "S-0-1702.", which it refused with 0x90037008, invalid data)."""
    idn = d.normalize_idn(text)
    return idn[:-4] if idn.endswith(".0.0") else idn


def validate(cfg) -> dict:
    """The request of POST /scope, checked:
        {"axes": [{"drive", "sub", "label"?, "signals": [IDN or "", up to 4]}, ...]   first axis = lead
         "trigger": {"signal": IDN | "manual", "level": text, "edge": 1|2|4|3...},
         "dt_us": 125.., "values": 1..8192, "after": 0..values}"""
    if not isinstance(cfg, dict):
        raise ValueError("the request must be an object")
    axes = cfg.get("axes")
    if not isinstance(axes, list) or not 1 <= len(axes) <= MAX_AXES:
        raise ValueError(f'"axes": 1 to {MAX_AXES} axes, the first is the lead (it holds the trigger)')
    out, seen = [], set()
    for a in axes:
        if not isinstance(a, dict):
            raise ValueError('each axis: {"drive", "sub", "signals"}')
        k = (str(a.get("drive", "")), str(a.get("sub", "")))
        if k in seen:
            raise ValueError(f"{k[0]}/{k[1]} is listed twice")
        seen.add(k)
        sigs = a.get("signals") or []
        if not isinstance(sigs, list) or len(sigs) > 4:
            raise ValueError("at most 4 signals per axis (the drive has 4 channels)")
        sigs = [short_idn(s) if s and s != OFF else OFF for s in sigs] + [OFF] * (4 - len(sigs))
        out.append({"drive": k[0], "sub": k[1], "label": str(a.get("label") or f"{k[0]}/{k[1]}")[:80], "signals": sigs})
    if all(s == OFF for a in out for s in a["signals"]):
        raise ValueError("choose at least one signal")
    trig = cfg.get("trigger") or {}
    if not isinstance(trig, dict):
        raise ValueError('"trigger": {"signal", "level", "edge"}')
    sig = str(trig.get("signal") or "")
    if sig != "manual":
        if not sig or sig == OFF:
            raise ValueError('"trigger.signal": a signal of the lead axis, or "manual"')
        sig = short_idn(sig)
    edge = _num(trig.get("edge", 1), "trigger.edge", 1, 7)
    level = str(trig.get("level", "0")).strip() or "0"
    if not (re.match(r"^-?\d+(\.\d+)?$", level) or d.parse_int(level) is not None):
        raise ValueError('"trigger.level" must be a number (decimal, 0b... or 0x...)')
    mask = str(trig.get("mask") or "").strip()
    if mask and d.parse_int(mask) is None:
        raise ValueError('"trigger.mask" must be 0b..., 0x... or a whole number')
    values = _num(cfg.get("values", 1000), "values", 2, MAX_VALUES)
    return {"axes": out, "trigger": {"signal": sig, "level": level, "edge": edge, "mask": mask},
            "dt_us": _num(cfg.get("dt_us", 1000), "dt_us", 125, 8_000_000), "values": values,
            "after": _num(cfg.get("after", values // 2), "after", 0, values - 1)}


class ScopeJob:
    """One multi-axis recording at a time (the drives' oscilloscopes are shared by everyone using them)."""

    def __init__(self, core):
        self.core = core
        self.lock = threading.Lock()
        self.job = {"state": "idle"}
        self.cancel = threading.Event()
        self.manual = threading.Event()

    def status(self) -> dict:
        with self.lock:
            return dict(self.job)

    def _set(self, **kw):
        with self.lock:
            self.job.update(kw)

    # data layer access, with the app's own clients (the job runs without the user's token)

    def _path(self, a, idn):
        return self.core.param_path(a["drive"], a["sub"], idn)

    def _each(self, fn, axes):
        return self.core.bg_reads.map(fn, axes)

    def _write(self, bus, a, idn, text):
        try:
            bus.write(self._path(a, idn) + "/data", [str(text)])
        except BusError as e:
            raise RuntimeError(f"{a['label']}: {idn[:-4] if idn.endswith('.0.0') else idn} = {text} not written: {d.drive_error(str(e))}") from None

    def _read(self, bus, a, idn):
        raw = bus.read(self._path(a, idn))
        return self.core._param(idn, raw)

    def _mask(self, bus, a, text):
        """P-0-0025: the mask, or 0 (= none). A drive without it is left alone when no mask is wanted."""
        try:
            shown = self._read(bus, a, MASK)["value"]
        except BusError:
            if text:
                raise RuntimeError(f"{a['label']}: the drive has no trigger mask (P-0-0025)") from None
            return
        self._write(bus, a, MASK, d.format_like(shown, d.parse_int(text) or 0) if str(shown).lower().startswith(("0b", "0x"))
                    else str(d.parse_int(text) or 0))

    def _word(self, bus, a, idn):
        return d.parse_int(self._read(bus, a, idn)["value"]) or 0

    def _control(self, bus, a, start):
        cur = self._read(bus, a, CONTROL)["value"]
        w = d.parse_int(cur) or 0
        self._write(bus, a, CONTROL, d.format_like(cur, (w | 1) if start else (w & ~1)))

    def _manual(self, bus, a, on):
        cur = self._read(bus, a, MANUAL)["value"]
        self._write(bus, a, MANUAL, d.format_like(cur, 1 if on else 0))

    # --- the job ---------------------------------------------------------------------------------------------

    def start(self, cfg) -> dict:
        cfg = validate(cfg)
        for a in cfg["axes"]:
            self.core.axis_path(a["drive"], a["sub"])                     # names checked before the thread starts
        with self.lock:
            if self.job.get("state") in ("setup", "armed", "triggered"):
                raise ValueError("a recording is running: stop it first")
            self.job = {"state": "setup", "info": "setting up the drives", "config": cfg, "started": time.time(),
                        "finished": None, "axes": [{"label": a["label"], "status": 0} for a in cfg["axes"]]}
        self.cancel.clear()
        self.manual.clear()
        threading.Thread(target=self._run, args=(cfg,), daemon=True, name="scope").start()
        return self.status()

    def stop(self) -> dict:
        self.cancel.set()
        with self.lock:
            running = self.job.get("state") in ("setup", "armed", "triggered")
        if not running:
            return self.status()
        for _ in range(100):
            if self.status().get("state") not in ("setup", "armed", "triggered"):
                break
            time.sleep(0.05)
        return self.status()

    def trigger(self) -> dict:
        st = self.status()
        if st.get("state") != "armed" or st["config"]["trigger"]["signal"] != "manual":
            raise ValueError("Trigger now works while a recording with the manual trigger waits for it")
        self.manual.set()
        return st

    def _run(self, cfg):
        axes = cfg["axes"]
        lead, followers = axes[0], axes[1:]
        try:
            self._setup(cfg)
            self._each(lambda bus, a: self._control(bus, a, True), followers)
            self._each(lambda bus, a: self._control(bus, a, True), [lead])
            self._set(state="armed", info="waiting for the trigger of " + lead["label"])
            seen = {}
            self._wait_lead(cfg, lead, followers, seen)
            self._set(state="triggered", info="triggered: recording the values after the trigger")
            self._wait_done(cfg)
            self._set(info="reading the values")
            rec = self._recording(cfg, seen)
            self._set(state="done", info="", recording=rec, finished=time.time())
        except _Cancelled:
            self._set(state="stopped", info="stopped", finished=time.time())
        except Exception as e:                                          # shown on the page
            self._set(state="failed", error=str(e), finished=time.time())
            self.core.log(f"scope: {e}")
        finally:
            try:
                self._each(lambda bus, a: (self._control(bus, a, False), self._manual(bus, a, False)), axes)
            except Exception as e:
                self.core.log(f"scope: clean-up: {e}")

    def _setup(self, cfg):
        t = cfg["trigger"]

        def one(bus, a):
            self._control(bus, a, False)
            self._manual(bus, a, False)
            for sel, sig in zip(SEL, a["signals"]):
                self._write(bus, a, sel, sig)
            self._write(bus, a, DT, cfg["dt_us"])
            self._write(bus, a, SIZE, cfg["values"])
            self._write(bus, a, AFTER, cfg["after"])
            if a is cfg["axes"][0] and t["signal"] != "manual":
                self._write(bus, a, TRIG_SIGNAL, t["signal"])
                # P-0-0027 now has the signal's format: a binary/hex level goes in written that way (user 0.13)
                self._write(bus, a, LEVEL, level_text(self._read(bus, a, LEVEL)["value"], t["level"]))
                self._write(bus, a, EDGE, t["edge"])
                self._mask(bus, a, t.get("mask") or "")
            else:                                       # followers and a manual lead: P-0-0136 rising over 0
                self._write(bus, a, TRIG_SIGNAL, "P-0-0136")
                self._write(bus, a, LEVEL, "0")
                self._write(bus, a, EDGE, 1)
                self._mask(bus, a, "")
            return self._read(bus, a, DT)["value"]
        dts = self._each(one, cfg["axes"])
        if self.cancel.is_set():
            raise _Cancelled()
        # what the drives made of the time resolution (rounded to their cycle)
        with self.lock:
            for st, dt in zip(self.job["axes"], dts):
                st["dt_us"] = dt

    def _status_all(self, axes):
        words = self._each(lambda bus, a: self._word(bus, a, STATUS), axes)
        with self.lock:
            for st, w in zip(self.job["axes"], words):
                st["status"] = w
        return words

    def _wait_lead(self, cfg, lead, followers, seen):
        bus_lead = [lead]
        while True:
            if self.cancel.is_set():
                raise _Cancelled()
            if self.manual.is_set():
                self.manual.clear()
                self._each(lambda bus, a: self._manual(bus, a, True), bus_lead)
            w = self._each(lambda bus, a: self._word(bus, a, STATUS), bus_lead)[0]
            with self.lock:
                self.job["axes"][0]["status"] = w
            if w & ERROR:
                raise RuntimeError(f"{lead['label']}: trigger error (P-0-0029 bit 7): the trigger signal isn't valid")
            if w & (TRIGGERED | DONE):
                seen[0] = time.time()
                if followers:
                    self._each(lambda bus, a: self._manual(bus, a, True), followers)
                    t = time.time()
                    for i in range(1, len(followers) + 1):
                        seen[i] = t
                return
            if not w & RECORDING:
                raise RuntimeError(f"{lead['label']}: the recording stopped before the trigger")
            time.sleep(POLL_S)

    def _wait_done(self, cfg):
        slowest = max((float(a.get("dt_us") or cfg["dt_us"]) for a in self.status()["axes"]), default=cfg["dt_us"])
        end = time.monotonic() + cfg["after"] * slowest / 1e6 + 10
        while True:
            if self.cancel.is_set():
                raise _Cancelled()
            words = self._status_all(cfg["axes"])
            bad = [a["label"] for a, w in zip(cfg["axes"], words) if w & ERROR]
            if bad:
                raise RuntimeError("trigger error on " + ", ".join(bad))
            if all(w & DONE for w in words):
                return
            if time.monotonic() > end:
                late = [a["label"] for a, w in zip(cfg["axes"], words) if not w & DONE]
                raise RuntimeError("no values from " + ", ".join(late) + " (the trigger didn't arrive)")
            time.sleep(POLL_S * 2)

    def _recording(self, cfg, seen):
        def one(bus, a):
            ps = {i: self._read(bus, a, i) for i in (VALID, DT, AFTER, TRIG_TIME) + DATA}
            meta = {}
            for s in a["signals"]:
                if s != OFF and s not in meta:
                    try:
                        meta[s] = self._read(bus, a, d.normalize_idn(s))
                    except BusError:
                        meta[s] = {}
            return ps, meta
        reads = self._each(one, cfg["axes"])
        per_axis = []
        for i, (a, (ps, meta)) in enumerate(zip(cfg["axes"], reads)):
            dt = float(ps[DT]["value"] or cfg["dt_us"])
            valid = int(float(ps[VALID]["value"] or 0))
            after = int(float(ps[AFTER]["value"] or 0))
            t_trig = parse_trigger_time(ps[TRIG_TIME]["value"])
            source = "drive"
            if t_trig is None:
                t_trig, source = seen.get(i, time.time()), "app"         # no time stamp: when the app saw/sent it
            chans = []
            for c, (sig, data) in enumerate(zip(a["signals"], DATA)):
                if sig == OFF:
                    continue
                m = meta.get(sig) or {}
                raw = str(ps[data].get("value") or "").split()
                vals = [scope_value(x, m.get("attribute")) for x in raw[:valid or len(raw)]]
                chans.append({"channel": c + 1, "signal": sig, "name": m.get("name") or d.catalog()["names"].get(d.normalize_idn(sig), sig),
                              "unit": m.get("unit") or ps[data].get("unit") or "", "values": vals})
            n = max((len(c["values"]) for c in chans), default=0)
            trig_idx = max(0, n - after)
            per_axis.append({"a": a, "dt": dt, "t_trig": t_trig, "source": source, "trig_idx": trig_idx, "n": n, "chans": chans})
        t0 = per_axis[0]["t_trig"]
        for p in per_axis:              # each axis's first value, in ms from the lead's trigger
            p["start_ms"] = (p["t_trig"] - t0) * 1000 - p["trig_idx"] * p["dt"] / 1000
            p["end_ms"] = p["start_ms"] + max(0, p["n"] - 1) * p["dt"] / 1000
        have = [p for p in per_axis if p["n"]]
        if not have:
            raise RuntimeError("the drives returned no values")
        lo, hi = max(p["start_ms"] for p in have), min(p["end_ms"] for p in have)
        if hi <= lo:
            raise RuntimeError("the recordings of the axes don't overlap: record longer before the trigger "
                               f"(at least {FOLLOW_GAP_S * 1000:.0f} ms) or use fewer values after it")
        channels, axes = [], []
        for p in per_axis:
            first = max(0, math.ceil((lo - p["start_ms"]) * 1000 / p["dt"] - 1e-6))
            last = min(p["n"] - 1, int((hi - p["start_ms"]) * 1000 / p["dt"] + 1e-6))
            for c in p["chans"]:
                channels.append(dict(c, axis=p["a"]["label"], drive=p["a"]["drive"], sub=p["a"]["sub"], dt_us=p["dt"],
                                     t0_ms=p["start_ms"] + first * p["dt"] / 1000, values=c["values"][first:last + 1]))
            axes.append({"label": p["a"]["label"], "drive": p["a"]["drive"], "sub": p["a"]["sub"], "dt_us": p["dt"],
                         "trigger_time": p["t_trig"], "time_from": p["source"],
                         "offset_ms": round((p["t_trig"] - t0) * 1000, 3), "values": p["n"],
                         "cut": [first, max(0, p["n"] - 1 - last)]})
        warning = ""
        if lo > 0:
            warning = (f"the time all axes cover starts {lo:.0f} ms after the trigger: record more values before the "
                       f"trigger (at least {FOLLOW_GAP_S * 1000:.0f} ms) to see it")
        return {"version": 2, "t_from_ms": lo, "t_to_ms": hi, "warning": warning, "trigger_time": t0, "lead": per_axis[0]["a"]["label"],
                "axis": ", ".join(p["a"]["label"] for p in per_axis), "dt_us": per_axis[0]["dt"],
                "trigger": cfg["trigger"], "axes": axes, "channels": channels}


class _Cancelled(Exception):
    pass
