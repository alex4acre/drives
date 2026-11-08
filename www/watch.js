// SPDX-License-Identifier: MIT
// Watchlist (user 2026-11-08): a collapsible panel on the right of the main window with parameters of any axis,
// added by right-click on a parameter ("Add to watchlist", app.js). Kept in this browser only (localStorage
// "de-watch", the user's choice). While the panel is open the values are read every S.config.values_ms, one request
// per axis; writable values are edited in place and Enter writes (no confirm dialog, like everywhere in the app).
// Uses el/api/banner/$/every (framework, app.js), full (views.js), axisUrl (app.js), scAllAxes (scope.js).

"use strict";

const W = { items: [], open: false, vals: {}, busy: false };  // items: [{ drive, sub, idn (full) }]; folded until used
const W_MAX = 60;
const wKey = (it) => `${it.drive}/${it.sub}/${it.idn}`;
const wShort = (idn) => idn.replace(/\.0\.0$/, "");

function wSave() {
  try { localStorage.setItem("de-watch", JSON.stringify({ items: W.items, open: W.open })); } catch (e) { /* no storage */ }
}

function wLoad() {
  try {
    const s = JSON.parse(localStorage.getItem("de-watch") || "null");
    if (!s) return;
    W.items = Array.isArray(s.items) ? s.items.filter((x) => x && x.drive && x.sub && x.idn) : [];
    W.open = !!s.open && W.items.length > 0;
  } catch (e) { /* none */ }
}

function wAxisLabel(it) {
  const a = scAllAxes().find((x) => x.drive === it.drive && x.sub === it.sub);
  return a ? a.label : `${it.drive} · ${it.sub} (not found)`;
}

// right-click "Add to watchlist"
function watchAdd(drive, sub, idn) {
  const it = { drive, sub, idn: full(idn) };
  if (W.items.some((x) => wKey(x) === wKey(it))) banner(`${wShort(it.idn)} is already in the watchlist`, true);
  else if (W.items.length >= W_MAX) { banner(`The watchlist holds at most ${W_MAX} parameters`); return; }
  else {
    W.items.push(it);
    banner(`${wShort(it.idn)} added to the watchlist`, true);
  }
  W.open = true;
  wSave();
  wRender();
  wPoll();
}

