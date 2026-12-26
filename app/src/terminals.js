import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { api, PROFILES_CHANGED } from "./api.js";
import { h, toast, errText, badge, modal, agentIcon } from "./ui.js";
import { openOrchestrate } from "./views/orchestrate.js";
import { openActivity } from "./views/netactivity.js";
import { makeInbox } from "./inbox.js";
import { parseMention, makeDraft, frameForWorker, noteForManager } from "./mentions.js";
import { CATALOG, addItem, removeItem as removeLaunchItem, findItem, joinWords, splitFlags } from "./launch-catalog.js";
import { detectChecklist, carryOver, formatResults, formatReference, removeItem, onlyItem } from "./checklist.js";

const THEME = {
  background: "#040604", foreground: "#d9f2dc", cursor: "#46d872", cursorAccent: "#040604",
  selectionBackground: "rgba(70, 216, 114, 0.28)",
  black: "#0a0e0a", red: "#ff7a8f", green: "#46d872", yellow: "#f0b43c",
  blue: "#5bb0ff", magenta: "#a68cff", cyan: "#3fd6c6", white: "#f1f4ee",
  brightBlack: "#636c60", brightRed: "#ff9aab", brightGreen: "#7ce69b", brightYellow: "#f5cb6e",
  brightBlue: "#86c5ff", brightMagenta: "#c2b0ff", brightCyan: "#72e6da", brightWhite: "#ffffff",
};

const now = () => Math.floor(Date.now() / 1000);

/** Layout tree: a leaf { pane } or a split { dir: "row" | "col", kids, sizes } (sizes are flex weights). */
const SIDES = { left: ["row", true], right: ["row", false], top: ["col", true], bottom: ["col", false] };
const sum = (xs) => xs.reduce((t, x) => t + x, 0);
const MIN_PANE = 140; // px a splitter leaves each side

/**
 * Terminal workspace of one garden. Lives across navigation (terminals keep
 * running while you look at another garden). What runs in each pane is saved
 * with the garden, so after a restart (or closing one) it can be resumed;
 * Claude panes get their own session id and resume exactly that conversation.
 * Panes tile the area: drag a header onto a pane's edge to split it there,
 * drag the gaps between panes to resize.
 */
class Workspace {
  constructor(gardenId, saved = []) {
    this.gardenId = gardenId;
    /** Saved records of panes that are not live: open at last quit, or closed. */
    this.saved = saved;
    /** The garden's default terminals (how to launch them), and whether they open with it. */
    this.defaults = [];
    this.freshDefaults = false;
    this.onChange = () => {};
    this.panes = [];
    this.root = null;
    this.grid = h("div", { class: "panes" });
    this.resizeObserver = new ResizeObserver(() => this.fitAll());
    this.resizeObserver.observe(this.grid);
    this.ticks = 0;
    this.poller = gardenId ? setInterval(() => this.poll(), 5000) : null;
  }

  fitAll() {
    requestAnimationFrame(() => this.panes.forEach((p) => p.fit()));
  }

  render() {
    this.grid.replaceChildren(...(this.root ? [this.node(this.root)] : []));
    this.fitAll();
  }

  node(n) {
    if (n.pane) return n.pane.el;
    const box = h("div", { class: `split split-${n.dir}` });
    n.kids.forEach((k, i) => {
      if (i) box.append(this.splitter(n, i, box));
      box.append(h("div", { class: "cell", style: `flex:${n.sizes[i]} 1 0px` }, this.node(k)));
    });
    return box;
  }

