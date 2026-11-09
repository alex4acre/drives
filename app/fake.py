# SPDX-License-Identifier: MIT

"""The simulated ctrlX of drives (DRIVES_FAKE=1 and the unit tests): the DRIVE Connect app's
devices/drives tree with two drives.

Shapes as DRIVE Connect 4.6.3 answered on the X3 at .22 (2026-11-06, XCS2-W0007 with AXS-V-0610): drive info
{driver, interface, lastSeen}, axis info with driverProperties, parameters with "--" for no unit/min/max, binary
values as "0b1010.0000.0000.0001", the data node an array of string. Still NOT seen on a device: the dataState of a
running command, the S-0-0424 bits for CM/PM, the error a refused write gives.

  XCS-7260109033456    single axis, enabled (AF) in OM, actual values moving; motor with encoder memory (MS2S02)
  XMD-7260207098639    double axis: axis 1 in PM with a third-party motor (no encoder memory), axis 2 with error
                       F2028 (Clear error clears it) and another motor in the encoder memory (F2008 entering OM)
"""

import json
import math
import os
import re
import threading
import time

from app import drive as d
from app import parfile
from app.framework import fakebus
from app.framework.bus import BusError

NODES = {
    "framework/metrics/system/cpu-utilisation-percent": 12.5,
    "motion/state/opstate": "Running",
}

with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", "fake_xcs2.json"), encoding="utf-8") as _f:
    DEVICE_PARAMS = json.load(_f)["params"]

ATTR_RW = 0x00110000            # 2 bytes, unsigned decimal, writable in every mode
ATTR_PM_ONLY = 0x40110000       # ... write-protected in OM
ATTR_RO = 0x70110000            # write-protected in every mode
ATTR_BIN_RO = 0x70010000        # 2 bytes, binary, read-only
ATTR_TEXT_RO = 0x70440000       # list of 1-byte, text, read-only
ATTR_TEXT = 0x00440000          # list of 1-byte, text, writable in every mode (S-0-1302.0.3 axis name)
ATTR_SIGNED4_RO = 0x74220000    # 4 bytes, signed, 4 decimals, read-only
ATTR_SIGNED4_1_RO = 0x71220000  # 4 bytes, signed, 1 decimal, read-only
ATTR_CMD = 0x00090000           # 2 bytes, binary, procedure command
COMMAND_NAME = re.compile(r"\bC\d{4}\b")

MODE_VALUE = {"OM": 0, "CM": 1, "PM": 2}        # S-0-0424 (reference book 0x2BD2:02)
STATE_WORD = {"--": 0, "bb": 0b01 << 14, "Ab": 0b10 << 14, "AF": 0b11 << 14}


def binary(word: int) -> str:
    b = format(word, "016b")
    return "0b" + ".".join(b[i:i + 4] for i in range(0, 16, 4))


