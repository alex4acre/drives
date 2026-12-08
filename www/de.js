// SPDX-License-Identifier: MIT
// Drives: the controls of the dialog pages and the Scaling dialog.
//
// Pages group their parameters like ctrlX DRIVE Engineering does, but drawn with plain HTML: each group is a
// <fieldset> holding a table (Setting | Value | Unit). Bits are radio buttons and check boxes, status bits are
// disabled check boxes, loads and temperatures are <meter>s, decoded values are <output>s. No drawings.
// Every control is bound to parameter bits or values; a write takes effect at once (Enter / click).
//
// Scaling = DRIVE Engineering's "Axis mechanics / scaling" (functions manual R911425358, Fig. 326 and 327).
// Every bit from the parameter reference R911425449 Edition 02 (ctrlX DRIVE AXS-V-06RS), e.g.
//   S-0-0076 position scaling: bits 2-0 type (001 linear, 010 rotary, 000 incremental), 3 preferred/parameter,
//            4 unit (linear m/in), 6 data reference (motor shaft/load), 7 absolute/modulo
//   S-0-0044 velocity: 2-0 type, 3, 4 unit (linear mm/in, rotary rev/deg), 5 time (min/s), 6 reference
//   S-0-0160 acceleration: 2-0 (001 linear, 010 rotary, 011 ramp time), 3, 4 (m/in, rad), 6 reference
//   S-0-0086 torque/force: 2-0 (000 percent, 001 force, 010 torque), 3, 4 (N|Nm / lbf|inlbf), 6 reference
//   S-0-0208 temperature: bit 0 (°C/°F)
//   S-0-0055 / S-0-0043 / S-0-0085 polarity: only bit 0 counts (bits 1-3 copy it); S-0-0055 bit 4 = position limits active
//   S-0-0121 / S-0-0122 load gear (motor / output revolutions), S-0-0123 feed constant
// Uses P, showValue, parseIntText, full, fieldValue, openView from views.js/app.js and api, banner, el, protectedNow, S.

"use strict";

// vals: the page's last read values; controls: each has update(); idns: every parameter the page shows
// groups: [{ f, idns, live, read }] = each box's parameters; pend/pendLive = used since the last box was made
// (rows are built before their gb(), so they belong to the next box); always = used outside any box
const DE = { vals: {}, controls: [], idns: new Set(), page: "", groups: [], pend: new Set(), pendLive: new Set(),
  always: [], alwaysLive: [] };

function deReset() {
  DE.vals = {};
  DE.controls = [];
  DE.idns = new Set();
  DE.groups = [];
  DE.pend = new Set();
  DE.pendLive = new Set();
  DE.always = [];
  DE.alwaysLive = [];
}

// a page uses these parameters (live: refresh them while their box is open)
function deUse(idns, live) {
  for (const i of [].concat(idns)) {
    DE.idns.add(full(i));
    DE.pend.add(full(i));
    if (live) DE.pendLive.add(full(i));
  }
}

// live polling = the live values of open boxes (and those outside any box)
function deLive() {
  const live = new Set(DE.alwaysLive);
  for (const g of DE.groups) if (!g.f.classList.contains("folded")) g.live.forEach((i) => live.add(i));
  P.live = [...live];
}

// a box was opened: read its parameters the first time, start its live values
function deOpenGroup(g) {
  if (!g.read) {
    g.read = true;
    if (g.idns.length) fillPage(g.idns);
  }
  deLive();
}

function deWord(idn) {
  const p = DE.vals[full(idn)];
  return p && !p.error ? parseIntText(p.value) : null;
}

const deBit = (idn, bit) => { const w = deWord(idn); return w === null ? null : (w & bit) === bit; };

function deLocked(idns) {
  return idns.some((i) => {
    const p = DE.vals[full(i)];
    return !p || p.error || (p.attribute && (p.attribute.readonly || protectedNow(p.attribute)));
  });
}

function deLockTitle(idns) {
  if (!deLocked(idns)) return "";
  const p = idns.map((i) => DE.vals[full(i)]).find((x) => x && x.attribute && x.attribute.readonly);
  if (p) return "Read-only parameter";
  const mode = (S.status[key(S.sel.drive, S.sel.sub)] || {}).mode || "?";
  return `Write-protected in the drive's current mode (${mode})`;
}

// a number in the parameter's own display form ("0b0000.0000.0000.0010" stays binary with dots)
function formatLike(current, n) {
  const cur = (current || "").trim();
  if (cur.toLowerCase().startsWith("0b")) {
    const groups = cur.slice(2).split(".").map((g) => g.length);
    const total = groups.reduce((a, b) => a + b, 0);
    const bits = n.toString(2).padStart(total, "0");
    if (cur.includes(".") && bits.length === total) {
      const out = [];
      let i = 0;
      for (const g of groups) { out.push(bits.slice(i, i + g)); i += g; }
      return "0b" + out.join(".");
    }
    return "0b" + bits;
  }
  if (cur.toLowerCase().startsWith("0x")) return "0x" + n.toString(16).toUpperCase().padStart(cur.length - 2, "0");
  return String(n);
}

