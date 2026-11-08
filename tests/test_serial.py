# SPDX-License-Identifier: MIT

"""Serial commissioning (backup sets, clone, restore, firmware one drive at a time with restart) and the brake check,
against the simulated ctrlX:  python3 -m unittest -q"""

import os
import tempfile
import time
import unittest

from app.core import Core
from app.fake import FakeBus

XCS = ("XCS-7260109033456", "subdevice-0")
XMD = "XMD-7260207098639"
AXES = [{"drive": XCS[0], "sub": XCS[1], "label": "XCS axis 1"}, {"drive": XMD, "sub": "subdevice-0", "label": "XMD axis 1"}]


class SerialTest(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.bus = FakeBus()
        self.bus.task_s = 0.3
        self.bus.reboot_s = 1.0
        self.bus.par_dir = os.path.join(self.tmp.name, "DRIVEConnect")
        self.core = Core(os.path.join(self.tmp.name, "app"), self.bus, log=lambda *a: None, par_dir=self.bus.par_dir)
        self.serial = self.core.serial
        self.serial.BACK_S = 20.0

    def tearDown(self):
        self.core.stop()
        self.tmp.cleanup()

    def wait(self, timeout=40):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            st = self.serial.status()
            if st["state"] != "running":
                return st
            time.sleep(0.1)
        self.fail("serial job did not finish")

    def test_backup_set_and_restore(self):
        self.serial.backup("", AXES, "line1")
        st = self.wait()
        self.assertEqual(st["state"], "done", st)
        files = self.serial.sets()["line1"]["files"]
        self.assertEqual([f["file"] for f in files], ["line1_XCS-7260109033456_subdevice-0.par", "line1_XMD-7260207098639_subdevice-0.par"])
        self.assertEqual(files[0]["hardware"], "XCS2-W0007")
        for f in files:
            self.assertTrue(os.path.isfile(os.path.join(self.bus.par_dir, f["file"])))
        with self.assertRaisesRegex(ValueError, "exists already"):
            self.serial.backup("", AXES, "line1")
        self.serial.restore("", "line1")
        st = self.wait()
        self.assertEqual(st["state"], "done", st)
        self.assertEqual([it["file"] for it in st["items"]], [f["file"] for f in files])

    def test_restore_skips_missing_axis(self):
        self.serial.backup("", AXES, "s2")
        self.wait()
        del self.bus.drives[XMD]
        self.serial.restore("", "s2")
        st = self.wait()
        self.assertEqual([it["state"] for it in st["items"]], ["done", "skipped"])

    def test_clone(self):
        self.serial.backup("", AXES[:1], "src")
        self.wait()
        self.serial.clone("", AXES, "src_XCS-7260109033456_subdevice-0.par")
        st = self.wait()
        self.assertEqual(st["state"], "done", st)
        self.assertEqual(len(st["items"]), 2)

    def test_one_job_at_a_time(self):
        self.bus.task_s = 2.0
        self.serial.backup("", AXES, "a")
        with self.assertRaisesRegex(ValueError, "running"):
            self.serial.backup("", AXES, "b")
        self.wait()

    def upload(self, name="FWA-XD1-AXS-V-0612N-NN-00.fwa"):
        return self.serial.upload_firmware(name, b"firmware" * 100)

    def test_firmware_upload_rules(self):
        self.upload()
        self.assertEqual(self.serial.firmware_files()[0]["name"], "FWA-XD1-AXS-V-0612N-NN-00.fwa")
        with self.assertRaisesRegex(ValueError, "already"):
            self.upload()
        for bad in ("x.bin", "../x.fwa", "a/b.fwa"):
            with self.assertRaises(ValueError):
                self.serial.upload_firmware(bad, b"x")

    def test_firmware_refused_while_enabled(self):
        self.upload()
        self.serial.firmware("", [XCS[0]], "FWA-XD1-AXS-V-0612N-NN-00.fwa")     # XCS is AF
        st = self.wait()
        self.assertEqual(st["items"][0]["state"], "failed")
        self.assertIn("drive enable", st["items"][0]["error"])

    def test_firmware_cm_download_restart(self):
        self.upload()
        ax0 = self.bus.drives[XMD]["axes"]["subdevice-0"]
        self.serial.firmware("", [XMD], "FWA-XD1-AXS-V-0612N-NN-00.fwa")
        st = self.wait()
        self.assertEqual(st["state"], "done", st)
        it = st["items"][0]
        self.assertEqual(it["after"], "FWA-XD1-AXS-V-0612N-NN-00")
        self.assertEqual(ax0.mode, "OM")                       # booted again
        self.assertEqual(ax0.props["fw"], "AXS-V-0612")

    def test_firmware_last_drive_on_the_bus_first(self):
        self.upload()
        self.serial.firmware("", [XCS[0], XMD], "FWA-XD1-AXS-V-0612N-NN-00.fwa")
        st = self.wait()
        # XMD is at EtherCAT address 1009, XCS at 1008: XMD first (and done), then XCS (AF: refused)
        self.assertEqual([(it["drive"], it["ethercat"]) for it in st["items"]], [(XMD, 1009), (XCS[0], 1008)])
        self.assertEqual([it["state"] for it in st["items"]], ["done", "failed"])

    def test_firmware_rest_skipped_after_failure(self):
        self.upload()
        for ax in self.bus.drives[XMD]["axes"].values():
            ax.props["ec-addr"] = "1001"                                         # XCS (AF) is now further out
        self.serial.firmware("", [XMD, XCS[0]], "FWA-XD1-AXS-V-0612N-NN-00.fwa")
        st = self.wait()
        self.assertEqual([it["drive"] for it in st["items"]], [XCS[0], XMD])
        self.assertEqual([it["state"] for it in st["items"]], ["failed", "skipped"])

    def test_brake_check_needs_enable(self):
        r = self.core.run_command("", XMD, "subdevice-0", "P-0-0541")        # bb
        self.assertEqual(r["result"], "error")
        r = self.core.run_command("", *XCS, "P-0-0541")                       # AF
        self.assertEqual(r["result"], "done")


if __name__ == "__main__":
    unittest.main()
