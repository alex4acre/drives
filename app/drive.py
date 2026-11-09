# SPDX-License-Identifier: MIT

"""Drive facts that don't depend on the Data Layer: Sercos attributes, the axis state, diagnosis messages,
command status, and the parameter names/folders taken from the ctrlX DRIVE functions manual (app/data/params.json).

Sources: R911425358 Edition 02 (ctrlX DRIVE AXS-V-06RS Functions), R911417369 Edition 04 (DRIVE Connect App).
"""

import json
import os
import re

# --- parameters this app reads itself ---------------------------------------------------------------------

DIAG_TEXT = "S-0-0095.0.0"        # Diagnostic message: Text, e.g. "F2028 Excessive deviation"
DIAG_NUMBER = "S-0-0390.0.0"      # Diagnostic message: Manufacturer status register, e.g. 0xC00F2028
AXIS_STATUS = "P-0-0115.0.0"      # Axis state machine: Status word, axis
STM_STATUS = "S-0-0424.0.0"       # Subdevice STM: Status, parameterization mode
CLEAR_ERROR = "S-0-0099.0.0"      # Class 1 diagnostics: C0500 Reset command
SETUP_CMD = "P-0-4085.0.0"        # Easy Startup: C4700 Command activate mode
STATUS_IDNS = (DIAG_TEXT, AXIS_STATUS, STM_STATUS, SETUP_CMD)


def setup_active(value, data_state) -> bool:
    """Setup mode is on while C4700 runs: value 0b11 and the command busy/done, not in error. Measured on the X3 .22
    (2026-11-08): with setup mode on from DRIVE Engineering, P-0-4085 = 0b11 with dataState 7 and P-0-0115 bit 11
    OFF (bit 11 only came on with drive enable), so bit 11 is not the acknowledgment on an XCS2 over DRIVE Connect."""
    return (parse_int(value) or 0) & 3 == 3 and command_status(data_state) in ("busy", "done")

# Mode switching commands (manual 5.2, Fig. 38)
MODE_COMMANDS = {"CM": "S-0-0420.0.0", "PM": "P-0-0504.0.0", "OM": "S-0-0422.0.0"}
LOAD_DEFAULTS = "S-0-0262.0.0"    # Application data default: C07_x Procedure command
DEFAULTS_CONFIG = "P-0-4090.0.0"  # which C07_x it runs (0x0000 C0700 motor values, 0x0001 C0750 factory)

IDN_RE = re.compile(r"^([SP])-(\d)-(\d{4})(?:\.(\d{1,3})\.(\d{1,3}))?$")


def normalize_idn(text: str) -> str:
    """'s-0-51' / 'S-0-0051' / 'S-0-0051.0.0' -> 'S-0-0051.0.0'; ValueError if it isn't an IDN."""
    t = text.strip().upper().replace("‑", "-")
    m = re.match(r"^([SP])-?(\d)-?(\d{1,4})(?:\.(\d{1,3})\.(\d{1,3}))?$", t)
    if not m:
        raise ValueError(f"not a parameter IDN: {text!r}")
    kind, pset, num, si, se = m.groups()
    return f"{kind}-{pset}-{int(num):04d}.{int(si or 0)}.{int(se or 0)}"


def idn_sort_key(idn: str):
    m = IDN_RE.match(idn)
    if not m:
        return (2, idn)
    kind, pset, num, si, se = m.groups()
    return (0 if kind == "S" else 1, int(pset), int(num), int(si or 0), int(se or 0))


# --- Sercos attribute (32 bit) -------------------------------------------------------------------------------
# bits 0-15 conversion factor, 16-18 data length, 19 procedure command, 20-22 data type/display format,
# 24-27 decimal places, 28/29/30 write-protected in CP2/CP3/CP4.  Example from the DRIVE Connect manual:
# P-0-0001 (switching frequency, 4000 Hz) has 0x40110FA1 = 2 bytes, unsigned decimal, write-protected in OM.

