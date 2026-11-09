#!/usr/bin/env python3
# SPDX-License-Identifier: MIT

"""Checks the app's Data Layer nodes (app/provider.py) against the REAL ctrlX Data Layer library with a local broker
(no ctrlX needed). Needs Ubuntu 24.04 (the library needs GLIBCXX_3.4.31):

    ctrlx-baseline/tools/dl_container.sh check <app folder>       (runs tests/framework/dl_check.py first)

or by hand:  apt install ./ctrlx-datalayer-*.deb;  python3 -m venv v;  v/bin/pip install ctrlx-datalayer ctrlx-fbs
             v/bin/python tests/integration/dl_check.py
"""

import json
import os
import sys
import tempfile
import time

import ctrlxdatalayer

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
import app  # noqa: E402
from app.core import Core  # noqa: E402
from app.framework.bus import BusError  # noqa: E402
from app.framework.provider import NodeRegistry  # noqa: E402
from app.provider import register  # noqa: E402

R = app.DL_ROOT
failures = []


def check(cond, text):
    print(("ok   " if cond else "FAIL ") + text, flush=True)
    if not cond:
        failures.append(text)


def main():
    system = ctrlxdatalayer.system.System("")
    system.start(True)                         # with a broker: this is the local Data Layer
    provider = system.factory().create_provider("ipc://")
    check(provider.start() == ctrlxdatalayer.variant.Result.OK, "provider started with a local broker")
    from app.core import Pool
    from app.dlbus import DriveConnectBus
    bus = DriveConnectBus(system, "ipc://")
    readers = [DriveConnectBus(system, "ipc://") for _ in range(8)]
    tmp = tempfile.TemporaryDirectory()
    core = Core(tmp.name, bus, log=print, read_buses=readers)
    registry = NodeRegistry(provider, R, log=print)
    register(registry, core)
    core.start()
    time.sleep(0.5)
    try:
        check(bus.is_connected() and all(r.is_connected() for r in readers), "9 clients connected")
        children = bus.browse(R)
        check(sorted(children) == ["state"], f"browse {R} -> {children}")
        state = json.loads(bus.read(f"{R}/state"))
        check(state.get("connected") is True, f"read state (JSON string) -> {state}")
        # the parallel read pool: 200 reads over 8 clients from 8 threads, results in order
        pool = Pool(readers, "check")
        out = pool.map(lambda b, i: (i, json.loads(b.read(f"{R}/state"))["connected"]), list(range(200)))
        pool.stop()
        check([i for i, _ in out] == list(range(200)) and all(c for _, c in out), "200 parallel reads over 8 clients")
        try:
            bus.write(f"{R}/state", "x")
            check(False, "writing the read-only state is refused")
        except BusError as e:
            check(e.code == "DL_PERMISSION_DENIED", f"writing the read-only state is refused ({e.code})")
        try:
            bus.read(f"{R}/nothing")
            check(False, "reading a missing node fails")
        except BusError as e:
            check(e.code == "DL_INVALID_ADDRESS", f"reading a missing node fails ({e.code})")
    finally:
        registry.clear()
        core.stop()
        for b in [bus] + readers:
            b.close()
        provider.stop()
        provider.close()
        system.stop(True)
        tmp.cleanup()
    print("FAILED: " + "; ".join(failures) if failures else "ALL OK", flush=True)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
