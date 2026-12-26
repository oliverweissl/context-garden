# Agent sandbox beyond the network: design (proposal)

Status: **option A implemented for Linux and macOS** (2026-12-26; section 8 says what was built and which defaults were chosen). Windows follows with its sandbox user (network design 3.3). Option B stays a possible later step. Follows the network security layer (#81, [network-security-design.md](network-security-design.md)), which this extends from the network to files and processes.

## 1. Goal

An agent environment that is as close to air-gapped as a desktop app can make it:

1. **Network:** no traffic leaves an agent terminal unless the user allowed it (done in #81: OS sandbox + per-terminal proxy + lists + prompt; nothing allowed by default since #111).
2. **Files:** an agent can change only what its task needs (the garden's folders, its own agent config, temp and tool caches) and cannot read secrets it has no business reading (SSH keys, cloud credentials, browser profiles, other accounts' tokens).
3. **Control plane:** nothing inside the sandbox can change the rules that govern it: the app's files (`network.json`, `gardens.json`, `settings.json`), or anything the user's own unsandboxed programs later run.
4. **Visible:** what was blocked is shown, like the network activity log (#111).

## 2. Why the network sandbox alone is not enough

Today the sandbox gives agents the same view of the filesystem as the user (network design, section 2). That leaves three ways around the network rules, found by reading the code (not exploited):

| Hole | How | Today |
|---|---|---|
| **Rules file** | Write `network.json` (an allow list with `0.0.0.0/0`, or the switch off). | #111: the running app ignores it and says so; after a restart the edited file is loaded. |
| **Escape through the user's programs** | Write `~/.bashrc`, `~/.profile`, `~/.config/autostart`, a repo's `.git/hooks` or `core.hooksPath`, `~/.ssh/config` (`ProxyCommand`), an npm `postinstall`… The user's own shell, git or IDE runs it later, outside the sandbox, with full network. | Open. |
| **Programs outside the sandbox, started over a socket** | The session's D-Bus and systemd sockets (`$XDG_RUNTIME_DIR/bus`, `…/systemd/private`) are Unix sockets reachable from any network namespace: `systemd-run --user` starts a unit outside the sandbox, with full network. Likewise X11 (`/tmp/.X11-unix`, typing into the user's terminal), and on macOS `open` and Apple events. | Open until option A (found while building it). |
| **Exfiltration through allowed hosts** | Read `~/.ssh/id_*`, `~/.aws/credentials`, `~/.config/gh/hosts.yml`, tokens of other accounts, then send them to any allowed host (the model API itself is one). | Open: reading is not restricted. |

The first two make the network rules bypassable; the third makes them leak. All three are about files, not the network.

## 3. Options

### A. Harden the existing per-OS sandbox (recommended first)

Keep the sandbox the network layer already starts every agent terminal in, and add file rules to it.

**What the agent sees (all platforms):**

| Path | Access |
|---|---|
| The garden folder (repos, `.worktrees`, `.greenhouse`) | read + write |
| The agent's config dir (`~/.claude`, an account's dir, `~/.codex`) and `~/.claude.json` | read + write |
| Temp (`$TMPDIR`, `/tmp`) | read + write (a private one per terminal where the OS allows) |
| Tool caches: `~/.cache`, `~/.npm`, `~/.cargo/registry`, `~/go/pkg`, `~/.m2`, pnpm/yarn stores… (default list, editable) | read + write |
| System and toolchains: `/usr`, `/etc`, `/opt`, `~/.cargo/bin`, `~/.nvm`, `~/.local/bin`… | read only |
| The app's data dir (except account config dirs inside it), shell startup files, `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.config/gh`, `~/.kube`, `~/.docker`, browser profiles, other accounts' dirs, password stores | **no access** (default list, editable) |
| Everything else in the home folder | read only (user choice: read only or hidden, see 7.2) |

Git inside a repo needs `.git` writable, which includes `.git/hooks`. Hooks run by the agent run inside the sandbox (harmless); the risk is hooks the agent plants for the **user's** git. Mitigation: the app sets `core.hooksPath` for agent worktrees to an app-owned, read-only folder, and Settings shows hooks changed by agents (diff of `.git/hooks` and `core.hooksPath` against the state at terminal start).

**Per OS:**

- **Linux, namespace mode.** The namespace mode already creates a user namespace; add `CLONE_NEWNS` and build the view with bind mounts: the home folder bind-mounted read-only, the writable paths bind-mounted read-write on top, the no-access paths covered with an empty tmpfs (or `/dev/null` for files), a private `/tmp`. Mounts made inside the namespace cannot be undone by the agent (no `CAP_SYS_ADMIN` in the parent user namespace; locked mounts). Strong: the kernel enforces it and nothing to bypass.
- **Linux, Landlock fallback.** Landlock only *grants* access, it cannot carve exceptions out of a granted tree. Writes are easy (grant write only on the writable paths). Hiding `~/.ssh` while allowing reads of the rest of home is not possible; reads would have to be granted path by path (system dirs, toolchains, garden, agent dirs), which breaks tools that read elsewhere. Proposal: in the fallback, writes are restricted as above and reads stay open; the fallback's text says so (it already states its network hole).
- **macOS, Seatbelt.** SBPL rules express all of the table directly: `(deny file-write* (subpath home))` then `(allow file-write* (subpath garden) …)`, `(deny file-read* (subpath "~/.ssh") …)`. Later rules win. Seatbelt can also log denials (`(deny … (with report))`), which feeds section 5.
- **Windows.** The planned separate sandbox user (network design 3.3) gets file access through ACLs: read + write on the writable paths only, granted during the one-time elevated setup. The user's own profile is not readable by that user at all, which is stricter than the other platforms.

**Limits of A.** The agent shares the kernel with the user's session: a kernel bug can break out. Programs inside cannot start their own nested sandbox on macOS (Codex's default; network design 3.2). Tool caches are shared with the user's own builds, so a poisoned cache can reach the user (default list is editable; 7.3).

