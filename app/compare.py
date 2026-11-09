# SPDX-License-Identifier: MIT

"""Parameter compare (user 0.11): one axis against a parameter file in DRIVE Connect's folder or against another
axis. Both sides are compared as DRIVE Connect "Backup" exports (the drive's backup list S-0-0192), so the same
record format is compared on both sides: this axis is exported to a temporary hidden file (and the other axis too,
when the reference is an axis), the records are compared line by line, the temporary files are deleted.

The result stays in memory per axis until it is cleared or the app restarts: the parameter lists show the
reference value in an extra column and mark the rows that differ, the Compare page shows only the differences.
"""

import os
import threading
import time

from app import drive as d
from app import parfile

FORMATS = {"000": "bin", "001": "dec", "010": "dec", "011": "hex", "100": "text", "101": "idn", "110": "dec", "111": "dec"}


def records(text: str) -> dict:
    """{idn: {"name", "unit", "data": [lines], "value": display text}} of a .par file's text."""
    _, recs = parfile.split(text)
    out = {}
    for r in recs:
        if len(r) < 7:
            continue
        idn = parfile.full_idn(r[0])
        out[idn] = {"name": r[1].strip(), "unit": "" if r[3].strip() == "--" else r[3].strip(),
                    "data": [x.rstrip() for x in r[6:]], "value": display(r[2], r[6:])}
    return out


def display(attribute: str, data: list) -> str:
    """The value as the parameter table shows it: binary with 0b, a text without its lengths, a list's elements on
    one line. The data type is in the attribute's bits 22..20 (S-0-0015 000 = binary, S-0-0001 001 = decimal,
    S-0-0016 101 = IDN list, read from the X3's files 2026-11-08)."""
    a = (attribute or "").strip()
    fmt = FORMATS.get(a[9:12], "dec") if len(a) == 32 else "dec"
    lines = [x.strip() for x in data if x.strip() != ""]
    if not lines:
        return ""
    if fmt == "text":
        parts = lines[0].split(" ", 2)
        return parts[2] if len(parts) == 3 and parts[0].isdigit() and parts[1].isdigit() else " ".join(lines)
    if len(lines) >= 2 and lines[0].isdigit() and lines[1].isdigit() and (len(lines) > 2 or lines[0] == "0"):
        elems = lines[2:]                         # a list: current and max. length, then one element per line
    else:
        elems = lines
    if fmt == "bin":
        elems = ["0b" + e if not e.startswith("0b") else e for e in elems]
    return " ".join(elems)


def diff(mine: dict, ref: dict) -> list:
    out = []
    for idn in sorted(set(mine) | set(ref), key=d.idn_sort_key):
        a, b = mine.get(idn), ref.get(idn)
        if a and b and a["data"] == b["data"]:
            continue
        x = a or b
        out.append({"idn": idn, "name": x["name"], "unit": x["unit"],
                    "mine": a["value"] if a else None, "ref": b["value"] if b else None,
                    "kind": "differs" if a and b else "only here" if a else "only in reference"})
    return out


class Compare:
    TASK_S = 300.0

    def __init__(self, core):
        self.core = core
        self.lock = threading.Lock()
        self.jobs = {}                 # (drive, sub) -> job

    def get(self, drive, sub) -> dict:
        self.core.axis_path(drive, sub)
        with self.lock:
            j = self.jobs.get((drive, sub))
            return dict(j) if j else {"state": "idle"}

    def clear(self, drive, sub) -> dict:
        with self.lock:
            j = self.jobs.get((drive, sub))
            if j and j.get("state") == "running":
                raise ValueError("the compare is still running")
            self.jobs.pop((drive, sub), None)
        return {"state": "idle"}

    def start(self, token, drive, sub, body) -> dict:
        self.core.axis_path(drive, sub)
        ref_file = body.get("file")
        ref_axis = body.get("axis")
        if bool(ref_file) == bool(ref_axis):
            raise ValueError('give {"file": "<name>.par"} or {"axis": {"drive": ..., "sub": ...}}')
        if ref_file:
            ref_file = parfile.file_name(ref_file)
            if not os.path.isfile(os.path.join(self.core.par_dir, ref_file)):
                raise ValueError(f"{ref_file} is not in DRIVE Connect's folder")
            label = ref_file
        else:
            if not isinstance(ref_axis, dict) or not ref_axis.get("drive") or not ref_axis.get("sub"):
                raise ValueError('"axis" needs "drive" and "sub"')
            rd, rs = ref_axis["drive"], ref_axis["sub"]
            self.core.axis_path(rd, rs)
            if (rd, rs) == (drive, sub):
                raise ValueError("choose another axis than this one")
            label = f"axis {rd} {rs}"
        busy = [(drive, sub)] + ([(ref_axis["drive"], ref_axis["sub"])] if ref_axis else [])
        for dv, sb in busy:
            if self.core.parjob(dv, sb).get("state") == "running":
                raise ValueError(f"{dv} {sb}: a backup or restore is running")
        with self.lock:
            if (self.jobs.get((drive, sub)) or {}).get("state") == "running":
                raise ValueError("a compare of this axis is running already")
            self.jobs[(drive, sub)] = {"state": "running", "info": "exporting this axis", "ref": label,
                                       "refFile": ref_file or "", "refAxis": ref_axis or None,
                                       "started": time.time(), "finished": None}
        threading.Thread(target=self._run, args=(drive, sub, ref_file, ref_axis), daemon=True,
                         name=f"compare {drive}/{sub}").start()
        return self.get(drive, sub)

    def _job(self, drive, sub, **kw):
        with self.lock:
            self.jobs[(drive, sub)].update(kw)

    def _export(self, drive, sub) -> dict:
        tmp = f".de-cmp-{abs(hash((drive, sub))) % 100000}-{int(time.time() * 1000) % 10**8}.par"
        path = os.path.join(self.core.par_dir, tmp)
        try:
            self.core.run_task(f"{self.core.axis_path(drive, sub)}/export-parameter",
                               {"fileName": tmp, "backupType": "Backup"}, lambda t: None, self.TASK_S,
                               "export-parameter")
            self.core._wait_file(path)
            with open(path, encoding="utf-8", errors="replace") as f:
                return records(f.read())
        finally:
            try:
                os.remove(path)
            except OSError:
                pass

    def _run(self, drive, sub, ref_file, ref_axis):
        try:
            got = {}

            def other():
                try:
                    got["ref"] = self._export(ref_axis["drive"], ref_axis["sub"])
                except Exception as e:             # reported below
                    got["err"] = e
            t = None
            if ref_axis:                           # both exports at once (different drives run in parallel)
                t = threading.Thread(target=other, daemon=True)
                t.start()
            mine = self._export(drive, sub)
            if t:
                self._job(drive, sub, info="exporting the other axis")
                t.join()
                if "err" in got:
                    raise got["err"]
                ref = got["ref"]
            else:
                with open(os.path.join(self.core.par_dir, ref_file), encoding="utf-8", errors="replace") as f:
                    ref = records(f.read())
            diffs = diff(mine, ref)
            self._job(drive, sub, state="done", info="", finished=time.time(), diffs=diffs,
                      values={k: v["value"] for k, v in ref.items()}, counts={"mine": len(mine), "ref": len(ref)})
        except Exception as e:
            self.core.log(f"compare {drive}/{sub}: {e}")
            self._job(drive, sub, state="failed", error=str(e), info="", finished=time.time())
