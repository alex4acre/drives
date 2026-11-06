#!/usr/bin/env python3
# SPDX-License-Identifier: MIT

"""End-to-end UI check in headless Firefox (tests/framework/uidriver.py), against the simulated ctrlX with DRIVE Connect.

    DRIVE_ENGINEERING_FAKE=1 DRIVE_ENGINEERING_DATA=<a folder that doesn't exist yet> python3 -m app.main   # a FRESH backend each run
    /snap/bin/firefox.geckodriver --port 4444
    python3 tests/ui/ui_check.py <screenshot folder>    # with the Firefox snap: a folder under ~/snap/firefox/common

Stop the backend and geckodriver by PID afterwards.
"""

import os
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
import app  # noqa: E402
from tests.framework.uidriver import Browser  # noqa: E402

PORT = int(os.environ.get(app.ENV + "_PORT", app.PORT))
URL = f"http://127.0.0.1:{PORT}/{app.NAME}/"
XCS = "XCS2-7260109033456/subdevice-0"
XMD1 = "XMD2-7260207098639/subdevice-0"
XMD2 = "XMD2-7260207098639/subdevice-1"


def axis(k):
    return f"document.querySelector('[data-axis=\"{k}\"]')"


def enter(b, selector):
    b.js("document.querySelector(arguments[0]).dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}))",
         selector)


b = Browser(screenshots=sys.argv[1] if len(sys.argv) > 1 else None, width=1400, height=860)
try:
    b.open(URL + "?token=dev")
    b.check(b.until("$('conn').classList.contains('ok')"), "connection chip is green")
    b.check(b.until(f"{axis(XCS)} && {axis(XMD1)} && {axis(XMD2)}"), "tree lists 2 drives with 3 axes")
    b.check(b.until(f"document.querySelector('[data-dot=\"{XMD2}\"]').classList.contains('k-error')", 10),
            "axis with F2028 has a red dot")
    b.shot("1-drives")

    # select the enabled XCS axis: status bar AF / OM, folders appear
    b.js(f"{axis(XCS)}.click()")
    b.check(b.until("$('st-state').textContent === 'AF' && $('st-om').classList.contains('on')"), "status bar: AF in OM")
    b.check(b.until("$('st-diag').textContent.includes('A0101')"), "diagnosis A0101 shown")
    b.check(b.until("[...document.querySelectorAll('.tree .label')].some(e => e.textContent === 'All parameters')"),
            "axis folders listed")
    # open Motor, drive mechanics... > first section
    b.js("[...document.querySelectorAll('.tree .label')].find(e => e.textContent.startsWith('Motor, drive')).click()")
    b.check(b.until("[...document.querySelectorAll('.tree .label')].some(e => e.textContent === 'Motor temperature monitoring')"),
            "motor folder opens its sections")
    b.js("[...document.querySelectorAll('.tree .label')].find(e => e.textContent === 'Motor temperature monitoring').click()")
    b.check(b.until("$('view-title').textContent.includes('Motor temperature monitoring')"), "folder opened")
    b.check(b.until("document.querySelectorAll('#params-body tr').length > 5 && !document.querySelector('#params-body tr.loading')"),
            "parameters read")
    b.check(b.js("return [...document.querySelectorAll('#params-body td.idn')].some(e => e.textContent === 'S-0-0383.0.0')"),
            "S-0-0383 (motor temperature) is in the folder")
    b.shot("2-folder")

    # search: actual values move with Live values on
    b.set_value("#search", "S-0-0051")
    b.check(b.until("$('view-title').textContent.startsWith('Search') && document.querySelector('#params-body td.idn')?.textContent === 'S-0-0051.0.0'"),
            "search by IDN")
    first = b.js("return document.querySelector('#params-body td.val').textContent")
    time.sleep(2.5)
    b.check(b.js("return document.querySelector('#params-body td.val').textContent") != first, "live value changes")
    b.set_value("#search", "switching frequency")
    b.check(b.until("[...document.querySelectorAll('#params-body td.idn')].some(e => e.textContent === 'P-0-0001.0.0')"),
            "search by name")
    b.check(b.until("[...document.querySelectorAll('#params-body tr')].find(r => r.cells[0].textContent === 'P-0-0001.0.0')?.querySelector('td.lock svg')"),
            "P-0-0001 shows a lock in OM")
    # writing in OM is refused by the drive
    sel = "#params-body input.value"
    b.js("const r = [...document.querySelectorAll('#params-body tr')].find(r => r.cells[0].textContent === 'P-0-0001.0.0'); "
         "r.querySelector('input').id = 'p1'")
    b.set_value("#p1", "8000")
    enter(b, "#p1")
    b.check(b.until("!$('banner').hidden && $('banner').textContent.includes('not written') && $('p1').classList.contains('bad')"),
            "write refused in OM, field red")
    b.shot("3-refused")

    # XMD axis 1 in PM: the write takes
    b.set_value("#search", "")
    b.js(f"{axis(XMD1)}.click()")
    b.check(b.until("$('st-state').textContent === 'bb' && $('st-pm').classList.contains('on')"), "status bar: bb in PM")
    b.check(b.js("return document.querySelectorAll('#params-body tr').length") == 0, "old axis's rows are gone")
    b.set_value("#search", "P-0-0001")
    b.check(b.until("$('view-title').textContent.startsWith('Search') && "
                    "document.querySelector('#params-body td.idn')?.textContent === 'P-0-0001.0.0' && "
                    "document.querySelector('#params-body input.value')"), "P-0-0001 editable in PM")
    b.js("document.querySelector('#params-body input.value').id = 'p1'")
    b.set_value("#p1", "8000")
    enter(b, "#p1")
    b.check(b.until("$('banner').classList.contains('ok') && $('banner').textContent.startsWith('P-0-0001.0.0 written: 8000')"),
            "written in PM")
    b.check(b.until("document.querySelector('#params-body input.value').value === '8000'"), "value read back")

    # XMD axis 2: error, Clear error
    b.set_value("#search", "")
    b.js(f"{axis(XMD2)}.click()")
    b.check(b.until("$('st-diag').classList.contains('k-error') && $('st-diag').textContent.includes('F2028')"),
            "F2028 in the status bar")
    b.shot("4-error")
    b.click("#clear-error")
    b.check(b.until("$('banner').classList.contains('ok') && $('banner').textContent.includes('Clear error done')"),
            "Clear error done")
    b.check(b.until("$('st-diag').classList.contains('k-status')"), "diagnosis back to a status message")

    # All parameters + Read all
    b.js("[...document.querySelectorAll('.tree .label')].filter(e => e.textContent === 'All parameters').pop().click()")
    b.check(b.until("$('view-title').textContent === 'All parameters' && !$('pager').hidden"), "all parameters, paged")
    b.click("#read-all")
    b.check(b.until("$('read-all-state').textContent.includes('read')", 15), "read all parameters finished")

    missing = b.js("""return [...document.querySelectorAll('button, input, select, .chip, .state, .diag, .mode')]
        .filter(e => e.offsetParent !== null && !e.closest('[title]'))
        .map(e => e.id || e.textContent.trim().slice(0, 30) || e.outerHTML.slice(0, 60))""")
    b.check(not missing, "every visible button, field and status has a hint " + (str(missing) if missing else ""))
    b.shot("5-all")
finally:
    b.close()
sys.exit(b.finish())
