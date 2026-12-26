//! ContextGarden desktop app: Tauri commands the web UI calls.

mod accounts;
mod control;
pub mod fileview;
mod netproxy;
mod netrules;
mod plugins;
mod pty;
mod relocate;
#[cfg(target_os = "linux")]
pub mod sandbox;
#[cfg(any(target_os = "macos", test))]
mod seatbelt;
mod skills;
mod sources;
mod stats;
mod store;
mod updates;
mod util;
mod worktrees;

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, RunEvent, State};

use pty::{Launch, PtyEvent, Ptys};
use skills::PLUGIN;
use control::Control;
use store::{Garden, GardenPlugin, Link, Profile, Repo, SavedTerminal, Settings, Store};
use util::{expand_tilde, home_dir, now_secs, run_env, slugify, which};

/// (id, label, binary, env var that selects its config dir / account).
const AGENTS: [(&str, &str, &str, Option<&str>); 3] = [
    ("claude", "Claude Code", "claude", Some("CLAUDE_CONFIG_DIR")),
    ("codex", "Codex", "codex", Some("CODEX_HOME")),
    ("gemini", "Gemini CLI", "gemini", None),
];

#[derive(Serialize)]
struct AgentInfo {
    id: &'static str,
    label: &'static str,
    found: bool,
    profiles: bool,
}

#[derive(Clone, Serialize)]
struct Progress {
    garden: String,
    index: usize,
    repo: Repo,
}

#[tauri::command]
fn default_root() -> String {
    home_dir().join("gardens").to_string_lossy().into()
}

#[tauri::command]
fn list_gardens(store: State<Store>) -> Result<Vec<Garden>, String> {
    store.gardens()
}

#[tauri::command]
fn get_garden(store: State<Store>, id: String) -> Result<Garden, String> {
    relocate_moved(&store, &id)?;
    store.garden(&id)
}

/// Repos renamed or moved on disk since the garden last looked: follow them instead
/// of reporting them deleted. Writes the garden only when something moved.
fn relocate_moved(store: &Store, id: &str) -> Result<(), String> {
    let mut g = store.garden(id)?;
    if relocate::relocate(&mut g) == 0 {
        return Ok(());
    }
    // Again under the store's lock, so a concurrent edit is never overwritten.
    store.update_garden(id, |cur| {
        relocate::relocate(cur);
        Ok(())
    })
}

/// Plan a new garden, or (with `garden`) more repos for an existing one, which
/// then decides root, layout and protocol.
#[tauri::command]
async fn plan_garden(
    store: State<'_, Store>,
    garden: Option<String>,
    root: String,
    flat: bool,
    protocol: String,
    inputs: Vec<String>,
) -> Result<sources::Plan, String> {
    match garden {
        Some(id) => {
            let g = store.garden(&id)?;
            sources::plan(&g.root, g.layout == "flat", &g.protocol, &inputs, &g.repos)
        }
        None => sources::plan(&root, flat, &protocol, &inputs, &[]),
    }
}

/// Gardens with a clone run in progress; a second run would clone twice.
#[derive(Default)]
struct Cloning(Mutex<HashSet<String>>);

/// Change a garden with `prepare`, then clone/link its pending repos in the
/// background, reporting each over `garden-progress` and the end as `garden-ready`.
fn clone_in_background(
    app: &AppHandle,
    id: &str,
    prepare: impl FnOnce(&mut Garden) -> Result<(), String>,
) -> Result<Garden, String> {
    let cloning = app.state::<Cloning>();
    let mut busy = cloning.0.lock().unwrap();
    if busy.contains(id) {
        return Err("still cloning this garden; try again when it is done".into());
    }
    let garden = app.state::<Store>().update_garden(id, |g| {
        prepare(g)?;
        Ok(g.clone())
    })?;
    busy.insert(id.to_string());
    drop(busy);

    let app = app.clone();
    let id = garden.id.clone();
    let repos = garden.repos.clone();
    std::thread::spawn(move || {
        let report_app = app.clone();
        let report_id = id.clone();
        sources::clone_all(repos, move |index, repo| {
            let store = report_app.state::<Store>();
            let _ = store.update_garden(&report_id, |g| {
                if let Some(slot) = g.repos.get_mut(index) {
                    *slot = repo.clone();
                }
                Ok(())
            });
            let _ = report_app.emit(
                "garden-progress",
                Progress { garden: report_id.clone(), index, repo: repo.clone() },
            );
        });
        // Repos that came in after the skills were chosen (added, retried) need
        // the same settings, or the skills read "off" in them.
        if let Ok(g) = app.state::<Store>().garden(&id) {
            if !g.skills.is_empty() {
                for e in skills::apply(&g, &g.skills) {
                    eprintln!("skills: {e}");
                }
            }
        }
        app.state::<Cloning>().0.lock().unwrap().remove(&id);
        let _ = app.emit("garden-ready", id);
    });
    Ok(garden)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn create_garden(
    app: AppHandle,
    store: State<Store>,
    name: String,
    root: String,
    layout: String,
    protocol: String,
    repo_inputs: Vec<String>,
    group_inputs: Vec<String>,
    repos: Vec<Repo>,
) -> Result<Garden, String> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("give the garden a name".into());
    }
    let root_path = expand_tilde(&root);
    std::fs::create_dir_all(&root_path).map_err(|e| format!("{}: {e}", root_path.display()))?;
    let garden = store.update_gardens(|all| {
        let base = slugify(&name);
        let mut id = base.clone();
        let mut n = 1;
        while all.iter().any(|g| g.id == id) {
            n += 1;
            id = format!("{base}-{n}");
        }
        let g = Garden {
            id,
            name,
            root: root_path.to_string_lossy().into(),
            layout,
            protocol,
            repo_inputs,
            group_inputs,
            repos,
            skills: BTreeMap::new(),
            created_at: now_secs(),
            terminals: Vec::new(),
            plugins: Vec::new(),
            links: Vec::new(),
            defaults: Vec::new(),
            fresh_defaults: false,
        };
        all.push(g.clone());
        Ok(g)
    })?;
    clone_in_background(&app, &garden.id, |_| Ok(()))
}

/// Add repos (planned with `plan_garden` for this garden) and clone them.
#[tauri::command]
fn add_to_garden(
    app: AppHandle,
    id: String,
    repo_inputs: Vec<String>,
    group_inputs: Vec<String>,
    repos: Vec<Repo>,
) -> Result<Garden, String> {
    clone_in_background(&app, &id, |g| {
        for r in repos {
            if !g.repos.iter().any(|x| x.path == r.path) {
                g.repos.push(r);
            }
        }
        for (have, new) in [(&mut g.repo_inputs, repo_inputs), (&mut g.group_inputs, group_inputs)] {
            for i in new {
                if !have.contains(&i) {
                    have.push(i);
                }
            }
        }
        Ok(())
    })
}

/// Try failed repos again: those at `paths`, or every failed one when empty.
#[tauri::command]
fn retry_repos(app: AppHandle, id: String, paths: Vec<String>) -> Result<Garden, String> {
    clone_in_background(&app, &id, |g| {
        for r in g.repos.iter_mut().filter(|r| r.status == "failed") {
            if paths.is_empty() || paths.contains(&r.path) {
                r.status = "pending".into();
                r.error = None;
            }
        }
        Ok(())
    })
}

/// List the groups the garden was built from again: repos new in them (add
/// them with `add_to_garden`) and repos that left them (`gone`).
#[tauri::command]
async fn resync_groups(store: State<'_, Store>, id: String) -> Result<sources::Resync, String> {
    let g = store.garden(&id)?;
    sources::resync(&g.root, g.layout == "flat", &g.protocol, &g.group_inputs, &g.repos)
}

/// Drop the repos at `paths` from the garden. Files on disk are never touched.
#[tauri::command]
fn forget_repos(app: AppHandle, id: String, paths: Vec<String>) -> Result<Garden, String> {
    // Clone progress is reported by index into the repo list; keep it stable.
    let cloning = app.state::<Cloning>();
    let busy = cloning.0.lock().unwrap();
    if busy.contains(&id) {
        return Err("still cloning this garden; try again when it is done".into());
    }
    app.state::<Store>().update_garden(&id, |g| {
        g.repos.retain(|r| !paths.contains(&r.path));
        Ok(g.clone())
    })
}

/// Drop repos whose folder was deleted from disk. Repos still being fetched
/// (or that failed) are kept: they were never on disk.
#[tauri::command]
fn forget_missing_repos(store: State<Store>, id: String) -> Result<Garden, String> {
    store.update_garden(&id, |g| {
        g.repos.retain(|r| !r.ready() || r.on_disk());
        Ok(g.clone())
    })
}

/// Forget a garden. Files on disk are never touched.
#[tauri::command]
fn forget_garden(store: State<Store>, id: String) -> Result<(), String> {
    store.update_gardens(|all| {
        all.retain(|g| g.id != id);
        Ok(())
    })
}

#[tauri::command]
fn rename_garden(store: State<Store>, id: String, name: String) -> Result<(), String> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("name cannot be empty".into());
    }
    store.update_garden(&id, |g| {
        g.name = name;
        Ok(())
    })
}

#[tauri::command]
fn recommend_skills(store: State<Store>, id: String) -> Result<skills::Recommendation, String> {
    Ok(skills::recommend(&store.garden(&id)?))
}

#[tauri::command]
fn apply_skills(
    store: State<Store>,
    id: String,
    modes: BTreeMap<String, String>,
) -> Result<Vec<String>, String> {
    let garden = store.garden(&id)?;
    let errors = skills::apply(&garden, &modes);
    store.update_garden(&id, |g| {
        g.skills = modes;
        Ok(())
    })?;
    Ok(errors)
}

