import { api } from "../api.js";
import { h, toast, errText } from "../ui.js";
import { openActivity } from "./netactivity.js";

// Network rules (#81, docs/network-security-design.md): named allow / deny lists of
// hostnames, *.domains and IP ranges, combined per garden, applied by the app's
// proxy. On Linux an OS sandbox leaves that proxy as agent terminals' only way out.

const KIND = { allow: "Allow list", deny: "Deny list" };

/** What the per-garden switch does (garden settings and the plant page). */
export const SANDBOX_HELP = "Agent terminals of this garden run in an OS sandbox whose only way out is the app's proxy: "
  + "every connection is checked against the garden's lists below, and anything they do not cover is asked about. "
  + "Nothing is allowed until you allow it. They can change only the garden's folders, their own login, temp and tool "
  + "caches; the rest is read only, and credentials, other logins and the app's own files are hidden. Applies to agent "
  + "terminals started or resumed after the change; plain terminals are never sandboxed.";
const FILES_HELP = "One full path per line (~/ for your home folder). The garden's folders, the agent's own login, "
  + "temp and the tool caches are always writable; everything else is read only. On Linux without namespace mode "
  + "(the Landlock fallback) hidden paths stay readable. Each repo's git hooks and git config are read only to agents, so they can't plant code your own git would run.";
const HELP = "One entry per line: a hostname (api.github.com), a domain with all its subdomains "
  + "(*.github.com) or an IP range in CIDR form (10.0.0.0/8, 2001:db8::/32). No URLs, paths or ports. "
  + "Deny lists win over allow lists.";

