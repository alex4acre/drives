// SPDX-License-Identifier: MIT
// Drag to rearrange (user 0.14): the pages under an axis in the tree and the boxes on every page/tab.
// One order for ALL axes, kept in this browser (localStorage, like the folded boxes), mouse and touch (pointer events).
// Only this window's app uses it: de.js adds a box grip only when reorderGrip exists, so backup-explorer (which reuses
// de.js and the page scripts, not this file) is unchanged.

const RO = { treeKey: "de-order:tree" };

function roLoad(key) {
  try { const v = JSON.parse(localStorage.getItem(key) || "null"); return Array.isArray(v) ? v : null; } catch (e) { return null; }
}

function roSave(key, list) {
  try { if (list) localStorage.setItem(key, JSON.stringify(list)); else localStorage.removeItem(key); } catch (e) { /* no storage */ }
}

// items in the stored order; items the order doesn't know keep their place relative to each other, after the known ones
function roSort(items, order, nameOf) {
  if (!order) return items.slice();
  const rank = new Map(order.map((n, i) => [n, i]));
  return items.map((x, i) => ({ x, i, r: rank.has(nameOf(x)) ? rank.get(nameOf(x)) : order.length + i }))
    .sort((a, b) => a.r - b.r || a.i - b.i).map((o) => o.x);
}

// put `sorted` into the places the same elements hold now (other elements in between stay where they are)
function roPlace(current, sorted) {
  const marks = current.map((x) => { const m = document.createComment("ro"); x.before(m); return m; });
  marks.forEach((m, i) => { m.replaceWith(sorted[i]); });
}

// a grip that drags `item` among siblingsOf() (vertical list); onDone() after a drop that changed the order
function reorderGrip(item, siblingsOf, onDone, what) {
  const grip = document.createElement("span");
  grip.className = "ro-grip";
  grip.setAttribute("role", "button");
  grip.setAttribute("aria-label", "Drag to move " + what);
  grip.title = `Drag to move ${what} (the order is kept in this browser for every axis)`;
  grip.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4a2 2 0 1 1 0 4 2 2 0 0 1 0-4zm6 0a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM9 10a2 2 0 1 1 0 4 2 2 0 0 1 0-4zm6 0a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM9 16a2 2 0 1 1 0 4 2 2 0 0 1 0-4zm6 0a2 2 0 1 1 0 4 2 2 0 0 1 0-4z"/></svg>';
  grip.addEventListener("click", (ev) => { ev.stopPropagation(); ev.preventDefault(); });   // never fold/open by a grip click
  grip.addEventListener("pointerdown", (ev) => {
    if (ev.button > 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    try { grip.setPointerCapture(ev.pointerId); } catch (e) { /* synthetic events (UI check) */ }
    const before = siblingsOf().slice();
    item.classList.add("ro-dragging");
    document.body.classList.add("ro-active");
    const move = (e) => {
      const others = siblingsOf().filter((x) => x !== item);
      if (!others.length) return;
      const next = others.find((s) => { const r = s.getBoundingClientRect(); return e.clientY < r.top + r.height / 2; });
      if (next) { if (item.nextElementSibling !== next) next.before(item); }
      else { const last = others[others.length - 1]; if (last.nextElementSibling !== item) last.after(item); }
    };
    const up = () => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", up);
      document.removeEventListener("pointercancel", up);
      item.classList.remove("ro-dragging");
      document.body.classList.remove("ro-active");
      const after = siblingsOf();
      if (after.some((x, i) => x !== before[i])) onDone();
    };
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", up);
    document.addEventListener("pointercancel", up);
  });
  return grip;
}

// --- boxes on a page --------------------------------------------------------------------------------------------

function roBoxKey() { return "de-order:" + DE.page; }
const roBoxTitle = (f) => f.dataset.box || "";
const roBoxesIn = (parent) => [...parent.children].filter((c) => c.matches && c.matches("fieldset.gb[data-box]"));

// called by gb(): the grip in the box title
function roBoxGrip(f) {
  return reorderGrip(f, () => roBoxesIn(f.parentElement), () => roBoxSaved(), "this box");
}

function roBoxSaved() {
  const body = $("page-body");
  roSave(roBoxKey(), [...body.querySelectorAll("fieldset.gb[data-box]")].map(roBoxTitle));
  roResetLink(body);
}

// called by deFinish(): the stored order, then the "Reset box order" link when there is one
function roApplyBoxes(body) {
  const order = roLoad(roBoxKey());
  const parents = new Set([...body.querySelectorAll("fieldset.gb[data-box]")].map((f) => f.parentElement));
  if (order) for (const p of parents) { const boxes = roBoxesIn(p); roPlace(boxes, roSort(boxes, order, roBoxTitle)); }
  roResetLink(body);
}

function roResetLink(body) {
  let a = body.querySelector(":scope > .ro-reset");
  if (!roLoad(roBoxKey())) { if (a) a.remove(); return; }
  if (a) return;
  a = el("button", "linkbtn ro-reset", "Reset box order");
  a.title = "Put the boxes of this page back in their original order (for every axis, in this browser)";
  a.onclick = () => {
    roSave(roBoxKey(), null);
    const parents = new Set([...body.querySelectorAll("fieldset.gb[data-box]")].map((f) => f.parentElement));
    for (const p of parents) {
      const boxes = roBoxesIn(p);
      roPlace(boxes, boxes.slice().sort((x, y) => +x.dataset.boxI - +y.dataset.boxI));
    }
    a.remove();
  };
  body.appendChild(a);
}

// --- pages under an axis in the tree ------------------------------------------------------------------------------

const roPageNodes = (ul) => [...ul.children].filter((li) => li.firstChild && li.firstChild.classList.contains("page-node"));
const roPageName = (li) => li.firstChild.dataset.page;

// called by fillAxis(): the page entries in the stored order, each with a grip; a reset entry when an order is stored
function roTreePages(ul) {
  const pages = roPageNodes(ul);
  pages.forEach((li, i) => {
    li.dataset.pageI = String(i);
    li.firstChild.appendChild(reorderGrip(li, () => roPageNodes(li.parentElement), () => roTreeSaved(li.parentElement), "this page"));
  });
  roPlace(pages, roSort(pages, roLoad(RO.treeKey), roPageName));
  roTreeReset(ul);
}

function roTreeSaved(ul) {
  const order = roPageNodes(ul).map(roPageName);
  roSave(RO.treeKey, order);
  // every other open axis gets the same order
  document.querySelectorAll(".tree li > ul").forEach((other) => {
    const pages = roPageNodes(other);
    if (other !== ul && pages.length) roPlace(pages, roSort(pages, order, roPageName));
    if (pages.length) roTreeReset(other);
  });
}

function roTreeReset(ul) {
  let r = [...ul.children].find((li) => li.classList.contains("ro-tree-reset"));
  if (!roLoad(RO.treeKey)) { if (r) r.remove(); return; }
  if (r) return;
  r = el("li", "ro-tree-reset");
  const b = el("button", "linkbtn", "Reset page order");
  b.title = "Put the pages back in their original order (for every axis, in this browser)";
  b.onclick = (ev) => {
    ev.stopPropagation();
    roSave(RO.treeKey, null);
    document.querySelectorAll(".tree li > ul").forEach((u) => {
      const pages = roPageNodes(u);
      if (!pages.length) return;
      roPlace(pages, pages.slice().sort((x, y) => +x.dataset.pageI - +y.dataset.pageI));
      roTreeReset(u);
    });
  };
  r.appendChild(b);
  ul.appendChild(r);
}
