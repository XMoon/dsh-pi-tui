# dsh-pi-tui

English | [简体中文](README.md)

[![npm](https://img.shields.io/npm/v/@xmoon76/dsh-pi-tui.svg)](https://www.npmjs.com/package/@xmoon76/dsh-pi-tui)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**A terminal frontend for DeepSeek Harness with independent background execution, shared Sessions and programmatic access.**

`dsh-pi-tui` runs in **Daemon** mode on Linux, macOS and Windows: an independent local Host owns Sessions, Agents and background work while terminal Clients detach and reconnect. Multiple TUIs, the official Web frontend, local ACP and Native Client can access the same Host. The Direct runtime mode has been removed.

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) remains the authority for the Agent Loop, models, tools, persistence, permissions and concurrent writes. `dsh-pi-tui` is a third-party frontend, not a second Agent Runtime.

![dsh-pi-tui](docs/dsh-pi-tui.png)

![One Daemon Host and multiple clients](docs/dsh-pi-tui-shared-session.svg)

> **Shared Sessions, not shared terminal screens.** Clients use the same official Host Session/Agent capabilities; writes, approvals and cancellation remain subject to Host permissions and concurrency rules. Daemon listens on loopback by default; configure LAN/remote binding and trusted hosts explicitly in `/settings → Host → Remote access`, then connect with the authenticated Remote TUI described below.

## Installation and upgrade

**Upgrading from an older version:** finish in-flight Turns/Jobs, back up the Profile, Sessions and required data, and explicitly stop the old Host using its matching CLI before installing the matched new DSH and TUI. Changing DSH runtime is not a hot upgrade; see the [compatibility guide](docs/user/dsh-compatibility.md) for data migration and rollback.

~~~sh
dsh --profile pi-tui daemon stop
~~~

If the TUI was already updated, follow the controlled stop/restart procedure in the [Daemon guide](docs/user/daemon.md).

### Exact version pairing (0.8.1)

**0.8.1 requires Node.js `^24.22.3 || >=26.13.1` and DSH `>=0.4.0-rc.1 <0.4.1-0`. DSH 0.4.0-rc.2 is recommended** (the exact qualification target for this release). For a reproducible installation, pin both package versions:

~~~sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.4.0-rc.2
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.8.1
dsh --profile pi-tui
~~~

| TUI | DSH | Status |
|---|---|---|
| `0.8.1` | `>=0.4.0-rc.1 <0.4.1-0`; recommended `0.4.0-rc.2` | **This release** |
| `0.7.1` | `>=0.3.0-rc.2 <0.3.1-0`; recommended `0.3.0-rc.5` | Historical compatible release |
| `0.6.0` | `>=0.2.2-rc.3 <0.2.3-0`; recommended `0.2.2-rc.5` | Historical compatible release |

**Fresh install:** The DSH plugin command above installs the TUI without manually adding `@deepseek-ai/dsh-client-store`, `zustand` or `immer`. A failed Daemon Client startup reports its own `$DSH_HOME/logs/pi-tui-client/startup-*.log` file; `daemon logs` covers Host logs only.

The npm `@latest` tag follows the published stable line; use the exact pairing above for reproducible 0.8.1 installations. See the [compatibility guide](docs/user/dsh-compatibility.md) for historical pairings.

### Install and upgrade with dsh-pi-ctl

With a compatible DSH already installed, the optional companion CLI [dsh-pi-ctl](https://github.com/XMoon/dsh-pi-ctl) selects a PiTUI version using the actual DSH version and published compatibility matrix, without manually looking up a pairing.

First installation and launch:

~~~sh
npm install -g @xmoon76/dsh-pi-ctl
dsh-pi-ctl install
dsh-pi-ctl tui
~~~

For an existing PiTUI installation, check the recommended version first, then follow the safe upgrade requirements above:

~~~sh
dsh-pi-ctl upgrade --check
dsh-pi-ctl upgrade
~~~

To pin installation or upgrade to 0.8.1, use `dsh-pi-ctl install 0.8.1` or `dsh-pi-ctl upgrade 0.8.1` (with a compatible DSH installed). CTL does not automatically upgrade DSH or start, stop or restart the Host during installation or upgrade.

### Fast startup (recommended; launch through dsh-pi-ctl)

Launch through the companion [dsh-pi-ctl](https://github.com/XMoon/dsh-pi-ctl) 0.2.1:

~~~sh
npm install -g @xmoon76/dsh-pi-ctl@0.2.1
dsh-pi-ctl tui
~~~

`dsh-pi-ctl tui` enables managed fast startup by default in local interactive terminals on macOS, Linux and Windows; running `dsh --profile pi-tui` directly still uses full startup. PiTUI 0.8.1 computes an immutable managed overlay through its read-only `./supervisor-overlay` projection (cached under `$XDG_CONFIG_HOME/dsh-pi-ctl/startup-overlays/v1/`, default `~/.config/dsh-pi-ctl/startup-overlays/v1/`); the Supervisor keeps only startup rows and rows touched by an explicit CLI prefix `--patch`, while Host/Client still load all plugins. Ineligible environments or arguments fall back silently to full startup; `dsh-pi-ctl --no-fast tui ...` forces full startup. Requires PiTUI 0.8.1+ and `dsh-pi-ctl` 0.2.1+; the managed cache is required by OSC 7577 Program Resume and should be removed manually only when no resume depends on it. Windows supports fast startup but does not use OSC 7577.

Measured on Node 24.22.3 / DSH 0.4.0-rc.2, alternating-pair medians:

| Platform | Warm: fast vs full | Cold: fast vs full |
|---|---|---|
| macOS arm64 | 698 ms vs 1159 ms (39.8% faster) | 2.02 s vs 2.49 s (18.9% faster) |
| Linux x64 | 3.80 s vs 6.87 s (44.7% faster) | 11.25 s vs 14.38 s (21.7% faster) |
| Windows x64 | 1.99 s vs 3.48 s (42.8% faster) | 6.13 s vs 7.31 s (16.2% faster) |

### Next / npm line (validation)

The TUI `@next` channel and DSH `@alpha` channel are independent moving pointers. Verify their actual published versions and peer/engine ranges before combining them:

~~~sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@alpha
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@next
dsh --profile pi-tui
~~~

## Companion CLI: management and agent automation

[dsh-pi-ctl](https://github.com/XMoon/dsh-pi-ctl) is an optional, independently installed CLI for everyday management, shell scripts and AI agents.
It supports launching, installing and upgrading PiTUI, Daemon management, Session queries/fork/deliverables, prompt submission, live observation, explicit live Question / Approval interaction, Host Schedule / MCP management and agent automation.
Native commands attach to an existing same-user local Daemon Host or an authenticated Remote Host and share Sessions with the TUI without installing another Agent Runtime.

Supports Linux, macOS and Windows x64. `dsh-pi-ctl` 0.2.1 is compatible with both Native API 1 and 2, supports Remote Host access and enables managed fast startup by default (requiring PiTUI 0.8.1+), and can use the Workspace Environment, Queue resume, search options and other SDK capabilities available since PiTUI 0.8.0 (those 0.8.0 capabilities require PiTUI 0.8.0+). The installed SDK decides DSH runtime and Host wire compatibility, and missing capabilities return `CTL_SDK_CAPABILITY`. See the companion project for compatibility details and usage.

See the installation and upgrade instructions above; run `dsh-pi-ctl --help` for available commands.

## Features

### Agents, tasks and sessions

- **Agent and tools:** streamed Markdown, Thinking / Tool / Context disclosure, approvals and Questions, model/reasoning-effort selection, Plan, Goal and Todo; `apply_patch` multi-file diffs, `web_search` / `web_fetch` metadata and semantic-tone model badges are shown.
- **Session Browser and workspaces:** `/sessions` offers Workspace/Tree/Flat views, Activity/Updated sorting, archive filters, pin/unpin, rename and fork. `F2` opens Details; `Space` reads the committed Transcript without switching Sessions. Select a registered Workspace and press `F3` to rename, reorder, remove its registration, edit its folder environment (`Edit folders`: add/remove/reorder the main and additional folders, with passive availability checks and `[unavailable]` markers), or archive all of its Sessions (`Archive all sessions [A]`, with a second confirmation; files and Sessions are not deleted). Supports `/new`, `/resume`, `/fork`, `/rewind`, `--session` and `--continue`. Automatic new Sessions may reuse eligible unclaimed blanks, while explicit resume permits intentional sharing.
- **Session Hub, terminals and Side:** `/tasks`, `/side list` and `/terminals` (`/term`) share Work / Side / Terminals / Team tabs; Session Hub uses a centered responsive window (two columns on wide screens, stacked list and Preview when space allows, list-first on narrow screens), and Terminals / Side / Team share single-line presentation. `/terminals` supports creating a terminal (`n`), Agent/user-control markers, fullscreen attach, `Ctrl+] d`/double-press detach, and `Ctrl+] h` for a confirmed hand-back to the Agent while staying attached. Team is read-only; Subagents are expanded by default and retained Job history is optionally disclosed. The Queue Manager offers `Resume [R]` for a resumable stopped queue to wake the pending inbox through the official `resumeQueue` (a native `Resume` action in TSP).
- **Timeline and Worktree:** with the optional official `@deepseek-ai/dsh-timeline` plugin enabled, PiTUI provides a Timeline dock/overlay (Tasks, Reports, optional read-only Todo, `/timeline` and `Ctrl+T` when an active tree exists, priority/pause-resume/discussion actions and historical receipts; the plugin is not installed by default and there is no TSP-native UI). When the Host proves the `worktreeUi` capability, the Main Session provides a Worktree dock/overlay, default `Alt+G` and `/worktree` (create/name, missing-checkout recovery, archived cleanup and Session Inspector facts; no TSP-native UI).
- **Queues and `/copy [n]`:** the Dock queue preview shows at most 3 items and converges with available height, yielding during active Question/Approval; interactive direct-child continuable viewers can open the read-only Queue Inspector from `Alt+I`, Dock `Inspect` or bare `/queue` (one-shot/nested viewers cannot; no TSP/Native queue surface). `/copy [n]` copies the Nth-latest assistant reply (`1..50`, default `1`, on Main Direct/Remote and Side; invalid arguments fail early).
- **Side conversations:** `/side [prompt]` starts, `/side list` lists, `/side quote` quotes a reply; `/back` (alias `/main`) and `Alt+S` return to the main conversation or switch back to the latest Side. A Side has its own model, draft, queue, permission and approval context; inherited parent history is folded by default (`Alt+H` toggles it). Sides cannot nest, and `/preset`, `/fork`, `/rewind` and `Ctrl+R` are unavailable inside a Side.
- **Companion panes:** `/settings → Input & Terminal → Companion pane…` configures the split open mode, host adapter (tmux, zellij, wezterm, tern, rex, herdr-app), minimum column threshold, split width percentage and built-in `terminal` / `job` / `subagent` / `side` toggles. Session Hub rows can open in a right-hand split or fullscreen with `Shift+F`. Plugins can register and open custom Companion panels through the Advanced `advanced.companion.panel` capability (see the [Advanced guide](docs/extensions/advanced.md)).
- **Subagent:** `Settings → Agent → Subagent settings` supports a default model and reset; in an interactive continuable Subagent viewer, `/model` switches the child model, `Ctrl+V` pastes images into the child draft, and `Ctrl+F` / `Ctrl+Shift+F`, `Ctrl+T`, `Alt+T` and published visual actions remain available. Only interactive direct children allow `$EDITOR`; one-shot and read-only nested viewers stay read-only.
- **Schedule:** argument-free `/schedule` opens the Host Schedule manager (browse, create, edit, history and templates; `/schedule <text>` is rejected). An active fixed-Session schedule marks the Session `[scheduled]` in the Session Browser; the main Session's active schedules contribute to the Footer `tasks` badge, whose click opens `/schedule` when schedules are the only work.
- **Auto-resume:** with the official optional `@deepseek-ai/dsh-session-auto-resume` plugin enabled, `/auto-resume` reviews and handles interrupted Sessions. The command is hidden from completions while unavailable, and actionable state changes only produce a non-intrusive notice.
- **Presets:** bare `/preset` opens a two-page Catalog + Details surface — search, Built-in/Custom groups and state chips; browsing and reading Details never write. Only the explicit bottom actions `Use next` / `Use session` and `Set default` apply a preset or save the new-session default. `/preset status`, `/preset default [<id>]` and `/preset <id>` remain available; the official built-in catalog includes the `chat` preset.
- **Action Cards:** completed root-Session answers can surface official proposals, with `/card` for Details, approval, dismissal or enabling; `Settings → Conversation → Action cards` controls the Host switch.
- **Input and shell:** `@file` completion, image and file attachments, `Ctrl+V` image paste, `!` / `!!` Host Shell, external editor, customizable Footer. Working status is embedded in the editor top border with no row jump between idle and busy, and fullscreen `↓ Latest` uses a themed pill style. On Windows, `!` / `!!` run on the Host with the official PowerShell shell; the sandbox uses DSH's ACL backend with partial enforcement, and native command/variable/git completion is unavailable (ordinary path completion remains).
- **Reading and search:** `/display` switches Full / Focus / Compact (Compact by default when unset; explicit preferences are preserved), with Transcript View / Full search, folding and `Ctrl+R` prompt history search. Daemon uses Host history with cross-Client search, progressive results and automatic paging; Up/Down recalls the current Session, and an unused blank Session can temporarily borrow same-directory history. Session content search in `/sessions` streams results with truthful index status, bounded automatic retries while indexing, explicit `Load more matches` paging, and sanitized highlighted matches with smart excerpts; search in `/sessions`, `/tasks`, `/schedule`, pickers, keybindings, model settings and plugin lists uses the official text-search index; archived Sessions are excluded from history search.
- **Settings and plugins:** unified adaptive Settings layouts (dual-pane specialist pages Plugins, MCP, Computer Use and Web Search/Fetch distribute width elastically on medium/wide screens and fix the Web detail hit region), grouped configuration editing, Web Search / Fetch and MCP workbenches (including OAuth diagnostics), Computer Use application management, provider authorization and credentials, approvals, Plugin Manager, dynamic Extension Settings and Client-local `./tui` plugin loading. `Settings → Agent` adds `Default Team mode` (synced to the Host default when a root-session `/model` Team mode change commits) and `Auxiliary models` (shared default auxiliary model plus per-active-task-slot model/reasoning-effort overrides); TUI-eligible turns dedupe the official `behavior:progress-updates` prompt section. Plugin Manager supports read-only batch Registry update checks with uppercase `U` and an explicit retry for pending build approvals on the Update result; `/settings → Host` adds Remote access and a status-first Daemon setup page.
- **Images and delivery:** terminal-gated image/static SVG/charts, `/view-image`, `/deliverables`, `/export`; Kitty, SIXEL and supported iTerm2 paths.

### Useful commands and default keys

| Command / key | Use |
|---|---|
| `/sessions` · `/resume` · `/new` | Find or start sessions |
| `/side` · `/side list` · `/back` (`/main`) | Side sessions and return; `Alt+S` toggles, `Alt+H` folds inherited history |
| `/model` · `/tasks` · `/plan` · `/goal` | Models, jobs and Agent modes |
| `/terminals` (`/term`) · `/schedule` · `/auto-resume` | Session terminals, Host schedules and interrupted-session recovery |
| `/worktree` · `Alt+G` | Main Session Worktree controls (when Host supports `worktreeUi`) |
| `/timeline` · `Ctrl+T` | Timeline overlay (`Ctrl+T` opens it when an active Timeline exists, otherwise toggles Todo) |
| `/copy [n]` | Copy the Nth-latest assistant reply (`1..50`, default `1`) |
| `Alt+I` | Queue management; read-only Queue Inspector in interactive viewers |
| `Ctrl+] d` · `Ctrl+] h` (attached terminal) | Detach / confirmed hand-back to the Agent |
| `/preset` | Browse/apply a session preset or save the new-session default |
| `/card` | View, approve, enable or dismiss Action Cards |
| `/settings` · `/plugins` · `/keybindings` | Configuration and extensions |
| `/display` · `/export` · `/deliverables` | Reading and exporting |
| `Ctrl+F` · `Ctrl+Shift+F` | Rendered-view / available Session-history search |
| `Ctrl+R` · `Ctrl+G` | Prompt history / external editor |
| `F2` · `Space` (in `/sessions`) | Session Details / full committed Transcript |
| `Shift+F` (Session Hub / Companion) | Open the selected item fullscreen |
| `Ctrl+O` · `Alt+T` | Tool/Context and Thinking disclosure |
| `Ctrl+C` · `Ctrl+D` | Ctrl+C clears editable drafts first, then cancels work or confirms exit (three-second window); Ctrl+D retains its editor/exit behavior |
| `!` · `!!` | Host Shell with / without Session persistence |

These are default mappings and common entries; `/keybindings` shows the **effective** keys after customizations. Type `/` to search and select commands and available Skills; use `/skill <name> [args]` to invoke a Skill explicitly (including when a same-named command would otherwise win), while bare `/skill` only prints its usage. `/transcript` exports the official Markdown transcript; `/export` creates a separate ZIP archive saved on the Client filesystem. `PI_IMAGE_PROTOCOL=none` disables pixel previews, not attachments.

## Daemon management

With Daemon mode, run `dsh --profile pi-tui` to start or attach to the Host; no system service is required. `DSH_PI_TUI_BACKEND=direct` fails closed before startup, and legacy Profile `tui-startup.backend: direct` entries are ignored. Optional OS service setup lives under `/settings → Host → Daemon setup`.

The usual Daemon TUI `/exit` / `/quit` **detaches the Client, not the Host**. When the current Session is working, the TUI offers explicit exit choices. Management commands operate only on the selected Profile:

~~~sh
dsh --profile pi-tui daemon status
dsh --profile pi-tui daemon port          # Inspect next-cold-start port policy
dsh --profile pi-tui daemon port 8080     # Require a fixed port
dsh --profile pi-tui daemon port auto     # Prefer 3081; allocate when occupied
dsh --profile pi-tui daemon port 0        # Always request an OS-assigned port
dsh --profile pi-tui daemon logs --lines 200
dsh --profile pi-tui daemon start
dsh --profile pi-tui daemon stop
dsh --profile pi-tui daemon restart
dsh --profile pi-tui daemon install   # Linux / macOS
dsh --profile pi-tui daemon enable    # Linux login startup
dsh --profile pi-tui daemon disable   # Linux withdraw login startup
dsh --profile pi-tui daemon install --autostart  # Linux install + enable; macOS login + recovery; Windows login-only
dsh --profile pi-tui daemon uninstall # Linux / macOS; Windows login task
~~~

The Host HTTP port defaults to `auto`, preferring `127.0.0.1:3081`; use `daemon port 0` to always request an OS-assigned port, or specify a fixed port. `daemon port` saves the next-cold-start policy without changing a running Host and prints a stderr notice about the next cold start; it takes effect after an explicit `daemon restart`, and authenticated ready `daemon status` prints the actual `bind-host=<address>` and `port=<port>`. `daemon enable` / `disable` return `SERVICE_NOT_INSTALLED` (exit 3) without an installed unit; failed systemd residuals are cleared on install/uninstall, and `daemon status` reports a loaded failed unit as `unit-state=failed`. See the [Daemon guide](docs/user/daemon.md#inspect-and-manage-one-profile).

Windows supports the independent Host, interactive Daemon Client, management commands, official Web frontend and local ACP (Named Pipe). Plain `daemon install` is unavailable; `daemon install --autostart` registers a login task for the current ordinary user, and `daemon uninstall` removes the task without stopping the independent Host. Windows does not support `/reload-client`; use `/exit` and relaunch to adopt an updated build.

`daemon install` only creates or verifies the optional Profile service definition or login task; it does **not** start or migrate the Host. On Linux, `daemon install --autostart` installs and enables login startup (preserving an existing unit's bytes; an enablement failure keeps the unit and points to retrying `daemon enable`); macOS supports `--autostart` on a fresh install (login and abnormal-exit recovery); Windows `--autostart` is login-only. Existing service definitions are not automatically rewritten. Interruption notices from `daemon stop` / `restart` / `uninstall` appear only when a live Host or managed service was actually stopped. `/settings → Host → Daemon setup` performs one read-only `daemon status` on open and offers platform/state-valid service actions (it withholds in-TUI uninstall of a managed Host and never starts or stops the Host). `daemon stop` and `restart` may interrupt in-flight Turns/Jobs across Clients; a running manager is not Host readiness. See the [Daemon guide](docs/user/daemon.md#optional-os-supervision).

On Linux and macOS, after an explicit `daemon stop` or `daemon restart` stops or replaces the Host, a safe idle PiTui Client waits up to 60 seconds to attach to a compatible new Host in the same Profile and reopens the same committed Session or sessionless view without starting or stopping a Host or replaying work; Windows remains manual. See the [Daemon guide](docs/user/daemon.md).

Only within the same DSH runtime and compatible wire protocol can an existing Host continue serving work after a package update; explicitly run `daemon restart` to adopt new Host code. Across a DSH runtime change (for example 0.7.1 / DSH 0.3.0 to 0.8.0 / DSH 0.4.0-rc.1) or a protocol boundary, follow the stop-before-upgrade procedure above. No routine uninstall is needed for compatible existing service definitions. See the [Daemon guide](docs/user/daemon.md).

## Multi-client access

### TUI

In Daemon mode, run `dsh --profile pi-tui` in another terminal to attach to the same Profile's Host. Start a separate Session or explicitly open an existing one with `/sessions`.

### Remote TUI (LAN / remote access)

The Host binds `127.0.0.1` by default. In `/settings → Host → Remote access`, inspect and edit the **next-Host-start** `bindHost` (a concrete IPv4/IPv6 literal), `port` (`auto` / `0` / `1–65535`), `publicUrl` (an advertised base URL for a reverse proxy, Tailscale Serve or a tunnel) and `trustedHosts`. Saving does not change the running Host and takes effect after an explicit `daemon restart`. `publicUrl` is never added to `trustedHosts` automatically, and plaintext HTTP on a non-loopback bind shows a credential warning. `Copy login link` works while `/web` is off.

Connect to a remote Host from another machine (the URL contains no query, fragment or credentials; the login token is exchanged only through interactive login):

~~~sh
dsh --profile pi-tui remote http://192.168.1.20:3081
dsh --profile pi-tui remote https://proxy.example/ui/ --session mysql
dsh --profile pi-tui remote logout http://192.168.1.20:3081
~~~

The Remote TUI supports interactive login, `--relogin`, `--session` and `--preset`; it caches credentials in `$DSH_HOME/pi-tui-remote/credentials.json` (0700 directory, 0600 file) and renews them in the background. `remote logout <host-url>` removes one local cache entry without contacting the Host. `-c/--continue` is not supported in Remote mode, and a Remote Client has no local Host administration, recovery, reload or Companion capabilities.

Headless read/management commands never start a Host, TUI or Session:

~~~sh
dsh --profile pi-tui remote status
dsh --profile pi-tui remote link
~~~

`remote status` reports reachability, the actual bound address/port, `publicUrl`, `trustedHosts` and plaintext HTTP/port-policy advisories without any token; `remote link` prints only the running Host's authenticated login URL (even with `/web` off).

### Official Web frontend

Web is disabled by default. With the Host running, use `/web` in the TUI or:

~~~sh
dsh --profile pi-tui web enable
dsh --profile pi-tui web url
~~~

Also available: `web status`, `web open`, and `web disable`. The URL contains an authentication token; treat it as a secret.

### ACP

The local Limited ACP v1 interface is disabled by default. With the Host running:

~~~sh
dsh --profile pi-tui acp enable
dsh --profile pi-tui acp status
~~~

Confirm `acp=enabled`, then configure `dsh --profile pi-tui acp stdio` as the external ACP client's stdio command, not as an interactive TUI command.

Supports Session listing, creation, resume, history, Prompt, streaming, approvals, questions, model configuration, Session-scoped System Prompt and MCP. Each connection can hold up to eight Session Views; each Session permits one ACP View at a time, without limiting TUI Views. Third-party plugin startup stdout may contaminate the protocol. See the [Daemon guide](docs/user/daemon.md#external-acp-client-over-stdio) for setup and limitations.

Web and ACP management commands do not start a Host. The TUI's `/web` and `/acp` settings pages manage the running Host state separately from the next-start `Start automatically` preference; neither changes the other.

### Native Client

`@xmoon76/dsh-pi-tui/native-client` is a typed, headless ESM API for third-party applications and automation. Supports Linux, macOS and Windows x64, with Node.js `^24.22.3 || >=26.13.1` and an installed DSH runtime inside the [DSH compatibility window](docs/user/dsh-compatibility.md#semver-window-matching).

Use `attachNativeClient` to connect to an already running same-user local Host, or `attachRemoteNativeClient` / `loginNativeRemote` / `logoutNativeRemote` to attach to an authenticated Remote Host (explicit interactive login, credential cache, cache-only attach, local logout). Native API 2 supports absolute Host file paths with optional `hostId`/`baseFile`, Workspace environment reads/writes and passive resource checks, `resumeQueue()`, `searchSessions` with `archived`/`expanded`/`seen`/`continuation` and `available`/`complete`/`progressState`, mutually exclusive Schedule `workspaceId`/`cwd` creation targets, plus `forkSession`, `listFiles`, `observeJobs`, `readPendingInteractions` / `answerQuestion` / `respondApproval` under `interactionMode: 'live-query'`, and Host Schedule / MCP manager capabilities. It subscribes to Session state and optionally provides approval/question handling, Session-scoped MCP and System Prompt. It does not start the Host, TUI, Web or ACP; closing the Client does not stop the Host.

See the [Native Client guide](docs/user/native-client.md) for the API, installation anchor, identity verification and outcome semantics.

### Terminal integration

When launched inside [Herdr](https://github.com/herdrdev/herdr), the TUI can report Agent status and provide Profile-pinned recovery commands for durable Sessions where the Herdr Client supports them.

Companion panes support the tmux, zellij, wezterm, tern, rex and herdr-app host adapters and can carry terminals, Jobs, Subagents, Sides and Advanced extension panels in a split; `/terminals` (`/term`) manages Session terminals, creation and fullscreen attach.

Terminals supporting the [OSC 7577 Program Resume Protocol v0.5](https://www.superlogical.com/rex/docs/build/program-resume), such as Rex, receive an exact cold-start resume command for the committed main Session when they inject `OSC7577_TOKEN`. OSC 7577 accepts a standard overlay-free local interactive Daemon launch (v1 target) and a `dsh-pi-ctl` default fast launch carrying exactly one verified managed overlay under `$XDG_CONFIG_HOME/dsh-pi-ctl/startup-overlays/v1/` (default `~/.config/dsh-pi-ctl/startup-overlays/v1/`). The frozen cold-start resume command reuses the official Node/CLI and, with a managed overlay, carries `--patch <managed-file>` between `--profile` and `--session`. The existing exclusion contract remains unchanged: any user `--patch` (including an internal managed overlay stacked with a user overlay), `--preset`, Remote/TSP, SSH/multiplexers, `NODE_OPTIONS` and other existing rejections remain excluded. Compatible Client reload retains the record and normal manual exit clears it; signals, terminal loss, crashes and HMR do not clear the record. The managed overlay cache directory is a persistent dependency of saved terminal resume targets and is not cleaned automatically; remove it manually only when no Supervisor is active and no terminal resume records referencing it are needed anymore. After a DSH/PiTUI upgrade or manual cleanup, saved frozen targets may become invalid; reopen the Session manually with the current `dsh-pi-ctl` (using `--no-fast` when needed). Record acceptance was verified with Rex 0.1.0-preview.25; real macOS and Linux x64 testing verified exact replay of the local fast warm/cold resume command. Automatic restart recovery in a real Rex instance, persistence across Server restart and automatic trust-rule execution remain unverified.

## Platform notes

Daemon is the sole runtime mode on Linux, macOS and Windows; unsupported platforms or a non-interactive TTY fail closed and never fall back to Direct. `DSH_PI_TUI_BACKEND=direct` is retired and fails closed before startup. Windows Daemon supports ordinary users with a local fixed-NTFS Profile; interactive TUI requires a real terminal. See the [Daemon guide](docs/user/daemon.md) for detailed platform requirements.

## Settings, extensions and development

`/settings` is the unified adaptive fullscreen Settings workspace, with grouped editing, Web Search / Fetch and MCP Servers workbenches, Computer Use application management, Remote access, Daemon setup, Subagent settings, Default Team mode, Auxiliary models and Companion pane configuration. `/plugins`, `/footer` and `/keybindings` are shortcuts; `/keybindings conflicts` opens the Keyboard shortcuts Conflicts view. Host configuration uses official readback; an enabled Host package is not necessarily an active `./tui` extension in the current Client.

Public extensions have **Stable / Advanced / Unstable** tiers: see the [authoring guide](docs/extensions/authoring.md), [Stable API](docs/extensions/stable.md) and [tier contract](docs/extensions/tiers.md). The Advanced tier provides `advanced.companion.panel`; plugins can register and open Companion panels through `ui.companion.registerPanel` / `openPanel` (see the [Advanced guide](docs/extensions/advanced.md)). Client-local `./tui` loading and per-package persisted settings are supported; Forge and a Plugin Marketplace are not delivered.

For development:

~~~sh
mise install --locked
mise run setup
mise run build
mise run typecheck
~~~

Read [AGENTS.md](AGENTS.md), the [development guide](docs/guides/development.md) and [documentation index](docs/README.md). The [release checklist](docs/guides/releasing.md) owns full release verification.

## Changelog and license

- [中文 CHANGELOG](CHANGELOG.md) / [English CHANGELOG](CHANGELOG.en.md)
- [MIT License](LICENSE)