  /** The gap between kid i-1 and kid i of `n`: drag to move it. */
  splitter(n, i, box) {
    return h("div", {
      class: `splitter splitter-${n.dir}`,
      onpointerdown: (down) => {
        if (down.button !== 0) return;
        down.preventDefault();
        const cells = [...box.children].filter((c) => c.classList.contains("cell"));
        const r = box.getBoundingClientRect();
        const length = n.dir === "row" ? r.width : r.height;
        const at = (e) => (n.dir === "row" ? e.clientX : e.clientY);
        const start = at(down), a0 = n.sizes[i - 1], b0 = n.sizes[i];
        const total = sum(n.sizes);
        const min = Math.min((a0 + b0) / 2, (total * MIN_PANE) / length);
        document.body.classList.add(n.dir === "row" ? "resizing-x" : "resizing-y");
        const move = (e) => {
          const a = Math.max(min, Math.min(a0 + b0 - min, a0 + ((at(e) - start) / length) * total));
          n.sizes[i - 1] = a;
          n.sizes[i] = a0 + b0 - a;
          cells[i - 1].style.flexGrow = a;
          cells[i].style.flexGrow = n.sizes[i];
        };
        const up = () => {
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", up);
          document.body.classList.remove("resizing-x", "resizing-y");
          this.saveLayout();
          this.fitAll();
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
      },
    });
  }

  /** { node, parent } of the leaf holding `pane`. */
  find(pane, n = this.root, parent = null) {
    if (!n) return null;
    if (n.pane) return n.pane === pane ? { node: n, parent } : null;
    for (const k of n.kids) {
      const f = this.find(pane, k, n);
      if (f) return f;
    }
    return null;
  }

  parentOf(target, n = this.root) {
    if (!n || n.pane) return null;
    if (n.kids.includes(target)) return n;
    for (const k of n.kids) {
      const p = this.parentOf(target, k);
      if (p) return p;
    }
    return null;
  }

  /** Put `neu` where `old` is; a split in the same direction as its new parent merges into it. */
  replace(old, neu) {
    if (this.root === old) {
      this.root = neu;
      return;
    }
    const parent = this.parentOf(old);
    const i = parent.kids.indexOf(old);
    if (!neu.pane && neu.dir === parent.dir) {
      const share = parent.sizes[i], total = sum(neu.sizes);
      parent.kids.splice(i, 1, ...neu.kids);
      parent.sizes.splice(i, 1, ...neu.sizes.map((x) => (x * share) / total));
    } else {
      parent.kids[i] = neu;
    }
  }

  /** Take `pane` out of the tree; its neighbour gets the space. */
  detach(pane) {
    const f = this.find(pane);
    if (!f) return;
    if (!f.parent) {
      this.root = null;
      return;
    }
    const p = f.parent, i = p.kids.indexOf(f.node);
    const share = p.sizes[i];
    p.kids.splice(i, 1);
    p.sizes.splice(i, 1);
    p.sizes[Math.max(0, i - 1)] += share;
    if (p.kids.length === 1) this.replace(p, p.kids[0]);
  }

  /** Split `target`'s place: `pane` goes to its left, right, top or bottom. */
  insert(target, pane, side) {
    const leaf = { pane };
    if (!this.root) {
      this.root = leaf;
      return;
    }
    const [dir, before] = SIDES[side];
    const t = this.find(target);
    const p = t.parent;
    if (p && p.dir === dir) {
      const i = p.kids.indexOf(t.node), half = p.sizes[i] / 2;
      p.sizes[i] = half;
      p.kids.splice(before ? i : i + 1, 0, leaf);
      p.sizes.splice(before ? i : i + 1, 0, half);
    } else {
      this.replace(t.node, { dir, kids: before ? [leaf, t.node] : [t.node, leaf], sizes: [1, 1] });
    }
  }

  /** A new pane halves the biggest one: side by side if it is wide, else below it. */
  place(pane) {
    let best = null, area = -1;
    for (const p of this.panes) {
      if (p === pane) continue;
      const r = p.el.getBoundingClientRect();
      if (r.width * r.height > area) [best, area] = [{ p, r }, r.width * r.height];
    }
    if (!best) return this.insert(null, pane, "right");
    this.insert(best.p, pane, !area || best.r.width > best.r.height * 1.4 ? "right" : "bottom");
  }

  /** Rebuild the tree from pane order: all side by side, all stacked, or a grid. */
  arrange(kind) {
    const leaves = this.panes.map((pane) => ({ pane }));
    const line = (dir, kids) => (kids.length === 1 ? kids[0] : { dir, kids, sizes: kids.map(() => 1) });
    if (!leaves.length) this.root = null;
    else if (kind === "columns") this.root = line("row", leaves);
    else if (kind === "rows") this.root = line("col", leaves);
    else {
      const per = Math.ceil(Math.sqrt(leaves.length));
      const rows = [];
      for (let i = 0; i < leaves.length; i += per) rows.push(line("row", leaves.slice(i, i + per)));
      this.root = line("col", rows);
    }
    this.render();
    this.saveLayout();
  }

  get layoutKey() { return this.gardenId ? `cg.layout.${this.gardenId}` : null; }

  saveLayout() {
    const shape = (n) => (n.pane ? layoutId(n.pane) : { dir: n.dir, sizes: n.sizes, kids: n.kids.map(shape) });
    try { if (this.layoutKey) localStorage.setItem(this.layoutKey, JSON.stringify(this.root ? shape(this.root) : null)); } catch { /* private mode */ }
  }

  /** The tiling saved last time, if it holds exactly the panes open now. */
  restoreLayout() {
    let shape = null;
    try { shape = JSON.parse(localStorage.getItem(this.layoutKey) || "null"); } catch { return; }
    const keys = [];
    const walk = (s) => (typeof s === "string" ? keys.push(s) : s?.kids?.forEach(walk));
    walk(shape);
    const byKey = new Map(this.panes.map((p) => [layoutId(p), p]));
    if (!shape || byKey.size !== this.panes.length || keys.length !== byKey.size || !keys.every((k) => byKey.has(k))) return;
    const build = (s) => (typeof s === "string" ? { pane: byKey.get(s) } : { dir: s.dir, sizes: [...s.sizes], kids: s.kids.map(build) });
    this.root = build(shape);
    this.render();
  }

  /** Open a pane. `opts.resume` reopens a saved one (same key and session). */
  async open(opts) {
    opts.key ||= crypto.randomUUID();
    // Titles tell terminals apart for the agents that manage each other: "Work", "Work 2", "Codex", …
    if (opts.agent || opts.profile) {
      const taken = new Set(this.panes.map((p) => p.opts.title));
      const base = opts.title;
      for (let n = 2; taken.has(opts.title); n++) opts.title = `${base} ${n}`;
    }
    const claude = opts.agent === "claude" || opts.account?.agent === "claude";
    if (claude && !opts.session) opts.session = crypto.randomUUID();
    this.saved = this.saved.filter((r) => r.key !== opts.key);
    const pane = new Pane(this, opts);
    this.place(pane);
    this.panes.push(pane);
    this.render();
    this.persist();
    await pane.start();
    this.fitAll();
  }

  remove(pane) {
    this.panes = this.panes.filter((p) => p !== pane);
    this.detach(pane);
    if (pane.el.classList.contains("max")) this.grid.classList.remove("has-max");
    this.render();
    this.saved.unshift({ ...record(pane.opts), open: false, used_at: now() });
    this.persist();
    this.saveLayout();
  }

  isDefault(pane) {
    return this.defaults.some((d) => d.key === pane.opts.preset);
  }

  /** The ☆ in a pane's header: make it one of the garden's defaults, or stop that. */
  async toggleDefault(pane) {
    if (this.isDefault(pane)) return this.setDefaults(await api.removeDefault(this.gardenId, pane.opts.preset));
    const key = crypto.randomUUID();
    const list = await api.saveDefault(this.gardenId, { ...record(pane.opts), key });
    pane.opts.preset = key;
    this.setDefaults(list);
    toast(this.freshDefaults
      ? `${pane.opts.title} now opens fresh with this garden`
      : `${pane.opts.title} is a default. To open defaults with the garden, turn on "Spawn fresh defaults" in Settings → Defaults`);
  }

  setDefaults(list) {
    this.defaults = list;
    for (const p of this.panes) {
      if (!this.isDefault(p)) p.opts.preset = null;
      p.drawDefault();
    }
    this.persist();
    this.saveLayout();
  }

  /** Forget that saved panes were open (they stay under "Resume"). */
  dismiss() {
    this.saved = this.saved.map((r) => ({ ...r, open: false }));
    this.persist();
  }

  /** Drop one saved pane from the list. */
  forget(key) {
    dropChecklist(key);
    this.saved = this.saved.filter((r) => r.key !== key);
    this.persist();
  }

  /** Drop closed panes from the list. Their conversations stay in the agent's own history. */
  forgetClosed() {
    this.saved.filter((r) => !r.open).forEach((r) => dropChecklist(r.key));
    this.saved = this.saved.filter((r) => r.open);
    this.persist();
  }

  persist() {
    this.onChange();
    if (!this.gardenId) return;
    const live = this.panes.map((p) => ({ ...record(p.opts), open: true, used_at: now() }));
    api.saveTerminals(this.gardenId, [...live, ...this.saved]).catch(() => {});
  }

  /**
   * Every 5 s: where each live agent works now; every 30 s: whether its
   * account got newer plugins than the ones it started with.
   */
  async poll() {
    const agents = this.panes.filter((p) => p.id != null && p.agent);
    if (!agents.length) return;
    const refs = agents.map((p) => ({
      key: p.opts.key, agent: p.opts.agent || null, profile: p.opts.profile || null,
      session: p.opts.session || null, cwd: p.opts.worktree || p.opts.cwd, started: p.started,
    }));
    api.terminalLocations(this.gardenId, refs)
      .then((at) => agents.forEach((p) => p.showLocation(at[p.opts.key])))
      .catch(() => {});
    if (this.ticks++ % 6) return;
    const byAccount = new Map();
    for (const p of agents) {
      const k = p.opts.profile || `default:${p.agent}`;
      byAccount.set(k, [...(byAccount.get(k) || []), p]);
    }
    for (const panes of byAccount.values()) {
      const { agent, profile } = panes[0].opts;
      api.accountPlugins(agent, profile).then((now) => panes.forEach((p) => p.checkPlugins(now))).catch(() => {});
    }
  }

  /**
   * Rearrange by dragging a pane's header: the pane follows the pointer and
   * drops on the side of the pane under it that is nearest the pointer.
   * Pointer events, not HTML5 drag and drop, which the desktop window
   * reserves for dropping files.
   */
  drag(pane, down) {
    if (down.button !== 0 || down.target.closest("button") || this.panes.length < 2) return;
    const start = { x: down.clientX, y: down.clientY };
    let lifted = false;
    let target = null;
    const DROPS = Object.keys(SIDES).map((s) => `drop-${s}`);
    const clear = () => this.panes.forEach((p) => p.el.classList.remove(...DROPS));
    const move = (e) => {
      const dx = e.clientX - start.x, dy = e.clientY - start.y;
      if (!lifted) {
        if (Math.hypot(dx, dy) < 6) return;
        lifted = true;
        pane.el.classList.add("lifted");
        document.body.classList.add("dragging-pane");
      }
      pane.el.style.transform = `translate(${dx}px, ${dy}px)`;
      clear();
      const over = this.panes.find((p) => p !== pane && inside(p.el.getBoundingClientRect(), e));
      target = null;
      if (!over) return;
      const r = over.el.getBoundingClientRect();
      const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
      const side = Object.entries({ left: x, right: 1 - x, top: y, bottom: 1 - y }).sort((a, b) => a[1] - b[1])[0][0];
      over.el.classList.add(`drop-${side}`);
      target = { over, side };
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      document.body.classList.remove("dragging-pane");
      pane.el.classList.remove("lifted");
      pane.el.style.transform = "";
      clear();
      if (!target) return;
      this.detach(pane);
      this.insert(target.over, pane, target.side);
      this.render();
      this.saveLayout();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  }
}

const inside = (r, e) => e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;

/** A default keeps its place in the tiling although each spawn is a new pane. */
const layoutId = (pane) => pane.opts.preset || pane.opts.key;

/** What to save about a pane to start it again. */
const record = (o) => ({
  key: o.key, title: o.title, cwd: o.cwd, cwd_label: o.cwdLabel || "", worktree: o.worktree || null,
  agent: o.agent || null, profile: o.profile || null, session: o.session || null, flags: o.flags || [],
  env: o.env || [], preset: o.preset || null,
});

export { splitFlags };

const QUICK_FLAGS = { claude: [["--chrome", "Claude in Chrome"], ["--ide", "Connect to your IDE"]], codex: [["--search", "Web search"]] };
const FLAGS_KEY = (agent) => `cg.flags.${agent}`;
const loadFlags = (agent) => { try { return localStorage.getItem(FLAGS_KEY(agent)) || ""; } catch { return ""; } };
const storeFlags = (agent, v) => { try { localStorage.setItem(FLAGS_KEY(agent), v); } catch { /* private mode */ } };
const ENV_KEY = (agent) => `cg.env.${agent}`;
const loadEnv = (agent) => { try { return localStorage.getItem(ENV_KEY(agent)) || ""; } catch { return ""; } };
const storeEnv = (agent, v) => { try { localStorage.setItem(ENV_KEY(agent), v); } catch { /* private mode */ } };

const MAC = /Mac|iPhone|iPad/.test(navigator.platform);

/**
 * Copy and paste for a terminal: Cmd+C / Cmd+V on macOS; Ctrl+Shift+C / V
 * elsewhere, plus Ctrl+C while text is selected and Ctrl+V. Ctrl+C without a
 * selection still interrupts. Returns false for keys handled here.
 */
function clipboardKey(term, e) {
  if (e.type !== "keydown" || e.altKey) return true;
  const key = e.key.toLowerCase();
  const mod = MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (!mod || (key !== "c" && key !== "v")) return true;
  if (key === "c") {
    if (!term.hasSelection()) return !MAC && !e.shiftKey; // plain Ctrl+C: interrupt
    e.preventDefault();
    api.copy(term.getSelection()).then(() => term.clearSelection(), (err) => toast(errText(err), "error"));
    return false;
  }
  e.preventDefault(); // no second, native paste
  api.pasteText().then((text) => text && term.paste(text), (err) => toast(errText(err), "error"));
  return false;
}

/** What agents print when the account has no usage left (not "context limit"). */
const OUT_OF_CREDITS = /(?:usage|session|weekly|5-hour) limit (?:reached|hit)|hit your (?:usage )?limit|usage limit|credit balance is too low|out of (?:credits|extra usage)|insufficient_quota|exceeded your current quota/i;
// Escape sequences become spaces: TUIs move the cursor between the words of one message.
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

/**
 * Checklists an agent gave the user, per pane key (survives resume): the
 * current one with its checks and comments, and the hashes already seen so
 * the same list never pops up twice.
 */
const CHECKLIST_KEY = (key) => `cg.checklist.${key}`;
const AUTO_OPEN_KEY = "cg.checklist.autoOpen";
function loadChecklist(key) {
  try { return { seen: [], current: null, ...JSON.parse(localStorage.getItem(CHECKLIST_KEY(key)) || "{}") }; } catch { return { seen: [], current: null }; }
}
function saveChecklist(key, data) {
  try { localStorage.setItem(CHECKLIST_KEY(key), JSON.stringify(data)); } catch { /* private mode */ }
}
function dropChecklist(key) {
  try { localStorage.removeItem(CHECKLIST_KEY(key)); } catch { /* private mode */ }
}
const autoOpen = () => { try { return localStorage.getItem(AUTO_OPEN_KEY) === "1"; } catch { return false; } };

/** Settings → Terminals: whether a detected checklist opens by itself or waits behind a chip. */
export function checklistSettings() {
  const box = h("input", {
    type: "checkbox", checked: autoOpen(),
    onchange: (e) => { try { localStorage.setItem(AUTO_OPEN_KEY, e.target.checked ? "1" : "0"); } catch { /* private mode */ } },
  });
  return h("div", { class: "card skills" },
    h("h3", {}, "Checklists"),
    h("p", { class: "muted small" },
      "When an agent lists steps for you to do (\"please do these: 1. … 2. … 3. …\"), its terminal header shows ",
      "a checklist chip. The checklist lets you tick steps, comment on each, and send the result back to the agent ",
      "or ask it about the list."),
    h("label", { class: "check" }, box, "Open detected checklists automatically"));
}

/** Garden settings → Defaults: whether the garden spawns its default terminals fresh, and which they are. */
export async function defaultsSettings(garden) {
  const g = await api.garden(garden.id);
  const box = h("input", {
    type: "checkbox", checked: !!g.fresh_defaults,
    onchange: () => api.setFreshDefaults(g.id, box.checked)
      .then(() => { const ws = workspaces.get(g.id); if (ws) ws.freshDefaults = box.checked; })
      .catch((e) => { box.checked = !box.checked; toast(errText(e), "error"); }),
  });
  const list = h("div", { class: "recent-list" });
  const draw = (defaults) => list.replaceChildren(...(defaults.length ? defaults.map((d) => h("div", { class: "recent-row" },
    agentIcon(d.agent),
    h("div", { class: "grow recent-what" },
      h("div", {}, h("b", {}, d.title), h("span", { class: "faint small" }, ` · ${d.cwd_label || "garden root"}`)),
      h("div", { class: "faint small mono ellipsis" }, joinWords(d.flags || []))),
    h("button", {
      class: "icon", title: "No longer a default", "aria-label": `Remove ${d.title} from the defaults`,
      onclick: () => api.removeDefault(g.id, d.key)
        .then((next) => { workspaces.get(g.id)?.setDefaults(next); draw(next); })
        .catch((e) => toast(errText(e), "error")),
    }, "×"))) : [h("p", { class: "faint small" }, "No defaults yet.")]));
  draw(g.defaults || []);
  return h("div", { class: "card skills" },
    h("h3", {}, "Default terminals"),
    h("label", { class: "check" }, box, "Spawn fresh defaults"),
    h("p", { class: "muted small" },
      "When on, opening this garden after an app start spawns its default terminals with a new conversation instead of "
      + "offering to resume the old ones. Earlier conversations stay under ↺ Recent."),
    h("p", { class: "muted small" },
      "Set the defaults in the terminals themselves: click ", h("b", {}, "☆ Default"), " in a terminal's header bar. "
      + "Its agent, account, folder, flags and environment variables are remembered. ",
      h("b", {}, "★ Open defaults"), " in the toolbar opens the ones that are not open."),
    list);
}

class Pane {
  constructor(ws, opts) {
    this.ws = ws;
    this.opts = opts;
    this.id = null;
    this.agent = opts.login ? null : opts.account?.agent || opts.agent || null;
    this.started = now();
    /** Plugin stamps the agent started with, by plugin id (null until known). */
    this.stamps = null;
    this.state = { live: true, stale: "", net: "", noCredits: false, queued: 0 };
    /** Whether the agent started in its garden's sandbox (null: unknown, or a plain shell). */
    this.net = null;
    this.recent = "";
    this.decoder = new TextDecoder();
    this.lastInput = 0;
    this.lastOutput = 0;
    this.draft = makeDraft();
    this.links = [];
    // Messages from other agents wait here while this one is asking the user something (see inbox.js).
    this.inbox = makeInbox({
      state: () => ({ lines: this.renderedLines(20), sinceInput: Date.now() - this.lastInput, sinceOutput: Date.now() - this.lastOutput }),
      deliver: (text) => this.send(text),
      onChange: (n) => this.mark({ queued: n }),
    });
    this.checklist = this.agent ? loadChecklist(opts.key) : { seen: [], current: null };
    this.checklistChip = h("button", { class: "chip toggle checklist-chip", hidden: true, onclick: () => this.openChecklist() });
    this.term = new Terminal({
      theme: THEME, fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
      fontSize: 13, cursorBlink: true, allowProposedApi: false, scrollback: 5000,
      // Agents that capture the mouse still let Option-drag (macOS) / Shift-drag select.
      macOptionClickForcesSelection: true,
    });
    this.term.attachCustomKeyEventHandler((e) => this.key(e));
    this.fitter = new FitAddon();
    this.term.loadAddon(this.fitter);
    const body = h("div", { class: "pane-body" });
    this.defaultChip = h("button", {
      class: "chip toggle default-chip", hidden: !ws.gardenId,
      onclick: () => {
        this.defaultChip.disabled = true;
        ws.toggleDefault(this).catch((e) => toast(errText(e), "error")).finally(() => { this.defaultChip.disabled = false; });
      },
    });
    this.status = h("span", { class: "pane-status live" });
    this.location = h("span", { class: "pane-at small ellipsis", hidden: true });
    this.el = h("section", { class: "pane" },
      h("header", {
        class: "pane-head", title: "Drag onto another terminal's edge to put it there",
        onpointerdown: (e) => ws.drag(this, e),
      },
      this.status,
      agentIcon(opts.agent || opts.account?.agent),
      opts.account ? badge(opts.account) : null,
      h("b", {}, opts.title),
      this.where = h("span", { class: "faint small ellipsis", title: "Started in" }, opts.cwdLabel),
      this.location,
      h("span", { class: "grow" }),
      this.checklistChip,
      this.defaultChip,
      h("button", { class: "icon", title: "Maximize", onclick: () => this.toggleMax() }, "⤢"),
      h("button", { class: "icon", title: "Close", onclick: () => this.close() }, "×")),
      body);
    this.term.open(body);
    this.term.onData((d) => {
      if (this.id == null) return;
      this.lastInput = Date.now();
      if (this.mention(d)) return;
      if (d.includes("\r") && this.state.noCredits) this.mark({ noCredits: false });
      if (d.includes("\r")) this.recent = "";
      api.write(this.id, d).catch(() => {});
    });
    this.term.onResize(({ cols, rows }) => this.id != null && api.resize(this.id, cols, rows).catch(() => {}));
    this.drawChecklistChip();
    this.drawDefault();
  }

  drawDefault() {
    const on = this.ws.isDefault(this);
    this.defaultChip.textContent = on ? "★ Default" : "☆ Default";
    this.defaultChip.classList.toggle("on", on);
    this.defaultChip.setAttribute("aria-pressed", String(on));
    this.defaultChip.title = on
      ? "A default of this garden: it can always be opened with a new conversation. Click to stop that"
      : "Make this a default of the garden: same agent, folder and flags, always with a new conversation";
  }

  /**
   * `@"worker" task` or `@all task` typed here goes straight to those linked workers (see
   * mentions.js). True when this keystroke was that line's Enter and was taken over.
   */
  mention(d) {
    const typed = this.draft.feed(d);
    if (typed.line?.startsWith("@") && !typed.enter) {
      // Links change in the Orchestrate view; look them up while the user is still typing the line.
      api.links(this.ws.gardenId).then((l) => { this.links = l; }).catch(() => {});
    }
    if (!typed.enter || !typed.line?.startsWith("@")) return false;
    const workers = this.links
      .filter((l) => l.manager === this.opts.key)
      .map((l) => this.ws.panes.find((p) => p.opts.key === l.worker))
      .filter((p) => p && p.id != null)
      .map((p) => ({ key: p.opts.key, title: p.opts.title, pane: p }));
    const m = parseMention(typed.line, workers);
    if (!m) return false;
    api.write(this.id, "\x15").catch(() => {}); // clear the line in the agent: Enter is not forwarded
    for (const t of m.targets) t.pane.inbox.push(frameForWorker(this.opts.title, m.body));
    this.inbox.push(noteForManager(m.targets, m.all, m.body));
    toast(`Sent to ${m.all ? `${m.targets.length} workers` : m.targets[0].title}`);
    return true;
  }

  /** Look for a checklist once output has been quiet for a second (agents animate a spinner while busy). */
  waitForChecklist() {
    clearTimeout(this.checklistTimer);
    this.checklistTimer = setTimeout(() => this.findChecklist(), 1000);
  }

  findChecklist() {
    if (Date.now() - this.lastInput < 1500) return this.waitForChecklist(); // the user is typing
    const found = detectChecklist(this.renderedLines(120));
    if (!found || this.checklist.seen.includes(found.hash)) return;
    this.checklist.seen = [...this.checklist.seen, found.hash].slice(-50);
    this.checklist.current = { ...carryOver(this.checklist.current, found), fresh: true };
    saveChecklist(this.opts.key, this.checklist);
    this.drawChecklistChip();
    if (autoOpen() && this.el.isConnected && !document.querySelector("dialog[open]")) this.openChecklist();
  }

  /** The last `n` rows as rendered (escape codes and redraws already applied), soft wraps joined. */
  renderedLines(n) {
    const buf = this.term.buffer.active;
    const out = [];
    for (let y = Math.max(0, buf.length - n); y < buf.length; y++) {
      const line = buf.getLine(y);
      if (!line) continue;
      const text = line.translateToString(true);
      if (line.isWrapped && out.length) out[out.length - 1] += text;
      else out.push(text);
    }
    return out;
  }

  drawChecklistChip() {
    const c = this.checklist.current;
    this.checklistChip.hidden = !c;
    if (!c) return;
    const done = c.checks.filter(Boolean).length;
    this.checklistChip.textContent = c.fresh ? "☑ Checklist detected — open" : `☑ Checklist ${done}/${c.items.length}`;
    this.checklistChip.classList.toggle("on", !!c.fresh);
    this.checklistChip.title = `${c.title}: tick the steps, comment, send the result to the agent`;
  }

  /**
   * The checklist popup: a checkbox and a comment per step. "Send to agent"
   * pastes the results and presses Enter; "Ask about this" pastes a reference
   * to the list and leaves the cursor in the terminal for the question.
   */
  openChecklist() {
    const c = this.checklist.current;
    if (!c || this.checklistModal) return;
    c.fresh = false;
    const progress = h("span", { class: "faint small cl-progress" });
    const list = h("ol", { class: "cl-list" });
    const save = () => {
      saveChecklist(this.opts.key, this.checklist);
      this.drawChecklistChip();
      progress.textContent = `${c.checks.filter(Boolean).length}/${c.items.length} done`;
    };
    const live = () => {
      if (this.id != null) return true;
      toast("This terminal is not running any more", "error");
      return false;
    };
    /** Drop item `i` (removed or sent); the checklist is gone when none are left. */
    const drop = (i) => {
      Object.assign(c, removeItem(c, i));
      if (!c.items.length) {
        this.checklist.current = null;
        save();
        m.close();
        return;
      }
      draw();
    };
    // Ticking only records progress; nothing reaches the agent until a Send button is pressed.
    const draw = () => {
      list.replaceChildren(...c.items.map((it, i) => {
        const id = `cl-${this.opts.key}-${i}`;
        const row = h("li", { class: `cl-item${c.checks[i] ? " done" : ""}` });
        const box = h("input", {
          type: "checkbox", id, checked: !!c.checks[i],
          onchange: (e) => { c.checks[i] = e.target.checked; row.classList.toggle("done", e.target.checked); save(); },
        });
        const note = h("textarea", {
          rows: 1, class: "cl-note", placeholder: "Comment (optional)", "aria-label": `Comment on step ${i + 1}`,
          oninput: (e) => { c.comments[i] = e.target.value; save(); },
        });
        note.value = c.comments[i] || "";
        row.append(
          h("div", { class: "row cl-top" },
            h("label", { class: "cl-task grow", for: id }, box, h("span", { class: "cl-n" }, `${i + 1}.`), h("span", {}, it.text)),
            h("button", {
              class: "btn ghost small-btn", title: "Send only this item to the agent and remove it from the list",
              onclick: () => {
                if (!live()) return;
                this.send(formatResults(onlyItem(c, i)));
                drop(i);
              },
            }, "Send"),
            h("button", { class: "icon", title: "Remove this item from the list", "aria-label": `Remove step ${i + 1}`, onclick: () => drop(i) }, "×")),
          note);
        return row;
      }));
      save();
    };
    const send = () => {
      if (!live()) return;
      m.close();
      this.send(formatResults(c));
      this.checklist.current = null; // finalized: sent items leave the list
      save();
    };
    const ask = () => {
      if (!live()) return;
      m.close();
      this.term.paste(formatReference(c));
      this.term.focus();
    };
    const content = h("div", { class: "checklist" },
      h("p", { class: "muted small" }, c.title, " · from ", this.opts.title),
      list,
      h("div", { class: "row cl-actions" },
        h("button", {
          class: "btn ghost", title: "Hide this checklist (it will not come back)",
          onclick: () => { this.checklist.current = null; save(); m.close(); },
        }, "Dismiss"),
        progress,
        h("span", { class: "grow" }),
        h("button", { class: "btn", title: "Back to the terminal with the list pasted, to ask the agent about it", onclick: ask }, "Ask about this"),
        h("button", { class: "btn primary", title: "Paste all remaining items into the terminal, press Enter, and clear the list (Ctrl/Cmd+Enter)", onclick: send }, "Send all")));
    content.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); }
    });
    const m = modal("Checklist", content, { onClose: () => { this.checklistModal = null; } });
    this.checklistModal = m;
    draw();
    m.el.querySelector(".cl-item input")?.focus();
  }

  /** Type `text` into the agent (bracketed paste when it asked for it) and press Enter. */
  send(text) {
    this.term.paste(text);
    const id = this.id;
    setTimeout(() => api.write(id, "\r").catch(() => {}), 150);
    this.term.focus();
  }

  /** Shift+Enter is a line break (Ctrl+J, which Claude Code and Codex read as one); copy and paste. */
  key(e) {
    if (e.key === "Enter" && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.type === "keydown" && this.id != null) api.write(this.id, "\n").catch(() => {});
      e.preventDefault();
      return false;
    }
    return clipboardKey(this.term, e);
  }

  async start() {
    this.fitter.fit();
    try {
      const size = { cols: this.term.cols, rows: this.term.rows };
      const out = (bytes) => {
        // Confirm once rendered: the backend pauses the terminal while too much is unconfirmed.
        this.term.write(bytes, () => this.ack(bytes.length));
        if (this.agent) {
          this.scan(this.decoder.decode(bytes, { stream: true }));
          this.waitForChecklist();
        }
      };
      const exit = (code) => this.exited(code);
      this.started = now();
      if (this.opts.login) {
        this.id = await api.login({ profile: this.opts.login, ...size }, out, exit);
      } else {
        const { id, worktree, net } = await api.spawn(
          { garden: this.ws.gardenId, key: this.opts.key, title: this.opts.title, cwd: this.opts.cwd, worktree: this.opts.worktree, agent: this.opts.agent,
            profile: this.opts.profile, session: this.opts.session, resume: !!this.opts.resume,
            flags: this.opts.flags, env: this.opts.env, ...size },
          out, exit);
        this.id = id;
        this.showWorktree(worktree);
        this.net = net ?? null;
        if (netSwitched.has(this.ws.gardenId)) this.checkNet(netSwitched.get(this.ws.gardenId)); // switched while this was starting
      }
      this.term.focus();
      if (this.agent && this.ws.gardenId) {
        api.accountPlugins(this.opts.agent, this.opts.profile)
          .then((list) => { this.stamps = Object.fromEntries(list.map((x) => [x.id, x])); })
          .catch(() => {});
      }
    } catch (e) {
      this.term.write(`\x1b[31m${errText(e)}\x1b[0m\r\n`);
      this.exited(null);
    }
  }

  /** Output rendered; the id is unknown until spawn returns, so early counts wait. */
  ack(n) {
    this.unacked = (this.unacked || 0) + n;
    if (this.id == null) return;
    const total = this.unacked;
    if (total < 32768) return; // batch the round trips
    this.unacked = 0;
    api.ack(this.id, total).catch(() => {});
  }

  scan(text) {
    this.lastOutput = Date.now();
    this.recent = (this.recent + text.replace(ANSI, " ").replace(/\s+/g, " ")).slice(-4000);
    if (!this.state.noCredits && OUT_OF_CREDITS.test(this.recent)) this.mark({ noCredits: true });
  }

  /** Yellow when the account's plugins changed after this agent started: it still runs the old ones. */
  checkPlugins(list) {
    if (!this.stamps) return;
    const changed = list.filter((x) => this.stamps[x.id]?.stamp !== x.stamp).map((x) => {
      const was = this.stamps[x.id];
      const name = x.id.split("@")[0];
      return was ? `${name} ${was.version} → ${x.version}` : `${name} ${x.version} (new)`;
    });
    this.mark({ stale: changed.length ? `Runs older plugins than installed: ${changed.join(", ")}. Close and resume to load them.` : "" });
  }

  /** Yellow when the garden's sandbox was switched after this agent started: a running terminal keeps its setting. */
  checkNet(on) {
    if (this.net == null) return;
    this.mark({ net: this.net === on ? ""
      : on ? "Started before this garden's sandbox was turned on, so it is not sandboxed. Close and resume to sandbox it."
        : "Started in this garden's sandbox and still in it. Close and resume to run it without the sandbox." });
  }

  /** Its own git worktree (see worktrees.rs), remembered so a resume reopens it. */
  showWorktree(path) {
    if ((path || null) !== (this.opts.worktree || null)) {
      this.opts.worktree = path || null;
      this.ws.persist();
    }
    if (!path) return;
    this.where.textContent = `${this.opts.cwdLabel} ⎇ ${path.split(/[\\/]/).pop()}`;
    this.where.title = `Works in its own worktree: ${path}`;
  }

  showLocation(label) {
    const show = !!label && label !== this.opts.cwdLabel;
    this.location.hidden = !show;
    this.location.textContent = show ? `→ ${label}` : "";
    this.location.title = show ? `Working in ${label} now` : "";
  }

  mark(change) {
    const was = this.state.stale;
    Object.assign(this.state, change);
    if (this.state.stale !== was) window.dispatchEvent(new Event(STALE_CHANGED));
    const { live, stale, net, noCredits, queued } = this.state;
    const [cls, tip] = noCredits ? ["out", "Out of credits: the agent reports its usage limit"]
      : !live ? ["", "Exited"]
        : net || stale ? ["stale", [net, stale].filter(Boolean).join(" ")]
          : ["live", "Running"];
    this.status.className = `pane-status ${cls}`;
    this.status.title = queued && live ? `${tip}. ${queued} message${queued > 1 ? "s" : ""} from other agents waiting until you are done` : tip;
  }

  exited(code) {
    this.id = null;
    this.mark({ live: false });
    this.location.hidden = true;
    this.term.write(`\r\n\x1b[90m[process exited${code != null ? ` with ${code}` : ""}]\x1b[0m\r\n`);
  }

  fit() {
    if (this.el.isConnected && this.el.offsetWidth) {
      try { this.fitter.fit(); } catch { /* not laid out yet */ }
    }
  }

  toggleMax() {
    this.el.classList.toggle("max");
    this.ws.grid.classList.toggle("has-max", this.ws.panes.some((p) => p.el.classList.contains("max")));
    this.ws.fitAll();
  }

  close() {
    clearTimeout(this.checklistTimer);
    this.checklistModal?.close();
    if (this.id != null) api.kill(this.id);
    this.term.dispose();
    this.ws.remove(this);
    const { worktree, cwd } = this.opts;
    if (worktree && this.ws.gardenId) {
      api.releaseWorktree(this.ws.gardenId, cwd, worktree)
        .then((why) => why && toast(`Kept ${worktree} (${why})`))
        .catch((e) => toast(errText(e), "error"));
    }
  }
}