function wGroups() {
  const groups = new Map();
  for (const it of W.items) {
    const k = `${it.drive}/${it.sub}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it);
  }
  return groups;
}

function wRender() {
  const box = $("watch");
  if (!box) return;
  box.classList.toggle("open", W.open);
  const tog = $("watch-toggle");
  tog.setAttribute("aria-expanded", String(W.open));
  tog.title = W.open ? "Hide the watchlist" : "Show the watchlist";
  $("watch-count").textContent = W.items.length ? `(${W.items.length})` : "";
  $("watch-clear").disabled = !W.items.length;
  const body = $("watch-body");
  body.replaceChildren();
  if (!W.items.length) {
    body.appendChild(el("p", "hint pad", "Empty: right-click a parameter (parameter list, search result or a value on a page) and choose “Add to watchlist”."));
    return;
  }
  const t = el("table", "watch-table");
  for (const its of wGroups().values()) {
    const tb = el("tbody");
    const hr = el("tr", "watch-axis");
    const th = el("th", "", wAxisLabel(its[0]));
    th.colSpan = 4;
    th.scope = "rowgroup";
    hr.appendChild(th);
    tb.appendChild(hr);
    for (const it of its) {
      const tr = el("tr");
      tr.dataset.w = wKey(it);
      const name = el("th", "watch-name");
      name.scope = "row";
      name.append(el("span", "mono", wShort(it.idn)), el("span", "watch-sub", (S.catalog && S.catalog.names[it.idn]) || ""));
      const val = el("td", "watch-val");
      const unit = el("td", "watch-unit");
      const rm = el("button", "icon-btn watch-rm", "×");
      rm.title = "Remove from the watchlist";
      rm.setAttribute("aria-label", "Remove " + wShort(it.idn));
      rm.onclick = () => {
        W.items = W.items.filter((x) => wKey(x) !== wKey(it));
        wSave();
        wRender();
      };
      const tdRm = el("td");
      tdRm.appendChild(rm);
      tr.append(name, val, unit, tdRm);
      tb.appendChild(tr);
      wFill(it, tr);
    }
    t.appendChild(tb);
  }
  body.appendChild(t);
}

// one row's value: a box for writable values (left alone while it has the focus or unsaved text), else text
function wFill(it, tr) {
  const p = W.vals[wKey(it)];
  const [name, val, unit] = tr.children;
  if (p && p.name) name.title = `${p.name} (${wShort(it.idn)})`;
  unit.textContent = p && !p.error ? p.unit || "" : "";
  const attr = (p && p.attribute) || {};
  const writable = p && !p.error && !attr.readonly && !attr.command && !p.list;
  let inp = val.querySelector("input");
  if (!writable) {
    const out = el("output", "de-out" + (p && p.error ? " na" : ""), !p ? "…" : p.error ? "not readable" : String(p.value ?? ""));
    out.title = p && p.error ? p.error : "Read-only value";
    val.replaceChildren(out);
    return;
  }
  if (!inp) {
    inp = el("input", "de-box watch-input");
    inp.type = "text";
    inp.setAttribute("aria-label", wShort(it.idn));
    inp.title = "Edit and press Enter to write it to the drive (Esc: undo). " + lockTitle(attr);
    inp.oninput = () => inp.classList.toggle("dirty", inp.value !== inp.dataset.orig);
    inp.onkeydown = (ev) => {
      if (ev.key === "Enter") wWrite(it, inp);
      if (ev.key === "Escape") { inp.value = inp.dataset.orig; inp.classList.remove("dirty", "bad"); }
    };
    val.replaceChildren(inp);
  } else if (document.activeElement === inp || inp.classList.contains("dirty")) return;
  inp.value = inp.dataset.orig = String(p.value ?? "");
}

async function wWrite(it, inp) {
  inp.disabled = true;
  try {
    const p = await api("PUT", axisUrl(it.drive, it.sub) + "/params/" + encodeURIComponent(it.idn), { value: inp.value });
    W.vals[wKey(it)] = p;
    inp.classList.remove("dirty", "bad");
    inp.value = inp.dataset.orig = String(p.value ?? "");
    banner(`${wShort(it.idn)} written: ${p.value}${p.unit ? " " + p.unit : ""}`, true);
  } catch (e) {
    inp.classList.add("bad");
    banner(`${wShort(it.idn)} not written: ${e.message}`);
  }
  inp.disabled = false;
}

async function wPoll() {
  if (!W.open || !W.items.length || W.busy || document.hidden) return;
  W.busy = true;
  try {
    await Promise.all([...wGroups().values()].map(async (its) => {
      const { drive, sub } = its[0];
      try {
        const ps = await api("GET", axisUrl(drive, sub) + "/params?idns=" + encodeURIComponent(its.map((i) => i.idn).join(",")));
        for (const p of ps) W.vals[`${drive}/${sub}/${p.idn}`] = p;
      } catch (e) {
        for (const it of its) W.vals[wKey(it)] = { error: e.message };
      }
    }));
  } finally {
    W.busy = false;
  }
  document.querySelectorAll("#watch-body tr[data-w]").forEach((tr) => {
    const it = W.items.find((x) => wKey(x) === tr.dataset.w);
    if (it) wFill(it, tr);
  });
}

function watchInit() {
  wLoad();
  $("watch-toggle").onclick = () => {
    W.open = !W.open;
    wSave();
    wRender();
    wPoll();
  };
  $("watch-clear").onclick = () => {
    if (!W.items.length || !confirm(`Remove all ${W.items.length} parameters from the watchlist?`)) return;
    W.items = [];
    wSave();
    wRender();
  };
  wRender();
  wPoll();
  every((S.config && S.config.values_ms) || 1000, () => wPoll().catch(() => {}));
}
