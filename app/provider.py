# SPDX-License-Identifier: MIT

"""Data Layer nodes of drive-engineering:

  drive-engineering/state      the app state as JSON text (read-only)

The drive data itself stays in the DRIVE Connect app's nodes (devices/drives/...); this app doesn't copy it.
"""


def register(registry, core):
    registry.add("state", "App state (JSON)", "json", core.state)
