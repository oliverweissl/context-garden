// Dev only: lets `npm run dev` render in a plain browser (no Tauri) with fake
// data, for UI work. Never bundled into the app (see api.js).
const gardens = [
  {
    id: "payments-platform", name: "payments-platform", root: "/Users/me/gardens/payments-platform",
    layout: "nested", protocol: "ssh", repo_inputs: [], group_inputs: ["https://gitlab.com/acme/payments"],
    repos: ["ledger", "gateway", "fraud", "notifications", "api-schema", "web"].map((name, i) => ({
      name, path: `/Users/me/gardens/payments-platform/payments/${name}`, group: "acme/payments",
      status: i === 2 ? "failed" : "cloned", error: i === 2 ? "git@gitlab.com: Permission denied (publickey)." : null,
    })),
    skills: { greenhouse: "on", seedbank: "on", pruner: "on", compost: "on", mycelium: "manual", weeder: "manual" },
    created_at: 0,
    terminals: [
      { key: "a", title: "Claude Code", cwd: "/Users/me/gardens/payments-platform", cwd_label: "garden root", agent: "claude", session: "0f8e2c1a-1b2c-4d5e-8f90-123456789abc", open: true, used_at: 0 },
      { key: "b", title: "Terminal", cwd: "/Users/me/gardens/payments-platform/payments/ledger", cwd_label: "ledger", open: true, used_at: 0 },
      { key: "c", title: "Codex · work", cwd: "/Users/me/gardens/payments-platform", cwd_label: "garden root", agent: null, profile: "claude-work", open: false, used_at: Math.floor(Date.now() / 1000) - 7200 },
    ],
  },
  {
    id: "solo-tool", name: "solo-tool", root: "/Users/me/gardens/solo-tool", layout: "flat", protocol: "ssh",
    repo_inputs: ["~/code/tool"], group_inputs: [],
    repos: [{ name: "tool", path: "/Users/me/code/tool", status: "local" }], skills: {}, created_at: 0,
    fresh_defaults: true,
    defaults: [{ key: "d1", title: "Reviewer", cwd: "/Users/me/gardens/solo-tool", cwd_label: "garden root", agent: "claude", flags: ["--model", "opus"] }],
    terminals: [
      { key: "old", title: "Reviewer", cwd: "/Users/me/gardens/solo-tool", cwd_label: "garden root", agent: "claude", session: "1f8e2c1a-1b2c-4d5e-8f90-123456789abc", preset: "d1", open: true, used_at: 0 },
    ],
  },
];

const presets = [
  { name: "solo", description: "One repository", on: ["seedbank", "pruner", "compost"] },
  { name: "platform", description: "Several repos that call each other", on: ["greenhouse", "seedbank", "pruner", "compost"] },
];

const MOCK_AGENT = [
  "⏺ The webhook handler is in place. Before I wire it up, please do these steps yourself:",
  "",
  "  1. Create a signing secret in the payment provider's dashboard",
  "  2. Add it to .env as WEBHOOK_SECRET",
  "  3. Run the migration: npm run db:migrate",
  "  4. Restart the dev server",
  "",
  "  Tell me when you're done.",
  "",
  "> ",
].join("\r\n");