/** Settings → Network: the switch and every list. */
export async function networkPanel() {
  const root = h("div", { class: "network" });
  let cfg = await api.netConfig();
  let mode = await api.netMode();
  const names = await api.gardens().then((gs) => Object.fromEntries(gs.map((g) => [g.id, g.name]))).catch(() => ({}));
  const apply = (next) => { cfg = next; mode = { ...mode, fallback_agreed: next.fallback_agreed }; draw(); };
  const run = (p, done) => p.then((c) => { apply(c); if (done) toast(done); }).catch((e) => toast(errText(e), "error"));

  function listCard(list) {
    const name = h("input", { type: "text", value: list.name, disabled: list.builtin, placeholder: "List name" });
    const kind = h("select", { disabled: list.builtin },
      ...Object.entries(KIND).map(([k, label]) => h("option", { value: k, selected: list.kind === k }, label)));
    const entries = h("textarea", { rows: Math.min(12, Math.max(3, list.entries.length + 1)), spellcheck: false, class: "mono" });
    entries.value = list.entries.join("\n");
    const save = () => run(api.netSaveList({
      id: list.id, name: name.value, kind: kind.value, builtin: list.builtin,
      entries: entries.value.split("\n"),
    }), `Saved ${name.value || "list"}`);
    return h("div", { class: "card net-list" },
      h("div", { class: "row" }, name, kind,
        list.builtin ? h("span", { class: "chip", title: "Ready-made list of the agents' own hosts; edit or reset it, it cannot be deleted" }, "built-in") : null),
      list.builtin ? h("p", { class: "faint small" }, "The hosts Claude Code and Codex need to run. No garden uses it until you select it "
        + "(garden settings → Network) or allow it from a prompt: nothing is allowed by default.") : null,
      entries,
      h("div", { class: "row end" },
        list.builtin
          ? h("button", { class: "btn", onclick: () => run(api.netResetBuiltin(), "Agent endpoints reset to the defaults") }, "Reset to defaults")
          : h("button", { class: "btn danger", onclick: () => run(api.netDeleteList(list.id), `Deleted ${list.name}`) }, "Delete"),
        h("button", { class: "btn primary", onclick: save }, "Save")));
  }

  /** How the layer is enforced on this machine, and the fallback's agreement (design 3.1). */
  function modeBox() {
    const why = (label, text) => (text ? h("p", { class: "faint small mono" }, `${label}: ${text}`) : null);
    if (mode.mode === "namespace") {
      return h("div", { class: "card net-mode" },
        h("p", { class: "small" }, h("span", { class: "chip ok" }, "Namespace mode"), " No network except through the app."));
    }
    if (mode.mode === "landlock") {
      const agree = h("button", { class: mode.fallback_agreed ? "btn" : "btn primary",
        onclick: () => run(api.netAgreeFallback(!mode.fallback_agreed), mode.fallback_agreed ? "Agreement withdrawn" : "Landlock fallback agreed") },
      mode.fallback_agreed ? "Withdraw agreement" : "I understand, use the fallback");
      return h("div", { class: "card net-mode" },
        h("p", { class: "small" }, h("span", { class: "chip warn" }, "Landlock fallback"),
          " A TCP connection to any host on the proxy's port number (or the app's control port number) is not blocked."),
        h("p", { class: "faint small" }, "Namespace mode, which has no such hole, does not work on this system. "
          + "In the fallback, agent terminals also cannot open TCP ports of their own or reach other local ports, and "
          + "names resolve only through the proxy."),
        why("Namespace mode", mode.namespace_error),
        h("p", { class: "small" }, mode.fallback_agreed
          ? "You agreed: agent terminals of sandboxed gardens start in the fallback."
          : "Until you agree, agent terminals of sandboxed gardens do not start."),
        h("div", { class: "row end" }, agree));
    }
    if (mode.mode === "seatbelt") {
      return h("div", { class: "card net-mode" },
        h("p", { class: "small" }, h("span", { class: "chip ok" }, "Seatbelt"), " No network except through the app."),
        h("p", { class: "faint small" }, "Agent terminals run under the macOS sandbox. Inside them, programs cannot open TCP ports of "
          + "their own, names resolve only through the proxy, and programs that start a sandbox of their own (sandbox-exec, "
          + "as Codex does for its commands by default) fail, because macOS sandboxes cannot be nested."));
    }
    if (mode.mode === "none") {
      return h("div", { class: "card net-mode" },
        h("p", { class: "small warn" }, mode.error
          ? "The macOS sandbox does not work on this Mac, so agent terminals of sandboxed gardens do not start."
          : "Neither sandbox works on this system, so agent terminals of sandboxed gardens do not start."),
        why("Reason", mode.error), why("Namespace mode", mode.namespace_error), why("Landlock fallback", mode.landlock_error));
    }
    return h("div", { class: "card net-mode" },
      h("p", { class: "small" }, h("span", { class: "chip" }, "Proxy only"),
        " Not enforced on this system yet: a program that ignores the proxy settings (HTTPS_PROXY and friends) is not stopped."));
  }

  /** network.json was edited outside the app (for example by an agent): those edits are not used. */
  function changedBox() {
    if (!mode.file_changed) return null;
    return h("div", { class: "card net-mode" },
      h("p", { class: "small warn" }, "network.json was changed outside the app while it ran."),
      h("p", { class: "faint small" }, "The app ignores that change and keeps deciding with the rules shown here; "
        + "saving any list writes them back. Agent terminals can write files in your home folder, so check what changed it."));
  }

  function draw() {
    const on = cfg.sandboxed.map((id) => names[id] || id);
    const add = (kind) => run(api.netSaveList({ id: "", name: kind === "allow" ? "New allow list" : "New deny list", kind, entries: [], builtin: false }));
    root.replaceChildren(
      h("h3", {}, "Sandbox"),
      h("p", { class: "faint small" },
        "Switched on per garden, in the garden's settings (Network) or when planting it; off unless you turn it on. "
        + "A sandboxed garden's agent terminals, started or resumed afterwards, reach the network only through the app's "
        + "proxy, which applies the garden's lists and asks about anything they do not cover (declined after 60 s "
        + "without an answer). Nothing is allowed until you allow it."),
      h("p", { class: "small net-on" }, on.length ? `Sandboxed: ${on.join(", ")}` : "No garden is sandboxed."),
      h("div", { class: "row" }, h("button", { class: "btn", onclick: () => openActivity() }, "Show network activity")),
      changedBox() || "",
      modeBox(),
      h("p", { class: "muted small" }, HELP),
      ...cfg.lists.map(listCard),
      h("div", { class: "row" },
        h("button", { class: "btn", onclick: () => add("allow") }, "+ Allow list"),
        h("button", { class: "btn", onclick: () => add("deny") }, "+ Deny list")));
  }
  draw();
  return root;
}

