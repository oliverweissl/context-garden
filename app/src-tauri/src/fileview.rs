//! What an agent terminal's sandbox lets it see of the filesystem (docs/sandbox-design.md,
//! option A). Computed by the app when a sandboxed agent terminal starts and handed to the
//! OS sandbox (sandbox.rs on Linux, seatbelt.rs on macOS):
//!
//! - **writable**: the garden's folders, the agent's own config, temp, tool caches;
//! - **hidden**: the app's data, other accounts' logins, credentials, the session's
//!   runtime sockets (D-Bus, systemd, Wayland, the SSH agent) and X11, so nothing inside
//!   can change the sandbox's rules or start programs outside it;
//! - **read only inside writable folders**: each repo's `.git/hooks` and `.git/config`,
//!   so an agent cannot plant a hook (or point `core.hooksPath` at one) that the user's
//!   own git would run later, outside the sandbox;
//! - everything else: read only.
//!
//! A path in both lists is writable; a writable path beneath a hidden one stays reachable
//! (an account's config dir inside the app's data dir). Plain std, so every OS tests it.

use std::path::{Path, PathBuf};

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct View {
    pub writable: Vec<PathBuf>,
    pub hidden: Vec<PathBuf>,
    /// Read only again beneath a writable path.
    pub readonly: Vec<PathBuf>,
}

/// Tool caches and agent state in the home folder, writable by default.
pub const WRITABLE_HOME: &[&str] = &[
    ".cache",
    ".npm",
    ".cargo/registry",
    ".cargo/git",
    "go/pkg/mod",
    ".m2/repository",
    ".gradle/caches",
    ".local/share/pnpm",
    ".yarn/berry/cache",
    ".bun/install/cache",
    ".local/state/claude",
    ".local/share/claude",
    #[cfg(target_os = "macos")]
    "Library/Caches",
];

/// Credentials, keys and browser profiles in the home folder, hidden by default.
pub const HIDDEN_HOME: &[&str] = &[
    ".ssh",
    ".gnupg",
    ".aws",
    ".azure",
    ".config/gcloud",
    ".config/gh",
    ".kube",
    ".docker",
    ".netrc",
    ".git-credentials",
    ".password-store",
    ".local/share/keyrings",
    ".mozilla",
    ".config/google-chrome",
    ".config/chromium",
    ".config/BraveSoftware",
    "snap/firefox",
    #[cfg(target_os = "macos")]
    "Library/Keychains",
    #[cfg(target_os = "macos")]
    "Library/Application Support/Google",
    #[cfg(target_os = "macos")]
    "Library/Application Support/Firefox",
    #[cfg(target_os = "macos")]
    "Library/Application Support/BraveSoftware",
    #[cfg(target_os = "macos")]
    "Library/Safari",
    #[cfg(target_os = "macos")]
    "Library/Cookies",
    #[cfg(target_os = "macos")]
    "Library/Messages",
    #[cfg(target_os = "macos")]
    "Library/Mail",
];

/// Temp folders outside the home folder, writable.
#[cfg(not(target_os = "macos"))]
const WRITABLE_SYSTEM: &[&str] = &["/tmp", "/var/tmp", "/dev/shm"];
#[cfg(target_os = "macos")]
const WRITABLE_SYSTEM: &[&str] = &["/private/tmp", "/private/var/tmp"];

/// Sockets outside the home folder that reach programs outside the sandbox, hidden.
#[cfg(not(target_os = "macos"))]
const HIDDEN_SYSTEM: &[&str] = &["/tmp/.X11-unix"];
#[cfg(target_os = "macos")]
const HIDDEN_SYSTEM: &[&str] = &[];

