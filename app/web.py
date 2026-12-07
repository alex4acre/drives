# SPDX-License-Identifier: MIT

"""REST API of drives under /drivesapp/api/v1, and the UI from www/ (routing, errors, bodies,
static files and the active configuration's load/save hooks: app/framework/web.py).

  GET  /state                                     app and Data Layer state
  GET  /config, PATCH /config                     refresh rates
  GET  /catalog                                   parameter names and folders from the manual
  GET  /drives                                    drives and axes from DRIVE Connect
  GET  /axes/<drive>/<sub>/status                 state, mode, diagnosis
  GET  /axes/<drive>/<sub>/idns[?refresh=1]       all IDNs of the axis
  GET  /axes/<drive>/<sub>/params?idns=a,b,...    read parameters (max. 200)
  PUT  /axes/<drive>/<sub>/params/<idn>           {"value": "..."} write, answers the parameter read back
  POST /axes/<drive>/<sub>/commands/<idn>         run a drive command (start, wait, clear)
  POST /axes/<drive>/<sub>/clear-error            C0500 (S-0-0099)
  POST /axes/<drive>/<sub>/load-defaults          {"kind": motor|factory} P-0-4090 + S-0-0262 (C0700 / C0750)
  POST /axes/<drive>/<sub>/reread-motor           PM then OM: the drive reads the motor's encoder memory again
  POST /axes/<drive>/<sub>/scan-encoder           CM, PM, OM: encoder scan (CM -> PM), then the motor's encoder memory
  GET  /axes/<drive>/<sub>/search?q=              IDNs matching IDN, name or last read value
  GET/POST/DELETE /axes/<drive>/<sub>/read-all    status / start / cancel reading all parameters in the background
  GET  /parfiles                                  parameter files in DRIVE Connect's folder (active configuration)
  POST /axes/<drive>/<sub>/backup                 {"name", "kind": all|backup|modified} save the axis to a file
  POST /axes/<drive>/<sub>/load                   {"name", "set": 0..2} load a file into the axis
  GET  /axes/<drive>/<sub>/parjob                 state of the last backup / load of the axis
  GET/POST /axes/<drive>/<sub>/setup             setup mode (easy startup, C4700): state / {"active": true|false}
  POST /axes/<drive>/<sub>/setup/power            {"on": true|false} drive enable in setup mode (P-0-0120)
  POST /axes/<drive>/<sub>/jog                    {"direction": "+"|"-"|"stop"}; repeat every 200 ms while held
  POST /axes/<drive>/<sub>/step                   {"distance": n} relative move from the actual position
  GET/POST/DELETE /axes/<drive>/<sub>/autotune    C1800: last result / start {"enable": bool} / cancel
  POST /axes/<drive>/<sub>/autotune/undo          write the values from before the last autotune back
  GET  /serial                                    serial commissioning: the running / last job
  GET  /parsets                                   parameter sets made by serial backups
  POST /serial/backup                             {"axes": [{drive, sub, label}], "name", "kind": backup|all} as a set
  POST /serial/restore                            {"items": [{drive, sub, label, file}], "set": 0..2} all at once
  GET  /firmware-files                            *.fwa / *.ibf in DRIVE Connect's folder (uploads: ctrlX WebDAV)
  POST /serial/firmware                           {"items": [{drive, file}], "restart": auto|manual} all at once
  POST /axes/<drive>/<sub>/reboot                 C6400: restarts the whole drive (a serial "restart" job)
  POST /serial/restart                            {"drives": [...]} C6400 after a manual-restart download
  GET  /recordings, POST /recordings              saved oscilloscope recordings (app data)
  GET  /recordings/<name>
  GET  /scope, POST /scope, DELETE /scope         multi-axis oscilloscope: state / start (app/scope.py validate) / stop
  POST /scope/trigger                             "Trigger now" of a recording with the manual trigger
  GET  /scope/recording                           the last finished recording (version 2, aligned on the lead's trigger)
"""

import os
from urllib.parse import unquote, urlparse

import app
from app import drive
from app.framework.web import ApiHandler

core = None          # set by main

AXIS = r"/axes/([^/]+)/([^/]+)"


