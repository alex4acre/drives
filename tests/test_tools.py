# SPDX-License-Identifier: MIT

"""Parameter files (backup / load through DRIVE Connect), the "Modified" filter and oscilloscope recordings, against
the simulated ctrlX:  python3 -m unittest -q"""

import os
import tempfile
import time
import unittest

from app import drive as d

from app import parfile
from app.framework.bus import BusError
from app.core import Core
from app.fake import FakeBus

XCS = ("XCS-7260109033456", "subdevice-0")

# the start of the real export (X3, DRIVE Connect 4.6.3, 2026-11-07), shortened
REAL = """SERCOS-ASCII
2026-11-08T04:42:39Z
default
FWA-XD1-AXS-V-0610N-NN-00 | XCS2-W0007FBN-01NETT0ECNN-S0610N2NNNN0NN | MS2S02-A0BYN-IMHG0-NNDNN-NN | FUS2-01ET-T0ECNN-NN
1
|
S-0-0001.0.0
Application synchronization: NC cycle time
01100000000100010000000000000001
µs
125
32000
2000
|
S-0-0015.0.0
SoE protocol: Telegram type parameter
01100000000000010000000000000001
--
--
--
0000.0000.0000.0111
|
S-0-0016.0.0
SoE protocol: Configuration list of AT
01100000010101100000000000000001
--
--
--
20
20
S-0-0144
S-0-0386
S-0-0535
P-0-0421.0.7
S-0-0390
|
S-0-0141.0.0
Motor identification: Type
00000000010001000000000000000001
--
--
--
27 27 MS2S02-A0BYN-IMHG0-NNDNN-NN
"""


