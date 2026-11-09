# SPDX-License-Identifier: MIT

"""Serial commissioning: one job over a set of drives / axes, all through DRIVE Connect, IN PARALLEL (user 2026-11-08:
"the system can do the whole set at the same time"). Axes of the same drive run one after another, drives at once.

  backup    the checked axes as a SET, each axis to its own file (export-parameter "Backup" | "All"), recorded in
            <data>/parsets.json: {set name: {made, kind, files: [{file, drive, sub, axis, hardware, firmware}]}}.
            (Backing up a single axis on its own is the axis's /backup, core.backup.)
  restore   a list of {drive, sub, file}: every axis gets the file mapped to it in the page (a single file, or one
            axis's file of a set). core.import_par: empty unit lines fixed in a copy, C6704 with only bus parameters
            refused (7005/700A) = done with a warning. Axes stay in CM afterwards (DRIVE Connect leaves them there).
  firmware  a list of {drive, file}: every drive to CM, all downloads at once; then, with restart "auto", every
            downloaded drive restarts (C6400) - the commands go out LAST DRIVE ON THE BUS FIRST (highest EtherCAT
            address; a drive restarting in the middle of the line cuts EoE to the drives behind it) and the job waits
            until all answer again. With restart "manual" the job ends "restart needed" and /serial/restart does it.

Firmware facts (DRIVE Connect manual R911417369 Ed. 04, 4.9, and the X3 at .22, DRIVE Connect 4.6.3, 2026-11-08):
  devices/drives/<drive>/firmware-download   Program, createType types/datalayer/string (the file name),
                                             readOutType program-task-all ({"Tasks": [...]} like export-parameter)
  only *.fwa / *.ibf; the file must be in DRIVE Connect's folder of the active configuration (the page uploads it
  there over the ctrlX solutions WebDAV share, user: ctrlX standard processes); ctrlX DRIVE must be in CM; a running
  download can't be stopped; no parameter import/export on that drive meanwhile (DL_FAILED); restart afterwards.
  S-0-1350 C6400 needs drive enable off and standstill (functions manual 7.3).
NOT YET SEEN ON A DEVICE: parallel imports / downloads, the firmware-download task states and duration, C6400 over
DRIVE Connect (the connection drops during the restart, so the command's acknowledgment is not awaited).
"""

import json
import os
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor

from app import drive as d
from app import parfile
from app.framework.bus import BusError

FIRMWARE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._ -]{0,120}\.(fwa|ibf)$", re.IGNORECASE)
REBOOT = "S-0-1350.0.0"            # Device reboot: C6400
FW_VERSION = "S-0-0030.0.0"        # Manufacturer version (firmware)
SET_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,40}$")


def firmware_name(name):
    if not isinstance(name, str) or not FIRMWARE.match(name) or ".." in name:
        raise ValueError("firmware file: a *.fwa or *.ibf name (letters, digits, '.', '_', '-', spaces), no folders")
    return name