class RequestHandler(ApiHandler):
    BASE = "/" + app.URL
    VIEWS = ("/scope", "/serial")   # oscilloscope window, serial commissioning (own sidebar entries: ctrlX tells them apart by path)
    ROUTES = [
        ("GET", r"/state", "get_state"),
        ("GET", r"/config", "get_config"),
        ("PATCH", r"/config", "patch_config"),
        ("GET", r"/catalog", "get_catalog"),
        ("GET", r"/drives", "get_drives"),
        ("GET", AXIS + r"/status", "get_status"),
        ("GET", AXIS + r"/idns", "get_idns"),
        ("GET", AXIS + r"/params", "get_params"),
        ("PUT", AXIS + r"/params/([^/]+)", "put_param"),
        ("POST", AXIS + r"/commands/([^/]+)", "post_command"),
        ("POST", AXIS + r"/clear-error", "post_clear_error"),
        ("POST", AXIS + r"/reboot", "post_reboot"),
        ("POST", AXIS + r"/load-defaults", "post_load_defaults"),
        ("POST", AXIS + r"/reread-motor", "post_reread_motor"),
        ("POST", AXIS + r"/scan-encoder", "post_scan_encoder"),
        ("GET", AXIS + r"/search", "get_search"),
        ("GET", AXIS + r"/read-all", "get_read_all"),
        ("POST", AXIS + r"/read-all", "post_read_all"),
        ("DELETE", AXIS + r"/read-all", "delete_read_all"),
        ("GET", r"/parfiles", "get_parfiles"),
        ("POST", AXIS + r"/backup", "post_backup"),
        ("POST", AXIS + r"/load", "post_load"),
        ("GET", AXIS + r"/parjob", "get_parjob"),
        ("GET", AXIS + r"/setup", "get_setup"),
        ("POST", AXIS + r"/setup", "post_setup"),
        ("POST", AXIS + r"/setup/power", "post_power"),
        ("POST", AXIS + r"/jog", "post_jog"),
        ("POST", AXIS + r"/step", "post_step"),
        ("GET", AXIS + r"/autotune", "get_autotune"),
        ("POST", AXIS + r"/autotune", "post_autotune"),
        ("DELETE", AXIS + r"/autotune", "delete_autotune"),
        ("POST", AXIS + r"/autotune/undo", "post_autotune_undo"),
        ("GET", AXIS + r"/compare", "get_compare"),
        ("POST", AXIS + r"/compare", "post_compare"),
        ("DELETE", AXIS + r"/compare", "delete_compare"),
        ("GET", r"/projects", "get_projects"),
        ("POST", r"/projects", "post_project"),
        ("GET", r"/projects/([^/]+)", "get_project"),
        ("DELETE", r"/projects/([^/]+)", "delete_project"),
        ("POST", r"/projects/([^/]+)/load", "post_project_load"),
        ("GET", r"/serial", "get_serial"),
        ("GET", r"/parsets", "get_parsets"),
        ("POST", r"/serial/backup", "post_serial_backup"),
        ("POST", r"/serial/restore", "post_serial_restore"),
        ("GET", r"/firmware-files", "get_firmware_files"),
        ("POST", r"/serial/firmware", "post_serial_firmware"),
        ("POST", r"/serial/restart", "post_serial_restart"),
        ("GET", r"/recordings", "get_recordings"),
        ("POST", r"/recordings", "post_recording"),
        ("GET", r"/recordings/([^/]+)", "get_recording"),
        ("GET", r"/scope", "get_scope"),
        ("POST", r"/scope", "post_scope"),
        ("DELETE", r"/scope", "delete_scope"),
        ("POST", r"/scope/trigger", "post_scope_trigger"),
        ("GET", r"/scope/recording", "get_scope_recording"),
    ]

    # The page uploads / downloads parameter and firmware files over the ctrlX solutions WebDAV share (user: ctrlX
    # standard processes): /solutions/webdav/appdata/DRIVEConnect/<file>. With the simulated ctrlX (WEBDAV_DIR set by
    # main) this server answers GET, PUT and DELETE on that path itself; on a ctrlX the proxy sends it to the solutions service.
    WEBDAV = "/solutions/webdav/appdata/DRIVEConnect/"
    WEBDAV_DIR = None

    def dispatch(self, method: str):
        path = urlparse(self.path).path
        if self.WEBDAV_DIR and path.startswith(self.WEBDAV) and method in ("GET", "PUT", "DELETE"):
            return self.fake_webdav(method, unquote(path[len(self.WEBDAV):]))
        return super().dispatch(method)

    def fake_webdav(self, method, name):
        self._body_read = False
        if not name or "/" in name or name.startswith("."):
            return self.send_bytes(404, b"not found", "text/plain")
        p = os.path.join(self.WEBDAV_DIR, name)
        if method == "DELETE":
            if not os.path.isfile(p):
                return self.send_bytes(404, b"not found", "text/plain")
            os.remove(p)
            return self.send_bytes(204, b"", "text/plain")
        if method == "PUT":
            data = self.read_body(200 * 1024 * 1024)
            os.makedirs(self.WEBDAV_DIR, exist_ok=True)
            existed = os.path.exists(p)
            with open(p, "wb") as f:
                f.write(data)
            return self.send_bytes(204 if existed else 201, b"", "text/plain")
        if not os.path.isfile(p):
            return self.send_bytes(404, b"not found", "text/plain")
        with open(p, "rb") as f:
            return self.send_bytes(200, f.read(), "application/octet-stream")

    def get_state(self):
        self.send_json(200, core.state())

    def get_config(self):
        self.send_json(200, core.config)

    def patch_config(self):
        self.send_json(200, core.update_config(self.read_json()))

    def get_catalog(self):
        self.send_json(200, drive.catalog())

    def get_drives(self):
        self.send_json(200, core.drives(self.token()))

    def get_status(self, drv, sub):
        self.send_json(200, core.status(self.token(), drv, sub))

    def get_idns(self, drv, sub):
        self.send_json(200, core.idns(self.token(), drv, sub, refresh=self.q("refresh") == "1"))

    def get_params(self, drv, sub):
        idns = [i for i in self.q("idns").split(",") if i.strip()]
        self.send_json(200, core.read_params(self.token(), drv, sub, idns))

    def put_param(self, drv, sub, idn):
        body = self.read_json()
        if "value" not in body:
            raise ValueError('{"value": ...} is needed')
        self.send_json(200, core.write_param(self.token(), drv, sub, idn, body["value"]))

    def post_command(self, drv, sub, idn):
        self.send_json(200, core.run_command(self.token(), drv, sub, idn))

    def post_clear_error(self, drv, sub):
        self.send_json(200, core.clear_error(self.token(), drv, sub))

    def post_reboot(self, drv, sub):
        self.send_json(202, core.reboot(self.token(), drv, sub))

    def post_load_defaults(self, drv, sub):
        self.send_json(200, core.load_defaults(self.token(), drv, sub, self.read_json().get("kind", "")))

    def post_reread_motor(self, drv, sub):
        self.send_json(200, core.reread_motor(self.token(), drv, sub))

    def post_scan_encoder(self, drv, sub):
        self.send_json(200, core.scan_encoder(self.token(), drv, sub))

    def get_search(self, drv, sub):
        self.send_json(200, core.search(self.token(), drv, sub, self.q("q")))

    def get_read_all(self, drv, sub):
        self.send_json(200, core.read_all_status(drv, sub))

    def post_read_all(self, drv, sub):
        self.send_json(200, core.read_all(self.token(), drv, sub))

    def delete_read_all(self, drv, sub):
        self.send_json(200, core.cancel_read_all(drv, sub))

    def get_parfiles(self):
        self.send_json(200, core.parfiles())

    def post_backup(self, drv, sub):
        body = self.read_json()
        self.send_json(202, core.backup(self.token(), drv, sub, body.get("name", ""), body.get("kind", "")))

    def post_load(self, drv, sub):
        body = self.read_json()
        self.send_json(202, core.load(self.token(), drv, sub, body.get("name", ""), body.get("set", 0)))

    def get_parjob(self, drv, sub):
        self.send_json(200, core.parjob(drv, sub))

    def get_projects(self):
        self.send_json(200, core.projects.list())

    def post_project(self):
        b = self.read_json()
        self.send_json(202, core.projects.save(self.token(), b.get("axes"), b.get("name", ""), b.get("kind", "backup")))

    def get_project(self, name):
        self.send_json(200, core.projects.get(name))

    def delete_project(self, name):
        self.send_json(200, core.projects.delete(name))

    def post_project_load(self, name):
        self.send_json(200, core.projects.load(self.token(), name))

    def get_compare(self, drv, sub):
        self.send_json(200, core.compare.get(drv, sub))

    def post_compare(self, drv, sub):
        self.send_json(202, core.compare.start(self.token(), drv, sub, self.read_json()))

    def delete_compare(self, drv, sub):
        self.send_json(200, core.compare.clear(drv, sub))

    def get_setup(self, drv, sub):
        self.send_json(200, core.setup.state(self.token(), drv, sub))

    def post_setup(self, drv, sub):
        active = self.read_json().get("active")
        if not isinstance(active, bool):
            raise ValueError('{"active": true|false} is needed')
        tools = core.setup
        self.send_json(200, (tools.start if active else tools.stop)(self.token(), drv, sub))

    def post_power(self, drv, sub):
        on = self.read_json().get("on")
        if not isinstance(on, bool):
            raise ValueError('{"on": true|false} is needed')
        self.send_json(200, core.setup.power(self.token(), drv, sub, on))

    def post_jog(self, drv, sub):
        self.send_json(200, core.setup.jog(self.token(), drv, sub, self.read_json().get("direction")))

    def post_step(self, drv, sub):
        self.send_json(200, core.setup.step(self.token(), drv, sub, self.read_json().get("distance")))

    def get_autotune(self, drv, sub):
        core.axis_path(drv, sub)
        self.send_json(200, core.setup.autotune(drv, sub))

    def post_autotune(self, drv, sub):
        self.send_json(202, core.setup.start_autotune(self.token(), drv, sub, self.read_json().get("enable", True)))

    def delete_autotune(self, drv, sub):
        core.axis_path(drv, sub)
        self.send_json(200, core.setup.cancel_autotune(drv, sub))

    def post_autotune_undo(self, drv, sub):
        self.send_json(200, core.setup.undo_autotune(self.token(), drv, sub))

    def get_serial(self):
        self.send_json(200, core.serial.status())

    def get_parsets(self):
        self.send_json(200, core.serial.sets())

    def post_serial_backup(self):
        b = self.read_json()
        self.send_json(202, core.serial.backup(self.token(), b.get("axes"), b.get("name", ""), b.get("kind", "backup")))

    def post_serial_restore(self):
        b = self.read_json()
        self.send_json(202, core.serial.restore(self.token(), b.get("items"), b.get("set", 0)))

    def get_firmware_files(self):
        self.send_json(200, core.serial.firmware_files())

    def post_serial_firmware(self):
        b = self.read_json()
        self.send_json(202, core.serial.firmware(self.token(), b.get("items"), b.get("restart", "auto")))

    def post_serial_restart(self):
        self.send_json(202, core.serial.restart(self.token(), self.read_json().get("drives")))

    def get_recordings(self):
        self.send_json(200, core.recordings())

    def post_recording(self):
        self.send_json(200, core.save_recording(self.read_json()))

    def get_recording(self, name):
        self.send_json(200, core.recording(name))

    def get_scope(self):
        st = core.scope.status()
        st.pop("recording", None)
        self.send_json(200, st)

    def post_scope(self):
        self.send_json(202, core.scope.start(self.read_json()))

    def delete_scope(self):
        self.send_json(200, core.scope.stop())

    def post_scope_trigger(self):
        self.send_json(200, core.scope.trigger())

    def get_scope_recording(self):
        rec = core.scope.status().get("recording")
        if rec is None:
            raise ValueError("no recording yet")
        self.send_json(200, rec)

    # --- active configuration --------------------------------------------------------------------

    def configuration_loaded(self):
        core.settings.reload_if_changed()