#[tauri::command]
async fn garden_stats(store: State<'_, Store>, id: String) -> Result<stats::GardenStats, String> {
    relocate_moved(&store, &id)?;
    let garden = store.garden(&id)?;
    let profiles = store.profiles()?;
    Ok(stats::collect(&garden, &profiles))
}

#[tauri::command]
fn list_agents() -> Vec<AgentInfo> {
    AGENTS
        .iter()
        .map(|(id, label, bin, env)| AgentInfo {
            id,
            label,
            found: which(bin).is_some(),
            profiles: env.is_some(),
        })
        .collect()
}

#[tauri::command]
fn list_profiles(store: State<Store>) -> Result<Vec<Profile>, String> {
    store.profiles()
}

/// Add a named account. Its config dir defaults to <app data>/profiles/<id>;
/// the agent CLI stores the login there itself on first launch.
#[tauri::command]
fn add_profile(
    store: State<Store>,
    name: String,
    agent: String,
    dir: Option<String>,
    icon: String,
    color: String,
) -> Result<Profile, String> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("give the account a name".into());
    }
    if !AGENTS.iter().any(|a| a.0 == agent && a.3.is_some()) {
        return Err(format!("'{agent}' does not support separate accounts"));
    }
    let profiles_dir = store.dir.join("profiles");
    store.update_profiles(|all| {
        let base = format!("{agent}-{}", slugify(&name));
        let mut id = base.clone();
        let mut n = 1;
        while all.iter().any(|p| p.id == id) {
            n += 1;
            id = format!("{base}-{n}");
        }
        let dir = match dir.map(|d| d.trim().to_string()).filter(|d| !d.is_empty()) {
            Some(d) => expand_tilde(&d),
            None => profiles_dir.join(&id),
        };
        std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        // A short name or an emoji (the UI caps it at 4 visible characters).
        let icon: String = icon.trim().chars().take(16).collect();
        let p = Profile { id, name, agent, dir: dir.to_string_lossy().into(), icon, color };
        all.push(p.clone());
        Ok(p)
    })
}

/// The context-garden plugin as the README installs it.
const MARKETPLACE: (&str, &str) = ("context-garden", "oliverweissl/context-garden");

fn plugin_json(dir: &Path, file: &str, key: &str) -> bool {
    std::fs::read_to_string(dir.join("plugins").join(file))
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .is_some_and(|v| v.get("plugins").unwrap_or(&v).get(key).is_some())
}

/// Codex keeps marketplaces and plugins in `config.toml` sections.
fn codex_config_has(dir: &Path, section: &str) -> bool {
    std::fs::read_to_string(dir.join("config.toml")).is_ok_and(|t| t.lines().any(|l| l.trim() == section))
}

#[tauri::command]
fn clipboard_write(text: String) -> Result<(), String> {
    util::clipboard_write(&text)
}

#[tauri::command]
fn clipboard_read() -> Result<String, String> {
    util::clipboard_read()
}

/// Installed version of the context-garden plugin in an account, or None.
/// A fresh config dir has no plugins at all, so its terminals have none of the skills.
#[tauri::command]
fn profile_plugin_version(store: State<Store>, id: String) -> Result<Option<String>, String> {
    let p = store.profiles()?.into_iter().find(|p| p.id == id).ok_or("that account no longer exists")?;
    let dir = expand_tilde(&p.dir);
    Ok(match p.agent.as_str() {
        "claude" => std::fs::read_to_string(dir.join("plugins").join("installed_plugins.json"))
            .ok()
            .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
            .and_then(|v| v["plugins"][PLUGIN][0]["version"].as_str().map(String::from)),
        "codex" if codex_config_has(&dir, &format!("[plugins.\"{PLUGIN}\"]")) => {
            // plugins/cache/<marketplace>/<plugin>/<version>
            let cache = dir.join("plugins/cache/context-garden/context-garden");
            let mut versions: Vec<String> = std::fs::read_dir(cache)
                .map(|d| d.flatten().map(|e| e.file_name().to_string_lossy().into()).collect())
                .unwrap_or_default();
            versions.sort();
            Some(versions.pop().unwrap_or_else(|| "installed".into()))
        }
        "codex" => None,
        _ => Some("n/a".into()),
    })
}

/// Whether an account's skills are behind: Claude records the commit it
/// installed, Codex keeps a checkout of the marketplace. An account pinned to a
/// release tag (see `pin_profile_plugin`) is compared with this app's release,
/// any other with main. Unknown counts as current.
#[tauri::command]
async fn profile_plugin_outdated(app: AppHandle, store: State<'_, Store>, id: String) -> Result<bool, String> {
    let p = store.profiles()?.into_iter().find(|p| p.id == id).ok_or("that account no longer exists")?;
    let dir = expand_tilde(&p.dir);
    let Some(installed) = accounts::installed_commit(&p.agent, &dir, PLUGIN) else { return Ok(false) };
    if accounts::marketplace_ref(&p.agent, &dir, MARKETPLACE.0).is_some() {
        return Ok(app_release(&app)?.is_some_and(|(_, commit)| commit != installed));
    }
    Ok(updates::main_commit()? != installed)
}

/// This app's release tag and its commit, if the release is tagged.
fn app_release(app: &AppHandle) -> Result<Option<(String, String)>, String> {
    updates::release_tag(&app.package_info().version.to_string())
}

/// Set once the first window has asked about the release's skills this run.
static RELEASE_ASKED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[derive(Serialize)]
struct ReleaseSkills {
    version: String,
    tag: String,
    /// Accounts whose installed context-garden is not the release's commit.
    behind: Vec<Profile>,
}

/// At startup: the Claude/Codex accounts whose context-garden is not this app's
/// release. Only the first window of an app run gets an answer (None after),
/// and so does an untagged build or one that cannot reach GitHub.
#[tauri::command]
async fn release_skills(app: AppHandle, store: State<'_, Store>) -> Result<Option<ReleaseSkills>, String> {
    use std::sync::atomic::Ordering;
    if RELEASE_ASKED.swap(true, Ordering::SeqCst) {
        return Ok(None);
    }
    let Some((tag, commit)) = app_release(&app)? else { return Ok(None) };
    let behind: Vec<Profile> = store
        .profiles()?
        .into_iter()
        .filter(|p| p.agent == "claude" || p.agent == "codex")
        .filter(|p| accounts::installed_commit(&p.agent, &expand_tilde(&p.dir), PLUGIN).is_some_and(|c| c != commit))
        .collect();
    Ok(Some(ReleaseSkills { version: app.package_info().version.to_string(), tag, behind }))
}

/// Install this app's release of context-garden into an account, with its
/// marketplace pinned to the release tag.
#[tauri::command]
async fn pin_profile_plugin(app: AppHandle, store: State<'_, Store>, id: String) -> Result<Option<String>, String> {
    let (agent, dir) = account_dir(&store, None, Some(&id))?;
    let (tag, _) = app_release(&app)?.ok_or("this app version has no release tag to install")?;
    accounts::pin(&agent, &dir, PLUGIN, MARKETPLACE.1, &tag)
}

/// The config dir of an account, or of the agent's default login.
fn account_dir(store: &Store, agent: Option<&str>, profile: Option<&str>) -> Result<(String, std::path::PathBuf), String> {
    match profile.filter(|p| !p.is_empty()) {
        Some(pid) => {
            let p = store.profiles()?.into_iter().find(|p| p.id == pid).ok_or("that account no longer exists")?;
            let dir = accounts::config_dir(&p.agent, Some(&p.dir));
            Ok((p.agent, dir))
        }
        None => {
            let agent = agent.ok_or("name an agent or an account")?;
            Ok((agent.to_string(), accounts::config_dir(agent, None)))
        }
    }
}

/// Plugins installed in an account (or the agent's default login), with the
/// newer version its marketplace copy has, if any.
#[tauri::command]
fn account_plugins(store: State<Store>, agent: Option<String>, profile: Option<String>) -> Result<Vec<accounts::Installed>, String> {
    let (agent, dir) = account_dir(&store, agent.as_deref(), profile.as_deref())?;
    Ok(accounts::installed(&agent, &dir))
}

/// Update one plugin of an account to its marketplace's newest version.
#[tauri::command]
async fn update_account_plugin(
    store: State<'_, Store>,
    agent: Option<String>,
    profile: Option<String>,
    plugin: String,
) -> Result<Option<String>, String> {
    let (agent, dir) = account_dir(&store, agent.as_deref(), profile.as_deref())?;
    accounts::update(&agent, &dir, &plugin)
}

/// Pull the latest skills from main into an account; Claude keeps them
/// switched off account-wide (gardens switch them on).
#[tauri::command]
async fn update_profile_plugin(app: AppHandle, store: State<'_, Store>, id: String) -> Result<Option<String>, String> {
    let (agent, dir) = account_dir(&store, None, Some(&id))?;
    // An account pinned to a release moves to this app's release, not to main.
    if accounts::marketplace_ref(&agent, &dir, MARKETPLACE.0).is_some() {
        if let Some((tag, _)) = app_release(&app)? {
            return accounts::pin(&agent, &dir, PLUGIN, MARKETPLACE.1, &tag);
        }
    }
    accounts::update(&agent, &dir, PLUGIN)
}

/// A release newer than this app, if one is tagged.
#[tauri::command]
async fn app_update(app: AppHandle) -> Result<Option<updates::AppRelease>, String> {
    updates::newer_release(&app.package_info().version.to_string())
}

