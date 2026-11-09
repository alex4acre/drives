# SPDX-License-Identifier: MIT

"""Unit tests against the simulated ctrlX with DRIVE Connect (no Data Layer library needed):  python3 -m unittest -q
(tests/framework/ tests the framework copy the app ships)."""

import json
import os
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request

import app
from app import drive as d
from app import web
from app.core import ConfigError, Core
from app.fake import FakeBus
from app.framework.bus import BusError
from app.framework.web import TcpServer

BASE = "/" + app.NAME
XCS = ("XCS-7260109033456", "subdevice-0")      # AF, OM
XMD1 = ("XMD-7260207098639", "subdevice-0")     # bb, PM
XMD2 = ("XMD-7260207098639", "subdevice-1")     # Ab, OM, F2028


class DriveFactsTest(unittest.TestCase):

    def test_idn_forms(self):
        self.assertEqual(d.normalize_idn("s-0-51"), "S-0-0051.0.0")
        self.assertEqual(d.normalize_idn("P-0-0001"), "P-0-0001.0.0")
        self.assertEqual(d.normalize_idn("S-0-1300.0.9"), "S-0-1300.0.9")
        self.assertEqual(d.normalize_idn("S00051"), "S-0-0051.0.0")
        for bad in ("X-0-1", "S-0-12345", "", "S-0-1.2"):
            with self.assertRaises(ValueError):
                d.normalize_idn(bad)

    def test_attribute_of_the_manual_example(self):
        # DRIVE Connect manual 4.6.3: P-0-0001, 4000 Hz, attribute 1074859937
        a = d.decode_attribute(1074859937)
        self.assertEqual((a["length"], a["format"], a["command"], a["decimals"]), ("2 bytes", "unsigned", False, 0))
        self.assertTrue(a["ro_om"])
        self.assertFalse(a["ro_pm"] or a["readonly"])
        self.assertEqual(d.decode_attribute(None), {})

    def test_numbers_in_text(self):
        for text, value in (("4000", 4000), ("-12", -12), ("0x8001", 0x8001), ("0b1010", 10),
                            ("1000 0000 0000 0000", 0x8000), ("1100000000000000", 0xC000), (7, 7)):
            self.assertEqual(d.parse_int(text), value, text)
        self.assertIsNone(d.parse_int("abc"))
        self.assertIsNone(d.parse_int(""))

    def test_drive_connect_formats(self):
        # as read on the X3 (DRIVE Connect 4.6.3, 2026-11-06)
        self.assertEqual(d.parse_int("0b1010.0000.0000.0001"), 0xA001)
        st = d.axis_state("0b1010.0000.0000.0001")
        self.assertEqual((st["code"], st["error"]), ("Ab", True))
        self.assertEqual(d.format_like("0b0000.0000.0000.0000", 3), "0b0000.0000.0000.0011")
        self.assertEqual(d.format_like("0b0000.0000.0000.0011", 0), "0b0000.0000.0000.0000")
        self.assertEqual(d.format_like("0", 3), "3")
        self.assertEqual(d.format_like("0x0000", 3), "0x0003")
        self.assertEqual([d.clean(x) for x in ("--", "\u00b0 ", "Hz", None)], ["", "\u00b0", "Hz", ""])
        self.assertEqual(d.diagnosis("F2174 Referenzverlust Geber 1 ")["text"], "Referenzverlust Geber 1")
        a = d.decode_attribute(589825)                 # S-0-0099 on the X3: binary command
        self.assertTrue(a["command"])
        a = d.decode_attribute(1611726849)             # P-0-0001 on the X3
        self.assertTrue(a["ro_om"] and not a["ro_pm"])

    def test_mode_is_a_value(self):
        # S-0-0424 per the parameter reference: 0 OM, 1 CM, 2 PM (the X3 reads "0" in OM)
        self.assertEqual([d.axis_mode(v) for v in ("0", "1", "2", "7", "x")], ["OM", "CM", "PM", "", ""])

    def test_axis_state(self):
        self.assertEqual(d.axis_state(0b01 << 14)["code"], "bb")
        self.assertEqual(d.axis_state(0b10 << 14)["code"], "Ab")
        self.assertEqual(d.axis_state(0b11 << 14)["code"], "AF")
        self.assertEqual(d.axis_state((0b11 << 14) | 16)["code"], "AH")
        self.assertTrue(d.axis_state((0b10 << 14) | (1 << 13))["error"])
        self.assertEqual(d.axis_state("junk")["code"], "--")

    def test_diagnosis(self):
        self.assertEqual(d.diagnosis("F2028 Excessive deviation"),
                         {"number": "F2028", "kind": "error", "text": "Excessive deviation"})
        self.assertEqual(d.diagnosis("E2059 Velocity command value limitation active")["kind"], "warning")
        self.assertEqual(d.diagnosis("C0400 Activate configuration mode")["kind"], "command")
        self.assertEqual(d.diagnosis("")["number"], "")

    def test_command_status(self):
        self.assertEqual([d.command_status(s) for s in (0, 7, 3, 15, 1)],
                         ["idle", "busy", "done", "error", "interrupted"])

    def test_catalog_from_the_manual(self):
        cat = d.catalog()
        self.assertGreater(len(cat["names"]), 900)
        self.assertEqual(cat["names"]["S-0-0099.0.0"], "Class 1 diagnostics: C0500 Reset command")
        self.assertEqual(cat["names"]["P-0-0115.0.0"], "Axis state machine: Status word, axis")
        titles = [f["title"] for f in cat["folders"]]
        self.assertIn("Motor, drive mechanics, measuring systems", titles)
        self.assertTrue(all(f["children"] for f in cat["folders"]))


