# SPDX-License-Identifier: MIT

"""Serial commissioning (backup sets, restore by mapping, firmware in parallel with restart) and the brake check,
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
        self.assertEqual(sorted(f["file"] for f in files), ["line1_XCS-7260109033456_subdevice-0.par", "line1_XMD-7260207098639_subdevice-0.par"])
        self.assertIn("XCS2-W0007", [f["hardware"] for f in files])
        for f in files:
            self.assertTrue(os.path.isfile(os.path.join(self.bus.par_dir, f["file"])))
        with self.assertRaisesRegex(ValueError, "exists already"):
            self.serial.backup("", AXES, "line1")
        self.bus.import_refuse = {}
        self.serial.restore("", [dict(a, file=f"line1_{a['drive']}_{a['sub']}.par") for a in AXES])
        st = self.wait()
        self.assertIn("drive enable is on", st["items"][0]["error"])            # the XCS is enabled (AF)
        self.bus.drives[XCS[0]]["axes"][XCS[1]].state = "Ab"
        self.serial.restore("", [dict(a, file=f"line1_{a['drive']}_{a['sub']}.par") for a in AXES])
        st = self.wait()
        self.assertEqual(st["state"], "done", st)
        self.assertEqual([it["info"] for it in st["items"]], ["loaded", "loaded"])
        self.assertEqual(self.bus.drives[XMD]["axes"]["subdevice-0"].mode, "PM")       # switched to PM for the load, stays

    def test_backup_runs_in_parallel(self):
        self.bus.task_s = 1.0
        t = time.monotonic()
        self.serial.backup("", AXES, "par")
        self.assertEqual(self.wait()["state"], "done")
        self.assertLess(time.monotonic() - t, 2.6)             # two drives, 1 s each + polling: not one after the other

    def test_restore_bus_parameters_refused_is_a_warning(self):
        self.serial.backup("", AXES[1:], "w")
        self.wait()
        self.serial.restore("", [dict(AXES[1], file=f"w_{XMD}_subdevice-0.par")])
        st = self.wait()
        self.assertEqual(st["state"], "done", st)
        it = st["items"][0]
        self.assertEqual([r["idn"] for r in it["refused"]], ["P-0-0004.0.0"])
        self.assertIn("1 refused", it["warning"])
        self.assertEqual(st["warnings"], 1)

    def test_restore_clears_the_stuck_load_command(self):
        # DRIVE Connect leaves P-0-1567 set after a C6704 load: the next load ("94") and setup mode would fail
        self.serial.backup("", AXES[1:], "k")
        self.wait()
        ax = self.bus.drives[XMD]["axes"]["subdevice-0"]
        ax.params["P-0-1567.0.0"]["data"] = "0b0000.0000.0000.0011"
        self.serial.restore("", [dict(AXES[1], file=f"k_{XMD}_subdevice-0.par")])
        st = self.wait()
        self.assertEqual(st["state"], "done", st)
        self.assertEqual(ax.params["P-0-1567.0.0"]["data"], "0b0000.0000.0000.0000")     # cleared after the C6704 too
        self.assertFalse(ax.diag.startswith("C6704"))

    def test_restore_other_errors_fail(self):
        self.serial.backup("", AXES[1:], "e")
        self.wait()
        self.bus.import_refuse = {"P-0-0004.0.0": "7008 (invalid data)"}
        self.serial.restore("", [dict(AXES[1], file=f"e_{XMD}_subdevice-0.par")])
        st = self.wait()
        self.assertEqual(st["items"][0]["state"], "failed")
        self.assertIn("7008", st["items"][0]["error"])

    def test_restore_fixes_empty_unit_lines_in_a_copy(self):
        self.serial.backup("", AXES[1:], "u")
        self.wait()
        name = f"u_{XMD}_subdevice-0.par"
        path = os.path.join(self.bus.par_dir, name)
        with open(path, encoding="utf-8") as f:
            text = f.read()
        recs = text.split("\n|\n")
        lines = recs[3].split("\n")
        lines[3] = ""                                            # as DRIVE Connect exports P-0-1311..
        recs[3] = "\n".join(lines)
        with open(path, "w", encoding="utf-8") as f:
            f.write("\n|\n".join(recs))
        self.bus.import_refuse = {}
        self.serial.restore("", [dict(AXES[1], file=name)])
        st = self.wait()
        self.assertEqual(st["state"], "done", st)
        with open(path, encoding="utf-8") as f:
            self.assertEqual(f.read(), "\n|\n".join(recs))     # the original is untouched
        self.assertEqual([n for n in os.listdir(self.bus.par_dir) if n.startswith("_de-import")], [])   # copy gone
        self.assertNotIn("_de-import", str([f["name"] for f in self.core.parfiles()]))

    def test_restore_skips_missing_axis(self):
        self.serial.backup("", AXES, "s2")
        self.wait()
        del self.bus.drives[XMD]
        self.bus.drives[XCS[0]]["axes"][XCS[1]].state = "Ab"
        self.serial.restore("", [dict(a, file=f"s2_{a['drive']}_{a['sub']}.par") for a in AXES])
        st = self.wait()
        self.assertEqual([it["state"] for it in st["items"]], ["done", "skipped"])

    def test_restore_checks(self):
        with self.assertRaisesRegex(ValueError, "not in DRIVE Connect"):
            self.serial.restore("", [dict(AXES[0], file="nothere.par")])
        with self.assertRaises(ValueError):
            self.serial.restore("", [])

    def test_one_job_at_a_time(self):
        self.bus.task_s = 2.0
        self.serial.backup("", AXES, "a")
        with self.assertRaisesRegex(ValueError, "running"):
            self.serial.backup("", AXES, "b")
        self.wait()

    FW = "FWA-XD1-AXS-V-0612N-NN-00.fwa"

    def upload(self, name=FW):
        os.makedirs(self.bus.par_dir, exist_ok=True)
        with open(os.path.join(self.bus.par_dir, name), "wb") as f:     # the page puts it there over WebDAV
            f.write(b"firmware" * 100)

    def test_firmware_files_listed(self):
        self.upload()
        self.assertEqual(self.serial.firmware_files()[0]["name"], self.FW)
        with self.assertRaises(ValueError):
            self.serial.firmware("", [{"drive": XMD, "file": "x.bin"}])

    def test_firmware_refused_while_enabled_others_go_on(self):
        self.upload()
        self.serial.firmware("", [{"drive": XCS[0], "file": self.FW}, {"drive": XMD, "file": self.FW}])   # XCS is AF
        st = self.wait()
        by = {it["drive"]: it for it in st["items"]}
        self.assertEqual(by[XCS[0]]["state"], "failed")
        self.assertIn("drive enable", by[XCS[0]]["error"])
        self.assertEqual(by[XMD]["state"], "done")
        self.assertEqual(by[XMD]["after"], "FWA-XD1-AXS-V-0612N-NN-00")

    def test_firmware_cm_download_auto_restart(self):
        self.upload()
        ax0 = self.bus.drives[XMD]["axes"]["subdevice-0"]
        self.serial.firmware("", [{"drive": XMD, "file": self.FW}])
        st = self.wait()
        self.assertEqual(st["state"], "done", st)
        self.assertEqual(st["items"][0]["after"], "FWA-XD1-AXS-V-0612N-NN-00")
        self.assertEqual(ax0.mode, "OM")                       # booted again
        self.assertEqual(ax0.props["fw"], "AXS-V-0612")

    def test_firmware_manual_restart(self):
        self.upload()
        self.serial.firmware("", [{"drive": XMD, "file": self.FW}], restart="manual")
        st = self.wait()
        self.assertEqual(st["state"], "done", st)
        self.assertEqual(st["items"][0]["state"], "downloaded")
        self.assertEqual(st["restart_pending"], [XMD])
        self.assertEqual(self.bus.drives[XMD]["axes"]["subdevice-0"].mode, "CM")    # not restarted yet
        self.serial.restart("", [XMD])
        st = self.wait()
        self.assertEqual(st["action"], "restart")
        self.assertEqual(st["items"][0]["state"], "done", st)
        self.assertEqual(st["items"][0]["after"], "FWA-XD1-AXS-V-0612N-NN-00")

    def test_restart_last_drive_on_the_bus_first(self):
        order = []
        real = self.bus.write

        def spy(address, value):
            if "S-0-1350" in address:
                order.append(address.split("/")[2])
            return real(address, value)
        self.bus.write = spy
        for ax in self.bus.drives[XCS[0]]["axes"].values():
            ax.state = "Ab"
        self.serial.restart("", [XCS[0], XMD])
        st = self.wait()
        # XMD is at EtherCAT address 1009, XCS at 1008: XMD's C6400 goes out first
        self.assertEqual([(it["drive"], it["ethercat"]) for it in st["items"]], [(XMD, 1009), (XCS[0], 1008)])
        self.assertEqual(order[:2], [XMD, XCS[0]])

    def test_brake_check_needs_enable(self):
        r = self.core.run_command("", XMD, "subdevice-0", "P-0-0541")        # bb
        self.assertEqual(r["result"], "error")
        r = self.core.run_command("", *XCS, "P-0-0541")                       # AF
        self.assertEqual(r["result"], "done")


if __name__ == "__main__":
    unittest.main()


class ProjectTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.bus = FakeBus()
        self.bus.task_s = 0.3
        self.bus.par_dir = os.path.join(self.tmp.name, "DRIVEConnect")
        self.core = Core(os.path.join(self.tmp.name, "app"), self.bus, log=lambda *a: None, par_dir=self.bus.par_dir)
        self.p = self.core.projects

    def tearDown(self):
        self.core.stop()
        self.tmp.cleanup()

    def wait(self):
        end = time.monotonic() + 40
        while self.core.serial.status()["state"] == "running" and time.monotonic() < end:
            time.sleep(0.1)
        return self.core.serial.status()

    def test_save_and_load_same_machine(self):
        os.makedirs(self.bus.par_dir, exist_ok=True)
        open(os.path.join(self.bus.par_dir, "FWA-XD1-AXS-V-0610N-NN-00.fwa"), "w").write("x")
        all_axes = AXES + [{"drive": XMD, "sub": "subdevice-1", "label": "XMD axis 2"}]
        self.p.save("", all_axes, "line1")
        self.assertEqual(self.wait()["state"], "done")
        lst = self.p.list()
        self.assertEqual([(x["name"], x["drives"], x["axes"]) for x in lst], [("line1", 2, 3)])
        prj = self.p.get("line1")
        xcs = next(d for d in prj["drives"] if d["drive"] == XCS[0])
        self.assertEqual(xcs["firmware"], "FWA-XD1-AXS-V-0610N-NN-00")
        self.assertEqual(xcs["firmwareFile"], "FWA-XD1-AXS-V-0610N-NN-00.fwa")
        self.assertEqual(xcs["axes"][0]["file"], f"line1_{XCS[0]}_subdevice-0.par")
        self.assertIn("line1", self.core.serial.sets())                     # the set is there too
        r = self.p.load("", "line1")
        self.assertTrue(all(x["how"] == "serial" for x in r["drives"]), r["drives"])
        self.assertEqual(sorted((a["drive"], a["sub"]) for a in r["axes"]),
                         sorted((a["drive"], a["sub"]) for a in all_axes))
        self.assertEqual(next(x for x in r["drives"] if x["drive"] == XCS[0])["firmwareFile"], "FWA-XD1-AXS-V-0610N-NN-00.fwa")
        self.assertNotIn(XCS[0], self.p.list()[0]["firmwareMissing"])     # 0.14: warn only when the file is gone
        os.remove(os.path.join(self.bus.par_dir, "FWA-XD1-AXS-V-0610N-NN-00.fwa"))
        self.assertIn(XCS[0], self.p.list()[0]["firmwareMissing"])
        with self.assertRaisesRegex(ValueError, "exists already"):
            self.p.save("", AXES, "line1")
        self.assertEqual(self.p.delete("line1"), {"deleted": "line1"})
        self.assertEqual(self.p.list(), [])

    def test_best_guess_other_machine(self):
        from app.projects import match
        saved = [{"serialNumber": "1", "ethercat": 1001, "deviceType": "XCS", "hardware": "W7"},
                 {"serialNumber": "2", "ethercat": 1002, "deviceType": "XCS", "hardware": "W7"},
                 {"serialNumber": "3", "ethercat": 1003, "deviceType": "XMD", "hardware": "W3"}]
        current = [{"serialNumber": "9", "ethercat": 1008, "deviceType": "XCS", "hardware": "W7"},
                   {"serialNumber": "2", "ethercat": 1009, "deviceType": "XCS", "hardware": "W7"},
                   {"serialNumber": "8", "ethercat": 1003, "deviceType": "XCS", "hardware": "W7"}]
        m = {si: (ci, how) for si, ci, how in match(saved, current)}
        self.assertEqual(m[1], (1, "serial"))
        self.assertEqual(m[0], (2, "position"))          # 1001 not there: the first drive on the bus now (1003)
        self.assertEqual(m[2], (None, None))              # no XMD now: never an XCS
        current[2]["deviceType"] = "XMD"; current[2]["hardware"] = "W3"
        m = {si: (ci, how) for si, ci, how in match(saved, current)}
        self.assertEqual(m[2], (2, "ethercat"))
        self.assertEqual(m[0], (0, "type"))              # 1003 taken by the XMD: the next free XCS
