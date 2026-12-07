# SPDX-License-Identifier: MIT

"""Serial commissioning projects (user 2026-11-09): "Save project" backs up the checked axes as a set and records the
machine around it; "Load project" fills the serial page's table (a parameter file per axis, a firmware file per
drive) with a best guess for the drives present now. Nothing runs on Load: the user presses Restore / Download.

A project is <data>/projects/<name>.json in the app data of the active configuration (user's choice, so it goes with
ctrlX configuration backups; not in DRIVE Connect's folder):
  {"name", "made", "kind", "set": <set name = project name>, "source": {ctrlX serial, type},
   "drives": [{"drive", "deviceType", "serialNumber", "hardware", "ethercat", "firmware": <S-0-0030 text>,
               "firmwareFile": <.fwa/.ibf in DRIVE Connect's folder with that name, or "">,
               "axes": [{"sub", "name", "file"}]}]}

Best guess on Load (user: EtherCAT address, then order), a drive is only matched to one of the SAME type and hardware:
  1. same serial number          (the same machine)
  2. same EtherCAT address
  3. same position on the bus    (both lists in EtherCAT address order)
  4. the next free one of that type and hardware, in order
Axes of a matched drive by sub-device. The firmware file is filled in only when a file with the recorded version's
name is in DRIVE Connect's folder now.
"""

import json
import os
import time

from app.framework.bus import BusError

HOW = {"serial": "same serial number", "ethercat": "same EtherCAT address", "position": "same position on the bus",
       "type": "same type and hardware"}


def _ec(v):
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


def _kind(dr):
    return (str(dr.get("deviceType") or ""), str(dr.get("hardware") or ""))


def _bus_order(drives):
    return sorted(range(len(drives)), key=lambda i: (_ec(drives[i].get("ethercat")) is None, _ec(drives[i].get("ethercat")) or 0, i))


def match(saved: list, current: list) -> list:
    """[(saved index, current index or None, how)] in saved order."""
    pairs, used = {}, set()

    def take(si, ci, how):
        pairs[si] = (ci, how)
        used.add(ci)

    def free(si, ci):
        return si not in pairs and ci not in used and _kind(saved[si]) == _kind(current[ci])
    for si, s in enumerate(saved):                                         # 1. serial number
        for ci, c in enumerate(current):
            if free(si, ci) and s.get("serialNumber") and s.get("serialNumber") == c.get("serialNumber"):
                take(si, ci, "serial")
                break
    for si, s in enumerate(saved):                                         # 2. EtherCAT address
        for ci, c in enumerate(current):
            if free(si, ci) and _ec(s.get("ethercat")) is not None and _ec(s.get("ethercat")) == _ec(c.get("ethercat")):
                take(si, ci, "ethercat")
                break
    so, co = _bus_order(saved), _bus_order(current)                         # 3. position on the bus
    for pos, si in enumerate(so):
        if pos < len(co) and free(si, co[pos]):
            take(si, co[pos], "position")
    for si in so:                                                           # 4. next free of the same kind
        for ci in co:
            if free(si, ci):
                take(si, ci, "type")
                break
    return [(si, *pairs.get(si, (None, None))) for si in range(len(saved))]