/// Whether this build can install updates itself (it has an updater key), or only point at the release page.
#[tauri::command]
fn app_can_self_update() -> bool {
    !updates::UPDATER_PUBKEY.is_empty()
}

/// Download the newest signed release, install it and restart the app.
#[tauri::command]
async fn app_install_update(app: AppHandle) -> Result<(), String> {
    use tauri_plugin_updater::UpdaterExt;
    if updates::UPDATER_PUBKEY.is_empty() {
        return Err("this build cannot update itself; use the release page".into());
    }
    let endpoint = updates::UPDATER_ENDPOINT.parse().map_err(|e| format!("{e}"))?;
    let updater = app
        .updater_builder()
        .pubkey(updates::UPDATER_PUBKEY)
        .endpoints(vec![endpoint])
        .map_err(|e| e.to_string())?
        .build()
        .map_err(|e| e.to_string())?;
    let update = updater
        .check()
        .await
        .map_err(|e| format!("could not check for the update: {e}"))?
        .ok_or("already up to date")?;
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(|e| format!("could not install the update: {e}"))?;
    app.restart()
}

#[tauri::command]
fn open_repo_page(url: String) -> Result<(), String> {
    updates::open_repo_page(&url)
}

/// Install the plugin into an account with the agent's own plugin commands,
/// run against that account's config dir. Claude: disabled account-wide and
/// enabled per garden folder (see skills.rs). Codex reads the same marketplace
/// and enables it account-wide; outside a garden every skill's mode is off,
/// so the skills decline there.
#[tauri::command]
async fn install_profile_plugin(store: State<'_, Store>, id: String) -> Result<Option<String>, String> {
    let p = store.profiles()?.into_iter().find(|p| p.id == id).ok_or("that account no longer exists")?;
    let dir = expand_tilde(&p.dir);
    match p.agent.as_str() {
        "claude" => {
            if which("claude").is_none() {
                return Err("`claude` is not installed".into());
            }
            let env = [("CLAUDE_CONFIG_DIR", p.dir.as_str())];
            if !plugin_json(&dir, "known_marketplaces.json", MARKETPLACE.0) {
                run_env("claude", &["plugin", "marketplace", "add", MARKETPLACE.1], None, &env)?;
            }
            run_env("claude", &["plugin", "install", PLUGIN, "--scope", "user"], None, &env)?;
            run_env("claude", &["plugin", "disable", PLUGIN, "--scope", "user"], None, &env)?;
            // Plugins gardens added from elsewhere, so this account has them too.
            for gp in store.gardens()?.iter().flat_map(|g| g.plugins.iter()) {
                if let Err(e) = plugins::install_claude(&p.dir, &gp.source, &gp.id) {
                    eprintln!("{} for {}: {e}", gp.id, p.name);
                }
            }
        }
        "codex" => {
            if which("codex").is_none() {
                return Err("`codex` is not installed".into());
            }
            let env = [("CODEX_HOME", p.dir.as_str())];
            if codex_config_has(&dir, &format!("[marketplaces.{}]", MARKETPLACE.0)) {
                // The account has an older snapshot of the marketplace: refresh
                // it first, or `plugin add` reinstalls the old files.
                return accounts::update("codex", &dir, PLUGIN);
            }
            run_env("codex", &["plugin", "marketplace", "add", MARKETPLACE.1], None, &env)?;
            run_env("codex", &["plugin", "add", PLUGIN], None, &env)?;
            return Ok(Some(accounts::codex_trust_note(&dir, PLUGIN)));
        }
        other => return Err(format!("'{other}' has no plugin support")),
    }
    Ok(None)
}

/// What a plugin marketplace offers, read before anything is installed.
#[tauri::command]
async fn inspect_plugin_source(source: String) -> Result<plugins::SourceInfo, String> {
    plugins::inspect(&source)
}

#[derive(Deserialize)]
struct PluginPick {
    name: String,
    #[serde(default)]
    description: String,
}

/// Add plugins from a marketplace to a garden: installed (disabled) into every
/// Claude account, enabled in the garden's folders. Returns per-account problems.
#[tauri::command]
async fn add_garden_plugins(
    store: State<'_, Store>,
    id: String,
    source: String,
    marketplace: String,
    plugins: Vec<PluginPick>,
) -> Result<Vec<String>, String> {
    let source = plugins::normalize(&source)?;
    if marketplace.is_empty() || plugins.is_empty() {
        return Err("pick at least one plugin".into());
    }
    let accounts: Vec<Profile> = store.profiles()?.into_iter().filter(|p| p.agent == "claude").collect();
    if accounts.is_empty() {
        return Err("add a Claude account first: plugins are installed into accounts".into());
    }
    let added: Vec<GardenPlugin> = plugins
        .into_iter()
        .map(|p| GardenPlugin { id: format!("{}@{marketplace}", p.name), source: source.clone(), description: p.description })
        .collect();
    let mut problems = Vec::new();
    for gp in &added {
        for account in &accounts {
            if let Err(e) = plugins::install_claude(&account.dir, &gp.source, &gp.id) {
                problems.push(format!("{} in {}: {e}", gp.id, account.name));
            }
        }
    }
    let garden = store.update_garden(&id, |g| {
        for gp in added {
            g.plugins.retain(|p| p.id != gp.id);
            g.plugins.push(gp);
        }
        Ok(g.clone())
    })?;
    problems.extend(skills::apply(&garden, &garden.skills));
    Ok(problems)
}

/// Stop using a plugin in this garden. Accounts keep it installed (disabled).
#[tauri::command]
fn remove_garden_plugin(store: State<Store>, id: String, plugin: String) -> Result<Vec<String>, String> {
    let garden = store.update_garden(&id, |g| {
        g.plugins.retain(|p| p.id != plugin);
        Ok(g.clone())
    })?;
    Ok(skills::switch_plugin(&garden, &plugin, false))
}

/// Forget an account. Its config dir (and the login inside) stays on disk.
#[tauri::command]
fn remove_profile(store: State<Store>, id: String) -> Result<(), String> {
    store.update_profiles(|all| {
        all.retain(|p| p.id != id);
        Ok(())
    })
}

/// Session ids go into a shell command line: only UUID characters pass.
fn valid_session(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
}

/// Claude Code writes a session's transcript only once it has a message; a
/// session that never got one cannot be resumed and is started fresh instead.
fn claude_session_exists(config_dir: &Path, session: &str) -> bool {
    let Ok(projects) = std::fs::read_dir(config_dir.join("projects")) else { return false };
    projects.flatten().any(|p| p.path().join(format!("{session}.jsonl")).is_file())
}

/// The first thing the user typed in a Claude session, to tell saved terminals
/// apart. Slash commands, pasted command output and caveats are skipped.
fn claude_first_prompt(config_dir: &Path, session: &str) -> Option<String> {
    use std::io::{BufRead, BufReader};
    let projects = std::fs::read_dir(config_dir.join("projects")).ok()?;
    let file = projects.flatten().map(|p| p.path().join(format!("{session}.jsonl"))).find(|f| f.is_file())?;
    let reader = BufReader::new(std::fs::File::open(file).ok()?);
    for line in reader.lines().map_while(Result::ok).take(400) {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
        if v["type"] != "user" || v["isMeta"] == true {
            continue;
        }
        let content = &v["message"]["content"];
        let text = content.as_str().map(String::from).or_else(|| {
            content.as_array()?.iter().find(|c| c["type"] == "text")?["text"].as_str().map(String::from)
        });
        let Some(mut text) = text else { continue };
        // Pasted text is wrapped in <pasted_content id=…> tags: keep the text, drop the tags.
        while let Some(start) = text.find("<pasted_content") {
            let end = text[start..].find('>').map_or(text.len(), |e| start + e + 1);
            text.replace_range(start..end, " ");
        }
        let text = text.replace("</pasted_content>", " ").split_whitespace().collect::<Vec<_>>().join(" ");
        if text.is_empty() || text.starts_with('<') || text.starts_with("Caveat:") {
            continue;
        }
        return Some(if text.chars().count() > 90 { format!("{}…", text.chars().take(90).collect::<String>()) } else { text });
    }
    None
}

/// First prompt of each saved Claude terminal of a garden, by terminal key.
#[tauri::command]
fn terminal_previews(store: State<Store>, id: String) -> Result<BTreeMap<String, String>, String> {
    let profiles = store.profiles()?;
    Ok(store
        .garden(&id)?
        .terminals
        .iter()
        .filter_map(|t| {
            let session = t.session.as_deref().filter(|s| valid_session(s))?;
            Some((t.key.clone(), claude_first_prompt(&claude_dir(t, &profiles)?, session)?))
        })
        .collect())
}

/// Config dir of a saved Claude terminal; None for other agents and removed accounts.
fn claude_dir(t: &SavedTerminal, profiles: &[Profile]) -> Option<std::path::PathBuf> {
    match t.profile.as_deref() {
        Some(pid) => profiles.iter().find(|p| p.id == pid && p.agent == "claude").map(|p| expand_tilde(&p.dir)),
        None if t.agent.as_deref() == Some("claude") => Some(
            std::env::var_os("CLAUDE_CONFIG_DIR")
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|| home_dir().join(".claude")),
        ),
        None => None,
    }
}