async function dePut(idn, text) {
  const np = await api("PUT", axisUrl(S.sel.drive, S.sel.sub) + "/params/" + encodeURIComponent(full(idn)), { value: text });
  if (np.error) throw new Error(np.error);
  showValue(full(idn), np);
  return np;
}

// set the bits in mask to bits in each of idns (one write per parameter that changes)
async function deWriteBits(idns, mask, bits) {
  const done = [];
  try {
    for (const idn of idns) {
      const cur = deWord(idn);
      if (cur === null) continue;
      const nw = (cur & ~mask) | (bits & mask);
      if (nw === cur) continue;
      await dePut(idn, formatLike(DE.vals[full(idn)].value, nw));
      done.push(idn);
    }
    if (done.length) banner("Written: " + done.join(", "), true);
  } catch (e) {
    banner("Not written: " + e.message);
  }
  deUpdate();
}

function deUpdate() {
  for (const c of DE.controls) c.update();
}

function deListen(idns) {
  for (const idn of idns.map(full)) {
    (P.fields[idn] = P.fields[idn] || []).push((p) => {
      DE.vals[idn] = p;
      deUpdate();
    });
  }
}

// --- page frame -----------------------------------------------------------------------------------------

// start a page: returns its body; tabs = [[id, label, hint]], onTab(id) reopens the page on that tab
function dePage(page, title, hint, tabs, current, onTab) {
  // My page (www/mypage.js) builds a pinned box's page in the background: a detached div, nothing reset or shown
  if (DE.harvest) {
    DE.page = "my page/" + page + "/" + (current || "");
    DE.pend = new Set();
    DE.pendLive = new Set();
    DE.harvest.div = el("div");
    return DE.harvest.div;
  }
  resetPage();
  deReset();
  DE.page = page + (current ? "/" + current : "");      // for remembered folded groups
  showPanel("page-view");
  markPage(page);
  pageHead(title + " – " + S.sel.label, hint);
  const body = $("page-body");
  body.replaceChildren();
  if (tabs) {
    const bar = el("div", "tabs");
    bar.setAttribute("role", "tablist");
    for (const [id, label, h] of tabs) {
      const b = el("button", "tab" + (current === id ? " on" : ""), label);
      b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", String(current === id));
      b.title = h;
      b.onclick = () => onTab(id);
      bar.appendChild(b);
    }
    body.appendChild(bar);
  }
  return body;
}

// finish a page: "show as list" link, then read every parameter the page uses
function deFinish(body, listTitle) {
  if (DE.harvest) { DE.pend = new Set(); DE.pendLive = new Set(); return; }   // background build for My page
  const idns = [...DE.idns];
  DE.always = [...DE.pend];                 // used outside any box: always read
  DE.alwaysLive = [...DE.pendLive];
  if (listTitle) {
    const all = el("button", "linkbtn", "Show these parameters as a list ›");
    all.title = "The same parameters in the parameter table (all columns, min/max)";
    all.onclick = () => openView(null, { kind: "folder", title: listTitle, idns });
    body.appendChild(all);
  }
  if (typeof roApplyBoxes === "function") roApplyBoxes(body);   // the user's box order (www/reorder.js)
  deListen(idns);
  deUpdate();
  // read only what is shown: open boxes and values outside boxes; folded boxes read when they are opened
  const now = new Set(DE.always);
  for (const g of DE.groups) {
    if (g.f.classList.contains("folded")) continue;
    g.read = true;
    g.idns.forEach((i) => now.add(i));
  }
  if (now.size) fillPage([...now]);
  deLive();
}

// a grid of groups (cards side by side, wrapping on narrow screens)
function deGrid(...groups) {
  const g = el("div", "de-grid");
  for (const x of groups) if (x) g.appendChild(x);
  return g;
}

// --- groups and rows ------------------------------------------------------------------------------------

