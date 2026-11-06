# Drive Engineering

Drive engineering in the browser via the DRIVE Connect app: a browser version of ctrlX DRIVE Engineering's
layout (status bar, device tree, parameter editor) for ctrlX DRIVE / IndraDrive drives on the ctrlX CORE.

**Data path:** this app -> Data Layer `devices/drives/...` (the **DRIVE Connect** app, R911417369) -> S/IP over
`eoe0` (EtherCAT master, EoE) -> drive. The app makes no drive connection of its own; DRIVE Connect must be
installed, and the EtherCAT master and drives must be in PreOP or higher.

**Stage 1 (0.1.x):** drives/axes tree with the parameter folders of the AXS-V-06 functions manual, status bar
(bb/Ab/AF/AH from P-0-0115, CM/PM/OM from S-0-0424, diagnosis S-0-0095), Clear error (C0500, S-0-0099), parameter
table with in-place writes (no confirm: a write takes effect at once), command Run buttons, search by IDN/name/value,
"Read all parameters" in the background.

**Not yet confirmed on a device** (the fake follows the manual's examples): how DRIVE Connect writes binary values
as text, the dataState of commands, the S-0-0424 bits (CM/PM/OM), the error a refused write gives.

`app/data/params.json` (names and folders) is generated from the manual: `tools/gen_params.py` (see its header).

A ctrlX CORE app (snap, core24, Python 3.12 in the snap), made from ctrlx-baseline (version in `.baseline`).

- **Web UI / REST:** `https://<ctrlx>/drive-engineering` (sidebar entry "Drive Engineering"); REST under `/drive-engineering/api/v1`, protected by the ctrlX proxy (bearer token).
- **Data Layer:** `drive-engineering/state` (JSON string). Drive data stays in DRIVE Connect's `devices/drives/...`.
- **Configuration:** refresh rates (`status_ms`, `values_ms`) in `drive-engineering/config.json` in the app data of the active configuration (Settings → Manage app data); saved with ctrlX configurations and backups.

## Layout

| Path | What |
| --- | --- |
| `app/__init__.py` | the app's identity: name, title, environment prefix, development port |
| `app/main.py` | start-up: app data folder, Data Layer (or the fake), nodes, web server |
| `app/core.py` | DRIVE Connect access: drives, status, parameters, commands, search, read-all job |
| `app/drive.py` | drive facts: Sercos attribute, axis state, diagnosis, command status; names/folders from `app/data/params.json` |
| `app/provider.py` | the app's own Data Layer nodes |
| `app/fake.py` | the simulated DRIVE Connect: two drives (XCS2 in AF/OM, XMD2 with an axis in PM and one with F2028) |
| `app/web.py` | REST routes |
| `app/framework/`, `www/framework/`, `tests/framework/` | **ctrlx-baseline framework: don't edit here** (change ctrlx-baseline, then `check.py --sync-framework`) |
| `www/` | the UI (plain HTML/JS/CSS, no build step) |
| `configs/package-assets/drive-engineering.package-manifest.json` | proxy mapping, sidebar menu, app data folder, configuration load/save hooks |
| `snap/snapcraft.yaml` | snap definition; `deps` part = third-party libraries only, so code-only rebuilds are fast |
| `deb/` | the ctrlx-datalayer .deb whose `libcomm_datalayer.so` is bundled |

## Develop

    DRIVE_ENGINEERING_FAKE=1 python3 -m app.main          # http://127.0.0.1:12796/drive-engineering/?token=dev
    python3 -m unittest -q                       # unit tests against the fake (app + framework)
    python3 tests/ui/ui_check.py <folder>        # headless Firefox check (see the file for set-up)
    ctrlx-baseline/tools/dl_container.sh check . # real Data Layer library (Ubuntu 24.04 container)

## Check, build and install

    ctrlx-baseline/tools/check.py .              # against the baseline (build.sh runs it too)
    ctrlx-baseline/tools/build.sh amd64          # ctrlX COREvirtual; arm64 for ctrlX CORE X3/X5/X7 (foreground)

Bump `version` in `snap/snapcraft.yaml` and `pyproject.toml` for every build you install.
Install: ctrlX web UI → Settings → Apps → enable "Allow installation from unknown source" → Install from file.
Logs: `sudo snap logs -f drive-engineering` over SSH (app output does not always reach the web Logbook).