/// One argument for the shell that runs agents (`sh -lc` / `powershell -Command`),
/// quoted so it stays a single literal argument whatever it contains.
fn shell_quote(arg: &str) -> String {
    if !arg.is_empty() && arg.chars().all(|c| c.is_ascii_alphanumeric() || "-_.=:/@,+%".contains(c)) {
        arg.to_string()
    } else if cfg!(windows) {
        format!("'{}'", arg.replace('\'', "''"))
    } else {
        format!("'{}'", arg.replace('\'', r"'\''"))
    }
}

/// Session flags the app sets itself (resume / session id); users may not pass them.
const RESERVED_FLAGS: [&str; 7] = ["--resume", "-r", "--session-id", "--continue", "-c", "--fork-session", "resume"];

fn check_flags(flags: &[String]) -> Result<(), String> {
    match flags.iter().find(|f| RESERVED_FLAGS.contains(&f.split('=').next().unwrap_or(f))) {
        Some(f) => Err(format!("{f} is set by the app (terminals resume on their own)")),
        None => Ok(()),
    }
}

/// Variables the app sets itself (or the shell relies on); a launch line may not override them.
const RESERVED_ENV: [&str; 5] = ["PATH", "TERM", "COLORTERM", "CLAUDE_CONFIG_DIR", "CODEX_HOME"];

/// Parse `KEY=VALUE` entries from a launch line. Names must be plain shell
/// identifiers; the value may be empty and may contain anything (it never
/// touches a shell, it goes straight into the process environment).
fn parse_env(entries: &[String]) -> Result<Vec<(String, String)>, String> {
    entries
        .iter()
        .filter(|e| !e.is_empty())
        .map(|e| {
            let (k, v) = e.split_once('=').ok_or_else(|| format!("{e}: environment variables are NAME=value"))?;
            let ok = k.chars().next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
                && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
            if !ok {
                return Err(format!("{k} is not a valid environment variable name"));
            }
            Ok((k.to_string(), v.to_string()))
        })
        .collect()
}

/// User variables that would clash with ones the app sets for this terminal.
fn check_env(user: &[(String, String)], app: &[(String, String)]) -> Result<(), String> {
    match user.iter().find(|(k, _)| {
        RESERVED_ENV.contains(&k.as_str()) || k.starts_with("CONTEXT_GARDEN") || k.starts_with("CG_") || app.iter().any(|(a, _)| a == k)
    }) {
        Some((k, _)) => Err(format!("{k} is set by the app")),
        None => Ok(()),
    }
}

/// Codex config override that lets commands in its workspace-write sandbox use
/// the network. A launch flag that mentions the sandbox (`-s`/`--sandbox`,
/// `--dangerously-bypass-approvals-and-sandbox`, or
/// `-c sandbox_workspace_write.network_access=false`) replaces it.
const CODEX_NETWORK: &str = "sandbox_workspace_write.network_access=true";

/// The agent's command line: a new session (Claude: with our id, so it can be
/// resumed exactly) or the pane's previous one, then the user's startup flags.
fn agent_command(
    agent: &str,
    bin: &str,
    config_dir: &Path,
    session: Option<&str>,
    resume: bool,
    flags: &[String],
) -> String {
    let mut cmd = match (agent, session) {
        ("claude", Some(id)) if resume && claude_session_exists(config_dir, id) => format!("{bin} --resume {id}"),
        ("claude", Some(id)) => format!("{bin} --session-id {id}"),
        ("codex", _) => {
            let mut c = bin.to_string();
            // Codex's default sandbox (workspace-write) keeps its shell off the network;
            // the app turns network on unless the launch line picks a sandbox itself.
            if !flags.iter().any(|f| f.contains("sandbox")) {
                c.push_str(&format!(" -c {CODEX_NETWORK}"));
            }
            if resume {
                c.push_str(" resume --last");
            }
            c
        }
        _ => bin.to_string(),
    };
    for f in flags {
        cmd.push(' ');
        cmd.push_str(&shell_quote(f));
    }
    cmd
}

