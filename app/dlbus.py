# SPDX-License-Identifier: MIT

"""The Data Layer client for the DRIVE Connect app's nodes.

DRIVE Connect 4.6.3 declares the FlatBuffers type of its nodes as "readOutType" (e.g. devices/drives/<drive> ->
types/drive/DeviceDetails, .../sercos-idns/<idn> -> types/drive/ParameterDetails; read on the X3, 2026-11-06).
The baseline client (app/framework/bus.py, ctrlx-baseline 1.0.0) only looks for "readType", finds none and fails
with "read type : DL_INVALID_ADDRESS". This subclass falls back to readOutType, and caches the references per
address (every FlatBuffers read asks for them, and the parameter reads are many).

It also turns result codes the Python library doesn't know into a BusError: DRIVE Connect answered a power
supply parameter on the XCS2 with 0x90031001 (S-0-1702.0.3/.4/.5 phase currents, S-0-1732.0.1 capacitance; read
on the X3 2026-11-07), and ctrlxdatalayer's Result(...) raised "error in Result._missing_: returned -1878847487
instead of None or a valid member", which aborted the whole page read instead of one parameter. Python 3.12 (the
snap's core24) raises that as TypeError, older Pythons as ValueError ("... is not a valid Result"): both are caught.

Proposed for the baseline (STANDARD.md §11); until then this subclass keeps the framework copy unchanged.
"""

import functools
import re

from app.framework.bus import BusError, DatalayerBus


def unknown_result(e: Exception):
    """BusError for "<n> is not a valid Result" / "Result._missing_: returned <n>"; None for other ValueErrors."""
    text = str(e)
    if "Result" not in text:
        return None
    m = re.search(r"-?\d{6,}", text)
    code = f"0x{int(m.group()) & 0xFFFFFFFF:08X}" if m else "unknown"
    return BusError(f"Data Layer result {code} (not known to the Python library)", f"DL_RESULT_{code}")


def _known_results(method):
    @functools.wraps(method)
    def call(self, *args, **kwargs):
        try:
            return method(self, *args, **kwargs)
        except (ValueError, TypeError) as e:
            err = unknown_result(e)
            if err is None:
                raise
            raise err from e
    return call


class DriveConnectBus(DatalayerBus):

    def __init__(self, system, connection: str):
        super().__init__(system, connection)
        self._refs = {}

    @_known_results
    def read(self, address: str):
        return super().read(address)

    @_known_results
    def write(self, address: str, value):
        return super().write(address, value)

    @_known_results
    def browse(self, address: str) -> list:
        return super().browse(address)

    @_known_results
    def metadata(self, address: str) -> dict:
        m = super().metadata(address)
        refs = m["references"]
        if not refs.get("readType") and refs.get("readOutType"):
            refs["readType"] = refs["readOutType"]
        return m

    def _to_python(self, address, v):
        if v.get_type() != self._VariantType.FLATBUFFERS:
            return super()._to_python(address, v)
        read_type = self._refs.get(address)
        if read_type is None:
            read_type = self.metadata(address)["references"].get("readType", "")
            if len(self._refs) > 20000:
                self._refs.clear()
            self._refs[address] = read_type
        import json
        with self._Variant() as tv:
            tv.set_flatbuffers(bytearray(self._type(read_type)))
            result, js = self.converter.converter_generate_json_complex(v, tv, -1)
            with js:
                self._check(result, f"convert {address}")
                return json.loads(js.get_string())


READ_CLIENTS = 8          # parallel user reads (DRIVE Connect allows 15 per interface; leave room for its own UI
BACKGROUND_CLIENTS = 4    # and DRIVE Engineering)


def attach(dl) -> dict:
    """The app's clients for DRIVE Connect: {"bus", "background_bus", "read_buses", "background_buses"} (Core's
    arguments). In fake mode the fake bus serves them all."""
    if dl.fake:
        return {"bus": dl.bus, "background_bus": dl.bus, "read_buses": [dl.bus], "background_buses": [dl.bus]}

    def new():
        bus = DriveConnectBus(dl.system, dl.connection)
        dl._clients.append(bus)            # closed by DataLayer.close() before the system stops
        return bus
    return {"bus": new(), "background_bus": new(), "read_buses": [new() for _ in range(READ_CLIENTS)],
            "background_buses": [new() for _ in range(BACKGROUND_CLIENTS)]}
