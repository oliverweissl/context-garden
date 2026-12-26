import { invoke as tauriInvoke, Channel } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";

// `npm run dev` in a plain browser: fake backend for UI work (dropped from builds).
const inTauri = "__TAURI_INTERNALS__" in window;
const mock = !inTauri && import.meta.env.DEV ? await import("./mock.js") : null;
const invoke = mock ? mock.mockInvoke : tauriInvoke;
const listen = mock ? mock.mockListen : tauriListen;

/** Tell open views (the terminal launcher) the account list changed, so they refresh without a restart. */
export const PROFILES_CHANGED = "cg-profiles-changed";
const profilesChanged = (result) => {
  window.dispatchEvent(new Event(PROFILES_CHANGED));
  return result;
};

export const api = {
  defaultRoot: () => invoke("default_root"),
  gardens: () => invoke("list_gardens"),
  garden: (id) => invoke("get_garden", { id }),
  plan: (args) => invoke("plan_garden", { garden: null, ...args }),
  create: (args) => invoke("create_garden", args),
  addToGarden: (id, plan) => invoke("add_to_garden", {
    id, repoInputs: plan.repo_inputs, groupInputs: plan.group_inputs, repos: plan.repos,
  }),
  retry: (id, paths = []) => invoke("retry_repos", { id, paths }),
  forget: (id) => invoke("forget_garden", { id }),
  forgetMissing: (id) => invoke("forget_missing_repos", { id }),
  /** List the garden's groups again: a plan of new repos plus `gone`, repos that left their group. */
  resyncGroups: (id) => invoke("resync_groups", { id }),
  /** Drop repos from the garden by path; files on disk stay. */
  forgetRepos: (id, paths) => invoke("forget_repos", { id, paths }),
  rename: (id, name) => invoke("rename_garden", { id, name }),
  recommend: (id) => invoke("recommend_skills", { id }),
  applySkills: (id, modes) => invoke("apply_skills", { id, modes }),
  inspectPlugins: (source) => invoke("inspect_plugin_source", { source }),
  addPlugins: (id, info, plugins) => invoke("add_garden_plugins", {
    id, source: info.source, marketplace: info.marketplace, plugins,
  }),
  removePlugin: (id, plugin) => invoke("remove_garden_plugin", { id, plugin }),
  stats: (id) => invoke("garden_stats", { id }),
  agents: () => invoke("list_agents"),
  profiles: () => invoke("list_profiles"),
  addProfile: (name, agent, dir, icon, color) =>
    invoke("add_profile", { name, agent, dir: dir || null, icon, color }).then(profilesChanged),
  /** Installed context-garden version in an account, or null. */
  pluginVersion: (id) => invoke("profile_plugin_version", { id }),
  /** True when main has newer skills than the account installed (Claude accounts). */
  pluginOutdated: (id) => invoke("profile_plugin_outdated", { id }),
  updatePlugin: (id) => invoke("update_profile_plugin", { id }),
  /** At startup: { version, tag, behind: [profile] } when accounts lack this app's release of the skills (first window only), else null. */
  releaseSkills: () => invoke("release_skills"),
  /** Install this app's release of context-garden into an account, its marketplace pinned to the release tag. */
  pinPlugin: (id) => invoke("pin_profile_plugin", { id }).then(profilesChanged),
  /** Plugins of an account, or of an agent's default login: [{ id, version, latest, stamp }]. */
  accountPlugins: (agent, profile) => invoke("account_plugins", { agent: agent || null, profile: profile || null }),
  updateAccountPlugin: (agent, profile, plugin) =>
    invoke("update_account_plugin", { agent: agent || null, profile: profile || null, plugin }),
  /** { version, url } of a newer app release, or null. */
  appUpdate: () => invoke("app_update"),
  /** True when this build holds an updater key and can install updates itself. */
  canSelfUpdate: () => invoke("app_can_self_update"),
  /** Download the newest signed release, install it and restart (does not return on success). */
  installUpdate: () => invoke("app_install_update"),
  openRepoPage: (url) => invoke("open_repo_page", { url }),
  installPlugin: (id) => invoke("install_profile_plugin", { id }),
  removeProfile: (id) => invoke("remove_profile", { id }).then(profilesChanged),
  /** Another app window, on the page `hash` (default: home). */
  newWindow: (hash = "") => (mock ? Promise.resolve(window.open(`${location.pathname}${hash}`, "_blank")) : invoke("new_window", { hash })),
  copy: (text) => (mock ? navigator.clipboard.writeText(text) : invoke("clipboard_write", { text })),
  pasteText: () => (mock ? navigator.clipboard.readText() : invoke("clipboard_read")),
  pickFolder: (defaultPath) => open({ directory: true, defaultPath }),
  on: listen,

  /** Start a terminal; onOutput gets Uint8Array chunks, onExit the exit code. */
  /** Resolves to { id, worktree, net }: the agent worktree it runs in, or null; whether an agent started in its garden's sandbox (null: a shell). */
  spawn: ({ garden, key, title, cwd, worktree, agent, profile, session, resume, flags, env, cols, rows }, onOutput, onExit) =>
    pty("terminal_spawn", {
      garden, key: key || null, title: title || null, cwd, worktree: worktree || null, agent: agent || null, profile: profile || null, session: session || null, resume: !!resume,
      flags: flags || [], env: env || [], cols, rows,
    }, onOutput, onExit),
  /** First prompt of each saved Claude terminal, by key. */
  terminalPreviews: (id) => invoke("terminal_previews", { id }).then((m) => m || {}),
  saveTerminals: (id, terminals) => invoke("save_terminals", { id, terminals }),
  /** First opening of a garden in this window: { terminals, fresh }, `fresh` being the defaults to spawn now. */
  enterGarden: (id) => invoke("enter_garden", { id }),
  /** Garden setting: spawn the defaults with new conversations when the garden opens. */
  setFreshDefaults: (id, on) => invoke("set_fresh_defaults", { id, on }),
  /** Both resolve to the garden's defaults. */
  saveDefault: (id, terminal) => invoke("save_default", { id, terminal }),
  removeDefault: (id, key) => invoke("remove_default", { id, key }),
  /** Where each agent pane works now, by pane key (repo name or folder). */
  terminalLocations: (id, panes) => invoke("terminal_locations", { id, panes }).then((m) => m || {}),
  /** Terminal running an account's sign-in. */
  login: ({ profile, cols, rows }, onOutput, onExit) =>
    pty("profile_login", { id: profile, cols, rows }, onOutput, onExit),
  write: (id, data) => invoke("terminal_write", { id, data }),
  /** Tell the backend `bytes` of output are rendered, so it sends more (flow control). */
  ack: (id, bytes) => invoke("terminal_ack", { id, bytes }),
  resize: (id, cols, rows) => invoke("terminal_resize", { id, cols, rows }),
  kill: (id) => invoke("terminal_kill", { id }),
  /** Remove a closed agent's worktree unless it holds work: resolves to why it was kept, or null. */
  releaseWorktree: (garden, cwd, worktree) => invoke("worktree_release", { garden, cwd, worktree }),
  /** Remove unused, clean agent worktrees of a garden: [[path, why kept], …] for the rest. */
  sweepWorktrees: (garden) => invoke("worktree_sweep", { garden }),
  /** Manager -> worker links among a garden's agent terminals: [{ manager, worker }] by terminal key. */
  links: (id) => invoke("get_links", { id }),
  setLinks: (id, links) => invoke("set_links", { id, links }),
  /** Answer a `control-request` event (a manager's prompt or screen read of a terminal here). */
  controlReply: (id, ok, text) => invoke("control_reply", { id, ok, text }),
  /** Network rules (#81): { sandboxed: [gardenId], lists: [{ id, name, kind, entries, builtin }], gardens: { id: [listId] } }. */
  netConfig: () => invoke("net_config"),
  /** Turn the sandbox on or off for a garden (off unless turned on). */
  netSetGardenSandbox: (garden, on) => invoke("net_set_garden_sandbox", { garden, on }),
  /** A garden's additions to the sandbox's file view: { writable, hidden, visible }, paths per line. */
  netSetGardenFiles: (garden, rules) => invoke("net_set_garden_files", { garden, rules }),
  /** The built-in file view: [writable, hidden]. */
  netFileDefaults: () => invoke("net_file_defaults"),
  /** How the layer is enforced here: { mode: namespace | landlock | none | unenforced, namespace_error, landlock_error, fallback_agreed }. */
  netMode: () => invoke("net_mode"),
  netAgreeFallback: (agree) => invoke("net_agree_fallback", { agree }),
  netSaveList: (list) => invoke("net_save_list", { list }),
  netDeleteList: (id) => invoke("net_delete_list", { id }),
  netResetBuiltin: () => invoke("net_reset_builtin"),
  netAddEntry: (id, entry) => invoke("net_add_entry", { id, entry }),
  /** Answer a `net-prompt`: choice accept_once | accept_add | decline_once | decline_add (+ list id and entry for _add). */
  netAnswer: (id, choice, list, entry) => invoke("net_prompt_answer", { id, choice, list: list || null, entry: entry || null }),
  netSetGardenLists: (garden, ids) => invoke("net_set_garden_lists", { garden, ids }),
  /** { decision: "allow" | "deny", list } or { decision: "ask" } for one host or IP in a garden. */
  netCheck: (garden, host) => invoke("net_check", { garden, host }),
  /** Connections agent terminals made through the proxy in this app run, oldest first (live: `net-activity` events). */
  netActivity: () => invoke("net_activity"),
  settings: () => invoke("get_settings"),
  saveSettings: (settings) => invoke("set_settings", { settings }),
};

function pty(cmd, args, onOutput, onExit) {
  const channel = mock ? {} : new Channel();
  channel.onmessage = (msg) => {
    if (msg.event === "output") {
      const bin = atob(msg.data);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      onOutput(bytes);
    } else {
      onExit(msg.data);
    }
  };
  return invoke(cmd, { ...args, onEvent: channel });
}