#[derive(Serialize)]
struct Spawned {
    id: u32,
    /// The agent worktree the terminal runs in, if any.
    worktree: Option<String>,
    /// Whether an agent terminal started in its garden's sandbox (None: a plain shell).
    net: Option<bool>,
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn terminal_spawn(
    store: State<Store>,
    ptys: State<Ptys>,
    session_worktrees: State<worktrees::Session>,
    control: State<Control>,
    net: State<netproxy::NetProxy>,
    garden: String,
    key: Option<String>,
    title: Option<String>,
    cwd: String,
    worktree: Option<String>,
    agent: Option<String>,
    profile: Option<String>,
    session: Option<String>,
    resume: bool,
    flags: Option<Vec<String>>,
    env: Option<Vec<String>>,
    cols: u16,
    rows: u16,
    on_event: Channel<PtyEvent>,
) -> Result<Spawned, String> {
    let g = store.garden(&garden)?;
    let allowed = spawn_folders(&g).contains(&cwd);
    if !allowed || !Path::new(&cwd).is_dir() {
        return Err(format!("{cwd} is not a folder of this garden"));
    }
    let session = session.filter(|s| !s.is_empty());
    if session.as_deref().is_some_and(|s| !valid_session(s)) {
        return Err("invalid session id".into());
    }
    let flags: Vec<String> = flags.unwrap_or_default().into_iter().filter(|f| !f.is_empty()).collect();
    check_flags(&flags)?;
    let user_env = parse_env(&env.unwrap_or_default())?;
    let mut env = vec![("CONTEXT_GARDEN".to_string(), g.name.clone())];
    // The skills resolve their mode from the git root they run in; group folders,
    // linked repos and repos without settings would read "off". The garden's
    // choice holds for the whole session this way.
    env.extend(skills::mode_env(&g));
    let base = Path::new(&g.root).join(".greenhouse");
    if base.join("greenhouse.json").is_file() {
        env.push(("GREENHOUSE_BASE".into(), base.to_string_lossy().into()));
    }
    let mut command = None;
    // (agent, account name) of an agent terminal, which names its worktree branch.
    let mut who: Option<(String, Option<String>)> = None;
    // The account dir of a Codex terminal (None: the default login).
    let mut account_dir: Option<String> = None;
    if let Some(profile_id) = profile.filter(|p| !p.is_empty()) {
        let p = store
            .profiles()?
            .into_iter()
            .find(|p| p.id == profile_id)
            .ok_or("that account no longer exists")?;
        let (_, _, bin, var) = AGENTS.iter().find(|a| a.0 == p.agent).ok_or("unknown agent")?;
        env.push((var.unwrap().to_string(), p.dir.clone()));
        command = Some(agent_command(&p.agent, bin, &expand_tilde(&p.dir), session.as_deref(), resume, &flags));
        who = Some((p.agent.clone(), Some(p.name.clone())));
        account_dir = Some(p.dir.clone());
    } else if let Some(agent) = agent.filter(|a| !a.is_empty()) {
        let (_, _, bin, _) = AGENTS.iter().find(|a| a.0 == agent).ok_or("unknown agent")?;
        let config = std::env::var_os("CLAUDE_CONFIG_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| home_dir().join(".claude"));
        command = Some(agent_command(&agent, bin, &config, session.as_deref(), resume, &flags));
        who = Some((agent, None));
    }
    if who.as_ref().is_some_and(|(agent, _)| agent == "codex") {
        trust_codex_plugin_hooks(&accounts::config_dir("codex", account_dir.as_deref()));
    }
    let worktree = agent_worktree(&store, &session_worktrees, &g, &cwd, worktree, who.clone(), resume)?;
    let cwd = worktree.clone().unwrap_or(cwd);
    // Claude reads skill modes and the plugin switch from the folder it starts in.
    if let Err(e) = skills::ensure_folder(&g, Path::new(&cwd)) {
        eprintln!("skills for {cwd}: {e}");
    }
    // Agent terminals can be linked under a manager (or manage others) through the app's
    // control endpoint; plain shells never get the secret.
    let control_key = key.filter(|k| !k.is_empty()).filter(|_| who.is_some());
    // Network security layer (#81): with it on, an agent terminal reaches the network
    // through its own proxy listener, which applies the garden's lists and asks about
    // the rest. On Linux the OS sandbox below leaves it as the only way out.
    let net_key = match (&who, &control_key) {
        (Some(_), Some(k)) => Some(k.clone()),
        (Some(_), None) => Some(format!("pty-{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0))),
        _ => None,
    };
    let net_key = net_key.filter(|_| store.net().is_ok_and(|c| c.is_sandboxed(&g.id)));
    // Linux: the OS sandbox that leaves the proxy as the only way out. Decided
    // before anything starts: no sandbox, no agent terminal (owner decision 3).
    #[cfg(target_os = "linux")]
    let sandbox_mode = match &net_key {
        Some(_) => Some(sandbox_mode(&store)?),
        None => None,
    };
    // macOS: Seatbelt (sandbox-exec), likewise required.
    #[cfg(target_os = "macos")]
    if net_key.is_some() {
        seatbelt_ready()?;
    }
    #[cfg_attr(not(any(target_os = "linux", target_os = "macos")), allow(unused_mut))]
    let mut sandbox = vec![];
    if let Some(k) = &net_key {
        let port = net.listen(k, &g.id, title.as_deref().unwrap_or(k))?;
        env.extend(proxy_env(port));
        // The proxy, and the control endpoint for the garden-control tools.
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        let ports: Vec<u16> = std::iter::once(port).chain(control.addr().and_then(|a| a.rsplit(':').next()?.parse::<u16>().ok())).collect();
        // What the agent may write and see (docs/sandbox-design.md, option A).
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        let view = file_view(&store, &g, &cwd, who.as_ref().map(|w| w.0.as_str()), account_dir.as_deref())?;
        #[cfg(target_os = "linux")]
        if let Some(mode) = sandbox_mode {
            sandbox = sandbox::wrap(mode, &ports, Some(&view))?;
        }
        #[cfg(target_os = "macos")]
        {
            sandbox = seatbelt::wrap(&ports, Some(&view));
        }
    }
    if let (Some(k), Some((agent, account))) = (&control_key, &who) {
        let term = control::Term {
            garden: g.id.clone(),
            title: title.unwrap_or_else(|| k.clone()),
            agent: Some(agent.clone()),
            account: account.clone(),
            cwd: cwd.clone(),
            pty: 0,
        };
        env.extend(control.env(k, term));
    }
    // Launch-line variables only apply to agents; a plain shell is the user's own.
    if who.is_some() {
        check_env(&user_env, &env)?;
        env.extend(user_env);
    }
    let id = ptys.spawn(Launch { command, cwd, env, cols, rows, sandbox }, on_event)?;
    if let Some(k) = &control_key {
        control.set_pty(k, id);
    }
    if let Some(k) = &net_key {
        net.set_pty(k, id);
    }
    Ok(Spawned { id, worktree, net: who.is_some().then_some(net_key.is_some()) })
}

/// The proxy variables of an agent terminal: every common spelling, and loopback
/// left direct (agents talk to local services of their own, design section 6).
fn proxy_env(port: u16) -> Vec<(String, String)> {
    let url = format!("http://127.0.0.1:{port}");
    let mut out = Vec::new();
    for name in ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"] {
        out.push((name.to_string(), url.clone()));
        out.push((name.to_lowercase(), url.clone()));
    }
    for name in ["NO_PROXY", "no_proxy"] {
        out.push((name.to_string(), "localhost,127.0.0.1,::1".to_string()));
    }
    out
}

/// Codex runs a plugin's hooks only while config.toml trusts their current
/// hashes, and those change with every new copy of the plugin, however it got
/// there (the app, `codex plugin` itself, a marketplace upgrade). Trust was only
/// written when the app installed or updated the plugin, so other copies ran
/// with every context-garden hook skipped. Renew it before each Codex start.
fn trust_codex_plugin_hooks(dir: &Path) {
    if !codex_config_has(dir, &format!("[plugins.\"{PLUGIN}\"]")) {
        return;
    }
    if let Err(e) = accounts::trust_codex_hooks(dir, PLUGIN) {
        eprintln!("trusting Codex hooks in {}: {e}", dir.display());
    }
}

/// The worktree an agent terminal on a repo runs in: its saved one (set up
/// again if it was removed), or a new one unless worktrees are off or this
/// resumes a terminal that ran in the repo itself. None = run in `cwd`;
/// folders that are not a git repo, and git failures, fall back to that.
fn agent_worktree(
    store: &Store,
    session: &worktrees::Session,
    g: &Garden,
    cwd: &str,
    saved: Option<String>,
    who: Option<(String, Option<String>)>,
    resume: bool,
) -> Result<Option<String>, String> {
    let Some((agent, account)) = who else { return Ok(None) };
    let Some(repo) = g.repos.iter().find(|r| r.ready() && r.path == cwd) else { return Ok(None) };
    let root = Path::new(&g.root);
    let repo_path = Path::new(&repo.path);
    let mut live = session.0.lock().unwrap();
    let path = match saved.filter(|s| !s.is_empty()) {
        Some(s) => {
            let path = std::path::PathBuf::from(&s);
            if !worktrees::owned(root, &path) {
                return Err(format!("{s} is not a worktree of this garden"));
            }
            worktrees::reopen(repo_path, &path).map(|_| path)
        }
        None if resume || !store.settings()?.worktrees || !worktrees::is_repo_top(repo_path) => return Ok(None),
        None => worktrees::create(repo_path, root, &repo.name, &agent, account.as_deref()),
    };
    match path {
        Ok(path) => {
            live.insert(path.canonicalize().unwrap_or_else(|_| path.clone()));
            Ok(Some(path.to_string_lossy().into()))
        }
        Err(e) => {
            eprintln!("worktree for {cwd}: {e}");
            Ok(None)
        }
    }
}

/// After an agent terminal closed: remove its worktree and branch unless that
/// would lose work. Returns why it was kept, if it was.
#[tauri::command]
async fn worktree_release(
    store: State<'_, Store>,
    session: State<'_, worktrees::Session>,
    garden: String,
    cwd: String,
    worktree: String,
) -> Result<Option<String>, String> {
    let g = store.garden(&garden)?;
    let path = std::path::PathBuf::from(&worktree);
    if !worktrees::owned(Path::new(&g.root), &path) || !g.repos.iter().any(|r| r.path == cwd) {
        return Err(format!("{worktree} is not a worktree of this garden"));
    }
    // Give the agent a moment to exit before looking at what it left.
    std::thread::sleep(std::time::Duration::from_millis(800));
    let mut live = session.0.lock().unwrap();
    live.remove(&path.canonicalize().unwrap_or_else(|_| path.clone()));
    worktrees::release(Path::new(&cwd), &path)
}

/// Prune the garden's worktree records and remove agent worktrees that no
/// terminal uses and that hold no unsaved work. Returns those kept: [path, why].
#[tauri::command]
async fn worktree_sweep(
    store: State<'_, Store>,
    session: State<'_, worktrees::Session>,
    garden: String,
) -> Result<Vec<(String, String)>, String> {
    let g = store.garden(&garden)?;
    let saved = g
        .terminals
        .iter()
        .filter_map(|t| t.worktree.as_deref())
        .filter_map(|p| Path::new(p).canonicalize().ok())
        .collect();
    Ok(worktrees::sweep(&g, &session, &saved))
}

/// Network rules: the switch, the lists, and each garden's choice (#81).
#[tauri::command]
fn net_config(store: State<Store>) -> Result<netrules::NetConfig, String> {
    store.net()
}

/// Which sandbox modes work on this machine; probed once per app start.
#[cfg(target_os = "linux")]
fn sandbox_support() -> &'static sandbox::Support {
    static SUPPORT: std::sync::OnceLock<sandbox::Support> = std::sync::OnceLock::new();
    SUPPORT.get_or_init(sandbox::detect)
}

/// The mode a new agent terminal starts in, or why it must not start.
#[cfg(target_os = "linux")]
fn sandbox_mode(store: &Store) -> Result<sandbox::Mode, String> {
    sandbox_mode_for(sandbox_support(), store.net()?.fallback_agreed)
}

/// Namespace mode where it works; the fallback only with the user's agreement;
/// otherwise the reason agent terminals do not start. Never a silent downgrade.
#[cfg(target_os = "linux")]
fn sandbox_mode_for(support: &sandbox::Support, fallback_agreed: bool) -> Result<sandbox::Mode, String> {
    match support.best() {
        Ok(sandbox::Mode::Namespace) => Ok(sandbox::Mode::Namespace),
        Ok(sandbox::Mode::Landlock) if fallback_agreed => Ok(sandbox::Mode::Landlock),
        Ok(sandbox::Mode::Landlock) => Err("This garden is sandboxed, but namespace mode does not work on this system. \
             Agent terminals start in the Landlock fallback only after you agree to its limit in Settings → Network."
            .into()),
        Err(why) => Err(format!(
            "This garden is sandboxed, but neither sandbox works on this system, so its agent terminals do not start ({why}). \
             Turn the garden's sandbox off (its settings → Network) to run them without it."
        )),
    }
}

/// Whether Seatbelt works on this Mac; probed once per app start.
#[cfg(target_os = "macos")]
fn seatbelt_support() -> &'static Result<(), String> {
    static SUPPORT: std::sync::OnceLock<Result<(), String>> = std::sync::OnceLock::new();
    SUPPORT.get_or_init(seatbelt::probe)
}

/// macOS: no Seatbelt, no agent terminal while the layer is on.
#[cfg(target_os = "macos")]
fn seatbelt_ready() -> Result<(), String> {
    seatbelt_support().clone().map_err(|why| {
        format!(
            "This garden is sandboxed, but the macOS sandbox does not work on this Mac, so its agent terminals do not start ({why}). \
             Turn the garden's sandbox off (its settings → Network) to run them without it."
        )
    })
}

/// What Settings → Network shows about enforcement on this machine.
#[derive(Serialize)]
struct NetMode {
    /// "namespace", "landlock" (Linux), "seatbelt" (macOS), "none" (the
    /// platform's sandbox does not work here) or "unenforced" (no OS sandbox on
    /// this platform yet: the proxy variables only).
    mode: String,
    /// macOS: why Seatbelt does not work here.
    error: Option<String>,
    /// Why namespace mode / the fallback do not work here (Linux).
    namespace_error: Option<String>,
    landlock_error: Option<String>,
    fallback_agreed: bool,
    /// network.json was changed outside the app while it ran (store.rs).
    #[serde(default)]
    file_changed: bool,
}

#[tauri::command]
fn net_mode(store: State<Store>) -> Result<NetMode, String> {
    #[cfg(target_os = "linux")]
    {
        let s = sandbox_support();
        let mode = match s.best() {
            Ok(m) => format!("{m:?}").to_lowercase(),
            Err(_) => "none".into(),
        };
        // The agreement covers the fallback as detected; once namespace mode
        // works it is cleared, so a later fallback is asked about again.
        let cfg = if s.namespace.is_ok() {
            store.update_net(|c| {
                c.fallback_agreed = false;
                Ok(c.clone())
            })?
        } else {
            store.net()?
        };
        Ok(NetMode {
            mode,
            error: None,
            namespace_error: s.namespace.clone().err(),
            landlock_error: s.landlock.clone().err(),
            fallback_agreed: cfg.fallback_agreed,
            file_changed: store.net_file_changed()?,
        })
    }
    #[cfg(target_os = "macos")]
    {
        let (mode, error) = match seatbelt_support() {
            Ok(()) => ("seatbelt", None),
            Err(e) => ("none", Some(e.clone())),
        };
        let file_changed = store.net_file_changed()?;
        Ok(NetMode { mode: mode.into(), error, namespace_error: None, landlock_error: None, fallback_agreed: false, file_changed })
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let file_changed = store.net_file_changed()?;
        Ok(NetMode { mode: "unenforced".into(), error: None, namespace_error: None, landlock_error: None, fallback_agreed: false, file_changed })
    }
}

/// The user's agreement to the Linux Landlock fallback (or taking it back).
#[tauri::command]
fn net_agree_fallback(store: State<Store>, agree: bool) -> Result<netrules::NetConfig, String> {
    store.update_net(|c| {
        c.fallback_agreed = agree;
        Ok(c.clone())
    })
}

/// The file view of a sandboxed agent terminal of `g` (agent `agent`, account dir
/// `account`, None: the default login).
#[cfg_attr(not(any(target_os = "linux", target_os = "macos")), allow(dead_code))]
fn file_view(store: &Store, g: &Garden, cwd: &str, agent: Option<&str>, account: Option<&str>) -> Result<fileview::View, String> {
    let home = home_dir();
    let rules = store.net()?.files.get(&g.id).cloned().unwrap_or_default();
    let mut folders: Vec<PathBuf> = spawn_folders(g).into_iter().map(PathBuf::from).collect();
    folders.push(PathBuf::from(cwd));
    let mut agent_paths = vec![];
    if let Some(a) = agent {
        agent_paths.push(accounts::config_dir(a, account));
        if a == "claude" && account.is_none() && std::env::var_os("CLAUDE_CONFIG_DIR").is_none() {
            agent_paths.push(home.join(".claude.json"));
        }
    }
    // Every other login: the app's accounts, and the default ones.
    let mut others: Vec<PathBuf> = store.profiles()?.iter().map(|p| expand_tilde(&p.dir)).collect();
    others.extend([accounts::config_dir("claude", None), accounts::config_dir("codex", None), home.join(".claude.json")]);
    others.retain(|p| !agent_paths.contains(p));
    let readonly = fileview::git_guards(&folders);
    Ok(fileview::View::build(&fileview::Inputs {
        readonly,
        app_dir: store.dir.clone(),
        folders,
        agent: agent_paths,
        other_agents: others,
        temp: std::env::temp_dir(),
        runtime: std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from),
        extra_writable: fileview::parse_paths(&rules.writable, &home)?,
        extra_hidden: fileview::parse_paths(&rules.hidden, &home)?,
        visible: fileview::parse_paths(&rules.visible, &home)?,
        home,
    }))
}

