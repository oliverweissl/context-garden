//! App state on disk: gardens.json and profiles.json in the app data dir.
//! The app never deletes repositories; removing a garden only forgets it.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::util::atomic_write;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Repo {
    pub name: String,
    /// Absolute path on disk.
    pub path: String,
    #[serde(default)]
    pub url: Option<String>,
    /// Folder on disk this repo is a symlink to (simulated garden), if any.
    #[serde(default)]
    pub source: Option<String>,
    /// Group / org / folder it was pulled from, if any.
    #[serde(default)]
    pub group: Option<String>,
    /// pending | cloning | cloned | linked | local | failed
    pub status: String,
    #[serde(default)]
    pub error: Option<String>,
}

impl Repo {
    /// On disk and usable: cloned, linked, or there already.
    pub fn ready(&self) -> bool {
        matches!(self.status.as_str(), "cloned" | "linked" | "local")
    }

    /// Its folder still holds the repository. A deleted repo can leave a
    /// folder behind with nothing but the `.claude` settings the app wrote.
    pub fn on_disk(&self) -> bool {
        std::fs::read_dir(&self.path)
            .is_ok_and(|mut entries| entries.any(|e| e.is_ok_and(|e| e.file_name() != ".claude")))
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Garden {
    pub id: String,
    pub name: String,
    pub root: String,
    /// nested | flat
    pub layout: String,
    /// ssh | https
    pub protocol: String,
    #[serde(default)]
    pub repo_inputs: Vec<String>,
    #[serde(default)]
    pub group_inputs: Vec<String>,
    pub repos: Vec<Repo>,
    /// skill -> on | manual | off; empty until skills were chosen.
    #[serde(default)]
    pub skills: BTreeMap<String, String>,
    pub created_at: u64,
    /// Terminals open last time and recently closed ones, newest first, to resume.
    #[serde(default)]
    pub terminals: Vec<SavedTerminal>,
    /// Other people's Claude Code plugins (skills, agents, MCP) used in this garden.
    #[serde(default)]
    pub plugins: Vec<GardenPlugin>,
    /// Who manages whom among the garden's agent terminals (by terminal key).
    #[serde(default)]
    pub links: Vec<Link>,
    /// Terminals to spawn with a new conversation (`key` identifies the default,
    /// not a running terminal).
    #[serde(default)]
    pub defaults: Vec<SavedTerminal>,
    /// Spawn `defaults` when the garden is first opened in an app run.
    #[serde(default)]
    pub fresh_defaults: bool,
}

impl Garden {
    /// First opening in an app run: the defaults to spawn fresh, none when that is off.
    /// Their terminals from last time are no longer "open last time"; those with a
    /// conversation stay resumable as closed ones, the rest are dropped. The second
    /// list is what was replaced, so its worktrees can be released.
    pub fn start_fresh(&mut self, used: impl Fn(&SavedTerminal) -> bool) -> (Vec<SavedTerminal>, Vec<SavedTerminal>) {
        if !self.fresh_defaults || self.defaults.is_empty() {
            return (vec![], vec![]);
        }
        let mut replaced = vec![];
        for mut t in std::mem::take(&mut self.terminals) {
            let old = t.open && t.preset.as_ref().is_some_and(|p| self.defaults.iter().any(|d| &d.key == p));
            if old {
                t.open = false;
                replaced.push(t.clone());
            }
            if !old || used(&t) {
                self.terminals.push(t);
            }
        }
        (self.defaults.clone(), replaced)
    }
}

/// `manager` may prompt and read `worker`; `worker` may report back to `manager`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Link {
    pub manager: String,
    pub worker: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct GardenPlugin {
    /// <plugin>@<marketplace>, as Claude Code names it.
    pub id: String,
    /// What `claude plugin marketplace add` takes: owner/repo, a git URL or a folder.
    pub source: String,
    #[serde(default)]
    pub description: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SavedTerminal {
    pub key: String,
    pub title: String,
    pub cwd: String,
    #[serde(default)]
    pub cwd_label: String,
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub profile: Option<String>,
    /// Agent session id (Claude Code), so this pane resumes its own conversation.
    #[serde(default)]
    pub session: Option<String>,
    /// Startup flags the agent was launched with, e.g. ["--chrome"].
    #[serde(default)]
    pub flags: Vec<String>,
    /// Environment variables (`NAME=value`) the agent was launched with.
    #[serde(default)]
    pub env: Vec<String>,
    /// Agent worktree the pane works in (under `<garden>/.worktrees`), if any.
    #[serde(default)]
    pub worktree: Option<String>,
    /// Key of the garden default this terminal is, if any.
    #[serde(default)]
    pub preset: Option<String>,
    /// Still open when the app last saw it.
    #[serde(default)]
    pub open: bool,
    #[serde(default)]
    pub used_at: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Profile {
    pub id: String,
    pub name: String,
    /// claude | codex
    pub agent: String,
    /// Config dir the agent CLI keeps its login, settings and transcripts in.
    pub dir: String,
    /// Badge shown on this account's terminals: a short symbol and a color.
    #[serde(default)]
    pub icon: String,
    #[serde(default)]
    pub color: String,
}

/// App-wide settings (settings.json).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Settings {
    /// Agent terminals on a repo work in their own git worktree.
    #[serde(default = "yes")]
    pub worktrees: bool,
}

fn yes() -> bool {
    true
}

impl Default for Settings {
    fn default() -> Self {
        Settings { worktrees: true }
    }
}

#[derive(Default, Serialize, Deserialize)]
struct GardenFile {
    #[serde(default)]
    gardens: Vec<Garden>,
}

#[derive(Default, Serialize, Deserialize)]
struct ProfileFile {
    #[serde(default)]
    profiles: Vec<Profile>,
}

pub struct Store {
    pub dir: PathBuf,
    lock: Mutex<()>,
    /// network.json as loaded once and changed only through the app, and the file's
    /// text as the app last read or wrote it (None: no file). Agent terminals can write
    /// the file; the proxy keeps deciding with these rules (`net_file_changed`).
    net: Mutex<Option<NetState>>,
}

/// The rules the app uses, and network.json's text when the app last read or wrote it.
type NetState = (crate::netrules::NetConfig, Option<String>);

fn read_json<T: Default + for<'de> Deserialize<'de>>(path: &Path) -> Result<T, String> {
    match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text)
            .map_err(|e| format!("{} is not valid JSON ({e}); fix or move it", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
        Err(e) => Err(e.to_string()),
    }
}

impl Store {
    pub fn new(dir: PathBuf) -> Self {
        Store { dir, lock: Mutex::new(()), net: Mutex::new(None) }
    }

    fn gardens_path(&self) -> PathBuf {
        self.dir.join("gardens.json")
    }

    fn profiles_path(&self) -> PathBuf {
        self.dir.join("profiles.json")
    }

    pub fn gardens(&self) -> Result<Vec<Garden>, String> {
        let _g = self.lock.lock().unwrap();
        Ok(read_json::<GardenFile>(&self.gardens_path())?.gardens)
    }

    pub fn garden(&self, id: &str) -> Result<Garden, String> {
        self.gardens()?
            .into_iter()
            .find(|g| g.id == id)
            .ok_or_else(|| format!("no garden '{id}'"))
    }

    /// Read-modify-write under the lock.
    pub fn update_gardens<R>(
        &self,
        f: impl FnOnce(&mut Vec<Garden>) -> Result<R, String>,
    ) -> Result<R, String> {
        let _g = self.lock.lock().unwrap();
        let mut file: GardenFile = read_json(&self.gardens_path())?;
        let out = f(&mut file.gardens)?;
        let text = serde_json::to_string_pretty(&file).map_err(|e| e.to_string())?;
        atomic_write(&self.gardens_path(), &(text + "\n"))?;
        Ok(out)
    }

    pub fn update_garden<R>(
        &self,
        id: &str,
        f: impl FnOnce(&mut Garden) -> Result<R, String>,
    ) -> Result<R, String> {
        self.update_gardens(|all| {
            let g = all
                .iter_mut()
                .find(|g| g.id == id)
                .ok_or_else(|| format!("no garden '{id}'"))?;
            f(g)
        })
    }

    pub fn settings(&self) -> Result<Settings, String> {
        let _g = self.lock.lock().unwrap();
        read_json(&self.dir.join("settings.json"))
    }

    pub fn set_settings(&self, settings: &Settings) -> Result<(), String> {
        let _g = self.lock.lock().unwrap();
        let text = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
        atomic_write(&self.dir.join("settings.json"), &(text + "\n"))
    }

    /// The network rules held in memory, loaded from network.json the first time.
    fn net_state(&self) -> Result<std::sync::MutexGuard<'_, Option<NetState>>, String> {
        let mut state = self.net.lock().unwrap();
        if state.is_none() {
            let path = self.dir.join("network.json");
            let text = match std::fs::read_to_string(&path) {
                Ok(t) => Some(t),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                Err(e) => return Err(e.to_string()),
            };
            let mut c: crate::netrules::NetConfig = match &text {
                Some(t) => serde_json::from_str(t)
                    .map_err(|e| format!("{} is not valid JSON ({e}); fix or move it", path.display()))?,
                None => Default::default(),
            };
            c.ensure_builtin();
            let mut text = text;
            let ids: Vec<String> = read_json::<GardenFile>(&self.gardens_path())
                .map(|f| f.gardens.into_iter().map(|g| g.id).collect())
                .unwrap_or_default();
            if c.migrate(&ids) {
                let t = serde_json::to_string_pretty(&c).map_err(|e| e.to_string())? + "\n";
                atomic_write(&path, &t)?;
                text = Some(t);
            }
            *state = Some((c, text));
        }
        Ok(state)
    }

    /// Network rules; the built-in list is always there.
    pub fn net(&self) -> Result<crate::netrules::NetConfig, String> {
        let _g = self.lock.lock().unwrap();
        Ok(self.net_state()?.as_ref().unwrap().0.clone())
    }

    /// Change the network rules and write network.json.
    pub fn update_net<R>(
        &self,
        f: impl FnOnce(&mut crate::netrules::NetConfig) -> Result<R, String>,
    ) -> Result<R, String> {
        let _g = self.lock.lock().unwrap();
        let mut state = self.net_state()?;
        let mut c = state.as_ref().unwrap().0.clone();
        let out = f(&mut c)?;
        let text = serde_json::to_string_pretty(&c).map_err(|e| e.to_string())? + "\n";
        atomic_write(&self.dir.join("network.json"), &text)?;
        *state = Some((c, Some(text)));
        Ok(out)
    }

    /// network.json was changed by something other than the app since the app read
    /// or wrote it. The app keeps using its own rules; saving writes them back.
    pub fn net_file_changed(&self) -> Result<bool, String> {
        let _g = self.lock.lock().unwrap();
        let state = self.net_state()?;
        let now = std::fs::read_to_string(self.dir.join("network.json")).ok();
        Ok(now != state.as_ref().unwrap().1)
    }

    pub fn profiles(&self) -> Result<Vec<Profile>, String> {
        let _g = self.lock.lock().unwrap();
        Ok(read_json::<ProfileFile>(&self.profiles_path())?.profiles)
    }

    pub fn update_profiles<R>(
        &self,
        f: impl FnOnce(&mut Vec<Profile>) -> Result<R, String>,
    ) -> Result<R, String> {
        let _g = self.lock.lock().unwrap();
        let mut file: ProfileFile = read_json(&self.profiles_path())?;
        let out = f(&mut file.profiles)?;
        let text = serde_json::to_string_pretty(&file).map_err(|e| e.to_string())?;
        atomic_write(&self.profiles_path(), &(text + "\n"))?;
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn garden(fresh: bool) -> Garden {
        // An older file without the new fields still loads.
        let mut g: Garden = serde_json::from_value(serde_json::json!({
            "id": "g", "name": "g", "root": "/g", "layout": "flat", "protocol": "ssh", "repos": [], "created_at": 0,
            "terminals": [
                { "key": "used", "title": "A", "cwd": "/g", "preset": "d", "open": true },
                { "key": "unused", "title": "A", "cwd": "/g", "preset": "d", "open": true },
                { "key": "other", "title": "B", "cwd": "/g", "open": true },
            ],
        }))
        .unwrap();
        assert!(!g.fresh_defaults && g.defaults.is_empty());
        g.fresh_defaults = fresh;
        g.defaults = vec![serde_json::from_value(serde_json::json!({ "key": "d", "title": "A", "cwd": "/g" })).unwrap()];
        g
    }

    #[test]
    fn fresh_defaults_replace_their_old_terminals_and_leave_the_rest() {
        let mut g = garden(true);
        let (fresh, replaced) = g.start_fresh(|t| t.key != "unused");
        assert_eq!(fresh.iter().map(|t| t.key.as_str()).collect::<Vec<_>>(), ["d"]);
        assert_eq!(replaced.len(), 2);
        let left: Vec<_> = g.terminals.iter().map(|t| (t.key.as_str(), t.open)).collect();
        assert_eq!(left, [("used", false), ("other", true)]);
    }

    #[test]
    fn network_rules_changed_behind_the_apps_back_are_ignored_and_noticed() {
        let dir = std::env::temp_dir().join(format!("cg-store-net-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let s = Store::new(dir.clone());
        assert!(!s.net().unwrap().is_sandboxed("g") && !s.net_file_changed().unwrap());
        s.update_net(|c| {
            c.set_sandboxed("g", true);
            Ok(())
        })
        .unwrap();
        assert!(!s.net_file_changed().unwrap());
        // Something else (an agent in a terminal) rewrites the file.
        std::fs::write(dir.join("network.json"), r#"{"sandboxed": [], "lists": [{"id": "x", "name": "x", "kind": "allow", "entries": ["0.0.0.0/0"]}]}"#).unwrap();
        assert!(s.net_file_changed().unwrap());
        let c = s.net().unwrap();
        assert!(c.is_sandboxed("g") && !c.lists.iter().any(|l| l.id == "x"), "still the app's rules");
        // The next change through the app writes its own rules back.
        s.update_net(|_| Ok(())).unwrap();
        assert!(!s.net_file_changed().unwrap());
        assert!(!std::fs::read_to_string(dir.join("network.json")).unwrap().contains("0.0.0.0/0"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_old_app_wide_switch_turns_on_the_sandbox_of_every_garden() {
        let dir = std::env::temp_dir().join(format!("cg-store-migrate-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("network.json"), r#"{"enabled": true}"#).unwrap();
        let g = |id: &str| serde_json::json!({ "id": id, "name": id, "root": "/x", "layout": "flat", "protocol": "ssh", "repos": [], "created_at": 0 });
        std::fs::write(dir.join("gardens.json"), serde_json::json!({ "gardens": [g("a"), g("b")] }).to_string()).unwrap();
        let s = Store::new(dir.clone());
        let c = s.net().unwrap();
        assert!(c.is_sandboxed("a") && c.is_sandboxed("b"));
        assert!(!s.net_file_changed().unwrap(), "written back by the app");
        assert!(!std::fs::read_to_string(dir.join("network.json")).unwrap().contains("enabled"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn nothing_changes_while_fresh_defaults_are_off() {
        let mut g = garden(false);
        assert!(g.start_fresh(|_| false).0.is_empty());
        assert!(g.terminals.len() == 3 && g.terminals.iter().all(|t| t.open));
    }
}