// A framed group. Table rows (<tr>) go into the group's table (Setting | Value | Unit); other elements are
// added as they are. opts (optional first argument): { link: [text, fn, hint], wide: true, note: text }
function gb(title, ...children) {
  let opts = {};
  if (children.length && children[0] && !(children[0] instanceof Node)) opts = children.shift();
  const f = el("fieldset", "gb" + (opts.wide ? " wide" : ""));
  const lg = el("legend");
  // the box's parameters: everything used since the previous box
  const g = { f, idns: [...DE.pend], live: [...DE.pendLive], read: false };
  DE.pend = new Set();
  DE.pendLive = new Set();
  DE.groups.push(g);
  // the title folds the group. Boxes start folded (a folded box reads nothing: fewer parameter reads over EoE,
  // user 2026-11-07); a box the user opened stays open on this page ("0" in this browser's storage)
  const fold = el("button", "gb-fold", title);
  const foldKey = `de-fold:${DE.page}:${title}`;
  const setFolded = (on) => {
    f.classList.toggle("folded", on);
    fold.setAttribute("aria-expanded", String(!on));
    fold.title = on ? `Show “${title}”` : `Fold “${title}” to its title`;
  };
  let folded = true;
  try { folded = localStorage.getItem(foldKey) !== "0"; } catch (e) { /* no storage: start folded */ }
  setFolded(folded);
  fold.onclick = () => {
    const on = !f.classList.contains("folded");
    setFolded(on);
    try { localStorage.setItem(foldKey, on ? "1" : "0"); } catch (e) { /* ignore */ }
    if (on) deLive();
    else deOpenGroup(g);
  };
  // drag to rearrange (0.14, www/reorder.js; not loaded by backup-explorer, so no grip there)
  if (typeof roBoxGrip === "function") {
    f.dataset.box = title;
    f.dataset.boxI = String(DE.groups.length - 1);
    lg.appendChild(roBoxGrip(f));
  }
  lg.appendChild(fold);
  if (typeof mpBoxButton === "function") {          // pin to My page / × on My page (www/mypage.js, 0.15)
    const mb = mpBoxButton(f, title);
    if (mb) lg.appendChild(mb);
  }
  f.appendChild(lg);
  f.addEventListener("click", (ev) => { if (ev.target === f && f.classList.contains("folded")) fold.click(); });   // the whole folded bar opens it
  if (opts.link) {
    const [text, fn, hint] = opts.link;
    const a = el("button", "linkbtn gb-link", text + " ›");
    a.title = hint || text;
    a.onclick = fn;
    lg.append(" ", a);
  }
  let tbody = null;
  for (const c of children) {
    if (!c) continue;
    if (c.tagName === "TR") {
      if (!tbody) {
        const t = el("table", "de-t");
        const cols = el("colgroup");
        for (const c of ["c-l", "c-v", "c-u"]) cols.appendChild(el("col", c));
        tbody = el("tbody");
        t.append(cols, tbody);
        f.appendChild(t);
      }
      tbody.appendChild(c);
    } else {
      tbody = null;
      f.appendChild(c);
    }
  }
  if (opts.note) f.appendChild(el("p", "gb-note", opts.note));
  return f;
}

// a row with a label and any control (radios, check box, select, output) across the value and unit columns
// right-click on a row: "Add to watchlist / oscilloscope" for the IDNs it shows (app.js reads data-idn, space-separated)
function deTag(node, idns) {
  const list = [...new Set((Array.isArray(idns) ? idns : [idns]).filter((x) => typeof x === "string" && /^[SP]-\d-\d{4}/.test(x)).map(full))];
  if (list.length) node.dataset.idn = list.join(" ");
  return node;
}

function tRow(label, control, hint) {
  const tr = el("tr");
  if (control && control.dataset && control.dataset.idn) tr.dataset.idn = control.dataset.idn;
  const th = el("th", "", label);
  th.scope = "row";
  const td = el("td");
  td.colSpan = 2;
  td.appendChild(control);
  tr.append(th, td);
  if (hint) tr.title = hint;
  return tr;
}

let radioSeq = 0;

// radio buttons for the bits in mask of one or several parameters; "not uniform" when they differ
function deRadios({ idns, mask, options, notUniform, when, hint }) {
  deUse(idns);
  const box = deTag(el("div", "de-radios"), idns);
  const name = "r" + (radioSeq += 1);
  const inputs = options.map((o) => {
    const lab = el("label", "de-radio");
    const inp = el("input");
    inp.type = "radio";
    inp.name = name;
    inp.onchange = () => { if (inp.checked) deWriteBits(idns, mask, o.bits); };
    lab.append(inp, " " + o.label);
    box.appendChild(lab);
    return inp;
  });
  let nu = null;
  if (notUniform) {
    const lab = el("label", "de-radio muted");
    nu = el("input");
    nu.type = "radio";
    nu.name = name;
    nu.disabled = true;
    lab.append(nu, " " + notUniform);
    lab.title = "The parameters " + idns.join(", ") + " are set differently";
    box.appendChild(lab);
  }
  DE.controls.push({ update() {
    const words = idns.map(deWord);
    const known = words.filter((w) => w !== null);
    const vals = [...new Set(known.map((w) => w & mask))];
    const locked = deLocked(idns) || (when && !when());
    options.forEach((o, i) => {
      inputs[i].checked = vals.length === 1 && vals[0] === (o.bits & mask);
      inputs[i].disabled = locked || (o.when && !o.when());
      inputs[i].parentElement.title = `${o.label}: ` + (deLockTitle(idns) || `sets ${idns.join(", ")}`) + (hint ? "\n" + hint : "");
    });
    if (nu) {
      nu.checked = vals.length > 1;
      nu.parentElement.hidden = vals.length <= 1;
    }
  } });
  return box;
}

