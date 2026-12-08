#!/usr/bin/env python3
# SPDX-License-Identifier: MIT

"""End-to-end UI check in headless Firefox (tests/framework/uidriver.py), against the simulated ctrlX with DRIVE Connect.

    DRIVES_FAKE=1 DRIVES_DATA=<a folder that doesn't exist yet> python3 -m app.main   # a FRESH backend each run
    /snap/bin/firefox.geckodriver --port 4444
    python3 tests/ui/ui_check.py <screenshot folder>    # with the Firefox snap: a folder under ~/snap/firefox/common

Stop the backend and geckodriver by PID afterwards.
"""

import json
import os
import sys
import time
import urllib.request

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
import app  # noqa: E402
from tests.framework.uidriver import Browser  # noqa: E402

PORT = int(os.environ.get(app.ENV + "_PORT", app.PORT))
URL = f"http://127.0.0.1:{PORT}/{app.URL}/"
XCS = "XCS-7260109033456/subdevice-0"
XMD1 = "XMD-7260207098639/subdevice-0"
XMD2 = "XMD-7260207098639/subdevice-1"


def axis(k):
    return f"document.querySelector('[data-axis=\"{k}\"]')"


def radio(legend, label):
    """JS expression: the radio/check input labelled label in the framed group legend (None if missing)."""
    return ("(() => { const f = [...document.querySelectorAll('fieldset.gb')].find(f => f.querySelector('legend').textContent === '%s');"
            " const l = f && [...f.querySelectorAll('label.de-radio')].find(l => l.textContent.trim() === '%s');"
            " return l ? l.querySelector('input') : null; })()" % (legend, label))


def enter(b, selector):
    b.js("document.querySelector(arguments[0]).dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}))",
         selector)


# one layout on every page: equal box widths, equal heights per grid row, value columns at the same x, 30 px rows
LAYOUT = """
const gs = [...document.querySelectorAll('#page-body .de-grid > fieldset.gb:not(.wide):not(.folded)')];
const bad = [];
if (new Set(gs.map(g => Math.round(g.getBoundingClientRect().width))).size > 1) bad.push('box widths differ');
const rows = {};
gs.forEach(g => { const r = g.getBoundingClientRect(); (rows[Math.round(r.top)] ??= []).push(Math.round(r.height)); });
if (Object.values(rows).some(h => new Set(h).size > 1)) bad.push('box heights differ in a row');
const xs = new Set([...document.querySelectorAll('#page-body table.de-t td.de-v')].filter(td => !td.closest('.folded') && td.offsetParent !== null).map(td =>
  Math.round(td.getBoundingClientRect().left - td.closest('fieldset').getBoundingClientRect().left)));
if (xs.size > 1) bad.push('value columns at x ' + [...xs].join('/'));
if ([...document.querySelectorAll('#page-body table.de-t tr')].some(r => r.offsetHeight && r.offsetHeight < 29)) bad.push('row under 30 px');
return bad.join(', ');
"""


def layout(b, name):
    problems = b.js(LAYOUT)
    b.check(problems == "", f"{name}: consistent layout" + (f" ({problems})" if problems else ""))