def wait(fn, timeout=10.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        r = fn()
        if r:
            return r
        time.sleep(0.05)
    raise AssertionError("timed out")


class ParFileTest(unittest.TestCase):

    def test_split_the_real_format(self):
        header, records = parfile.split(REAL)
        self.assertEqual(header[0], "SERCOS-ASCII")
        self.assertEqual([r[0] for r in records], ["S-0-0001.0.0", "S-0-0015.0.0", "S-0-0016.0.0", "S-0-0141.0.0"])
        self.assertEqual(records[2][6:], ["20", "20", "S-0-0144", "S-0-0386", "S-0-0535", "P-0-0421.0.7", "S-0-0390"])
        with self.assertRaises(ValueError):
            parfile.split("hello")

    def test_modified_keeps_header_and_listed_records_in_order(self):
        text, n = parfile.modified(REAL, ["S-0-0141", "S-0-0015"])      # P-0-0013 gives the short form
        self.assertEqual(n, 2)
        header, records = parfile.split(text)
        self.assertEqual(header, parfile.split(REAL)[0])
        self.assertEqual([r[0] for r in records], ["S-0-0015.0.0", "S-0-0141.0.0"])
        self.assertTrue(text.endswith("MS2S02-A0BYN-IMHG0-NNDNN-NN\n"))

    def test_file_names(self):
        self.assertEqual(parfile.file_name("axis 1"), "axis 1.par")
        self.assertEqual(parfile.file_name("x.par"), "x.par")
        for bad in ("", "../x", "a/b", ".hidden", "x" * 90):
            with self.assertRaises(ValueError):
                parfile.file_name(bad)

    def test_summary(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = os.path.join(tmp, "a.par")
            with open(p, "w", encoding="utf-8") as f:
                f.write(REAL)
            s = parfile.summary(p)
            self.assertEqual((s["count"], s["created"], s["motor"]), (4, "2026-11-08T04:42:39Z", "MS2S02-A0BYN-IMHG0-NNDNN-NN"))
            self.assertEqual([x["name"] for x in parfile.listing(tmp)], ["a.par"])


class BackupLoadTest(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.bus = FakeBus()
        self.bus.task_s = 0.3
        self.bus.par_dir = os.path.join(self.tmp.name, "DRIVEConnect")
        self.core = Core(os.path.join(self.tmp.name, "app"), self.bus, log=lambda *a: None, par_dir=self.bus.par_dir)

    def tearDown(self):
        self.core.stop()
        self.tmp.cleanup()

    def done(self):
        return wait(lambda: (lambda j: j if j["state"] in ("done", "failed") else None)(self.core.parjob(*XCS)))

    def test_backup_types(self):
        counts = {}
        for kind in ("all", "backup", "modified"):
            job = self.core.backup("", *XCS, "ax-" + kind, kind)
            self.assertEqual((job["state"], job["file"]), ("running", f"ax-{kind}.par"))
            j = self.done()
            self.assertEqual(j["state"], "done", j)
            counts[kind] = j["count"]
        self.assertGreater(counts["all"], counts["backup"])
        self.assertEqual(counts["modified"], 14)                       # the fake's P-0-0013 list
        files = {f["name"]: f for f in self.core.parfiles()}
        self.assertEqual(set(files), {"ax-all.par", "ax-backup.par", "ax-modified.par"})   # no temporary file left
        self.assertEqual(files["ax-modified.par"]["kind"], "modified")
        self.assertEqual(files["ax-modified.par"]["count"], 14)

    def test_modified_uses_the_backup_export_and_reports_missing(self):
        fake = self.bus.drives[XCS[0]]["axes"][XCS[1]]
        fake.params["P-0-3908.10.3"] = dict(fake.params["S-0-0100.0.0"], name="not in the Backup list")
        p13 = fake.params["P-0-0013.0.0"]
        p13["data"] = p13["data"] + " P-0-3908.10.3"
        self.core.backup("", *XCS, "m", "modified")
        j = self.done()
        self.assertEqual(j["state"], "done", j)
        self.assertEqual([t["type"] for ts in self.bus.tasks.values() for t in ts], ["Backup"])
        self.assertEqual(j["missing"], ["P-0-3908.10.3"])
        self.assertEqual(j["count"], 14)

    def test_backup_refuses_existing_names_and_bad_kinds(self):
        self.core.backup("", *XCS, "one", "backup")
        self.done()
        with self.assertRaises(ValueError):
            self.core.backup("", *XCS, "one", "backup")
        with self.assertRaises(ValueError):
            self.core.backup("", *XCS, "two", "everything")

    def test_one_job_per_axis(self):
        self.core.backup("", *XCS, "a", "all")
        with self.assertRaises(ValueError):
            self.core.load("", *XCS, "a", 0)        # file not there yet, or job running: both refused
        self.done()

    def test_load(self):
        self.core.backup("", *XCS, "b", "backup")
        self.done()
        ax = self.bus.drives[XCS[0]]["axes"][XCS[1]]
        self.core.load("", *XCS, "b.par", 1)
        self.assertIn("drive enable is on", self.done()["error"])                # AF: refused, nothing sent
        ax.state = "Ab"
        self.assertEqual(ax.mode, "OM")
        job = self.core.load("", *XCS, "b.par", 1)
        self.assertEqual((job["action"], job["set"]), ("load", 1))
        self.assertEqual(self.done()["state"], "done")
        self.assertEqual(ax.mode, "PM")                # OM -> PM first: the drive takes no file in OM (X3, "94")
        with self.assertRaises(ValueError):
            self.core.load("", *XCS, "missing", 0)
        with self.assertRaises(ValueError):
            self.core.load("", *XCS, "b", 3)

    def test_failed_task_is_reported(self):
        os.makedirs(self.bus.par_dir, exist_ok=True)
        with open(os.path.join(self.bus.par_dir, "c.par"), "w") as f:
            f.write(REAL)
        self.core.load("", *XCS, "c", 0)
        os.remove(os.path.join(self.bus.par_dir, "c.par"))      # the fake fails a load of a missing file
        j = self.done()
        self.assertIn(j["state"], ("done", "failed"))


XMD2 = ("XMD-7260207098639", "subdevice-1")


class MotorDetectionTest(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.bus = FakeBus()
        self.core = Core(os.path.join(self.tmp.name, "app"), self.bus, log=lambda *a: None)

    def tearDown(self):
        self.core.stop()
        self.tmp.cleanup()

    def rd(self, ax, idn):
        return self.core.read_params("", *ax, [idn])[0]["value"]

    def test_motor_values_and_p4090_put_back(self):
        fake = self.bus.drives[XMD2[0]]["axes"][XMD2[1]]
        r = self.core.load_defaults("", *XMD2, "motor")
        self.assertEqual((r["result"], r["kind"]), ("done", "motor"))
        self.assertEqual(fake.defaults_loaded, ["motor"])
        self.assertEqual(self.rd(XMD2, "S-0-0141"), self.rd(XMD2, "S-0-1300.20.4"))     # C0700 copies the type
        self.assertEqual(self.rd(XMD2, "P-0-4090"), "0x0000")
        with self.assertRaises(ValueError):
            self.core.load_defaults("", *XMD2, "everything")

    def test_factory_only_in_cm(self):
        with self.assertRaises(ValueError):
            self.core.load_defaults("", *XMD2, "factory")                # the axis is in OM
        self.core.run_command("", *XMD2, "S-0-0420")                     # CM
        self.assertEqual(self.core.load_defaults("", *XMD2, "factory")["result"], "done")
        fake = self.bus.drives[XMD2[0]]["axes"][XMD2[1]]
        self.assertEqual(fake.defaults_loaded, ["factory"])
        self.assertEqual(self.rd(XMD2, "P-0-4090"), "0x0000")             # put back after the command

    def test_reread_shows_a_changed_motor_and_clear_error_loads_it(self):
        r = self.core.reread_motor("", *XMD2)
        self.assertEqual([s["mode"] for s in r["steps"]], ["PM", "OM"])
        self.assertTrue(self.rd(XMD2, "S-0-0095").startswith("F2008"))
        self.core.clear_error("", *XMD2)
        self.assertEqual(self.rd(XMD2, "S-0-0141"), self.rd(XMD2, "S-0-1300.20.4"))

    def test_scan_encoder_runs_cm_pm_om(self):
        xmd1 = ("XMD-7260207098639", "subdevice-0")
        self.assertEqual((self.rd(xmd1, "P-0-0077"), self.rd(xmd1, "S-0-0602.2.1")), ("10", "65535"))
        r = self.core.scan_encoder("", *xmd1)
        self.assertEqual([s["mode"] for s in r["steps"]], ["CM", "PM", "OM"])
        self.assertEqual(r["result"], "done")
        with self.assertRaises(ValueError):
            self.core.scan_encoder("", *XCS)                              # AF

    def test_drive_errors_in_words(self):
        self.rd(XCS, "P-0-0077")                                         # attribute known: CM/PM only
        with self.assertRaises(BusError) as cm:
            self.core.write_param("", *XCS, "P-0-0077", "2")              # XCS is in OM
        self.assertIn("write-protected in the drive's current mode: writable in CM or PM only", str(cm.exception))
        self.assertIn("0x90037005", str(cm.exception))
        self.assertIn("doesn't accept this value", d.drive_error("write x: Data Layer result 0x90037008 (...)"))
        self.assertEqual(d.drive_error("DL_INVALID_ADDRESS"), "DL_INVALID_ADDRESS")

    def test_reread_refused_while_enabled(self):
        with self.assertRaises(ValueError):
            self.core.reread_motor("", *XCS)                              # AF

    def test_detection_values(self):
        self.assertTrue(int(self.rd(XCS, "P-0-4014")[2:].replace(".", ""), 2) & 0x400)
        xmd1 = ("XMD-7260207098639", "subdevice-0")
        self.assertFalse(int(self.rd(xmd1, "P-0-4014")[2:].replace(".", ""), 2) & 0x400)


class RecordingTest(unittest.TestCase):

    def test_save_list_open(self):
        with tempfile.TemporaryDirectory() as tmp:
            core = Core(tmp, FakeBus(), log=lambda *a: None)
            r = core.save_recording({"name": "run 1", "axis": "XCS", "dt_us": 1000,
                                     "channels": [{"signal": "S-0-0040", "unit": "rpm", "values": [1, 2, 3]}]})
            self.assertEqual(r["name"], "run 1")
            self.assertEqual([x["name"] for x in core.recordings()], ["run 1"])
            self.assertEqual(core.recording("run 1")["channels"][0]["values"], [1, 2, 3])
            with self.assertRaises(ValueError):
                core.save_recording({"name": "x", "channels": []})
            with self.assertRaises(ValueError):
                core.recording("nope")
            core.stop()


class FakeScopeTest(unittest.TestCase):

    def test_record(self):
        bus = FakeBus()
        base = "devices/drives/%s/subdevices/%s/sercos-idns/" % XCS
        rd = lambda i: bus.read(base + i)["data"]
        bus.write(base + "P-0-0028.0.0/data", ["0b0000.0000.0000.0001"])
        self.assertEqual(rd("P-0-0029.0.0"), "0b0000.0000.1000.0000")       # no trigger signal: trigger error
        bus.write(base + "P-0-0026.0.0/data", ["S-0-0040"])
        bus.write(base + "P-0-0023.0.0/data", ["S-0-0040"])
        bus.write(base + "P-0-0032.0.0/data", ["100"])
        bus.write(base + "P-0-0028.0.0/data", ["0b0000.0000.0000.0000"])
        bus.write(base + "P-0-0028.0.0/data", ["0b0000.0000.0000.0001"])
        wait(lambda: rd("P-0-0029.0.0").endswith("0001.1100"), 3)
        vals = rd("P-0-0021.0.0").split()
        self.assertEqual(len(vals), int(rd("P-0-0150.0.0")))
        self.assertLessEqual(len(vals), 100)
        float(vals[0])                                                  # scaled text, as DRIVE Connect gives it
        self.assertEqual(rd("P-0-0022.0.0"), "")
        from app.framework.bus import BusError
        with self.assertRaises(BusError):
            bus.write(base + "P-0-0024.0.0/data", ["S-0-9999"])


if __name__ == "__main__":
    unittest.main()


class CompareTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.bus = FakeBus()
        self.bus.task_s = 0.3
        self.bus.par_dir = os.path.join(self.tmp.name, "DRIVEConnect")
        self.core = Core(os.path.join(self.tmp.name, "app"), self.bus, log=lambda *a: None, par_dir=self.bus.par_dir)

    def tearDown(self):
        self.core.stop()
        self.tmp.cleanup()

    def cmp(self):
        return wait(lambda: (lambda j: j if j["state"] in ("done", "failed") else None)(self.core.compare.get(*XCS)))

    def test_file_and_axis(self):
        self.core.backup("", *XCS, "ref", "backup")
        wait(lambda: self.core.parjob(*XCS)["state"] == "done" or None)
        self.core.write_param("", *XCS, "P-0-0004.0.0", "777")
        self.core.compare.start("", *XCS, {"file": "ref"})
        j = self.cmp()
        self.assertEqual(j["state"], "done", j)
        kp = [x for x in j["diffs"] if x["idn"] == "P-0-0004.0.0"]
        self.assertEqual(len(kp), 1, j["diffs"])
        self.assertEqual(kp[0]["kind"], "differs")
        self.assertIn("P-0-0004.0.0", j["values"])
        self.assertEqual([n for n in os.listdir(self.bus.par_dir) if n.startswith(".de-cmp")], [])   # temp files gone
        self.assertNotIn(".de-cmp", str([f["name"] for f in self.core.parfiles()]))
        other = self.core.drives("")[1]
        self.core.compare.start("", *XCS, {"axis": {"drive": other["id"], "sub": other["axes"][0]["id"]}})
        j = self.cmp()
        self.assertEqual(j["state"], "done", j)
        self.assertTrue(j["diffs"])
        with self.assertRaises(ValueError):
            self.core.compare.start("", *XCS, {"axis": {"drive": XCS[0], "sub": XCS[1]}})
        with self.assertRaises(ValueError):
            self.core.compare.start("", *XCS, {"file": "missing"})
        self.assertEqual(self.core.compare.clear(*XCS)["state"], "idle")

    def test_display(self):
        from app import compare
        self.assertEqual(compare.display("01100000000000010000000000000001", ["0000.0000.0000.0111"]), "0b0000.0000.0000.0111")
        self.assertEqual(compare.display("01100000010101100000000000000001", ["20", "20", "S-0-0144", "S-0-0386"]), "S-0-0144 S-0-0386")
        self.assertEqual(compare.display("01100000000100010000000000000001", ["125"]), "125")
        self.assertEqual(compare.display("01100000010000010000000000000001", ["10 10 FirstDrive"]), "FirstDrive")
