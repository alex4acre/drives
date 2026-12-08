// SPDX-License-Identifier: MIT
// My page (user 0.15): boxes pinned from the parameter pages, on one page under every axis.
// One page, a template: it shows the SELECTED axis; kept in this browser (localStorage "de-mypage").
// How: each pinned box's page is built in the background ("harvest": dePage gives a detached div, deFinish does nothing),
// the pinned boxes are moved onto My page with their controls, then My page reads and listens like any page.
// Only the parameter pages below; tool pages (commissioning, setup, autotune, backup, compare) run jobs of their own.
// de.js adds the pin button only when this file is loaded, so backup-explorer (which reuses de.js) is unchanged.

const MP_KEY = "de-mypage";
const MP_PAGE = "my page";

// page id (dePage's first argument) -> how to build it on a tab, and its remembered tab (restored after a harvest)
const MP_PAGES = {
  "overview": { label: "Overview", open: () => openOverview() },
  "scaling": { label: "Scaling", open: (t) => openScaling(t), get: () => scalingTab, set: (v) => { scalingTab = v; } },
  "limits": { label: "Limits", open: (t) => openLimits(t), get: () => limitsTab, set: (v) => { limitsTab = v; } },
  "master communication": { label: "Master communication", open: () => openMasterComm() },
  "diagnostics": { label: "Diagnostics", open: (t) => openDiagnostics(t), get: () => diagTab, set: (v) => { diagTab = v; } },
  "measuring systems": { label: "Measuring systems", open: () => openMeasuring() },
  "drive control loops": { label: "Drive control loops", open: (t) => openLoops(t), get: () => loopTab, set: (v) => { loopTab = v; } },
  "power supply": { label: "Power supply", open: () => openPower() },
  "safety": { label: "Safety", open: () => openSafety() },
};

const mpId = (p) => `${p.page}/${p.tab || ""}|${p.box}`;

function mpLoad() {
  try {
    const v = JSON.parse(localStorage.getItem(MP_KEY) || "[]");
    return Array.isArray(v) ? v.filter((p) => p && MP_PAGES[p.page] && typeof p.box === "string") : [];
  } catch (e) { return []; }
}

function mpSave(pins) {
  try { localStorage.setItem(MP_KEY, JSON.stringify(pins)); } catch (e) { /* no storage */ }
}

// where a box is being built: {page, tab}, or null; on My page (harvest) DE.page is "my page/<page>/<tab>"
function mpSource() {
  const parts = String(DE.page || "").split("/");
  if (parts[0] === MP_PAGE) parts.shift();
  const page = parts.shift();
  return MP_PAGES[page] ? { page, tab: parts.join("/") } : null;
}

const MP_PIN_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 3a1 1 0 0 1 .7 1.7L16 5.4v4.2l2.7 2.7a1 1 0 0 1-.7 1.7H13v6l-1 1-1-1v-6H6a1 1 0 0 1-.7-1.7L8 9.6V5.4l-.7-.7A1 1 0 0 1 8 3h8z"/></svg>';
const MP_X_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 6.4 17.6 5 12 10.6 6.4 5 5 6.4 10.6 12 5 17.6 6.4 19 12 13.4 17.6 19 19 17.6 13.4 12z"/></svg>';

// called by gb(): the pin button on parameter pages, the × on My page, nothing elsewhere (tool pages, scope, drive page)
function mpBoxButton(f, title) {
  const src = mpSource();
  if (!src) return null;
  const pin = { page: src.page, tab: src.tab, box: title };
  const b = el("button", "icon-btn mp-btn");
  b.type = "button";
  b.addEventListener("pointerdown", (ev) => ev.stopPropagation());
  if (DE.harvest) {                                   // on My page: remove
    b.classList.add("mp-remove");
    b.innerHTML = MP_X_SVG;
    b.title = `Remove “${title}” from My page`;
    b.setAttribute("aria-label", `Remove ${title} from My page`);
    b.onclick = (ev) => {
      ev.stopPropagation();
      mpSave(mpLoad().filter((p) => mpId(p) !== mpId(pin)));
      DE.groups = DE.groups.filter((g) => g.f !== f);
      f.remove();
      mpEmptyHint();
    };
    return b;
  }
  const show = () => {
    const on = mpLoad().some((p) => mpId(p) === mpId(pin));
    b.classList.toggle("on", on);
    b.title = on ? `“${title}” is on My page: click to take it off` : `Add “${title}” to My page (your own page of boxes, under every axis)`;
    b.setAttribute("aria-label", (on ? "Remove from My page: " : "Add to My page: ") + title);
    b.setAttribute("aria-pressed", String(on));
  };
  b.innerHTML = MP_PIN_SVG;
  show();
  b.onclick = (ev) => {
    ev.stopPropagation();
    const pins = mpLoad();
    if (pins.some((p) => mpId(p) === mpId(pin))) {
      mpSave(pins.filter((p) => mpId(p) !== mpId(pin)));
      banner(`“${title}” taken off My page`, true);
    } else {
      pins.push(pin);
      mpSave(pins);
      // it shows open on My page (a folded box would read nothing)
      try { localStorage.setItem(`de-fold:${MP_PAGE}/${pin.page}/${pin.tab}:${title}`, "0"); } catch (e) { /* no storage */ }
      banner(`“${title}” added to My page`, true);
    }
    show();
  };
  return b;
}