b = Browser(screenshots=sys.argv[1] if len(sys.argv) > 1 else None, width=1400, height=860)
try:
    b.open(URL + "?token=dev")
    b.check(b.until("$('conn').classList.contains('ok')"), "connection chip is green")
    b.check(b.until(f"{axis(XCS)} && {axis(XMD1)} && {axis(XMD2)}"), "tree lists 2 drives with 3 axes")
    b.check(b.until(f"document.querySelector('[data-dot=\"{XMD2}\"]').classList.contains('k-error')", 10),
            "axis with F2028 has a red dot")
    # start page: the drives table (DRIVE Connect style)
    b.check(b.until("!$('drives-view').hidden && document.querySelectorAll('#drives-body tr.drow').length === 3"),
            "drives table: 3 axes")
    b.check(b.until("[...document.querySelectorAll('#drives-body tr.drow')].some(r => r.querySelector('.dcell.k-error')?.textContent.includes('F2028'))"),
            "drives table shows F2028 in red")
    b.js("document.querySelector('#drives-body tr.drow .twist').click()")
    b.check(b.until("document.querySelector('#drives-body tr.plate')?.textContent.includes('XCS2-W0007FBN')"),
            "row expands to the type plate")
    b.check(b.js("return document.querySelector('#drives-body tr.plate').textContent.includes('MS2S02')"), "type plate shows the motor")
    b.set_value("#drives-filter", "F2028")
    b.check(b.until("document.querySelectorAll('#drives-body tr.drow').length === 1"), "filter by diagnosis")
    b.set_value("#drives-filter", "")
    b.shot("1-drives")
    # open the XCS overview from the table
    b.js("[...document.querySelectorAll('#drives-body tr.drow')].find(r => r.textContent.includes('XCS-7260109033456')).querySelector('td:nth-child(2) .linkbtn').click()")
    b.check(b.until("!$('page-view').hidden && $('page-title').textContent.startsWith('Overview')"), "axis overview opens")
    # 0.5.1: boxes start folded and a folded box reads nothing; opening one reads its parameters
    b.check(b.until("document.querySelectorAll('#page-body fieldset.gb').length >= 4 && [...document.querySelectorAll('#page-body fieldset.gb')].every(f => f.classList.contains('folded'))"),
            "first visit: every box folded")
    b.js("window.__reads = []; const f0 = window.fetch; window.fetch = (u, o) => { if (String(u).includes('/params?')) window.__reads.push(decodeURIComponent(String(u))); return f0(u, o); }")
    b.js(f"{axis(XCS)}.parentElement.querySelector('.node[data-page=\"overview\"] .label').click()")      # reopen the page
    time.sleep(1.5)
    b.check(b.js("return window.__reads.length") == 0, "folded boxes: no parameter reads")
    b.js("[...document.querySelectorAll('.gb-fold')].find(x => x.textContent === 'Motor and encoder').click()")
    b.check(b.until("[...document.querySelectorAll('#page-body output')].some(x => x.textContent.startsWith('MS2S02-A0BYN'))"), "opened box reads its values")
    b.check(b.js("return window.__reads.length === 1 && window.__reads[0].includes('S-0-0141') && !window.__reads[0].includes('S-0-0383')"),
            "only that box's parameters read")
    b.shot("1a-folded-first")
    # from here on every box opens unless the check folded it itself (stored "1"), so the page checks see the values
    b.js("const g = Storage.prototype.getItem; Storage.prototype.getItem = function (k) { const v = g.call(this, k); return v === null && String(k).startsWith('de-fold:') ? '0' : v; }")
    b.js(f"{axis(XCS)}.parentElement.querySelector('.node[data-page=\"overview\"] .label').click()")
    POS = "[...document.querySelectorAll('table.de-t tr')].find(r => r.querySelector('th')?.textContent === 'Position' && r.querySelector('output.live'))"
    b.check(b.until(POS + "?.querySelector('output').textContent.match(/\\d/)"), "axis overview: live position")
    pos = b.js(f"return {POS}.querySelector('output').textContent")
    time.sleep(2.5)
    b.check(b.js(f"return {POS}.querySelector('output').textContent") != pos, "live position changes")
    b.check(b.until("[...document.querySelectorAll('output.de-out')].some(o => o.textContent.startsWith('In operation, torque on'))"),
            "axis state decoded from P-0-0115")
    b.check(b.until("[...document.querySelectorAll('output.de-out')].some(o => o.textContent.startsWith('XG20 (onboard): ctrlX SENSE'))"), "motor encoder summary")
    b.check(b.js("return document.querySelectorAll('#page-body fieldset.gb .gb-link').length >= 8"), "summary boxes link to their pages")
    b.check(b.js("return [...document.querySelectorAll('#page-body .gb-link')].map(x => x.textContent).join('|').includes('Current limitation')"), "current limitation box")
    b.check(b.until("$('page-body').textContent.includes('Operational')"), "EtherCAT state on the axis overview")
    layout(b, "axis overview")
    b.shot("1c-axis")
    # S-0-0095: the diagnosis text can go on the watchlist (status bar and the Diagnosis row)
    b.js("const e = $('st-diag'); const r = e.getBoundingClientRect(); e.dispatchEvent(new MouseEvent('contextmenu', {clientX: r.left + 5, clientY: r.top + 5, bubbles: true, cancelable: true}))")
    b.check(b.until("$('ctx-watch-add')?.textContent === 'Add S-0-0095 to the watchlist'"), "right-click the diagnosis: S-0-0095")
    b.js("document.body.click()")
    # the drive: device data once, its axes in a table
    b.js("document.querySelector('[data-drive=\"XCS-7260109033456\"]').click()")
    b.check(b.until("$('page-title').textContent.startsWith('Drive') && $('statusbar').hidden"), "drive overview opens, no axis status bar")
    b.check(b.until("[...document.querySelectorAll('#page-body output')].some(x => x.textContent === 'R911426583')"), "type plate: order number")
    b.check(b.until("document.querySelectorAll('#ov-axes tbody tr').length === 1 && document.querySelector('#page-body meter')"), "one axis, supply meters")
    b.check(b.js("return !document.querySelector('#page-body svg:not(.ro-grip svg)')"), "no drawings on the drive overview (grip icons aside)")
    layout(b, "drive overview")
    b.shot("1b-drive")
    b.js("document.querySelector('[data-drive=\"XMD-7260207098639\"]').click()")
    b.check(b.until("document.querySelectorAll('#ov-axes tbody tr').length === 2 && $('page-title').textContent.includes('XMD')"), "two-axis drive: both axes listed")
    b.check(b.until("[...document.querySelectorAll('#ov-axes tbody tr')].every(r => r.cells[1].textContent !== '–' && r.cells[3].textContent !== '…')"), "axes table: state and motor")
    b.check(b.js("return [...document.querySelectorAll('.ov-links .linkbtn')].filter(x => x.textContent.startsWith('Axis 2:')).length === 3"), "per-axis connector links")
    # back: to the XCS drive page, then into an axis from the table and back again
    b.click("#page-back")
    b.check(b.until("$('page-title').textContent.startsWith('Drive') && $('page-title').textContent.includes('XCS')"), "Back: previous page")
    b.js("document.querySelector('#ov-axes tbody tr .linkbtn').click()")
    b.check(b.until("$('page-title').textContent.startsWith('Overview') && !$('statusbar').hidden"), "Axes table opens the axis overview")
    # a page as a list, and Back from the list to the page
    b.js("[...document.querySelectorAll('#page-body > .linkbtn')].find(x => x.textContent.startsWith('Show these parameters as a list')).click()")
    b.check(b.until("!$('params-view').hidden && document.querySelectorAll('#params-body tr').length > 5"), "overview as a list")
    b.click("#list-back")
    b.check(b.until("!$('page-view').hidden && $('page-title').textContent.startsWith('Overview')"), "Back from the list to the page")
    # Scaling dialog in DRIVE Engineering's layout: values of the XCS2 on the X3 (rotary, deg, absolute, motor shaft, rpm, %)
    b.js("[...document.querySelectorAll('.tree .label')].find(e => e.textContent === 'Scaling').click()")
    b.check(b.until("$('page-title').textContent.startsWith('Axis mechanics / scaling')"), "scaling dialog opens")
    b.check(b.until(radio("Scaling type", "Rotary") + "?.checked"), "scaling type: Rotary")
    b.check(b.js("return " + radio("Negation", "No") + ".checked && " + radio("Data reference", "Motor shaft") + ".checked && "
                 + radio("Position data format", "Absolute") + ".checked"), "negation No, motor shaft, absolute")
    b.check(b.js("return " + radio("Position data format", "Modulo") + ".disabled && !$('page-body').querySelector('.de-note').hidden"),
            "locked in OM, with the CM note")
    b.check(b.js("return [...document.querySelectorAll('.de-box')].some(x => x.value === '36000.0000')"), "max. travel range 36000")
    layout(b, "scaling")
    b.shot("1d-scaling")
    b.js("[...document.querySelectorAll('.tab')].find(t => t.textContent === 'Scaling extended').click()")
    b.check(b.until(radio("Velocity scaling", "Preferred scaling") + "?.checked"), "extended tab: velocity preferred scaling")
    b.check(b.js("return " + radio("Torque/force data scaling", "In percent") + ".checked && "
                 + radio("Temperature scaling", "\u00b0C") + ".checked"), "torque in percent, temperature \u00b0C")
    b.check(b.js("return [...document.querySelectorAll('fieldset.gb')].find(f => f.querySelector('legend').textContent === 'Velocity scaling').querySelector('select').selectedOptions[0].textContent === 'rpm'"),
            "velocity unit rpm")
    b.check(b.js("return [...document.querySelectorAll('.de-out')].some(x => x.textContent === '0.0001')"), "position resolution 0.0001")
    layout(b, "extended scaling")
    b.shot("1d2-scaling-ext")
    # XMD axis 1 is in PM: unlocked; Modulo sets bit 7 of S-0-0076 only
    b.js(f"{axis(XMD1)}.click()")
    b.check(b.until("$('st-pm').classList.contains('on')"), "XMD axis 1 in PM")
    own = f"{axis(XMD1)}.parentElement.querySelector('.node[data-page=\"scaling\"]')"
    b.check(b.until(own), "the XMD axis's own Scaling entry is listed")
    b.js(own + ".click()")
    b.check(b.until("$('page-title').textContent.includes('XMD2 \u00b7 Axis 1')"), "scaling of the XMD axis 1 opens")
    b.check(b.until(radio("Position scaling", "Modulo") + " && !" + radio("Position scaling", "Modulo") + ".disabled"), "unlocked in PM")
    b.js(radio("Position scaling", "Modulo") + ".click()")
    b.check(b.until("$('banner').classList.contains('ok') && $('banner').textContent.includes('S-0-0076')"), "Modulo written")
    req = urllib.request.Request(URL + "api/v1/axes/XMD-7260207098639/subdevice-0/params?idns=S-0-0076",
                                 headers={"Authorization": "Bearer dev"})
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=5) as r:
        v = json.loads(r.read())[0]["value"]
    b.check(v == "0b0000.0000.1000.0010", f"S-0-0076 = {v} (bit 7 set, rest kept)")
    b.js("[...document.querySelectorAll('.tab')].find(t => t.textContent === 'Axis mechanics & scaling').click()")
    b.check(b.until(radio("Position data format", "Modulo") + "?.checked"), "first tab shows Modulo too")
    b.shot("1d3-modulo")
    b.js(f"{axis(XCS)}.click()")
    b.check(b.until("$('st-om').classList.contains('on')"), "back on the XCS axis")
    b.js("[...document.querySelectorAll('.tree .label')].find(e => e.textContent === 'Limits').click()")
    VMAX = "[...document.querySelectorAll('table.de-t tr')].find(r => r.querySelector('th')?.title.includes('(S-0-0091)'))?.querySelector('input')"
    b.check(b.until(f"$('page-title').textContent.startsWith('Limits') && {VMAX}?.value && !{VMAX}.readOnly"), "limits dialog opens, S-0-0091 editable")
    b.js(f"const i = {VMAX}; i.id = 'vmax'")
    b.set_value("#vmax", "2000.0000")
    enter(b, "#vmax")
    b.check(b.until("$('banner').classList.contains('ok') && $('banner').textContent.startsWith('S-0-0091.0.0 written: 2000')"),
            "limit written from the dialog")
    layout(b, "limits")
    b.shot("1e-limits")
    b.js("[...document.querySelectorAll('.tab')].find(t => t.textContent === 'Current limitation').click()")
    b.check(b.until("document.querySelectorAll('#page-body meter').length >= 3 && [...document.querySelectorAll('#page-body meter')].every(m => m.value > 0)"),
            "current limitation: meters with values")
    b.check(b.js("return [...document.querySelectorAll('fieldset.gb legend')].some(l => l.textContent === 'Current limitation active by')"),
            "current limitation: status group")
    layout(b, "current limitation")
    b.shot("1f-current")
    b.js("[...document.querySelectorAll('.tree .label')].find(e => e.textContent === 'Master communication').click()")
    b.check(b.until("$('page-title').textContent.startsWith('Master communication')"), "master communication opens")
    b.check(b.until("[...document.querySelectorAll('output.de-out')].some(o => o.textContent === 'Operational (A0007)')"), "EtherCAT state Op")
    b.check(b.until("[...document.querySelectorAll('table.de-t th.mono')].some(th => th.textContent === 'S-0-0047')"), "MDT list shows S-0-0047")
    b.check(b.until("[...document.querySelectorAll('tr.de-st')].find(r => r.querySelector('th').textContent === 'Drive On')?.querySelector('.de-lamp.on')"),
            "control word: Drive On (green lamp)")
    b.check(b.js("return !document.querySelector('tr.de-st.alarm')"), "no communication error shown")
    layout(b, "master communication")
    b.shot("1g-mastercomm")

    # 0.5.0 pages
    def page(name):
        b.js(f"document.querySelector('.tree .node[data-page=\"{name}\"] .label').click()")
    status_on = "[...document.querySelectorAll('tr.de-st')].find(r => r.querySelector('th').textContent === '{}')?.querySelector('.de-lamp.on')"
    page("diagnostics")
    b.check(b.until("$('page-title').textContent.startsWith('Diagnostics')"), "diagnostics opens")
    b.check(b.until(status_on.format("In position")), "class 3: In position")
    b.check(b.until("[...document.querySelectorAll('output.de-out')].some(o => o.textContent === 'None')"), "no class 1 errors")
    layout(b, "diagnostics")
    b.shot("1h-diagnostics")
    # 0.14 drag to rearrange: boxes (pointer events, so mouse and touch), order per page for every axis, kept in this browser
    BOXES = "[...document.querySelectorAll('#page-body fieldset.gb[data-box]')].map(f => f.dataset.box)"
    first = b.js(f"return {BOXES}")
    b.check(len(first) >= 2 and b.js("return document.querySelectorAll('#page-body fieldset.gb legend .ro-grip').length") == len(first),
            "every box has a drag grip")
    b.js("const fs = [...document.querySelectorAll('#page-body fieldset.gb[data-box]')];"
         " const grip = fs[0].querySelector('.ro-grip'), r = fs[1].getBoundingClientRect(), y = r.bottom - 2;"
         " const o = {bubbles: true, cancelable: true, button: 0, pointerId: 7, pointerType: 'touch', clientX: r.left + 20};"
         " grip.dispatchEvent(new PointerEvent('pointerdown', {...o, clientY: y}));"
         " document.dispatchEvent(new PointerEvent('pointermove', {...o, clientY: y}));"
         " document.dispatchEvent(new PointerEvent('pointerup', {...o, clientY: y}));")
    moved = [first[1], first[0]] + first[2:]
    b.check(b.js(f"return JSON.stringify({BOXES})") == json.dumps(moved, separators=(",", ":")), "box dragged below the next one")
    b.check(b.js("return Object.keys(localStorage).some(k => k.startsWith('de-order:diagnostics'))"),
            "box order kept in this browser")
    b.check(b.js("return !!document.querySelector('#page-body > .ro-reset')"), "Reset box order offered")
    page("limits")
    b.check(b.until("$('page-title').textContent.startsWith('Limits')"), "another page")
    page("diagnostics")
    b.check(b.until(f"$('page-title').textContent.startsWith('Diagnostics') && JSON.stringify({BOXES}) === '{json.dumps(moved, separators=(',', ':'))}'"),
            "box order kept when the page opens again")
    b.js("document.querySelector('#page-body > .ro-reset').click()")
    b.check(b.js(f"return JSON.stringify({BOXES})") == json.dumps(first, separators=(",", ":"))
            and not b.js("return Object.keys(localStorage).some(k => k.startsWith('de-order:diagnostics'))"),
            "Reset box order: original order, nothing stored")
    # pages under the axis in the tree
    PAGES = "[...document.querySelector('.tree .node[data-page=\"scaling\"]').closest('ul').children].filter(li => li.firstChild?.classList.contains('page-node')).map(li => li.firstChild.dataset.page)"
    tfirst = b.js(f"return {PAGES}")
    b.js("const ul = document.querySelector('.tree .node[data-page=\"scaling\"]').closest('ul');"
         " const grip = ul.querySelector('.node[data-page=\"scaling\"] .ro-grip'), r = ul.querySelector('.node[data-page=\"limits\"]').getBoundingClientRect(), y = r.bottom - 1;"
         " const o = {bubbles: true, cancelable: true, button: 0, pointerId: 8, pointerType: 'mouse', clientX: r.left + 20};"
         " grip.dispatchEvent(new PointerEvent('pointerdown', {...o, clientY: y}));"
         " document.dispatchEvent(new PointerEvent('pointermove', {...o, clientY: y}));"
         " document.dispatchEvent(new PointerEvent('pointerup', {...o, clientY: y}));")
    tl = b.js(f"return {PAGES}")
    b.check(tl.index("limits") < tl.index("scaling") and json.loads(b.js("return localStorage.getItem('de-order:tree')")) == tl,
            "tree: Scaling dragged below Limits, order kept")
    b.check(b.js("return $('page-title').textContent.startsWith('Diagnostics')"), "dragging a page entry doesn't open it")
    b.check(b.js("return !!document.querySelector('.tree li.ro-tree-reset button')"), "Reset page order offered")
    b.shot("1h2-reordered")
    b.js("document.querySelector('.tree li.ro-tree-reset button').click()")
    b.check(b.js(f"return {PAGES}") == tfirst and not b.js("return localStorage.getItem('de-order:tree')"), "Reset page order")
    # 0.15 My page: pin boxes from any parameter page; they show the selected axis
    page("diagnostics")
    b.check(b.until("$('page-title').textContent.startsWith('Diagnostics') && document.querySelectorAll('#page-body fieldset.gb .mp-btn').length > 0"),
            "My page: pin button in the box titles")
    d0 = b.js("const f = document.querySelector('#page-body fieldset.gb[data-box]'); f.querySelector('.mp-btn').click(); return f.dataset.box")
    b.check(b.js("return document.querySelector('#page-body fieldset.gb[data-box] .mp-btn').classList.contains('on')"), "pinned box shows the pin on")
    page("limits")
    b.check(b.until("$('page-title').textContent.startsWith('Limits')"), "limits opens")
    b.js("[...document.querySelectorAll('.tab')].find(t => t.textContent === 'Current limitation').click()")
    b.check(b.until("document.querySelector('#page-body .tab.on')?.textContent === 'Current limitation'"), "limits, current tab")
    l0 = b.js("const f = [...document.querySelectorAll('#page-body fieldset.gb[data-box]')].find(x => x.querySelector('meter')) || document.querySelector('#page-body fieldset.gb[data-box]'); f.querySelector('.mp-btn').click(); return f.dataset.box")
    b.js("[...document.querySelectorAll('.tab')].find(t => t.textContent === 'Motion limit values').click()")
    b.check(b.until("document.querySelector('#page-body .tab.on')?.textContent === 'Motion limit values'"), "limits back on its first tab")
    page("my page")
    MINE = "[...document.querySelectorAll('#page-body fieldset.gb[data-box]')]"
    b.check(b.until(f"$('page-title').textContent.startsWith('My page') && {MINE}.length === 2"), "My page shows the 2 pinned boxes")
    b.check(b.until(f"{MINE}.every(f => [...f.querySelectorAll('output, input, .de-lamp, meter')].length && ![...f.querySelectorAll('output')].some(o => o.textContent === '…'))", 15),
            "My page: the boxes have their values")
    b.check(b.js(f"return {MINE}.map(f => f.querySelector('.mp-src')?.textContent).join(',')") == "Diagnostics,Limits", "each box names its page")
    b.check(b.js(f"return {MINE}.every(f => f.querySelector('.mp-remove') && f.querySelector('.ro-grip'))"), "each box has × and the drag grip")
    b.shot("1h3-mypage")
    page("limits")
    b.check(b.until("$('page-title').textContent.startsWith('Limits') && document.querySelector('#page-body .tab.on')?.textContent === 'Motion limit values'"),
            "Limits keeps its own tab after My page built the current tab")
    page("my page")
    b.check(b.until(f"$('page-title').textContent.startsWith('My page') && {MINE}.length === 2"), "My page again")
    b.js(f"{MINE}[0].querySelector('.mp-remove').click()")
    b.check(b.js(f"return {MINE}.length") == 1 and len(json.loads(b.js("return localStorage.getItem('de-mypage')"))) == 1, "× takes a box off My page")
    b.js(f"{MINE}[0].querySelector('.mp-remove').click()")
    b.check(b.js("return !!document.querySelector('#page-body .mp-empty')"), "empty My page explains the pin")
    page("diagnostics")                              # the checks below continue on Diagnostics
    b.check(b.until("$('page-title').textContent.startsWith('Diagnostics')"), "back on Diagnostics")
    b.js("[...document.querySelectorAll('.tab')].find(t => t.textContent === 'Error memory').click()")
    b.check(b.until("document.querySelectorAll('table.de-conn tbody tr').length === 3 && document.querySelector('table.de-conn tbody td.mono').textContent === 'F2028'"),
            "error memory: 3 errors, newest first")
    b.check(b.js("return document.querySelector('table.de-conn tbody tr td:last-child').textContent.endsWith(' h')"), "error memory: hours")
    b.shot("1i-errormemory")
    page("measuring systems")
    b.check(b.until("$('page-title').textContent.startsWith('Measuring systems')"), "measuring systems opens")
    b.check(b.until("[...document.querySelectorAll('output.de-out')].some(o => o.textContent === 'Rotary')"), "encoder 1 rotary")
    b.check(b.until(status_on.format("Absolute evaluation")), "encoder 1 absolute possible")
    layout(b, "measuring systems")
    b.shot("1j-measuring")
    page("drive control loops")
    b.check(b.until("$('page-title').textContent.startsWith('Drive control loops')"), "control loops open")
    KP = "[...document.querySelectorAll('table.de-t tr')].find(r => r.querySelector('th')?.title.includes('(S-0-0100)'))?.querySelector('input')"
    b.check(b.until(f"{KP}?.value === '0.0450'"), "velocity Kp shown in a field")
    b.check(b.until("[...document.querySelectorAll('table.de-conn td')].some(td => td.textContent === 'Notch with reduction')"), "filter cascade: notch filter 2")
    layout(b, "velocity loop")
    b.shot("1k-velocityloop")
    b.js("[...document.querySelectorAll('.tab')].find(t => t.textContent === 'Position loop').click()")
    b.check(b.until("document.querySelector('#page-body meter')?.max === 100"), "following error meter up to the window (S-0-0159 = 100, real)")
    layout(b, "position loop")
    b.shot("1l-positionloop")
    page("power supply")
    b.check(b.until("$('page-title').textContent.startsWith('Power supply')"), "power supply opens")
    b.check(b.until(status_on.format("Mains")), "mains OK")
    b.check(b.js("return document.querySelectorAll('#page-body meter').length === 2"), "supply and braking resistor meters")
    layout(b, "power supply")
    b.shot("1m-power")

    # 0.5.1: status bits are lamps, not check boxes
    b.check(b.js("return document.querySelectorAll('tr.de-st .de-lamp').length >= 8 && !document.querySelector('tr.de-st input')"),
            "status rows show lamps")
    b.check(b.js("return document.querySelectorAll('tr.de-st .de-lamp.on').length >= 4 && document.querySelectorAll('tr.de-st .de-lamp.off').length >= 2"),
            "lamps on and off")
    # groups fold from their title, and stay folded when the page opens again
    FOLD = "[...document.querySelectorAll('.gb-fold')].find(x => x.textContent === 'Mains')"
    b.js(f"{FOLD}.click()")
    b.check(b.js(f"const f = {FOLD}.closest('fieldset'); return f.classList.contains('folded') && f.querySelector('table').offsetHeight === 0"),
            "group folds")
    page("power supply")
    b.check(b.until(f"{FOLD}?.closest('fieldset').classList.contains('folded')"), "folded group stays folded")
    layout(b, "power supply with a folded group")
    b.shot("1n-folded")
    b.js(f"{FOLD}.click()")
    b.check(b.js(f"return !{FOLD}.closest('fieldset').classList.contains('folded')"), "group unfolds")
    # mode buttons: the XCS axis is enabled (AF), so CM/PM are off; XMD axis 1 (bb, PM) switches to OM and back
    b.check(b.until("$('st-om').classList.contains('on') && $('st-om').disabled && $('st-cm').disabled && $('st-pm').disabled"),
            "AF: mode buttons locked")
    b.check(b.js("return $('st-reboot').disabled"), "AF: Reboot locked")
    b.js(f"{axis(XMD1)}.click()")
    b.check(b.until("$('st-pm').classList.contains('on') && !$('st-om').disabled && !$('st-cm').disabled"), "bb in PM: OM/CM clickable")
    b.js("$('st-om').click()")
    b.check(b.until("$('st-om').classList.contains('on') && $('banner').textContent.startsWith('Switched to operating mode')", 10),
            "switched to OM from the status bar")
    b.js("$('st-pm').click()")
    b.check(b.until("$('st-pm').classList.contains('on') && $('banner').textContent.startsWith('Switched to parameterization mode')", 10),
            "and back to PM")
    b.shot("1o-modes")

    # 0.6.0 tools on the XMD axis 1 (bb, PM)
    BOX = "[...document.querySelectorAll('.gb-fold')].find(x => x.textContent === '{0}').closest('fieldset')"
    def tool(name):
        b.js(f"{axis(XMD1)}.parentElement.querySelector('.node[data-page=\"{name}\"] .label').click()")
    def unfold(title):
        b.js(f"const f = {BOX.format(title)}; if (f.classList.contains('folded')) f.querySelector('.gb-fold').click()")
    tool("commissioning")
    b.check(b.until("$('page-title').textContent.startsWith('Commissioning')"), "commissioning opens")
    b.check(b.js("return document.querySelectorAll('#page-body fieldset.gb').length === 12"), "commissioning: 12 sections")
    b.check(b.js("return [...document.querySelectorAll('#page-body fieldset.gb .gb-fold')].slice(0, 2).map(x => x.textContent).join('|') === 'Motor encoder|Motor detection'"),
            "motor encoder comes first, then motor detection")
    unfold("Motor encoder")
    ENC = "[...{0}.querySelectorAll('tr')].find(r => r.querySelector('th')?.textContent === 'Motor encoder')?.querySelector('output').textContent"
    b.check(b.until(f"{ENC.format(BOX.format('Motor encoder'))}?.startsWith('XG20 (onboard): encoder scan')"), "XMD1: encoder scan on XG20")
    b.check(b.js(f"return [...{BOX.format('Motor encoder')}.querySelectorAll('select')].map(x => x.value).join('|') === '10|65535|65535'"),
            "interface XG20, encoder scan on both interfaces")
    unfold("Motor detection")
    RESULT = "[...{0}.querySelectorAll('tr')].find(r => r.querySelector('th').textContent.startsWith('Result')).querySelector('output').textContent"
    b.check(b.until(f"{RESULT.format(BOX.format('Motor detection'))}.startsWith('No encoder memory')"),
            "third-party motor (XMD1): no encoder memory found")
    unfold("Motor")
    b.check(b.until(f"{BOX.format('Motor')}.querySelector('.de-tag:not([hidden])')?.textContent === 'changed'"),
            "rows that differ from the default are tagged 'changed' (P-0-0013)")
    b.check(b.js(f"return ![...{BOX.format('Motor')}.querySelectorAll('.de-tag.mem')].some(t => !t.hidden)"),
            "no encoder memory: no 'motor memory' tags")
    unfold("Holding brake")
    b.check(b.until(f"{BOX.format('Holding brake')}.querySelectorAll('input[type=radio]').length === 4"), "brake bits as radios")
    layout(b, "commissioning")
    b.shot("6a-commissioning")
    b.js("[...document.querySelectorAll('.tab')].find(t => t.textContent === 'Step by step').click()")
    b.check(b.until("document.querySelectorAll('.de-steplist li').length === 12 && document.querySelectorAll('#page-body fieldset.gb').length === 1"),
            "step by step: one section at a time")
    b.check(b.js(f"return !{BOX.format('Motor encoder')}.classList.contains('folded')"), "step 1 is the motor encoder, box open")
    NEXT = "[...document.querySelectorAll('.de-stepbar button')].find(x => x.textContent.startsWith('Next')).click()"
    b.js(NEXT)
    b.check(b.until("document.querySelector('.de-steplist li.on')?.textContent === '2. Motor detection'"), "next step: Motor detection")
    b.js(NEXT)
    b.check(b.until("document.querySelector('.de-steplist li.on')?.textContent === '3. Start'"), "next step: Start")
    FACTORY = "[...document.querySelectorAll('#page-body button')].find(x => x.textContent.startsWith('Load factory settings'))"
    b.check(b.until(f"{FACTORY}.disabled"), "factory settings locked outside CM (XMD1 is in PM)")
    b.js("$('st-cm').click()")
    b.check(b.until(f"$('st-cm').classList.contains('on') && !{FACTORY}.disabled", 10), "in CM factory settings can be loaded")
    b.js("window.confirm = () => false")
    b.js(f"{FACTORY}.click()")
    time.sleep(0.5)
    b.check(not b.js("return $('banner').textContent.includes('factory settings')"), "factory settings ask first (cancel = nothing)")
    b.js("window.confirm = () => true")
    b.shot("6b-steps")
    b.js("$('st-pm').click()")
    b.check(b.until("$('st-pm').classList.contains('on')", 10), "back to PM")
    b.js(NEXT)
    b.check(b.until("document.querySelector('.de-steplist li.on')?.textContent === '4. Motor'"), "no encoder memory: the Motor step follows")
    layout(b, "commissioning step")

    # motor with encoder memory (XCS, AF): Motor is skipped, its values locked, Re-read refused while enabled
    def tool_on(k, name):
        b.js(f"{axis(k)}.click()")
        b.until(f"{axis(k)}.parentElement.querySelector('.node[data-page=\"{name}\"]')")
        b.js(f"{axis(k)}.parentElement.querySelector('.node[data-page=\"{name}\"] .label').click()")
    STEP = "[...document.querySelectorAll('.de-steplist button')].find(x => x.textContent === '{0}').click()"
    tool_on(XCS, "commissioning")
    b.check(b.until("$('page-title').textContent.includes('Commissioning') && $('page-title').textContent.includes('XCS')"), "commissioning on the XCS")
    b.js(STEP.format("1. Motor encoder"))
    b.check(b.until(f"{ENC.format(BOX.format('Motor encoder'))}?.startsWith('XG20 (onboard): ctrlX SENSE')"), "XCS: ctrlX SENSE on XG20")
    SCAN = "[...document.querySelectorAll('#page-body button')].find(x => x.textContent.startsWith('Scan encoder'))"
    b.check(b.until(f"{SCAN}.disabled && {SCAN}.title.includes('drive enable')"), "scan refused while drive enable is on")
    b.check(b.js(f"return [...{BOX.format('Motor encoder')}.querySelectorAll('select')].every(x => x.disabled)"), "encoder settings locked in OM")
    b.shot("6a2-motor-encoder")
    b.js(STEP.format("2. Motor detection"))
    b.check(b.until(f"{RESULT.format(BOX.format('Motor detection'))}.startsWith('Loaded from the motor')"),
            "XCS: motor data loaded from the encoder memory")
    REREAD = "[...document.querySelectorAll('#page-body button')].find(x => x.textContent.startsWith('Re-read motor'))"
    MOTORVAL = "[...document.querySelectorAll('#page-body button')].find(x => x.textContent.startsWith('Load controller values'))"
    b.check(b.until(f"{REREAD}.disabled && {REREAD}.title.includes('drive enable')"), "re-read refused while drive enable is on")
    b.check(b.js(f"return !{MOTORVAL}.disabled"), "controller values from the motor can be loaded")
    b.shot("6f-motor-detection")
    b.js(STEP.format("3. Start"))
    b.until("document.querySelector('.de-steplist li.on')?.textContent === '3. Start'")
    b.check(b.until("document.querySelectorAll('.de-steplist li')[3].classList.contains('skip')"), "the Motor step is marked as skipped")
    b.js(NEXT)
    b.check(b.until("document.querySelector('.de-steplist li.on')?.textContent === '5. Holding brake'"), "Next skips the Motor step")
    b.check(b.until(f"{BOX.format('Holding brake')}.querySelector('.de-tag.mem:not([hidden])')"), "brake rows tagged 'motor memory'")
    b.js(STEP.format("9. Control loops"))
    CUR = f"{BOX.format('Control loops')}.querySelector('input.de-box')"
    b.check(b.until(f"{CUR} && {CUR}.readOnly && {CUR}.title.includes('encoder data memory')"), "current loop locked (from the motor)")
    b.js(STEP.format("2. Motor detection"))
    b.until("$('mem-edit') && !$('mem-edit').disabled")
    b.js("$('mem-edit').click()")
    b.js(STEP.format("9. Control loops"))
    b.check(b.until(f"{CUR} && !{CUR}.title.includes('encoder data memory')"), "Edit motor-memory values unlocks it")
    b.js(STEP.format("2. Motor detection"))
    b.until("$('mem-edit') && !$('mem-edit').disabled && $('mem-edit').checked")
    b.js("$('mem-edit').click()")
    b.check(b.until("!$('mem-edit').checked"), "and locks it again")


    tool("parameter backup")
    b.check(b.until("$('page-title').textContent.startsWith('Parameter backup')"), "parameter backup opens")
    b.check(b.until("$('bk-files').textContent.includes('No parameter files')"), "no files yet")
    b.set_value("#bk-name", "ui-backup")
    b.click("#bk-save")
    b.check(b.until("$('banner').textContent.includes('ui-backup.par') && $('banner').textContent.includes('done')", 15), "backup saved")
    b.check(b.until("$('bk-files').querySelectorAll('tbody tr').length === 1 && $('bk-files').textContent.includes('Backup parameters')"),
            "the file is listed with its content type")
    b.set_value("#bk-name", "ui-modified")
    b.js("document.querySelector('input[name=bk-kind][value=modified]').click()")
    b.click("#bk-save")
    b.check(b.until("$('bk-files').querySelectorAll('tbody tr').length === 2", 15), "modified backup saved")
    b.check(b.js("return [...$('bk-files').querySelectorAll('tbody tr')].some(r => r.textContent.includes('Modified parameters') && r.cells[2].textContent === '14')"),
            "modified file holds the 14 changed parameters")
    b.js("$('bk-file').value = 'ui-backup.par'")
    b.click("#bk-load")
    b.check(b.until("$('banner').textContent.startsWith('Loading ui-backup.par into set 0: done')", 15), "file loaded into the drive")
    # 0.11: the drive takes a file in PM only (X3: "94" in OM): the app switches to PM first, the axis stays there
    b.check(b.until("$('st-pm').classList.contains('on')", 10), "after the load the axis is in PM")
    b.check(b.until("[...document.querySelectorAll('#page-body .de-out.warn')].some(o => o.textContent.includes('refused by the drive'))", 10),
            "refused bus parameters shown as a warning")
    b.shot("6c-backup")

    # 0.11 parameter compare: own tree node, a file or another axis, differences only, Compared column in the lists
    tool("compare")
    b.check(b.until("$('page-title').textContent.startsWith('Compare')"), "compare page opens from its tree node")
    b.check(b.until("[...$('cmp-src').options].some(o => o.value === 'file:ui-backup.par') && [...$('cmp-src').options].some(o => o.value.startsWith('axis:'))"),
            "compare with: parameter files and the other axes")
    b.js("$('cmp-src').value = [...$('cmp-src').options].find(o => o.value.startsWith('axis:')).value")
    b.click("#cmp-go")
    b.check(b.until("$('cmp-state').textContent.includes('differences')", 30), "compare with another axis done")
    b.check(b.until("$('cmp-table').querySelectorAll('tbody tr.cmp-diff').length > 0"), "only the differences are listed")
    b.shot("6d-compare")
    tool("drive control loops")
    b.until("$('page-title').textContent.startsWith('Drive control loops')", 10)
    b.js("[...document.querySelectorAll('#page-body button.linkbtn')].find(x => x.textContent.startsWith('Show these parameters as a list')).click()")
    b.check(b.until("!$('params-view').hidden && !$('th-cmp').hidden && document.querySelectorAll('#params-body td.cmp-ref').length > 0", 15),
            "parameter list shows a Compared column")
    b.js("window.__diffIdn = null")
    tool("compare")
    b.until("$('page-title').textContent.startsWith('Compare') && $('cmp-table').querySelector('tbody tr.cmp-diff')", 10)
    b.js("window.__diffIdn = $('cmp-table').querySelector('tbody tr.cmp-diff').dataset.idn; const q = $('search'); q.value = window.__diffIdn; q.dispatchEvent(new Event('input'))")
    b.check(b.until("!$('params-view').hidden && [...document.querySelectorAll('#params-body tr.cmp-diff')].some(r => r.dataset.idn === window.__diffIdn)", 15),
            "rows that differ are marked (search for a differing IDN)")
    b.shot("6e-compare-list")
    tool("compare")
    b.until("$('page-title').textContent.startsWith('Compare') && !$('cmp-clear').disabled", 10)
    b.click("#cmp-clear")
    b.check(b.until("$('cmp-state').textContent.startsWith('Nothing compared')"), "clear forgets the comparison")

    # right-click works on every page control: lamps, meters, radios, selects, values made from several parameters
    def ctx_on(sel_js, what, more=""):
        b.until("document.querySelector('#page-body fieldset.gb')", 10)
        b.js("document.querySelectorAll('#page-body fieldset.folded .gb-fold').forEach(f => f.click())")   # boxes open
        found = b.until(sel_js, 10)
        b.check(found, f"{what}: found on the page")
        if not found:
            print("     page:", b.js("return [$('page-title').textContent, document.querySelectorAll('#page-body fieldset.gb').length, document.querySelectorAll('#page-body fieldset.folded').length, document.querySelectorAll('#page-body tr.de-st').length, document.querySelectorAll('#page-body meter').length, $('page-view').hidden]"))
            return
        b.js(f"{sel_js}.scrollIntoView({{block: 'center'}})")
        time.sleep(0.3)                                                 # a scroll closes the menu: scroll first
        b.js(f"const e = {sel_js}; const r = e.getBoundingClientRect(); e.dispatchEvent(new MouseEvent('contextmenu', {{clientX: r.left + 5, clientY: r.top + 5, bubbles: true, cancelable: true}}))")
        b.check(b.until("$('ctx-watch-add') && $('ctx-watch-add').textContent.startsWith('Add ')" + more), f"right-click menu on {what}")
        b.js("document.body.click()")
    tool("overview")
    b.until("$('page-title').textContent.startsWith('Overview')", 10)
    ctx_on("document.querySelector('#page-body tr.de-st th')", "a status lamp")
    tool("power supply")
    b.until("$('page-title').textContent.startsWith('Power supply')", 10)
    ctx_on("document.querySelector('#page-body meter')?.closest('tr')", "a meter")
    tool("scaling")
    b.until("$('page-title').textContent.startsWith('Axis mechanics')", 10)
    ctx_on("document.querySelector('#page-body .de-radios label')", "a radio row")
    ctx_on("document.querySelector('#page-body select')", "a select")
    ctx_on("document.querySelector('#page-body tr[data-idn*=\" \"] th')", "a value made from several parameters",
           " && document.querySelectorAll('#ctx-menu .ctx-watch').length >= 2")

    # oscilloscope: its own window, several axes on one time axis (app/scope.py, www/scope.js); the drives hold the setup
    b.check(b.js("return !document.querySelector('.node[data-page=\"oscilloscope\"]')"), "no oscilloscope entry under the axes")
    b.js(f"{axis(XMD1)}.click()")
    b.until("$('st-axis').textContent.includes('XMD')")
    b.set_value("#search", "S-0-00")
    b.js("$('search').dispatchEvent(new Event('input'))")
    ROW = "document.querySelector('#params-view tr[data-idn^=\"{0}\"]')"
    def ctx(idn):
        b.until(f"{ROW.format(idn)}", 10)
        b.js(f"const r = {ROW.format(idn)}.getBoundingClientRect(); {ROW.format(idn)}.cells[1].dispatchEvent(new MouseEvent('contextmenu', {{clientX: r.left + 40, clientY: r.top + 5, bubbles: true, cancelable: true}}))")
    ctx("S-0-0091")
    b.check(b.until("$('ctx-scope-add')?.textContent === \"S-0-0091 can't be recorded\" && $('ctx-scope-add').disabled"), "right-click: S-0-0091 not in the signal list")
    b.js("document.body.click()")
    ctx("S-0-0040")
    b.check(b.until("$('ctx-scope-add') && !$('ctx-scope-add').disabled && $('ctx-scope-add').textContent === 'Add S-0-0040 to the oscilloscope'"),
            "right-click: Add S-0-0040 to the oscilloscope")
    b.shot("6c2-scope-add")
    b.click("#ctx-scope-add")
    b.check(b.until("$('banner').textContent.startsWith('S-0-0040 added to channel 1')"), "written into channel 1 of the drive's oscilloscope")
    b.check(b.until(f"fetch('api/v1/axes/{XMD1}/params?idns=P-0-0023', {{headers: {{Authorization: 'Bearer dev'}}}}).then(r => r.json()).then(p => window._p23 = p[0].value) && window._p23 === 'S-0-0040'"),
            "P-0-0023 = S-0-0040 on the drive")
    # watchlist: right-click "Add to watchlist", live values, edit in place, kept in the browser
    b.check(b.js("return !$('watch').classList.contains('open') && $('watch-body').textContent.includes('Empty')"), "watchlist: empty and folded")
    for idn in ("S-0-0040", "S-0-0091"):
        ctx(idn)
        b.until("$('ctx-watch-add')")
        b.click("#ctx-watch-add")
    b.check(b.until("document.querySelectorAll('#watch-body tr[data-w]').length === 2 && $('watch-count').textContent === '(2)'"), "two parameters in the watchlist")
    WROW = "document.querySelector('#watch-body tr[data-w$=\"/{0}.0.0\"]')"
    b.check(b.until(f"{WROW.format('S-0-0040')}.querySelector('output')?.textContent.length > 0 && {WROW.format('S-0-0040')}.querySelector('output').textContent !== '…'"),
            "read-only value shown")
    b.check(b.until(f"{WROW.format('S-0-0091')}.querySelector('input')?.value"), "writable value in a box")
    b.js(f"const i = {WROW.format('S-0-0091')}.querySelector('input'); i.id = 'w91'")
    b.set_value("#w91", "1500.0000")
    enter(b, "#w91")
    b.check(b.until("$('banner').textContent.startsWith('S-0-0091 written: 1500')"), "watchlist: Enter writes")
    b.shot("6c3-watchlist")
    b.click("#watch-toggle")
    b.check(b.until("!$('watch').classList.contains('open') && $('watch').getBoundingClientRect().width < 50"), "watchlist folds to a strip")
    b.click("#watch-toggle")
    b.check(b.until("$('watch').classList.contains('open')"), "and opens again")
    w0 = b.js("return $('watch').getBoundingClientRect().width")
    b.js("const h = $('watch-resize'), x = h.getBoundingClientRect().left + 3, y = h.getBoundingClientRect().top + 40;"
         "h.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, clientX: x, clientY: y, pointerId: 1}));"
         "document.dispatchEvent(new PointerEvent('pointermove', {bubbles: true, clientX: x - 120, clientY: y, pointerId: 1}));"
         "document.dispatchEvent(new PointerEvent('pointerup', {bubbles: true, clientX: x - 120, clientY: y, pointerId: 1}))")
    b.check(b.until(f"Math.abs($('watch').getBoundingClientRect().width - {w0} - 120) < 8"), "watchlist widens by dragging its edge")
    b.check(b.js("return +localStorage.getItem('de-watch-width') > 0"), "watchlist width remembered")
    b.js("localStorage.removeItem('de-watch-width'); $('watch').style.removeProperty('--watch-w')")
    b.set_value("#search", "")
    b.js("$('search').dispatchEvent(new Event('input'))")
    def scope_window():
        b.open(URL + "scope?token=dev")
        b.until("$('conn').classList.contains('ok') && $('page-title')?.textContent === 'Oscilloscope'", 10)
    scope_window()
    b.check(b.until("document.body.classList.contains('scope-window') && getComputedStyle($('tree')).display === 'none' && getComputedStyle($('watch')).display === 'none' && document.title.startsWith('Oscilloscope')"),
            "oscilloscope in its own window, no tree")
    b.check(b.until(f"document.querySelectorAll('#sc-axes tr[data-axis]').length === 1 && document.querySelector('#sc-axes tr[data-axis=\"{XMD1}\"] select[data-ch=\"1\"]')?.value === 'S-0-0040'"),
            "the drive's channels fill the page")
    CH = "document.querySelector('#sc-axes tr[data-axis=\"{0}\"] select[data-ch=\"{1}\"]')"
    def channel(k, n, sig):
        b.until(f"{CH.format(k, n)}?.options.length > 3")
        b.js(f"const s = {CH.format(k, n)}; s.value = '{sig}'; s.dispatchEvent(new Event('change'))")
    channel(XMD1, 1, "S-0-0040")
    b.check(b.until("!$('sc-start').disabled"), "signal chosen: Start enabled")
    b.js(f"$('sc-add-axis').value = '{XCS}'")
    b.click("#sc-add")
    b.check(b.until("document.querySelectorAll('#sc-axes tr[data-axis]').length === 2"), "second axis added")
    channel(XCS, 1, "S-0-0040")
    channel(XCS, 2, "S-0-0051")
    b.check(b.until("[...$('sc-trig').options].some(o => o.value === 'S-0-0040')"), "trigger signals of the lead")
    b.js("$('sc-trig').value = 'S-0-0040'; $('sc-trig').dispatchEvent(new Event('change'))")
    def setnum(i, v):
        b.js(f"$('{i}').value = '{v}'; $('{i}').dispatchEvent(new Event('change'))")
    setnum("sc-values", 1000)
    setnum("sc-after", 900)
    b.check(b.until("$('sc-before').textContent === '100.0' && $('sc-before').classList.contains('warn')"), "100 ms before the trigger: warned")
    setnum("sc-after", 300)
    b.check(b.until("$('sc-before').textContent === '700.0' && !$('sc-before').classList.contains('warn')"), "700 ms before the trigger")
    layout(b, "oscilloscope")
    b.click("#sc-start")
    b.check(b.until("$('sc-state').textContent === 'Done'", 20), "recording done")
    b.check(b.until("document.querySelectorAll('#scope-chart .uplot').length === 1 && document.querySelectorAll('#sc-table tbody tr').length === 3", 10),
            "one chart, 3 channels from 2 axes")
    b.check(b.js("return $('sc-caption').textContent.includes('Triggered after the lead')"), "offset of the second axis shown")
    b.check(b.js("return [...document.querySelectorAll('#sc-table tbody tr')].map(r => r.cells[2].textContent).join('|').includes('XCS2')"),
            "channels name their axis")
    OVER = "const o = $('scope-chart').querySelector('.u-over'); const r = o.getBoundingClientRect();"
    def ev(kind, fx, fy=0.5, extra=""):
        return (f"o.dispatchEvent(new {'WheelEvent' if kind == 'wheel' else 'MouseEvent'}('{kind}', "
                f"{{clientX: r.left + r.width * {fx}, clientY: r.top + r.height * {fy}, bubbles: true, cancelable: true, button: 0{extra}}}));")
    def click_chart(f):
        b.js(OVER + ev("mousemove", f) + ev("mousedown", f) + ev("mouseup", f).replace("o.dispatch", "document.dispatch") + ev("click", f))
    click_chart(0.3)
    b.check(b.until("[...document.querySelectorAll('#sc-table tbody tr')].every(r => r.cells[4].textContent !== '–')"), "values under the pointer")
    click_chart(0.7)
    b.check(b.until("$('sc-caption').textContent.includes('Δt') && $('sc-caption').textContent.includes('between A and B')"), "cursors A and B with Δt")
    b.check(b.js("return [...document.querySelectorAll('#sc-table tbody tr')].every(r => r.cells[5].textContent !== '–' && r.cells[6].textContent !== '–' && r.cells[10].textContent !== '–')"),
            "values at A and B, mean between them")
    SPAN = "(+$('scope-chart').dataset.to - +$('scope-chart').dataset.from)"
    full = b.js(f"return {SPAN}")
    b.js(OVER + ev("wheel", 0.5, 0.5, ", deltaY: -100"))
    b.check(b.until(f"{SPAN} < {full} * 0.85"), "mouse wheel zooms the time")
    b.js(OVER + "o.dispatchEvent(new MouseEvent('dblclick', {clientX: r.left + 10, clientY: r.top + 10, bubbles: true}))")
    b.check(b.until(f"Math.abs({SPAN} - {full}) < 1e-6"), "double-click shows everything")
    # a box drawn with the real mouse (WebDriver actions: uPlot ignores made-up drag events)
    b.js("$('scope-chart').scrollIntoView()")
    x0, y0, w, h = b.js("const r = $('scope-chart').querySelector('.u-over').getBoundingClientRect(); return [r.left, r.top, r.width, r.height]")
    def pt(fx, fy):
        return {"type": "pointerMove", "duration": 50, "origin": "viewport", "x": int(x0 + w * fx), "y": int(y0 + h * fy)}
    b.call("POST", b.session + "/actions", {"actions": [{"type": "pointer", "id": "mouse", "parameters": {"pointerType": "mouse"},
           "actions": [pt(.2, .2), {"type": "pointerDown", "button": 0}, pt(.3, .4), pt(.4, .6), {"type": "pointerUp", "button": 0}]}]})
    b.call("DELETE", b.session + "/actions")
    b.check(b.until(f"{SPAN} < {full} * 0.3"), "a dragged box zooms in")
    b.check(b.js("return $('sc-caption').textContent.includes('between A and B')"), "a box zoom places no cursor")
    b.click("#sc-reset")
    b.check(b.until(f"Math.abs({SPAN} - {full}) < 1e-6"), "Show all")
    b.js("window._px = document.querySelector('#scope-chart canvas').toDataURL()")
    b.js("document.querySelector('#sc-table .sc-show').click()")
    b.check(b.until("document.querySelector('#scope-chart canvas').toDataURL() !== window._px"), "a channel turned off")
    b.js("document.querySelector('#sc-table .sc-show').click()")
    y0 = b.js("return $('scope-chart').dataset.yaxis")
    b.js("document.querySelectorAll('#sc-table .sc-yaxis')[2].click()")
    b.check(b.until(f"$('scope-chart').dataset.yaxis !== {y0!r} && document.querySelectorAll('#sc-table .sc-yaxis')[2].checked"),
            "y axis shows the chosen channel's scale")
    b.set_value("#scope-rec-name", "ui-run")
    b.click("#scope-save")
    b.check(b.until("$('scope-recs').options.length === 1"), "recording saved and listed")
    b.shot("6d-scope")
    b.js("$('scope-chart').scrollIntoView()")
    b.shot("6e-scope-chart")
    # 0.13: trigger level in the trigger signal's form; bit mask only for binary / hex / whole-number signals
    b.until("[...$('sc-trig').options].some(o => o.value === 'P-0-0115')", 10)
    b.js("$('sc-trig').value = 'P-0-0115'; $('sc-trig').dispatchEvent(new Event('change'))")
    b.check(b.until("$('sc-level').value.startsWith('0b') && !$('sc-mask-row').hidden", 10), "binary trigger signal: level shown as 0b…, mask offered")
    b.js("$('sc-level').value = '5'; $('sc-level').dispatchEvent(new Event('change'))")
    b.check(b.until("$('sc-level').value === '0b0000.0000.0000.0101'"), "level typed as 5 is shown in the signal's binary form")
    b.js("$('sc-mask').value = '0x0f'; $('sc-mask').dispatchEvent(new Event('change'))")
    b.check(b.until("$('sc-mask').value === '0b0000.0000.0000.1111'"), "mask shown like the signal")
    b.check(b.js("return scFmtNum(15, scMaskFmt({format: 'unsigned', decimals: 0, length: '4'})) === '15'"
                 " && scFmtNum(15, scMaskFmt({format: 'hex', decimals: 0, length: '2'})) === '0x000F'"
                 " && scFmtNum(15, scMaskFmt({format: 'signed', decimals: 0, length: '4'})) === '15'"),
            "mask in the signal's form: whole number stays a number, hex stays 0x (0.14)")
    b.js("$('sc-trig').value = 'S-0-0040'; $('sc-trig').dispatchEvent(new Event('change'))")
    b.check(b.until("$('sc-mask-row').hidden && !$('sc-level').value.startsWith('0b')", 10), "decimal signal with decimals: no mask, level as a number")
    # manual trigger
    setnum("sc-values", 60)
    setnum("sc-after", 20)
    b.js("$('sc-trig').value = 'manual'; $('sc-trig').dispatchEvent(new Event('change'))")
    b.check(b.until("$('sc-level').disabled"), "manual: level not used")
    b.click("#sc-start")
    b.check(b.until("$('sc-state').textContent === 'Waiting for the trigger' && !$('sc-trigger').disabled", 10), "armed: Trigger now enabled")
    b.check(b.js("return document.querySelector('#sc-axes select').disabled"), "setup locked while recording")
    b.click("#sc-trigger")
    b.check(b.until("$('sc-state').textContent === 'Done'", 20), "manual trigger: done")
    b.check(b.until("document.querySelectorAll('#sc-table tbody tr').length === 3"), "few values recorded")
    b.shot("6h-scope-points")
    b.js("$('scope-open').click()")
    b.check(b.until("$('sc-caption').textContent.includes('Triggered after the lead') && document.querySelectorAll('#sc-table tbody tr').length === 3"),
            "saved recording opens")
    scope_window()                                                      # opened again: everything from the drives
    b.check(b.until(f"document.querySelectorAll('#sc-axes tr[data-axis]').length === 2 && {CH.format(XCS, 2)}?.value === 'S-0-0051' && $('sc-values').value === '60' && $('sc-after').value === '20' && $('sc-trig').value === 'manual'"),
            "reopened: axes, channels and settings read from the drives")
    b.js(f"document.querySelector('#sc-axes tr[data-axis=\"{XCS}\"] .icon-btn').click()")
    b.check(b.until("document.querySelectorAll('#sc-axes tr[data-axis]').length === 1"), "axis removed")
    scope_window()
    b.check(b.until(f"document.querySelectorAll('#sc-axes tr[data-axis]').length === 1 && document.querySelector('#sc-axes tr[data-axis=\"{XMD1}\"]')"),
            "removed axis: its channels are off on the drive")
    b.open(URL + "?token=dev")
    b.until(f"$('conn').classList.contains('ok') && {axis(XCS)}", 10)
    b.check(b.until("document.querySelectorAll('#watch-body tr[data-w]').length === 2"), "watchlist kept in the browser")
    b.check(b.js("return getComputedStyle($('watch')).display !== 'none'"), "watchlist only in the main window")
    b.js(f"{axis(XCS)}.click()")
    b.check(b.until("$('st-om').classList.contains('on') && $('st-state').textContent === 'AF'"), "back on the XCS axis (AF, OM)")

    # select the enabled XCS axis: status bar AF / OM, folders appear
    b.js(f"{axis(XCS)}.click()")
    b.check(b.until("$('st-state').textContent === 'AF' && $('st-om').classList.contains('on')"), "status bar: AF in OM")
    b.check(b.until("$('st-diag').textContent.includes('A0101')"), "diagnosis A0101 shown")
    # 0.5.3: parameter lists sit under one "Parameters" node per axis
    b.check(b.until("[...document.querySelectorAll('.tree .label')].some(e => e.textContent === 'Parameters') && ![...document.querySelectorAll('.tree .label')].some(e => e.textContent === 'All parameters')"),
            "Parameters node, folders inside it")
    b.js(f"[...{axis(XCS)}.parentElement.querySelectorAll('.label')].find(e => e.textContent === 'Parameters').click()")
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
    b.js("$('auto').checked = true")
    b.js("$('search').focus()")
    b.set_value("#search", "S-0-0051")
    ROW = "[...document.querySelectorAll('#params-body tr')].find(r => r.querySelector('td.idn')?.textContent === 'S-0-0051.0.0')"
    b.check(b.until(f"$('view-title').textContent.startsWith('Search') && {ROW}"),
            "search by IDN")
    b.check(b.js("return document.activeElement === $('search')"), "the cursor stays in the search box while the list updates")
    b.check(b.js("const r = [...document.querySelectorAll('#params-body td.idn')]; return r.length && r[0].textContent === 'S-0-0051.0.0'"),
            "search: the IDN itself comes first")
    first = b.js(f"return {ROW}.querySelector('td.val').textContent")
    time.sleep(2.5)
    b.check(b.js(f"return {ROW}.querySelector('td.val').textContent") != first, "live value changes")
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
    ok = b.until("$('st-state').textContent === 'bb' && $('st-pm').classList.contains('on')")
    b.check(ok, "status bar: bb in PM" + ("" if ok else " (seen: %s)" % b.js(
        "return [$('st-state').textContent, $('st-axis').textContent, [...document.querySelectorAll('.mode.on')].map(x => x.id).join(','), $('statusbar').parentElement.id]")))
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

    # 0.10: the axis name (S-0-1302.0.3) is shown and edited in the status bar
    b.click("#st-axis")
    b.check(b.until("!$('st-name-edit').hidden && document.activeElement === $('st-name-edit')"), "click the axis name: a text box")
    b.set_value("#st-name-edit", "Swivel axis")
    b.js("$('st-name-edit').dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}))")
    b.check(b.until("$('st-axis').textContent.endsWith('Swivel axis') && $('st-name-edit').hidden", 10), "Enter writes the name, status bar shows it")
    b.check(b.until(f"{axis(XMD2)}.textContent.includes('Swivel axis')"), "the tree shows the new name")
    b.click("#st-axis")
    b.set_value("#st-name-edit", "")
    b.js("$('st-name-edit').dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}))")
    b.check(b.until("$('st-axis').textContent.endsWith('Axis 2')", 10), "empty name: back to Axis 2")
    # 0.10: Reboot (C6400) restarts the drive and waits until it answers again
    b.check(b.until("!$('st-reboot').disabled"), "Reboot possible (drive enable off)")
    b.js("window.confirm = (m) => { window.__conf = m; return true; }")
    b.click("#st-reboot")
    b.check(b.js("return window.__conf.includes('C6400') && window.__conf.includes('Axis 1') && window.__conf.includes('Axis 2')"), "reboot asks first, names the drive's axes")
    b.check(b.until("$('banner').textContent.startsWith('Reboot done')", 40), "reboot done, the drive answers again")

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

    # another motor in the encoder memory (XMD2, Ab): Re-read gives F2008, Clear error loads the new motor
    tool_on(XMD2, "commissioning")
    b.until("[...document.querySelectorAll('.tab')].some(t => t.textContent === 'Step by step')")
    b.js("[...document.querySelectorAll('.tab')].find(t => t.textContent === 'Step by step').click()")   # the page was loaded again (oscilloscope)
    b.check(b.until("$('page-title').textContent.includes('Commissioning') && $('page-title').textContent.includes('XMD') && document.querySelector('.de-steplist li.on')?.textContent === '1. Motor encoder'"),
            "commissioning on XMD2")
    b.js(STEP.format("2. Motor detection"))
    b.check(b.until(f"{RESULT.format(BOX.format('Motor detection'))}.startsWith('Another motor')"), "XMD2: another motor than configured")
    b.check(b.until("$('mem-edit') && !$('mem-edit').checked"), "the unlock belongs to one axis")
    b.check(b.until(f"!{REREAD}.disabled"), "re-read possible with drive enable off")
    b.js("window.confirm = () => true")
    b.js(f"{REREAD}.click()")
    b.check(b.until("$('banner').textContent.startsWith('Re-read motor (PM → OM): done')", 20), "re-read runs PM → OM")
    b.check(b.until(f"{RESULT.format(BOX.format('Motor detection'))}.startsWith('Motor changed (F2008)')", 10), "the drive reports F2008")
    b.js("$('clear-error').click()")
    b.check(b.until(f"{RESULT.format(BOX.format('Motor detection'))}.startsWith('Loaded from the motor')", 15),
            "Clear error loads the new motor's values")
    b.js(STEP.format("1. Motor encoder"))
    b.check(b.until(f"!{SCAN}.disabled"), "scan possible with drive enable off")
    b.js(f"{SCAN}.click()")
    b.check(b.until("$('banner').textContent.startsWith('Scan encoder (CM → PM → OM): done')", 20), "scan encoder runs CM → PM → OM")
    b.js(STEP.format("2. Motor detection"))
    b.until(f"{RESULT.format(BOX.format('Motor detection'))}.startsWith('Loaded from the motor')", 15)
    b.shot("6g-motor-changed")
    b.js(NEXT)
    b.check(b.until("document.querySelector('.de-steplist li.on')?.textContent === '3. Start'"), "XMD2: Start")
    b.js("$('st-cm').click()")
    b.check(b.until(f"$('st-cm').classList.contains('on') && !{FACTORY}.disabled", 10), "XMD2 in CM")
    b.js("window.confirm = () => true")
    b.js(f"{FACTORY}.click()")
    b.check(b.until("$('banner').textContent.startsWith('Load factory settings (C0750): done')", 10), "factory settings run after the confirm")
    b.js("$('st-om').click()")
    b.check(b.until("$('st-om').classList.contains('on')", 10), "XMD2 back in OM")

    # 0.7.0 setup mode (easy startup), jog, steps and autotune on the XCS (AF from the "master")
    BTN = "[...document.querySelectorAll('#page-body button')].find(x => x.dataset.act === '{0}')"
    ROWV = "[...{0}.querySelectorAll('tr')].find(r => r.querySelector('th')?.textContent === '{1}')"
    def setrow(box, label, value):
        b.js(f"const i = {ROWV.format(BOX.format(box), label)}.querySelector('input'); i.value = arguments[0];"
             " i.dispatchEvent(new Event('input')); i.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}))", value)
        b.until("$('banner').textContent.includes('written')")
    def actual():
        return float(b.js(f"return {ROWV.format(BOX.format('Jog'), 'Actual position')}.querySelector('output').textContent") or "nan")
    tool_on(XCS, "setup mode")
    b.check(b.until("$('page-title').textContent.startsWith('Setup mode') && $('page-title').textContent.includes('XCS')"), "setup mode page opens")
    b.check(b.until(f"{BTN.format('Start setup mode')} && !{BTN.format('Start setup mode')}.disabled"), "setup mode can start")
    b.check(b.js("return [...document.querySelectorAll('button.jog')].every(x => x.disabled)"), "jog locked outside setup mode")
    layout(b, "setup mode")
    b.check(b.js("return new Set([...document.querySelectorAll('#page-body .de-btns > button')].map(x => Math.round(x.getBoundingClientRect().width))).size === 1"),
            "setup mode: every button the same width")
    b.js("window.__conf = ''; window.confirm = (m) => { window.__conf = m; return true; }")
    b.js(f"{BTN.format('Start setup mode')}.click()")
    b.check(b.until("$('banner').textContent.startsWith('Start setup mode: active')", 20), "setup mode starts (C4700)")
    b.check(b.js("return window.__conf.includes('WARNING: drive enable is ON from the control')"), "warns: the control had drive enable on")
    b.check(b.until(f"{ROWV.format(BOX.format('Setup mode'), 'Setup mode')}.querySelector('.de-lamp').dataset.state === 'warn'"),
            "setup mode lamp on (P-0-0115 bit 11)")
    b.check(b.until(f"!{BTN.format('Drive enable on')}.disabled", 10), "drive enable can be switched on")
    b.js(f"{BTN.format('Drive enable on')}.click()")
    b.check(b.until("$('banner').textContent.startsWith('Drive enable on: on')", 15), "drive enable on (P-0-0120)")
    b.check(b.until("[...document.querySelectorAll('button.jog')].every(x => !x.disabled)", 10), "jog buttons enabled")
    b.until(f"{ROWV.format(BOX.format('Jog'), 'Actual position')}.querySelector('output').textContent.match(/\\d/)")
    p0 = actual()
    b.js("const j = [...document.querySelectorAll('button.jog')].find(x => x.dataset.dir === '+'); j.dispatchEvent(new PointerEvent('pointerdown', {button: 0, pointerId: 1, bubbles: true}))")
    time.sleep(2.5)
    b.check(b.js("return document.querySelector('button.jog.on')?.dataset.dir === '+'"), "jog + shown as held")
    b.js("const j = [...document.querySelectorAll('button.jog')].find(x => x.dataset.dir === '+'); j.dispatchEvent(new PointerEvent('pointerup', {button: 0, pointerId: 1, bubbles: true}))")
    time.sleep(2.5)
    p1 = actual()
    b.check(p1 > p0 + 5, f"held jog + moves the axis ({p0} -> {p1})")
    time.sleep(2.5)
    b.check(abs(actual() - p1) < 0.5, "released: the axis stands")
    b.shot("7a-setup-jog")
    b.js(f"const i = document.querySelector('input.de-step'); i.value = '30'")
    b.js(f"{BTN.format('Step +')}.click()")
    b.check(b.until("$('banner').textContent.startsWith('Step +: started')", 10), "step + starts")
    time.sleep(6)
    b.check(abs(actual() - (p1 + 30)) < 1, "step + moved 30")
    # autotune: P-0-0165 = 0x2FB (travel distance) as on the XCS2; velocity etc. 0 -> start refused until set
    tool_on(XCS, "autotune")
    b.check(b.until("$('page-title').textContent.startsWith('Autotune')"), "autotune page opens")
    b.check(b.until(f"{radio('What to optimize', 'On')}?.checked === true"), "options read from P-0-0165")
    b.check(b.until(f"{radio('Motion range', 'Travel distance from here')}?.checked === true"), "travel distance (bit 9)")
    b.check(b.until("$('tune-state').textContent === 'Not run on this axis yet'"), "no autotune result yet")
    b.js(f"{BTN.format('Start autotune (C1800)')}.click()")
    b.check(b.until("$('banner').textContent.includes('P-0-0171')", 10), "start refused while the velocity is 0")
    setrow("Motion range", "Travel distance", "90")
    setrow("Motion range", "Velocity", "100")
    setrow("Motion range", "Acceleration", "50")
    b.js(f"{BTN.format('Start autotune (C1800)')}.click()")
    b.check(b.until("$('banner').textContent.includes('C1806')", 10), "0.11: travel too short for velocity/acceleration refused before C1806")
    setrow("Motion range", "Travel distance", "180")
    layout(b, "autotune")
    b.check(b.js("return new Set([...document.querySelectorAll('#page-body .de-btns > button')].map(x => Math.round(x.getBoundingClientRect().width))).size === 1"),
            "autotune: every button the same width")
    b.js(f"{BTN.format('Start autotune (C1800)')}.click()")
    b.check(b.js("return window.__conf.includes('MOVES BY ITSELF')"), "autotune confirm warns that the axis moves")
    b.check(b.until("$('tune-state').textContent.startsWith('Done')", 30), "autotune done")
    b.check(b.until("document.querySelectorAll('.de-cmp tbody tr.changed').length >= 3"), "result: changed values marked")
    b.shot("7b-autotune")
    b.js(f"{BTN.format('Undo autotune')}.click()")
    b.check(b.until("$('banner').textContent.startsWith('Undo autotune: done')", 15), "undo writes the old values back")
    b.check(b.until("$('tune-state').textContent.includes('undone')", 10), "result marked undone")
    tool_on(XCS, "setup mode")
    b.check(b.until(f"{BTN.format('Exit setup mode')} && !{BTN.format('Exit setup mode')}.disabled", 10), "exit possible")
    b.js(f"{BTN.format('Exit setup mode')}.click()")
    b.check(b.until("$('banner').textContent.startsWith('Exit setup mode: off')", 20), "setup mode exits")

    # 0.8.0 Safety page: the XCS has STO only (like the XCS2 at .22), the XMD's axis 1 has SafeMotion
    def out_of(box, label):
        return f"{ROWV.format(BOX.format(box), label)}?.querySelector('output')?.textContent"
    tool_on(XCS, "safety")
    b.check(b.until("$('page-title').textContent.startsWith('Safety') && $('page-title').textContent.includes('XCS')"), "safety page opens")
    b.check(b.until(f"{ROWV.format(BOX.format('Safety diagnostics'), 'STO selected')}?.querySelector('.de-lamp').dataset.state === 'warn'"),
            "STO selected (P-0-0106 bit 1)")
    b.check(b.until(f"{out_of('Safety diagnostics', 'STO error')} === 'No error'"), "no STO error")
    b.check(b.js(f"return {BOX.format('Identification')}.textContent.includes('Not on this drive')"), "no SafeMotion on the XCS: identification not on this drive")
    unfold("E-Stop")
    b.check(b.until(f"{out_of('E-Stop', 'E-Stop input')} === 'Not actuated'"), "E-Stop input not actuated")
    unfold("Holding brake check")
    b.check(b.until(f"{out_of('Holding brake check', 'Next check due')}?.startsWith('Overdue by')"), "brake check overdue (P-0-0549 + P-0-0550 < P-0-0190)")
    b.check(b.until(f"{BTN.format('Brake check (C2100)')}?.disabled && {BTN.format('Brake check (C2100)')}.title.includes('drive enable')"),
            "brake check needs drive enable")
    layout(b, "safety")
    b.shot("8a-safety-sto")
    tool_on(XMD1, "safety")
    b.check(b.until("$('page-title').textContent.includes('XMD')"), "safety page on XMD axis 1")
    b.check(b.until(f"{out_of('Safety diagnostics', 'SafeMotion state')} === 'Normal operation (NO)'"), "SafeMotion: normal operation")
    unfold("Identification")
    b.check(b.until(f"{out_of('Identification', 'Packages detected')} === 'SafeMotion Position'"), "SafeMotion package decoded")
    unfold("Configuration integrity")
    b.check(b.until(f"{out_of('Configuration integrity', 'Configuration changed at')} === '200.0'"), "configuration change in operating hours")
    b.shot("8b-safety-smo")

    # 0.10: search and status in one band above the page AND the watchlist; search not inside the status bar
    b.check(b.js("const ab = $('axisbar'), sb = $('statusbar'), w = $('watch'); return !ab.hidden && ab.contains(sb) && ab.contains($('search'))"
                 " && !sb.contains($('search')) && ab.parentElement.classList.contains('main')"
                 " && w.getBoundingClientRect().top >= ab.getBoundingClientRect().bottom - 1"
                 " && sb.getBoundingClientRect().bottom <= $('search').closest('label').getBoundingClientRect().top"
                 " && Math.abs(sb.getBoundingClientRect().width - ab.getBoundingClientRect().width + 32) < 4"),
            "status bar on top (full width), search under it, both above the page and the watchlist")

    # 0.9.0 Serial commissioning: per-axis or set backup, restore by mapping (parallel), firmware in parallel + restart
    b.check(b.js("return !document.querySelector('.node[data-page=\"serial\"]') && !document.body.textContent.includes('Serial commissioning')"),
            "serial commissioning is not reachable from the Drives window")
    b.open(URL + "serial?token=dev")                     # its own ctrlX menu entry (embedded)
    b.check(b.until("$('page-title').textContent === 'Serial commissioning' && document.querySelectorAll('.ser-drives input[data-axis]').length === 3"),
            "serial commissioning page at /serial lists 3 axes")
    b.check(b.js("return document.body.classList.contains('serial-window') && getComputedStyle(document.querySelector('.tree')).display === 'none'"
                 " && getComputedStyle($('statusbar')).display === 'none'"), "serial page: no drive tree, no axis status bar")
    XCSAX = "XCS-7260109033456/subdevice-0"
    XMDAX1, XMDAX2 = "XMD-7260207098639/subdevice-0", "XMD-7260207098639/subdevice-1"
    b.check(b.js("return document.querySelectorAll('.ser-drives button[data-act=\"Back up axis\"]').length === 3"
                 " && document.querySelectorAll('.ser-drives button[data-act=\"Restore axis\"]').length === 3"),
            "every axis row has its own Back up and Restore (0.11: always shown)")
    b.check(b.js("return !document.querySelector('input[name=\"ser-backup\"]') && !document.querySelector('button[data-act=\"Select all\"]')"
                 " && !document.querySelector('select[aria-label=\"Parameter file for the checked axes\"]') && !document.querySelector('button[data-act=\"Apply to checked\"]')"
                 " && !document.querySelector('select[aria-label=\"Parameter set\"]')"),
            "0.11/0.13: no backup option buttons, no All/None buttons, no restore file selector, no parameter set drop-down")
    b.check(b.js("return document.querySelectorAll('.ser-drives button[data-act=\"Install firmware\"]').length === 2"
                 " && [...document.querySelectorAll('.ser-drives button[data-act=\"Install firmware\"]')].every(x => x.disabled)"),
            "0.13: an Install button in each drive row, locked until a firmware file is chosen")
    b.check(b.js(f"const r = document.querySelector('tr[data-axis=\"{XCSAX}\"]'), bt = r.querySelector('button[data-act=\"Back up axis\"]'), sel = r.querySelector('select.ser-kind');"
                 " return Math.abs(bt.getBoundingClientRect().height - sel.getBoundingClientRect().height) <= 1"),
            "row Back up button as tall as the drop-downs")
    b.js("document.querySelector('.ser-drives thead input[type=checkbox]').click()")
    b.check(b.until("[...document.querySelectorAll('.ser-drives input[data-axis]')].every(c => c.checked)"), "header check box checks every axis")
    b.js("document.querySelector('.ser-drives thead input[type=checkbox]').click()")
    b.check(b.until("[...document.querySelectorAll('.ser-drives input[data-axis]')].every(c => !c.checked)"), "and unchecks them again")
    b.js(f"document.querySelector('button[data-act=\"Back up axis\"][data-axis=\"{XCSAX}\"]').click()")
    b.check(b.js(f"return document.querySelector('select.ser-kind[data-axis=\"{XCSAX}\"]').value === 'backup'"), "each row has its own backup type")
    b.check(b.until(f"document.querySelector('tr[data-axis=\"{XCSAX}\"] .ser-axis-job').textContent.startsWith('✓ XCS2_')", 20),
            "per-axis backup saved the XCS axis to its own file")
    b.check(b.until(f"document.querySelector('tr[data-axis=\"{XCSAX}\"] .ser-row-prog-text').textContent === 'Backup: done'"), "progress shown in the axis row")
    b.check(b.js(f"const c = document.querySelector('tr[data-axis=\"{XCSAX}\"] td.ser-axis-check'), d = document.querySelector('tr.ser-drive td');"
                 " return c.querySelector('input').getBoundingClientRect().left - d.querySelector('input').getBoundingClientRect().left >= 16"),
            "axis check boxes indented like the axis names")
    b.check(b.until(f"{BTN.format('Back up set')}.disabled"), "nothing checked: set backup locked")
    b.js("document.querySelector('.ser-drives tr.ser-drive[data-drive=\"XMD-7260207098639\"] input').click()")
    b.check(b.until("[...document.querySelectorAll('.ser-drives input[data-axis]')].filter(c => c.checked).length === 2"), "drive check box checks both XMD axes")
    b.js("const i = document.querySelector('#page-body input.de-box[aria-label=\"Set name\"]'); i.value = 'uiset'")
    b.js(f"{BTN.format('Back up set')}.click()")
    b.check(b.until("$('ser-state').textContent.startsWith('Backup of set uiset: done')", 30), "backup set done")
    b.check(b.js("return document.querySelectorAll('.ser-progress tbody tr.st-done').length === 2"), "both axes saved")
    b.check(b.js(f"return document.querySelector('tr[data-axis=\"{XMDAX2}\"] .ser-row-prog-text').textContent === 'Backup: done'"), "set backup: progress in each axis row")
    # restore: the set in each XMD row (each gets its own axis's file), then Restore checked axes
    for ax in (XMDAX1, XMDAX2):
        b.until(f"[...document.querySelector('select[aria-label^=\"Parameter file\"][data-axis=\"{ax}\"]').options].some(o => o.value === 'set:uiset')")
        b.js(f"const s = document.querySelector('select[aria-label^=\"Parameter file\"][data-axis=\"{ax}\"]'); s.value = 'set:uiset'; s.dispatchEvent(new Event('change'))")
    b.check(b.until(f"document.querySelector('select[aria-label^=\"Axis in file\"][data-axis=\"{XMDAX2}\"]').value === 'uiset_XMD-7260207098639_subdevice-1.par'"
                    f" && document.querySelector('select[aria-label^=\"Axis in file\"][data-axis=\"{XMDAX1}\"]').value === 'uiset_XMD-7260207098639_subdevice-0.par'"),
            "a set in a row: each axis gets its own file from the set")
    b.check(b.js(f"return document.querySelector('button[data-act=\"Restore axis\"][data-axis=\"{XCSAX}\"]').disabled"), "row Restore locked without a file")
    b.js(f"const s = document.querySelector('select[aria-label^=\"Parameter file\"][data-axis=\"{XCSAX}\"]');"
         " const o = [...s.options].find(o => o.value.startsWith('file:XCS2_')); s.value = o.value; s.dispatchEvent(new Event('change'))")
    b.check(b.until(f"document.querySelector('select[aria-label^=\"Axis in file\"][data-axis=\"{XCSAX}\"]').disabled"
                    f" && !document.querySelector('button[data-act=\"Restore axis\"][data-axis=\"{XCSAX}\"]').disabled"), "single file: no axis to choose, row Restore possible")
    b.js("window.confirm = (m) => { window.__conf = m; return true; }")
    b.check(b.until(f"!{BTN.format('Restore parameters')}.disabled", 10), "restore of the checked axes possible")
    b.js(f"{BTN.format('Restore parameters')}.click()")
    b.check(b.until("$('ser-state').textContent.startsWith('Restore: done')", 30), "restore done")
    b.check(b.js("return window.__conf.includes('uiset_XMD-7260207098639_subdevice-1.par') && window.__conf.includes('stays in PM') && window.__conf.includes('Restore 2 axes')"
                 " && !window.__conf.includes('XCS2_')"),
            "restore confirm: only the checked axes, each with its file")
    b.check(b.js("return $('ser-state').textContent.includes('with warnings') && [...document.querySelectorAll('.ser-progress td.k-warning')].some(td => td.textContent.includes('refused'))"),
            "parameters the master owns refused: shown as a warning")
    b.check(b.until(f"document.querySelector('tr[data-axis=\"{XMDAX1}\"]').children[6].textContent === 'PM'", 10), "restored axes were switched to PM and stay there")
    b.check(b.js(f"const td = document.querySelector('tr[data-axis=\"{XMDAX1}\"]').children[2]; return td.classList.contains('ser-row-prog')"
                 " && td.textContent.includes('Restore: done') && td.textContent.includes('uiset_XMD-7260207098639_subdevice-0.par') && td.textContent.includes('refused')"),
            "restore result (state, file, refused parameters) next to the axis name")
    b.check(b.js(f"const d = document.querySelector('tr[data-axis=\"{XMDAX1}\"] details.ser-row-more'); return !!d && !d.hidden && !d.open"
                 " && [...d.querySelectorAll('li')].some(li => li.textContent.startsWith('P-0-0004.0.0: 700A'))"),
            "a Details link lists the refused parameters")
    # one axis with its own Restore button (the axis's load job)
    b.js(f"document.querySelector('button[data-act=\"Restore axis\"][data-axis=\"{XMDAX2}\"]').click()")
    b.js("window.__pj = null; (async () => { for (let i = 0; i < 100; i++) { const j = await api('GET', '/axes/XMD-7260207098639/subdevice-1/parjob');"
         " if (j.action === 'load' && j.state !== 'running') { window.__pj = j; return; } await new Promise((r) => setTimeout(r, 300)); } })()")
    b.check(b.until(f"window.__pj && window.__pj.state === 'done'"
                    f" && document.querySelector('tr[data-axis=\"{XMDAX2}\"] .ser-row-prog-text').textContent === 'Restore: done'", 30),
            "row Restore: progress and result in that row")
    b.check(b.js("return window.__conf.includes('uiset_XMD-7260207098639_subdevice-1.par') && window.__conf.includes('PM')"), "row Restore asks first, names the file")
    # 0.12 projects: Save = set backup of the checked axes + project file; Load fills the table with a best guess
    b.js("document.querySelector('.ser-drives thead input[type=checkbox]').checked && document.querySelector('.ser-drives thead input[type=checkbox]').click()")
    b.js("document.querySelector('.ser-drives thead input[type=checkbox]').click()")
    b.until("[...document.querySelectorAll('.ser-drives input[data-axis]')].every(c => c.checked)")
    b.check(b.js("const i = document.querySelector('input[aria-label=\"Project name\"]');"
                 " return !!i && !!i.closest('.ser-project-save') && !!i.closest('.ser-project-save').querySelector('button[data-act=\"Save project\"]')"),
            "project name and Save on one line (0.14)")
    b.js("const i = document.querySelector('input[aria-label=\"Project name\"]'); i.value = 'uiproj'")
    b.js(f"{BTN.format('Save project')}.click()")
    b.check(b.until("$('ser-state').textContent.startsWith('Backup of set uiproj: done')", 40), "save project: set backup of the checked axes done")
    b.check(b.until("[...$('ser-project').options].some(o => o.value === 'uiproj' && o.textContent.includes('2 drives, 3 axes'))", 10),
            "the project is listed with its drives and axes")
    b.js("document.querySelector('.ser-drives thead input[type=checkbox]').click()")      # uncheck all, clear the table
    b.js(f"const s = document.querySelector('select[aria-label^=\"Parameter file\"][data-axis=\"{XMDAX1}\"]'); s.value = ''; s.dispatchEvent(new Event('change'))")
    b.js("$('ser-project').value = 'uiproj'; document.querySelector('button[data-act=\"Load project\"]').click()")
    b.check(b.until("$('banner').textContent.startsWith('Project uiproj loaded: 3 of 3 axes matched')", 10), "load project: every axis matched")
    b.check(b.until(f"document.querySelector('select[aria-label^=\"Parameter file\"][data-axis=\"{XMDAX1}\"]').value === 'set:uiproj'"
                    f" && document.querySelector('select[aria-label^=\"Axis in file\"][data-axis=\"{XMDAX2}\"]').value === 'uiproj_XMD-7260207098639_subdevice-1.par'"),
            "load fills each axis row with its file from the project's set")
    b.check(b.js("return [...document.querySelectorAll('.ser-drives input[data-axis]')].every(c => c.checked)"), "loaded axes are checked (ready for Restore checked axes)")
    b.check(b.js("return [...$('ser-project-match').querySelectorAll('tbody tr')].length === 2"
                 " && [...$('ser-project-match').querySelectorAll('tbody tr')].every(r => r.textContent.includes('same serial number'))"),
            "match table: both drives found by serial number")
    b.js("$('ser-project-match').scrollIntoView()")
    b.shot("9b-serial-project")
    # 0.10 Files box at the bottom: drop area, list with icons, WebDAV upload / download / delete (fake share)
    b.check(b.js("const f = $('ser-files'); return !!f && f === [...document.querySelectorAll('#page-body fieldset')].pop() && !!f.querySelector('.ser-drop')"),
            "Files box is the last box, with a drop area")
    b.js("window.__up = 0; fetch('/solutions/webdav/appdata/DRIVEConnect/' + 'FWA-XD1-AXS-V-0612N-NN-00.fwa', {method: 'PUT', headers: {Authorization: 'Bearer dev'}, body: new Blob(['x'.repeat(4096)])})"
         ".then(r => serLoadLists().then(() => { window.__up = r.status; }), e => { window.__up = e.message; })")
    b.check(b.until("window.__up === 201", 10), "firmware file uploaded over WebDAV")
    b.js("serUploadAll([new File(['x'.repeat(100)], 'dropped-test.par')])")
    b.check(b.until("[...document.querySelectorAll('#ser-files tr[data-file]')].some(r => r.dataset.file === 'dropped-test.par')", 10),
            "a dropped .par file is uploaded and listed")
    b.check(b.until("[...document.querySelectorAll('#ser-files button[data-act=\"Download file\"]')].some(x => x.dataset.file === 'uiset_XMD-7260207098639_subdevice-0.par')"
                    " && document.querySelector('#ser-files button[data-act=\"Delete file\"] svg')"),
            "parameter files listed with download and delete icons")
    b.check(b.js("return ![...document.querySelectorAll('#ser-files td')].some(td => td.textContent.startsWith('_de-import'))"), "import copies are not listed")
    b.js("window.__dl = 0; fetch('/solutions/webdav/appdata/DRIVEConnect/' + 'uiset_XMD-7260207098639_subdevice-0.par', {headers: {Authorization: 'Bearer dev'}}).then(r => r.text()).then(t => { window.__dl = t.slice(0, 12); })")
    b.check(b.until("window.__dl === 'SERCOS-ASCII'"), "download over WebDAV gives the file")
    b.js("window.confirm = (m) => { window.__conf = m; return true; }")
    b.js("document.querySelector('#ser-files button[data-act=\"Delete file\"][data-file=\"dropped-test.par\"]').click()")
    b.check(b.until("![...document.querySelectorAll('#ser-files tr[data-file]')].some(r => r.dataset.file === 'dropped-test.par')", 10)
            and b.js("return window.__conf.includes('dropped-test.par')"), "delete asks first and removes the file")
    b.js("document.querySelector('#ser-files .tab[data-kind=\"fw\"]').click()")
    b.check(b.until("[...document.querySelectorAll('#ser-files tr[data-file]')].some(r => r.dataset.file === 'FWA-XD1-AXS-V-0612N-NN-00.fwa')"), "Firmware tab lists the uploaded file")
    b.js("$('ser-files').scrollIntoView()")
    b.shot("9a-serial-files")
    # firmware: one file for all, manual restart, XCS refused (AF), XMD downloaded then restarted by the button
    b.until("[...document.querySelectorAll('select[aria-label=\"Firmware file for every drive\"] option')].some(o => o.value === 'FWA-XD1-AXS-V-0612N-NN-00.fwa')")
    b.js("document.querySelector('select[aria-label=\"Firmware file for every drive\"]').value = 'FWA-XD1-AXS-V-0612N-NN-00.fwa'")
    b.js(f"{BTN.format('Apply firmware to all')}.click()")
    b.check(b.until("[...document.querySelectorAll('.ser-drives select[data-drive]')].every(s => s.value === 'FWA-XD1-AXS-V-0612N-NN-00.fwa')"), "apply to all: every drive gets the file")
    b.check(b.until("$('ser-fw-order').textContent === 'XMD2 @1009 → XCS2 @1008'"), "restart order: last drive on the bus first")
    b.check(b.until("[...document.querySelectorAll('.ser-drives button[data-act=\"Install firmware\"]')].every(x => !x.disabled)"), "Install enabled once the drive has a firmware file")
    b.check(b.js("const r = document.querySelector('tr.ser-drive[data-drive=\"XMD-7260207098639\"]'), bt = r.querySelector('button[data-act=\"Install firmware\"]'), sel = r.querySelector('select[data-drive]');"
                 " return Math.abs(bt.getBoundingClientRect().height - sel.getBoundingClientRect().height) <= 1"), "Install as tall as the firmware drop-down")
    b.check(b.js("return new Set([...document.querySelectorAll('#page-body fieldset > table .de-btns > button')].map(x => Math.round(x.getBoundingClientRect().width)).filter(w => w > 0)).size === 1"),
            "serial commissioning: every button the same width")
    b.js("document.querySelector('input[name=\"ser-restart\"][value=\"manual\"]').click()")
    b.check(b.until(f"!{BTN.format('Firmware download')}.disabled", 10), "firmware download possible")
    b.check(b.js(f"return {BTN.format('Restart drives')}.disabled"), "nothing to restart yet")
    b.js(f"{BTN.format('Firmware download')}.click()")
    b.check(b.js("return window.__conf.includes('at the same time') && window.__conf.includes('Restart drives')"), "confirm: parallel, manual restart")
    # XCS may or may not still be enabled here (earlier checks change it); refusal + "the others go on" is a unit test
    b.check(b.until("$('ser-state').textContent.includes('drives wait for Restart drives')", 60), "downloaded drives wait for the restart")
    b.check(b.js("return [...document.querySelectorAll('.ser-progress tbody tr.st-downloaded')].some(r => r.textContent.includes('XMD'))"),
            "XMD downloaded")
    b.check(b.js("return document.querySelector('tr.ser-drive[data-drive=\"XMD-7260207098639\"] .ser-row-prog-text').textContent === 'Firmware: restart needed'"),
            "firmware progress shown in the drive row")
    b.check(b.until(f"!{BTN.format('Restart drives')}.disabled"), "Restart drives possible")
    b.js(f"{BTN.format('Restart drives')}.click()")
    b.check(b.until("$('ser-state').textContent.startsWith('Restart: done')", 60), "restart done")
    b.check(b.js("return [...document.querySelectorAll('.ser-progress tbody tr td:last-child')].every(td => td.textContent.endsWith('FWA-XD1-AXS-V-0612N-NN-00'))"),
            "new firmware read back after the restart")
    b.shot("9-serial")
    # 0.13: Install in one drive row = that drive alone
    b.js("window.confirm = (m) => { window.__conf = m; return true; }")
    b.js("document.querySelector('button[data-act=\"Install firmware\"][data-drive=\"XMD-7260207098639\"]').click()")
    b.check(b.until("SER_JOB_ONE()".replace("SER_JOB_ONE()", "$('ser-state').textContent.includes('drives wait for Restart drives') || $('ser-state').textContent.startsWith('Firmware')"), 60)
            and b.until("document.querySelectorAll('.ser-progress tbody tr').length === 1", 10), "row Install: a firmware job for that one drive")
    b.check(b.js("return window.__conf.startsWith('Install FWA-XD1-AXS-V-0612N-NN-00.fwa into XMD2')"), "row Install asks first, names file and drive")
    # 0.13: embedded in the ctrlX page -> "Open in new window" link at the top; not shown in its own window
    b.check(b.js("return $('open-window').hidden"), "own window: no 'Open in new window' link")
    b.js(f"const f = document.createElement('iframe'); f.id = '__emb'; f.src = {URL!r} + '?token=dev'; f.style.width = '1200px'; f.style.height = '400px'; document.body.appendChild(f)")
    b.check(b.until("(() => { const d = $('__emb').contentDocument; const a = d && d.getElementById('open-window'); return !!a && !a.hidden && a.target === '_blank' && a.href.includes('token=dev'); })()", 15),
            "embedded: 'Open in new window' link at the top, same page in a new tab")
finally:
    b.close()
sys.exit(b.finish())