/// A garden's additions to the sandbox's file view; each line is checked. Applies to
/// agent terminals started or resumed afterwards.
#[tauri::command]
fn net_set_garden_files(store: State<Store>, garden: String, rules: netrules::FileRules) -> Result<netrules::NetConfig, String> {
    store.garden(&garden)?;
    let home = home_dir();
    let clean = |l: Vec<String>| -> Result<Vec<String>, String> {
        fileview::parse_paths(&l, &home)?;
        Ok(l.into_iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect())
    };
    let rules = netrules::FileRules { writable: clean(rules.writable)?, hidden: clean(rules.hidden)?, visible: clean(rules.visible)? };
    store.update_net(|c| {
        if rules == netrules::FileRules::default() {
            c.files.remove(&garden);
        } else {
            c.files.insert(garden.clone(), rules.clone());
        }
        Ok(c.clone())
    })
}

/// The built-in file view lists, for Settings: (writable, hidden).
#[tauri::command]
fn net_file_defaults() -> (Vec<String>, Vec<String>) {
    fileview::defaults()
}

/// Turn the sandbox on or off for one garden (off unless the user turns it on).
/// Applies to its agent terminals started or resumed afterwards.
#[tauri::command]
fn net_set_garden_sandbox(app: AppHandle, store: State<Store>, garden: String, on: bool) -> Result<netrules::NetConfig, String> {
    store.garden(&garden)?;
    let cfg = store.update_net(|c| {
        c.set_sandboxed(&garden, on);
        Ok(c.clone())
    })?;
    // Every window marks this garden's terminals that started under the other setting.
    let _ = app.emit("net-changed", serde_json::json!({ "garden": garden, "on": on }));
    Ok(cfg)
}

/// Create (empty id) or replace a list; its entries are checked and normalized.
#[tauri::command]
fn net_save_list(store: State<Store>, list: netrules::List) -> Result<netrules::NetConfig, String> {
    store.update_net(|c| {
        c.save_list(list)?;
        Ok(c.clone())
    })
}

#[tauri::command]
fn net_delete_list(store: State<Store>, id: String) -> Result<netrules::NetConfig, String> {
    store.update_net(|c| {
        c.delete_list(&id)?;
        Ok(c.clone())
    })
}

/// Add one entry to a list (normalized); the prompt's "add to list" uses it too.
#[tauri::command]
fn net_add_entry(store: State<Store>, id: String, entry: String) -> Result<netrules::NetConfig, String> {
    store.update_net(|c| {
        c.add_entry(&id, &entry)?;
        Ok(c.clone())
    })
}

/// Put the built-in "Agent endpoints" list back to its default hosts.
#[tauri::command]
fn net_reset_builtin(store: State<Store>) -> Result<netrules::NetConfig, String> {
    store.update_net(|c| {
        c.reset_builtin();
        Ok(c.clone())
    })
}

/// Which lists a garden uses (combined).
#[tauri::command]
fn net_set_garden_lists(store: State<Store>, garden: String, ids: Vec<String>) -> Result<netrules::NetConfig, String> {
    store.garden(&garden)?;
    store.update_net(|c| {
        c.set_garden(&garden, ids)?;
        Ok(c.clone())
    })
}

/// What a garden's lists say about a host (or IP), without resolving it.
#[tauri::command]
fn net_check(store: State<Store>, garden: String, host: String) -> Result<netrules::Decision, String> {
    let c = store.net()?;
    let entry = netrules::parse_entry(&host)?;
    let host = match entry {
        netrules::Entry::Host(h) => h,
        netrules::Entry::Cidr(ip, bits) if bits == if ip.is_ipv4() { 32 } else { 128 } => ip.to_string(),
        _ => return Err("enter one hostname or IP address to check".into()),
    };
    Ok(netrules::decide(&c.garden_lists(&garden), &host, &[]))
}

#[tauri::command]
fn get_settings(store: State<Store>) -> Result<Settings, String> {
    store.settings()
}

#[tauri::command]
fn set_settings(store: State<Store>, settings: Settings) -> Result<(), String> {
    store.set_settings(&settings)
}

/// Where terminals may start: the garden root, its repos, and the folders
/// between them (groups and namespaces of a nested garden).
fn spawn_folders(g: &Garden) -> HashSet<String> {
    let root = Path::new(&g.root);
    let mut out: HashSet<String> = HashSet::from([g.root.clone()]);
    for r in g.repos.iter().filter(|r| r.ready()) {
        out.insert(r.path.clone());
        let mut dir = Path::new(&r.path).parent();
        while let Some(d) = dir.filter(|d| d.starts_with(root) && *d != root) {
            out.insert(d.to_string_lossy().into());
            dir = d.parent();
        }
    }
    out
}

#[derive(Deserialize)]
struct PaneRef {
    key: String,
    agent: Option<String>,
    profile: Option<String>,
    session: Option<String>,
    cwd: String,
    /// When the pane started, in seconds (finds its Codex rollout).
    started: u64,
}

/// Where each agent pane is working now, as the garden names it: the repo
/// (or folder under the root) its newest tool call touched. Panes with no
/// trace yet are left out.
#[tauri::command]
fn terminal_locations(store: State<Store>, id: String, panes: Vec<PaneRef>) -> Result<BTreeMap<String, String>, String> {
    let g = store.garden(&id)?;
    let mut out = BTreeMap::new();
    for pane in panes {
        let Ok((agent, dir)) = account_dir(&store, pane.agent.as_deref(), pane.profile.as_deref()) else { continue };
        let at = match agent.as_str() {
            "claude" => pane.session.as_deref().filter(|s| valid_session(s)).and_then(|s| accounts::claude_location(&dir, s)),
            "codex" => accounts::codex_location(&dir, &pane.cwd, pane.started),
            _ => None,
        };
        if let Some(label) = at.and_then(|p| garden_label(&g, &p)) {
            out.insert(pane.key, label);
        }
    }
    Ok(out)
}

/// A path as the garden names it: its repo, else its folder under the root,
/// else the path itself.
fn garden_label(g: &Garden, path: &Path) -> Option<String> {
    // Inside an agent worktree (`.worktrees/<repo>/<leaf>/…`): name its repo.
    if let Ok(rel) = path.strip_prefix(Path::new(&g.root).join(worktrees::DIR)) {
        let slug = rel.components().next().map(|c| c.as_os_str().to_string_lossy().to_string());
        if let Some(r) = g.repos.iter().find(|r| Some(worktrees::slug(&r.name)) == slug) {
            return Some(r.name.clone());
        }
    }
    let repo = g
        .repos
        .iter()
        .filter(|r| path.starts_with(&r.path))
        .max_by_key(|r| r.path.len());
    if let Some(r) = repo {
        return Some(r.name.clone());
    }
    match path.strip_prefix(&g.root) {
        Ok(rel) if rel.as_os_str().is_empty() => Some("garden root".into()),
        Ok(rel) => Some(rel.to_string_lossy().into()),
        Err(_) => Some(path.to_string_lossy().replacen(&home_dir().to_string_lossy().to_string(), "~", 1)),
    }
}