function deCheck({ idns, bit, label, hint, when }) {
  deUse(idns);
  const lab = deTag(el("label", "de-radio"), idns);
  const inp = el("input");
  inp.type = "checkbox";
  inp.onchange = () => deWriteBits(idns, bit, inp.checked ? bit : 0);
  lab.append(inp, " " + label);
  DE.controls.push({ update() {
    const words = idns.map(deWord).filter((w) => w !== null);
    const vals = [...new Set(words.map((w) => w & bit))];
    inp.checked = vals.length === 1 && vals[0] === bit;
    inp.indeterminate = vals.length > 1;
    inp.disabled = deLocked(idns) || (when && !when());
    lab.title = (deLockTitle(idns) || `Sets bit ${Math.log2(bit)} of ${idns.join(", ")}`) + (hint ? "\n" + hint : "");
  } });
  return lab;
}

// no unit: the value cell takes the unit column too (same left edge, more room for long text)
function deFitUnit(td, u) {
  const none = !u.textContent;
  u.hidden = none;
  td.colSpan = none ? 2 : 1;
}

// label | value box | unit (Enter writes). readonly / enabled() decide whether it can be edited; live = read-only,
// refreshed with the page's live values
function deValue({ idn, label, unit, readonly, enabled, prefix, hint, live }) {
  idn = full(idn);
  deUse(idn, live);
  const fixed = readonly || live;          // never editable here: plain text, not a box
  const tr = el("tr");
  tr.dataset.idn = idn;                    // right-click: add to the oscilloscope
  const th = el("th", "", label);
  th.scope = "row";
  if (prefix) th.append(" ", el("span", "de-pm", prefix));   // "±": part of the label, so all values line up
  const td = el("td", "de-v");
  const box = fixed ? el("output", "de-out" + (live ? " live" : "")) : el("input", "de-box");
  td.append(box);
  const u = el("td", "de-unit");
  tr.append(th, td, u);
  if (!fixed) {
    box.onkeydown = async (ev) => {
      if (ev.key === "Escape") { box.value = box.dataset.orig || ""; box.classList.remove("dirty", "bad"); }
      if (ev.key !== "Enter" || box.readOnly) return;
      box.disabled = true;
      try {
        const np = await dePut(idn, box.value);
        box.classList.remove("dirty", "bad");
        banner(`${idn} written: ${np.value}${np.unit ? " " + np.unit : ""}`, true);
      } catch (e) {
        box.classList.add("bad");
        banner(`${idn} not written: ${e.message}`);
      } finally {
        box.disabled = false;
        deUpdate();
      }
    };
    box.oninput = () => box.classList.toggle("dirty", box.value !== box.dataset.orig);
  }
  DE.controls.push({ update() {
    const p = DE.vals[idn];
    u.textContent = unit !== undefined ? (typeof unit === "function" ? unit() : unit) : (p && p.unit) || "";
    if (fixed) deFitUnit(td, u);   // input boxes keep one width
    th.title = `${(p && p.name) || S.catalog.names[idn] || ""} (${idn.replace(/\.0\.0$/, "")})`;
    if (!p) return;
    if (fixed) {
      box.textContent = p.error ? "not readable" : fieldValue(p);
      box.classList.toggle("na", !!p.error);
      box.title = `${p.name || idn} (${idn})` + (p.error ? ": " + p.error : live ? " – value the drive applies now (updated live)" : " – read-only");
      return;
    }
    if (p.error) {
      box.value = "not readable";
      box.readOnly = true;
      box.classList.add("ro", "na");
      box.title = `${idn}: ${p.error}`;
      return;
    }
    box.classList.remove("na");
    if (box !== document.activeElement && !box.classList.contains("dirty")) {
      box.value = fieldValue(p);
      box.dataset.orig = box.value;
    }
    const off = enabled && !enabled();
    const ro = off || deLocked([idn]);
    box.readOnly = ro;
    box.classList.toggle("ro", ro);
    box.title = `${p.name || idn} (${idn})` + (ro ? " – " + (off ? hint || "not used with this setting" : deLockTitle([idn]))
      : " – Enter writes it to the drive, Esc undoes");
  } });
  return tr;
}

// a value list as a select (bits in mask of idns); options() gives [{label, bits}]
function deSelect({ idns, mask, options, label, hint }) {
  deUse(idns);
  const sel = el("select", "de-select");
  sel.onchange = () => {
    const o = options().find((x) => String(x.bits) === sel.value);
    if (o) deWriteBits(idns, mask, o.bits);
  };
  DE.controls.push({ update() {
    const opts = options();
    const w = deWord(idns[0]);
    const cur = w === null ? null : w & mask;
    sel.replaceChildren(...opts.map((o) => {
      const op = el("option", "", o.label);
      op.value = String(o.bits);
      return op;
    }));
    if (cur !== null) sel.value = String(cur);
    sel.disabled = deLocked(idns) || opts.length < 2;
    sel.title = deLockTitle(idns) || hint || `Sets ${idns.join(", ")}`;
  } });
  // value column only (same width as an input box); unit column empty
  const tr = deTag(el("tr"), idns);
  const th = el("th", "", label || "Unit");
  th.scope = "row";
  const td = el("td", "de-v");
  td.appendChild(sel);
  tr.append(th, td, el("td", "de-unit"));
  if (hint) tr.title = hint;
  return tr;
}

