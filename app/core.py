# SPDX-License-Identifier: MIT

"""The app's logic: drives and axes from the DRIVE Connect app (Data Layer devices/drives/...), their parameters,
commands, the per-axis cache that the search uses, and the "read all parameters" job.

DRIVE Connect 4.6.3 as read on the X3 (2026-11-06; the R911417369 manual shows an older shape, also accepted):
  devices/drives                                          browse -> ["XCS-1321002176945", ...]
  devices/drives/<drive>                                  read   -> {driver "SIP", interface "eoe0", lastSeen, ...}
  devices/drives/<drive>/subdevices                       browse -> ["subdevice-0", ...]
  devices/drives/<drive>/subdevices/<sub>                 read   -> {driver, driverProperties [{key, value}]: subdevice,
                                                                     serial, mac, ip, ifc, hw "XCS2-W0007", fw "AXS-V-0610",
                                                                     family, ec-addr}
  .../subdevices/<sub>/sercos-idns                        browse -> ["P-0-0001.0.0", ...]
  .../sercos-idns/<idn>                                   read   -> {dataState, name, unit, attribute, data, maxListLength, min, max}
                                                                    (unit/min/max "--" for none, binary "0b1010.0000.0000.0001")
  .../sercos-idns/<idn>/data                              read/write array of string: ["8000"]

User actions run with the user's token (bus.session); the background job uses its own client without a token.
"""

import json
import os
import queue
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor

from app import drive as d
from app import parfile
from app.scope import ScopeJob
from app.setup import SetupTools
from app.compare import Compare
from app.projects import Projects
from app.serial import SerialJob
from app.framework.appdata import JsonFile
from app.framework.bus import BusError

DRIVES = "devices/drives"
DEFAULTS = {"status_ms": 1000, "values_ms": 2000}
SEGMENT = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")


class TaskFailed(RuntimeError):
    """A DRIVE Connect task ended in state failed; the text is DRIVE Connect's."""


class ConfigError(ValueError):
    pass


def validate(cfg: dict) -> dict:
    out = dict(DEFAULTS)
    for key, value in cfg.items():
        if key not in DEFAULTS:
            raise ConfigError(f"unknown setting {key!r}")
        if isinstance(value, bool) or not isinstance(value, int) or not 250 <= value <= 60000:
            raise ConfigError(f'"{key}" must be a whole number of milliseconds from 250 to 60000')
        out[key] = value
    return out


def segment(text: str, what: str) -> str:
    if not isinstance(text, str) or not SEGMENT.match(text):
        raise ValueError(f"invalid {what}: {text!r}")
    return text


class Axis:
    """What the app knows about one axis (subdevice): its IDN list and the last read of each parameter."""

    def __init__(self):
        self.lock = threading.Lock()
        self.idns = None            # sorted list, once browsed
        self.params = {}            # idn -> last param dict
        self.job = {"state": "idle", "done": 0, "total": 0, "errors": 0, "started": None, "finished": None}
        self.parjob = {"state": "idle"}     # the last parameter file backup / load (DRIVE Connect task)
        self.label = None           # (text of S-0-1302.0.3, monotonic time read): the axis's own name


class Pool:
    """Data Layer clients that read in parallel. DRIVE Connect answers one parameter in about 40 ms over EoE and
    allows 15 parallel requests per interface (drive/network-interfaces/eoe0/parallel-communication-limit, X3
    2026-11-06), so reading one parameter at a time made a 100-row page take 4 s."""

    def __init__(self, buses, name):
        self.free = queue.Queue()
        for b in buses:
            self.free.put(b)
        self.size = len(buses)
        self.executor = ThreadPoolExecutor(max_workers=self.size, thread_name_prefix=name)

    def map(self, fn, items, token=""):
        """fn(bus, item) for each item, in parallel; results in the order of items."""
        def one(item):
            bus = self.free.get()
            try:
                with bus.session(token):
                    return fn(bus, item)
            finally:
                self.free.put(bus)
        return list(self.executor.map(one, items))

    def stop(self):
        self.executor.shutdown(wait=False, cancel_futures=True)


