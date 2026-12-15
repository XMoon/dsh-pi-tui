# dsh-pi-tui

English | [简体中文](README.md)

[![npm](https://img.shields.io/npm/v/@xmoon76/dsh-pi-tui.svg)](https://www.npmjs.com/package/@xmoon76/dsh-pi-tui)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**A terminal frontend for DeepSeek Harness with independent background execution, shared Sessions and programmatic access.**

**Daemon** is the default on Linux, macOS and Windows when no backend is explicitly selected: an independent local Host owns Sessions, Agents and background work while terminal Clients detach and reconnect. Multiple TUIs, the official Web frontend, local ACP and Native Client can access the same Host.

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) remains the authority for the Agent Loop, models, tools, persistence, permissions and concurrent writes. `dsh-pi-tui` is a third-party frontend, not a second Agent Runtime.

![dsh-pi-tui](docs/dsh-pi-tui.png)

![One Daemon Host and multiple clients](docs/dsh-pi-tui-shared-session.svg)

> **Shared Sessions, not shared terminal screens.** Clients use the same official Host Session/Agent capabilities; writes, approvals and cancellation remain subject to Host permissions and concurrency rules. Daemon access is local and same-user, not a public TCP remote service.

## Installation and upgrade

**Important: 0.7.0 is incompatible with DSH 0.4.0 and newer versions (including prereleases), and with versions before DSH 0.3.0-rc.1. Do not independently upgrade DSH to the latest version.**

**Upgrading from an old Host:** the protocol changes from `local/2` to `local/3`. Finish in-flight Turns/Jobs, back up the Profile, Sessions and required data, and stop the old Host using its matching CLI before installing the new version:

~~~sh
dsh --profile pi-tui daemon stop
~~~

A newer Client does not automatically stop or replace an incompatible Host. If already upgraded, follow the controlled stop/restart procedure in the [Daemon guide](docs/guides/daemon.md). Changing DSH runtime is not a hot upgrade; in-place rollback across DSH data versions is not guaranteed.

### Exact version pairing (0.7.0)

**0.7.0 requires Node.js ≥24.22.3 and DSH `>=0.3.0-rc.1 <0.4.0-0`. DSH 0.3.0-rc.2 is recommended** (the exact qualification target for this release). For a reproducible installation, pin both package versions:

~~~sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.3.0-rc.2
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.7.0
dsh --profile pi-tui
~~~

| TUI | DSH | Status |
|---|---|---|
| `0.7.0` | `>=0.3.0-rc.1 <0.4.0-0`; recommended `0.3.0-rc.2` | **This release** |
| `0.6.0` | `>=0.2.2-rc.3 <0.2.3-0`; recommended `0.2.2-rc.5` | Historical compatible release |
| `0.5.6` | `0.2.2-rc.1` | Historical compatible release |
| `0.5.5` | `0.2.1-rc.5` | Historical compatible release |

**Fresh install:** The DSH plugin command above installs the TUI without manually adding `@deepseek-ai/dsh-client-store`, `zustand` or `immer`. A failed Daemon Client startup reports its own `$DSH_HOME/logs/pi-tui-client/startup-*.log` file; `daemon logs` covers Host logs only.

The npm `@latest` tag follows the published stable line; use the exact pairing above for reproducible 0.7.0 installations. See the [compatibility guide](docs/guides/dsh-compatibility.md) for historical pairings.

### Install and upgrade with dsh-pi-ctl

With a compatible DSH already installed, the optional companion CLI [dsh-pi-ctl](https://github.com/XMoon/dsh-pi-ctl) selects a PiTUI version using the actual DSH version and published compatibility matrix, without manually looking up a pairing.

First installation and launch:

~~~sh
npm install -g @xmoon76/dsh-pi-ctl --registry=https://registry.npmjs.org
dsh-pi-ctl --profile pi-tui install
dsh-pi-ctl --profile pi-tui tui
~~~

For an existing PiTUI installation, check the recommended version first, then follow the safe upgrade requirements above:

~~~sh
dsh-pi-ctl --profile pi-tui upgrade --check
dsh-pi-ctl --profile pi-tui upgrade
~~~

To pin installation or upgrade to 0.7.0, use `dsh-pi-ctl --profile pi-tui install 0.7.0` or `dsh-pi-ctl --profile pi-tui upgrade 0.7.0`. CTL does not automatically upgrade DSH or start, stop or restart the Host during installation or upgrade.

### Next / npm line (validation)

The TUI `@next` channel and DSH `@alpha` channel are independent moving pointers. Verify their actual published versions and peer/engine ranges before combining them:

~~~sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@alpha
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@next
dsh --profile pi-tui
~~~

## Companion CLI: management and agent automation

[dsh-pi-ctl](https://github.com/XMoon/dsh-pi-ctl) is an optional, independently installed CLI for everyday management, shell scripts and AI agents.
It supports launching, installing and upgrading PiTUI, Daemon management, Session queries and prompt submission, live observation and explicit live Question / Approval interaction.
Native commands attach to an existing same-user local Daemon Host and share Sessions with the TUI without installing another Agent Runtime.

Supports Linux, macOS and Windows x64. The recommended pairing for CTL 0.1.0 is PiTUI 0.7.0 + DSH `0.3.0-rc.2`; see the companion project for compatibility details and usage.

See the installation and upgrade instructions above; run `dsh-pi-ctl --help` for available commands.

## Features

### Agents, tasks and sessions

- **Agent and tools:** streamed Markdown, Thinking / Tool / Context disclosure, approvals and Questions, model/reasoning-effort selection, Plan, Goal and Todo.
- **Session Browser and workspaces:** `/sessions` offers Workspace/Tree/Flat views, Activity/Updated sorting, archive filters, pin/unpin, rename and fork. `F2` opens Details; `Space` reads the committed Transcript without switching Sessions. Select a registered Workspace and press `F3` to rename, reorder or remove its registration without deleting files or Sessions. Supports `/new`, `/resume`, `/fork`, `/rewind`, `--session` and `--continue`. Automatic new Sessions may reuse eligible unclaimed blanks, while explicit resume permits intentional sharing.
- **Team / Subagent / Job:** toggle Root Agent Team in `/model`; `/tasks` displays Work/Team, nested Subagents and Jobs. Subagents are expanded by default; retained Job history is optionally disclosed.
- **Presets:** bare `/preset` opens a two-page Catalog + Details surface — search, Built-in/Custom groups and state chips; browsing and reading Details never write. Only the explicit bottom actions `Use next` / `Use session` and `Set default` apply a preset or save the new-session default. `/preset status`, `/preset default [<id>]` and `/preset <id>` remain available.
- **Input and shell:** `@file` completion, image and file attachments, `Ctrl+V` image paste, `!` / `!!` Host Shell, external editor, customizable Footer. On Windows Direct and Daemon, `!` / `!!` run on the Host with the official PowerShell shell; the sandbox uses DSH's ACL backend with partial enforcement, and native command/variable/git completion is unavailable (ordinary path completion remains).
- **Reading and search:** `/display` switches Full / Focus / Compact (Compact by default when unset; explicit preferences are preserved), with Transcript View / Full search, folding and `Ctrl+R` prompt history search. Daemon uses Host history with cross-Client search, progressive results and automatic paging; Up/Down recalls the current Session, and an unused blank Session can temporarily borrow same-directory history.
- **Settings and plugins:** unified adaptive Settings layouts, grouped configuration editing, Web Search / Fetch and MCP workbenches, Computer Use application management, provider authorization and credentials, approvals, Plugin Manager, dynamic Extension Settings and Client-local `./tui` plugin loading.
- **Images and delivery:** terminal-gated image/static SVG/charts, `/view-image`, `/deliverables`, `/export`; Kitty, SIXEL and supported iTerm2 paths.
- **Optional experimental renderer:** `DSH_PI_TUI_RENDERER=tsp` enables a subset of Tern TSP native Transcript/Work Hub interactions; it does not replace every PiTui Settings/Plugins surface.

### Useful commands and default keys

| Command / key | Use |
|---|---|
| `/sessions` · `/resume` · `/new` | Find or start sessions |
| `/model` · `/tasks` · `/plan` · `/goal` | Models, jobs and Agent modes |
| `/preset` | Browse/apply a session preset or save the new-session default |
| `/settings` · `/plugins` · `/keybindings` | Configuration and extensions |
| `/display` · `/export` · `/deliverables` | Reading and exporting |
| `Ctrl+F` · `Ctrl+Shift+F` | Rendered-view / available Session-history search |
| `Ctrl+R` · `Ctrl+G` | Prompt history / external editor |
| `F2` · `Space` (in `/sessions`) | Session Details / full committed Transcript |
| `Ctrl+O` · `Alt+T` | Tool/Context and Thinking disclosure |
| `Ctrl+C` · `Ctrl+D` | Ctrl+C clears editable drafts first, then cancels work or confirms exit (three-second window); Ctrl+D retains its editor/exit behavior |
| `!` · `!!` | Host Shell with / without Session persistence |

These are default mappings and common entries; `/keybindings` shows the **effective** keys after customizations. Type `/` to search and select commands and available Skills; use `/skill <name> [args]` to invoke a Skill explicitly (including when a same-named command would otherwise win), while bare `/skill` only prints its usage. `/transcript` exports the official Markdown transcript; `/export` creates a separate ZIP archive saved on the Client filesystem. `PI_IMAGE_PROTOCOL=none` disables pixel previews, not attachments.

## Daemon management

With the default Daemon mode, run `dsh --profile pi-tui` to start or attach to the Host. No system service is required. Eligible cold launches offer backend selection and optional service setup; Later saves nothing. Existing explicit Direct users receive a migration recommendation. Manage these choices under `/settings → Host → Backend`.

The usual Daemon TUI `/exit` / `/quit` **detaches the Client, not the Host**. When the current Session is working, the TUI offers explicit exit choices. Management commands operate only on the selected Profile:

~~~sh
dsh --profile pi-tui daemon status
dsh --profile pi-tui daemon logs --lines 200
dsh --profile pi-tui daemon start
dsh --profile pi-tui daemon stop
dsh --profile pi-tui daemon restart
dsh --profile pi-tui daemon install   # Linux / macOS
dsh --profile pi-tui daemon enable    # Linux login startup
dsh --profile pi-tui daemon disable   # Linux withdraw login startup
dsh --profile pi-tui daemon install --autostart  # macOS login + recovery; Windows login-only
dsh --profile pi-tui daemon uninstall # Linux / macOS; Windows login task
~~~

Windows supports the independent Host, interactive Daemon Client, management commands, official Web frontend and local ACP (Named Pipe). Plain `daemon install` is unavailable; `daemon install --autostart` registers a login task for the current ordinary user, and `daemon uninstall` removes the task without stopping the independent Host. Windows does not support `/reload-client`; use `/exit` and relaunch to adopt an updated build.

`daemon install` only creates or verifies the optional Profile service definition or login task; it does **not** start, enable or migrate the Host. Linux uses install then explicit enable; macOS supports `--autostart` on a fresh install (login and abnormal-exit recovery); Windows `--autostart` is login-only. Existing service definitions are not automatically rewritten. `daemon stop` and `restart` may interrupt in-flight Turns/Jobs across Clients; a running manager is not Host readiness. See the [Daemon guide](docs/guides/daemon.md#optional-os-supervision).

Only within the same DSH runtime and compatible wire protocol can an existing Host continue serving work after a package update; explicitly run `daemon restart` to adopt new Host code. Across the 0.6.0 protocol boundary, follow the stop-before-upgrade procedure above. No routine uninstall is needed for compatible existing service definitions. See the [Daemon guide](docs/guides/daemon.md).

## Multi-client access

### TUI

In Daemon mode, run `dsh --profile pi-tui` in another terminal to attach to the same Profile's Host. Start a separate Session or explicitly open an existing one with `/sessions`.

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

Supports Session listing, creation, resume, history, Prompt, streaming, approvals, questions, model configuration, Session-scoped System Prompt and MCP. Each connection can hold up to eight Session Views; each Session permits one ACP View at a time, without limiting TUI Views. Third-party plugin startup stdout may contaminate the protocol. See the [Daemon guide](docs/guides/daemon.md#external-acp-client-over-stdio) for setup and limitations.

Web and ACP management commands do not start a Host. The TUI's `/web` and `/acp` settings pages manage the running Host state separately from the next-start `Start automatically` preference; neither changes the other.

### Native Client

`@xmoon76/dsh-pi-tui/native-client` is a typed, headless ESM API for third-party applications and automation. Supports Linux, macOS and Windows x64, with Node.js 24.x (≥24.22.3) and exactly DSH 0.3.0-rc.2.

Use `attachNativeClient` to connect to an already running same-user local Host, access official Session, Workspace, Prompt, Command, Job, file and attachment capabilities, subscribe to Session state, and optionally provide approval/question handling, Session-scoped MCP and System Prompt. It does not start the Host, TUI, Web or ACP; closing the Client does not stop the Host.

See the [Native Client guide](docs/guides/native-client.md) for the API, installation anchor, identity verification and outcome semantics.

### Terminal integration

When launched inside [Herdr](https://github.com/herdrdev/herdr), the TUI can report Agent status and provide Profile-pinned recovery commands for durable Sessions where the Herdr Client supports them.

Terminals supporting the [OSC 7577 Program Resume Protocol v0.5](https://www.superlogical.com/rex/docs/build/program-resume), such as Rex, receive an exact resume command for the committed main Session when they inject `OSC7577_TOKEN`. Direct and Daemon support it; compatible Client reload retains the record and normal manual exit clears it. Signals, terminal loss, crashes and HMR do not clear the record. Record acceptance and manual Direct command replay were verified with Rex 0.1.0-preview.25; automatic restart recovery, persistence across Server restart and automatic trust-rule execution remain unverified.

## Direct compatibility mode and platform notes

Direct remains explicitly selectable through `/settings → Host → Backend` or an environment override, and is still the default on other platforms. Direct is planned for retirement and may be removed in the next release; this is not a promise of removal.

~~~sh
DSH_PI_TUI_BACKEND=direct dsh --profile pi-tui
~~~

PowerShell:

~~~powershell
$env:DSH_PI_TUI_BACKEND='direct'; dsh --profile pi-tui
~~~

The environment override takes precedence over the Profile without saving it. The POSIX prefix applies only to that invocation; the PowerShell assignment persists in the current shell. Run `Remove-Item Env:DSH_PI_TUI_BACKEND` or close the shell to return to the Profile setting or default. Switching backends applies only at the next cold launch and never automatically migrates or stops a Host. If a Host still owns the Session, follow existing Writer and Host management rules for safe release rather than forcing ownership.

Windows Daemon supports ordinary users with a local fixed-NTFS Profile; interactive TUI requires a real terminal. See the [Daemon guide](docs/guides/daemon.md) for detailed platform requirements.

## Settings, extensions and development

`/settings` is the unified adaptive fullscreen Settings workspace, with grouped editing, Web Search / Fetch and MCP Servers workbenches, and Computer Use application management. `/plugins`, `/footer` and `/keybindings` are shortcuts; `/keybindings conflicts` opens the Keyboard shortcuts Conflicts view. Host configuration uses official readback; an enabled Host package is not necessarily an active `./tui` extension in the current Client.

Public extensions have **Stable / Advanced / Unstable** tiers: see the [authoring guide](docs/extensions/authoring.md), [Stable API](docs/extensions/stable.md) and [tier contract](docs/extensions/tiers.md). Client-local `./tui` loading and per-package persisted settings are supported; Forge and a Plugin Marketplace are not delivered.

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
