# SPDX-License-Identifier: MIT

"""Parameter files (.par, "SERCOS-ASCII") as DRIVE Connect 4.6.3 writes them with export-parameter (read on the X3,
2026-11-07: XCS2-W0007, AXS-V-0610, backup type "Backup", 545 parameters in 9.4 s, file in
activeConfiguration/DRIVEConnect/<fileName>):

    SERCOS-ASCII                                    header: magic
    2026-11-08T04:42:39Z                                    time of the export (drive clock)
    default                                                 ?
    FWA-XD1-AXS-V-0610N-NN-00 | XCS2-W0007... | MS2S02-... | FUS2-...   firmware | device | motor | ...
    1                                                       ?
    |
    S-0-0001.0.0                                    one record per parameter: IDN
    Application synchronization: NC cycle time              name
    01100000000100010000000000000001                        attribute (32 bits)
    µs                                                      unit, min, max ("--" = none)
    125
    32000
    2000                                                    data; a list: current and max. length in bytes, then
    |                                                       one element per line; a text: "27 27 <text>"

Records are separated by a line "|". "Modified" files are made from an "All" export: the header and only the records of
the IDNs in P-0-0013 (the drive's list of parameters that differ from their default), in the file's order.
"""

import os
import re
import time

MAGIC = "SERCOS-ASCII"
NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._ -]{0,78}$")
IDN = re.compile(r"^[SP]-\d-\d{4}(\.\d{1,3}\.\d{1,3})?$")


def file_name(text: str) -> str:
    """A file name for DRIVE Connect's folder: letters, digits, '.', '_', '-', ' '; '.par' added if missing."""
    t = (text or "").strip()
    if t.lower().endswith(".par"):
        t = t[:-4]
    if not NAME.match(t) or ".." in t:
        raise ValueError("file name: letters, digits, '.', '_', '-' and spaces (max. 79), no folders")
    return t + ".par"


def split(text: str):
    """(header lines, [record lines]) of a .par file's text; ValueError if it isn't one."""
    lines = text.replace("\r\n", "\n").split("\n")
    if not lines or lines[0].strip() != MAGIC:
        raise ValueError("not a SERCOS-ASCII parameter file")
    blocks, cur = [], []
    for line in lines:
        if line == "|":
            blocks.append(cur)
            cur = []
        else:
            cur.append(line)
    if any(x.strip() for x in cur):
        blocks.append([x for x in cur if x != ""] if cur and cur[-1] == "" else cur)
    header, records = blocks[0], [b for b in blocks[1:] if b and b[0].strip()]
    return header, records


def full_idn(text: str) -> str:
    t = text.strip()
    return t if t.count(".") == 2 else t + ".0.0"


def summary(path: str) -> dict:
    """What the list of files shows: header facts and the number of parameters."""
    st = os.stat(path)
    out = {"size": st.st_size, "modified": st.st_mtime}
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            header, records = split(f.read())
    except (OSError, ValueError) as e:
        return dict(out, error=str(e))
    parts = [p.strip() for p in (header[3] if len(header) > 3 else "").split("|")]
    out.update(created=header[1].strip() if len(header) > 1 else "", firmware=parts[0] if parts else "",
               device=parts[1] if len(parts) > 1 else "", motor=parts[2] if len(parts) > 2 else "",
               count=len(records))
    return out


def modified(text: str, idns) -> tuple:
    """(the file's text with only the records of idns, number kept)."""
    keep = {full_idn(i) for i in idns}
    header, records = split(text)
    chosen = [r for r in records if full_idn(r[0]) in keep]
    blocks = [header] + chosen
    return "\n|\n".join("\n".join(b) for b in blocks) + "\n", len(chosen)


def listing(folder: str) -> list:
    """The .par files directly in folder (DRIVE Connect's own subfolders are left out), newest first."""
    out = []
    try:
        names = os.listdir(folder)
    except FileNotFoundError:
        return []
    for n in names:
        p = os.path.join(folder, n)
        if n.lower().endswith(".par") and not n.startswith((".", IMPORT_PREFIX)) and os.path.isfile(p):
            out.append(dict(summary(p), name=n))
    return sorted(out, key=lambda x: -x["modified"])


def write_fake(path: str, params: dict, kind: str):
    """A file in DRIVE Connect's format from {idn: ParameterDetails} (the fake's export)."""
    lines = [MAGIC, time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "default",
             "FWA-XD1-AXS-V-0610N-NN-00 | XCS2-W0007FBN-01NETT0ECNN-S0610N2NNNN0NN | MS2S02-A0BYN-IMHG0-NNDNN-NN", "1"]
    blocks = ["\n".join(lines)]
    for idn in sorted(params):
        p = params[idn]
        blocks.append("\n".join([idn, str(p.get("name", "")), format(int(p.get("attribute") or 0) & 0xFFFFFFFF, "032b"),
                                 str(p.get("unit") or "--"), str(p.get("min") or "--"), str(p.get("max") or "--"),
                                 str(p.get("data", ""))]))
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n|\n".join(blocks) + "\n")


IMPORT_PREFIX = "_de-import_"      # temporary copies for import-parameter (hidden from the file list, deleted after)


def empty_units(text: str) -> int:
    """Number of records with an empty unit line (4th line). DRIVE Connect 4.6.3 exports the drive-PLC registers
    (P-0-1311.., P-0-1370..; XCS2 with the MLD option, X3 2026-11-08) that way and its own import then stops with
    "93: Parameter file error" in the transfer block holding the first one."""
    return sum(1 for r in text.split("\n|\n")[1:] if len(r.split("\n")) > 3 and r.split("\n")[3] == "")


def import_copy(folder: str, name: str, tag: str):
    """The file name to give import-parameter: name itself, or a copy in the same folder with "--" (no unit) in the
    empty unit lines. Returns (file name, number of lines fixed); the caller deletes a copy after the import."""
    with open(os.path.join(folder, name), encoding="utf-8", errors="surrogateescape", newline="") as f:
        text = f.read()
    n = empty_units(text)
    if not n:
        return name, 0
    parts = text.split("\n|\n")
    for i in range(1, len(parts)):
        lines = parts[i].split("\n")
        if len(lines) > 3 and lines[3] == "":
            lines[3] = "--"
            parts[i] = "\n".join(lines)
    copy = IMPORT_PREFIX + re.sub(r"[^A-Za-z0-9._-]", "_", tag) + ".par"
    with open(os.path.join(folder, copy), "w", encoding="utf-8", errors="surrogateescape", newline="") as f:
        f.write("\n|\n".join(parts))
    return copy, n


# a load that ended with C6704 "Writing parameters incomplete" lists each refused parameter in DRIVE Connect's text:
#   "0:S-0-0002.0.0: ERROR 7005 (protected by phase), ... 0:P-0-0421.0.3: ERROR 700A (cyclic configured data)"
REFUSED = re.compile(r"\d+:([SP]-\d-\d{4}\.\d+\.\d+): ERROR ([0-9A-Fa-f]{4}) \(([^)]*)\)")
BUS_ERRORS = {"7005", "700A"}      # protected by phase / in the cyclic telegram: the EtherCAT master owns them


def refused(text: str) -> list:
    """[{idn, code, text}] of a C6704 message; [] if it isn't one."""
    if "C6704" not in (text or ""):
        return []
    return [{"idn": m.group(1), "code": m.group(2).upper(), "text": m.group(3).strip()} for m in REFUSED.finditer(text)]