// a computed or decoded read-only value: fn() gives the text (or [text, cls]); idns are what it is made from
function deOut({ label, idns = [], fn, hint, live, unit }) {
  deUse(idns, live);
  const tr = deTag(el("tr"), idns);
  const th = el("th", "", label);
  th.scope = "row";
  const td = el("td", "de-v");
  const out = el("output", "de-out" + (live ? " live" : ""));
  td.appendChild(out);
  const u = el("td", "de-unit");
  tr.append(th, td, u);
  tr.title = hint || (idns.length ? "From " + idns.map((i) => i.replace(/\.0\.0$/, "")).join(", ") : "");
  DE.controls.push({ update() {
    const ps = idns.map((i) => DE.vals[full(i)]);
    if (ps.some((p) => !p)) { out.textContent = "…"; return; }
    if (ps.some((p) => p.error)) { out.textContent = "not readable"; out.className = "de-out na"; return; }
    const r = fn();
    const [text, cls] = Array.isArray(r) ? r : [r, ""];
    out.textContent = text ?? "–";
    out.className = "de-out" + (live ? " live" : "") + (cls ? " " + cls : "");
    u.textContent = typeof unit === "function" ? unit() : unit || "";
    deFitUnit(td, u);
  } });
  return tr;
}

// a status bit: lamp + text. Set bit = green lamp, or red (alarm: a fault) / amber (warn: a warning); grey when
// not set, hollow when not readable. Read-only: setting bits use deCheck (a check box) instead.
const LAMP_TEXT = { on: "on", bad: "on (fault)", warn: "on (warning)", off: "off", na: "not readable" };

function deStatus({ idn, bit, label, on, off, alarm, warn, hint, live = true }) {
  deUse(idn, live);
  const tr = deTag(el("tr", "de-st"), idn);
  const th = el("th", "", label);
  th.scope = "row";
  const td = el("td");
  td.colSpan = 2;
  const wrap = el("span", "de-lampt");
  const lamp = el("span", "de-lamp na");
  lamp.setAttribute("role", "img");
  const text = el("output", "de-out");
  wrap.append(lamp, text);
  td.appendChild(wrap);
  tr.append(th, td);
  tr.title = `${hint ? hint + "\n" : ""}Bit ${Math.log2(bit)} of ${idn}` + (live ? " (updated live)" : "");
  DE.controls.push({ update() {
    const p = DE.vals[full(idn)];
    const v = deBit(idn, bit);
    const state = v === null ? "na" : v ? (alarm ? "bad" : warn ? "warn" : "on") : "off";
    lamp.className = "de-lamp " + state;
    lamp.dataset.state = state;
    lamp.setAttribute("aria-label", LAMP_TEXT[state]);
    text.textContent = !p ? "…" : v === null ? "not readable" : v ? on || "yes" : off || "no";
    tr.classList.toggle("alarm", !!(alarm && v));
    tr.classList.toggle("warning", !!(warn && v));
  } });
  return tr;
}

// a load or temperature as a meter. low/high are numbers or IDNs (thresholds the drive uses); max likewise;
// abs: show the magnitude of a signed value (following error, slip)
function deMeter({ idn, label, max = 100, low, high, live = true, hint, abs }) {
  const num = (x) => (typeof x === "string" ? parseFloat((DE.vals[full(x)] || {}).value) : x);
  deUse([idn, ...[max, low, high].filter((x) => typeof x === "string")], false);
  deUse(idn, live);
  const tr = deTag(el("tr"), [idn, max, low, high]);
  const th = el("th", "", label);
  th.scope = "row";
  const td = el("td", "de-v");
  const wrap = el("span", "de-meter");
  const m = el("meter");
  m.min = 0;
  m.optimum = 0;
  const out = el("output", "de-out live");
  wrap.append(m, out);
  td.appendChild(wrap);
  const u = el("td", "de-unit");
  tr.append(th, td, u);
  DE.controls.push({ update() {
    const p = DE.vals[full(idn)];
    if (!p) return;
    if (p.error) { out.textContent = "not readable"; m.hidden = true; return; }
    m.hidden = false;
    const v = parseFloat(p.value);
    const mx = num(max);
    const lo = num(low);
    const hi = num(high);
    if (Number.isFinite(mx) && mx > 0) m.max = mx;
    if (Number.isFinite(lo)) m.low = Math.min(lo, m.max);
    if (Number.isFinite(hi)) m.high = Math.min(hi, m.max);
    m.value = Number.isFinite(v) ? Math.max(0, abs ? Math.abs(v) : v) : 0;   // abs: signed values (deviations)
    out.textContent = fieldValue(p);
    u.textContent = p.unit || "";
    const parts = [`${p.name || idn} (${idn.replace(/\.0\.0$/, "")})`];
    if (Number.isFinite(lo)) parts.push(`warning from ${lo}` + (typeof low === "string" ? ` (${low})` : ""));
    if (Number.isFinite(hi)) parts.push(`limit ${hi}` + (typeof high === "string" ? ` (${high})` : ""));
    tr.title = parts.join(", ") + (hint ? "\n" + hint : "") + (live ? " – updated live" : "");
  } });
  return tr;
}

