# ContextGarden desktop app

Optional. The skills work without it; this is one window for a whole platform:
gardens of repos, the skills they use, and agent terminals side by side.

Stack: [Tauri 2](https://tauri.app) (Rust) + plain JavaScript + [xterm.js](https://xtermjs.org).
Terminals are real pseudo-terminals (`portable-pty`, ConPTY on Windows).

## Install

Download the installer for your OS from
[Releases](https://github.com/oliverweissl/context-garden/releases): `.dmg` (macOS),
`.msi` / `.exe` (Windows), `.deb` / `.rpm` / `.AppImage` (Linux). The builds are not
code-signed yet, so the first start needs one extra step:

- **macOS:** right-click ContextGarden in Applications, then Open (or run
  `xattr -dr com.apple.quarantine /Applications/ContextGarden.app`).
- **Windows:** SmartScreen, then "More info", then "Run anyway".

**Updates:** when a newer release exists, the app shows an update button. Builds that carry an
updater key install it in place and restart; otherwise (and for `.deb`/`.rpm`, which cannot
replace themselves) it opens the release page. Maintainers set this up once:
`npx tauri signer generate -w ~/.tauri/contextgarden.key`, put the **public** key in
`UPDATER_PUBKEY` (`src-tauri/src/updates.rs`), and add the private key and its password as the repository
secrets `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. Releases then
carry signed update bundles and a `latest.json` (published releases only, not drafts).

The app needs `git` and Claude Code and/or Codex on your PATH. For GitHub orgs it also
needs `gh` (`brew install gh` / `winget install GitHub.cli`, then `gh auth login`); for
GitLab groups `glab` (`brew install glab` / `winget install glab.glab`, then
`glab auth login` with a personal access token that has the `api` and `write_repository`
scopes; add `--hostname gitlab.example.com` for self-hosted GitLab). Single repo URLs and
local folders need neither. When a newer release is out, a "Version … available" button
appears next to Settings; "Skills outdated (N)" appears there when an account's
context-garden plugin is behind main or an open agent still runs older skills than its
account has, and opens a list with Update per account (or Update all).

## Use it

1. **Settings → Accounts** (optional): add one per subscription. A sign-in terminal opens
   and the skills are installed into that account. Each account (and each agent's default
   login) lists its plugins with their version; Update installs a newer one (Claude Code
   and Codex).
2. **Start a garden:** name it, paste repos, folders, GitLab groups or GitHub orgs (one per
   line), Find repositories, Plant garden. Failed clones can be retried. ✎ next to the name
   on the garden's page renames it (its folder on disk keeps its name).
3. **Settings → Skills:** take the recommended preset or set each skill on / manual / off.
   External plugins (any Claude Code plugin marketplace) can be added for this garden only.
   **Repositories** lists the garden's repos and adds more; **Resync groups** lists the
   garden's groups again, clones repos new in them and offers to remove repos that left
   (from the garden only, never from disk).
4. **Terminals:** pick an agent or account and a folder from the tree, Open. Panes tile the
   area and can be resumed later (↺ Recent). Click **☆ Default** in a terminal's header bar to
   make it a default of the garden; with **Settings → Defaults → Spawn fresh defaults** on, the
   defaults open with the garden after an app start, each with a new conversation instead of
   resuming the old one (which stays under ↺ Recent). **★ Open defaults** opens them any time.

## Build from source

Needs Rust, Node 18+, and the [Tauri prerequisites](https://tauri.app/start/prerequisites/)
for your OS (Xcode Command Line Tools on macOS, WebView2 on Windows, `webkit2gtk` on Linux):

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh   # Windows: winget install Rustlang.Rustup
cd app
npm install
npm run tauri build    # installer for this OS in src-tauri/target/release/bundle/
```

Install the bundle and use that. `npm run tauri dev` is for working on the app itself;
some features work less well in the dev build.

`npm run dev` alone serves the UI in a normal browser with fake data (`src/mock.js`),
handy for UI work; it is never part of a build.

## What it does

- **Gardens.** One input field takes repo URLs, local folders, GitLab groups (with
  subgroups) and GitHub orgs. Single-segment paths are groups/orgs, `.git` / `git@` URLs
  and GitHub `owner/repo` are repos; ambiguous GitLab paths are looked up with `glab`.
  Groups are listed with your logged-in `gh` / `glab`, then cloned 4 at a time with
  `GIT_TERMINAL_PROMPT=0`. Nested layout (default) keeps `group/subgroup/repo`; flat puts
  every repo in the garden folder and prefixes clashing names. Existing clones are reused,
  never overwritten.
- **Skills.** A preset is recommended from the repo count (1: `solo`, 2-9: `platform`,
  10+: `platform-swarm`) and written to every repo's `.claude/settings.local.json`
  `skillOverrides`, exactly like `hooks/garden.py preset ... --scope local`. Unparseable
  settings files are left alone. With greenhouse on, `<garden>/.greenhouse` becomes the base.
- **Dashboard.** Repos and groups, repos with uncommitted changes, always-loaded agent
  file tokens (AGENTS.md + CLAUDE.md, ~4 chars/token), seedbank facts, greenhouse cards,
  and agent token use of the last 30 days per account (Claude Code and Codex), read
  from local transcripts and shown as a donut.
- **Terminals.** Claude Code, Codex, Gemini CLI or a plain shell, in the garden root, a
  group folder or a repo. A pane header shows its agent as an icon (the name on hover)
  next to the account badge, and is titled by the account. Drag a pane header onto another pane's edge to split it there,
  drag the gaps to resize; grid / columns / rows rearrange all, maximize, close. Shift+Enter
  is a line break. An agent's header shows where it works now (`→ repo`, from its
  transcript); its dot turns yellow when its account got newer plugins than it started
  with (resume it to load them) and red when it reports a usage or credit limit.
  When an agent lists steps for you ("please do these: 1. … 2. … 3. …"), a checklist chip
  appears in its header: tick the steps, comment on each, then Send (one item, which removes it) or Send all (pasted and
  submitted) or Ask about this (pasted with the list, you type the question). Settings →
  Terminals can open it automatically.
  ⧉ New window (Ctrl/Cmd+Shift+N) opens another independent window on the garden list; a window's
  terminals end when it closes. Avoid the same garden in two windows: both save its terminal list.
  Terminals keep running while you look at another garden. Agents start through your
  login shell so PATH and npm shims match a normal terminal. Panes get `CONTEXT_GARDEN`
  and, if the garden has one, `GREENHOUSE_BASE`.
- **Orchestrate (master / workers).** ⛓ Orchestrate in the terminal toolbar opens a graph of the
  garden's open agent terminals. Drag from the ● on one node onto another to make the first its
  manager; click ✕ on a line to remove it (loops are refused). Give a manager its goal in its own
  terminal: through the plugin's `garden-control` MCP tools it can `list_terminals`, `send_prompt`
  a task to a worker, `read_output` of a worker's screen, and workers `report_to_manager`, which
  lands in the manager's terminal as a message. Only linked terminals can reach each other; the
  app enforces the links. The app runs a local endpoint (127.0.0.1, random port) and gives each
  agent terminal its own secret in `CG_CONTROL` / `CG_TOKEN` / `CG_TERMINAL`; plain shells get none,
  and outside the app the MCP server offers no tools. Needs the context-garden plugin (≥ 0.6.0)
  in the account; Codex reads it from the plugin's `.codex-plugin/plugin.json`, which passes
  `CG_CONTROL` / `CG_TOKEN` / `CG_TERMINAL` through to the server (`env_vars`), so Codex
  accounts installed before this need Update once. Prompts are typed into the worker like
  your own, so a busy agent queues them. Terminal titles are unique per garden (a second
  "Work" becomes "Work 2") so managers can name them.
- **Agent worktrees.** An agent terminal opened on a repo works in its own git worktree,
  `<garden>/.worktrees/<repo>/<agent>-<account>-<id>` on branch `cg/<agent>-<account>-<id>`,
  so agents on one repo never share a working tree (Settings → Terminals turns it off).
  Closing the terminal removes the worktree and its branch unless it has uncommitted
  changes or commits on no other branch, remote or tag; those stay and are named. Opening a
  garden prunes stale worktrees and removes clean ones no saved terminal uses. Resuming
  reopens the same worktree. Group folders and non-git folders run in place.
- **Agent sandbox.** Off unless you turn it on for a garden: in its settings (Network) or with
  the checkbox when planting it. A sandboxed garden's agent terminals run in an OS sandbox; plain
  shells and account sign-in terminals are never sandboxed. Design and test results:
  [`docs/network-security-design.md`](../docs/network-security-design.md) (network) and
  [`docs/sandbox-design.md`](../docs/sandbox-design.md) (files).
  - **Network: nothing is allowed until you allow it.** The only way out is a proxy in the app,
    which applies the garden's lists: named allow and deny lists of hostnames (`api.github.com`),
    domains with their subdomains (`*.github.com`) and IP ranges (`10.0.0.0/8`), edited in
    Settings → Network; each garden picks the lists it combines. Deny wins over allow. The built-in
    *Agent endpoints* list holds the hosts Claude Code and Codex need; a garden uses it only once
    you select it (the first prompt offers to).
  - **Anything else asks.** A connection no list covers waits for your answer: accept or decline,
    once or by adding it to a list. Without an answer it is declined after 60 s.
  - **Activity.** Every connection of this app run is listed with its terminal, host, decision and
    bytes (Settings → Network, or **⛨ Network** in a sandboxed garden's toolbar), with one-click
    allow or deny.
  - **Files.** Agents can change only the garden's folders, their own login, temp and tool caches;
    the rest is read only. The app's own files, other logins, SSH and GPG keys, cloud and `gh`
    credentials, browser profiles and the session's sockets (D-Bus, systemd, Wayland, X11) are
    hidden, and each repo's git hooks and git config are read only. Each garden can add writable or
    hidden paths, or show a hidden one (for example `~/.ssh`, so agents can `git push`).
  - **Rules held by the app.** It reads its rules once; an edit of `network.json` behind its back is
    ignored and flagged in Settings → Network, and sandboxed agents cannot see the file at all.
  - **When changes apply.** List edits apply to new connections right away. Switching a garden's
    sandbox, or its file rules, applies to agent terminals started or resumed afterwards; running
    ones get a yellow dot.
  - **Enforcement by OS.** Settings → Network shows what is active on your machine:

    | OS | How | Limits |
    |---|---|---|
    | Linux | Network, user and mount namespaces. The `.deb` / `.rpm` install the AppArmor profile Ubuntu 23.10+ needs for it (Linux 5.12+) | None known |
    | Linux, no namespace possible (e.g. the `.AppImage` on Ubuntu) | Landlock + seccomp, only after you agree to its limits (kernel 6.7+) | TCP to *any* host on the proxy's or control port's number is not blocked; only writes are restricted (hidden paths stay readable, git hooks writable, the session's sockets reachable) |
    | macOS | Seatbelt (`sandbox-exec`) | Programs that start their own sandbox fail, as Codex does for its commands by default; launchd stays reachable |
    | Windows | **Not enforced yet**: proxy settings only | A program that ignores `HTTPS_PROXY` and friends is not stopped; files are not restricted |

    On Linux and macOS, agent terminals of a sandboxed garden do not start if no sandbox works.
  - **What it does not see.** HTTPS is not decrypted: rules match the host a program asks the proxy
    for, not URLs or what is sent. Any host you allow can receive what the agent reads.
- **Accounts.** Several subscriptions per agent: each account is its own config folder
  (`CLAUDE_CONFIG_DIR` for Claude Code, `CODEX_HOME` for Codex) with a name, icon and
  color shown on its terminals. Log in once inside a terminal of that account; the CLI
  stores the credential itself. The app never reads, copies or sends credentials.
  **Codex hook trust:** Codex runs a plugin's hooks only after you trust them (`/hooks`),
  and the trust is tied to the installed copy, so every update needs it again. After
  installing or updating context-garden in a Codex account, the app trusts **only
  context-garden's own hooks** for you: it asks `codex app-server` for their current
  hashes and writes `[hooks.state."context-garden@context-garden:…"] trusted_hash = …`
  tables to that account's `config.toml`. Other plugins' and your own hook settings are
  left alone, and any other setting in those tables (e.g. `enabled = false`) is kept. The
  toast says how many it trusted; if Codex could not be asked, it says to trust them with
  `/hooks` instead. The Codex hook set (`hooks/codex-hooks.json`) leaves out mycelium's
  subagent hooks (Codex has no Agent tool), and compost only redirects there (Codex hooks
  cannot rewrite or approve a command).
- **Garden art.** Each garden card grows a small, unique garden hashed from its id:
  16 plots, 4 plant types, 64 bloom colors, 16 stem colors, widths, sizes and heights;
  one plant per repo (3 to 16).

App state lives in the OS app-data folder (`gardens.json`, `profiles.json`, `profiles/`).
Removing a garden or account only forgets it; nothing on disk is deleted.

## Tests

```bash
cd app && npm test                     # unit tests: checklist, inbox, mentions (node --test)
cd app && npm run test:ui              # UI regression: real UI + mocked backend in headless Chrome
                                       # (CHROME_PATH if Chrome is not in a standard place)
cd app/src-tauri && cargo test && cargo clippy --all-targets
```