LENGTHS = {0: "reserved", 1: "2 bytes", 2: "4 bytes", 3: "8 bytes",
           4: "list of 1-byte", 5: "list of 2-byte", 6: "list of 4-byte", 7: "list of 8-byte"}
FORMATS = {0: "binary", 1: "unsigned", 2: "signed", 3: "hex", 4: "text", 5: "idn", 6: "float", 7: "time"}


def decode_attribute(attribute) -> dict:
    try:
        a = int(attribute) & 0xFFFFFFFF
    except (TypeError, ValueError):
        return {}
    length = (a >> 16) & 7
    return {
        "length": LENGTHS[length],
        "list": length >= 4,
        "command": bool(a & (1 << 19)),
        "format": FORMATS[(a >> 20) & 7],
        "decimals": (a >> 24) & 0xF,
        # write protection per mode; CP2 = parameterization, CP3 = transition, CP4 = operation (OM)
        "ro_pm": bool(a & (1 << 28)),
        "ro_om": bool(a & (1 << 30)),
        "readonly": (a >> 28) & 7 == 7,
    }


def parse_int(value):
    """An integer from a parameter's display text: '4000', '-12', '0x8001', '0b1000_0000', '1000 0000 0000 0000',
    and DRIVE Connect 4.6.3's binary form '0b1010.0000.0000.0001' (read on the X3, 2026-11-06). None if it isn't one."""
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, int):
        return value
    if not isinstance(value, str):
        return None
    t = value.strip().replace("_", "")
    if not t:
        return None
    try:
        low = t.lower()
        if low.startswith("0x"):
            return int(low[2:].replace(" ", "").replace(".", ""), 16)
        if low.startswith("0b"):
            return int(low[2:].replace(" ", "").replace(".", ""), 2)
        packed = t.replace(" ", "")
        if len(packed) >= 8 and set(packed) <= {"0", "1"}:
            return int(packed, 2)
        return int(t.split()[0])
    except ValueError:
        return None


# --- axis state (P-0-0115) and mode (S-0-0424) -------------------------------------------------------------

def axis_state(status_word) -> dict:
    """P-0-0115 bits 15-14: 00 not ready, 01 ready for power (bb), 10 drive ready (Ab), 11 drive in control (AF);
    bit 13 drive error, bit 4 Drive Halt (AH), bit 3 follows the command value (manual 5.4, Fig. 42)."""
    w = parse_int(status_word)
    if w is None:
        return {"code": "--", "text": "unknown", "error": False}
    ready = (w >> 14) & 3
    halt = bool(w & (1 << 4))
    code, text = {0: ("--", "Not ready for operation"), 1: ("bb", "Ready for power on"),
                  2: ("Ab", "Drive ready"), 3: ("AF", "Drive enabled")}[ready]
    if ready == 3 and halt:
        code, text = "AH", "Drive Halt"
    return {"code": code, "text": text, "error": bool(w & (1 << 13)), "word": w}


def axis_mode(stm_status) -> str:
    """CM / PM / OM from S-0-0424, a plain value (parameter reference R911425449, 0x2BD2:02): 0 = operating mode (OM),
    1 = configuration mode (CM), 2 = parameter mode (PM). The XCS2 on the X3 reads "0" in OM.
    Returns '' when the value can't be read."""
    w = parse_int(stm_status)
    return {0: "OM", 1: "CM", 2: "PM"}.get(w, "") if w is not None else ""


# --- diagnosis ---------------------------------------------------------------------------------------------

DIAG_RE = re.compile(r"^\s*([A-Z])(\d{4})\b\s*(.*)$")
CLASSES = {"F": "error", "E": "warning", "C": "command", "A": "status", "D": "status"}


def diagnosis(text) -> dict:
    """'F2028 Excessive deviation' -> number, class (error/warning/command/status) and text."""
    t = (text or "").strip() if isinstance(text, str) else ""
    m = DIAG_RE.match(t)
    if not m:
        return {"number": "", "kind": "status" if t else "", "text": t}
    letter, digits, rest = m.groups()
    return {"number": letter + digits, "kind": CLASSES.get(letter, "status"), "text": rest.strip()}


