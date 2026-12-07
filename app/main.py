# SPDX-License-Identifier: MIT

"""Drive Engineering: Drive engineering in the browser via the DRIVE Connect app

In the snap: UI at https://<ctrlx>/drivesapp, configuration in the app data of the active
configuration (drives/config.json), Data Layer nodes under drives/...

Development with a simulated ctrlX:  DRIVES_FAKE=1 python3 -m app.main
                                     -> http://127.0.0.1:12796/drivesapp/?token=dev
(more settings in app/framework/runtime.py)
"""

import os

import app
from app import web
from app.core import Core
from app.fake import FakeBus
from app.framework.runtime import Runtime

SRC = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


OLD_NAME = "drive-engineering"   # the app's name until 0.10 (user 2026-11-08: renamed to "drives")
MIGRATE = ("parsets.json", "parfiles.json", "autotune.json", "recordings")


def migrate_from_old_name(data_dir, log):
    """Once: copy the old app's data (serial backup sets, the parameter file index, autotune before/after,
    oscilloscope recordings) from <active configuration>/drive-engineering/ when this app's folder doesn't have them.
    The old folder is left as it is. DRIVE Connect's own folder (.par, firmware) is shared and needs nothing."""
    old = os.path.join(os.path.dirname(os.path.abspath(data_dir)), OLD_NAME)
    marker = os.path.join(data_dir, ".migrated-from-" + OLD_NAME)
    if not os.path.isdir(old) or os.path.exists(marker) or os.path.abspath(old) == os.path.abspath(data_dir):
        return
    import shutil
    copied = []
    for name in MIGRATE:
        src, dst = os.path.join(old, name), os.path.join(data_dir, name)
        if not os.path.exists(src) or os.path.exists(dst):
            continue
        try:
            if os.path.isdir(src):
                shutil.copytree(src, dst)
            else:
                shutil.copy2(src, dst)
            copied.append(name)
        except OSError as e:
            log(f"migration from {OLD_NAME}: {name} not copied: {e}")
    try:
        os.makedirs(data_dir, exist_ok=True)
        with open(marker, "w", encoding="utf-8") as f:
            f.write(", ".join(copied) + "\n")
    except OSError:
        pass
    if copied:
        log(f"copied from {old}: {', '.join(copied)}")


def main():
    rt = Runtime(app.NAME, env=app.ENV, port=app.PORT, src=SRC)
    data_dir = rt.data_dir()
    if not data_dir:
        return                                   # stopped while waiting for the active configuration
    migrate_from_old_name(data_dir, rt.log)
    dl = rt.start_datalayer(fake=FakeBus)
    rt.at_stop(dl.close)

    from app.dlbus import attach
    # DRIVE Connect's nodes need readOutType, and parallel reads (app/dlbus.py); background reads never get a user token
    # DRIVE Connect keeps parameter files in its folder of the active configuration; outside the snap a local folder
    par_dir = os.path.join(os.path.dirname(data_dir) if rt.in_snap else data_dir, "DRIVEConnect")
    if dl.fake:
        dl.bus.par_dir = par_dir                 # the fake export/import uses the same folder
        web.RequestHandler.WEBDAV_DIR = par_dir  # and the page's WebDAV uploads / downloads go there
    core = Core(data_dir, log=rt.log, par_dir=par_dir, **attach(dl))
    rt.at_stop(core.stop)
    if dl.provider is not None:
        from app.framework.provider import NodeRegistry
        from app.provider import register
        registry = NodeRegistry(dl.provider, app.DL_ROOT, log=rt.log)
        register(registry, core)
        rt.at_stop(registry.clear)
    core.start()
    rt.log(f"Configuration: {core.settings.path}")

    web.core = core
    web.RequestHandler.www_dir = rt.bundled("www")
    rt.serve(web.RequestHandler)
    rt.every(5, core.settings.reload_if_changed)
    rt.run()


if __name__ == "__main__":
    main()
