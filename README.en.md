# dsh-pi-tui

English | [简体中文](README.md)

[![npm](https://img.shields.io/npm/v/@xmoon76/dsh-pi-tui.svg)](https://www.npmjs.com/package/@xmoon76/dsh-pi-tui)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**A terminal frontend for DeepSeek Harness. One Host, with TUI, Web and ACP clients accessing the same Agent Session.**

**Daemon** is the default on Linux/macOS/native Windows 11 x64; **Direct** remains explicitly selectable and is the default elsewhere. An independent local Host retains Sessions and ongoing work as terminal Clients disconnect and reconnect; other TUIs, the official Web frontend and local ACP clients can access Sessions on the same Host.

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) remains the authority for the Agent Loop, models, tools, persistence, permissions and concurrent writes. `dsh-pi-tui` is a third-party frontend, not a second Agent Runtime.

![dsh-pi-tui](docs/dsh-pi-tui.png)

![Direct TUI and a daemon Host shared by TUI, Web and ACP clients](docs/dsh-pi-tui-shared-session.svg)

> **Shared Sessions, not shared terminal screens.** Multiple TUI clients can view the same Session; Web and ACP use the Host's official Session/Agent capabilities. Prompt admission, approvals, cancellation and writes remain subject to Host permission and concurrency rules. ACP permits at most one ACP View per Session at a time (without limiting TUI Views), and ACP v1 is a bounded protocol subset. Daemon access is **local, same-OS-user** functionality, not a public TCP remote service.

## Install into a DSH profile

### Stable / latest

**0.6.0 is the stable release described by this README (npm `@latest`).** The recommended DSH pairing is **0.2.2-rc.5**. Install DeepSeek Harness first, then the TUI bundle into the `pi-tui` profile:

~~~sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.2.2-rc.5
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@latest
dsh --profile pi-tui
~~~

### Exact version pairing (0.6.0)

**0.6.0 requires Node.js ≥24.9.0 and DSH `>=0.2.2-rc.3 <0.2.3-0`. DSH 0.2.2-rc.5 is recommended** (the exact qualification target for this release). For a reproducible installation, pin both package versions:

~~~sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.2.2-rc.5
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.6.0
dsh --profile pi-tui
~~~

| TUI | DSH | Status |
|---|---|---|
| `0.6.0` | `>=0.2.2-rc.3 <0.2.3-0`; recommended `0.2.2-rc.5` | **This release** |
| `0.5.6` | `0.2.2-rc.1` | Historical compatible release |
| `0.5.5` | `0.2.1-rc.5` | Historical compatible release |

**Fresh install:** The DSH plugin command above installs the TUI without manually adding `@deepseek-ai/dsh-client-store`, `zustand` or `immer`. A failed Daemon Client startup reports its own `$DSH_HOME/logs/pi-tui-client/startup-*.log` file; `daemon logs` covers Host logs only.

**Upgrade precaution:** Before changing the DSH Runtime, finish in-flight Turns/Jobs, stop the previous Host and back up Profiles, Sessions and required data. Cross-DSH schema downgrade in place is not guaranteed. Do not pair 0.6.0 with rc.2 or earlier, or the 0.2.3 and newer families (including prereleases). See the [compatibility guide](docs/guides/dsh-compatibility.md) for historical pairs and recovery.

### Next / npm line (validation)

The TUI `@next` channel and DSH `@alpha` channel are independent moving pointers. Verify their actual published versions and peer/engine ranges before combining them:

~~~sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@alpha
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@next
dsh --profile pi-tui
~~~

## Features

### Two modes, one DSH Session authority

| | Direct | Daemon (default on Linux/macOS/Windows 11 x64) |
|---|---|---|
| Launch | `DSH_PI_TUI_BACKEND=direct dsh --profile pi-tui` (PowerShell: `$env:DSH_PI_TUI_BACKEND='direct'; dsh --profile pi-tui`) | `dsh --profile pi-tui` without an environment override or saved Direct preference |
| Process | TUI and Host in one process | Independent Host; TUI is a detachable Client |
| Frontends | Current in-process terminal surface | Multiple TUIs + official Web + optional local ACP on one Host/Session |
| Exit | Ends the Direct application | Normally detaches only the Client; does not stop Host |
| Service | No separate management | Optional Linux systemd user service / macOS LaunchAgent / Windows login task |

You can also save `Daemon` under `/settings → Host → Backend` for the **next cold launch**. `DSH_PI_TUI_BACKEND` takes precedence over the Profile setting without saving it. The POSIX command prefix applies only to that invocation; the PowerShell assignment persists in the current shell, so run `Remove-Item Env:DSH_PI_TUI_BACKEND` or close that shell before returning to the Profile setting or default. Selecting a backend does not hot-migrate a Host. Installing an OS user service is optional, not a prerequisite. Sessions and Agents remain Host-owned.

### Agents, tasks and sessions

- **Agent and tools:** streamed Markdown, Thinking / Tool / Context disclosure, approvals and Questions, model/reasoning-effort selection, Plan, Goal and Todo.
- **Sessions and workspaces:** `/sessions` browses Sessions by workspace with live status, title-first rows and an automatic overview; `F2` opens full Details and `Space` reads the committed Transcript without switching Sessions. Supports `/new`, `/resume`, `/fork`, `/rewind`, `--session` and `--continue`. Daemon can reuse eligible blank Sessions.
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

These are default mappings and common entries; `/keybindings` shows the **effective** keys after customizations. Type `/` to search and select commands and available Skills; use `/skill <name> [args]` to invoke a Skill explicitly (including when a same-named command would otherwise win), while bare `/skill` only prints its usage. `/transcript` currently uses the official Direct Markdown export; `/export` creates a separate ZIP archive saved on the Client filesystem. `PI_IMAGE_PROTOCOL=none` disables pixel previews, not attachments.

## Daemon quick start (Linux / macOS / native Windows 11 x64)

A system service is not required to start a standalone Host. Try one launch (the interactive Daemon Client supports Linux/macOS and native Windows 11 x64 ordinary users on a local fixed-NTFS Profile):

~~~sh
DSH_PI_TUI_BACKEND=daemon dsh --profile pi-tui
~~~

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

Within the **same DSH Runtime and Profile**, update the installed TUI bundle through official plugin management. The old Host may continue serving existing work; explicitly run `daemon restart` when you want its static code replaced (with an interruption). Same-Profile older service definitions do not require a routine uninstall first. **Changing DSH Runtime** is not a hot upgrade; stop, back up and cold start a supported pair. See the [Daemon guide](docs/guides/daemon.md).

## Web, ACP and other clients share the Host Session

The **official Web frontend** and optional local ACP listener use the same Daemon Host and its official Session/Agent authority. The Web frontend is default-off and can be enabled on a running Host:

~~~sh
dsh --profile pi-tui web enable
dsh --profile pi-tui web url
dsh --profile pi-tui web status
~~~

Also available: `web disable` / `web open`. The commands do **not** start a Host or create a Session. The `web url` output contains an authentication token: handle it as a secret. The official Web page lets users select sessions held by that Host.

In a connected Daemon TUI, `/web` opens **`Settings → Host → Web UI`** directly: the same page shows the running Host's live state and actions (Open in browser / Copy access link / Enable / Disable, with a confirmation before disabling) and the `Start automatically` preference that applies **only to the next Host start**. Neither changes the other, and the launch link is read only by an explicit Open/Copy and never painted.

In a connected Daemon TUI, `/acp` opens **`Settings → Host → ACP access`** directly: the same page shows the running Host's local ACP listener state (Enabled / Disabled / Changing / Unavailable; on Direct it states `Unavailable · Split Host only`), `Enable ACP` and a two-step-confirmed `Disable ACP…`, `Copy client command` — the exact `dsh --profile … acp stdio` command of the proven Profile, read only by that explicit copy — the `Start automatically` preference that applies **only to the next Host start**, and the `Client Setup` guidance. The runtime state and the next-start preference are separate authorities: toggling the running Host never changes the preference, saving the preference never starts or stops the current listener, and leaving the page or the TUI never undoes an accepted Host change.

**ACP v1** is a default-off, same-user local interface. An external ACP client joins through the current Profile's public `dsh --profile pi-tui acp stdio` command: it relays that client's stdio to the existing Host's local ACP listener. It creates **no** second Host, Agent, Session or Writer and never starts the Host or enables the listener by itself. It is the stdio command you configure in an ACP client, not a command whose interactive terminal is expected to show a TUI.

The listener's runtime state can also be read and toggled without opening a TUI (these commands never start a Host either):

~~~sh
dsh --profile pi-tui acp status
dsh --profile pi-tui acp enable
dsh --profile pi-tui acp disable
~~~

`acp status` is read-only and prints one `acp=enabled|disabled|changing|unavailable` line; `acp enable` / `acp disable` send exactly one write and print the state the Host actually reached — a `changing` state or a lost response is never guessed as success. They manage only the running Host of the current Profile: they do not change the next-launch `autoStart`, do not stop the Host/Agent/Session/TUI, and `disable` closes existing ACP peers and stops accepting new ones.

Preparation: start and confirm the Host, then switch the listener to **Enabled** from a connected Daemon TUI with `/acp` (or with the headless `acp enable`) — its next-start-only `Start automatically` preference lives in `/settings → Host → ACP access` — confirm `acp=enabled` with `daemon status` or `acp status`, and only then put the command into the external ACP client's stdio command configuration:

~~~sh
dsh --profile pi-tui daemon start
dsh --profile pi-tui daemon status        # host=ready, acp=enabled
# In the external ACP client's stdio command configuration:
dsh --profile pi-tui acp stdio
~~~

The trusted default Profile keeps stdout to ACP protocol bytes; third-party plugins that write stdout during early startup can still pollute it. Local ACP supports Session listing, creation, resume, history loading, prompt, cancel and close, with streamed replies, Thinking, tool progress, plans, interactive questions and approvals. Compatible clients can also change Session model, Reasoning Effort, Plan Mode and Agent Team, use available commands and Skills, request manual compaction, exchange images and embedded resources, and append a Session-scoped system prompt. Client-declared stdio and Streamable HTTP MCP servers are supported (up to four in aggregate per Session). One ACP connection may hold up to eight Session Views; each Session permits only one ACP View at a time, with no such limit on TUI Views. ACP remains a same-user local interface (Unix socket on Linux/macOS, Named Pipe on Windows), with no Host-wide MCP management, Legacy SSE, Session deletion or Fork. It is still **Limited ACP v1**. See the [Daemon guide](docs/guides/daemon.md#external-acp-client-over-stdio) for setup and limitations.

When launched inside [Herdr](https://github.com/herdrdev/herdr), the TUI can report Agent status and provide Profile-pinned recovery commands for durable Sessions where the Herdr Client supports them.

Terminals supporting the [OSC 7577 Program Resume Protocol v0.5](https://www.superlogical.com/rex/docs/build/program-resume), such as Rex, receive an exact resume command for the committed main Session when they inject `OSC7577_TOKEN`. Direct and Daemon support it; compatible Client reload retains the record and normal manual exit clears it. Signals, terminal loss, crashes and HMR do not clear the record. Record acceptance and manual Direct command replay were verified with Rex 0.1.0-preview.25; automatic restart recovery, persistence across Server restart and automatic trust-rule execution remain unverified.

## Settings, extensions and development

`/settings` is the unified adaptive fullscreen Settings workspace, with grouped editing, Web Search / Fetch and MCP Servers workbenches, and Computer Use application management. `/plugins`, `/footer` and `/keybindings` are shortcuts; `/keybindings conflicts` opens the Keyboard shortcuts Conflicts view. Host configuration uses official readback; an enabled Host package is not necessarily an active `./tui` extension in the current Client.

Public extensions have **Stable / Advanced / Unstable** tiers: see the [authoring guide](docs/extensions/authoring.md), [Stable API](docs/extensions/stable.md) and [tier contract](docs/extensions/tiers.md). Version 0.5.8 adds Client-local `./tui` loading and per-package persisted settings, but **does not deliver Forge or a Plugin Marketplace**.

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
