# SPDX-License-Identifier: MIT

"""Drives: Drive engineering in the browser via the DRIVE Connect app"""

# The app's identity (ctrlx-baseline STANDARD.md, "Identity"); everything else is derived from it.
NAME = "drives"          # snap name = URL /drives = Data Layer root drives/ = app data folder drives/
TITLE = "Drives"       # sidebar entry
ENV = "DRIVES"           # prefix of the development settings: DRIVES_FAKE, DRIVES_PORT, DRIVES_DATA, ...
PORT = 12796           # TCP port in development (in the snap: the proxy's unix socket)