const handlers = {
  terminal_previews: () => ({}),
  enter_garden: ({ id }) => {
    const g = gardens.find((x) => x.id === id);
    const fresh = g.fresh_defaults ? g.defaults || [] : [];
    const terminals = (g.terminals || []).map((t) => (fresh.some((d) => d.key === t.preset) ? { ...t, open: false } : t));
    return { terminals, fresh, defaults: g.defaults || [], fresh_defaults: !!g.fresh_defaults };
  },
  set_fresh_defaults: ({ id, on }) => { gardens.find((g) => g.id === id).fresh_defaults = on; },
  save_default: ({ id, terminal }) => {
    const g = gardens.find((x) => x.id === id);
    return (g.defaults = [...(g.defaults || []), { ...terminal, session: null, worktree: null, preset: null }]);
  },
  remove_default: ({ id, key }) => {
    const g = gardens.find((x) => x.id === id);
    return (g.defaults = g.defaults.filter((d) => d.key !== key));
  },
  default_root: () => "/Users/me/gardens",
  list_gardens: () => gardens,
  get_garden: ({ id }) => gardens.find((g) => g.id === id),
  create_garden: ({ name, root, layout, protocol }) => {
    const g = { id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), name, root, layout, protocol, repo_inputs: [], group_inputs: [], repos: [], skills: {}, created_at: 0, terminals: [] };
    gardens.push(g);
    return g;
  },
  plan_garden: () => ({
    repos: [
      ...gardens[0].repos.map((r) => ({ ...r, status: "pending", error: null })),
      { name: "tool", path: "/Users/me/gardens/x/tool", source: "/Users/me/code/tool", status: "pending" },
    ],
    groups: [{ input: "https://gitlab.com/acme/payments", provider: "gitlab", repos: 6 }],
    warnings: ["https://github.com/acme-old: gh: Not Found (HTTP 404)"], repo_inputs: [], group_inputs: ["x"],
  }),
  // Fails again right away, reporting before the reply like a quick real failure.
  retry_repos: ({ id }) => {
    const g = gardens.find((x) => x.id === id);
    g.repos.forEach((repo, index) => repo.status === "failed" && emit("garden-progress", { garden: id, index, repo }));
    emit("garden-ready", id);
    return g;
  },
  rename_garden: ({ id, name }) => {
    if (!name.trim()) throw "name cannot be empty";
    gardens.find((g) => g.id === id).name = name.trim();
    return null;
  },
  forget_missing_repos: ({ id }) => gardens.find((g) => g.id === id),
  resync_groups: ({ id }) => {
    const g = gardens.find((x) => x.id === id);
    return {
      repos: [{ name: "payouts", path: `${g.root}/payments/payouts`, group: "acme/payments", status: "pending" }],
      groups: [{ input: "https://gitlab.com/acme/payments", provider: "gitlab", repos: 6 }],
      warnings: [], repo_inputs: [], group_inputs: g.group_inputs,
      gone: g.repos.filter((r) => r.name === "fraud"),
    };
  },
  forget_repos: ({ id, paths }) => {
    const g = gardens.find((x) => x.id === id);
    g.repos = g.repos.filter((r) => !paths.includes(r.path));
    return g;
  },
  add_to_garden: ({ id }) => gardens.find((g) => g.id === id),
  recommend_skills: () => ({ preset: "platform", reason: "6 repositories: greenhouse shares what each repo provides.", modes: gardens[0].skills, presets }),
  apply_skills: () => [],
  garden_stats: ({ id }) => {
    const g = gardens.find((x) => x.id === id);
    return {
      repos: g.repos.map((r, i) => ({
        ...r, branch: "main", changed: i % 3 ? 0 : 2, agent_tokens: 400 + i * 90, seedbank_facts: i,
        files: 120 + i * 40, lines: [42000, 18000, 0, 7600, 2300, 31000][i] ?? 900,
      })),
      files: 1200, lines: 100900,
      languages: { ts: 41000, py: 22000, rs: 15000, md: 8000, json: 6000, yaml: 3000, sql: 2400, sh: 1200, other: 2300 },
      groups: g.group_inputs.length, namespaces: 1, dirty: 2, missing: 0, agent_tokens: 3800, seedbank_facts: 15, greenhouse_cards: 6,
      accounts: [
        { name: "Work", agent: "claude", icon: "◆", color: "#5bb0ff", sessions: 29, input: 90000, output: 260000, cache_read: 6100000, cache_write: 420000 },
        { name: "Personal", agent: "claude", icon: "✿", color: "#ff7a8f", sessions: 8, input: 20000, output: 80000, cache_read: 2300000, cache_write: 160000 },
        { name: "Codex (default)", agent: "codex", icon: "", color: "", sessions: 4, input: 10000, output: 40000, cache_read: 800000, cache_write: 0 },
      ],
      days: 30,
    };
  },
  list_agents: () => [
    { id: "claude", label: "Claude Code", found: true, profiles: true },
    { id: "codex", label: "Codex", found: true, profiles: true },
    { id: "gemini", label: "Gemini CLI", found: false, profiles: false },
  ],
  list_profiles: () => [{ id: "claude-work", name: "work", agent: "claude", dir: "~/.claude-work", icon: "★", color: "#f0b43c" }],
  profile_plugin_version: () => "0.3.1",
  profile_plugin_outdated: () => true,
  account_plugins: () => [
    { id: "context-garden@context-garden", version: "0.4.2", latest: null, stamp: "a" },
    { id: "ase@ase", version: "1.0.0", latest: "1.1.0", stamp: "b" },
  ],
  update_account_plugin: () => null,
  terminal_locations: ({ panes }) => Object.fromEntries(panes.map((p) => [p.key, "ledger"])),
  terminal_spawn: ({ onEvent, ...args }) => {
    const { agent, profile, garden } = args;
    spawned.push(args);
    // Agents print steps for the user, so the checklist chip shows up (checklist.js).
    const text = agent || profile ? MOCK_AGENT : "mock terminal $ ";
    const b64 = btoa(String.fromCharCode(...new TextEncoder().encode(text)));
    setTimeout(() => onEvent.onmessage({ event: "output", data: b64 }), 50);
    return { id: 1, worktree: null, net: agent || profile ? mockNet.sandboxed.includes(garden) : null };
  },
  worktree_release: () => null,
  worktree_sweep: () => [],
  get_links: () => mockLinks,
  set_links: ({ links }) => (mockLinks = links),
  control_reply: () => null,
  get_settings: () => ({ worktrees: true }),
  // Network rules (#81): just enough to click through the Network tabs in a browser.
  net_config: () => mockNet,
  net_set_garden_sandbox: ({ garden, on }) => ((mockNet = { ...mockNet, sandboxed: [...mockNet.sandboxed.filter((g) => g !== garden), ...(on ? [garden] : [])] }), emit("net-changed", { garden, on }), mockNet),
  net_set_garden_files: ({ garden, rules }) => {
    const bad = [...rules.writable, ...rules.hidden, ...rules.visible].find((p) => !p.startsWith("/") && !p.startsWith("~/"));
    if (bad) return Promise.reject(`${bad}: give a full path (or one starting with ~/)`);
    mockNet = { ...mockNet, files: { ...mockNet.files, [garden]: rules } };
    return mockNet;
  },
  net_file_defaults: () => [["~/.cache", "~/.npm", "/tmp"], ["~/.ssh", "~/.aws", "$XDG_RUNTIME_DIR"]],
  net_mode: () => ({ mode: "landlock", namespace_error: "user namespace: Operation not permitted", landlock_error: null, fallback_agreed: !!mockNet.fallback_agreed, file_changed: false }),
  net_activity: () => mockActivity,
  net_add_entry: ({ id, entry }) => {
    mockNet = { ...mockNet, lists: mockNet.lists.map((l) => (l.id === id && !l.entries.includes(entry) ? { ...l, entries: [...l.entries, entry] } : l)) };
    return mockNet;
  },
  net_agree_fallback: ({ agree }) => ((mockNet = { ...mockNet, fallback_agreed: agree }), mockNet),
  net_save_list: ({ list }) => {
    const id = list.id || `list-${mockNet.lists.length}`;
    const entries = list.entries.map((e) => e.trim().toLowerCase()).filter(Boolean);
    mockNet = { ...mockNet, lists: [...mockNet.lists.filter((l) => l.id !== id), { ...list, id, entries }] };
    return mockNet;
  },
  net_delete_list: ({ id }) => ((mockNet = { ...mockNet, lists: mockNet.lists.filter((l) => l.id !== id) }), mockNet),
  net_reset_builtin: () => mockNet,
  net_set_garden_lists: ({ garden, ids }) => ((mockNet = { ...mockNet, gardens: { ...mockNet.gardens, [garden]: ids } }), mockNet),
  net_check: () => ({ decision: "ask" }),
  net_prompt_answer: ({ id, choice }) => (setTimeout(() => emit("net-prompt-done", { id, allowed: choice.startsWith("accept") }), 0), mockNet),
  set_settings: () => null,
};