function mpEmptyHint() {
  const body = $("page-body");
  const has = body.querySelector("fieldset.gb[data-box]");
  let p = body.querySelector(":scope > .mp-empty");
  if (has) { if (p) p.remove(); return; }
  if (p) return;
  p = el("p", "hint mp-empty", "No boxes yet. Open any page (Scaling, Limits, Diagnostics, …) and click the pin in a box title: the box appears here, for whichever axis is selected.");
  body.insertBefore(p, body.querySelector(".de-grid"));
}

function openMyPage() {
  if (!S.sel) return;
  const pins = mpLoad();
  const body = dePage(MP_PAGE, "My page",
    "Your own page: the boxes you pinned on the other pages (pin icon in a box title), for the selected axis. Drag the grip to reorder, × takes a box off.");
  const grid = el("div", "de-grid mp-grid");
  body.appendChild(grid);
  // build each page once (per tab) in the background and take its pinned boxes
  const found = new Map();
  const tabs = Object.fromEntries(Object.entries(MP_PAGES).filter(([, m]) => m.get).map(([k, m]) => [k, m.get()]));
  const groups = new Map();
  for (const p of pins) {
    const k = `${p.page}/${p.tab || ""}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(p);
  }
  for (const [, list] of groups) {
    const { page, tab } = list[0];
    DE.harvest = { div: null };
    try {
      MP_PAGES[page].open(tab || undefined);
    } catch (e) {
      console.warn("My page: building", page, tab, "failed", e);
    }
    const div = DE.harvest.div;
    DE.harvest = null;
    if (!div) continue;
    for (const p of list) {
      const f = [...div.querySelectorAll("fieldset.gb[data-box]")].find((x) => x.dataset.box === p.box);
      if (f) found.set(mpId(p), f);
    }
  }
  for (const [k, m] of Object.entries(MP_PAGES)) if (m.set) m.set(tabs[k]);      // the pages keep their own tab
  const kept = new Set();
  for (const p of pins) {
    const f = found.get(mpId(p));
    if (f) {
      f.dataset.box = mpId(p);                       // unique on My page (box titles repeat across pages); reorder key
      f.dataset.boxI = String(kept.size);
      const src = el("span", "mp-src", MP_PAGES[p.page].label);
      src.title = `From the ${MP_PAGES[p.page].label} page${p.tab ? " (" + p.tab + " tab)" : ""}`;
      f.querySelector("legend").appendChild(src);
      grid.appendChild(f);
      kept.add(f);
    } else {
      const miss = el("fieldset", "gb mp-missing");
      miss.dataset.box = mpId(p);
      miss.dataset.boxI = String(kept.size);
      const lg = el("legend", "", p.box + " ");
      const x = el("button", "icon-btn mp-btn mp-remove");
      x.innerHTML = MP_X_SVG;
      x.title = `Remove “${p.box}” from My page`;
      x.setAttribute("aria-label", `Remove ${p.box} from My page`);
      x.onclick = () => { mpSave(mpLoad().filter((q) => mpId(q) !== mpId(p))); miss.remove(); mpEmptyHint(); };
      lg.appendChild(x);
      miss.append(lg, el("p", "hint", `This box isn't on the ${MP_PAGES[p.page].label} page any more (or not for this axis).`));
      grid.appendChild(miss);
    }
  }
  // only the pinned boxes read, listen and refresh
  DE.groups = DE.groups.filter((g) => kept.has(g.f));
  DE.idns = new Set(DE.groups.flatMap((g) => g.idns));
  DE.pend = new Set();
  DE.pendLive = new Set();
  DE.page = MP_PAGE;
  mpEmptyHint();
  deFinish(body, "My page " + S.sel.label);
}
