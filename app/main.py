# SPDX-License-Identifier: MIT

"""Drive Engineering: Drive engineering in the browser via the DRIVE Connect app

In the snap: UI at https://<ctrlx>/drive-engineering, configuration in the app data of the active
configuration (drive-engineering/config.json), Data Layer nodes under drive-engineering/...

Development with a simulated ctrlX:  DRIVE_ENGINEERING_FAKE=1 python3 -m app.main
                                     -> http://127.0.0.1:12796/drive-engineering/?token=dev
(more settings in app/framework/runtime.py)
"""

import os

import app
from app import web
from app.core import Core
from app.fake import FakeBus
from app.framework.runtime import Runtime

SRC = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def main():
    rt = Runtime(app.NAME, env=app.ENV, port=app.PORT, src=SRC)
    data_dir = rt.data_dir()
    if not data_dir:
        return                                   # stopped while waiting for the active configuration
    dl = rt.start_datalayer(fake=FakeBus)
    rt.at_stop(dl.close)

    from app.dlbus import attach
    user_bus, background_bus = attach(dl)          # DRIVE Connect's nodes need readOutType (app/dlbus.py)
    core = Core(data_dir, user_bus, log=rt.log, background_bus=background_bus)   # background reads never get a user token
    rt.at_stop(core.stop)
    if dl.provider is not None:
        from app.framework.provider import NodeRegistry
        from app.provider import register
        registry = NodeRegistry(dl.provider, app.NAME, log=rt.log)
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