/**
 * One terminal that signs an account in: the agent CLI runs in the account's
 * config dir and opens the browser login itself. Gone when closed.
 */
export async function loginTerminal(profile, container) {
  const ws = new Workspace(null);
  container.replaceChildren(ws.grid); // attached first so the terminal can measure itself
  await ws.open({ login: profile.id, account: profile, title: `Sign in · ${profile.name}`, cwdLabel: "" });
  return { close: () => [...ws.panes].forEach((p) => p.close()) };
}

/**
 * Where a terminal starts: the garden's folders as a tree (root, group
 * folders, repos), with a filter. Exposes `value` (path) and `label`.
 */
function folderPicker(garden) {
  let rootNode;
  let prefix;
  // Built from the garden's repos; rebuilt from a fresh copy whenever the picker opens, so repos
  // added or finished cloning since this page was drawn show up.
  const build = (g) => {
    rootNode = { name: "garden root", path: g.root, kids: new Map(), repo: false };
    prefix = g.root.replace(/\/+$/, "") + "/";
    for (const r of g.repos.filter((r) => ["cloned", "linked", "local"].includes(r.status))) {
      // Repos outside the root (linked folders) hang off the root by name.
      const parts = r.path.startsWith(prefix) ? r.path.slice(prefix.length).split("/") : [r.name];
      let node = rootNode;
      parts.forEach((part, i) => {
        const path = r.path.startsWith(prefix) ? prefix + parts.slice(0, i + 1).join("/") : r.path;
        if (!node.kids.has(part)) node.kids.set(part, { name: part, path, kids: new Map(), repo: false });
        node = node.kids.get(part);
      });
      Object.assign(node, { repo: true, label: r.name });
    }
  };
  build(garden);
  const labelOf = (n) => (n === rootNode ? "garden root" : n.label || n.path.slice(prefix.length));
  const picker = { value: garden.root, label: "garden root" };
  const button = h("button", { class: "btn picker-btn", title: "Folder the terminal starts in" });
  const filter = h("input", { class: "picker-filter", placeholder: "filter repositories…", spellcheck: false });
  const list = h("div", { class: "picker-list" });
  const pop = h("div", { class: "picker-pop", hidden: true }, filter, list);
  const closed = new Set();
  const draw = () => {
    const q = filter.value.trim().toLowerCase();
    const matches = (n) => !q || n.name.toLowerCase().includes(q) || [...n.kids.values()].some(matches);
    const rows = [];
    const walk = (n, depth) => {
      if (!matches(n)) return;
      const kids = [...n.kids.values()].sort((a, b) => (a.repo - b.repo) || a.name.localeCompare(b.name));
      const open = q || !closed.has(n.path);
      rows.push(h("div", {
        class: `picker-row${n.path === picker.value ? " active" : ""}${n.repo ? " repo" : ""}`,
        style: `padding-left:${8 + depth * 16}px`,
        onclick: () => choose(n),
      },
      kids.length ? h("span", {
        class: "caret",
        onclick: (e) => { e.stopPropagation(); closed.has(n.path) ? closed.delete(n.path) : closed.add(n.path); draw(); },
      }, open ? "▾" : "▸") : h("span", { class: "caret" }),
      h("span", { class: "ellipsis" }, n === rootNode ? "garden root" : n.name),
      kids.length ? h("span", { class: "faint small" }, ` ${countRepos(n)}`) : null));
      if (open) kids.forEach((k) => walk(k, depth + 1));
    };
    walk(rootNode, 0);
    list.replaceChildren(...rows);
  };
  const countRepos = (n) => [...n.kids.values()].reduce((t, k) => t + (k.repo ? 1 : 0) + countRepos(k), 0);
  const choose = (n) => {
    picker.value = n.path;
    picker.label = labelOf(n);
    button.textContent = `📁 ${picker.label}`;
    hide();
  };
  const outside = (e) => { if (!picker.el.contains(e.target)) hide(); };
  const hide = () => { pop.hidden = true; document.removeEventListener("pointerdown", outside); };
  button.onclick = () => {
    if (!pop.hidden) return hide();
    pop.hidden = false;
    filter.value = "";
    draw();
    filter.focus();
    document.addEventListener("pointerdown", outside);
    api.garden(garden.id).then((g) => {
      if (pop.hidden) return;
      build(g);
      draw();
    }).catch(() => {});
  };
  filter.addEventListener("input", draw);
  filter.addEventListener("keydown", (e) => {
    if (e.key === "Escape") hide();
    if (e.key === "Enter") (list.querySelector(".picker-row.repo") || list.querySelector(".picker-row"))?.click();
  });
  button.textContent = `📁 ${picker.label}`;
  picker.el = h("div", { class: "picker" }, button, pop);
  return picker;
}