/// Remember a garden's terminals (open ones and recently closed), newest first.
#[tauri::command]
fn save_terminals(store: State<Store>, id: String, mut terminals: Vec<SavedTerminal>) -> Result<(), String> {
    terminals.truncate(24);
    store.update_garden(&id, |g| {
        g.terminals = terminals;
        Ok(())
    })
}

/// Gardens opened since the app started: defaults spawn once, not again per window.
#[derive(Default)]
struct Entered(Mutex<HashSet<String>>);

#[derive(Serialize)]
struct Entry {
    /// Saved terminals to offer for resuming.
    terminals: Vec<SavedTerminal>,
    /// Defaults to spawn now, each with a new conversation.
    fresh: Vec<SavedTerminal>,
    /// The garden's defaults and whether they spawn fresh, as stored now.
    defaults: Vec<SavedTerminal>,
    fresh_defaults: bool,
}

/// A window opens a garden's terminal area for the first time.
#[tauri::command]
async fn enter_garden(store: State<'_, Store>, entered: State<'_, Entered>, id: String) -> Result<Entry, String> {
    if !entered.0.lock().unwrap().insert(id.clone()) {
        let g = store.garden(&id)?;
        return Ok(Entry { terminals: g.terminals, fresh: vec![], defaults: g.defaults, fresh_defaults: g.fresh_defaults });
    }
    let profiles = store.profiles()?;
    // A Claude terminal nobody typed in has nothing to resume; others cannot be told apart.
    let used = |t: &SavedTerminal| match (claude_dir(t, &profiles), t.session.as_deref()) {
        (Some(dir), Some(session)) => claude_session_exists(&dir, session),
        _ => true,
    };
    let (g, fresh, replaced) = store.update_garden(&id, |g| {
        let (fresh, replaced) = g.start_fresh(used);
        Ok((g.clone(), fresh, replaced))
    })?;
    // As when closing them by hand: their worktrees go unless they hold work.
    for t in &replaced {
        let Some(path) = t.worktree.as_deref().map(Path::new) else { continue };
        if worktrees::owned(Path::new(&g.root), path) && g.repos.iter().any(|r| r.path == t.cwd) {
            if let Err(e) = worktrees::release(Path::new(&t.cwd), path) {
                eprintln!("worktree {}: {e}", path.display());
            }
        }
    }
    Ok(Entry { terminals: g.terminals, fresh, defaults: g.defaults, fresh_defaults: g.fresh_defaults })
}

#[tauri::command]
fn set_fresh_defaults(store: State<Store>, id: String, on: bool) -> Result<(), String> {
    store.update_garden(&id, |g| {
        g.fresh_defaults = on;
        Ok(())
    })
}

/// Add a terminal to the garden's defaults: how to launch it, never its conversation.
#[tauri::command]
fn save_default(store: State<Store>, id: String, terminal: SavedTerminal) -> Result<Vec<SavedTerminal>, String> {
    let d = SavedTerminal { session: None, worktree: None, preset: None, open: false, ..terminal };
    store.update_garden(&id, |g| {
        g.defaults.retain(|x| x.key != d.key);
        g.defaults.push(d);
        Ok(g.defaults.clone())
    })
}

#[tauri::command]
fn remove_default(store: State<Store>, id: String, key: String) -> Result<Vec<SavedTerminal>, String> {
    store.update_garden(&id, |g| {
        g.defaults.retain(|x| x.key != key);
        Ok(g.defaults.clone())
    })
}

/// Terminal that runs an account's agent login (browser sign-in) in its config dir.
#[tauri::command]
fn profile_login(
    store: State<Store>,
    ptys: State<Ptys>,
    id: String,
    cols: u16,
    rows: u16,
    on_event: Channel<PtyEvent>,
) -> Result<u32, String> {
    let p = store.profiles()?.into_iter().find(|p| p.id == id).ok_or("that account no longer exists")?;
    let (_, _, bin, var) = AGENTS.iter().find(|a| a.0 == p.agent).ok_or("unknown agent")?;
    if which(bin).is_none() {
        return Err(format!("`{bin}` is not installed"));
    }
    // Codex has a login command; Claude Code asks to sign in on first start in a fresh config dir.
    let command = if p.agent == "codex" { format!("{bin} login") } else { bin.to_string() };
    let env = vec![(var.unwrap().to_string(), p.dir.clone())];
    let cwd = home_dir().to_string_lossy().into();
    ptys.spawn(Launch { command: Some(command), cwd, env, cols, rows, sandbox: vec![] }, on_event)
}

#[tauri::command]
fn terminal_write(ptys: State<Ptys>, id: u32, data: String) -> Result<(), String> {
    ptys.write(id, &data)
}

#[tauri::command]
fn terminal_ack(ptys: State<Ptys>, id: u32, bytes: usize) {
    ptys.ack(id, bytes)
}

#[tauri::command]
fn terminal_resize(ptys: State<Ptys>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    ptys.resize(id, cols, rows)
}

#[tauri::command]
fn terminal_kill(ptys: State<Ptys>, net: State<netproxy::NetProxy>, id: u32) {
    ptys.kill(id);
    net.close_pty(id);
}

