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

import os
import queue
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor

from app import drive as d
from app.framework.appdata import JsonFile
from app.framework.bus import BusError

DRIVES = "devices/drives"
DEFAULTS = {"status_ms": 1000, "values_ms": 2000}
SEGMENT = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")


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

    def __init__(self, data_dir: str, bus, log=print, background_bus=None, read_buses=None, background_buses=None):
        self.bus = bus                                   # browse, writes, commands (with the user's token)
        self.bg_bus = background_bus or bus
        self.reads = Pool(read_buses or [bus], "read")                       # user reads, with the user's token
        self.bg_reads = Pool(background_buses or [self.bg_bus], "read-all")  # "read all", never with a user token
        self.log = log
        self.settings = JsonFile(os.path.join(data_dir, "config.json"), validate, log)
        self.lock = threading.Lock()
        self.axes = {}              # (drive, sub) -> Axis
        self._stop = threading.Event()

    @property
    def config(self) -> dict:
        return self.settings.data

    def update_config(self, changes: dict) -> dict:
        return self.settings.update(changes)

    def start(self):
        pass

    def stop(self):
        self._stop.set()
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
            self.bus.write(self.param_path(drive, sub, idn) + "/data", [text])     # DRIVE Connect: array of string
            return self._read_one(self.bus, drive, sub, idn)

    # --- status --------------------------------------------------------------------------------------------

    def status(self, token: str, drive: str, sub: str) -> dict:
        """State (bb/Ab/AF/AH), mode (CM/PM/OM) and the current diagnosis of one axis."""
        self.axis_path(drive, sub)

        def one(bus, idn):
            try:
                raw = bus.read(self.param_path(drive, sub, idn))
                return idn, (raw.get("data") if isinstance(raw, dict) else raw), None
            except BusError as e:
                return idn, None, str(e)
        values, errors = {}, {}
        for idn, value, err in self.reads.map(one, d.STATUS_IDNS, token):
            if err:
                errors[idn] = err
            else:
                values[idn] = value
        st = d.axis_state(values.get(d.AXIS_STATUS))
        return {"state": st["code"], "stateText": st["text"], "error": st["error"],
                "mode": d.axis_mode(values.get(d.STM_STATUS)),
                "diagnosis": d.diagnosis(values.get(d.DIAG_TEXT)),
                "raw": {k: values.get(k) for k in d.STATUS_IDNS}, "errors": errors,
                "online": not errors}

    # --- commands ------------------------------------------------------------------------------------------

    def run_command(self, token: str, drive: str, sub: str, idn: str, timeout_s: float = 15.0) -> dict:
        """Start a drive command (write 3), wait for its acknowledgment, then clear it again (write 0), as a master
        does (manual 8.3.3). Returns the command status and the diagnosis afterwards."""
        idn = d.normalize_idn(idn)
        path = self.param_path(drive, sub, idn)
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
        out = []
        for idn in self.idns(token, drive, sub):
            p = ax.params.get(idn) or {}
            name = p.get("name") or names.get(idn, "")
            hay = [idn.lower(), name.lower(), str(p.get("value", "")).lower()]
            if (q_idn and idn.lower() == q_idn) or any(q in h for h in hay):
                out.append(idn)
                if len(out) >= limit:
                    break
        return out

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