const workspaces = new Map();

/** Fired when a pane's "runs older plugins" marker turns on or off. */
export const STALE_CHANGED = "cg-stale-changed";

/** Agent terminals, in any garden, still running older plugins than their account has (the yellow dot). */
export function staleTerminals() {
  return [...workspaces.entries()].flatMap(([garden, ws]) => ws.panes
    .filter((p) => p.state.live && p.state.stale)
    .map((p) => ({ garden, title: p.opts.title, why: p.state.stale })));
}

/** Garden id -> its sandbox switch, as last changed while this window is open. */
const netSwitched = new Map();

/** Mark a garden's terminals that started under its other sandbox setting; call once per window. */
export function initNetMarker() {
  api.on("net-changed", ({ payload: { garden, on } }) => {
    netSwitched.set(garden, on);
    for (const ws of workspaces.values()) if (ws.gardenId === garden) ws.panes.forEach((p) => p.checkNet(on));
  });
}

/** Whether terminal `key` lives in this window. */
export const paneHere = (key) => [...workspaces.values()].some((w) => w.panes.some((p) => p.opts.key === key));

/**
 * Answer the prompts and screen reads a manager agent sends to a terminal that
 * lives in this window (see control.rs). Other windows stay silent.
 */
export function initControl() {
  api.on("control-request", ({ payload: r }) => {
    const pane = [...workspaces.values()].flatMap((w) => w.panes).find((p) => p.opts.key === r.key);
    if (!pane) return;
    if (pane.id == null) return api.controlReply(r.id, false, "that terminal is not running any more").catch(() => {});
    try {
      if (r.kind === "send") {
        const how = pane.inbox.push(String(r.text)); // "queued" while the agent waits on the user
        api.controlReply(r.id, true, how === "queued" ? "queued: delivered when the terminal is idle" : "sent").catch(() => {});
      } else if (r.kind === "read") {
        const text = pane.renderedLines(Number(r.lines) || 60).join("\n").replace(/\s+$/, "");
        api.controlReply(r.id, true, text.split("\n").slice(-(Number(r.lines) || 60)).join("\n")).catch(() => {});
      }
    } catch (e) {
      api.controlReply(r.id, false, errText(e)).catch(() => {});
    }
  });
}