/// Open another ContextGarden window, optionally on a page (`#/garden/<id>`).
/// Every window runs the same UI; its terminals live and die with it.
#[tauri::command]
fn new_window(app: AppHandle, hash: Option<String>) -> Result<(), String> {
    use std::sync::atomic::{AtomicU32, Ordering};
    static N: AtomicU32 = AtomicU32::new(0);
    let hash = hash.unwrap_or_default();
    if !(hash.is_empty() || hash.starts_with('#')) || hash.len() > 512 {
        return Err("invalid page".into());
    }
    let label = format!("win-{}", N.fetch_add(1, Ordering::SeqCst) + 1);
    let url = tauri::WebviewUrl::App(format!("index.html{hash}").into());
    tauri::WebviewWindowBuilder::new(&app, label, url)
        .title("ContextGarden")
        .inner_size(1280.0, 820.0)
        .min_inner_size(820.0, 560.0)
        .build()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// The manager -> worker links among a garden's agent terminals.
#[tauri::command]
fn get_links(store: State<Store>, id: String) -> Result<Vec<Link>, String> {
    Ok(store.garden(&id)?.links)
}

#[tauri::command]
fn set_links(store: State<Store>, id: String, links: Vec<Link>) -> Result<Vec<Link>, String> {
    let links = control::valid_links(links)?;
    store.update_garden(&id, |g| {
        g.links = links.clone();
        Ok(links)
    })
}

/// A window's answer to a `control-request` event (see control.rs).
#[tauri::command]
fn control_reply(control: State<Control>, id: u64, ok: bool, text: String) {
    control.reply(id, if ok { Ok(text) } else { Err(text) });
}

/// Control calls reach the rest of the app through the handle.
/// The proxy's view of the app: a garden's lists, and prompts through the windows.
struct AppNet(AppHandle);

impl netproxy::Env for AppNet {
    fn lists(&self, garden: &str) -> Vec<netrules::List> {
        self.0.state::<Store>().net().map(|c| c.garden_lists(garden).into_iter().cloned().collect()).unwrap_or_default()
    }
    fn ask(&self, prompt: &netproxy::Prompt) {
        let _ = self.0.emit("net-prompt", prompt);
    }
    fn done(&self, id: u64, allowed: Option<bool>) {
        let _ = self.0.emit("net-prompt-done", serde_json::json!({ "id": id, "allowed": allowed }));
    }
    fn activity(&self, a: &netproxy::Activity) {
        let _ = self.0.emit("net-activity", a);
    }
}

/// Connections agent terminals made through their proxies in this app run, oldest first.
#[tauri::command]
fn net_activity(net: State<netproxy::NetProxy>) -> Vec<netproxy::Activity> {
    net.activity()
}

/// The user's answer to a `net-prompt`: `accept_once`, `accept_add`, `decline_once`
/// or `decline_add`; the `_add` answers first add `entry` to list `list`.
#[tauri::command]
fn net_prompt_answer(
    store: State<Store>,
    net: State<netproxy::NetProxy>,
    id: u64,
    choice: String,
    list: Option<String>,
    entry: Option<String>,
) -> Result<netrules::NetConfig, String> {
    let (allow, add) = match choice.as_str() {
        "accept_once" => (true, false),
        "accept_add" => (true, true),
        "decline_once" => (false, false),
        "decline_add" => (false, true),
        other => return Err(format!("unknown answer '{other}'")),
    };
    let cfg = if add {
        let list = list.filter(|l| !l.is_empty()).ok_or("pick a list to add it to")?;
        let entry = entry.filter(|e| !e.trim().is_empty()).ok_or("enter the host, *.domain or IP range to add")?;
        store.update_net(|c| {
            let kind = c.lists.iter().find(|l| l.id == list).map(|l| l.kind).ok_or("that list no longer exists")?;
            if (kind == netrules::Kind::Allow) != allow {
                return Err(format!("that is {} list", if allow { "not an allow" } else { "not a deny" }));
            }
            c.add_entry(&list, &entry)?;
            Ok(c.clone())
        })?
    } else {
        store.net()?
    };
    net.answer(id, allow)?;
    Ok(cfg)
}

struct AppWorld(AppHandle);

impl control::World for AppWorld {
    fn links(&self, garden: &str) -> Vec<Link> {
        self.0.state::<Store>().garden(garden).map(|g| g.links).unwrap_or_default()
    }
    fn alive(&self, pty: u32) -> bool {
        self.0.state::<Ptys>().alive(pty)
    }
    fn saved(&self, garden: &str) -> Vec<(String, control::Term)> {
        let Ok(g) = self.0.state::<Store>().garden(garden) else { return vec![] };
        g.terminals
            .into_iter()
            .filter(|t| t.agent.is_some() || t.profile.is_some())
            .map(|t| {
                let term = control::Term {
                    garden: g.id.clone(),
                    title: t.title,
                    agent: t.agent,
                    account: t.profile,
                    cwd: t.cwd,
                    pty: 0,
                };
                (t.key, term)
            })
            .collect()
    }
    fn ask(&self, _key: &str, request: serde_json::Value) -> Result<String, String> {
        self.0.state::<Control>().wait_for(|id| {
            let mut request = request;
            request["id"] = id.into();
            let _ = self.0.emit("control-request", request);
        })
    }
}

pub fn run() {
    util::init_env();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            app.manage(Store::new(dir));
            app.manage(netproxy::NetProxy::new(
                std::sync::Arc::new(AppNet(app.handle().clone())),
                netproxy::PROMPT_TIMEOUT,
            ));
            let control = app.state::<Control>().inner().clone();
            if let Err(e) = control::start(control, std::sync::Arc::new(AppWorld(app.handle().clone()))) {
                eprintln!("agent control endpoint: {e}"); // terminals still work, just unlinked
            }
            Ok(())
        })
        .manage(Ptys::default())
        .manage(Control::default())
        .manage(Cloning::default())
        .manage(worktrees::Session::default())
        .manage(Entered::default())
        .invoke_handler(tauri::generate_handler![
            add_garden_plugins,
            new_window,
            get_links,
            set_links,
            control_reply,
            app_update,
            app_can_self_update,
            app_install_update,
            open_repo_page,
            profile_plugin_outdated,
            update_profile_plugin,
            release_skills,
            pin_profile_plugin,
            account_plugins,
            update_account_plugin,
            terminal_locations,
            clipboard_read,
            inspect_plugin_source,
            remove_garden_plugin,
            terminal_previews,
            clipboard_write,
            default_root,
            list_gardens,
            get_garden,
            plan_garden,
            create_garden,
            add_to_garden,
            retry_repos,
            profile_login,
            profile_plugin_version,
            install_profile_plugin,
            forget_garden,
            forget_missing_repos,
            forget_repos,
            resync_groups,
            rename_garden,
            recommend_skills,
            apply_skills,
            garden_stats,
            list_agents,
            list_profiles,
            add_profile,
            remove_profile,
            terminal_spawn,
            save_terminals,
            enter_garden,
            set_fresh_defaults,
            save_default,
            remove_default,
            terminal_write,
            terminal_resize,
            terminal_ack,
            terminal_kill,
            worktree_release,
            worktree_sweep,
            get_settings,
            net_config,
            net_set_garden_sandbox,
            net_set_garden_files,
            net_file_defaults,
            net_mode,
            net_agree_fallback,
            net_save_list,
            net_delete_list,
            net_reset_builtin,
            net_add_entry,
            net_prompt_answer,
            net_set_garden_lists,
            net_check,
            net_activity,
            set_settings,
        ])
        .build(tauri::generate_context!())
        .expect("failed to start ContextGarden");
    app.run(|app, event| {
        if let RunEvent::Exit = event {
            app.state::<Ptys>().kill_all();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "linux")]
    #[test]
    fn agent_terminals_start_only_inside_a_working_sandbox() {
        use sandbox::{Mode, Support};
        let s = |n: bool, l: bool| Support {
            namespace: if n { Ok(()) } else { Err("no userns".into()) },
            landlock: if l { Ok(()) } else { Err("no landlock".into()) },
        };
        assert_eq!(sandbox_mode_for(&s(true, true), false), Ok(Mode::Namespace));
        // The fallback needs the agreement: without it, refused with where to agree.
        let e = sandbox_mode_for(&s(false, true), false).unwrap_err();
        assert!(e.contains("Landlock fallback") && e.contains("Settings → Network"), "{e}");
        assert_eq!(sandbox_mode_for(&s(false, true), true), Ok(Mode::Landlock));
        // Neither works: refused even with an old agreement, with both reasons.
        let e = sandbox_mode_for(&s(false, false), true).unwrap_err();
        assert!(e.contains("do not start") && e.contains("no userns") && e.contains("no landlock"), "{e}");
    }

    #[test]
    fn first_prompt_skips_commands_and_unwraps_pastes() {
        let dir = std::env::temp_dir().join(format!("cg-prompt-{}", std::process::id()));
        let project = dir.join("projects/-x");
        std::fs::create_dir_all(&project).unwrap();
        let lines = [
            r#"{"type":"user","message":{"content":"<command-name>/chrome</command-name>"}}"#,
            r#"{"type":"user","isMeta":true,"message":{"content":"Base directory for this skill"}}"#,
            r#"{"type":"user","message":{"content":[{"type":"text","text":"\n<pasted_content id=\"a1\">\n# Task: check   the nightly\n</pasted_content>"}]}}"#,
        ];
        std::fs::write(project.join("abc-1.jsonl"), lines.join("\n")).unwrap();
        let got = claude_first_prompt(&dir, "abc-1");
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(got.as_deref(), Some("# Task: check the nightly"));
    }

    #[test]
    fn session_ids_are_checked_and_resumed_only_with_a_transcript() {
        assert!(valid_session("0f8e2c1a-1b2c-4d5e-8f90-123456789abc"));
        assert!(!valid_session("x; rm -rf ~"));
        let dir = std::env::temp_dir().join(format!("cg-session-{}", std::process::id()));
        let id = "0f8e2c1a-1b2c-4d5e-8f90-123456789abc";
        assert_eq!(agent_command("claude", "claude", &dir, Some(id), true, &[]), format!("claude --session-id {id}"));
        std::fs::create_dir_all(dir.join("projects/-tmp-x")).unwrap();
        std::fs::write(dir.join(format!("projects/-tmp-x/{id}.jsonl")), "{}").unwrap();
        assert_eq!(agent_command("claude", "claude", &dir, Some(id), true, &[]), format!("claude --resume {id}"));
        let net = format!("codex -c {CODEX_NETWORK}");
        assert_eq!(agent_command("codex", "codex", &dir, None, true, &[]), format!("{net} resume --last"));
        assert_eq!(agent_command("codex", "codex", &dir, None, false, &[]), net);
        // A launch line that picks the sandbox keeps Codex's own setting.
        let off = vec!["-c".to_string(), "sandbox_workspace_write.network_access=false".into()];
        assert_eq!(agent_command("codex", "codex", &dir, None, false, &off), "codex -c sandbox_workspace_write.network_access=false");
        let mode = vec!["--sandbox".to_string(), "read-only".into()];
        assert_eq!(agent_command("codex", "codex", &dir, None, true, &mode), "codex resume --last --sandbox read-only");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    #[cfg(unix)]
    fn startup_flags_are_quoted_and_session_flags_refused() {
        let flags = vec!["--chrome".to_string(), "--append-system-prompt".into(), "be brief; rm -rf ~ 'x'".into()];
        let cmd = agent_command("claude", "claude", Path::new("/nonexistent"), None, false, &flags);
        assert_eq!(cmd, r"claude --chrome --append-system-prompt 'be brief; rm -rf ~ '\''x'\'''");
        // The shell hands the agent exactly the three arguments, nothing runs.
        let args = cmd.strip_prefix("claude ").unwrap();
        let out = std::process::Command::new("sh").args(["-c", &format!("printf '%s|' {args}")]).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout), "--chrome|--append-system-prompt|be brief; rm -rf ~ 'x'|");
        assert!(check_flags(&["--resume=abc".into()]).is_err());
        assert!(check_flags(&["-c".into()]).is_err());
        assert!(check_flags(&["--model".into(), "opus".into()]).is_ok());
    }

    #[test]
    fn launch_env_is_parsed_and_app_variables_refused() {
        let env = parse_env(&["FOO=bar".into(), "EMPTY=".into(), "X=a=b c".into(), "".into()]).unwrap();
        assert_eq!(env, vec![("FOO".into(), "bar".into()), ("EMPTY".into(), "".into()), ("X".into(), "a=b c".into())]);
        assert!(parse_env(&["NOEQUALS".into()]).is_err());
        assert!(parse_env(&["1BAD=x".into()]).is_err());
        assert!(parse_env(&["BAD-NAME=x".into()]).is_err());
        let app = vec![("GREENHOUSE_BASE".to_string(), "/x".to_string())];
        assert!(check_env(&[("GREENHOUSE_BASE".into(), "y".into())], &app).is_err());
        assert!(check_env(&[("CLAUDE_CONFIG_DIR".into(), "y".into())], &app).is_err());
        assert!(check_env(&[("CG_TOKEN".into(), "y".into())], &app).is_err());
        assert!(check_env(&[("CONTEXT_GARDEN_MODE_SEEDBANK".into(), "y".into())], &app).is_err());
        assert!(check_env(&[("MAX_THINKING_TOKENS".into(), "8000".into())], &app).is_ok());
    }
}