class Core:

    def __init__(self, data_dir: str, bus, log=print, background_bus=None, read_buses=None, background_buses=None,
                 par_dir=None):
        self.bus = bus                                   # browse, writes, commands (with the user's token)
        self.bg_bus = background_bus or bus
        self.reads = Pool(read_buses or [bus], "read")                       # user reads, with the user's token
        self.bg_reads = Pool(background_buses or [self.bg_bus], "read-all")  # "read all", never with a user token
        self.log = log
        self.settings = JsonFile(os.path.join(data_dir, "config.json"), validate, log)
        self.lock = threading.Lock()
        self.axes = {}              # (drive, sub) -> Axis
        self._stop = threading.Event()
        # DRIVE Connect's file folder in the active configuration (its exports land there, imports are read from there)
        self.par_dir = par_dir or os.path.join(os.path.dirname(data_dir), "DRIVEConnect")
        self.rec_dir = os.path.join(data_dir, "recordings")         # saved oscilloscope recordings
        self.index = os.path.join(data_dir, "parfiles.json")         # backup type and axis of the files made here
        self.scope = ScopeJob(self)                                  # the multi-axis oscilloscope (app/scope.py)
        self.setup = SetupTools(self, data_dir)                      # setup mode, jog, autotune (app/setup.py)
        self.compare = Compare(self)                                 # parameter compare (app/compare.py)
        self.serial = SerialJob(self, data_dir)                      # serial commissioning (app/serial.py)
        self.projects = Projects(self, self.serial, data_dir)        # serial projects (app/projects.py)

    @property
    def config(self) -> dict:
        return self.settings.data

    def update_config(self, changes: dict) -> dict:
        return self.settings.update(changes)

    def start(self):
        pass

    def stop(self):
        self.setup.stop_jogs()                  # before _stop: a jog must not outlive the app
        self._stop.set()
        self.scope.cancel.set()
        self.reads.stop()
        self.bg_reads.stop()

    # --- helpers -----------------------------------------------------------------------------------------

    def axis(self, drive: str, sub: str) -> Axis:
        key = (segment(drive, "drive"), segment(sub, "subdevice"))
        with self.lock:
            if key not in self.axes:
                self.axes[key] = Axis()
            return self.axes[key]

    @staticmethod
    def axis_path(drive, sub):
        return f"{DRIVES}/{segment(drive, 'drive')}/subdevices/{segment(sub, 'subdevice')}"

    def param_path(self, drive, sub, idn):
        return f"{self.axis_path(drive, sub)}/sercos-idns/{idn}"

    def state(self) -> dict:
        return {"connected": self.bus.is_connected()}

    # --- drives --------------------------------------------------------------------------------------------

    def drives(self, token: str) -> list:
        """All drives DRIVE Connect knows, with their axes. A drive that can't be read is listed with its error."""
        out = []
        with self.bus.session(token):
            try:
                names = self.bus.browse(DRIVES)
            except BusError as e:
                if e.code in ("DL_INVALID_ADDRESS", "DL_NOT_FOUND"):
                    raise BusError("devices/drives not found: is the DRIVE Connect app installed and running?",
                                   e.code) from None
                raise
            for name in sorted(names):
                item = {"id": name, "axes": []}
                try:
                    info = self.bus.read(f"{DRIVES}/{name}")
                except BusError as e:
                    item.update(error=str(e), code=e.code)
                    out.append(item)
                    continue
                info = info if isinstance(info, dict) else {}
                status = {s.get("key"): s.get("value") for s in info.get("status") or [] if isinstance(s, dict)}
                item.update({"deviceType": info.get("deviceType") or name.rsplit("-", 1)[0],
                             "serialNumber": info.get("serialNumber") or name.rsplit("-", 1)[-1],
                             "interface": info.get("interface", ""),
                             "commProtocol": info.get("commProtocol") or info.get("driver", ""),
                             "address": ", ".join(info.get("commAddress") or [])})
                labels = {}
                for entry in info.get("subDevices") or []:          # older DRIVE Connect: "subdevice-0:<name>"
                    sid, _, label = str(entry).partition(":")
                    labels[sid.strip()] = label.strip()
                try:
                    subs = sorted(self.bus.browse(f"{DRIVES}/{name}/subdevices"))
                except BusError:
                    subs = sorted(labels)
                addresses = []
                for sid in subs:
                    ax = {"id": sid, "name": labels.get(sid) or "Axis " + str(int(sid.rsplit("-", 1)[-1]) + 1
                                                                       if sid.rsplit("-", 1)[-1].isdigit() else sid),
                          "online": status.get(sid, "")}
                    try:
                        sub = self.bus.read(f"{DRIVES}/{name}/subdevices/{sid}")
                        props = {p.get("key"): p.get("value") for p in (sub or {}).get("driverProperties") or []
                                 if isinstance(p, dict)}
                    except BusError:
                        props = {}
                    ax["defaultName"] = ax["name"]
                    custom = self._axis_label(name, sid)
                    if custom:
                        ax["name"] = custom
                    ax["customName"] = custom
                    ax.update({"hardware": props.get("hw", ""), "firmware": props.get("fw", ""),
                               "ip": props.get("ip", ""), "ethercat": props.get("ec-addr", ""), "mac": props.get("mac", "")})
                    if props.get("hw") and not info.get("deviceType"):
                        item["deviceType"] = props["hw"].split("-")[0]       # "XCS2-W0007" -> "XCS2"
                    if props.get("ifc") and not item["interface"]:
                        item["interface"] = props["ifc"]
                    if props.get("ip"):
                        addresses.append(props["ip"])
                    item["axes"].append(ax)
                if addresses and not item["address"]:
                    item["address"] = ", ".join(dict.fromkeys(addresses))
                out.append(item)
        return out

    AXIS_NAME = "S-0-1302.0.3"     # Application: Type (SoE S-0-0142): free text, 40 bytes UTF-8, the axis's name (user)
    LABEL_S = 60.0

    def _axis_label(self, drive, sub) -> str:
        """The axis's own name from S-0-1302.0.3, "" when empty or still the drive's "default" (then "Axis N" is
        shown). Cached a minute; a write of S-0-1302.0.3 refreshes it. Uses the caller's bus session."""
        ax = self.axis(drive, sub)
        if ax.label and time.monotonic() - ax.label[1] < self.LABEL_S:
            return ax.label[0]
        try:
            raw = self.bus.read(self.param_path(drive, sub, self.AXIS_NAME))
            value = raw.get("data") if isinstance(raw, dict) else raw
            text = d.clean(" ".join(str(v) for v in value) if isinstance(value, list) else value)
        except BusError:
            text = ""
        text = text.strip()
        if text.lower() == "default":
            text = ""
        ax.label = (text, time.monotonic())
        return text

    # --- parameters ----------------------------------------------------------------------------------------

    def _param(self, idn: str, raw) -> dict:
        raw = raw if isinstance(raw, dict) else {"data": raw}
        name = d.clean(raw.get("name")) or d.catalog()["names"].get(idn, "")
        attr = d.decode_attribute(raw.get("attribute"))
        value = raw.get("data", "")
        if isinstance(value, list):
            value = " ".join(str(v) for v in value)
        return {"idn": idn, "name": name, "value": value.rstrip() if isinstance(value, str) else value,
                "unit": d.clean(raw.get("unit")), "min": d.clean(raw.get("min")), "max": d.clean(raw.get("max")),
                "attribute": attr, "dataState": raw.get("dataState", 0),
                # a list parameter (IDN lists, ...); texts are lists of characters but edited as one text
                "list": bool(attr.get("list")) and attr.get("format") != "text"}

    def _read_one(self, bus, drive, sub, idn) -> dict:
        try:
            p = self._param(idn, bus.read(self.param_path(drive, sub, idn)))
        except BusError as e:
            return {"idn": idn, "name": d.catalog()["names"].get(idn, ""), "error": str(e), "code": e.code}
        ax = self.axis(drive, sub)
        with ax.lock:
            ax.params[idn] = p
        return p

    def read_params(self, token: str, drive: str, sub: str, idns: list) -> list:
        idns = [d.normalize_idn(i) for i in idns]
        if len(idns) > 200:
            raise ValueError("at most 200 parameters per request")
        self.axis_path(drive, sub)                      # checks the names before any thread starts
        return self.reads.map(lambda bus, idn: self._read_one(bus, drive, sub, idn), idns, token)

    def idns(self, token: str, drive: str, sub: str, refresh=False) -> list:
        ax = self.axis(drive, sub)
        if ax.idns is None or refresh:
            with self.bus.session(token):
                found = self.bus.browse(f"{self.axis_path(drive, sub)}/sercos-idns")
            ax.idns = sorted(found, key=d.idn_sort_key)
        return ax.idns

    def write_param(self, token: str, drive: str, sub: str, idn: str, value) -> dict:
        """Write the parameter's operating data (as text, the way DRIVE Connect takes it) and read it back."""
        idn = d.normalize_idn(idn)
        if isinstance(value, (dict, list)) or value is None:
            raise ValueError("the value must be text or a number")
        text = value if isinstance(value, str) else (str(int(value)) if isinstance(value, bool) else str(value))
        with self.bus.session(token):
            try:
                self.bus.write(self.param_path(drive, sub, idn) + "/data", [text])     # DRIVE Connect: array of string
            except BusError as e:
                known = self.axis(drive, sub).params.get(idn) or {}
                raise BusError(d.drive_error(str(e), known.get("attribute")), e.code) from None
            p = self._read_one(self.bus, drive, sub, idn)
        if idn == self.AXIS_NAME:
            self.axis(drive, sub).label = None       # shown names follow at once
        return p

    # --- status --------------------------------------------------------------------------------------------

    def status(self, token: str, drive: str, sub: str) -> dict:
        """State (bb/Ab/AF/AH), mode (CM/PM/OM) and the current diagnosis of one axis."""
        self.axis_path(drive, sub)

        def one(bus, idn):
            try:
                raw = bus.read(self.param_path(drive, sub, idn))
                if isinstance(raw, dict):
                    return idn, raw.get("data"), raw.get("dataState"), None
                return idn, raw, None, None
            except BusError as e:
                return idn, None, None, str(e)
        values, errors, states = {}, {}, {}
        for idn, value, state, err in self.reads.map(one, d.STATUS_IDNS, token):
            if err:
                if idn != d.SETUP_CMD:              # a drive without C4700 is still online
                    errors[idn] = err
            else:
                values[idn] = value
                states[idn] = state
        st = d.axis_state(values.get(d.AXIS_STATUS))
        return {"state": st["code"], "stateText": st["text"], "error": st["error"],
                "mode": d.axis_mode(values.get(d.STM_STATUS)),
                "diagnosis": d.diagnosis(values.get(d.DIAG_TEXT)),
                "raw": {k: values.get(k) for k in d.STATUS_IDNS}, "errors": errors,
                "setup": d.setup_active(values.get(d.SETUP_CMD), states.get(d.SETUP_CMD)),   # C4700 running
                "online": not errors}

    # --- commands ------------------------------------------------------------------------------------------

    LONG_COMMANDS = {"P-0-0541.0.0": 120.0}       # C2100 brake check: release test, then holding torque test

    def run_command(self, token: str, drive: str, sub: str, idn: str, timeout_s: float = None) -> dict:
        """Start a drive command (write 3), wait for its acknowledgment, then clear it again (write 0), as a master
        does (manual 8.3.3). Returns the command status and the diagnosis afterwards."""
        idn = d.normalize_idn(idn)
        path = self.param_path(drive, sub, idn)
        self.setup.refuse_in_setup(token, drive, sub, idn)        # no C2200 in setup mode
        timeout_s = timeout_s or self.LONG_COMMANDS.get(idn, 15.0)
        result = "busy"
        with self.bus.session(token):
            raw = self.bus.read(path)
            shown = raw.get("data") if isinstance(raw, dict) else raw
            start, clear = d.format_like(shown, d.CMD_START), d.format_like(shown, d.CMD_CLEAR)
            self.bus.write(path + "/data", [start])
            end = time.monotonic() + timeout_s
            try:
                while True:
                    raw = self.bus.read(path)
                    result = d.command_status(raw.get("dataState") if isinstance(raw, dict) else None)
                    if result in ("done", "error", "interrupted", "idle") or time.monotonic() > end:
                        break
                    time.sleep(0.1)
                diag = self.bus.read(self.param_path(drive, sub, d.DIAG_TEXT))
            finally:
                self.bus.write(path + "/data", [clear])
        if result == "busy":
            result = "timeout"
        text = diag.get("data") if isinstance(diag, dict) else diag
        return {"idn": idn, "result": result, "diagnosis": d.diagnosis(text)}

    def clear_error(self, token, drive, sub):
        return self.run_command(token, drive, sub, d.CLEAR_ERROR)

    def reboot(self, token, drive, sub) -> dict:
        """C6400 (S-0-1350) from the axis status bar: restarts the WHOLE drive (every axis of it). Refused while an
        axis of the drive is enabled or in setup mode (C6400 needs drive enable off and standstill). Runs as a serial
        job (one restart, waits until the drive answers again); GET /serial shows it."""
        self.axis_path(drive, sub)
        for s in self.serial._subs(drive):
            st = self.status(token, drive, s)
            if st["state"] in ("AF", "AH"):
                raise ValueError(f"{s}: drive enable is on ({st['state']}): switch it off first")
            word = d.parse_int(st["raw"].get(d.AXIS_STATUS)) or 0
            if word & (1 << 11):
                raise ValueError(f"{s}: setup mode is on: exit it first")
        return self.serial.restart(token, [drive])

    # what S-0-0262 (C07_x) does is chosen by P-0-4090 when it starts (reference book 0x2B62:02): 0x0000 C0700 the
    # motor's controller values from the encoder memory (CM, PM, OM), 0x0001 C0750 factory settings (CM only).
    # The XCS2 on the X3 has 0x0000 (read 2026-11-08).
    DEFAULTS = {"motor": 0x0000, "factory": 0x0001}

    def load_defaults(self, token, drive, sub, kind) -> dict:
        """Set P-0-4090 to the chosen load-defaults variant, run S-0-0262, then put P-0-4090 back as it was."""
        if kind not in self.DEFAULTS:
            raise ValueError('"kind" must be "motor" or "factory"')
        if kind == "factory" and self.status(token, drive, sub)["mode"] != "CM":
            raise ValueError("factory settings (C0750) can only be loaded in CM: switch to CM first")
        cfg = self.param_path(drive, sub, d.DEFAULTS_CONFIG)
        with self.bus.session(token):
            raw = self.bus.read(cfg)
            before = raw.get("data") if isinstance(raw, dict) else raw
            self.bus.write(cfg + "/data", [d.format_like(before or "0x0000", self.DEFAULTS[kind])])
        try:
            r = self.run_command(token, drive, sub, d.LOAD_DEFAULTS, timeout_s=60.0)
        finally:
            if before is not None:
                with self.bus.session(token):
                    self.bus.write(cfg + "/data", [before])
        with self.axis(drive, sub).lock:
            self.axis(drive, sub).params.clear()          # values changed: the search cache is old
        return dict(r, kind=kind)

    def reread_motor(self, token, drive, sub) -> dict:
        """Switch to PM and back to OM: on the way into OM (phase 4) the drive reads the motor's encoder memory again
        (P-0-4014 in the reference book). Refused while drive enable is on."""
        return self._modes(token, drive, sub, ("PM", "OM"))

    def scan_encoder(self, token, drive, sub) -> dict:
        """CM, PM, OM: going from CM to PM the drive scans its encoder interfaces (S-0-0602.x.1 = 65535 "encoder scan"
        detects HIPERFACE, ACURO link, EnDat 2.2, MSM and ctrlX SENSE encoders), entering OM it reads the motor's
        encoder memory. Refused while drive enable is on."""
        return self._modes(token, drive, sub, ("CM", "PM", "OM"))

    def _modes(self, token, drive, sub, modes) -> dict:
        st = self.status(token, drive, sub)
        if st["state"] in ("AF", "AH"):
            raise ValueError(f"drive enable is on ({st['state']}): switch it off first")
        steps = []
        for mode in modes:
            r = self.run_command(token, drive, sub, d.MODE_COMMANDS[mode])
            steps.append(dict(r, mode=mode))
            if r["result"] != "done":
                break
        with self.axis(drive, sub).lock:
            self.axis(drive, sub).params.clear()
        last = steps[-1]
        return {"result": last["result"] if len(steps) == len(modes) else "failed in " + last["mode"],
                "steps": steps, "diagnosis": last["diagnosis"]}

    # --- search --------------------------------------------------------------------------------------------

    def search(self, token: str, drive: str, sub: str, query: str, limit: int = 200) -> list:
        """IDNs of the axis whose IDN, name or (last read) value contains the query. Names come from the drive
        where read, else from the manual; values only for parameters read before (see read_all)."""
        q = (query or "").strip().lower()
        if not q:
            return []
        try:
            q_idn = d.normalize_idn(query).lower()
        except ValueError:
            q_idn = None
        names = d.catalog()["names"]
        ax = self.axis(drive, sub)
        ranked = []
        # rank: 0 the IDN itself, 1 IDN starts with the query, 2 IDN contains it, 3 name, 4 only in a value (the IDN
        # appearing in another parameter's list, user 2026-11-08); all matches are ranked before the list is cut
        short = q.replace(".0.0", "")
        for n, idn in enumerate(self.idns(token, drive, sub)):
            p = ax.params.get(idn) or {}
            low = idn.lower()
            name = (p.get("name") or names.get(idn, "")).lower()
            if (q_idn and low == q_idn) or low == q or low.replace(".0.0", "") == short:
                rank = 0
            elif low.startswith(q) or (q_idn and low.startswith(q_idn.replace(".0.0", ""))):
                rank = 1
            elif q in low:
                rank = 2
            elif q in name:
                rank = 3
            elif q in str(p.get("value", "")).lower():
                rank = 4
            else:
                continue
            ranked.append((rank, n, idn))
        return [idn for _, _, idn in sorted(ranked)[:limit]]

    # --- read all parameters of an axis (background) -----------------------------------------------------

    def read_all(self, token: str, drive: str, sub: str) -> dict:
        ax = self.axis(drive, sub)
        idns = self.idns(token, drive, sub)
        with ax.lock:
            if ax.job["state"] == "running":
                return dict(ax.job)
            ax.job = {"state": "running", "done": 0, "total": len(idns), "errors": 0,
                      "started": time.time(), "finished": None}
        threading.Thread(target=self._read_all, args=(drive, sub, list(idns)), name=f"read-all {drive}/{sub}",
                         daemon=True).start()
        return dict(ax.job)

    def _read_all(self, drive, sub, idns):
        ax = self.axis(drive, sub)

        def one(bus, idn):
            if self._stop.is_set() or ax.job["state"] != "running":
                return
            p = self._read_one(bus, drive, sub, idn)
            with ax.lock:
                ax.job["done"] += 1
                ax.job["errors"] += 1 if "error" in p else 0
        for i in range(0, len(idns), 50):               # in blocks, so a cancel stops soon
            if self._stop.is_set() or ax.job["state"] != "running":
                break
            self.bg_reads.map(one, idns[i:i + 50])
        with ax.lock:
            if ax.job["state"] == "running":
                ax.job["state"] = "done"
            ax.job["finished"] = time.time()

    def read_all_status(self, drive, sub) -> dict:
        ax = self.axis(drive, sub)
        with ax.lock:
            return dict(ax.job, cached=len(ax.params))

    def cancel_read_all(self, drive, sub) -> dict:
        ax = self.axis(drive, sub)
        with ax.lock:
            if ax.job["state"] == "running":
                ax.job["state"] = "cancelled"
            return dict(ax.job)

    # --- parameter files (DRIVE Connect export-parameter / import-parameter) -------------------------------------
    #
    # Read on the X3 (DRIVE Connect 4.6.3, 2026-11-07): both are "Program" nodes on the drive and on each subdevice.
    #   create export-parameter {"fileName": "x.par", "backupType": "All" | "Backup"} -> "exppar_1" (task id)
    #   create import-parameter {"fileName": "x.par", "setIndex": 0..2}
    #   read <node> -> {"Tasks": [{id, state pending|running|done|failed, progress, progressInfo
    #                   "P-0-0250.0.1: 302/545", result {mainDiagnosisCode, detailedDiagnosisCode, moreInfo}}]}
    # There is no "Modified" type: it is a "Backup" export filtered by P-0-0013 here (app/parfile.py). Not an "All"
    # export: on the XCS2 (AXS-V-0610, X3 2026-11-08) "All" fails every time at P-0-3908.10.3, which the drive never
    # answers (DRIVE Connect: "context deadline exceeded ... 2s"), and one such parameter fails the whole export.
    # Changed IDNs the Backup export doesn't hold are reported as "missing".

    KINDS = {"all": "All", "backup": "Backup", "modified": "Backup"}

    def _index(self) -> dict:
        try:
            with open(self.index, encoding="utf-8") as f:
                return json.load(f)
        except (OSError, ValueError):
            return {}

    _index_lock = threading.Lock()           # serial backups add files from several threads

    def _index_add(self, name, entry):
        with self._index_lock:
            idx = self._index()
            idx[name] = entry
            os.makedirs(os.path.dirname(self.index), exist_ok=True)
            with open(self.index + ".tmp", "w", encoding="utf-8") as f:
                json.dump(idx, f, indent=2)
            os.replace(self.index + ".tmp", self.index)

    def parfiles(self) -> list:
        idx = self._index()
        return [dict(f, **{k: v for k, v in idx.get(f["name"], {}).items() if k in ("kind", "drive", "sub")})
                for f in parfile.listing(self.par_dir)]

    def parjob(self, drive, sub) -> dict:
        ax = self.axis(drive, sub)
        with ax.lock:
            return dict(ax.parjob)

    def _start_parjob(self, drive, sub, job, target):
        ax = self.axis(drive, sub)
        with ax.lock:
            if ax.parjob.get("state") == "running":
                raise ValueError(f"a {ax.parjob.get('action')} of this axis is still running")
            ax.parjob = dict(job, state="running", progress=0, info="starting", started=time.time(), finished=None)
        threading.Thread(target=self._run_parjob, args=(drive, sub, target), daemon=True,
                         name=f"parjob {drive}/{sub}").start()
        return self.parjob(drive, sub)

    def _run_parjob(self, drive, sub, target):
        ax = self.axis(drive, sub)
        try:
            extra = target() or {}
            with ax.lock:
                ax.parjob.update(extra, state="done", progress=100, info="", finished=time.time())
        except Exception as e:                       # a job's error is shown on its page
            with ax.lock:
                ax.parjob.update(state="failed", error=str(e), finished=time.time())
            self.log(f"{ax.parjob.get('action')} {drive}/{sub}: {e}")

    def _task(self, drive, sub, node, value, timeout_s=600.0):
        """Create a DRIVE Connect task and wait for it; progress goes into the axis's parjob."""
        ax = self.axis(drive, sub)

        def progress(task):
            with ax.lock:
                ax.parjob.update(progress=task.get("progress", 0), info=task.get("progressInfo", ""))
        return self.run_task(f"{self.axis_path(drive, sub)}/{node}", value, progress, timeout_s, node)

    def run_task(self, path, value, progress, timeout_s, what="task"):
        """Create a DRIVE Connect task (export/import-parameter, firmware-download), call progress(task) while it runs,
        return the finished task; TaskFailed with DRIVE Connect's text if it failed."""
        bus = self.bg_bus
        tid = bus.create(path, value)
        end = time.monotonic() + timeout_s
        while True:
            if self._stop.is_set():
                raise RuntimeError("the app is stopping")
            raw = bus.read(path)
            tasks = (raw or {}).get("Tasks") or [] if isinstance(raw, dict) else []
            task = next((t for t in tasks if t.get("id") == tid), None) or (tasks[-1] if len(tasks) == 1 else None)
            if task:
                progress(task)
                if task.get("state") == "done":
                    return task
                if task.get("state") == "failed":
                    r = task.get("result") or {}
                    more = ", ".join(f"{m.get('key')}: {m.get('value')}" for m in r.get("moreInfo") or [])
                    raise TaskFailed(f"DRIVE Connect: {what} failed (diagnosis 0x{int(r.get('mainDiagnosisCode') or 0):08X}"
                                     f"{', ' + more if more else ''})")
            if time.monotonic() > end:
                raise RuntimeError(f"DRIVE Connect: {what} did not finish in {timeout_s:.0f} s")
            time.sleep(0.5)

    LOAD_CMD = "P-0-1567.0.0"     # the drive's "load parameters" command DRIVE Connect runs for import-parameter

    def clear_load_command(self, drive, sub):
        """DRIVE Connect 4.6.3 leaves P-0-1567 set after a load that ended with an error (X3 .22, 2026-11-08: dataState
        15, diagnosis C6704 stays, setup mode C4700 is not accepted, a second load fails "94: Parameter device
        error"). Clear it (write 0 in the shown format) whenever it isn't 0."""
        path = self.param_path(drive, sub, self.LOAD_CMD)
        bus = self.bg_bus
        try:
            raw = bus.read(path)
            shown = raw.get("data") if isinstance(raw, dict) else raw
            if d.parse_int(shown):
                bus.write(path + "/data", [d.format_like(shown, d.CMD_CLEAR)])
                self.log(f"{drive}/{sub}: cleared {self.LOAD_CMD} (was {shown})")
                return True
        except BusError as e:
            self.log(f"{drive}/{sub}: {self.LOAD_CMD} not cleared: {e}")
        return False

    def to_pm_for_import(self, token, drive, sub, progress=None):
        """The drive takes a parameter file in PM (or CM) only: in OM every import-parameter ended "94: Parameter
        device error" after the whole file was sent; the user switched 945 to PM and the same file loaded with
        warnings (X3 .22, 2026-11-08). DRIVE Connect 4.6.3 doesn't switch by itself. The axis stays in PM after."""
        st = self.status(token, drive, sub)
        if st.get("setup"):
            raise ValueError("setup mode is on: exit it first (the drive takes no parameter file in setup mode)")
        if st["state"] in ("AF", "AH"):
            raise ValueError(f"drive enable is on ({st['state']}): switch it off first")
        if st["mode"] in ("PM", "CM"):
            return st["mode"]
        if progress:
            progress({"progress": 0, "progressInfo": "switching to PM"})
        r = self.run_command(token, drive, sub, d.MODE_COMMANDS["PM"])
        if r["result"] != "done":
            num = r["diagnosis"].get("number")
            raise RuntimeError(f"PM not reached ({r['result']}{', ' + num if num else ''}): the drive takes a "
                               f"parameter file only in PM")
        return "PM"

    def import_par(self, drive, sub, name, set_index, progress, token=None) -> dict:
        """import-parameter of a file in DRIVE Connect's folder into one axis. The file goes in as a copy when it has
        empty unit lines (parfile.import_copy). The axis goes to PM first (to_pm_for_import) and stays there. A C6704 whose refused parameters are all 7005/700A (owned by the EtherCAT master) counts as
        loaded: {"refused": [...]} (user 2026-11-08: load all, report as warning); any other failure raises."""
        path = f"{self.axis_path(drive, sub)}/import-parameter"
        if token is not None:
            self.to_pm_for_import(token, drive, sub, progress)
        self.clear_load_command(drive, sub)          # a load left in error blocks the next one and setup mode
        send, fixed = parfile.import_copy(self.par_dir, name, f"{drive}_{sub}")
        try:
            self.run_task(path, {"fileName": send, "setIndex": set_index}, progress, 600.0, "import-parameter")
            refused = []
        except TaskFailed as e:
            refused = parfile.refused(str(e))
            if not refused or any(r["code"] not in parfile.BUS_ERRORS for r in refused):
                raise
        finally:
            if send != name:
                try:
                    os.remove(os.path.join(self.par_dir, send))
                except OSError:
                    pass
            self.clear_load_command(drive, sub)
        ax = self.axis(drive, sub)
        with ax.lock:
            ax.params.clear()                        # the cached values are old now
        return {"refused": refused, "fixed_units": fixed}

    def _wait_file(self, path, timeout_s=10.0):
        end = time.monotonic() + timeout_s
        while not os.path.isfile(path):
            if time.monotonic() > end:
                raise RuntimeError(f"DRIVE Connect reported the export done, but {os.path.basename(path)} is not in "
                                   f"{self.par_dir}")
            time.sleep(0.25)

    def backup(self, token, drive, sub, name, kind) -> dict:
        """Save the axis's parameters to a file in DRIVE Connect's folder: kind all | backup | modified."""
        if kind not in self.KINDS:
            raise ValueError('"kind" must be all, backup or modified')
        name = parfile.file_name(name)
        target = os.path.join(self.par_dir, name)
        if os.path.exists(target):
            raise ValueError(f"{name} exists already: choose another name")
        self.axis_path(drive, sub)
        changed = None
        if kind == "modified":           # read with the user's token: the job itself runs without one
            p = self.read_params(token, drive, sub, ["P-0-0013"])[0]
            if "error" in p:
                raise ValueError("P-0-0013 (parameters not at their default) is not readable: " + p["error"])
            changed = [x for x in str(p["value"]).split() if parfile.IDN.match(x)]

        def run():
            if kind != "modified":
                self._task(drive, sub, "export-parameter", {"fileName": name, "backupType": self.KINDS[kind]})
                self._wait_file(target)
                count = parfile.summary(target).get("count")
            else:
                missing = []
                tmp = f".de-tmp-{int(time.time())}.par"
                tmp_path = os.path.join(self.par_dir, tmp)
                try:
                    self._task(drive, sub, "export-parameter", {"fileName": tmp, "backupType": self.KINDS[kind]})
                    self._wait_file(tmp_path)
                    with open(tmp_path, encoding="utf-8") as f:
                        full = f.read()
                    text, count = parfile.modified(full, changed)
                    have = {parfile.full_idn(r[0]) for r in parfile.split(full)[1]}
                    missing = [i for i in changed if parfile.full_idn(i) not in have]
                    with open(target + ".tmp", "w", encoding="utf-8") as f:
                        f.write(text)
                    os.replace(target + ".tmp", target)
                finally:
                    try:
                        os.remove(tmp_path)
                    except OSError:
                        pass
            self._index_add(name, {"kind": kind, "drive": drive, "sub": sub, "made": time.time()})
            return {"count": count, "missing": missing} if kind == "modified" else {"count": count}
        return self._start_parjob(drive, sub, {"action": "backup", "kind": kind, "file": name}, run)

    def load(self, token, drive, sub, name, set_index=0) -> dict:
        """Load a file from DRIVE Connect's folder into the axis (parameter set 0..2)."""
        name = parfile.file_name(name)
        if not os.path.isfile(os.path.join(self.par_dir, name)):
            raise ValueError(f"{name} is not in DRIVE Connect's folder")
        if isinstance(set_index, bool) or not isinstance(set_index, int) or not 0 <= set_index <= 2:
            raise ValueError('"set" must be 0, 1 or 2')
        self.axis_path(drive, sub)

        ax = self.axis(drive, sub)

        def progress(task):
            with ax.lock:
                ax.parjob.update(progress=task.get("progress", 0), info=task.get("progressInfo", ""))

        def run():
            r = self.import_par(drive, sub, name, set_index, progress, token)
            if r["refused"]:
                return {"warning": f"loaded; {len(r['refused'])} parameters refused by the drive (owned by the EtherCAT "
                                   f"master): " + ", ".join(x["idn"] for x in r["refused"]), "refused": r["refused"]}
            return {}
        return self._start_parjob(drive, sub, {"action": "load", "file": name, "set": set_index}, run)

    # --- oscilloscope recordings (app data) ------------------------------------------------------------------

    def recordings(self) -> list:
        out = []
        try:
            names = os.listdir(self.rec_dir)
        except FileNotFoundError:
            return []
        for n in names:
            if not n.endswith(".json"):
                continue
            try:
                with open(os.path.join(self.rec_dir, n), encoding="utf-8") as f:
                    r = json.load(f)
            except (OSError, ValueError):
                continue
            out.append({"name": n[:-5], "saved": r.get("saved"), "axis": r.get("axis", ""),
                        "channels": [c.get("signal", "") for c in r.get("channels") or []]})
        return sorted(out, key=lambda x: -(x["saved"] or 0))

    def recording(self, name) -> dict:
        name = parfile.file_name(name)[:-4]
        try:
            with open(os.path.join(self.rec_dir, name + ".json"), encoding="utf-8") as f:
                return json.load(f)
        except FileNotFoundError:
            raise ValueError(f"no recording {name!r}") from None

    def save_recording(self, rec: dict) -> dict:
        if not isinstance(rec, dict) or not isinstance(rec.get("channels"), list) or not rec["channels"]:
            raise ValueError('a recording needs "channels"')
        name = parfile.file_name(str(rec.get("name") or time.strftime("scope-%Y%m%d-%H%M%S")))[:-4]
        rec = dict(rec, name=name, saved=time.time())
        text = json.dumps(rec)
        if len(text) > 4_000_000:
            raise ValueError("recording too large")
        os.makedirs(self.rec_dir, exist_ok=True)
        path = os.path.join(self.rec_dir, name + ".json")
        with open(path + ".tmp", "w", encoding="utf-8") as f:
            f.write(text)
        os.replace(path + ".tmp", path)
        return {"name": name, "saved": rec["saved"]}