class CoreTest(unittest.TestCase):

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.bus = FakeBus()
        self.core = Core(os.path.join(self.dir.name, app.NAME), self.bus, log=lambda m: None)

    def tearDown(self):
        self.core.stop()
        self.dir.cleanup()

    def test_config(self):
        self.assertEqual(self.core.config["status_ms"], 1000)
        self.assertEqual(self.core.update_config({"values_ms": 500})["values_ms"], 500)
        for bad in ({"status_ms": 10}, {"status_ms": "1"}, {"other": 1}):
            with self.assertRaises(ConfigError):
                self.core.update_config(bad)

    def test_drives_and_axes(self):
        drives = self.core.drives("t")
        self.assertEqual([x["id"] for x in drives], ["XCS-7260109033456", "XMD-7260207098639"])
        xmd = drives[1]
        self.assertEqual([a["name"] for a in xmd["axes"]], ["Axis 1", "Axis 2"])
        self.assertEqual((xmd["deviceType"], xmd["interface"], xmd["address"], xmd["commProtocol"]),
                         ("XMD2", "eoe0", "172.31.254.2", "SIP"))
        self.assertEqual((xmd["axes"][0]["hardware"], xmd["axes"][0]["firmware"], xmd["axes"][0]["ethercat"]),
                         ("XMD2-W0016", "AXS-V-0610", "1009"))

    def test_no_drive_connect(self):
        self.bus.drives = None
        self.bus.browse = lambda a: (_ for _ in ()).throw(BusError("browse: DL_INVALID_ADDRESS", "DL_INVALID_ADDRESS"))
        with self.assertRaises(BusError) as cm:
            self.core.drives("t")
        self.assertIn("DRIVE Connect", str(cm.exception))

    def test_status(self):
        st = self.core.status("t", *XCS)
        self.assertEqual((st["state"], st["mode"], st["error"]), ("AF", "OM", False))
        st = self.core.status("t", *XMD1)
        self.assertEqual((st["state"], st["mode"]), ("bb", "PM"))
        st = self.core.status("t", *XMD2)
        self.assertEqual((st["diagnosis"]["number"], st["diagnosis"]["kind"], st["error"]), ("F2028", "error", True))

    def test_read_params_with_names_units_and_errors(self):
        p = self.core.read_params("t", *XCS, ["P-0-0001", "S-0-0051", "S-0-9999"])
        self.assertEqual((p[0]["idn"], p[0]["value"], p[0]["unit"], p[0]["min"]), ("P-0-0001.0.0", "4000", "Hz", "4000"))
        self.assertEqual(p[1]["name"], "Encoder actual values ENC_1: Position")
        self.assertTrue(p[1]["attribute"]["readonly"])
        self.assertEqual(p[2]["code"], "DL_INVALID_ADDRESS")
        self.assertEqual((p[1]["unit"], p[1]["min"]), ("\u00b0", ""))          # "--" and padding removed
        diag = self.core.read_params("t", *XMD2, ["S-0-0095"])[0]
        self.assertFalse(diag["list"])                                       # a text, not a list
        with self.assertRaises(ValueError):
            self.core.read_params("t", *XCS, ["nonsense"])

    def test_write_and_protection(self):
        self.assertEqual(self.core.write_param("t", *XMD1, "P-0-0001", 8000)["value"], "8000")     # PM: allowed
        with self.assertRaises(BusError):
            self.core.write_param("t", *XCS, "P-0-0001", "8000")                                    # OM: protected
        with self.assertRaises(BusError) as cm:
            self.core.write_param("t", *XMD1, "P-0-0001", "99999")                                  # above max
        self.assertEqual(cm.exception.code, "DL_INVALID_VALUE")
        with self.assertRaises(ValueError):
            self.core.write_param("t", *XMD1, "P-0-0001", {"x": 1})

    def test_clear_error_runs_the_command_and_clears_it(self):
        r = self.core.clear_error("t", *XMD2)
        self.assertEqual(r["result"], "done")
        self.assertEqual(self.core.status("t", *XMD2)["diagnosis"]["kind"], "status")
        self.assertEqual(self.bus.drives[XMD2[0]]["axes"][XMD2[1]].params[d.CLEAR_ERROR]["data"], "0b0000.0000.0000.0000")

    def test_mode_command(self):
        self.assertEqual(self.core.run_command("t", *XMD1, d.MODE_COMMANDS["OM"])["result"], "done")
        self.assertEqual(self.core.status("t", *XMD1)["mode"], "OM")

    def test_search(self):
        found = self.core.search("t", *XCS, "switching frequency")
        self.assertIn("P-0-0001.0.0", found)
        self.assertEqual(self.core.search("t", *XCS, "p-0-1")[0], "P-0-0001.0.0")
        self.assertEqual(self.core.search("t", *XCS, ""), [])
        self.assertNotIn("P-0-0001.0.0", self.core.search("t", *XCS, "16000"))
        self.core.read_params("t", *XCS, ["P-0-0001"])
        self.assertIn("P-0-0001.0.0", self.core.search("t", *XCS, "16000") or self.core.search("t", *XCS, "4000"))

    def test_axis_name_from_s_0_1302_0_3(self):
        names = lambda: {(drv["id"], a["id"]): a["name"] for drv in self.core.drives("t") for a in drv["axes"]}
        self.assertEqual(names()[XMD1], "Axis 1")                          # "default" -> Axis N
        self.core.write_param("t", *XMD1, "S-0-1302.0.3", "Swivel axis")
        self.assertEqual(names()[XMD1], "Swivel axis")                     # shown at once (cache dropped)
        ax = [a for drv in self.core.drives("t") for a in drv["axes"] if (drv["id"], a["id"]) == XMD1][0]
        self.assertEqual((ax["defaultName"], ax["customName"]), ("Axis 1", "Swivel axis"))

    def test_search_ranks_the_idn_first(self):
        # the AT list S-0-0016 holds "S-0-0051": the parameter itself comes first anyway, then IDNs, names, values
        self.core.read_params("t", *XCS, ["S-0-0016", "S-0-0024"])
        found = self.core.search("t", *XCS, "S-0-0051")
        self.assertEqual(found[0], "S-0-0051.0.0")
        holders = [i for i in ("S-0-0016.0.0", "S-0-0024.0.0") if i in found]
        self.assertTrue(holders, found)
        self.assertTrue(all(found.index(h) > found.index("S-0-0051.0.0") for h in holders))
        self.assertEqual(self.core.search("t", *XCS, "s-0-51")[0], "S-0-0051.0.0")

    def test_read_all_in_background(self):
        job = self.core.read_all("t", *XCS)
        self.assertEqual(job["state"], "running")
        for _ in range(100):
            if self.core.read_all_status(*XCS)["state"] == "done":
                break
            time.sleep(0.05)
        st = self.core.read_all_status(*XCS)
        from app.fake import UNKNOWN_RESULT       # the parameters the XCS2 doesn't answer (0x90031001)
        self.assertEqual((st["state"], st["done"], st["errors"]), ("done", st["total"], len(UNKNOWN_RESULT)))
        self.assertEqual(st["cached"], st["total"] - len(UNKNOWN_RESULT))

    def test_bad_path_segments(self):
        for drv, sub in (("../x", "subdevice-0"), ("a/b", "s"), ("", "s")):
            with self.assertRaises(ValueError):
                self.core.status("t", drv, sub)


