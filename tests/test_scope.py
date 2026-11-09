# SPDX-License-Identifier: MIT

"""Multi-axis oscilloscope (app/scope.py) against the simulated drives:  python3 -m unittest -q"""

import bisect
import os
import tempfile
import time
import unittest

from app import scope
from app.core import Core
from app.fake import FakeBus

XCS = {"drive": "XCS-7260109033456", "sub": "subdevice-0", "label": "XCS"}
XMD1 = {"drive": "XMD-7260207098639", "sub": "subdevice-0", "label": "XMD 1"}
XMD2 = {"drive": "XMD-7260207098639", "sub": "subdevice-1", "label": "XMD 2"}


def at(ch, t_ms):
    """The channel's value at t_ms (linear between its samples)."""
    ts = [ch["t0_ms"] + i * ch["dt_us"] / 1000 for i in range(len(ch["values"]))]
    i = min(max(1, bisect.bisect_left(ts, t_ms)), len(ts) - 1)
    f = (t_ms - ts[i - 1]) / (ts[i] - ts[i - 1])
    return ch["values"][i - 1] + f * (ch["values"][i] - ch["values"][i - 1])


class ParseTest(unittest.TestCase):

    def test_trigger_time(self):
        self.assertAlmostEqual(scope.parse_trigger_time("899965998 1794159179"), 1794159179.899966, places=5)   # X3
        self.assertAlmostEqual(scope.parse_trigger_time("860837.344 1794159190"), 1794159190.860837, places=5)
        self.assertIsNone(scope.parse_trigger_time("0 0"))
        self.assertIsNone(scope.parse_trigger_time(""))

    def test_values(self):
        self.assertEqual(scope.scope_value("10423.9098"), 10423.9098)                 # as DRIVE Connect gives them
        self.assertEqual(scope.scope_value("-12"), -12.0)
        self.assertEqual(scope.scope_value("0xFFFFFFFF", {"format": "signed", "length": "4 bytes", "decimals": 1}), -0.1)
        self.assertIsNone(scope.scope_value("x"))

    def test_validate(self):
        ok = {"axes": [dict(XCS, signals=["S-0-0040"])], "trigger": {"signal": "S-0-0040", "level": "0", "edge": 1}}
        cfg = scope.validate(ok)
        self.assertEqual(cfg["axes"][0]["signals"], ["S-0-0040", "S-0-0000", "S-0-0000", "S-0-0000"])
        # structured IDNs stay whole (as P-0-0149 lists them on the XCS2), plain ones lose ".0.0"
        cfg = scope.validate(dict(ok, axes=[dict(XCS, signals=["S-0-1702.0.17", "S-0-1707.0.1", "S-0-0084.0.0"])],
                                  trigger={"signal": "S-0-1702.0.17", "level": "0"}))
        self.assertEqual(cfg["axes"][0]["signals"][:3], ["S-0-1702.0.17", "S-0-1707.0.1", "S-0-0084"])
        self.assertEqual(cfg["trigger"]["signal"], "S-0-1702.0.17")
        self.assertEqual((cfg["values"], cfg["after"]), (1000, 500))
        for bad in ({}, {"axes": []}, dict(ok, axes=[dict(XCS, signals=[])]),
                    dict(ok, axes=[dict(XCS, signals=["S-0-0040"])] * 2),
                    dict(ok, axes=[dict(XCS, signals=["S-0-0040"] * 5)]),
                    dict(ok, trigger={"signal": "S-0-0000"}), dict(ok, trigger={"signal": "S-0-0040", "level": "x"}),
                    dict(ok, values=9000), dict(ok, values=100, after=100)):
            with self.assertRaises(ValueError, msg=bad):
                scope.validate(bad)


