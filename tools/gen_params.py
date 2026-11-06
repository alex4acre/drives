#!/usr/bin/env python3
# SPDX-License-Identifier: MIT

"""Generates app/data/params.json (parameter names and the folder tree) from the ctrlX DRIVE functions manual.

    pdftotext -layout "R911425358_02_ctrlX DRIVE, Runtime AXS-V-06RS Functions, Application Manual, EN.pdf" drive.txt
    python3 tools/gen_params.py drive.txt > app/data/params.json

- names:   every "S-0-nnnn(.s.e), Name" the manual mentions -> {"S-0-0051.0.0": "Encoder actual values ENC_1: Position"}
- folders: the manual's function chapters, grouped like the ctrlX DRIVE Engineering tree; each section lists the
           parameters mentioned in it (in the order the manual mentions them).
"""

import collections
import json
import re
import sys

# Top-level folders (as in ctrlX DRIVE Engineering's tree) -> the manual sections they take their parameters from.
# A whole chapter is given by its number ("10"), a single section by "25.4".
TREE = [
    ("Power supply", ["10", "21", "22", "5.3", "5.5"]),
    ("Master communication", ["8", "5.6"]),
    ("Motor, drive mechanics, measuring systems", ["11", "12", "13", "14", "16", "19"]),
    ("Operation modes / Drive Halt", ["6", "25.4", "25.16"]),
    ("Unit values (scaling)", ["15"]),
    ("Limitations", ["17"]),
    ("Drive control", ["18", "20", "23"]),
    ("Error reaction", ["24"]),
    ("Spindle positioning", ["25.15"]),
    ("Probe", ["25.10"]),
    ("Optimization / commissioning", ["25.2", "25.12", "25.13", "25.14", "25.11"]),
    ("Local I/Os", ["25.6", "25.7", "25.8", "25.9"]),
    ("Diagnostics and service", ["9", "5.1", "5.2", "5.4", "5.7", "7"]),
    ("Other functions", ["25.3", "25.5"]),
]

GENERIC = ("General information", "Relevance for the user", "Application-related", "Commissioning",
           "Additional information")
IDN = r"[SP]-0-\d{4}(?:\.\d+\.\d+)?"
MENTION = re.compile(r"\b(" + IDN + r")\b")
NAMED = re.compile(r"\b(" + IDN + r"),\s+([A-Z0-9][^●;]*?)\s*(?:\(|$|\s{3,}|\.\s|;)")
HEADING1 = re.compile(r"^\s{0,14}(\d{1,2})\s{3,}([A-Z][^.]*?)\s*$")
HEADING2 = re.compile(r"^\s{0,14}(\d{1,2}\.\d{1,2})\s{3,}([A-Z][^.]*?)\s*$")
TOC_ENTRY = re.compile(r"^\s*(\d{1,2}(?:\.\d{1,2})?)\s+([A-Z].*?)\s*(?:\.\s?){3,}.*?(\d+)\s*$|^\s*(\d{1,2})\s+([A-Z].*?)\s{2,}(\d+)\s*$")


def full(idn: str) -> str:
    """S-0-0051 -> S-0-0051.0.0 (DRIVE Connect's node names always have structure instance and element)."""
    return idn if idn.count(".") == 2 else idn + ".0.0"


def main(path):
    raw = open(path, encoding="utf-8").read().replace("‑", "-")
    lines = raw.replace("‐", "-").splitlines()
    # for the names: words split at a line end ("diagnos‐" + "tics") joined, lines kept otherwise
    joined = re.sub(r"‐\n\s*", "", raw).replace("‐", "-").splitlines()

    # The table of contents gives the valid section numbers and titles (body headings are then matched against them).
    toc = {}
    for line in lines[:1500]:
        m = TOC_ENTRY.match(line)
        if m:
            num, title = (m.group(1), m.group(2)) if m.group(1) else (m.group(4), m.group(5))
            toc.setdefault(num, re.sub(r"\s+", " ", title).strip())
    body_start = next(i for i, l in enumerate(lines) if i > 1500 and HEADING1.match(l) and HEADING1.match(l).group(1) == "1")

    names = collections.defaultdict(collections.Counter)
    for line in joined:
        for idn, name in NAMED.findall(line):
            name = re.split(r'["\u201c\u201d()]', name)[0]
            name = re.sub(r"\s+", " ", name).strip(" ,:-\"'\u201c\u201d")
            if 6 <= len(name) <= 80 and not name.startswith(("Bit", "Bits")):
                names[full(idn)][name] += 1
    sections = collections.defaultdict(list)          # "10.3" -> [idn, ...] in order of first mention
    current = None
    for line in lines[body_start:]:
        m = HEADING2.match(line) or HEADING1.match(line)
        if m and m.group(1) in toc:
            current = m.group(1)
            continue
        if current:
            for idn in MENTION.findall(line):
                lst = sections[current]
                if full(idn) not in lst:
                    lst.append(full(idn))

    # DRIVE parameter names are "Group: Name"; prefer those, then the most frequent spelling
    out_names = {idn: max(c.items(), key=lambda kv: (":" in kv[0], kv[1], len(kv[0])))[0]
                 for idn, c in sorted(names.items())}

    folders = []
    for title, refs in TREE:
        children = []
        for ref in refs:
            nums = [ref] if "." in ref else sorted((n for n in toc if n.split(".")[0] == ref and "." in n),
                                                  key=lambda n: int(n.split(".")[1]))
            if "." not in ref and ref in sections:
                nums = [ref] + nums
            if "." not in ref and all(toc.get(n, "").startswith(GENERIC) for n in nums):
                # a chapter split only into "General information", "Commissioning", ...: one folder
                idns = []
                for num in [ref] + nums:
                    idns += [i for i in sections.get(num, []) if i not in idns]
                if idns:
                    children.append({"title": toc.get(ref, ref), "section": ref, "idns": idns})
                continue
            for num in nums:
                if sections.get(num):
                    children.append({"title": toc.get(num, num), "section": num, "idns": sections[num]})
        folders.append({"title": title, "children": children})

    json.dump({"source": "R911425358 Edition 02, ctrlX DRIVE AXS-V-06RS Functions", "names": out_names,
               "folders": folders}, sys.stdout, indent=1, ensure_ascii=False)
    sys.stdout.write("\n")
    print(f"{len(out_names)} names, {sum(len(c['idns']) for f in folders for c in f['children'])} folder entries in "
          f"{sum(len(f['children']) for f in folders)} sections", file=sys.stderr)


if __name__ == "__main__":
    main(sys.argv[1])