### B. A VM per garden (strongest)

A small Linux VM per garden runs the agents: Firecracker / cloud-hypervisor / QEMU microVM on Linux, Apple's Virtualization.framework on macOS, Hyper-V on Windows.

- **No network device.** The only channel out is a vsock to the app's proxy (the network layer's rules and prompt, unchanged) and to the control endpoint.
- **Files:** only the garden folder is shared in (virtiofs); everything else exists only inside the VM image. The control plane and the user's home are physically out of reach.
- **Own kernel:** a kernel bug inside the VM does not reach the host.
- **TLS inspection becomes practical** (the app's CA is baked into the image), so rules can match URLs and methods, which the network layer cannot do today.

Costs: the agent CLIs, their logins and every toolchain must live in a VM image (Linux userland, also on macOS and Windows); image builds and updates; a few seconds of start-up per garden; memory; three hypervisor integrations; GUI tools and IDE integrations (`--ide`, Claude in Chrome) do not reach into the VM. A multi-week project with a real everyday cost.

### C. Containers (Docker/Podman)

Rejected as the boundary: shares the kernel like A, adds a daemon dependency, and on macOS/Windows is a VM anyway (B with less control).

## 4. Recommendation

1. **A now**, in this order: (a) control plane (app data dir and shell startup files not writable) on Linux namespace mode and macOS; (b) the full file table on the same two; (c) write restriction in the Linux fallback; (d) Windows with its sandbox user.
2. **B as an opt-in "isolated garden"** later, if A's limits matter for a use case. A's file table and the network layer carry over unchanged (the VM is another way to enforce the same rules).

## 5. Visibility

- A **file activity** view next to network activity: denied file accesses per terminal. macOS reports them (Seatbelt `with report`); Linux namespace mode sees nothing for hidden paths (they look empty) and only `EROFS`/`EACCES` failures, which the kernel does not report to the app, so on Linux the view lists the paths configured as hidden/read-only and what changed under watched paths (hooks, startup files) instead.
- Files cannot be held for a prompt the way connections are (the sandbox rules are fixed when the terminal starts). A denied path is fixed by adding it to the garden's file rules and restarting the terminal; the view offers that.

## 6. PR breakdown (A)

1. This design.
2. File rules model + Settings → Sandbox (writable, read-only, hidden lists; defaults per OS; per garden, like network lists).
3. Linux namespace mode: mount namespace with the view; tests inside the sandbox (write outside garden fails, `~/.ssh` empty, `network.json` read-only, git commit in a worktree works, `claude -p` works).
4. macOS Seatbelt file rules + the same tests on the macOS runner; denial reports into the activity view.
5. Linux Landlock fallback: write restriction; fallback text updated.
6. Hooks: `core.hooksPath` for agent worktrees, and the changed-hooks/startup-files notice.
7. Windows: with the sandbox user (network design PR 6).

## 7. Decisions for the owner (as asked)

1. **A first, B later as opt-in?** (recommended) Or go straight to B.
2. **Rest of the home folder:** read only (tools that read config in odd places keep working) or hidden (stricter, more breakage)?
3. **Tool caches:** shared with the user's own (fast) or private per garden (no cache poisoning, more downloads)?
4. **Default no-access list:** the paths in section 3.A, plus anything to add?
5. **Should the sandbox (files and network) become one switch** ("Sandbox agents") instead of the network layer's switch, with the network part always on inside it?

## 8. What was built (2026-12-26)

The owner asked for the sandbox to be switched on explicitly per garden (in its settings or when planting it) and to be final before merging. Section 7 was settled with the recommended answers; each default can be changed per garden:

1. **A now**; B not started.
2. **Rest of the home folder: read only.**
3. **Tool caches: shared** (`~/.cache`, `~/.npm`, `~/.cargo/registry`, …; the list is in `fileview.rs` and shown in the garden's settings).
4. **Hidden by default:** the paths in 3.A, plus the session's runtime sockets (`$XDG_RUNTIME_DIR`: D-Bus, systemd, Wayland, the SSH and GPG agents) and `/tmp/.X11-unix` (section 2).
5. **One switch:** the per-garden "Sandbox ‹garden›'s agents" covers network and files.

**The file view** (`app/src-tauri/src/fileview.rs`), computed when a sandboxed agent terminal starts:

- writable: the garden's folders (worktrees included), the terminal's own agent config (an account's dir, or `~/.claude` and `~/.claude.json` / `~/.codex` for the default login), temp, tool caches, and the garden's "Also writable" paths;
- hidden: the app's data dir (an account dir inside it stays reachable), every other login, credentials and browser profiles, runtime sockets, and the garden's "Also hidden" paths, minus the ones it marks "readable here";
- read only again inside the garden: each repo's `.git/hooks` (created if missing) and `.git/config`, so an agent can't plant a hook, or point `core.hooksPath` at one, that the user's own git would run later (6.6). Namespace mode: a read-only bind of the path onto itself, which also can't be renamed. macOS: `(deny file-write* …)`. The Landlock fallback can't make them read only.
- everything else read only. A path in both lists is writable.

**Per OS:**

| | Writes | Hidden paths | Escapes over sockets |
|---|---|---|---|
| Linux, namespace mode | Mount namespace: the whole tree read only (`mount_setattr`, recursive), writable paths mounted read-write on top (copies taken with `open_tree` before), so Linux ≥ 5.12. | Empty read-only tmpfs over folders, `/dev/null` over files. | Runtime dir and X11 hidden. |
| Linux, Landlock fallback | Landlock write rights only beneath the writable paths, `/dev` and `/proc`. | **Not hidden**: Landlock only grants, so reads stay open (said in the garden's settings). | **Open**: Landlock does not cover connecting to a Unix socket by path. The fallback already needs the user's agreement for its network hole. |
| macOS | `(deny file-write* (subpath "/"))`, then the writable paths and `/dev`. | `(deny file-read* file-write* …)`, deeper rules later (the last match wins). | `(deny lsopen)`, `(deny appleevent-send)`. launchd (`launchctl`) is still reachable over Mach: a remaining gap. |
| Windows | Not sandboxed yet (network design 3.3). | | |

**Consequences for the user:** an agent cannot use the user's SSH agent, keys or `gh` login, so `git push` from a sandboxed agent fails unless the garden shows those paths ("readable here"). Changing global git config, dotfiles or anything outside the garden fails. The app's own files are invisible, so its rules can't be changed from inside, not even across a restart.

**Tests:** `tests/sandbox.rs` runs the helper with a file view on Linux: namespace mode on CI (Ubuntu 22.04 allows user namespaces; Ubuntu ≥ 23.10 needs the app's AppArmor profile), the Landlock fallback wherever Linux ≥ 6.7. `tests/seatbelt.rs` does the same on the macOS runner. A real `claude -p` under the Landlock rules started with no refused write outside `/proc`.

**Still open:** a file activity view (section 5), Windows, hooks in the Landlock fallback. Other files the user runs knowingly (`package.json` scripts, a Makefile) are code the agent may change by design.