// an IDN list (e.g. the MDT/AT configuration): a sub-heading row, then one row per IDN (IDN | name), so the
// list keeps the same row height and columns as the rest of the table
function deIdnList({ idn, label, hint }) {
  deUse(idn);
  const tr = deTag(el("tr"), idn);
  const th = el("th", "de-sub", label);
  th.colSpan = 3;
  th.scope = "rowgroup";
  tr.appendChild(th);
  tr.title = (hint ? hint + "\n" : "") + idn;
  let rows = [];
  const put = (list) => {
    for (const r of rows) r.remove();
    rows = list;
    tr.after(...rows);
  };
  const textRow = (text) => {
    const r = el("tr");
    const td = el("td");
    td.colSpan = 3;
    td.appendChild(el("output", "de-out", text));
    r.appendChild(td);
    return r;
  };
  let shown = null;
  DE.controls.push({ update() {
    const p = DE.vals[full(idn)];
    const key = !p ? "…" : p.error ? "!" + p.error : String(p.value || "");
    if (key === shown || !tr.parentNode) return;
    shown = key;
    if (!p) return put([textRow("…")]);
    if (p.error) return put([textRow("not readable")]);
    const ids = String(p.value || "").match(/[SP]-\d-\d{4}(\.\d+\.\d+)?/g) || [];
    if (!ids.length) return put([textRow(String(p.value || "").trim() || "(empty)")]);
    put(ids.map((i) => {
      const r = el("tr");
      const id = i.replace(/\.0\.0$/, "");
      const c = el("th", "mono", id);
      c.scope = "row";
      const td = el("td");
      td.colSpan = 2;
      td.appendChild(el("output", "de-out", S.catalog.names[full(i)] || ""));
      r.append(c, td);
      r.title = `${id} is in the ${label}`;
      return r;
    }));
  } });
  return tr;
}

// a text that does not come from a parameter (e.g. what DRIVE Connect reports)
function deText(label, text, hint) {
  const out = el("output", "de-out", text);
  return tRow(label, out, hint);
}

// resolution = factor x 10^exponent
function deResolution(factorIdn, expIdn, unit) {
  return deOut({ label: "Resolution", idns: [factorIdn, expIdn], unit,
    hint: `Smallest step: ${factorIdn} × 10^${expIdn}`,
    fn: () => {
      const f = parseFloat(DE.vals[full(factorIdn)].value);
      const e = parseInt(DE.vals[full(expIdn)].value, 10);
      return Number.isFinite(f) && Number.isFinite(e) ? String(+(f * Math.pow(10, e)).toPrecision(6)) : "–";
    } });
}

// --- scaling dialog --------------------------------------------------------------------------------------

const SC = {
  pos: "S-0-0076", vel: "S-0-0044", acc: "S-0-0160", trq: "S-0-0086", temp: "S-0-0208",
  pol: ["S-0-0055", "S-0-0043", "S-0-0085"],
};

const typeOf = (idn) => { const w = deWord(idn); return w === null ? null : w & 7; };
const isLinear = () => typeOf(SC.pos) === 1;
const isRotary = () => typeOf(SC.pos) === 2;
const bitOf = (idn, b) => { const w = deWord(idn); return w !== null && (w & b) === b; };

let scalingTab = "mechanics";

function openScaling(tab) {
  if (!S.sel) return;
  scalingTab = tab || scalingTab;
  const body = dePage("scaling", "Axis mechanics / scaling",
    "How the drive shows and takes positions, velocities, accelerations and torques, and the mechanics between motor and load.",
    [["mechanics", "Axis mechanics & scaling", "Scaling type, negation, data reference, travel range, gear"],
      ["extended", "Scaling extended", "Position, velocity, acceleration, torque/force and temperature scaling in detail"]],
    scalingTab, openScaling);
  const note = el("p", "de-note");
  note.title = "Functions manual R911425358, 15.3.1";
  DE.controls.push({ update() {
    const mode = (S.status[key(S.sel.drive, S.sel.sub)] || {}).mode;
    note.hidden = mode === "CM";
    note.textContent = `The basic scaling settings can only be changed in configuration mode (CM). The drive is in ${mode || "?"}: the settings are shown but locked.`;
  } });
  body.appendChild(note);
  body.appendChild(scalingTab === "mechanics" ? mechanicsTab() : extendedTab());
  deFinish(body, "Axis mechanics / scaling");
}