# Made-up values for parameters the pages show but that were never read from the XCS2 (0.4.0, 0.5.0). Real values replace
# them where DEVICE_PARAMS has the IDN. Format: idn -> (data, attribute, unit, name or None)
GUESSED = {
    "S-0-0014.0.0": (binary(0b100), ATTR_BIN_RO, "--", None),                       # EtherCAT Op, no errors
    "S-0-0134.0.0": (binary(0b1110 << 12), ATTR_BIN_RO, "--", None),
    "S-0-0135.0.0": (binary(0), ATTR_BIN_RO, "--", None),                           # set from the state in refresh()
    "S-0-0478.0.0": (binary(0), ATTR_BIN_RO, "--", None),
    "S-0-0532.0.0": (binary(0), 0x40010000, "--", None),
    "P-0-0222.0.0": (binary(0), ATTR_BIN_RO, "--", None),
    "P-0-0445.0.0": (binary(0), ATTR_BIN_RO, "--", None),
    "S-0-0403.0.0": (binary(0b011), ATTR_BIN_RO, "--", None),
    "S-0-0001.0.0": ("1000", ATTR_RO, "us", None),
    "S-0-0002.0.0": ("1000", ATTR_RO, "us", None),
    "S-0-0005.0.0": ("125", ATTR_RO, "us", None),
    "S-0-1007.0.0": ("500", ATTR_RO, "us", None),
    "P-0-4075.0.0": ("4", ATTR_PM_ONLY, "ms", None),
    "S-0-0029.0.0": ("0", ATTR_RO, "--", None),
    "S-0-1040.0.0": ("1008", ATTR_RO, "--", None),
    "S-0-1042.0.0": ("1", ATTR_RO, "--", None),
    "P-0-4089.0.1": ("0x0003", 0x70210000, "--", None),
    "P-0-4089.0.2": ("Axis_1", ATTR_TEXT_RO, "--", None),
    "S-0-0024.0.0": ("S-0-0134.0.0 S-0-0047.0.0", 0x70540000, "--", None),
    "S-0-0016.0.0": ("S-0-0135.0.0 S-0-0051.0.0 S-0-0040.0.0", 0x70540000, "--", None),
    "S-0-0185.0.0": ("48", ATTR_RO, "Bytes", None),
    "S-0-0186.0.0": ("48", ATTR_RO, "Bytes", None),
    "S-0-0038.0.0": ("3000.0000", 0x04220000, "Rev/min", None),
    "S-0-0039.0.0": ("-3000.0000", 0x04220000, "Rev/min", None),
    "P-0-0421.0.3": ("3000.0000", 0x04220000, "Rev/min", None),
    "P-0-0421.0.4": ("-3000.0000", 0x04220000, "Rev/min", None),
    "P-0-0113.0.0": ("9000.0000", 0x44220000, "Rev/min", None),
    "S-0-0349.0.0": ("0.000", 0x03220000, "rad/s^3", None),
    "P-0-0564.0.0": ("250.000", 0x43220000, "rad/s^2", None),
    "S-0-0112.0.0": ("2.300", 0x73220000, "A", None),
    "S-0-0201.0.0": ("140.0", 0x41220000, "°C", None),
    "S-0-0204.0.0": ("155.0", 0x41220000, "°C", None),
    "P-0-0446.0.0": ("12.0", ATTR_SIGNED4_1_RO, "%", "Motor thermal model: Actual load"),
    "P-0-0468.0.0": ("95.0", 0x41220000, "%", None),
    "P-0-0141.0.0": ("8.0", ATTR_SIGNED4_1_RO, "%", None),
    "P-0-0441.0.0": ("80.0", 0x41220000, "%", None),
    "P-0-4046.0.0": ("1.800", 0x73220000, "A", None),
    "P-0-0440.0.0": ("0.120", 0x73220000, "A", None),
    # 0.5.0 pages: Diagnostics
    "S-0-0011.0.0": (binary(0), ATTR_BIN_RO, "--", None),
    "S-0-0012.0.0": (binary(0), ATTR_BIN_RO, "--", None),
    "S-0-0013.0.0": (binary(0b0001_1000_0100_0001), ATTR_BIN_RO, "--", None),
    "P-0-2051.0.0": ("905120.0", ATTR_SIGNED4_1_RO, "s", None),
    "S-0-1305.0.1": ("2026-11-07T10:15:00", ATTR_TEXT_RO, "--", None),
    "P-0-0192.0.0": ("0xF2028 0xF4009 0xE2061", 0x70540000, "--", None),
    "P-0-0193.0.0": ("1101230 1088410 1003900", 0x70540000, "s", None),
    # Measuring systems
    "S-0-0277.0.0": (binary(0b0100_0000), 0x60010000, "--", None),        # rotary, absolute possible
    "S-0-0115.0.0": (binary(0), 0x60010000, "--", None),
    "S-0-0378.0.0": ("4096.0000", 0x74220000, "rev", None),
    "S-0-0379.0.0": ("0.0000", 0x74220000, "rev", None),
    "P-0-0121.0.0": ("1", 0x60120000, "--", None),
    "P-0-0122.0.0": ("1", 0x60120000, "--", None),
    "P-0-0124.0.0": ("1", 0x60120000, "--", None),
    "P-0-0125.0.0": ("1", 0x60120000, "--", None),
    "P-0-0123.0.0": ("10.0000", 0x64220000, "mm/rev", None),
    "S-0-0278.0.0": ("2048.0000", 0x64220000, "rev", None),
    "P-0-0019.0.0": ("0.0000", 0x04220000, "deg", None),
    "S-0-0147.0.0": (binary(0b0000_0000_0010_0000), ATTR_BIN_RO, "--", None),
    "P-0-0095.0.0": ("0.1000", 0x04220000, "deg", None),
    "P-0-0096.0.0": ("0.1000", 0x04220000, "deg", None),
    "S-0-0391.0.0": ("0.0000", 0x04220000, "deg", None),
    "P-0-0391.0.0": ("0.0000", ATTR_SIGNED4_RO, "deg", None),
    "P-0-0244.0.0": ("10.0000", 0x04220000, "deg", None),
    "P-0-0243.0.0": ("1.2000", ATTR_SIGNED4_RO, "deg", None),
    # Drive control loops (P-0-0048, S-0-0535, S-0-0347, S-0-0189, S-0-0386, P-0-0434 move in refresh())
    "P-0-0048.0.0": ("0.0000", ATTR_SIGNED4_RO, "rpm", None),
    "S-0-0535.0.0": ("0.0000", ATTR_SIGNED4_RO, "rpm", None),
    "S-0-0347.0.0": ("0.0000", ATTR_SIGNED4_RO, "rpm", None),
    "S-0-0189.0.0": ("0.0000", ATTR_SIGNED4_RO, "deg", None),
    "P-0-0434.0.0": ("0.0000", ATTR_SIGNED4_RO, "deg", None),
    "S-0-0386.0.0": ("0.0000", ATTR_SIGNED4_RO, "deg", None),
    "S-0-0100.0.0": ("0.0450", 0x04220000, "Nm*s/rad", None),
    "S-0-0101.0.0": ("6.0", 0x01220000, "ms", None),
    "P-0-0004.0.0": ("250", 0x00120000, "us", None),
    "P-0-1222.0.0": ("0.0", 0x01220000, "ms", None),
    "S-0-0124.0.0": ("10.0000", 0x04220000, "rpm", None),
    "P-0-0049.0.0": ("0.0", ATTR_SIGNED4_1_RO, "%", None),
    "P-0-1126.0.0": ("0.0", 0x01220000, "%", None),
    "P-0-0180.0.0": ("0.0", 0x01220000, "ms", None),
    "P-0-0455.0.0": ("0.0", ATTR_SIGNED4_1_RO, "%", None),
    "P-0-4010.0.0": ("0.000120", 0x06220000, "kg*m^2", None),
    "P-0-0510.0.0": ("0.000034", 0x76220000, "kg*m^2", None),
    "P-0-0474.0.0": ("1000", 0x00120000, "ms", None),
    "P-0-0474.0.1": ("0", ATTR_RO, "ms", None),
    "P-0-1120.0.0": ("1 4 0", 0x40540000, "--", None),
    "P-0-1121.0.0": ("1500 0 0", 0x40540000, "Hz", None),
    "P-0-1122.0.0": ("0 120 0", 0x40540000, "Hz", None),
    "P-0-1123.0.0": ("0 850 0", 0x40540000, "Hz", None),
    "P-0-1124.0.0": ("0 -20 0", 0x40540000, "dB", None),
    "P-0-1125.0.0": ("0 0.5 0", 0x40540000, "--", None),
    "S-0-0104.0.0": ("2.00", 0x02220000, "1000/min", None),
    "S-0-0105.0.0": ("0.0", 0x01220000, "ms", None),
    "P-0-0240.0.0": ("0.0", 0x01220000, "ms", None),
    "P-0-0040.0.0": ("100.0", 0x01220000, "%", None),
    "P-0-0454.0.0": ("0.0", ATTR_SIGNED4_1_RO, "rpm", None),
    "S-0-0348.0.0": ("0.0", 0x01220000, "%", None),
    "S-0-0159.0.0": ("10.0000", 0x04220000, "deg", None),
    "P-0-0098.0.0": ("5.0000", 0x04220000, "deg", None),
    "P-0-0098.0.1": ("0.0000", ATTR_SIGNED4_RO, "deg", None),
    # Power supply: values READ from the XCS2 on the X3 (2026-11-07, 0.5.1); only the status word is still made up
    "S-0-1720.0.2": (binary(0b1100_0000_1111_0000), ATTR_BIN_RO, "--", None),   # read from the XCS2
    "S-0-1702.0.17": ("123.5", ATTR_SIGNED4_1_RO, "V", None),
    "S-0-1702.0.18": ("86.2", ATTR_SIGNED4_1_RO, "V", None),
    "S-0-1702.0.19": ("86.5", ATTR_SIGNED4_1_RO, "V", None),
    "S-0-1702.0.12": ("60.08", ATTR_SIGNED4_1_RO, "Hz", None),
    "S-0-1707.0.1": ("168.7", ATTR_SIGNED4_1_RO, "V", None),
    "S-0-0381.0.0": ("0.000", ATTR_SIGNED4_1_RO, "A", None),
    "P-0-0114.0.0": ("20", 0x40120000, "V", None),
    "S-0-1710.0.2": ("0.0", ATTR_SIGNED4_1_RO, "%", None),
    "S-0-1710.0.4": ("80.0", 0x41220000, "%", None),
    "P-0-0844.0.0": ("0", ATTR_SIGNED4_1_RO, "%", None),
    "P-0-0467.0.0": ("0", 0x71220000, "%", None),
    "P-0-0469.0.0": ("90", 0x41220000, "%", None),
    "S-0-1702.0.141": ("0", ATTR_SIGNED4_1_RO, "W", None),
    "P-0-0833.0.0": ("385", ATTR_RO, "V", None),
    "S-0-1702.0.140": ("0", ATTR_SIGNED4_1_RO, "Ws", None),
    "S-0-1702.0.13": ("0", ATTR_SIGNED4_1_RO, "W", None),
    "S-0-0382.0.0": ("0", ATTR_SIGNED4_1_RO, "W", None),
    "S-0-0385.0.0": ("0", ATTR_SIGNED4_1_RO, "W", None),
    "S-0-1702.0.14": ("6", ATTR_SIGNED4_1_RO, "Ws", None),
    "S-0-1702.0.15": ("0.00", ATTR_SIGNED4_1_RO, "kWh", None),
}


# oscilloscope channels 1-4: signal selection and list of measured values (reference book 0x2BC1.., P-0-0023/0021 ...)
SCOPE_SIGNAL_SEL = ("P-0-0023.0.0", "P-0-0024.0.0", "P-0-0147.0.0", "P-0-0148.0.0")
SCOPE_DATA = ("P-0-0021.0.0", "P-0-0022.0.0", "P-0-0145.0.0", "P-0-0146.0.0")
SCOPE_SIGNALS = ("S-0-0000", "S-0-0036", "S-0-0040", "S-0-0047", "S-0-0051", "S-0-0080", "S-0-0084", "S-0-0189",
                 "S-0-0347", "P-0-0048", "P-0-0440", "P-0-0136", "P-0-0115")     # P-0-0115: a binary signal
SCOPE_WAVES = {"S-0-0040": (2000.0, 0.5), "S-0-0036": (2000.0, 0.5), "S-0-0051": (100.0, 0.5), "S-0-0047": (100.0, 0.5),
               "S-0-0084": (25.0, 2.0), "S-0-0080": (25.0, 2.0), "S-0-0189": (3.0, 1.0), "S-0-0347": (1.5, 2.0)}