/** Toolbar + panes for a garden. Returns the element; terminals survive re-render. */
export async function terminalArea(garden) {
  let ws = workspaces.get(garden.id);
  if (!ws) {
    workspaces.set(garden.id, (ws = new Workspace(garden.id, garden.terminals || [])));
    ws.fresh = [];
    ws.entered = api.enterGarden(garden.id)
      .then((e) => { ws.saved = e.terminals; ws.fresh = e.fresh; ws.defaults = e.defaults; ws.freshDefaults = e.fresh_defaults; })
      .catch((e) => toast(errText(e), "error"));
    // Once per app run: clear out agent worktrees nothing uses; name those kept for their work.
    ws.entered.then(() => api.sweepWorktrees(garden.id)).then((kept) => {
      if (kept.length) toast(`Agent worktrees kept (unsaved work): ${kept.map(([p, why]) => `${p} (${why})`).join("; ")}`);
    }).catch(() => {});
  }
  await ws.entered;

  const [agents, initial] = await Promise.all([api.agents(), api.profiles()]);
  let profiles = initial;
  const what = h("select", {});
  const drawWhat = () => {
    const keep = what.value;
    what.replaceChildren(
      h("option", { value: "shell" }, "Terminal (no agent)"),
      ...agents.map((a) => h("option", { value: `agent:${a.id}`, disabled: !a.found },
        `${a.label}${a.found ? "" : " (not installed)"}`)),
      ...(profiles.length
        ? [h("optgroup", { label: "Accounts" }, profiles.map((p) => {
          const a = agents.find((x) => x.id === p.agent);
          return h("option", { value: `profile:${p.id}`, disabled: a && !a.found }, `${p.icon || "●"} ${a?.label || p.agent} · ${p.name}`);
        }))]
        : []));
    // Keep the selection across a refresh unless that account is gone.
    if ([...what.options].some((o) => o.value === keep)) what.value = keep;
  };
  drawWhat();
  // The launch line for the chosen agent: `ENV=value claude --flags`. The command itself
  // is fixed (bold); variables and flags are remembered per agent.
  const agentOf = () => {
    const [kind, id] = what.value.split(":");
    return kind === "agent" ? id : kind === "profile" ? profiles.find((p) => p.id === id)?.agent : null;
  };
  const env = h("input", {
    class: "mono env", placeholder: "NAME=value",
    title: "Environment variables for the agent, e.g. MAX_THINKING_TOKENS=8000. Quote values with spaces. Resuming keeps them.",
  });
  const command = h("b", { class: "mono launch-cmd" });
  const flags = h("input", {
    class: "mono flags", placeholder: "flags, e.g. --model opus",
    title: "Startup flags for the agent, as on the command line. Resuming keeps them.",
  });
  const launch = h("span", { class: "launch-line", title: "Launch command" }, env, command, flags);
  const quick = h("span", { class: "quick-flags" });
  const drawFlags = () => {
    const agent = agentOf();
    launch.hidden = !agent;
    refreshFlagsBtn();
    command.textContent = agent || "";
    env.value = agent ? loadEnv(agent) : "";
    flags.value = agent ? loadFlags(agent) : "";
    const on = splitFlags(flags.value);
    quick.replaceChildren(...(QUICK_FLAGS[agent] || []).map(([flag, help]) => h("button", {
      class: `chip toggle${on.includes(flag) ? " on" : ""}`, title: help,
      onclick: () => {
        const now = splitFlags(flags.value);
        flags.value = (now.includes(flag) ? now.filter((f) => f !== flag) : [...now, flag]).join(" ");
        storeFlags(agent, flags.value);
        drawFlags();
      },
    }, flag.replace(/^--/, ""))));
  };
  const flagsBtn = h("button", {
    class: "btn small", title: "Documented flags and environment variables: click to add or remove",
    onclick: () => openFlagPicker(),
  }, "Flags");
  const openFlagPicker = () => {
    const agent = agentOf();
    const cat = CATALOG[agent];
    if (!cat) return;
    const search = h("input", { class: "mono", placeholder: "search flags", type: "search" });
    const list = h("div", { class: "flag-catalog" });
    const typed = new Map(); // value the user typed per entry, kept while the picker is open
    const apply = (item, kind, on, value) => {
      const input = kind === "env" ? env : flags;
      const words = splitFlags(input.value);
      const next = on ? addItem(words, item, kind, value) : removeLaunchItem(words, item, kind);
      input.value = joinWords(next);
      (kind === "env" ? storeEnv : storeFlags)(agent, input.value);
      drawFlags();
      draw();
    };
    const row = (item, kind) => {
      const words = splitFlags((kind === "env" ? env : flags).value);
      const at = findItem(words, item, kind);
      const on = at >= 0;
      const key = kind + item.name;
      let valueInput = null;
      if (item.value !== undefined) {
        const current = on ? (words[at].includes("=") ? words[at].split("=").slice(1).join("=") : words[at + 1]) : null;
        valueInput = h("input", { class: "mono flag-value", value: typed.get(key) ?? current ?? item.value, title: "Value" });
        valueInput.addEventListener("input", () => typed.set(key, valueInput.value));
        valueInput.addEventListener("change", () => { if (on) apply(item, kind, true, valueInput.value.trim()); });
      }
      return h("div", { class: "flag-row" },
        h("button", {
          class: `chip toggle${on ? " on" : ""}${item.danger ? " danger" : ""}`, title: item.doc,
          onclick: () => apply(item, kind, !on, valueInput ? valueInput.value.trim() : undefined),
        }, item.name),
        valueInput,
        h("span", { class: "faint small" }, item.doc));
    };
    const draw = () => {
      const q = search.value.trim().toLowerCase();
      const match = (i) => !q || i.name.toLowerCase().includes(q) || i.doc.toLowerCase().includes(q);
      const flagRows = cat.flags.filter(match).map((i) => row(i, "flag"));
      const envRows = cat.env.filter(match).map((i) => row(i, "env"));
      list.replaceChildren(
        ...(flagRows.length ? [h("h4", {}, "Flags"), ...flagRows] : []),
        ...(envRows.length ? [h("h4", {}, "Environment variables"), ...envRows] : []),
        ...(flagRows.length || envRows.length ? [] : [h("div", { class: "faint" }, "Nothing matches.")]));
    };
    search.addEventListener("input", draw);
    draw();
    modal(`${agent} launch options`, h("div", {},
      h("p", { class: "faint small" }, "Click a tag to add it to the launch line, click again to remove it. Anything else can be typed into the launch line itself."),
      search, list), { wide: true });
    search.focus();
  };
  const refreshFlagsBtn = () => { flagsBtn.hidden = !CATALOG[agentOf()]; };
  flags.addEventListener("change", () => { const a = agentOf(); if (a) storeFlags(a, flags.value.trim()); drawFlags(); });
  env.addEventListener("change", () => { const a = agentOf(); if (a) storeEnv(a, env.value.trim()); drawFlags(); });
  what.addEventListener("change", drawFlags);

  const where = folderPicker(garden);
  // The network security layer's log, for this garden (only while the layer is on).
  const netBtn = h("button", {
    class: "btn", hidden: true, title: "This garden is sandboxed: the connections its agents made, and how each was decided",
    onclick: () => openActivity({ garden: garden.id }),
  }, "⛨ Network");
  api.netConfig().then((c) => { netBtn.hidden = !c.sandboxed.includes(garden.id); }).catch(() => {});
  const layout = h("div", { class: "seg", title: "Rearrange all terminals" }, ["grid", "columns", "rows"].map((l) =>
    h("button", { onclick: () => ws.arrange(l) }, l)));

  const open = async () => {
    const [kind, id] = what.value.split(":");
    if (kind === "profile" && !(await api.pluginVersion(id).catch(() => true))) {
      toast("This account has no context-garden skills yet: Settings → Accounts → Install", "error");
    }
    // The agent shows as its icon, so a title is the account's name, or the agent's when there is none.
    const label = what.selectedOptions[0].textContent.replace(" (not installed)", "");
    const account = kind === "profile" ? profiles.find((p) => p.id === id) : null;
    try {
      await ws.open({
        cwd: where.value, cwdLabel: where.label,
        agent: kind === "agent" ? id : null, profile: kind === "profile" ? id : null,
        account,
        title: kind === "shell" ? "Terminal" : account ? account.name : label,
        flags: kind === "shell" ? [] : splitFlags(flags.value),
        env: kind === "shell" ? [] : splitFlags(env.value),
      });
    } catch (e) {
      toast(errText(e), "error");
    }
  };

  // Resuming: everything that was open at the last quit, or one recent pane.
  const fromRecord = (r) => ({
    key: r.key, session: r.session, resume: true, title: r.title, cwd: r.cwd, cwdLabel: r.cwd_label,
    worktree: r.worktree, preset: r.preset,
    agent: r.agent, profile: r.profile, account: r.profile ? profiles.find((p) => p.id === r.profile) : null,
    flags: r.flags || [],
    env: r.env || [],
  });
  // Accounts added or removed in Settings show up here at once, no restart.
  const refreshProfiles = async () => {
    try {
      profiles = await api.profiles();
    } catch {
      return;
    }
    drawWhat();
    drawFlags();
  };
  window.addEventListener(PROFILES_CHANGED, refreshProfiles);
  const resume = async (records) => {
    for (const r of records) {
      try {
        await ws.open(fromRecord(r));
      } catch (e) {
        toast(errText(e), "error");
      }
    }
    ws.restoreLayout();
  };
  /** Spawn defaults as new terminals: own key and session, so nothing of an earlier one is resumed. */
  const openDefaults = async (defaults) => {
    for (const d of defaults) {
      try {
        await ws.open({ ...fromRecord(d), key: null, session: null, worktree: null, resume: false, preset: d.key });
      } catch (e) {
        toast(errText(e), "error");
      }
    }
    if (defaults.length) ws.restoreLayout();
  };
  const closedDefaults = () => ws.defaults.filter((d) => !ws.panes.some((p) => p.opts.preset === d.key));
  const defaultsBtn = h("button", {
    class: "btn defaults-btn", title: "Open this garden's default terminals with new conversations",
    onclick: () => openDefaults(closedDefaults()),
  });
  const ago = (t) => {
    const m = Math.round((now() - t) / 60);
    return m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
  };
  // Closed terminals: a button that opens a list; each row reopens or forgets one.
  const recent = h("button", { class: "btn resume-pick", title: "Terminals you closed in this garden", onclick: () => showRecent() });
  function showRecent() {
    const list = h("div", { class: "recent-list" });
    const m = modal("Closed terminals", h("div", {},
      h("p", { class: "muted small" },
        "Terminals you closed in this garden. Resume opens one again in the same folder and account; ",
        "a Claude conversation continues where it stopped (Codex continues its latest one). ",
        "Forgetting only removes it from this list."),
      list), { wide: true });
    let previews = {};
    const draw = () => {
      const closed = ws.saved.filter((r) => !r.open);
      if (!closed.length) return m.close();
      list.replaceChildren(...closed.map((r) => {
        const account = r.profile ? profiles.find((p) => p.id === r.profile) : null;
        return h("div", { class: "recent-row" },
          agentIcon(r.agent || account?.agent),
          account ? badge(account) : null,
          h("div", { class: "grow recent-what" },
            h("div", {}, h("b", {}, r.title), h("span", { class: "faint small" }, ` · ${r.cwd_label || "garden root"} · ${ago(r.used_at)}`)),
            h("div", { class: "faint small ellipsis" }, previews[r.key] ? `“${previews[r.key]}”` : r.session ? "no messages yet" : "")),
          h("button", { class: "btn primary", onclick: () => { m.close(); resume([r]); } }, "Resume"),
          h("button", { class: "icon", title: "Forget this one", onclick: () => { ws.forget(r.key); draw(); } }, "×"));
      }),
      h("div", { class: "row end" },
        h("button", { class: "btn ghost", onclick: () => { ws.forgetClosed(); m.close(); } }, "Forget all")));
    };
    draw();
    api.terminalPreviews(ws.gardenId).then((p) => { previews = p; if (list.isConnected) draw(); }).catch(() => {});
  }
  const banner = h("div", { class: "resume-bar" });
  const drawResume = () => {
    const missing = closedDefaults().length;
    defaultsBtn.hidden = !missing;
    defaultsBtn.textContent = `★ Open defaults (${missing})`;
    const closed = ws.saved.filter((r) => !r.open);
    recent.hidden = !closed.length;
    recent.textContent = `↺ Recent (${closed.length})`;
    const last = ws.saved.filter((r) => r.open);
    banner.hidden = !last.length;
    banner.replaceChildren(
      h("span", {}, `${last.length} ${last.length === 1 ? "terminal" : "terminals"} open last time: `,
        h("span", { class: "faint" }, last.map((r) => r.title).join(", "))),
      h("span", { class: "grow" }),
      h("button", { class: "btn primary", onclick: () => resume(last) }, "Resume all"),
      h("button", { class: "icon", title: "Not now (they stay under Recent)", onclick: () => ws.dismiss() }, "×"));
  };
  ws.onChange = drawResume;
  drawResume();
  drawFlags();

  const empty = h("div", { class: "empty faint" },
    "Open an agent or a plain terminal. Plain terminals are for your own git work: pull, branch, push, review.");
  const syncEmpty = () => (empty.hidden = ws.panes.length > 0);
  const observer = new MutationObserver(syncEmpty);
  observer.observe(ws.grid, { childList: true });
  syncEmpty();

  const el = h("div", { class: "workspace" },
    h("div", { class: "toolbar" },
      recent,
      defaultsBtn,
      what, launch, flagsBtn, quick, h("span", { class: "faint small" }, "in"), where.el,
      h("button", { class: "btn primary", onclick: open }, "Open"),
      h("span", { class: "grow" }),
      h("button", {
        class: "btn", title: "Link agent terminals: one manages others, prompts them and reads their output",
        onclick: () => openOrchestrate(ws, garden),
      }, "⛓ Orchestrate"),
      netBtn,
      layout),
    banner,
    empty,
    ws.grid);
  ws.fitAll();
  return {
    el,
    /** Call once `el` is in the page (terminals measure themselves): spawns the defaults due now. */
    start: () => {
      const due = ws.fresh;
      ws.fresh = [];
      return openDefaults(due);
    },
    dispose: () => {
      observer.disconnect();
      window.removeEventListener(PROFILES_CHANGED, refreshProfiles);
      ws.onChange = () => {};
    },
  };
}