def _set_index(v):
    if isinstance(v, bool) or not isinstance(v, int) or not 0 <= v <= 2:
        raise ValueError('"set" must be 0, 1 or 2')
    return v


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
            warn = sum(1 for it in items if it.get("warning"))
            self.job.update(state="failed" if bad or self.job.get("error") else "done", finished=time.time(),
                            failed=bad, warnings=warn)

    @staticmethod
    def _per_drive(items, one):
        """Run one(i, item) for every item: drives at the same time, the axes of one drive one after another."""
        groups = {}
        for i, it in enumerate(items):
            groups.setdefault(it["drive"], []).append(i)

        def run_group(idx):
            for i in idx:
                one(i, items[i])
        if not groups:
            return
        with ThreadPoolExecutor(max_workers=min(15, len(groups)), thread_name_prefix="serial") as ex:
            list(ex.map(run_group, groups.values()))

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

    def _busy(self, drive, sub):
        ax = self.core.axis(drive, sub)
        with ax.lock:
            if ax.parjob.get("state") == "running":
                raise RuntimeError(f"a {ax.parjob.get('action')} of this axis is running")

    def _progress(self, i):
        return lambda task: self._item(i, progress=task.get("progress", 0),
                                       info=task.get("progressInfo", "") or task.get("state", ""))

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

    def backup(self, token, targets, name, kind="backup", on_done=None) -> dict:
        """on_done(files) after the set is saved (a project records the machine around it, app/projects.py)."""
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
        files = [None] * len(items)

        def one(i, it):
            self._item(i, state="running", info="export")
            try:
                self._busy(it["drive"], it["sub"])
                self.core.run_task(f"{self.core.axis_path(it['drive'], it['sub'])}/export-parameter",
                                   {"fileName": it["file"], "backupType": "Backup" if kind == "backup" else "All"},
                                   self._progress(i), 600.0, "export-parameter")
                self.core._wait_file(os.path.join(self.core.par_dir, it["file"]))
                count = parfile.summary(os.path.join(self.core.par_dir, it["file"])).get("count")
                self.core._index_add(it["file"], {"kind": kind, "drive": it["drive"], "sub": it["sub"],
                                                  "made": time.time(), "set": name})
                files[i] = dict(info.get((it["drive"], it["sub"]), {}), file=it["file"], drive=it["drive"],
                                sub=it["sub"], axis=it["label"], count=count)
                self._item(i, state="done", progress=100, info=f"{count} parameters")
            except Exception as e:             # the other axes still run
                self._item(i, state="failed", error=str(e), info="")

        def run():
            self._per_drive(items, one)
            done = [f for f in files if f]
            if done:
                self._save_set(name, {"made": time.time(), "kind": kind, "files": done})
                if on_done:
                    on_done(done)
        return self._start("backup", items, run, {"set": name})

    def _axis_info(self, token):
        """hardware / firmware per axis from DRIVE Connect (kept in the set)."""
        out = {}
        try:
            for drv in self.core.drives(token):
                for ax in drv.get("axes") or []:
                    out[(drv["id"], ax["id"])] = {"hardware": ax.get("hardware", ""), "firmware": ax.get("firmware", "")}
        except BusError:
            pass
        return out

    def restore(self, token, targets, set_index=0) -> dict:
        """targets = [{drive, sub, label, file}]: each axis gets its own mapped file, all at once."""
        set_index = _set_index(set_index)
        if not isinstance(targets, list) or not targets:
            raise ValueError('"items": map a parameter file to at least one axis')
        items = []
        for t in self._axes(targets):
            src = next(x for x in targets if x.get("drive") == t["drive"] and x.get("sub") == t["sub"])
            t["file"] = parfile.file_name(src.get("file") or "")
            if not os.path.isfile(os.path.join(self.core.par_dir, t["file"])):
                raise ValueError(f"{t['file']} is not in DRIVE Connect's folder")
            items.append(t)
        if len({(t["drive"], t["sub"]) for t in items}) != len(items):
            raise ValueError("an axis is listed twice")
        present = self._axis_info(token)
        for it in items:
            if present and (it["drive"], it["sub"]) not in present:
                it.update(state="skipped", info="axis not found in DRIVE Connect")

        def one(i, it):
            if it.get("state") == "skipped":
                return
            self._item(i, state="running", info="import")
            try:
                self._busy(it["drive"], it["sub"])
                r = self.core.import_par(it["drive"], it["sub"], it["file"], set_index, self._progress(i), token)
                if r["refused"]:
                    self._item(i, state="done", progress=100, refused=r["refused"],
                               warning=f"loaded; {len(r['refused'])} refused (EtherCAT master's): "
                                       + ", ".join(x["idn"] for x in r["refused"]), info="loaded with warnings")
                else:
                    self._item(i, state="done", progress=100, info="loaded")
            except Exception as e:
                self._item(i, state="failed", error=str(e), info="")
        return self._start("restore", items, lambda: self._per_drive(items, one), {"set": set_index})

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

    def _subs(self, drive):
        with self.core.bus.session(""):
            return sorted(self.core.bus.browse(f"devices/drives/{drive}/subdevices"))

    def _version(self, token, drive):
        p = self.core.read_params(token, drive, "subdevice-0", [FW_VERSION])[0]
        return "" if "error" in p else str(p["value"]).strip()

    def firmware(self, token, targets, restart="auto") -> dict:
        """targets = [{drive, file}]; restart "auto" (after all downloads) or "manual" (/serial/restart)."""
        if restart not in ("auto", "manual"):
            raise ValueError('"restart" must be "auto" or "manual"')
        if not isinstance(targets, list) or not targets:
            raise ValueError('"items": a firmware file for at least one drive is needed')
        items = []
        for t in targets:
            if not isinstance(t, dict):
                raise ValueError('"items": a list of {"drive", "file"}')
            self.core.axis_path(t.get("drive"), "subdevice-0")
            f = firmware_name(t.get("file"))
            if not os.path.isfile(os.path.join(self.core.par_dir, f)):
                raise ValueError(f"{f} is not in DRIVE Connect's folder: upload it first")
            items.append({"drive": t["drive"], "label": str(t.get("label") or t["drive"]), "file": f})
        if len({it["drive"] for it in items}) != len(items):
            raise ValueError("a drive is listed twice")
        items = self.bus_order(token, items)

        def one(i, it):
            self._item(i, state="running", info="checking")
            try:
                self._download_one(token, it["drive"], it["file"], i)
            except Exception as e:                  # the other drives go on (parallel)
                self._item(i, state="failed", error=str(e), info="")

        def run():
            self._per_drive(items, one)
            ready = [i for i, it in enumerate(items) if it.get("downloaded")]
            if restart == "auto":
                self._restart(token, ready)
            else:
                with self.lock:
                    self.job["restart_pending"] = [items[i]["drive"] for i in ready]
        return self._start("firmware", items, run, {"restart": restart})

    def restart(self, token, drives) -> dict:
        """C6400 for drives whose firmware was downloaded (manual restart)."""
        if not isinstance(drives, list) or not drives:
            raise ValueError('"drives": a list of drive names is needed')
        items = []
        for name in drives:
            self.core.axis_path(name, "subdevice-0")
            items.append({"drive": name, "label": name, "downloaded": True})
        items = self.bus_order(token, items)
        for it in items:
            it["before"] = ""
        return self._start("restart", items, lambda: self._restart(token, list(range(len(items)))))

    def bus_order(self, token, items):
        """Last drive on the EtherCAT line first (user 2026-11-08): order = EtherCAT address (DRIVE Connect's ec-addr,
        e.g. 1008, 1009) high to low; drives without an address come last."""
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
                it["info"] = "EtherCAT address unknown: restarted last"
        return sorted(items, key=lambda it: (it["ethercat"] is None, -(it["ethercat"] or 0)))

    def _download_one(self, token, drive, file, i):
        subs = self._subs(drive)
        self._item(i, before=self._version(token, drive))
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
        self.core.run_task(f"devices/drives/{drive}/firmware-download", file, self._progress(i), self.TASK_S,
                           "firmware-download")
        self._item(i, progress=100, downloaded=True, info="downloaded: restart needed")
        with self.lock:
            self.job["items"][i]["state"] = "downloaded"

    def _restart(self, token, idx):
        """C6400 to every drive in idx (already in bus order: last on the line first), then wait for all of them."""
        if not idx:
            return
        for i in idx:                                       # the commands first, quickly, outermost drive first
            drive = self.job["items"][i]["drive"]
            if not self.job["items"][i].get("before"):
                try:
                    self._item(i, before=self._version(token, drive))
                except BusError:
                    pass
            self._item(i, state="running", info="restarting (C6400)")
            path = self.core.param_path(drive, "subdevice-0", REBOOT)
            try:
                with self.core.bus.session(token):
                    raw = self.core.bus.read(path)
                    shown = raw.get("data") if isinstance(raw, dict) else raw
                    self.core.bus.write(path + "/data", [d.format_like(shown, d.CMD_START)])
            except BusError as e:                            # the connection may drop at once
                self.core.log(f"restart {drive}: C6400 write: {e}")
        time.sleep(2.0)

        def wait(i):
            it = self.status()["items"][i]
            drive, before = it["drive"], it.get("before", "")
            end = time.monotonic() + self.BACK_S
            after, down = "", False
            while time.monotonic() < end and not self.core._stop.is_set():
                try:
                    after = self._version(token, drive)
                except BusError:
                    after = ""
                down = down or not after
                if after and (down or (before and after != before)):   # back after the restart
                    break
                after = after if down else ""
                time.sleep(2.0)
            try:
                for sub in self._subs(drive):
                    ax = self.core.axis(drive, sub)
                    with ax.lock:
                        ax.params.clear()
                        ax.idns = None
            except BusError:
                pass
            if not after:
                self._item(i, state="failed", info="",
                           error=f"no answer within {self.BACK_S:.0f} s after the restart")
            else:
                self._item(i, state="done", after=after, info=f"{before or '?'} → {after}")
        with ThreadPoolExecutor(max_workers=min(15, len(idx)), thread_name_prefix="restart") as ex:
            list(ex.map(wait, idx))