MEMORY_MOTOR = "MS2S02-A0BYN-IMHG0-NNDNN-NN"           # the X3's motor (S-0-0141 = S-0-1300.20.4, 2026-11-08)
OTHER_MOTOR = "MS2N05-D0BQN-CMVH0-NNNNN-NN"            # made up: a replaced motor

# parameters the XCS2 answers with Data Layer result 0x90031001 (read on the X3, 2026-11-07)
UNKNOWN_RESULT = {"S-0-1702.0.3", "S-0-1702.0.4", "S-0-1702.0.5", "S-0-1732.0.1"}


class FakeAxis:

    def __init__(self, props, state, mode, diag, error=None, phase=0.0, motor="memory"):
        self.props, self.state, self.mode, self.diag, self.error, self.phase = props, state, mode, diag, error, phase
        self.motor = motor         # "memory" (Rexroth motor with encoder memory), "none" (third-party), "changed"
        self.params = {}           # idn -> dict as DRIVE Connect answers
        self.command_until = {}    # idn -> time the running command finishes
        names = d.catalog()["names"]
        ids = {i for f in d.catalog()["folders"] for c in f["children"] for i in c["idns"]} | set(names)
        for idn in ids:
            name = names.get(idn, idn)
            cmd = bool(COMMAND_NAME.search(name))          # "Class 1 diagnostics: C0500 Reset command"
            self.params[idn] = {"dataState": 0, "name": name, "unit": "--", "maxListLength": 0, "min": "--",
                                "max": "--", "attribute": ATTR_CMD if cmd else ATTR_RW,
                                "data": binary(0) if cmd else "0"}
        self.set(d.DIAG_TEXT, "", ATTR_TEXT_RO, max_len=64)
        self.set(d.AXIS_STATUS, "", ATTR_BIN_RO)
        self.set(d.STM_STATUS, "", ATTR_BIN_RO)
        self.set(d.CLEAR_ERROR, binary(0), ATTR_CMD)
        for c in ("S-0-0262.0.0", "S-0-0264.0.0", "S-0-0447.0.0"):     # load defaults, save to memory, set absolute
            self.set(c, binary(0), ATTR_CMD)
        for c in d.MODE_COMMANDS.values():
            self.set(c, binary(0), ATTR_CMD)
        self.set("P-0-0001.0.0", "4000", ATTR_PM_ONLY, unit="Hz", lo="4000", hi="16000")
        self.set("S-0-0051.0.0", "0.0000", ATTR_SIGNED4_RO, unit="\u00b0 ")
        self.set("S-0-0040.0.0", "0.0000", ATTR_SIGNED4_RO, unit="rpm")
        self.set("S-0-0084.0.0", "0.0", ATTR_SIGNED4_1_RO, unit="%")
        self.set("S-0-0380.0.0", "560.0", ATTR_SIGNED4_1_RO, unit="V")
        self.set("S-0-0383.0.0", "38.5", ATTR_SIGNED4_1_RO, unit="°C")
        self.set("S-0-0384.0.0", "41.0", ATTR_SIGNED4_1_RO, unit="°C")
        self.set("S-0-0091.0.0", "3000.0000", 0x04220000, unit="rpm", lo="0", hi="6000")
        # GUESSED values (never read from a device) for the Limits and Master communication pages
        for idn, (data, attr, unit, name) in GUESSED.items():
            self.set(idn, data, attr, unit=unit)
            if name:
                self.params[idn]["name"] = name
        # the values the XCS2 on the X3 really has (scaling, limits, type plate, motor, ...)
        for idn, p in DEVICE_PARAMS.items():
            self.params[idn] = dict(p, dataState=0)
        # lists as the XCS2 answered them (X3, 2026-11-07; shortened)
        self.set("P-0-0013.0.0", "S-0-0015 S-0-0016 S-0-0024 S-0-0032 S-0-0100 S-0-0101 S-0-0106 S-0-0107 S-0-0109 "
                 "S-0-0111 S-0-0113 S-0-0141 S-0-0159 S-0-0277", 0x70560001)
        # the backup list holds every changed parameter, as on the XCS2 (X3 2026-11-08: 98 of 98 in S-0-0192)
        backup = sorted(set(sorted(self.params)[:120]) | {d.normalize_idn(i) for i in self.params["P-0-0013.0.0"]["data"].split()})
        self.set("S-0-0192.0.0", " ".join(i.replace(".0.0", "") for i in backup), 0x70560001)
        # the drive oscilloscope: attributes and defaults as read on the X3 (2026-11-07, 2026-11-08)
        for idn, data, attr, unit, lo, hi in (
                ("P-0-0020.0.0", binary(0), 0x00010001, "--", "--", "--"),
                ("P-0-0028.0.0", binary(0), 0x00010001, "--", "--", "--"),
                ("P-0-0029.0.0", binary(0), 0x70010001, "--", "--", "--"),
                ("P-0-0030.0.0", "3", 0x00110001, "--", "1", "4"),
                ("P-0-0031.0.0", "1000", 0x00120001, "\u00b5s", "125", "8000000"),
                ("P-0-0032.0.0", "4096", 0x00110001, "--", "1", "8192"),
                ("P-0-0033.0.0", "0", 0x00110001, "--", "0", "8192"),
                ("P-0-0035.0.0", "0", 0x70110001, "--", "--", "--"),
                ("P-0-0035.0.1", "0 0", 0x70160001, "--", "--", "--"),
                ("P-0-0036.0.0", binary(0), 0x00010001, "--", "--", "--"),
                ("P-0-0037.0.0", binary(0), 0x70010001, "--", "--", "--"),
                ("P-0-0027.0.0", "0", 0x00220001, "--", "--", "--"),
                ("P-0-0025.0.0", "0x00000000", 0x00320001, "--", "--", "--"),   # trigger mask (hex, as a guess)
                ("P-0-0136.0.0", binary(0), 0x00010001, "--", "--", "--"),
                ("P-0-0150.0.0", "0", 0x70110001, "--", "--", "--")):
            self.set(idn, data, attr, unit=unit, lo=lo, hi=hi)
        for idn in SCOPE_SIGNAL_SEL + ("P-0-0026.0.0",):
            self.set(idn, "S-0-0000", 0x00520001)
        for idn in SCOPE_DATA:
            self.set(idn, "", 0x70360001)
        self.set("P-0-0149.0.0", " ".join(SCOPE_SIGNALS), 0x70560001)
        # motor detection: as read on the XCS2 with an MS2S02 (X3, 2026-11-08); "none" = a third-party motor, "changed"
        # = another Rexroth motor in the encoder memory than the one the parameters are for (F2008 on the way into OM)
        configured = self.params.get("S-0-0141.0.0", {}).get("data") or MEMORY_MOTOR
        self.set("S-0-0141.0.0", configured, 0x00440001, max_len=80)
        self.set("P-0-4014.0.0", binary(0b0001_0100_0000_0110 if motor != "none" else 0b0001_0000_0000_0110), 0x60010001)
        self.set("P-0-3100.0.0", "0x0701" if motor != "none" else "0x0000", 0x40310001)
        self.set("S-0-1300.20.4", {"memory": configured, "changed": OTHER_MOTOR}.get(motor, ""), 0x70440001, max_len=56)
        # motor encoder (as read on the XCS2, 2026-11-08): encoder 1 on XG20 (P-0-0077 = 10), ctrlX SENSE (112) there,
        # encoder scan (65535) on XG21; all writable in CM/PM only
        self.set("P-0-0077.0.0", "10", ATTR_PM_ONLY | 1)
        self.set("S-0-0602.10.1", "112" if motor != "none" else "65535", ATTR_PM_ONLY | 1)
        self.set("S-0-0602.2.1", "65535", ATTR_PM_ONLY | 1)
        self.set("P-0-0556.0.0", "0b0000.0000.0000.0000.0010.0000.0000.0001", 0x40020001)
        self.set("P-0-4090.0.0", "0x0000", 0x00310001)
        # setup mode (easy startup), positioning in setup mode, autotune: made up from the reference book (never read)
        self.set("P-0-4085.0.0", binary(0), ATTR_CMD)
        self.set("P-0-0162.0.0", binary(0), ATTR_CMD)
        self.set("P-0-0120.0.0", binary(0x1000), 0x00010000)            # bit 12 set, as on the XCS2 at .22
        self.set("P-0-1450.0.0", "0.0000", 0x04220000, unit="deg")
        self.set("P-0-1451.0.0", "10.0000", 0x04220000, unit="rpm")
        self.set("P-0-1452.0.0", "100.000", 0x03220000, unit="rad/s^2")
        self.set("P-0-1453.0.0", "100.000", 0x03220000, unit="rad/s^2")
        self.set("P-0-1456.0.0", "0.000", 0x03220000, unit="rad/s^3")
        self.set("P-0-1454.0.0", binary(0), 0x00010000)
        self.set("P-0-1455.0.0", binary(0), ATTR_BIN_RO)
        self.set("P-0-0165.0.0", "0b0000.0000.0000.0000.0000.0010.1111.1011", 0x00020000)   # 0x2FB as on .22
        self.set("P-0-0163.0.0", "1.0", 0x01120000)
        self.set("P-0-0164.0.0", "0", 0x00110000, lo="0", hi="4")
        self.set("P-0-0166.0.0", "0.0000", 0x04220000, unit="deg")
        self.set("P-0-0167.0.0", "0.0000", 0x04220000, unit="deg")
        self.set("P-0-0169.0.0", "0.0000", 0x04220000, unit="deg")
        self.set("P-0-0170.0.0", "0.000", 0x03220000, unit="rad/s^2")
        self.set("P-0-0171.0.0", "0.0000", 0x04220000, unit="rpm")
        self.set("P-0-0168.0.0", "0.000", 0x73220000, unit="rad/s^2")
        self.set("P-0-0181.0.0", "0 0 0 0 0", 0x00540000, unit="Hz")
        self.set("P-0-0182.0.0", "0 0 0 0 0", 0x00540000, unit="Hz")
        if "S-0-0348.0.0" not in self.params or self.params["S-0-0348.0.0"].get("attribute") == ATTR_RW:
            self.set("S-0-0348.0.0", "0.0", 0x01220000, unit="%")
        # STO as read on the XCS2 (X3 2026-11-08: P-0-0106 0b0111, P-0-0101 does not answer); E-Stop and brake check
        # made up from the reference book
        self.set("P-0-0106.0.0", binary(0b0111), 0x70010001)
        self.set("P-0-0008.0.0", binary(0b001), 0x40010000)
        self.set("P-0-0223.0.0", binary(1), ATTR_BIN_RO)
        self.set("S-0-0429.0.0", "1000.000", 0x03220000, unit="rad/s^2")
        self.set("P-0-0539.0.0", binary(0b1111), ATTR_BIN_RO)
        self.set("P-0-0549.0.0", "1000000", 0x70120000, unit="s")
        self.set("P-0-0550.0.0", "28800", 0x00120000, unit="s")
        self.set("P-0-0554.0.0", "4.20", 0x72220000, unit="Nm")
        self.set("P-0-0546.0.0", "0.35", 0x72220000, unit="Nm")
        self.set("P-0-0526.0.0", "0.0021", 0x74220000, unit="deg")
        self.set("P-0-0547.0.0", "2.50", 0x02220000, unit="Nm")
        self.set("P-0-0553.0.0", "1.3", 0x01120000)
        self.set("P-0-0548.0.0", "1.0000", 0x04220000, unit="deg")
        self.set("P-0-0541.0.0", binary(0), ATTR_CMD)
        self.set("S-0-1350.0.0", binary(0), ATTR_CMD)
        self.set("P-0-1567.0.0", binary(0), ATTR_CMD)          # load parameters (DRIVE Connect's import runs it)
        self.set("S-0-1302.0.3", "default", ATTR_TEXT, max_len=40)   # axis name; the XCS2s at .22 read "default"
        self.set("P-0-0190.0.0", "1112035.4", ATTR_SIGNED4_1_RO, unit="s")
        if "S-0-0030.0.0" not in DEVICE_PARAMS:
            self.set("S-0-0030.0.0", "FWA-XD1-AXS-V-0610N-NN-00", ATTR_TEXT_RO)
        self.offline_until = 0.0       # restarting (C6400): every read fails until then
        self.setup = False             # P-0-0115 bit 11
        self.cmd_fail = set()          # commands that ended with an error (dataState error bit)
        self.pos = 0.0                 # position in setup mode (deg)
        self.vel = 0.0
        self.jog = 0                   # +1 / -1 while jogging
        self.target = None             # position a step moves to
        self.last_t = time.monotonic()
        self.tune_runs = 0
        self.defaults_loaded = []  # kinds of C07 run, for tests
        self.scope_started = None      # monotonic time of the start, while recording
        self.scope_start_wall = None
        self.scope_trig = None         # (monotonic, wall clock) of the trigger
        self.manual_prev = 0
        self.refresh()

    def set(self, idn, data, attribute, unit="--", lo="--", hi="--", max_len=0):
        p = self.params.setdefault(idn, {"dataState": 0, "name": d.catalog()["names"].get(idn, idn)})
        p.update(data=data, attribute=attribute, unit=unit, min=lo, max=hi, maxListLength=max_len)

    def refresh(self):
        """Status parameters and moving actual values from the simulated state."""
        word = STATE_WORD[self.state] | (1 << 13 if self.error else 0) | (1 << 11 if getattr(self, "setup", False) and self.state == "AF" else 0)   # X3: bit 11 only with enable
        self.params[d.AXIS_STATUS]["data"] = binary(word)
        self.params["S-0-0135.0.0"]["data"] = binary(word & 0xE000)
        self.params[d.STM_STATUS]["data"] = str(MODE_VALUE[self.mode])
        self.params[d.DIAG_TEXT]["data"] = (self.error or self.diag) + " "      # the drive pads it
        if getattr(self, "setup", False):
            self.move()
        elif self.state == "AF":
            t = time.time() + self.phase
            self.params["S-0-0051.0.0"]["data"] = f"{100 * math.sin(t / 3):.4f}"
            self.params["S-0-0040.0.0"]["data"] = f"{2000 * math.cos(t / 3):.4f}"
            self.params["S-0-0084.0.0"]["data"] = f"{25 * math.sin(t):.1f}"
            v = 2000 * math.cos(t / 3)
            for idn, text in (("P-0-0048.0.0", f"{v:.4f}"), ("S-0-0535.0.0", f"{v - 1.5 * math.sin(t):.4f}"),
                              ("S-0-0347.0.0", f"{1.5 * math.sin(t):.4f}"), ("S-0-0189.0.0", f"{3 * math.sin(t / 2):.4f}"),
                              ("P-0-0434.0.0", f"{100 * math.sin(t / 3):.4f}"), ("S-0-0386.0.0", f"{100 * math.sin(t / 3) - 0.02:.4f}")):
                if idn in self.params:
                    self.params[idn]["data"] = text
        now = time.monotonic()
        if self.scope_started is not None:
            sig = self.params["P-0-0026.0.0"]["data"]
            if self.scope_trig is None and sig != "P-0-0136" and now - self.scope_started > 0.8:
                self.scope_trigger()                    # a signal trigger: "the signal crosses the level" after 0.8 s
            if self.scope_trig is not None:
                dt = int(self.params["P-0-0031.0.0"]["data"]) / 1e6
                if now - self.scope_trig[0] >= int(self.params["P-0-0033.0.0"]["data"]) * dt:
                    self.scope_record()
        for idn, until in list(self.command_until.items()):
            p = self.params[idn]
            if d.parse_int(p["data"]) == 0:
                p["dataState"] = 0
                del self.command_until[idn]
                self.cmd_fail.discard(idn)
            elif idn in self.cmd_fail:
                p["dataState"] = 0b1011
            else:
                p["dataState"] = 0b0111 if now < until else 0b0011

    def move(self):
        """Setup mode: the position follows the jog / step at P-0-1451 (taken as deg/s)."""
        now = time.monotonic()
        dt, self.last_t = now - self.last_t, now
        v = abs(float(self.params["P-0-1451.0.0"]["data"] or 0))
        self.vel = 0.0
        if self.state == "AF":
            if self.jog:
                self.vel = self.jog * v
            elif self.target is not None:
                rest = self.target - self.pos
                self.vel = math.copysign(min(v, abs(rest) / dt if dt else v), rest) if rest else 0.0
                if abs(rest) < 1e-6:
                    self.target = None
        self.pos += self.vel * dt
        self.params["S-0-0051.0.0"]["data"] = f"{self.pos:.4f}"
        self.params["S-0-0040.0.0"]["data"] = f"{self.vel:.4f}"
        if "S-0-0386.0.0" in self.params:
            self.params["S-0-0386.0.0"]["data"] = f"{self.pos:.4f}"

    def setup_written(self, idn):
        """P-0-0120 (drive enable in setup mode) and P-0-1454 (jog / step)."""
        if idn == "P-0-0120.0.0" and self.setup:
            v = d.parse_int(self.params[idn]["data"]) or 0
            if v & 0xC000 == 0xC000 and self.state in ("bb", "Ab") and not self.error:
                self.move()
                self.state = "AF"
                self.diag = "A0161 Drive-controlled positioning"
            elif v & 0xC000 != 0xC000 and self.state == "AF":
                self.move()
                self.jog, self.target = 0, None
                self.state = "Ab"
                self.diag = "A0012 Control and power sections ready for operation"
        if idn == "P-0-1454.0.0":
            v = d.parse_int(self.params[idn]["data"]) or 0
            old = d.parse_int(self.params["P-0-1455.0.0"]["data"]) or 0
            self.params["P-0-1455.0.0"]["data"] = binary(v & 1)
            if not (self.setup and self.state == "AF"):
                return
            self.move()
            bits = v & 0b1_0000_0110
            self.jog = {0b010: 1, 0b100: -1}.get(bits, 0)
            if bits == 0b110:
                self.target = None
            if bits == 0 and (v & 1) != (old & 1):           # positioning, block taken by the toggle
                value = float(self.params["P-0-1450.0.0"]["data"] or 0)
                self.target = (self.pos + value) if v & 0b1000 else value

    def written(self, idn):
        """Effects of plain writes: P-0-0028 bit 0 starts / stops the oscilloscope, P-0-0136 is the manual trigger."""
        if idn in ("P-0-0120.0.0", "P-0-1454.0.0"):
            self.setup_written(idn)
            return
        if idn == "P-0-0026.0.0":                 # the trigger signal sets P-0-0027's format (reference book)
            sig = d.normalize_idn(self.params[idn]["data"]) if self.params[idn]["data"] not in ("S-0-0000", "P-0-0136") else None
            shown = str((self.params.get(sig) or {}).get("data", "")) if sig else ""
            lvl = self.params["P-0-0027.0.0"]
            lvl["data"] = d.format_like(shown, 0) if shown.lower().startswith(("0b", "0x")) else "0"
            lvl["unit"] = (self.params.get(sig) or {}).get("unit", "--") if sig else "--"
            lvl["attribute"] = ((self.params.get(sig) or {}).get("attribute") or 0x00220001) & ~0x70000000 if sig else 0x00220001
            return
        if idn == "P-0-0136.0.0":
            on = d.parse_int(self.params[idn]["data"]) & 1
            rising = on and not self.manual_prev
            self.manual_prev = on
            if (rising and self.scope_started is not None and self.scope_trig is None
                    and self.params["P-0-0026.0.0"]["data"] == "P-0-0136"):
                level = float(d.parse_int(self.params["P-0-0027.0.0"]["data"]) or 0)
                if level < 1 and int(self.params["P-0-0030.0.0"]["data"]) & 1:       # from <= level to > level
                    self.scope_trigger()
            return
        if idn != "P-0-0028.0.0":
            return
        start = bool(d.parse_int(self.params[idn]["data"]) & 1)
        status = self.params["P-0-0029.0.0"]
        if not start:
            self.scope_started = None
            self.scope_trig = None
            status["data"] = binary(d.parse_int(status["data"]) & ~0b11)
            return
        if self.params["P-0-0026.0.0"]["data"] in ("S-0-0000", ""):
            status["data"] = binary(1 << 7)             # trigger error: no trigger signal
            return
        self.scope_started = time.monotonic()
        self.scope_start_wall = time.time()
        self.scope_trig = None
        status["data"] = binary(0b11)                   # recording, trigger started
        self.params["P-0-0150.0.0"]["data"] = "0"

    def scope_trigger(self):
        self.scope_trig = (time.monotonic(), time.time())
        s = int(self.scope_trig[1])
        self.params["P-0-0035.0.1"]["data"] = f"{int(round((self.scope_trig[1] - s) * 1e9))} {s}"     # ns, Unix s
        self.params["P-0-0029.0.0"]["data"] = binary(0b1101)       # recording, internal trigger, trigger done

    def scope_record(self):
        """The values after the trigger are recorded: fill the lists as DRIVE Connect gives them on the XCS2 (scaled
        text with the signal's decimals). The signals are functions of the wall clock, the same on every axis, so a
        multi-axis recording can be checked for alignment."""
        n = int(self.params["P-0-0032.0.0"]["data"])
        dt = int(self.params["P-0-0031.0.0"]["data"]) / 1e6
        after = min(n, int(self.params["P-0-0033.0.0"]["data"]))
        t_trig = self.scope_trig[1]
        before = min(n - after, int((t_trig - self.scope_start_wall) / dt))     # the memory holds what came before
        valid = before + after
        self.scope_started = None
        self.scope_trig = None
        for sel, data in zip(SCOPE_SIGNAL_SEL, SCOPE_DATA):
            sig = self.params[sel]["data"]
            if sig in ("S-0-0000", ""):
                self.params[data]["data"] = ""
                continue
            src = self.params.get(d.normalize_idn(sig), {})
            dec = d.decode_attribute(src.get("attribute")).get("decimals", 0)
            amp, freq = SCOPE_WAVES.get(sig, (100.0, 1.0))
            vals = []
            for i in range(valid):
                t = (t_trig + (i - before) * dt) % 3600          # value `before` is the trigger
                v = amp * math.sin(2 * math.pi * freq * t) + 0.03 * amp * math.sin(2 * math.pi * 37 * t)
                vals.append(f"{v:.{dec}f}")
            self.params[data]["data"] = " ".join(vals)
            self.params[data]["unit"] = src.get("unit", "--")
        self.params["P-0-0150.0.0"]["data"] = str(valid)
        self.params["P-0-0029.0.0"]["data"] = binary(0b11100)      # trigger seen, delay done: values readable

    def command(self, idn):
        """A command parameter was set to 3: finish it after a moment, with its effect."""
        self.command_until[idn] = time.monotonic() + 0.3
        if idn == "P-0-4085.0.0":                 # C4700 setup mode: no error, ready; PM -> OM by itself
            if self.error or self.state == "--" or d.parse_int(self.params["P-0-1567.0.0"]["data"]):
                self.cmd_fail.add(idn)
                return
            self.setup = True
            self.move()
            self.pos = float(self.params["S-0-0051.0.0"]["data"] or 0)
            self.mode = "OM"
            if self.state == "AF":                   # the master's drive enable no longer counts
                self.state = "Ab"
            self.diag = "A0012 Control and power sections ready for operation"
            return
        if idn == "P-0-0541.0.0":                 # C2100 brake check: needs drive enable
            if self.state != "AF":
                self.cmd_fail.add(idn)
                return
            self.command_until[idn] = time.monotonic() + 1.0
            self.params["P-0-0539.0.0"]["data"] = binary(0b1111)
            self.params["P-0-0549.0.0"]["data"] = str(int(float(self.params["P-0-0190.0.0"]["data"])))
            return
        if idn == "S-0-1350.0.0":                 # C6400 reboot: handled by the bus (all axes of the drive)
            self.reboot = True
            return
        if idn == "P-0-0162.0.0":                 # C1800 autotune: setup mode and drive enable needed
            if not self.setup or self.state != "AF":
                self.cmd_fail.add(idn)
                # shown only while the command is in error; made-up number, real C18xx texts not read yet
                self.diag_saved, self.diag = self.diag, "C1899 (simulated) Autotune start conditions not met"
                return
            self.command_until[idn] = time.monotonic() + 1.5
            self.tune_runs += 1
            ctrl = d.parse_int(self.params["P-0-0165.0.0"]["data"]) or 0
            if ctrl & 2:
                self.params["S-0-0100.0.0"]["data"] = f"{float(self.params['S-0-0100.0.0']['data']) * 1.25:.4f}"
                self.params["S-0-0101.0.0"]["data"] = "4.5"
            if ctrl & 4:
                self.params["S-0-0104.0.0"]["data"] = "3.10"
            if ctrl & 8:
                self.params["P-0-0182.0.0"]["data"] = "412 0 0 0 0"
                self.params["P-0-0181.0.0"]["data"] = "355 0 0 0 0"
            if ctrl & 32:
                self.params["P-0-4010.0.0"]["data"] = "0.000310"
            if ctrl & 128:
                self.params["P-0-0168.0.0"]["data"] = "812.500"
            return
        if idn == d.CLEAR_ERROR and self.error:
            if self.error.startswith("F2008") and not d.parse_int(self.params["P-0-0556.0.0"]["data"]) & 0b1000:
                self.load_motor_values()             # clearing F2008 runs C0700 unless P-0-0556 bit 3
            self.error = None
            self.state = "Ab" if self.state == "--" else self.state
        if idn == d.LOAD_DEFAULTS:
            cfg = d.parse_int(self.params[d.DEFAULTS_CONFIG]["data"])
            if cfg == 0:
                self.load_motor_values()
                self.defaults_loaded.append("motor")
            elif cfg & 0xF == 1:
                self.params["P-0-0013.0.0"]["data"] = ""      # factory settings: nothing differs from its default
                self.defaults_loaded.append("factory")
        for mode, c in d.MODE_COMMANDS.items():
            if idn == c:
                self.mode = mode
                self.diag = {"CM": "C0400 Activate configuration mode", "PM": "A0534 Control section ready for operation",
                             "OM": "A0012 Control and power sections ready for operation"}[mode]
                if mode != "OM" and self.state == "AF":
                    self.state = "Ab"
                mem = self.params["S-0-1300.20.4"]["data"]
                if mode == "OM" and self.motor != "none" and mem.strip() != self.params["S-0-0141.0.0"]["data"].strip():
                    self.error = "F2008 RL The motor type has changed"     # the encoder memory is read entering OM

    def load_motor_values(self):
        """C0700: the motor's controller values from the encoder memory; S-0-1300.20.4 is copied to S-0-0141."""
        if self.motor == "none":
            return
        self.params["S-0-0141.0.0"]["data"] = self.params["S-0-1300.20.4"]["data"]
        changed = self.params["P-0-0013.0.0"]["data"].split()
        loops = {"S-0-0100", "S-0-0101", "S-0-0104", "S-0-0106", "S-0-0107", "P-0-0004", "S-0-0141"}
        self.params["P-0-0013.0.0"]["data"] = " ".join(i for i in changed if i not in loops)