/// What a view is built from.
#[derive(Default)]
pub struct Inputs {
    pub home: PathBuf,
    /// The app's data dir: its rules, gardens and settings.
    pub app_dir: PathBuf,
    /// The garden's folders (root, repos, worktrees).
    pub folders: Vec<PathBuf>,
    /// The terminal's agent config (dir, and for Claude's default login ~/.claude.json).
    pub agent: Vec<PathBuf>,
    /// Every other account's config: hidden.
    pub other_agents: Vec<PathBuf>,
    /// The OS temp dir (macOS: per user, under /var/folders).
    pub temp: PathBuf,
    /// $XDG_RUNTIME_DIR (Linux): the session's sockets.
    pub runtime: Option<PathBuf>,
    /// The garden's own additions.
    pub extra_writable: Vec<PathBuf>,
    pub extra_hidden: Vec<PathBuf>,
    /// Default hidden paths the garden shows anyway (a path and what is beneath it).
    pub visible: Vec<PathBuf>,
    /// Read only beneath the writable paths (the repos' hooks and git config).
    pub readonly: Vec<PathBuf>,
}

/// The built-in lists as shown in Settings (home folder as ~).
pub fn defaults() -> (Vec<String>, Vec<String>) {
    let mut w: Vec<String> = WRITABLE_HOME.iter().map(|p| format!("~/{p}")).collect();
    w.extend(WRITABLE_SYSTEM.iter().map(|p| p.to_string()));
    let mut h: Vec<String> = HIDDEN_HOME.iter().map(|p| format!("~/{p}")).collect();
    h.extend(HIDDEN_SYSTEM.iter().map(|p| p.to_string()));
    #[cfg(not(target_os = "macos"))]
    h.push("$XDG_RUNTIME_DIR".into());
    (w, h)
}

impl View {
    /// The view for one terminal: existing paths only, resolved (symlinks, /var →
    /// /private/var), without duplicates.
    pub fn build(i: &Inputs) -> View {
        let real = |p: &Path| std::fs::canonicalize(p).ok();
        let mut writable: Vec<PathBuf> = i.folders.iter().chain(&i.agent).cloned().collect();
        writable.extend(WRITABLE_HOME.iter().map(|p| i.home.join(p)));
        writable.extend(WRITABLE_SYSTEM.iter().map(PathBuf::from));
        writable.push(i.temp.clone());
        #[cfg(target_os = "macos")]
        if let Some(p) = i.temp.parent() {
            // /var/folders/xx/yyyy/T: its parent also holds the per-user cache (C).
            writable.push(p.to_path_buf());
        }
        writable.extend(i.extra_writable.iter().cloned());
        let mut hidden: Vec<PathBuf> = vec![i.app_dir.clone()];
        hidden.extend(i.other_agents.iter().cloned());
        hidden.extend(HIDDEN_HOME.iter().map(|p| i.home.join(p)));
        hidden.extend(HIDDEN_SYSTEM.iter().map(PathBuf::from));
        hidden.extend(i.runtime.iter().cloned());
        let visible: Vec<PathBuf> = i.visible.iter().filter_map(|p| real(p)).collect();
        let hidden: Vec<PathBuf> = hidden
            .into_iter()
            .filter(|p| !visible.iter().any(|v| p.starts_with(v) || real(p).is_some_and(|r| r.starts_with(v))))
            .chain(i.extra_hidden.iter().cloned())
            .collect();
        let clean = |list: Vec<PathBuf>| -> Vec<PathBuf> {
            let mut out: Vec<PathBuf> = vec![];
            for p in list.iter().filter_map(|p| real(p)) {
                if !out.contains(&p) {
                    out.push(p);
                }
            }
            out
        };
        let writable = clean(writable);
        let hidden = clean(hidden).into_iter().filter(|p| !writable.contains(p)).collect();
        let readonly = clean(i.readonly.clone()).into_iter().filter(|p| writable.iter().any(|w| p.starts_with(w) && p != w)).collect();
        View { writable, hidden, readonly }
    }