class ParallelReadTest(unittest.TestCase):
    """DRIVE Connect answers one parameter in ~40 ms; 25 reads must not take 25 x 40 ms."""

    def test_reads_run_in_parallel(self):
        import contextlib

        class SlowBus:
            active = 0
            peak = 0
            lock = threading.Lock()

            def __init__(self, fake):
                self.fake = fake

            @contextlib.contextmanager
            def session(self, token=""):
                yield self

            def read(self, address):
                with SlowBus.lock:
                    SlowBus.active += 1
                    SlowBus.peak = max(SlowBus.peak, SlowBus.active)
                time.sleep(0.05)
                try:
                    return self.fake.read(address)
                finally:
                    with SlowBus.lock:
                        SlowBus.active -= 1

            def is_connected(self):
                return True

        fake = FakeBus()
        with tempfile.TemporaryDirectory() as tmp:
            core = Core(tmp, fake, log=lambda m: None, read_buses=[SlowBus(fake) for _ in range(8)])
            idns = d.catalog()["folders"][0]["children"][0]["idns"][:8] + ["P-0-0001", "S-0-0095", "P-0-0115",
                                                                          "S-0-0424", "S-0-0051", "S-0-0040"]
            idns = (idns * 2)[:25]
            t = time.monotonic()
            out = core.read_params("t", *XCS, idns)
            took = time.monotonic() - t
            core.stop()
        self.assertEqual([p["idn"] for p in out], [d.normalize_idn(i) for i in idns])     # order kept
        self.assertGreaterEqual(SlowBus.peak, 4)
        self.assertLess(took, 0.6, f"25 reads took {took:.2f} s")


