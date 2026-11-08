# SPDX-License-Identifier: MIT

"""Serial commissioning: one job over a set of drives / axes, all through DRIVE Connect.

  backup   each selected axis to its own file (export-parameter "Backup" | "All"), recorded as a SET in
           <data>/parsets.json: {set name: {made, kind, files: [{file, drive, sub, axis, hardware, firmware}]}}
  clone    one parameter file into every selected axis (import-parameter)
  restore  a set back onto the axes it came from (each axis its own file; axes that are gone are skipped)
  firmware one drive at a time, LAST DRIVE ON THE BUS FIRST (highest EtherCAT address; user 2026-11-08: a restart
           in the middle of the line takes the drives behind it down) back to the nearest: every axis to CM, create firmware-download with the file name,
           wait for the task, restart the drive with S-0-1350 (C6400 Device reboot, user: automatic), wait until it
           answers again, read the new firmware. After a failure the remaining drives are skipped.

Firmware facts (DRIVE Connect manual R911417369 Ed. 04, 4.9, and the X3 at .22, DRIVE Connect 4.6.3, 2026-11-08):
  devices/drives/<drive>/firmware-download   Program, createType types/datalayer/string (the file name),
                                             readOutType program-task-all ({"Tasks": [...]} like export-parameter)
  only *.fwa / *.ibf; the file must be in DRIVE Connect's folder of the active configuration; ctrlX DRIVE must be in
  CM (IndraDrive PM); a running download can't be stopped; no parameter import/export on that drive meanwhile
  (DL_FAILED); the drive must be restarted afterwards.
  S-0-1350 C6400 needs drive enable off and standstill (functions manual 7.3).
NOT YET SEEN ON A DEVICE: the firmware-download task states and duration, C6400 over DRIVE Connect (the connection
drops during the restart, so the command's acknowledgment is not awaited), the firmware text after the restart.
"""

import json
import os
import re
import threading
import time

from app import drive as d
from app import parfile
from app.framework.bus import BusError

FIRMWARE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._ -]{0,120}\.(fwa|ibf)$", re.IGNORECASE)
REBOOT = "S-0-1350.0.0"            # Device reboot: C6400
FW_VERSION = "S-0-0030.0.0"        # Manufacturer version (firmware)
SET_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,40}$")
MAX_FIRMWARE = 160 * 1024 * 1024


def firmware_name(name):
    if not isinstance(name, str) or not FIRMWARE.match(name) or ".." in name:
        raise ValueError("firmware file: a *.fwa or *.ibf name (letters, digits, '.', '_', '-', spaces), no folders")
    return name