# --- commands ----------------------------------------------------------------------------------------------
# Command input (manual 8.3.3): 00 not enabled, 01 interrupted, 11 enabled. Acknowledgment: the data status.
# Sercos data status bits for commands: 0 set, 1 enabled, 2 not yet executed (busy), 3 error.

CMD_START = 3
CMD_CLEAR = 0


def format_like(current, number: int) -> str:
    """number written the way the parameter shows its value: DRIVE Connect shows binary parameters as
    '0b0000.0000.0000.0000' (S-0-0099 on the X3), so a command input 3 becomes '0b0000.0000.0000.0011'."""
    cur = (current or "").strip() if isinstance(current, str) else ""
    if cur.lower().startswith("0b"):
        digits = cur[2:].replace(".", "").replace(" ", "")
        bits = format(number, "0{}b".format(max(len(digits), 1)))
        if "." in cur:
            groups = [len(g) for g in cur[2:].split(".")]
            out, i = [], 0
            if sum(groups) == len(bits):
                for g in groups:
                    out.append(bits[i:i + g])
                    i += g
                return "0b" + ".".join(out)
        return "0b" + bits
    if cur.lower().startswith("0x"):
        return "0x" + format(number, "0{}X".format(max(len(cur) - 2, 1)))
    return str(number)


def clean(text) -> str:
    """DRIVE Connect pads texts with a space and writes '--' for 'none' (unit, min, max)."""
    if not isinstance(text, str):
        return "" if text is None else str(text)
    t = text.strip()
    return "" if t == "--" else t


def command_status(data_state) -> str:
    """'done', 'busy', 'error', 'interrupted' or 'idle' from a command parameter's data status.
    (DRIVE Connect's dataState is assumed to carry the Sercos data status; not confirmed on a device yet.)"""
    s = parse_int(data_state)
    if not s:
        return "idle"
    if s & 8:
        return "error"
    if s & 4:
        return "busy"
    if s & 3 == 3:
        return "done"
    if s & 1:
        return "interrupted"
    return "idle"


# --- names and folders from the manual ---------------------------------------------------------------------

_catalog = None


def catalog() -> dict:
    """{"names": {idn: name}, "folders": [{"title", "children": [{"title", "section", "idns"}]}]}"""
    global _catalog
    if _catalog is None:
        with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", "params.json"), encoding="utf-8") as f:
            _catalog = json.load(f)
    return _catalog


# DRIVE Connect passes the drive's Sercos "operation data" error codes on as Data Layer results 0x9003_70xx
# (measured on the XCS2, 2026-11-08: S-0-0109 written in OM -> 0x90037005, P-0-0023 = "S-0-1702." -> 0x90037008)
SERCOS_ERRORS = {
    0x7002: "the value is too short",
    0x7003: "the value is too long",
    0x7004: "the value can't be changed",
    0x7005: "write-protected in the drive's current mode",
    0x7006: "the value is below the minimum",
    0x7007: "the value is above the maximum",
    0x7008: "the drive doesn't accept this value (invalid data)",
}


def drive_error(text: str, attribute=None) -> str:
    """The error text with the drive's reason in words; for "write-protected" also the modes the parameter can be
    written in (from its decoded attribute). Other texts come back unchanged."""
    m = re.search(r"0x9003(70[0-9A-Fa-f]{2})", text or "")
    msg = SERCOS_ERRORS.get(int(m.group(1), 16)) if m else None
    if not msg:
        return text
    if int(m.group(1), 16) == 0x7005 and isinstance(attribute, dict):
        modes = [x for x, ro in (("CM", False), ("PM", attribute.get("ro_pm")), ("OM", attribute.get("ro_om"))) if not ro]
        if modes and modes != ["CM", "PM", "OM"]:
            msg += f": writable in {' or '.join(modes)} only, switch with the mode buttons"
    return f"{msg} (drive error {m.group(0)})"
