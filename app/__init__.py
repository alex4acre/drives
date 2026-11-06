# SPDX-License-Identifier: MIT

"""Drive Engineering: Drive engineering in the browser via the DRIVE Connect app"""

# The app's identity (ctrlx-baseline STANDARD.md, "Identity"); everything else is derived from it.
NAME = "drive-engineering"          # snap name = URL /drive-engineering = Data Layer root drive-engineering/ = app data folder drive-engineering/
TITLE = "Drive Engineering"       # sidebar entry
ENV = "DRIVE_ENGINEERING"           # prefix of the development settings: DRIVE_ENGINEERING_FAKE, DRIVE_ENGINEERING_PORT, DRIVE_ENGINEERING_DATA, ...
PORT = 12796           # TCP port in development (in the snap: the proxy's unix socket)
