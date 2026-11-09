# SPDX-License-Identifier: MIT

"""Setup mode (easy startup), drive enable, jog with its watchdog, steps and autotune (C1800) with Undo, against the
simulated ctrlX:  python3 -m unittest -q"""

import os
import tempfile
import time
import unittest

from app import drive as d
from app.core import Core
from app.fake import FakeBus

XCS = ("XCS-7260109033456", "subdevice-0")          # AF in OM: drive enable from the master
ERR = ("XMD-7260207098639", "subdevice-1")          # F2028


class SetupTest(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.bus = FakeBus()
        self.core = Core(os.path.join(self.tmp.name, "app"), self.bus, log=lambda *a: None)
        self.tools = self.core.setup
        self.ax = self.bus.drives[XCS[0]]["axes"][XCS[1]]

    def tearDown(self):
        self.core.stop()
        self.tmp.cleanup()

    def on(self):
        self.assertEqual(self.tools.start("", *XCS)["result"], "active")
        self.assertEqual(self.tools.power("", *XCS, True)["result"], "on")

    def test_start_and_exit(self):
        r = self.tools.start("", *XCS)
        self.assertEqual(r["result"], "active")
        st = self.core.status("", *XCS)
        self.assertTrue(st["setup"])
        self.assertEqual(st["state"], "Ab")             # the master's enable no longer counts
        # P-0-0120 was set to "enable off" before C4700 started
        self.assertEqual(d.parse_int(self.ax.params["P-0-0120.0.0"]["data"]) & 0xC000, 0)
        r = self.tools.stop("", *XCS)
        self.assertEqual(r["result"], "off")
        self.assertFalse(self.core.status("", *XCS)["setup"])

    def test_refused_with_error(self):
        with self.assertRaisesRegex(ValueError, "error"):
            self.tools.start("", *ERR)

    def test_no_c2200_in_setup_mode(self):
        self.tools.start("", *XCS)
        with self.assertRaisesRegex(ValueError, "C2200"):
            self.core.run_command("", *XCS, "S-0-0264")
        self.tools.stop("", *XCS)
        self.assertEqual(self.core.run_command("", *XCS, "S-0-0264")["result"], "done")

    def test_jog_needs_setup_and_enable(self):
        with self.assertRaisesRegex(ValueError, "setup mode is off"):
            self.tools.jog("", *XCS, "+")
        self.tools.start("", *XCS)
        with self.assertRaisesRegex(ValueError, "drive enable is off"):
            self.tools.jog("", *XCS, "+")

    def test_jog_moves_and_stops(self):
        self.on()
        p0 = float(self.ax.params["S-0-0051.0.0"]["data"])
        self.tools.jog("", *XCS, "+")
        for _ in range(4):                                  # the page confirms every 200 ms
            time.sleep(0.15)
            self.tools.jog("", *XCS, "+")
        self.ax.refresh()
        self.assertGreater(float(self.ax.params["S-0-0051.0.0"]["data"]), p0 + 3)
        self.tools.jog("", *XCS, "stop")
        self.assertEqual(d.parse_int(self.ax.params["P-0-1454.0.0"]["data"]) & 0b110, 0b110)
        self.assertEqual(self.ax.jog, 0)

    def test_watchdog_stops_a_silent_jog(self):
        self.on()
        self.tools.jog("", *XCS, "-")
        self.assertEqual(self.ax.jog, -1)
        time.sleep(self.tools.KEEPALIVE_S + 0.3)          # the page went quiet
        self.assertEqual(self.ax.jog, 0)
        self.assertIsNone(self.tools.state("", *XCS)["jog"])

    def test_stop_jogs_on_app_stop(self):
        self.on()
        self.tools.jog("", *XCS, "+")
        self.tools.stop_jogs()
        self.assertEqual(self.ax.jog, 0)

    def test_jog_needs_velocity(self):
        self.on()
        self.ax.params["P-0-1451.0.0"]["data"] = "0.0000"
        with self.assertRaisesRegex(ValueError, "P-0-1451"):
            self.tools.jog("", *XCS, "+")

    def test_step(self):
        self.on()
        self.ax.params["P-0-1451.0.0"]["data"] = "1000.0000"
        self.ax.refresh()
        p0 = float(self.ax.params["S-0-0051.0.0"]["data"])
        self.tools.step("", *XCS, 5.0)
        time.sleep(0.1)
        self.ax.refresh()
        time.sleep(0.05)
        self.ax.refresh()
        self.assertAlmostEqual(float(self.ax.params["S-0-0051.0.0"]["data"]), p0 + 5.0, places=2)
        with self.assertRaises(ValueError):
            self.tools.step("", *XCS, 0)

    def test_exit_switches_enable_off(self):
        self.on()
        self.tools.stop("", *XCS)
        self.assertEqual(d.parse_int(self.ax.params["P-0-0120.0.0"]["data"]) & 0xC000, 0)
        self.assertFalse(self.ax.setup)

    def wait_tune(self):
        for _ in range(100):
            job = self.tools.autotune(*XCS)
            if job["state"] != "running":
                return job
            time.sleep(0.1)
        self.fail("autotune did not finish")

    def test_setup_start_clears_a_stuck_load_command(self):
        ax = self.bus.drives["XMD-7260207098639"]["axes"]["subdevice-0"]
        ax.params["P-0-1567.0.0"]["data"] = "0b0000.0000.0000.0011"      # left by DRIVE Connect after a C6704 load
        r = self.tools.start("", "XMD-7260207098639", "subdevice-0")
        self.assertEqual(r["result"], "active", r)
        self.assertEqual(ax.params["P-0-1567.0.0"]["data"], "0b0000.0000.0000.0000")

    def test_autotune_checks_inputs(self):
        self.tools.start("", *XCS)
        with self.assertRaisesRegex(ValueError, "P-0-0171"):        # 0 on the XCS2 at .22
            self.tools.start_autotune("", *XCS)

    def test_autotune_and_undo(self):
        self.tools.start("", *XCS)
        for idn, v in (("P-0-0171.0.0", "100.0000"), ("P-0-0170.0.0", "50.000"), ("P-0-0169.0.0", "180.0000")):
            self.core.write_param("", *XCS, idn, v)
        kp = self.ax.params["S-0-0100.0.0"]["data"]
        self.tools.start_autotune("", *XCS, enable=True)
        job = self.wait_tune()
        self.assertEqual(job["state"], "done", job)
        self.assertEqual(job["before"]["S-0-0100.0.0"]["value"], kp)
        self.assertNotEqual(job["after"]["S-0-0100.0.0"]["value"], kp)
        self.assertEqual(self.ax.state, "Ab")                     # the app switched enable on and off again
        self.assertEqual(self.ax.params["P-0-0162.0.0"]["data"], "0b0000.0000.0000.0000")
        # the result survives a restart (app data)
        again = Core(os.path.join(self.tmp.name, "app"), self.bus, log=lambda *a: None)
        self.assertEqual(again.setup.autotune(*XCS)["after"]["S-0-0100.0.0"]["value"], job["after"]["S-0-0100.0.0"]["value"])
        r = self.tools.undo_autotune("", *XCS)
        self.assertEqual(r["failed"], 0, r)
        self.assertEqual(self.ax.params["S-0-0100.0.0"]["data"], kp)

    def test_autotune_without_enable_fails(self):
        self.tools.start("", *XCS)
        self.ax.params["P-0-0165.0.0"]["data"] = "0b0000.0000.0000.0000.0000.0000.0000.0110"   # no motion
        self.tools.start_autotune("", *XCS, enable=False)
        job = self.wait_tune()
        self.assertEqual(job["state"], "failed")
        self.assertEqual(job["result"], "error")
        self.assertEqual(job["failure"]["number"], "C1899")       # the drive's reason, kept before clearing C1800
        self.assertNotEqual(job["diagnosis"]["number"], "C1899")  # gone after the clear

    def test_rest_routes(self):
        from app import web
        names = {h for _, _, h in web.RequestHandler.ROUTES}
        for h in ("get_setup", "post_setup", "post_power", "post_jog", "post_step", "get_autotune", "post_autotune",
                  "delete_autotune", "post_autotune_undo"):
            self.assertIn(h, names)
            self.assertTrue(hasattr(web.RequestHandler, h))


if __name__ == "__main__":
    unittest.main()


class SetupDetectionTest(unittest.TestCase):
    def test_c4700_running_is_setup(self):
        from app import drive as d
        # X3 .22 2026-11-08, setup mode on from DRIVE Engineering: P-0-4085 0b11 with dataState 7, P-0-0115 bit 11 off
        self.assertTrue(d.setup_active("0b0000.0000.0000.0011", 7))
        self.assertTrue(d.setup_active("0b0000.0000.0000.0011", 3))
        self.assertFalse(d.setup_active("0b0000.0000.0000.0011", 15))     # command error
        self.assertFalse(d.setup_active("0b0000.0000.0000.0000", 0))

    def test_travel_too_short(self):
        from app.setup import _too_short
        vals = {"P-0-0171.0.0": {"value": "1000.0000", "unit": "rpm"}, "P-0-0170.0.0": {"value": "10.000", "unit": "rad/s²"},
                "P-0-0169.0.0": {"value": "360.0000", "unit": "°"}, "P-0-0166.0.0": {}, "P-0-0167.0.0": {}}
        self.assertIn("C1806", _too_short(vals, 0x2FB))                 # the XCS2 at .22: needs ~63000 deg
        vals["P-0-0171.0.0"]["value"] = "50"
        self.assertIsNone(_too_short(vals, 0x2FB))