const listeners = new Map();
const emit = (name, payload) => (listeners.get(name) || []).forEach((cb) => cb({ payload }));
// Lets the UI suite fire backend events (e.g. the network prompt).
if (typeof window !== "undefined") window.cgMockEmit = emit;

export async function mockListen(name, cb) {
  listeners.set(name, [...(listeners.get(name) || []), cb]);
  return () => listeners.set(name, listeners.get(name).filter((x) => x !== cb));
}

let mockLinks = [];
/** Every terminal_spawn, for the UI suite. */
const spawned = [];
if (typeof window !== "undefined") window.cgMockSpawned = spawned;
const t0 = Math.floor(Date.now() / 1000) - 120;
const act = (id, host, decision, list, extra = {}) => ({
  id, at: t0 + id * 10, garden: "payments-platform", key: "a", terminal: "Claude Code", host, port: 443, ips: ["203.0.113.7"],
  via: "connect", url: null, decision, list, error: null, sent: decision === "allowed" || decision === "accepted" ? 4200 : 0,
  received: decision === "allowed" || decision === "accepted" ? 91000 : 0, ended: t0 + id * 10 + 3, ...extra,
});
const mockActivity = [
  act(1, "api.anthropic.com", "allowed", "Agent endpoints"),
  act(2, "registry.npmjs.org", "accepted", null),
  act(3, "paste.example", "declined", null),
  act(4, "evil.example", "denied", "Blocked"),
  act(5, "example.org", "accepted", null, { port: 80, via: "http", url: "GET http://example.org/index.html" }),
];
let mockNet = { sandboxed: [], gardens: {}, files: {}, lists: [{ id: "agent-endpoints", name: "Agent endpoints", kind: "allow", builtin: true, entries: ["api.anthropic.com", "chatgpt.com"] }] };

export function mockInvoke(cmd, args) {
  const fn = handlers[cmd];
  return fn ? Promise.resolve(fn(args || {})) : Promise.resolve(null);
}