class Projects:
    def __init__(self, core, serial, data_dir):
        self.core = core
        self.serial = serial
        self.dir = os.path.join(data_dir, "projects")

    # --- files ------------------------------------------------------------------------------------------------

    def _path(self, name):
        from app.serial import SET_NAME
        if not isinstance(name, str) or not SET_NAME.match(name):
            raise ValueError("project name: letters, digits, '_' and '-' (max. 41)")
        return os.path.join(self.dir, name + ".json")

    @staticmethod
    def _firmware_file(saved: dict, fw_files: set) -> str:
        """The firmware file for a saved drive that is in DRIVE Connect's folder now, or "": the recorded file name,
        else a file named like the recorded version (FWA-...-AXS-V-0610N-NN-00.fwa for "FWA-...")."""
        fw = saved.get("firmwareFile") or ""
        if fw:
            return fw if fw in fw_files else ""
        version = (saved.get("firmware") or "").lower()
        return next((f for f in sorted(fw_files) if version and f.rsplit(".", 1)[0].lower() == version), "")

    def list(self) -> list:
        """Saved projects, newest first. "firmwareMissing" names the drives whose firmware is recorded but no matching
        .fwa/.ibf is in DRIVE Connect's folder (DRIVE Connect 4.6.3 can't read firmware back from a drive, so the
        project can only warn: user 2026-11-09 "warn only")."""
        out = []
        fw_files = {f["name"] for f in self.serial.firmware_files()}
        try:
            names = os.listdir(self.dir)
        except FileNotFoundError:
            return []
        for n in names:
            if not n.endswith(".json"):
                continue
            try:
                with open(os.path.join(self.dir, n), encoding="utf-8") as f:
                    p = json.load(f)
            except (OSError, ValueError):
                continue
            out.append({"name": p.get("name", n[:-5]), "made": p.get("made"), "drives": len(p.get("drives") or []),
                        "axes": sum(len(dr.get("axes") or []) for dr in p.get("drives") or []),
                        "source": p.get("source") or {},
                        "firmwareMissing": [dr.get("drive") or dr.get("serialNumber") or "?" for dr in p.get("drives") or []
                                            if (dr.get("firmware") or dr.get("firmwareFile"))
                                            and not self._firmware_file(dr, fw_files)]})
        return sorted(out, key=lambda x: -(x["made"] or 0))

    def get(self, name) -> dict:
        try:
            with open(self._path(name), encoding="utf-8") as f:
                return json.load(f)
        except FileNotFoundError:
            raise ValueError(f"no project {name!r}") from None

    def delete(self, name) -> dict:
        try:
            os.remove(self._path(name))
        except FileNotFoundError:
            raise ValueError(f"no project {name!r}") from None
        return {"deleted": name}

    def _write(self, name, data):
        os.makedirs(self.dir, exist_ok=True)
        path = self._path(name)
        with open(path + ".tmp", "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
        os.replace(path + ".tmp", path)

    # --- save -------------------------------------------------------------------------------------------------

    def save(self, token, targets, name, kind="backup") -> dict:
        """Set backup of the checked axes (named like the project); the project file is written when it is done."""
        if os.path.exists(self._path(name)):
            raise ValueError(f"a project {name!r} exists already: choose another name")
        drives = {d["id"]: d for d in self.core.drives(token) if "error" not in d}
        fw_files = {f["name"].rsplit(".", 1)[0].lower(): f["name"] for f in self.serial.firmware_files()}
        snap = {}
        for t in targets if isinstance(targets, list) else []:
            if not isinstance(t, dict) or t.get("drive") not in drives:
                continue
            dr = drives[t["drive"]]
            if t["drive"] not in snap:
                axes = dr.get("axes") or []
                version = ""
                try:
                    version = self.serial._version(token, t["drive"])
                except (BusError, ValueError, IndexError):
                    pass
                snap[t["drive"]] = {"drive": dr["id"], "deviceType": dr.get("deviceType", ""),
                                    "serialNumber": dr.get("serialNumber", ""),
                                    "hardware": (axes[0].get("hardware") if axes else "") or "",
                                    "ethercat": max([_ec(a.get("ethercat")) or 0 for a in axes] or [0]) or None,
                                    "firmware": version, "firmwareFile": fw_files.get(version.lower(), "") if version else "",
                                    "axes": []}
            ax = next((a for a in drives[t["drive"]].get("axes") or [] if a.get("id") == t.get("sub")), {})
            snap[t["drive"]]["axes"].append({"sub": t.get("sub"), "name": ax.get("name", ""), "file": ""})
        source = self._source(token)

        def done(files):
            by_axis = {(f["drive"], f["sub"]): f["file"] for f in files}
            out = []
            for dr in snap.values():
                for a in dr["axes"]:
                    a["file"] = by_axis.get((dr["drive"], a["sub"]), "")
                dr["axes"] = [a for a in dr["axes"] if a["file"]]
                if dr["axes"]:
                    out.append(dr)
            self._write(name, {"name": name, "made": time.time(), "kind": kind, "set": name, "source": source,
                               "drives": out})
        return self.serial.backup(token, targets, name, kind, on_done=done)

    def _source(self, token):
        try:
            with self.core.bus.session(token):
                tp = self.core.bus.read("system/typeplate")
            tp = tp if isinstance(tp, dict) else {}
            return {"serial": tp.get("serialNumber", ""), "type": tp.get("typeCode", "")}
        except Exception:                       # only informative
            return {}

    # --- load (best guess) ------------------------------------------------------------------------------------

    def load(self, token, name) -> dict:
        p = self.get(name)
        cur = [d for d in self.core.drives(token) if "error" not in d]
        current = [{"drive": d["id"], "deviceType": d.get("deviceType", ""), "serialNumber": d.get("serialNumber", ""),
                    "hardware": ((d.get("axes") or [{}])[0].get("hardware") or ""),
                    "ethercat": max([_ec(a.get("ethercat")) or 0 for a in d.get("axes") or []] or [0]) or None,
                    "subs": [a.get("id") for a in d.get("axes") or []]} for d in cur]
        saved = p.get("drives") or []
        fw_files = {f["name"] for f in self.serial.firmware_files()}
        drives, axes = [], []
        for si, ci, how in match(saved, current):
            s = saved[si]
            c = current[ci] if ci is not None else None
            fw = s.get("firmwareFile") or ""
            fw_ok = bool(fw) and fw in fw_files
            if not fw and s.get("firmware"):                 # a file with the version's name may be there now
                cand = [f for f in fw_files if f.rsplit(".", 1)[0].lower() == s["firmware"].lower()]
                fw, fw_ok = (cand[0], True) if cand else ("", False)
            drives.append({"saved": {k: s.get(k) for k in ("drive", "deviceType", "serialNumber", "hardware", "ethercat", "firmware")},
                           "drive": c["drive"] if c else None, "how": how, "howText": HOW.get(how, "no match"),
                           "firmwareFile": fw if fw_ok and c else "",
                           "firmwareNote": "" if fw_ok or not s.get("firmware") else
                           f"firmware file {s.get('firmwareFile') or s['firmware'] + '.fwa'} not on this controller"})
            for a in s.get("axes") or []:
                ok = c is not None and a.get("sub") in c["subs"]
                axes.append({"saved": {"drive": s.get("drive"), "sub": a.get("sub"), "name": a.get("name", "")},
                             "drive": c["drive"] if ok else None, "sub": a.get("sub") if ok else None,
                             "file": a.get("file", ""), "set": p.get("set") or name, "how": how if ok else None,
                             "fileMissing": not os.path.isfile(os.path.join(self.core.par_dir, a.get("file", "")))})
        used = {x["drive"] for x in drives if x["drive"]}
        return {"name": name, "made": p.get("made"), "source": p.get("source") or {}, "drives": drives, "axes": axes,
                "unused": [c["drive"] for c in current if c["drive"] not in used]}