class FakeBus(fakebus.FakeBus):

    def __init__(self, nodes: dict = None):
        super().__init__(NODES if nodes is None else nodes)
        self.drive_lock = threading.RLock()
        def props(sub, serial, ip, hw, ec):
            return {"subdevice": sub, "serial": serial, "mac": "02:60:34:fe:03:ed", "ip": ip, "ifc": "eoe0",
                    "hw": hw, "fw": "AXS-V-0610", "family": "ctrlXDRIVE", "ec-addr": ec}
        self.drives = {
            "XCS-7260109033456": {
                "info": {"driver": "SIP", "interface": "eoe0", "lastSeen": 134384546440126935, "lastSeenDeltaMs": 2800},
                "axes": {"subdevice-0": FakeAxis(props("0", "XCS-7260109033456", "172.31.254.1", "XCS2-W0007", "1008"),
                                                 "AF", "OM", "A0101 Velocity control")}},
            "XMD-7260207098639": {
                "info": {"driver": "SIP", "interface": "eoe0", "lastSeen": 134384546440126935, "lastSeenDeltaMs": 2800},
                "axes": {"subdevice-0": FakeAxis(props("0", "XMD-7260207098639", "172.31.254.2", "XMD2-W0016", "1009"),
                                                 "bb", "PM", "A0534 Control section ready for operation", motor="none"),
                         "subdevice-1": FakeAxis(props("1", "XMD-7260207098639", "172.31.254.2", "XMD2-W0016", "1009"),
                                                 "Ab", "OM", "A0012 Control and power sections ready for operation",
                                                 error="F2028 Excessive deviation", phase=1.0, motor="changed")}},
        }
        # SafeMotion on the XMD's first axis (made up from the reference book): the XCS has STO only, like the X3's XCS2
        smo = self.drives["XMD-7260207098639"]["axes"]["subdevice-0"]
        for idn, data, attr in (("P-0-3231.0.0", "0x02000001", 0x70320001),            # NO, no safety error
                                ("P-0-3237.0.0", binary(0b1000_0000_1000_0001), 0x70010001),
                                ("P-0-3200.0.0", "FWS-SMO-14V04", 0x70440001),
                                ("P-0-3200.0.5", "0x00012A04", 0x70320001), ("P-0-3200.0.6", "0x0001B1C2", 0x70320001),
                                ("P-0-3203.0.1", "0x11200002", 0x70320001), ("P-0-3203.0.2", "0x11200001", 0x70320001),
                                ("P-0-3235.0.1", "4711", 0x70120001), ("P-0-3235.0.2", "4711", 0x70120001),
                                ("P-0-3234.0.1", "0x5E1A9C03", 0x70320001), ("P-0-3234.0.2", "720000", 0x70120001),
                                ("P-0-3234.0.4", "0x0B77D210", 0x70320001), ("P-0-3234.0.5", "720000", 0x70120001),
                                ("P-0-3230.0.0", "3", 0x70110001), ("P-0-3201.0.0", "0", 0x70110001),
                                ("P-0-3322.0.0", binary(0b11), 0x70010001), ("P-0-3323.0.0", binary(0b1), 0x70010001)):
            smo.set(idn, data, attr, unit="s" if idn in ("P-0-3234.0.2", "P-0-3234.0.5") else "--")
        for drv in self.drives.values():          # the others have no SafeMotion: no P-0-32xx..34xx (as the XCS2 at .22)
            for ax in drv["axes"].values():
                if ax is not smo:
                    for idn in [i for i in ax.params if i[:6] in ("P-0-32", "P-0-33", "P-0-34")]:
                        del ax.params[idn]
        self.reads = 0               # Data Layer reads of drive nodes, for tests
        self.par_dir = None          # DRIVE Connect's file folder (set by main / the tests)
        self.tasks = {}              # export/import node -> [task]
        self.task_seq = 0
        self.task_s = 1.0            # how long a simulated export/import takes
        self.reboot_s = 3.0          # how long a C6400 restart takes
        # a load refuses these as the XCS2 at .22 did (C6704, 7005/700A: the EtherCAT master owns them, 2026-11-08)
        # (P-0-0004 stands in for a cyclic one: the fake's Backup list holds no S-0-0015/0016/1050.x)
        self.import_refuse = {"S-0-1002.0.0": "7005 (protected by phase)", "P-0-0004.0.0": "700A (cyclic configured data)"}

    # --- devices/drives --------------------------------------------------------------------------------

    def _split(self, address):
        parts = address.strip("/").split("/")
        if parts[:2] != ["devices", "drives"]:
            return None
        return parts[2:]

    def _missing(self, what, address):
        raise BusError(f"{what} {address}: DL_INVALID_ADDRESS", "DL_INVALID_ADDRESS")

    def _axis(self, what, address, drive, sub):
        try:
            return self.drives[drive]["axes"][sub]
        except KeyError:
            self._missing(what, address)

    def browse(self, address: str) -> list:
        parts = self._split(address)
        if parts is None:
            if address.strip("/") == "devices":
                return sorted(set(super().browse(address)) | {"drives"})
            return super().browse(address)
        self._allowed(f"browse {address}")
        with self.drive_lock:
            if not parts:
                return sorted(self.drives)
            drive = self.drives.get(parts[0]) or self._missing("browse", address)
            if len(parts) == 1:
                return ["export-parameter", "firmware-download", "import-parameter", "subdevices"]
            if len(parts) == 2 and parts[1] == "subdevices":
                return sorted(drive["axes"])
            if len(parts) == 3 and parts[1] == "subdevices":
                self._axis("browse", address, parts[0], parts[2])
                return ["export-parameter", "identify", "import-parameter", "sercos-idns", "statistics"]
            if len(parts) == 4 and parts[3] == "sercos-idns":
                ax = self._axis("browse", address, parts[0], parts[2])
                return sorted(ax.params)
            if len(parts) == 5 and parts[3] == "sercos-idns":
                return ["data", "dataAndAttribute", "dataAsBytes", "dataState", "descAsBytes", "everythingAsBytes"]
        self._missing("browse", address)

    def read(self, address: str):
        parts = self._split(address)
        if parts is None:
            return super().read(address)
        self._allowed(f"read {address}")
        with self.drive_lock:
            self.reads += 1
            if len(parts) == 1 and parts[0] in self.drives:
                return dict(self.drives[parts[0]]["info"])
            if len(parts) == 2 and parts[1] == "firmware-download" and parts[0] in self.drives:
                return {"Tasks": [self._task_state(t) for t in self.tasks.get(address.strip("/"), [])]}
            if len(parts) == 4 and parts[3] in ("export-parameter", "import-parameter"):
                self._axis("read", address, parts[0], parts[2])
                return {"Tasks": [self._task_state(t) for t in self.tasks.get(address.strip("/"), [])]}
            if len(parts) == 3 and parts[1] == "subdevices":
                ax = self._axis("read", address, parts[0], parts[2])
                return {"driver": "SIP", "driverProperties": [{"key": k, "value": v} for k, v in ax.props.items()],
                        "lastSeen": 134384546804570641}
            if len(parts) in (5, 6) and parts[1] == "subdevices" and parts[3] == "sercos-idns":
                ax = self._axis("read", address, parts[0], parts[2])
                if time.monotonic() < ax.offline_until:
                    raise BusError(f"read {address}: DL_FAILED (S/IP: no route to host)", "DL_FAILED")
                ax.refresh()
                if parts[4] in UNKNOWN_RESULT:
                    # the XCS2 answers these with a result code ctrlxdatalayer doesn't know; DriveConnectBus turns
                    # it into this BusError (app/dlbus.py)
                    raise BusError(f"read {address}: Data Layer result 0x90031001 (not known to the Python library)",
                                   "DL_RESULT_0x90031001")
                p = ax.params.get(parts[4]) or self._missing("read", address)
                if len(parts) == 5:
                    return dict(p)
                if parts[5] == "data":
                    return [p["data"]]                       # array of string
                if parts[5] == "dataState":
                    return p["dataState"]
        self._missing("read", address)

    # --- export-parameter / import-parameter tasks (shapes as DRIVE Connect 4.6.3 answered, X3 2026-11-07) ---------

    def create(self, address: str, value):
        parts = self._split(address)
        if parts is not None and len(parts) == 2 and parts[1] == "firmware-download":
            return self._firmware_create(address, parts[0], value)
        if parts is None or not (len(parts) == 4 and parts[3] in ("export-parameter", "import-parameter")):
            return super().create(address, value)
        self._allowed(f"create {address}")
        with self.drive_lock:
            ax = self._axis("create", address, parts[0], parts[2])
            value = value or {}
            name = str(value.get("fileName", ""))
            if not name or "/" in name:
                raise BusError(f"create {address}: DL_INVALID_VALUE", "DL_INVALID_VALUE")
            self.task_seq += 1
            export = parts[3] == "export-parameter"
            tid = ("exppar_" if export else "imppar_") + str(self.task_seq)
            task = {"id": tid, "start": time.monotonic(), "export": export, "file": name, "axis": ax,
                    "type": value.get("backupType", "All"), "finished": False, "failed": False}
            if not export and not (self.par_dir and os.path.isfile(os.path.join(self.par_dir, name))):
                task["failed"] = True
            self.tasks.setdefault(address.strip("/"), []).append(task)
            return tid

    def _firmware_create(self, address, drive, value):
        """DRIVE Connect 4.6.3 (X3 .22): createType string = the file name; ctrlX DRIVE must be in CM."""
        self._allowed(f"create {address}")
        with self.drive_lock:
            drv = self.drives.get(drive) or self._missing("create", address)
            name = value if isinstance(value, str) else ""
            if not name.lower().endswith((".fwa", ".ibf")) or not (self.par_dir and os.path.isfile(os.path.join(self.par_dir, name))):
                raise BusError(f"create {address}: DL_INVALID_VALUE", "DL_INVALID_VALUE")
            if any(ax.mode != "CM" for ax in drv["axes"].values()):
                raise BusError(f"create {address}: DL_FAILED (drive not in CM)", "DL_FAILED")
            self.task_seq += 1
            tid = "fwdl_" + str(self.task_seq)
            task = {"id": tid, "start": time.monotonic(), "export": False, "file": name, "axis": None,
                    "type": "firmware", "finished": False, "failed": False, "drive": drive}
            self.tasks.setdefault(address.strip("/"), []).append(task)
            return tid

    def _task_state(self, t):
        if t["failed"]:
            return {"id": t["id"], "state": "failed", "progress": 0, "createdAt": 0, "finishedAt": 0,
                    "result": {"mainDiagnosisCode": 0 if t.get("fail_text") else 0x80060001, "detailedDiagnosisCode": 0,
                               "moreInfo": [{"key": "Error", "value": t.get("fail_text") or "file not found"}]}}
        f = (time.monotonic() - t["start"]) / self.task_s
        if f < 0.1:
            return {"id": t["id"], "state": "pending", "progress": 0, "createdAt": 0, "finishedAt": 0}
        if f < 1:
            n = int(545 * f)
            return {"id": t["id"], "state": "running", "progress": int(100 * f), "progressInfo": f"S-0-0100.0.0: {n}/545",
                    "createdAt": 0, "finishedAt": 0}
        if not t["finished"]:
            t["finished"] = True
            if not t["export"] and t.get("type") != "firmware":
                fail = self._import_result(t)
                if fail:
                    t["failed"], t["fail_text"] = True, fail
                    return self._task_state(t)
            if t.get("type") == "firmware":             # active after the restart
                version = re.sub(r"\.(fwa|ibf)$", "", t["file"], flags=re.IGNORECASE)
                for ax in self.drives[t["drive"]]["axes"].values():
                    ax.pending_fw = version
            if t["export"] and self.par_dir:
                ax = t["axis"]
                keep = set(ax.params) if t["type"] == "All" else \
                    {d.normalize_idn(i) for i in ax.params["S-0-0192.0.0"]["data"].split()}
                os.makedirs(self.par_dir, exist_ok=True)
                parfile.write_fake(os.path.join(self.par_dir, t["file"]),
                                   {i: p for i, p in ax.params.items() if i in keep}, t["type"])
        return {"id": t["id"], "state": "done", "progress": 100, "createdAt": 0, "finishedAt": 0,
                "result": {"mainDiagnosisCode": 0, "detailedDiagnosisCode": 0,
                           "moreInfo": [{"key": "Duration", "value": f"{self.task_s:.2f}s"}]}}

    def _import_result(self, t):
        """What DRIVE Connect 4.6.3 answered on the X3 (2026-11-08): the axis goes to CM and stays there; an empty unit
        line stops the transfer ("93: Parameter file error"); bus-owned parameters give C6704 with a list."""
        ax = t["axis"]
        with open(os.path.join(self.par_dir, t["file"]), encoding="utf-8") as f:
            text = f.read()
        if d.parse_int(ax.params["P-0-1567.0.0"]["data"]):        # the last load is still in error (X3 2026-11-08)
            return (f"error sending /tmp/import_subdev_{t['id']}.par to 172.31.254.1 after {len(text.encode())} bytes: "
                    "sending block 131: code=0, error: 94: Parameter device error")
        if ax.mode == "OM":                                        # the drive takes a file in PM/CM only (X3 2026-11-08)
            return (f"error sending /tmp/import_subdev_{t['id']}.par to 172.31.254.1 after {len(text.encode())} bytes: "
                    "sending block 131: code=0, error: 94: Parameter device error")
        if parfile.empty_units(text):
            return (f"error sending /tmp/import_subdev_{t['id']}.par to 172.31.254.2 after 52224 bytes: sending block "
                    "102: code=0, error: 93: Parameter file error")
        idns = {r.split("\n")[0] for r in text.split("\n|\n")[1:]}
        bad = [f"0:{i}: ERROR {e}" for i, e in self.import_refuse.items() if i in idns]
        if bad:
            ax.diag = "C6704 Writing parameters incomplete"
            ax.params["P-0-1567.0.0"]["data"] = binary(d.CMD_START)    # DRIVE Connect leaves it set, in error
            ax.command_until["P-0-1567.0.0"] = time.monotonic()
            ax.cmd_fail.add("P-0-1567.0.0")
            return (f"Duration: 1.0s, error: command P-0-1567.0.0 failed for {{SIP 0x7f50cc5c80}}, state: 15 diagnostic: "
                    f"C6704 Writing parameters incomplete , {', '.join(bad)}, error: 012194 Axis 1,  Command finished "
                    "with error: C6704 Writing parameters incomplete")
        return ""

    def _reboot(self, drive):
        """C6400: the drive is gone for a moment and comes back in OM, with a downloaded firmware active."""
        for ax in self.drives[drive]["axes"].values():
            ax.reboot = False
            ax.offline_until = time.monotonic() + self.reboot_s
            ax.params["S-0-1350.0.0"]["data"] = binary(0)
            ax.command_until.pop("S-0-1350.0.0", None)
            ax.mode, ax.diag = "OM", "A0012 Control and power sections ready for operation"
            if getattr(ax, "pending_fw", None):
                ax.params["S-0-0030.0.0"]["data"] = ax.pending_fw
                m = re.search(r"A[XM]S-V-\d{4}", ax.pending_fw)
                ax.props["fw"] = m.group(0) if m else ax.pending_fw
                ax.pending_fw = None

    def write(self, address: str, value):
        parts = self._split(address)
        if parts is None:
            return super().write(address, value)
        self._allowed(f"write {address}")
        with self.drive_lock:
            if not (len(parts) == 6 and parts[1] == "subdevices" and parts[3] == "sercos-idns" and parts[5] == "data"):
                raise BusError(f"write {address}: DL_PERMISSION_DENIED", "DL_PERMISSION_DENIED")
            ax = self._axis("write", address, parts[0], parts[2])
            p = ax.params.get(parts[4]) or self._missing("write", address)
            if not (isinstance(value, list) and len(value) == 1 and isinstance(value[0], str)):
                raise BusError(f"write {address}: DL_TYPE_MISMATCH", "DL_TYPE_MISMATCH")   # array of string
            value = value[0]
            attr = d.decode_attribute(p["attribute"])
            if attr["readonly"] or (attr["ro_om"] and ax.mode == "OM") or (attr["ro_pm"] and ax.mode != "OM"):
                code = "0x90037004" if attr["readonly"] else "0x90037005"        # as DRIVE Connect answers (XCS2)
                raise BusError(f"write {address}: Data Layer result {code} (not known to the Python library)", "DL_RESULT_" + code)
            if attr["command"]:
                if d.parse_int(value) is None:
                    raise BusError(f"write {address}: DL_INVALID_VALUE", "DL_INVALID_VALUE")
                p["data"] = binary(d.parse_int(value))
                if d.parse_int(value) == d.CMD_START:
                    ax.command(parts[4])
                    if getattr(ax, "reboot", False):
                        self._reboot(parts[0])
                        return
                elif d.parse_int(value) == d.CMD_CLEAR and parts[4] == "P-0-0162.0.0" and getattr(ax, "diag_saved", None):
                    ax.diag, ax.diag_saved = ax.diag_saved, None
                elif d.parse_int(value) == d.CMD_CLEAR and parts[4] == "P-0-1567.0.0" and ax.diag.startswith("C6704"):
                    ax.diag = "A0012 Control and power sections ready for operation"
                elif d.parse_int(value) == d.CMD_CLEAR and parts[4] == "P-0-4085.0.0" and ax.setup:
                    ax.move()                            # setup mode off: master communication again
                    ax.setup, ax.jog, ax.target = False, 0, None
                    if ax.state == "AF":
                        ax.state = "Ab"
                ax.refresh()
                return
            if attr["format"] in ("unsigned", "signed"):
                try:
                    number = float(value)
                except ValueError:
                    raise BusError(f"write {address}: DL_INVALID_VALUE", "DL_INVALID_VALUE") from None
                lo, hi = d.clean(p["min"]), d.clean(p["max"])
                if (lo and number < float(lo)) or (hi and number > float(hi)):
                    raise BusError(f"write {address}: DL_INVALID_VALUE (outside {p['min']}..{p['max']})",
                                   "DL_INVALID_VALUE")
            if parts[4] in SCOPE_SIGNAL_SEL + ("P-0-0026.0.0",) and value not in SCOPE_SIGNALS:
                raise BusError(f"write {address}: DL_INVALID_VALUE (not in P-0-0149)", "DL_INVALID_VALUE")
            p["data"] = value
            ax.written(parts[4])
