import { api } from "../api.js";
import { h, modal, toast, errText } from "../ui.js";
import { addToGardenList } from "./netprompt.js";

/**
 * Network activity (#81): every connection agent terminals made through the app's
 * proxy in this app run, newest first, with how it was decided and the bytes it moved.
 * Updates live; each host can be added to one of its garden's allow or deny lists.
 * For HTTPS only the host is known (the traffic is encrypted); plain http:// shows the URL.
 */

const BLOCKED = new Set(["denied", "declined", "timed out"]);
const ASKED = new Set(["accepted", "declined", "timed out"]);
const SHOW = [["all", "All"], ["blocked", "Blocked"], ["allowed", "Allowed"], ["asked", "Asked about"]];

const time = (t) => new Date(t * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const bytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} kB` : `${(n / 1048576).toFixed(1)} MB`);

/** `garden`: start filtered to that garden's id (all gardens otherwise). */
export async function openActivity({ garden = "" } = {}) {
  let rows;
  let names = {};
  try {
    [rows, names] = await Promise.all([
      api.netActivity(),
      api.gardens().then((gs) => Object.fromEntries(gs.map((g) => [g.id, g.name]))).catch(() => ({})),
    ]);
  } catch (e) {
    return toast(errText(e), "error");
  }
  const byId = new Map(rows.map((r) => [r.id, r]));
  const filter = { garden, show: "all", text: "" };

  const gardenPick = h("select", { "aria-label": "Garden" });
  const showPick = h("select", { "aria-label": "Show" }, SHOW.map(([v, l]) => h("option", { value: v }, l)));
  const search = h("input", { type: "search", placeholder: "host, URL or terminal", class: "grow" });
  const summary = h("p", { class: "faint small" });
  const body = h("tbody");
  const table = h("div", { class: "repo-table net-activity" }, h("table", {},
    h("thead", {}, h("tr", {}, ["Time", "Terminal", "Destination", "Decision", "Sent / received", ""].map((c) => h("th", {}, c)))),
    body));

  const drawGardens = () => {
    const ids = [...new Set([...byId.values()].map((r) => r.garden).concat(garden ? [garden] : []))];
    gardenPick.replaceChildren(h("option", { value: "" }, "All gardens"),
      ...ids.map((id) => h("option", { value: id, selected: id === filter.garden }, names[id] || id)));
  };

  const add = async (r, kind, btn) => {
    btn.disabled = true;
    try {
      const list = await addToGardenList(r.garden, kind, r.host);
      toast(`${r.host} added to ${list.name}. Applies to new connections.`);
    } catch (e) {
      toast(errText(e), "error");
    }
    btn.disabled = false;
  };

  const row = (r) => {
    const blocked = BLOCKED.has(r.decision);
    const how = r.list ? `${r.decision} by ${r.list}` : ASKED.has(r.decision) ? `${r.decision} (asked)` : r.decision;
    const allowBtn = h("button", { class: "btn small-btn", title: `Add ${r.host} to an allow list of this garden` }, "+ Allow");
    const denyBtn = h("button", { class: "btn small-btn", title: `Add ${r.host} to a deny list of this garden` }, "+ Deny");
    allowBtn.onclick = () => add(r, "allow", allowBtn);
    denyBtn.onclick = () => add(r, "deny", denyBtn);
    return h("tr", { class: blocked ? "bad" : "" },
      h("td", { class: "mono small" }, time(r.at)),
      h("td", {}, h("b", {}, r.terminal), filter.garden ? null : h("div", { class: "faint small" }, names[r.garden] || r.garden)),
      h("td", {},
        h("span", { class: "mono" }, `${r.host}:${r.port}`),
        h("div", { class: "faint small mono ellipsis", title: r.url || r.ips.join(", ") },
          r.url || [r.via === "socks" ? "SOCKS" : r.via === "http" ? "HTTP" : "HTTPS / TCP", ...r.ips.slice(0, 2)].join(" · "))),
      h("td", {}, h("span", { class: `chip${blocked ? " warn" : " ok"}` }, how),
        r.error ? h("div", { class: "faint small warn" }, r.error) : null),
      h("td", { class: "mono small" }, blocked ? "–" : `${bytes(r.sent)} / ${bytes(r.received)}${r.ended ? "" : " …"}`),
      h("td", { class: "net-act" }, blocked ? allowBtn : denyBtn));
  };

  const draw = () => {
    const q = filter.text.trim().toLowerCase();
    const all = [...byId.values()].reverse();
    const shown = all.filter((r) => (!filter.garden || r.garden === filter.garden)
      && (filter.show === "all" || (filter.show === "blocked" ? BLOCKED.has(r.decision)
        : filter.show === "allowed" ? !BLOCKED.has(r.decision) : ASKED.has(r.decision)))
      && (!q || [r.host, r.url || "", r.terminal].some((s) => s.toLowerCase().includes(q))));
    const inScope = all.filter((r) => !filter.garden || r.garden === filter.garden);
    const blocked = inScope.filter((r) => BLOCKED.has(r.decision)).length;
    summary.textContent = `${inScope.length} connection${inScope.length === 1 ? "" : "s"} · ${blocked} blocked · `
      + `${inScope.filter((r) => ASKED.has(r.decision)).length} asked about. This app run only; HTTPS shows the host, not the URL.`;
    body.replaceChildren(...(shown.length ? shown.slice(0, 500).map(row)
      : [h("tr", {}, h("td", { colspan: 6, class: "faint" }, all.length ? "Nothing matches." : "No connections yet. They show up here as agents make them."))]));
  };

  gardenPick.addEventListener("change", () => { filter.garden = gardenPick.value; draw(); });
  showPick.addEventListener("change", () => { filter.show = showPick.value; draw(); });
  search.addEventListener("input", () => { filter.text = search.value; draw(); });

  let unlisten = null;
  const m = modal("Network activity", h("div", { class: "net-activity-pop" },
    h("div", { class: "row" }, gardenPick, showPick, search),
    summary, table), { wide: true, onClose: () => unlisten?.() });
  api.on("net-activity", ({ payload: r }) => {
    const newGarden = ![...byId.values()].some((x) => x.garden === r.garden);
    byId.set(r.id, r);
    if (newGarden) drawGardens();
    draw();
  }).then((u) => { if (m.el.isConnected) unlisten = u; else u(); });
  drawGardens();
  draw();
  return m;
}
