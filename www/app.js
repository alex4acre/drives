// SPDX-License-Identifier: MIT
// Drive Engineering UI.

"use strict";
// TOKEN, api(), banner(), $() and every() come from framework/ctrlx.js.

async function poll() {
  try {
    const s = await api("GET", "/state");
    $("counter").textContent = s.counter;
    $("uptime").textContent = s.uptime_s + " s";
    $("conn").textContent = s.connected ? "Data Layer connected" : "Data Layer offline";
    $("conn").className = "chip " + (s.connected ? "ok" : "bad");
  } catch (e) {
    $("conn").textContent = "App not reachable";
    $("conn").className = "chip bad";
  }
}

async function loadConfig() {
  const c = await api("GET", "/config");
  $("setpoint").value = c.setpoint;
}

$("save").onclick = async () => {
  try {
    const c = await api("PATCH", "/config", { setpoint: Number($("setpoint").value) });
    $("setpoint").value = c.setpoint;
    banner("Saved", true);
  } catch (e) {
    banner(e.message);
  }
};

$("read").onclick = async () => {
  try {
    const r = await api("GET", "/node?path=" + encodeURIComponent($("path").value.trim()));
    $("result").textContent = JSON.stringify(r.value, null, 2);
    banner("");
  } catch (e) {
    $("result").textContent = "";
    banner(e.message);
  }
};

$("write").onclick = async () => {
  let value;
  try {
    value = JSON.parse($("value").value);
  } catch (e) {
    banner("The value must be JSON: true, 1.5, \"text\", [1, 2]");
    return;
  }
  try {
    const r = await api("PUT", "/node?path=" + encodeURIComponent($("path").value.trim()), { value });
    $("result").textContent = JSON.stringify(r.value, null, 2);
    banner("Written", true);
  } catch (e) {
    banner(e.message);
  }
};

loadConfig().catch((e) => banner(e.message));
every(1000, poll);