class ScopeJobTest(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.bus = FakeBus()
        self.core = Core(os.path.join(self.tmp.name, "app"), self.bus, log=lambda *a: None)

    def tearDown(self):
        self.core.stop()
        self.tmp.cleanup()

    def finish(self, timeout=15):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            st = self.core.scope.status()
            if st["state"] in ("done", "failed", "stopped"):
                return st
            time.sleep(0.05)
        raise AssertionError("scope job did not finish: %s" % self.core.scope.status())

    def test_lead_triggers_and_the_traces_line_up(self):
        self.core.scope.start({"axes": [dict(XCS, signals=["S-0-0040", "S-0-0051"]), dict(XMD1, signals=["S-0-0040"]),
                                        dict(XMD2, signals=["", "S-0-0040"])],
                               "trigger": {"signal": "S-0-0040", "level": "0", "edge": 1},
                               "dt_us": 1000, "values": 1000, "after": 300})
        st = self.finish()
        self.assertEqual(st["state"], "done", st)
        rec = self.core.scope.status()["recording"]
        self.assertEqual(rec["version"], 2)
        self.assertEqual([(c["axis"], c["signal"]) for c in rec["channels"]],
                         [("XCS", "S-0-0040"), ("XCS", "S-0-0051"), ("XMD 1", "S-0-0040"), ("XMD 2", "S-0-0040")])
        self.assertEqual([c["channel"] for c in rec["channels"]], [1, 2, 1, 2])
        self.assertTrue(all(a["time_from"] == "drive" for a in rec["axes"]))
        self.assertGreater(rec["axes"][1]["offset_ms"], 0)              # the follower triggered after the lead
        self.assertLess(rec["t_from_ms"], 0)                            # the lead's trigger is in the window
        self.assertAlmostEqual(rec["t_to_ms"], 299, delta=1.5)
        lead, f1, f2 = rec["channels"][0], rec["channels"][2], rec["channels"][3]
        for c in rec["channels"]:
            self.assertGreaterEqual(c["t0_ms"], rec["t_from_ms"] - 1e-6)
            self.assertLessEqual(c["t0_ms"] + (len(c["values"]) - 1) * c["dt_us"] / 1000, rec["t_to_ms"] + 1e-6)
        # the same signal (a function of the wall clock in the fake) at the same time on every axis
        for t in (rec["t_from_ms"] + 5, -20.0, 0.0, 100.0, rec["t_to_ms"] - 5):
            self.assertAlmostEqual(at(lead, t), at(f1, t), delta=10, msg=t)
            self.assertAlmostEqual(at(lead, t), at(f2, t), delta=10, msg=t)
        # the drives are cleaned up: recording off, manual trigger low
        for a in (XCS, XMD1, XMD2):
            ps = {p["idn"]: p["value"] for p in self.core.read_params("", a["drive"], a["sub"], ["P-0-0028", "P-0-0136"])}
            self.assertFalse(int(ps["P-0-0028.0.0"][2:].replace(".", ""), 2) & 1)
            self.assertFalse(int(ps["P-0-0136.0.0"][2:].replace(".", ""), 2) & 1)
        self.core.save_recording(dict(rec, name="two drives"))
        self.assertEqual(self.core.recording("two drives")["channels"][3]["axis"], "XMD 2")

    def test_binary_trigger_level_and_mask(self):
        """0.13: P-0-0027 takes the trigger signal's format (binary here), P-0-0025 the mask."""
        self.core.scope.start({"axes": [dict(XCS, signals=["S-0-0040"])],
                               "trigger": {"signal": "P-0-0115", "level": "5", "edge": 1, "mask": "0x0F"},
                               "dt_us": 1000, "values": 100, "after": 50})
        st = self.finish()
        self.assertEqual(st["state"], "done", st)
        ps = {p["idn"]: p["value"] for p in self.core.read_params("", XCS["drive"], XCS["sub"], ["P-0-0027", "P-0-0025"])}
        self.assertEqual(ps["P-0-0027.0.0"], "0b0000.0000.0000.0101")
        self.assertEqual(ps["P-0-0025.0.0"], "0x0000000F")
        with self.assertRaises(ValueError):
            self.core.scope.start({"axes": [dict(XCS, signals=["S-0-0040"])],
                                   "trigger": {"signal": "P-0-0115", "level": "0", "edge": 1, "mask": "lots"}})

    def test_manual_trigger(self):
        self.core.scope.start({"axes": [dict(XMD1, signals=["S-0-0084"]), dict(XCS, signals=["S-0-0084"])],
                               "trigger": {"signal": "manual"}, "dt_us": 2000, "values": 300, "after": 100})
        end = time.monotonic() + 5
        while self.core.scope.status()["state"] != "armed" and time.monotonic() < end:
            time.sleep(0.05)
        time.sleep(0.3)                                                  # nothing triggers by itself
        self.assertEqual(self.core.scope.status()["state"], "armed")
        self.core.scope.trigger()
        st = self.finish()
        self.assertEqual(st["state"], "done", st)
        self.assertEqual(len(self.core.scope.status()["recording"]["channels"]), 2)
        with self.assertRaises(ValueError):
            self.core.scope.trigger()                                   # not waiting any more

    def test_one_recording_at_a_time_and_stop(self):
        cfg = {"axes": [dict(XCS, signals=["S-0-0040"])], "trigger": {"signal": "manual"}, "values": 100, "after": 10}
        self.core.scope.start(cfg)
        with self.assertRaises(ValueError):
            self.core.scope.start(cfg)
        st = self.core.scope.stop()
        self.assertEqual(st["state"], "stopped", st)
        ps = self.core.read_params("", XCS["drive"], XCS["sub"], ["P-0-0028"])
        self.assertFalse(int(ps[0]["value"][2:].replace(".", ""), 2) & 1)

    def test_too_little_before_the_trigger(self):
        manual = self.core.scope._manual                                # EoE: the followers' trigger comes ~0.1 s late
        self.core.scope._manual = lambda bus, a, on: (time.sleep(0.1) if on else None, manual(bus, a, on))
        self.core.scope.start({"axes": [dict(XCS, signals=["S-0-0040"]), dict(XMD1, signals=["S-0-0040"])],
                               "trigger": {"signal": "S-0-0040"}, "dt_us": 1000, "values": 200, "after": 199})
        st = self.finish()
        self.assertEqual(st["state"], "done", st)
        rec = self.core.scope.status()["recording"]
        self.assertGreater(rec["t_from_ms"], 0)
        self.assertIn("record more values before the trigger", rec["warning"])
        self.core.scope.start({"axes": [dict(XCS, signals=["S-0-0040"]), dict(XMD1, signals=["S-0-0040"])],
                               "trigger": {"signal": "S-0-0040"}, "dt_us": 125, "values": 100, "after": 99})
        st = self.finish()                                              # 12 ms recordings, ~50 ms apart
        self.assertEqual(st["state"], "failed")
        self.assertIn("don't overlap", st["error"])


if __name__ == "__main__":
    unittest.main()
