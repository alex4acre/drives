# SPDX-License-Identifier: MIT

"""Drives: Drive engineering in the browser via the DRIVE Connect app"""

# The app's identity (ctrlx-baseline STANDARD.md, "Identity"); everything else is derived from it.
NAME = "drives"          # snap name = app data folder drives/ = proxy socket package-run/drives/
# URL and ctrlX menu ids: NOT "drives" - DRIVE Connect 4.6.3 registers proxy url /drives and sidebar/overview id "drives"
# itself (its manifest, read on .22 2026-12-07); with both, ctrlX showed only one app's entry and page. Own name since 0.13.1.
URL = "drivesapp"
# Data Layer root: NOT "drives" - the DRIVE Connect manual (R911417369 §4.4) names "drives" as one of DRIVE Connect's own
# roots; with this app holding drives/ DRIVE Connect lost its drives on .22 (2026-11-09, user). Own name since 0.11.1.
DL_ROOT = "drivesapp"
TITLE = "Drives"       # sidebar entry
ENV = "DRIVES"           # prefix of the development settings: DRIVES_FAKE, DRIVES_PORT, DRIVES_DATA, ...
PORT = 12796           # TCP port in development (in the snap: the proxy's unix socket)