class SerialJob:
    TASK_S = 1800.0          # a firmware download (several MB over EoE)
    BACK_S = 300.0           # drive answers again after C6400

    def __init__(self, core, data_dir):
        self.core = core
        self.lock = threading.Lock()
        self.job = {"state": "idle"}
        self.sets_path = os.path.join(data_dir, "parsets.json")

    # --- state ------------------------------------------------------------------------------------------------

    def status(self) -> dict:
        with self.lock:
            return json.loads(json.dumps(self.job))

    def _item(self, i, **changes):
        with self.lock:
            self.job["items"][i].update(changes)

    def _start(self, action, items, target, extra=None):
        with self.lock:
            if self.job.get("state") == "running":
                raise ValueError(f"a serial {self.job.get('action')} is running: wait until it is done")
            for it in items:
                it.setdefault("state", "waiting")
                it.setdefault("info", "")
            self.job = dict(extra or {}, action=action, state="running", items=items, started=time.time(),
                            finished=None)
        threading.Thread(target=self._run, args=(target,), name=f"serial {action}", daemon=True).start()
        return self.status()

    def _run(self, target):
        try:
            target()
        except Exception as e:                      # shown on the page
            self.core.log(f"serial {self.job.get('action')}: {e}")
            with self.lock:
                self.job["error"] = str(e)
        with self.lock:
            items = self.job["items"]
            bad = sum(1 for it in items if it["state"] in ("failed", "skipped"))
            self.job.update(state="failed" if bad or self.job.get("error") else "done", finished=time.time(),
                            failed=bad)

    # --- targets ------------------------------------------------------------------------------------------------

    def _axes(self, targets):
        out = []
        if not isinstance(targets, list) or not targets:
            raise ValueError('"axes": a list of {"drive", "sub"} is needed')
        for t in targets:
            if not isinstance(t, dict):
                raise ValueError('"axes": a list of {"drive", "sub"} is needed')
            self.core.axis_path(t.get("drive"), t.get("sub"))          # checks the names
            out.append({"drive": t["drive"], "sub": t["sub"], "label": str(t.get("label") or "")})
        return out

    def _drives(self, drives):
        if not isinstance(drives, list) or not drives:
            raise ValueError('"drives": a list of drive names is needed')
        out = []
        for name in drives:
            self.core.axis_path(name, "subdevice-0")
            out.append({"drive": name, "label": name})
        return out

    def _busy(self, drive, sub):
        ax = self.core.axis(drive, sub)
        with ax.lock:
            if ax.parjob.get("state") == "running":
                raise RuntimeError(f"a {ax.parjob.get('action')} of this axis is running")

    # --- DRIVE Connect tasks --------------------------------------------------------------------------------

    def _task(self, path, value, i, timeout_s):
        bus = self.core.bg_bus
        tid = bus.create(path, value)
        end = time.monotonic() + timeout_s
        while True:
            if self.core._stop.is_set():
                raise RuntimeError("the app is stopping")
            raw = bus.read(path)
            tasks = ((raw or {}).get("Tasks") or []) if isinstance(raw, dict) else []
            task = next((t for t in tasks if t.get("id") == tid), None) or (tasks[-1] if len(tasks) == 1 else None)
            if task:
                self._item(i, progress=task.get("progress", 0), info=task.get("progressInfo", "") or task.get("state", ""))
                if task.get("state") == "done":
                    return task
                if task.get("state") == "failed":
                    r = task.get("result") or {}
                    more = ", ".join(f"{m.get('key')}: {m.get('value')}" for m in r.get("moreInfo") or [])
                    raise RuntimeError(f"DRIVE Connect: failed (diagnosis 0x{int(r.get('mainDiagnosisCode') or 0):08X}"
                                       f"{', ' + more if more else ''})")
            if time.monotonic() > end:
                raise RuntimeError(f"DRIVE Connect: not finished in {timeout_s:.0f} s")
            time.sleep(0.5)

    # --- parameter sets ---------------------------------------------------------------------------------------

    def sets(self) -> dict:
        try:
            with open(self.sets_path, encoding="utf-8") as f:
                return json.load(f)
        except (OSError, ValueError):
            return {}

    def _save_set(self, name, entry):
        data = self.sets()
        data[name] = entry
        os.makedirs(os.path.dirname(self.sets_path), exist_ok=True)
        with open(self.sets_path + ".tmp", "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
        os.replace(self.sets_path + ".tmp", self.sets_path)

    def backup(self, token, targets, name, kind="backup") -> dict:
        if not isinstance(name, str) or not SET_NAME.match(name):
            raise ValueError("set name: letters, digits, '_' and '-' (max. 41)")
        if name in self.sets():
            raise ValueError(f"a set {name!r} exists already: choose another name")
        if kind not in ("backup", "all"):
            raise ValueError('"kind" must be "backup" or "all"')
        items = self._axes(targets)
        info = self._axis_info(token)
        for it in items:
            it["file"] = parfile.file_name(f"{name}_{it['drive']}_{it['sub']}")
            if os.path.exists(os.path.join(self.core.par_dir, it["file"])):
                raise ValueError(f"{it['file']} exists already in DRIVE Connect's folder: choose another set name")

        def run():
            files = []
            for i, it in enumerate(items):
                self._item(i, state="running", info="export")
                try:
                    self._busy(it["drive"], it["sub"])
                    self._task(f"{self.core.axis_path(it['drive'], it['sub'])}/export-parameter",
                               {"fileName": it["file"], "backupType": "Backup" if kind == "backup" else "All"}, i, 600.0)
                    self.core._wait_file(os.path.join(self.core.par_dir, it["file"]))
                    count = parfile.summary(os.path.join(self.core.par_dir, it["file"])).get("count")
                    self.core._index_add(it["file"], {"kind": kind, "drive": it["drive"], "sub": it["sub"],
                                                      "made": time.time(), "set": name})
                    files.append(dict(info.get((it["drive"], it["sub"]), {}), file=it["file"], drive=it["drive"],
                                      sub=it["sub"], axis=it["label"], count=count))
                    self._item(i, state="done", progress=100, info=f"{count} parameters")
                except Exception as e:             # the next axis still runs
                    self._item(i, state="failed", error=str(e), info="")
            if files:
                self._save_set(name, {"made": time.time(), "kind": kind, "files": files})
        return self._start("backup", items, run, {"set": name})

    def _axis_info(self, token):
        """hardware / firmware per axis from DRIVE Connect (kept in the set: a restore can warn about a different drive)."""
        out = {}
        try:
            for drv in self.core.drives(token):
                for ax in drv.get("axes") or []:
                    out[(drv["id"], ax["id"])] = {"hardware": ax.get("hardware", ""), "firmware": ax.get("firmware", "")}
        except BusError:
            pass
        return out

    def _load_all(self, items, set_index):
        for i, it in enumerate(items):
            if it.get("state") == "skipped":
                continue
            self._item(i, state="running", info="import")
            try:
                if not os.path.isfile(os.path.join(self.core.par_dir, it["file"])):
                    raise RuntimeError(f"{it['file']} is not in DRIVE Connect's folder")
                self._busy(it["drive"], it["sub"])
                self._task(f"{self.core.axis_path(it['drive'], it['sub'])}/import-parameter",
                           {"fileName": it["file"], "setIndex": set_index}, i, 600.0)
                ax = self.core.axis(it["drive"], it["sub"])
                with ax.lock:
                    ax.params.clear()
                self._item(i, state="done", progress=100, info="loaded")
            except Exception as e:
                self._item(i, state="failed", error=str(e), info="")

    def clone(self, token, targets, file, set_index=0) -> dict:
        """One parameter file into every selected axis."""
        file = parfile.file_name(file)
        if not os.path.isfile(os.path.join(self.core.par_dir, file)):
            raise ValueError(f"{file} is not in DRIVE Connect's folder")
        if isinstance(set_index, bool) or not isinstance(set_index, int) or not 0 <= set_index <= 2:
            raise ValueError('"set" must be 0, 1 or 2')
        items = [dict(it, file=file) for it in self._axes(targets)]
        return self._start("clone", items, lambda: self._load_all(items, set_index), {"file": file})

    def restore(self, token, name, set_index=0) -> dict:
        """A saved set back onto the axes it came from; axes DRIVE Connect doesn't list any more are skipped."""
        entry = self.sets().get(name)
        if not entry:
            raise ValueError(f"no parameter set {name!r}")
        if isinstance(set_index, bool) or not isinstance(set_index, int) or not 0 <= set_index <= 2:
            raise ValueError('"set" must be 0, 1 or 2')
        present = self._axis_info(token)
        items = []
        for f in entry.get("files") or []:
            it = {"drive": f["drive"], "sub": f["sub"], "label": f.get("axis", ""), "file": f["file"]}
            now = present.get((f["drive"], f["sub"]))
            if now is None:
                it.update(state="skipped", info="axis not found in DRIVE Connect")
            elif f.get("hardware") and now.get("hardware") and now["hardware"] != f["hardware"]:
                it.update(state="skipped", info=f"other hardware now ({now['hardware']}, the file is for {f['hardware']})")
            items.append(it)
        if not items:
            raise ValueError(f"the set {name!r} has no files")
        return self._start("restore", items, lambda: self._load_all(items, set_index), {"set": name})

    # --- firmware ---------------------------------------------------------------------------------------------

    def firmware_files(self) -> list:
        out = []
        try:
            names = os.listdir(self.core.par_dir)
        except FileNotFoundError:
            return []
        for n in names:
            p = os.path.join(self.core.par_dir, n)
            if FIRMWARE.match(n) and os.path.isfile(p):
                st = os.stat(p)
                out.append({"name": n, "size": st.st_size, "modified": st.st_mtime})
        return sorted(out, key=lambda x: -x["modified"])

    def upload_firmware(self, name, data: bytes) -> dict:
        name = firmware_name(name)
        if not data:
            raise ValueError("the file is empty")
        if len(data) > MAX_FIRMWARE:
            raise ValueError("the file is too large")
        path = os.path.join(self.core.par_dir, name)
        if os.path.exists(path):
            raise ValueError(f"{name} is in DRIVE Connect's folder already")
        os.makedirs(self.core.par_dir, exist_ok=True)
        with open(path + ".part", "wb") as f:
            f.write(data)
        os.replace(path + ".part", path)
        return {"name": name, "size": len(data)}

    def _subs(self, drive):
        with self.core.bus.session(""):
            return sorted(self.core.bus.browse(f"devices/drives/{drive}/subdevices"))

    def _version(self, token, drive):
        p = self.core.read_params(token, drive, "subdevice-0", [FW_VERSION])[0]
        return "" if "error" in p else str(p["value"]).strip()

    def firmware(self, token, drives, file) -> dict:
        file = firmware_name(file)
        if not os.path.isfile(os.path.join(self.core.par_dir, file)):
            raise ValueError(f"{file} is not in DRIVE Connect's folder: upload it first")
        items = self.bus_order(token, self._drives(drives))

        def run():
            for i, it in enumerate(items):
                if self.job.get("stop_rest"):
                    self._item(i, state="skipped", info="skipped after the failure before")
                    continue
                self._item(i, state="running", info="checking")
                try:
                    self._firmware_one(token, it["drive"], file, i)
                except Exception as e:
                    self._item(i, state="failed", error=str(e), info="")
                    with self.lock:
                        self.job["stop_rest"] = True        # one drive at a time; the rest is skipped (user)
        return self._start("firmware", items, run, {"file": file})

    def bus_order(self, token, items):
        """Last drive on the EtherCAT line first, back to the one next to the controller (user 2026-11-08): a drive
        restarting in the middle of the line cuts EoE to every drive behind it. Order = EtherCAT address (DRIVE
        Connect's ec-addr, e.g. 1008, 1009) high to low; drives without an address come last."""
        addr = {}
        try:
            for drv in self.core.drives(token):
                for ax in drv.get("axes") or []:
                    if str(ax.get("ethercat", "")).isdigit():
                        addr[drv["id"]] = max(addr.get(drv["id"], 0), int(ax["ethercat"]))
        except BusError:
            pass
        for it in items:
            it["ethercat"] = addr.get(it["drive"])
            if it["ethercat"] is None:
                it["info"] = "EtherCAT address unknown: done last"
        return sorted(items, key=lambda it: (it["ethercat"] is None, -(it["ethercat"] or 0)))

    def _firmware_one(self, token, drive, file, i):
        subs = self._subs(drive)
        before = self._version(token, drive)
        self._item(i, before=before)
        for sub in subs:
            st = self.core.status(token, drive, sub)
            if st["state"] in ("AF", "AH"):
                raise RuntimeError(f"{sub}: drive enable is on ({st['state']}): switch it off first")
            if st.get("setup"):
                raise RuntimeError(f"{sub}: setup mode is on: exit it first")
            self._busy(drive, sub)
        for sub in subs:                                     # ctrlX DRIVE takes firmware in CM only
            if self.core.status(token, drive, sub)["mode"] != "CM":
                self._item(i, info=f"{sub}: switching to CM")
                r = self.core.run_command(token, drive, sub, d.MODE_COMMANDS["CM"])
                if r["result"] != "done":
                    raise RuntimeError(f"{sub}: CM not reached ({r['result']}"
                                       f"{', ' + r['diagnosis'].get('number', '') if r['diagnosis'].get('number') else ''})")
        self._item(i, info="downloading")
        self._task(f"devices/drives/{drive}/firmware-download", file, i, self.TASK_S)
        self._item(i, info="restarting (C6400)", progress=100)
        path = self.core.param_path(drive, "subdevice-0", REBOOT)
        try:
            with self.core.bus.session(token):
                raw = self.core.bus.read(path)
                shown = raw.get("data") if isinstance(raw, dict) else raw
                self.core.bus.write(path + "/data", [d.format_like(shown, d.CMD_START)])
        except BusError as e:                                # the connection may drop at once
            self.core.log(f"firmware {drive}: C6400 write: {e}")
        time.sleep(2.0)
        end = time.monotonic() + self.BACK_S
        after, down = "", False
        while time.monotonic() < end and not self.core._stop.is_set():
            try:
                after = self._version(token, drive)
            except BusError:
                after = ""
            down = down or not after
            if after and (down or after != before):      # back after the restart (an answer before it doesn't count)
                break
            after = after if down else ""
            time.sleep(2.0)
        for sub in subs:
            ax = self.core.axis(drive, sub)
            with ax.lock:
                ax.params.clear()
                ax.idns = None
        if not after:
            raise RuntimeError(f"downloaded, but the drive did not answer within {self.BACK_S:.0f} s after the restart")
        self._item(i, state="done", after=after, info=f"{before or '?'} → {after}")