class WebTest(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.TemporaryDirectory()
        web.core = Core(cls.dir.name, FakeBus(), log=lambda m: None)
        web.RequestHandler.www_dir = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "www")
        cls.server = TcpServer(("127.0.0.1", 0), web.RequestHandler)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.base = f"http://127.0.0.1:{cls.server.server_address[1]}"
        cls.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        web.core.stop()
        cls.dir.cleanup()

    def call(self, method, path, body=None, token="dev"):
        data = None if body is None else json.dumps(body).encode()
        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = "Bearer " + token
        req = urllib.request.Request(self.base + BASE + "/api/v1" + path, data=data, method=method, headers=headers)
        try:
            with self.opener.open(req, timeout=10) as r:
                return r.status, json.loads(r.read() or b"null")
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"null")

    def test_page_and_framework_files_are_served(self):
        for path in ("/", "/framework/ctrlx.js", "/framework/base.css", "/app.js", "/views.js", "/style.css"):
            with self.opener.open(self.base + BASE + path, timeout=5) as r:
                self.assertEqual(r.status, 200, path)

    def test_drives_need_a_token(self):
        self.assertEqual(self.call("GET", "/drives", token="")[0], 401)
        status, drives = self.call("GET", "/drives")
        self.assertEqual((status, len(drives)), (200, 2))

    def test_catalog(self):
        status, cat = self.call("GET", "/catalog")
        self.assertEqual(status, 200)
        self.assertIn("folders", cat)

    def test_axis_routes(self):
        ax = "/axes/XMD-7260207098639/subdevice-0"
        self.assertEqual(self.call("GET", ax + "/status")[1]["mode"], "PM")
        self.assertIn("P-0-0001.0.0", self.call("GET", ax + "/idns")[1])
        status, params = self.call("GET", ax + "/params?idns=P-0-0001,S-0-0095")
        self.assertEqual((status, params[0]["value"]), (200, "4000"))
        status, p = self.call("PUT", ax + "/params/P-0-0001", {"value": "6000"})
        self.assertEqual((status, p["value"]), (200, "6000"))
        self.assertEqual(self.call("PUT", ax + "/params/P-0-0001", {"value": "1"})[0], 502)       # below min
        self.assertEqual(self.call("PUT", ax + "/params/P-0-0001", {})[0], 400)
        self.assertEqual(self.call("GET", ax + "/search?q=switching")[0], 200)
        self.assertEqual(self.call("POST", ax + "/commands/S-0-0099")[1]["result"], "done")
        self.assertEqual(self.call("GET", ax + "/read-all")[1]["state"], "idle")

    def test_clear_error_route(self):
        ax = "/axes/XMD-7260207098639/subdevice-1"
        self.assertEqual(self.call("POST", ax + "/clear-error")[1]["result"], "done")

    def test_unknown_axis(self):
        status, body = self.call("GET", "/axes/NOPE-1/subdevice-0/params?idns=S-0-0095")
        self.assertEqual(status, 200)
        self.assertEqual(body[0]["code"], "DL_INVALID_ADDRESS")
        self.assertEqual(self.call("GET", "/axes/NOPE-1/subdevice-0/idns")[0], 502)