    /// One argument for the sandbox helper: a line per path, "w\t" or "h\t" first.
    pub fn encode(&self) -> Result<String, String> {
        let mut out = String::new();
        for (tag, list) in [("w", &self.writable), ("h", &self.hidden), ("r", &self.readonly)] {
            for p in list {
                let s = p.to_str().ok_or_else(|| format!("{}: not UTF-8", p.display()))?;
                if s.contains('\n') {
                    return Err(format!("{s:?}: a path with a line break cannot be sandboxed"));
                }
                out.push_str(&format!("{tag}\t{s}\n"));
            }
        }
        Ok(out)
    }

    pub fn decode(s: &str) -> Result<View, String> {
        let mut v = View::default();
        for line in s.lines().filter(|l| !l.is_empty()) {
            match line.split_once('\t') {
                Some(("w", p)) => v.writable.push(p.into()),
                Some(("h", p)) => v.hidden.push(p.into()),
                Some(("r", p)) => v.readonly.push(p.into()),
                _ => return Err(format!("bad file view line {line:?}")),
            }
        }
        Ok(v)
    }

    /// Every rule in the order to apply it: shallower paths first, so a deeper rule
    /// (a hidden folder in a writable one, or the reverse) ends up on top.
    pub fn ordered(&self) -> Vec<(&Path, Rule)> {
        let mut all: Vec<(&Path, Rule)> = self.writable.iter().map(|p| (p.as_path(), Rule::Writable))
            .chain(self.hidden.iter().map(|p| (p.as_path(), Rule::Hidden)))
            .chain(self.readonly.iter().map(|p| (p.as_path(), Rule::ReadOnly)))
            .collect();
        all.sort_by_key(|(p, _)| p.components().count());
        all
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Rule {
    Writable,
    Hidden,
    ReadOnly,
}

/// The paths git runs code from for the repos in `folders` (`.git/hooks`, which is
/// created when missing so an agent cannot create it, and `.git/config`).
pub fn git_guards(folders: &[PathBuf]) -> Vec<PathBuf> {
    let mut out = vec![];
    for f in folders {
        let git = f.join(".git");
        if !git.is_dir() {
            continue;
        }
        let hooks = git.join("hooks");
        let _ = std::fs::create_dir_all(&hooks);
        out.push(hooks);
        out.push(git.join("config"));
    }
    out
}

/// Paths a user typed: one per line, ~ for the home folder, absolute only.
pub fn parse_paths(lines: &[String], home: &Path) -> Result<Vec<PathBuf>, String> {
    lines
        .iter()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .map(|l| {
            let p = match l.strip_prefix("~/") {
                Some(rest) => home.join(rest),
                None if l == "~" => home.to_path_buf(),
                None => PathBuf::from(l),
            };
            if p.is_absolute() && !l.contains('\n') {
                Ok(p)
            } else {
                Err(format!("{l}: give a full path (or one starting with ~/)"))
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Scratch(PathBuf);
    impl Scratch {
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn tree() -> (Scratch, Inputs) {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static N: AtomicUsize = AtomicUsize::new(0);
        let t = Scratch(std::env::temp_dir().join(format!("cg-fileview-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed))));
        let home = t.path().join("home");
        for d in ["garden/repo", ".ssh", ".cache", "app/profiles/claude-a", "app/profiles/claude-b", ".claude", "notes"] {
            std::fs::create_dir_all(home.join(d)).unwrap();
        }
        std::fs::write(home.join(".netrc"), "x").unwrap();
        std::fs::write(home.join(".claude.json"), "{}").unwrap();
        let i = Inputs {
            home: home.clone(),
            app_dir: home.join("app"),
            folders: vec![home.join("garden")],
            agent: vec![home.join("app/profiles/claude-a")],
            other_agents: vec![home.join("app/profiles/claude-b"), home.join(".claude"), home.join(".claude.json"), home.join(".codex")],
            temp: t.path().join("tmp"),
            ..Default::default()
        };
        std::fs::create_dir_all(&i.temp).unwrap();
        (t, i)
    }

    #[test]
    fn the_garden_the_agent_and_caches_are_writable_secrets_and_the_app_hidden() {
        let (_t, i) = tree();
        let v = View::build(&i);
        let h = std::fs::canonicalize(&i.home).unwrap();
        for p in ["garden", "app/profiles/claude-a", ".cache"] {
            assert!(v.writable.contains(&h.join(p)), "{p} writable: {v:?}");
        }
        for p in ["app", ".ssh", ".netrc", "app/profiles/claude-b", ".claude", ".claude.json"] {
            assert!(v.hidden.contains(&h.join(p)), "{p} hidden: {v:?}");
        }
        // Missing paths are left out; the rest of home is neither (read only).
        assert!(!v.hidden.iter().chain(&v.writable).any(|p| p.ends_with(".codex") || p.ends_with("notes")));
        // The account dir inside the hidden app dir is applied after it.
        let order: Vec<_> = v.ordered().into_iter().map(|(p, _)| p.to_path_buf()).collect();
        assert!(v.readonly.is_empty());
        let pos = |s: &str| order.iter().position(|p| *p == h.join(s)).unwrap();
        assert!(pos("app") < pos("app/profiles/claude-a"));
    }

    #[test]
    fn a_garden_adds_and_shows_paths_and_writable_wins() {
        let (_t, mut i) = tree();
        i.extra_writable = vec![i.home.join("notes")];
        i.extra_hidden = vec![i.home.join("garden/repo")];
        i.visible = vec![i.home.join(".ssh")];
        i.other_agents.push(i.home.join("garden"));
        let v = View::build(&i);
        let h = std::fs::canonicalize(&i.home).unwrap();
        assert!(v.writable.contains(&h.join("notes")));
        assert!(v.hidden.contains(&h.join("garden/repo")));
        assert!(!v.hidden.contains(&h.join(".ssh")), "shown anyway");
        assert!(!v.hidden.contains(&h.join("garden")), "writable wins");
    }

    #[test]
    fn the_view_round_trips_and_refuses_line_breaks() {
        let v = View { writable: vec!["/a b".into(), "/c".into()], hidden: vec!["/d\te".into()], readonly: vec!["/c/.git/hooks".into()] };
        assert_eq!(View::decode(&v.encode().unwrap()).unwrap(), v);
        assert!(View { writable: vec!["/a\nb".into()], ..Default::default() }.encode().is_err());
        assert!(View::decode("x\t/a").is_err());
    }

    #[test]
    fn the_repos_hooks_and_git_config_are_read_only_inside_the_writable_garden() {
        let (_t, mut i) = tree();
        let repo = i.home.join("garden/repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        std::fs::write(repo.join(".git/config"), "").unwrap();
        i.readonly = git_guards(&[repo.clone(), i.home.join("notes")]);
        assert!(repo.join(".git/hooks").is_dir(), "made so an agent cannot make it");
        i.readonly.push(i.home.join("notes/x"));
        let v = View::build(&i);
        let r = std::fs::canonicalize(&repo).unwrap();
        assert_eq!(v.readonly, [r.join(".git/hooks"), r.join(".git/config")], "only beneath writable paths");
        let order = v.ordered();
        let pos = |p: &Path| order.iter().position(|(q, _)| *q == p).unwrap();
        assert!(pos(&std::fs::canonicalize(i.home.join("garden")).unwrap()) < pos(&r.join(".git/hooks")));
    }

    #[test]
    fn typed_paths_expand_the_home_folder_and_must_be_absolute() {
        let home = Path::new("/home/u");
        let p = parse_paths(&["~/x".into(), " /opt/y ".into(), "".into()], home).unwrap();
        assert_eq!(p, [PathBuf::from("/home/u/x"), PathBuf::from("/opt/y")]);
        assert!(parse_paths(&["rel/x".into()], home).is_err());
    }
}