/** Garden settings → Network: which lists this garden combines, and a host check. */
export async function gardenNetworkPanel(garden) {
  const root = h("div", { class: "network" });
  let cfg = await api.netConfig();
  const enforced = await api.netMode().then((m) => m.mode !== "unenforced").catch(() => true);
  const defaults = await api.netFileDefaults().catch(() => [[], []]);

  /** The garden's additions to what its agents may write and see. */
  function filesBox() {
    const rules = cfg.files?.[garden.id] ?? { writable: [], hidden: [], visible: [] };
    const area = (name, label, value) => {
      const t = h("textarea", { name, rows: 3, spellcheck: false, placeholder: "~/path or /full/path" });
      t.value = value.join("\n");
      return [t, h("label", { class: "net-files-field" }, h("span", { class: "small" }, label), t)];
    };
    const [w, wl] = area("files-writable", "Also writable", rules.writable);
    const [hd, hl] = area("files-hidden", "Also hidden", rules.hidden);
    const [v, vl] = area("files-visible", "Hidden by default, but readable here", rules.visible);
    const lines = (t) => t.value.split("\n").map((s) => s.trim()).filter(Boolean);
    const save = () => api.netSetGardenFiles(garden.id, { writable: lines(w), hidden: lines(hd), visible: lines(v) })
      .then((c) => { cfg = c; toast("Saved: applies to agent terminals started or resumed from now on"); })
      .catch((e) => toast(errText(e), "error"));
    return h("div", { class: "net-files" },
      h("h4", {}, "Files"),
      h("p", { class: "muted small" }, FILES_HELP),
      wl, hl, vl,
      h("div", { class: "row" }, h("button", { class: "btn", onclick: save }, "Save file rules")),
      h("details", { class: "small" }, h("summary", {}, "Built-in rules"),
        h("p", { class: "faint" }, "Writable: ", defaults[0].join(", ")),
        h("p", { class: "faint" }, "Hidden: the app's data folder, other accounts' logins, ", defaults[1].join(", "))));
  }
  const chosen = () => cfg.gardens[garden.id] ?? [];

  function draw() {
    const ids = chosen();
    const boxes = cfg.lists.map((l) => {
      const box = h("input", {
        type: "checkbox", checked: ids.includes(l.id),
        onchange: () => {
          const next = cfg.lists.filter((x) => (x.id === l.id ? box.checked : ids.includes(x.id))).map((x) => x.id);
          api.netSetGardenLists(garden.id, next).then((c) => { cfg = c; draw(); })
            .catch((e) => { box.checked = !box.checked; toast(errText(e), "error"); });
        },
      });
      return h("label", { class: "check" }, box, l.name,
        h("span", { class: `chip${l.kind === "deny" ? " warn" : ""}` }, l.kind),
        h("span", { class: "faint small" }, `${l.entries.length} entr${l.entries.length === 1 ? "y" : "ies"}`));
    });
    const host = h("input", { type: "text", placeholder: "Check a host or IP, e.g. api.github.com" });
    const out = h("span", { class: "small" });
    const check = () => api.netCheck(garden.id, host.value)
      .then((d) => {
        out.className = `small ${d.decision === "deny" ? "warn" : d.decision === "allow" ? "ok" : "muted"}`;
        out.textContent = d.decision === "ask" ? "not covered: the app would ask" : `${d.decision}ed by ${d.list}`;
      })
      .catch((e) => { out.className = "small warn"; out.textContent = errText(e); });
    host.addEventListener("keydown", (e) => { if (e.key === "Enter") check(); });
    const sandbox = h("input", {
      type: "checkbox", checked: cfg.sandboxed.includes(garden.id),
      onchange: () => api.netSetGardenSandbox(garden.id, sandbox.checked)
        .then((c) => {
          cfg = c;
          draw();
          toast(sandbox.checked ? "Sandbox on: applies to agent terminals started or resumed from now on (running ones get a yellow dot)"
            : "Sandbox off: applies to agent terminals started or resumed from now on (running ones get a yellow dot)");
        })
        .catch((e) => { sandbox.checked = !sandbox.checked; toast(errText(e), "error"); }),
    });
    root.replaceChildren(
      h("label", { class: "check net-switch" }, sandbox, `Sandbox ${garden.name}'s agents`),
      h("p", { class: "faint small" }, SANDBOX_HELP),
      enforced ? "" : h("p", { class: "small warn net-unenforced" }, "Not enforced on this system yet (Windows): agent terminals only "
        + "get the proxy settings, so a program that ignores them is not stopped, and their files are not restricted."),
      h("h4", {}, "Network"),
      h("p", { class: "muted small" }, `Lists combined for ${garden.name}. Deny wins, then allow; anything else is asked about, `
        + "so with no list selected every connection is asked about. "
        + "Edit the lists in the app settings (Network tab)."),
      ...(cfg.lists.length ? boxes : [h("p", { class: "faint small" }, "No lists yet.")]),
      h("div", { class: "row" }, host, h("button", { class: "btn", onclick: check }, "Check"), out),
      h("div", { class: "row" }, h("button", { class: "btn", onclick: () => openActivity({ garden: garden.id }) }, "Show this garden's network activity")),
      filesBox(),
      h("p", { class: "faint small" }, "How the sandbox is enforced on this machine, and every list: app settings → Network."));
  }
  draw();
  return root;
}