class DriveConnectBusTest(unittest.TestCase):

    def test_read_out_type_is_used_as_read_type(self):
        """DRIVE Connect 4.6.3 gives only readOutType; the baseline client needs readType."""
        from unittest import mock
        from app import dlbus
        refs = {"references": {"readOutType": "types/drive/ParameterDetails"}}
        with mock.patch.object(dlbus.DatalayerBus, "metadata", lambda self, a: {"references": dict(refs["references"])}):
            bus = dlbus.DriveConnectBus.__new__(dlbus.DriveConnectBus)
            self.assertEqual(bus.metadata("x")["references"]["readType"], "types/drive/ParameterDetails")


if __name__ == "__main__":
    unittest.main()


class MigrationTest(unittest.TestCase):
    """0.10 rename drive-engineering -> drives: the old app data is copied once."""

    def test_copies_once_and_keeps_existing(self):
        import tempfile
        from app.main import migrate_from_old_name
        with tempfile.TemporaryDirectory() as tmp:
            old, new = os.path.join(tmp, "drive-engineering"), os.path.join(tmp, "drives")
            os.makedirs(os.path.join(old, "recordings"))
            for name, text in (("parsets.json", "{}"), ("autotune.json", "old"), ("recordings/r1.json", "{}")):
                with open(os.path.join(old, name), "w") as f:
                    f.write(text)
            os.makedirs(new)
            with open(os.path.join(new, "autotune.json"), "w") as f:
                f.write("new")                                      # already there: kept
            migrate_from_old_name(new, lambda *a: None)
            self.assertTrue(os.path.isfile(os.path.join(new, "parsets.json")))
            self.assertTrue(os.path.isfile(os.path.join(new, "recordings", "r1.json")))
            with open(os.path.join(new, "autotune.json")) as f:
                self.assertEqual(f.read(), "new")
            os.remove(os.path.join(new, "parsets.json"))
            migrate_from_old_name(new, lambda *a: None)              # only once
            self.assertFalse(os.path.exists(os.path.join(new, "parsets.json")))
