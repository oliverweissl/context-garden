//! Update checks without an HTTP client: `git ls-remote` against the public
//! repository tells the latest commit on main (what accounts install the
//! skills from) and the release tags (what the app is built from).

use serde::Serialize;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::util::run;

pub const REPO: &str = "https://github.com/oliverweissl/context-garden";

/// Public half of the updater signing key (`npx tauri signer generate`); the private half is
/// the `TAURI_SIGNING_PRIVATE_KEY` secret of the release workflow. Empty until the owner has
/// generated one: the app then still shows new releases but opens the release page instead of
/// installing them. Updates are only installed when their signature verifies against this key.
pub const UPDATER_PUBKEY: &str = "";

/// `latest.json` that tauri-action attaches to each published release.
pub const UPDATER_ENDPOINT: &str = "https://github.com/oliverweissl/context-garden/releases/latest/download/latest.json";

/// (commit, ref name) pairs of the repository.
type Refs = Vec<(String, String)>;

/// Cached for 10 minutes: every account card asks.
static REFS: Mutex<Option<(Instant, Refs)>> = Mutex::new(None);

fn refs() -> Result<Refs, String> {
    let mut cache = REFS.lock().unwrap();
    if let Some((at, refs)) = cache.as_ref() {
        if at.elapsed() < Duration::from_secs(600) {
            return Ok(refs.clone());
        }
    }
    // Releases are tagged 0.3.0 or v0.4.0; both count.
    let out = run("git", &["ls-remote", REPO, "refs/heads/main", "refs/tags/*"], None)
        .map_err(|e| format!("could not reach GitHub: {e}"))?;
    let refs: Refs = out
        .lines()
        .filter_map(|l| l.split_once('\t'))
        .map(|(sha, name)| (sha.to_string(), name.trim_end_matches("^{}").to_string()))
        .collect();
    *cache = Some((Instant::now(), refs.clone()));
    Ok(refs)
}

/// The tag of release `version` (tagged `0.7.0` or `v0.7.0`) and the commit it points at.
pub fn release_tag(version: &str) -> Result<Option<(String, String)>, String> {
    Ok(release_in(version, &refs()?))
}

fn release_in(version: &str, refs: &Refs) -> Option<(String, String)> {
    [version.to_string(), format!("v{version}")].into_iter().find_map(|tag| {
        let name = format!("refs/tags/{tag}");
        // An annotated tag is listed twice, its peeled commit (`^{}`) last.
        refs.iter().rev().find(|(_, n)| *n == name).map(|(sha, _)| (tag, sha.clone()))
    })
}

/// Latest commit on main.
pub fn main_commit() -> Result<String, String> {
    refs()?
        .into_iter()
        .find(|(_, name)| name == "refs/heads/main")
        .map(|(sha, _)| sha)
        .ok_or_else(|| "main not found".into())
}

fn parse(version: &str) -> Option<Vec<u64>> {
    let core = version.trim_start_matches('v').split(['-', '+']).next()?;
    core.split('.').map(|p| p.parse().ok()).collect()
}

#[derive(Serialize, Clone)]
pub struct AppRelease {
    pub version: String,
    pub url: String,
}

/// The newest release tag above `current`, if any.
pub fn newer_release(current: &str) -> Result<Option<AppRelease>, String> {
    Ok(newest_above(current, refs()?.iter().filter_map(|(_, n)| n.strip_prefix("refs/tags/"))))
}

fn newest_above<'a>(current: &str, tags: impl Iterator<Item = &'a str>) -> Option<AppRelease> {
    let now = parse(current)?;
    // A pre-release (1.2.0-rc1) is older than its release (1.2.0).
    let pre = current.contains('-');
    // Pre-releases (v1.2.0-rc1) are not offered.
    tags.filter(|t| !t.contains('-'))
        .filter_map(|t| parse(t).map(|v| (v, t)))
        .filter(|(v, _)| *v > now || pre && *v == now)
        .max()
        .map(|(_, tag)| AppRelease {
            version: tag.trim_start_matches('v').to_string(),
            url: format!("{REPO}/releases/tag/{tag}"),
        })
}

/// Open a page of this repository in the browser; nothing else may be opened.
pub fn open_repo_page(url: &str) -> Result<(), String> {
    let ok = url.strip_prefix(REPO).is_some_and(|rest| rest.starts_with('/'))
        && url.chars().all(|c| c.is_ascii_alphanumeric() || "-_./:".contains(c));
    if !ok {
        return Err("only pages of the context-garden repository can be opened".into());
    }
    let (program, args): (&str, Vec<&str>) = if cfg!(target_os = "macos") {
        ("open", vec![url])
    } else if cfg!(windows) {
        ("cmd", vec!["/C", "start", "", url])
    } else {
        ("xdg-open", vec![url])
    };
    let mut cmd = std::process::Command::new(program);
    crate::util::no_window(&mut cmd);
    cmd.args(args)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("could not open the browser: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_release_tag_and_its_commit() {
        let refs: Refs = vec![
            ("m".into(), "refs/heads/main".into()),
            ("obj".into(), "refs/tags/v0.8.0".into()),
            ("peeled".into(), "refs/tags/v0.8.0".into()),
            ("c3".into(), "refs/tags/0.7.0".into()),
        ];
        assert_eq!(release_in("0.7.0", &refs), Some(("0.7.0".into(), "c3".into())));
        assert_eq!(release_in("0.8.0", &refs), Some(("v0.8.0".into(), "peeled".into())));
        assert_eq!(release_in("0.9.0", &refs), None);
    }

    #[test]
    fn picks_the_newest_higher_tag() {
        let tags = ["0.3.1", "v0.4.0", "0.4.2", "v0.4.10", "v0.5.0-rc1", "not-a-version"];
        let r = newest_above("0.4.0", tags.iter().copied()).unwrap();
        assert_eq!(r.version, "0.4.10");
        assert_eq!(r.url, format!("{REPO}/releases/tag/v0.4.10"));
        assert!(newest_above("0.4.10", tags.iter().copied()).is_none());
        // A release candidate is offered its release.
        assert_eq!(newest_above("0.4.10-rc1", tags.iter().copied()).unwrap().version, "0.4.10");
        assert!(newest_above("0.5.0-rc1", tags.iter().copied()).is_none());
    }

    #[test]
    fn opens_only_repository_pages() {
        assert!(open_repo_page("https://example.com/x").is_err());
        assert!(open_repo_page(&format!("{REPO}-evil/releases")).is_err());
        assert!(open_repo_page(&format!("{REPO}/releases/tag/v1;rm")).is_err());
    }
}