function mechanicsTab() {
  const posUnit = () => (isLinear() ? (bitOf(SC.pos, 16) ? "inch" : "mm") : isRotary() ? "deg" : "");
  return deGrid(
    gb("Scaling type",
      tRow("Type", deRadios({ idns: [SC.pos, SC.vel, SC.acc], mask: 7, notUniform: "Scaling not uniform",
        options: [{ label: "Rotary", bits: 2 }, { label: "Linear", bits: 1 }],
        hint: "Bits 2-0 of S-0-0076 (position), S-0-0044 (velocity), S-0-0160 (acceleration)" })),
      deSelect({ idns: [SC.pos, SC.vel, SC.acc], mask: 16, label: "Unit",
        options: () => (isLinear() ? [{ label: "mm", bits: 0 }, { label: "inch", bits: 16 }] : [{ label: isRotary() ? "deg" : "–", bits: (deWord(SC.pos) || 0) & 16 }]),
        hint: "Unit for linear scaling (bit 4 of S-0-0076, S-0-0044, S-0-0160)" })),
    gb("Negation",
      tRow("Negate", deRadios({ idns: SC.pol, mask: 1, notUniform: "Negation not uniform",
        options: [{ label: "Yes", bits: 1 }, { label: "No", bits: 0 }],
        hint: "Bit 0 of S-0-0055 (position), S-0-0043 (velocity), S-0-0085 (torque/force); the other polarity bits copy bit 0" }))),
    gb("Data reference",
      tRow("Values refer to", deRadios({ idns: [SC.pos, SC.vel, SC.acc, SC.trq], mask: 64, notUniform: "Data reference not uniform",
        options: [{ label: "Load", bits: 64 }, { label: "Motor shaft", bits: 0 }],
        hint: "Bit 6 of S-0-0076, S-0-0044, S-0-0160, S-0-0086" }))),
    gb("Position data format",
      tRow("Format", deRadios({ idns: [SC.pos], mask: 128, options: [{ label: "Absolute", bits: 0 }, { label: "Modulo", bits: 128 }],
        hint: "Bit 7 of S-0-0076" })),
      deValue({ idn: "S-0-0278", label: "Max. travel range", prefix: "±", enabled: () => !bitOf(SC.pos, 128),
        hint: "used with absolute format" }),
      deValue({ idn: "S-0-0103", label: "Modulo value", enabled: () => bitOf(SC.pos, 128), hint: "used with modulo format" })),
    gb("Velocity data",
      deSelect({ idns: [SC.vel], mask: 32, label: "Time unit",
        options: () => [{ label: "min", bits: 0 }, { label: "s", bits: 32 }], hint: "Bit 5 of S-0-0044" })),
    gb("Mechanics", { note: "Motor → load gear → load. The motor encoder sits on the motor shaft (1:1)." },
      deValue({ idn: "S-0-0121", label: "Gear input (motor revolutions)", hint: "Load gear" }),
      deValue({ idn: "S-0-0122", label: "Gear output (load revolutions)", hint: "Load gear" }),
      deOut({ label: "Gear ratio", idns: ["S-0-0121", "S-0-0122"], hint: "S-0-0121 : S-0-0122",
        fn: () => {
          const i = parseFloat(DE.vals[full("S-0-0121")].value);
          const o = parseFloat(DE.vals[full("S-0-0122")].value);
          return Number.isFinite(i) && Number.isFinite(o) && o ? `${i} : ${o}  (i = ${+(i / o).toPrecision(6)})` : "–";
        } }),
      deValue({ idn: "S-0-0123", label: "Feed constant", enabled: () => isLinear(), hint: "used with linear scaling (feed per load revolution)" }),
      deOut({ label: "Load type", idns: [SC.pos], fn: () => (isLinear() ? "Linear (feed spindle, belt, rack)" : isRotary() ? "Rotary" : "Incremental"),
        hint: "From the scaling type (bits 2-0 of S-0-0076)" }),
      deOut({ label: "Position unit", idns: [SC.pos], fn: posUnit, hint: "From S-0-0076" })),
  );
}

function extendedTab() {
  const notPercent = () => typeOf(SC.trq) !== 0;
  const posUnit = () => (isLinear() ? (bitOf(SC.pos, 16) ? "inch" : "mm") : isRotary() ? "deg" : "");
  const velUnits = () => {
    const t = typeOf(SC.vel);
    return t === 1
      ? [{ label: "mm/min", bits: 0 }, { label: "mm/s", bits: 32 }, { label: "inch/min", bits: 16 }, { label: "inch/s", bits: 48 }]
      : [{ label: "rpm", bits: 0 }, { label: "rps", bits: 32 }, { label: "deg/min", bits: 16 }, { label: "deg/s", bits: 48 }];
  };
  const accUnit = () => ({ 1: bitOf(SC.acc, 16) ? "inch/s²" : "m/s²", 2: "rad/s²", 3: "s" })[typeOf(SC.acc)] || "";
  const trqUnits = () => {
    const t = typeOf(SC.trq);
    if (t === 2) return [{ label: "Nm", bits: 0 }, { label: "inlbf", bits: 16 }];
    if (t === 1) return [{ label: "N", bits: 0 }, { label: "lbf", bits: 16 }];
    return [{ label: "%", bits: (deWord(SC.trq) || 0) & 16 }];
  };
  const ref = (idn) => tRow("Data reference", deRadios({ idns: [idn], mask: 64,
    options: [{ label: "Load reference", bits: 64 }, { label: "Motor shaft", bits: 0 }], hint: `Bit 6 of ${idn}` }));
  const pref = (idn, when) => tRow("Scaling", deRadios({ idns: [idn], mask: 8, when,
    options: [{ label: "Preferred scaling", bits: 0 }, { label: "User-defined", bits: 8 }],
    hint: `Bit 3 of ${idn}: with preferred scaling the drive sets factor and exponent itself` }));
  const userDef = (idn) => () => bitOf(idn, 8);
  const neg = (idn) => tRow("Negation", deCheck({ idns: [idn], bit: 1, label: "Negate", hint: `Bit 0 of ${idn}` }));
  const fe = (f, e, idn, when) => [
    deValue({ idn: f, label: "Factor", enabled: when || userDef(idn), hint: "set by the drive with preferred scaling" }),
    deValue({ idn: e, label: "Exponent", enabled: when || userDef(idn), hint: "set by the drive with preferred scaling" }),
  ];
  return deGrid(
    gb("Position scaling",
      tRow("Type", deRadios({ idns: [SC.pos], mask: 7, options: [{ label: "Rotary", bits: 2 }, { label: "Linear", bits: 1 }, { label: "Incremental", bits: 0 }], hint: "Bits 2-0 of S-0-0076" })),
      tRow("Format", deRadios({ idns: [SC.pos], mask: 128, options: [{ label: "Absolute", bits: 0 }, { label: "Modulo", bits: 128 }], hint: "Bit 7 of S-0-0076" })),
      deValue({ idn: "S-0-0103", label: "Modulo value", enabled: () => bitOf(SC.pos, 128), hint: "used with modulo format" }),
      ref(SC.pos), neg("S-0-0055"), pref(SC.pos),
      deValue({ idn: "S-0-0079", label: "Rotational pos. resolution", enabled: () => isRotary() && userDef(SC.pos)(), hint: "set by the drive with preferred scaling" }),
      ...fe("S-0-0077", "S-0-0078", SC.pos),
      deResolution("S-0-0077", "S-0-0078", posUnit),
      deSelect({ idns: [SC.pos], mask: 16, options: () => (isLinear() ? [{ label: "mm", bits: 0 }, { label: "inch", bits: 16 }] : [{ label: posUnit() || "–", bits: (deWord(SC.pos) || 0) & 16 }]), hint: "Bit 4 of S-0-0076 (linear: m or inch)" })),
    gb("Velocity scaling",
      tRow("Type", deRadios({ idns: [SC.vel], mask: 7, options: [{ label: "Rotary", bits: 2 }, { label: "Linear", bits: 1 }], hint: "Bits 2-0 of S-0-0044" })),
      ref(SC.vel), neg("S-0-0043"), pref(SC.vel),
      ...fe("S-0-0045", "S-0-0046", SC.vel),
      deResolution("S-0-0045", "S-0-0046", () => (velUnits().find((u) => u.bits === ((deWord(SC.vel) || 0) & 48)) || {}).label || ""),
      deSelect({ idns: [SC.vel], mask: 48, options: velUnits, hint: "Bits 4 (rev/deg, mm/inch) and 5 (min/s) of S-0-0044" })),
    gb("Acceleration scaling",
      tRow("Type", deRadios({ idns: [SC.acc], mask: 7, options: [{ label: "Rotary", bits: 2 }, { label: "Linear", bits: 1 }, { label: "Ramp time", bits: 3 }], hint: "Bits 2-0 of S-0-0160" })),
      ref(SC.acc), pref(SC.acc),
      ...fe("S-0-0161", "S-0-0162", SC.acc),
      deResolution("S-0-0161", "S-0-0162", accUnit)),
    gb("Torque/force data scaling",
      tRow("Type", deRadios({ idns: [SC.trq], mask: 7, options: [{ label: "In percent", bits: 0 }, { label: "Torque", bits: 2 }, { label: "Force", bits: 1 }], hint: "Bits 2-0 of S-0-0086" })),
      ref(SC.trq), neg("S-0-0085"), pref(SC.trq, notPercent),
      ...fe("S-0-0093", "S-0-0094", SC.trq, () => notPercent() && userDef(SC.trq)()),
      deResolution("S-0-0093", "S-0-0094", () => (trqUnits().find((u) => u.bits === ((deWord(SC.trq) || 0) & 16)) || {}).label || ""),
      deSelect({ idns: [SC.trq], mask: 16, options: trqUnits, hint: "Bit 4 of S-0-0086 (N|Nm or lbf|inlbf)" })),
    gb("Temperature scaling",
      tRow("Unit", deRadios({ idns: [SC.temp], mask: 1, options: [{ label: "°C", bits: 0 }, { label: "°F", bits: 1 }], hint: "Bit 0 of S-0-0208" }))),
  );
}
