# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.8.1] - 2026-12-31

### Compatibility and upgrade

0.8.1 requires Node.js `^24.22.3 || >=26.13.1` and DSH `>=0.4.0-rc.1 <0.4.1-0`. The recommended exact pairing is DSH **0.4.0-rc.2** (the exact qualification target for this release). Within the same DSH runtime and compatible wire protocol, an existing Host can keep serving after the plugin update; run `daemon restart` explicitly to adopt new Host code. Crossing DSH runtimes still requires stopping the old Host first and then installing the matched new DSH and TUI; see the [compatibility guide](docs/user/dsh-compatibility.md).

```sh
dsh --profile pi-tui daemon stop
```

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.4.0-rc.2
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.8.1
dsh --profile pi-tui
```

The companion CLI [dsh-pi-ctl](https://github.com/XMoon/dsh-pi-ctl) can also install, upgrade or launch PiTUI:

```sh
npm install -g @xmoon76/dsh-pi-ctl@0.2.1
dsh-pi-ctl install 0.8.1
dsh-pi-ctl tui
```

With an existing PiTUI installation:

```sh
dsh-pi-ctl upgrade 0.8.1 --check
dsh-pi-ctl upgrade 0.8.1
```

CTL does not upgrade DSH or start, stop or restart the Host automatically. PiTUI 0.8.1 recommends launching through the companion `dsh-pi-ctl@0.2.1` to enable managed fast startup; running `dsh --profile pi-tui` directly still uses full official startup and does not enable fast startup. Version 0.2.1 keeps Native API 1/2 compatibility; its default fast startup requires PiTUI to expose the managed-overlay capability (available from 0.8.1), and older PiTUI falls back to full startup automatically. Historical compatible pairings: `@deepseek-ai/dsh@0.3.0-rc.5` + `@xmoon76/dsh-pi-tui@0.7.1`; `@deepseek-ai/dsh@0.2.2-rc.5` + `@xmoon76/dsh-pi-tui@0.6.0`.

### Added

- **Managed fast startup (headline launch mode; requires `dsh-pi-ctl`):** `dsh-pi-ctl@0.2.1` enables managed fast startup by default in interactive local terminals on macOS, Linux and Windows, while running `dsh --profile pi-tui` directly still uses full startup. PiTUI 0.8.1 computes an immutable managed overlay through its read-only `./supervisor-overlay` projection; the Supervisor keeps only startup rows and rows touched by an explicit CLI prefix `--patch`, while Host/Client still load all plugins. Ineligible environments or arguments fall back silently to full startup; `dsh-pi-ctl --no-fast tui ...` forces full startup. Measured on Node 24.22.3 / DSH 0.4.0-rc.2, warm startup is about **40%–45%** faster and cold startup about **16%–22%** faster. OSC 7577 cold-start resume (POSIX) supports one verified managed-overlay target (Windows supports fast startup but does not use OSC 7577). Requires `dsh-pi-ctl` 0.2.1+; older PiTUI falls back to full startup automatically.
- **Timeline and Worktree:** with the optional official `@deepseek-ai/dsh-timeline` plugin enabled, PiTUI provides a Timeline dock/overlay (Tasks, Reports, optional read-only Todo, `/timeline` and `Ctrl+T` when an active tree exists, priority/pause-resume/discussion actions and historical receipts); when the Host proves the `worktreeUi` capability, the Main Session provides a Worktree dock/overlay, default `Alt+G` and `/worktree` (create/name, missing-checkout recovery, archived cleanup and Session Inspector facts). The Timeline plugin is not installed by default, and neither surface has a TSP-native UI.
- **Queues, `/copy [n]` and terminal hand-back:** the Dock queue preview shows at most 3 items and converges with available height, yielding during active Question/Approval; interactive direct-child continuable viewers can open the read-only Queue Inspector from `Alt+I`, `Inspect` or `/queue` (one-shot/nested viewers cannot; no TSP/Native queue surface). `/copy [n]` copies the Nth-latest assistant reply (`1..50`, default 1, on Main/Side; invalid arguments fail before reading a Session). Attached terminals use the `Ctrl+]` prefix: `Ctrl+] d` or double `Ctrl+]` detaches, and `Ctrl+] h` confirms a hand-back to the Agent while staying attached.

### Changed

- **Layout and settings:** Session Hub uses a centered responsive window (two columns on wide screens, stacked list and Preview when space allows, list-first on narrow screens), and Terminals / Side / Team share single-line presentation; working status is embedded in the editor top border while reclaiming a row, and fullscreen `↓ Latest` gets a themed pill style; header title yield atomically gives up `default`/`info` badges while protecting `warning`/`error`/`success`; Settings dual-pane specialist pages (Plugins, MCP, Computer Use, Web Search/Fetch) distribute width elastically and fix the Web detail hit region.
- **Streaming and startup performance:** pure-text Assistant Markdown streaming reuses the component in place, Companion/Side/Viewer live input coalesces into fewer paints and reuses transcript projections, and Plugin Manager reads are narrowed to what each consumer needs, reducing startup and extension-refresh requests.
- **Vendored pi-tui upgraded to v1.12.0:** adopts upstream behavior (HTML comments hidden by default, link styling only for openable URLs, programmatic input fill placing the cursor at the end with one undo step, main-screen iTerm2 overlay hiding delegated upstream) and fixes stale Job Inspector chrome after scrolling, Markdown image-line copy, nested containers and Kitty repaint issues; selection copy preserves leading whitespace.

### Fixed

- **Lost draft on immediate submit after recovery:** a fresh Client resuming a Session on a replacement Host could restore the draft without dispatch while the Agent was still activating; submission now waits for the official session resolver and rechecks Session/Agent, Peer and remote lease before committing, while avoiding blind cold resume of Sides/Subagents.
- **UI hints and guidance:** ordinary foldable cards in fullscreen Focus now hint clicking instead of the ineffective `(ctrl+o to expand)`, and no generic expand hint is shown when the expand key is unavailable; the sessionless Welcome shows truthful guidance for all six Host Workspace states and removes fake interactive copy. TSP/Native surfaces remain unchanged.
- **Exclusive terminal handoff safety:** focus reporting is disabled before launching an external editor or child; teardown is prevented from writing reset sequences into a PTY still owned by the child, and fullscreen switching is refused during an active handoff or stopped state.
- **Dependency security:** updates `ws` to 8.23.4, addressing published high-severity DoS advisories.

## [0.8.0] - 2026-12-28

### Compatibility and upgrade

0.8.0 requires Node.js `^24.22.3 || >=26.13.1` and DSH `>=0.4.0-rc.1 <0.4.1-0`. The recommended exact pairing is DSH **0.4.0-rc.1** (the exact qualification target for this release).

Upgrading from DSH 0.3.x to 0.4.0-rc.1 crosses a DSH runtime and is not a hot upgrade. Finish in-flight Turns and Jobs, back up the Profile, Sessions and required data, and explicitly stop the old Host with its matching CLI before installing the matched new DSH and TUI; see the [compatibility guide](docs/user/dsh-compatibility.md) for data migration and rollback.

```sh
dsh --profile pi-tui daemon stop
```

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.4.0-rc.1
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.8.0
dsh --profile pi-tui
```

The companion CLI [dsh-pi-ctl](https://github.com/XMoon/dsh-pi-ctl) can also install or upgrade PiTUI:

```sh
npm install -g @xmoon76/dsh-pi-ctl@0.2.0
dsh-pi-ctl install 0.8.0
dsh-pi-ctl tui
```

For an existing PiTUI installation:

```sh
dsh-pi-ctl upgrade 0.8.0 --check
dsh-pi-ctl upgrade 0.8.0
```

CTL does not upgrade DSH or start, stop or restart the Host automatically. Version 0.2.0 is compatible with both Native API 1 and 2; the new 0.8.0 SDK capabilities and Remote Host access require PiTUI 0.8.0.

Historical compatible pairings: `@deepseek-ai/dsh@0.3.0-rc.5` + `@xmoon76/dsh-pi-tui@0.7.1`; `@deepseek-ai/dsh@0.2.2-rc.5` + `@xmoon76/dsh-pi-tui@0.6.0`.

### Breaking changes and migration

- **DSH `0.4.0-rc.1` runtime floor and upstream feature withdrawal:** 0.8.0 supports only DSH `>=0.4.0-rc.1 <0.4.1-0` and no longer supports 0.3.x runtimes; changing runtimes requires stopping the old Host and reinstalling as described above. With DSH `0.4.0-rc.1`, the upstream-retired live Workflow/Ralph entry points and dynamic CUA PTC switch are no longer provided: built-in Presets and Web routes no longer mount live Workflow capabilities, Plugin Manager no longer lists the retired experimental Ralph plugin, and PTC execution in `Settings → Tools → Computer Use` is now a read-only fact with no action to enable persistent PTC. Historical Workflow records remain readable and searchable in read-only form.
- **Native Client moves to API 2:** `NATIVE_CLIENT_API_VERSION` rises from 1 to 2, with incompatible public input and semantics changes for file APIs. `readFile` / `listFiles` now require absolute Host paths and accept an optional `hostId` (omitted means the local Host); `readFile` accepts a relative path only with an explicit absolute `baseFile`, and `listFiles` no longer accepts `'.'` for the workspace root — pass an absolute Host directory instead. Callers using API 1 relative or dot paths must adapt and check the version during initialization.
- **Native Client search and Schedule contract updates:** `searchSessions` now returns `available` / `complete` and collects the official streamed search results through the `done` frame; `available: false` is the official no-index answer (not a transport failure), `complete: false` means some stored history is not indexed yet, and a stream that ends before `done` settles as `unavailable` rather than a successful empty list. Schedule creation targets (`target.create`) support the official `workspaceId`, and `target.create.workspaceId` and `cwd` are mutually exclusive and cannot be supplied together. Both TUI and Native paths preserve an explicit Workspace target.
- **Job observation aligns with official `observeJobs`:** Native Client `observeJobs` (and Job lists based on it) observes only detached or otherwise non-attached background Jobs of that Session plus the same non-attached unowned Jobs; an attached foreground Job is omitted until it detaches.

### Added

#### Session Workspace and search

- **Workspace environment editing:** Session Workspace folder actions gain an `Edit folders` page for viewing the main and additional folders, adding folders through the Host directory chooser, reordering the main folder, and removing folders (keeping at least one), saved through the official Workspace environment API. The page passively checks folder availability and marks the main folder and unavailable folders with `[main]` / `[unavailable]`; a refused write keeps the draft, and an indeterminate outcome is never retried automatically. TSP shares the Workspace environment facts; interactive folder editing is not yet available there.
- **Streaming Session content search and paging:** Session content search now streams results with truthful index status, performs bounded automatic retries while indexing (at most 6 attempts), and preserves earlier results with a retryable error on failure. An explicit `Load more matches` action pages forward, keeping loaded results and ending paging when a page adds nothing new. Match excerpts are sanitized before highlighting and intelligently windowed around the hit by display width without corrupting control sequences. PiTUI and TSP share loading, indexing, load-more and failure status semantics; interactive load-more cards are not yet available in TSP.

#### Queue, Team and model settings

- **Stopped-queue recovery:** the Queue Manager offers `Resume [R]` (PiTUI) and a native `Resume` action (TSP) for a resumable queue that is authoritatively idle with pending inbox work, waking the stopped pending inbox through the official `resumeQueue`. When resumable, PiTUI shows `Resume [R]` in place of `Steer [S]` in the Browse action bar. Resume confirms only Host wake admission (`Queue resume requested`), never Turn completion, and is never triggered automatically; the Dock hint points users to Queue.
- **Default Team mode:** `Settings → Agent → Default Team mode` adds an `On` / `Off` switch (hidden when the Host exposes no `agent-team` settings), with its saved value confirmed by authoritative Host readback. A committed Team mode change from a root-session `/model` selector now also syncs `agent-team.defaultEnabled` to the same value (matching the official Web frontend); a failed default save never rolls back the committed Session change and instead shows one non-blocking notice.
- **Auxiliary models settings page:** `Settings → Agent → Auxiliary models` adds a settings page (hidden when the Host exposes no `auxiliary-model` namespace) for configuring the shared default auxiliary model and model/reasoning-effort overrides for each active auxiliary task slot. The model directory reflects official auxiliary-slot information and refreshes on the official change event.

#### Native Client

- **Remote Native Client SDK:** `@xmoon76/dsh-pi-tui/native-client` adds `attachRemoteNativeClient`, `loginNativeRemote`, `logoutNativeRemote` and typed Remote identity/status, supporting authenticated attachment to a Remote Host through a canonical HTTP(S) base URL and an explicit interactive login with hidden input. Login credentials are persisted only by explicit login, attach is cache-only and never falls back to Local, and logout clears only the local cache; a Remote Host must present a strict schema-2 identity, and a legacy schema-1 Host returns `REMOTE_NATIVE_UNSUPPORTED`. Local Native Client behavior is unchanged.
- **Additive Native API 2 capabilities:** Local and Remote Native Clients both add `NativeSession.resumeQueue()` (wake admission for a stopped queue, with queue mutability enforced by the Host) and Workspace environment capabilities for reading `environmentId` / `additionalPaths`, replacing the full resource list with `updateWorkspaceEnvironment`, and passively checking Host-side resource availability with `checkWorkspaceEnvironmentResources` (following Host-platform path rules). `searchSessions` adds `archived` (defaults to `'include'` for Native API 2 backward compatibility) / `expanded` / `seen` / `continuation` options and passes through the official `progressState` (`'indexing' | 'settled' | 'failed'`).

### Changed

- **Session Hub Work single-line layout:** each Work task now renders on one compact physical line, keeping the selection pointer, tree prefix, selected-label marquee window, weak secondary metadata and right-aligned semantic status; Subagent rows no longer repeat `subagent ·`, and Job rows do not repeat a kind already present in the label. The `Finished (N)` header is placed above pure-finished rows, between active and finished rows when mixed, and pinned to the viewport top while scrolling the history; narrow widths degrade metadata in stages while preserving status and a minimum label width. The Work preview reorganizes Subagent/Job facts (deduplicated status header, dim field labels, external leaves showing `Access: no local session` and a short ID, and a `Latest` heading omitted when no log line fits), with pointer hit regions aligned to the painted line.
- **TUI progress-update dedupe:** TUI-eligible turns retain the official `behavior:progress-updates` prompt section with its text emptied so it no longer duplicates the TUI's own progress setting; non-TUI, subagent and Side turns are unchanged, and the TUI progress setting remains the sole authority.
- **Preset, Web route and copy alignment with DSH `0.4.0-rc.1`:** built-in official Presets and Web routes are synced with DSH `0.4.0-rc.1`, including the official `progress-updates` section and the updated Web route set; TSP Preset guide copy is synced with the official `0.4.0-rc.1` wording and drops the retired workflow references.

### Fixed

- **CUA fixed-choice approvals:** fixed CUA fixed-choice approvals rendering a free-text input or an extra `Other` row in PiTUI and TSP; only the officially offered fixed options are shown now, preserving the original question, details, labels and answer without exposing a custom-answer path.
- **Content search under archive filters:** fixed `/sessions` briefly leaking an old Only/Show content-search results page into Hide when switching to Hide while local archive membership is still unknown; the old page is now cleared before the exclude search settles.

## [0.7.1] - 2026-12-26

### Compatibility and upgrade

0.7.1 requires Node.js `^24.22.3 || >=26.13.1` and DSH `>=0.3.0-rc.2 <0.3.1-0`. The recommended exact pairing is DSH **0.3.0-rc.5** (this release adds qualification for DSH 0.3.0-rc.4 and rc.5 inside the supported window).

Finish in-flight Turns and Jobs, back up the Profile, Sessions and required data, and explicitly stop the old Host with its matching CLI before installing the matched new DSH and TUI; changing DSH runtime is not a hot upgrade. A compatible Host within the same DSH runtime and wire protocol can keep serving after a plugin update; explicitly run `daemon restart` to adopt new Host code. See the [compatibility guide](docs/user/dsh-compatibility.md) for data migration and rollback.

```sh
dsh --profile pi-tui daemon stop
```

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.3.0-rc.5
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.7.1
dsh --profile pi-tui
```

The companion CLI [dsh-pi-ctl](https://github.com/XMoon/dsh-pi-ctl) can also install or upgrade PiTUI:

```sh
npm install -g @xmoon76/dsh-pi-ctl@0.1.3
dsh-pi-ctl install 0.7.1
dsh-pi-ctl tui
```

For an existing PiTUI installation:

```sh
dsh-pi-ctl upgrade 0.7.1 --check
dsh-pi-ctl upgrade 0.7.1
```

CTL does not upgrade DSH or start, stop or restart the Host automatically. In 0.1.3, capabilities such as `session fork`, `file list`, `interaction`, Schedule/MCP and long-wait behavior require PiTUI 0.7.1.

Historical compatible pairings: `@deepseek-ai/dsh@0.2.2-rc.5` + `@xmoon76/dsh-pi-tui@0.6.0`; `@deepseek-ai/dsh@0.2.2-rc.1` + `@xmoon76/dsh-pi-tui@0.5.6`.

### Breaking changes and migration

- **`/model` and `/preset` require a live Session:** the sessionless empty state no longer opens Session-scoped pickers or stages writes; it asks you to select a Workspace or Session (`/sessions`) first. Commands and Skills are discovered only through a live Session.
- **Daemon CLI output and error contract converge:** on POSIX, `daemon uninstall` prints only `profile=<name>` and `unit=none` instead of filling unknown Host/manager fields; `daemon enable` / `disable` return `SERVICE_NOT_INSTALLED` (exit 3) when no unit is installed; a successful `daemon port <value>` write prints a stderr notice that the policy applies at the next cold start; Linux `daemon install --autostart` now installs and enables together, keeps the installed unit on enablement failure and points to retrying `daemon enable`; interruption notices from `daemon stop` / `restart` / `uninstall` appear only when a live Host or managed service was actually stopped.

### Added

#### Remote TUI and remote access

- **Remote access settings and Host network policy:** `/settings → Host → Remote access` shows the current Host's bind address, port, `publicUrl`, `trustedHosts`, reachability and plaintext HTTP warning, and edits them in the next-Host-start editor (`bindHost` accepts a concrete IPv4/IPv6 literal; `port` accepts `auto` / `0` / `1–65535`). `publicUrl` is never added to `trustedHosts` automatically, saving affects the next cold start only and requires an explicit `daemon restart`. `Copy login link` works with `/web` off; the `/web` settings page shows live address facts, and authenticated ready `daemon status` prints `bind-host=<actual>` and `port=<actual>`.
- **Remote TUI client:** `dsh --profile pi-tui remote <host-url> [--relogin] [--session ...] [--preset ...]` connects to another machine's Host with interactive login (the token is never echoed), background renewal before expiry and a private credential cache at `$DSH_HOME/pi-tui-remote/credentials.json` (0700 directory, 0600 file); `remote logout <host-url>` removes only that local target's cache entry. Supports IPv4/IPv6 and reverse-proxy subpaths (such as `/ui/`), and multiple windows/clients independently hold their own remote Sessions, drafts and presence. Remote mode does not support `-c/--continue` and has no local Host administration, recovery, reload or Companion capabilities; malformed or unsafe cache files fail closed.
- **Headless Remote management commands:** `dsh --profile pi-tui remote status` and `remote link` require no TTY and never start a Host, TUI or Session. `status` reports reachability, the bound address/port, `publicUrl`, `trustedHosts` and plaintext HTTP/port-policy advisories without any token; `link` prints only the running Host's authenticated login URL, even with `/web` off.

#### Session Hub, Side Chat and Companion panes

- **Session Hub:** `/tasks`, `/side list` and `/terminals` (`/term`) share Work / Side / Terminals / Team tabs; Work keeps the stable DSH order and folds finished terminal branches into `Finished`; the Side tab supports search, rename, archive/undo and Session ID copy; Team is a read-only board. Task Quick projects Work, active Sides and on-demand running Terminals and offers an entry into Session Hub. The Footer `tasks` badge combines Jobs, Subagents, Questions and active schedules of the current main Session (for example `1 scheduled`), and a click opens `/schedule` directly when schedules are the only work; the Session Browser marks active fixed-Session schedules as `[scheduled]`.
- **Side conversations:** adds `/side [prompt|list|quote]`, `/back` (alias `/main`) and `Alt+S` fullscreen Side Chat. A Side has its own model, draft, queue, permission and approval context; inherited parent history is folded by default and toggled with `Alt+H`; `/side quote` quotes a completed reply back to the main draft. Sides cannot nest, and `/preset`, `/fork`, `/rewind` and `Ctrl+R` are unavailable inside a Side. The Side Footer/subject bar shows `Main: Waiting/Running/idle` and a dynamic toggle hint.
- **Companion splits and plugin panels:** adds Companion panes with six host adapters (tmux, zellij, wezterm, tern, rex, herdr-app); `/settings → Input & Terminal → Companion pane…` configures the open mode, host, minimum column threshold, split percentage and the four built-in `terminal` / `job` / `subagent` / `side` panel toggles. Session Hub rows can open in a right-hand split or fullscreen with `Shift+F`; Sides and Subagents can run in a Companion window with ownership-based cleanup on close. The Advanced extension tier adds `advanced.companion.panel` with `ui.companion.registerPanel` / `openPanel`; the main Client remains the execution and state authority while plugin panels render in a split through a slim Companion renderer (see the [Advanced guide](docs/extensions/advanced.md)).
- **Terminal management:** `/terminals` (`/term`) opens the Session Hub Terminals tab with terminal creation (`n`), `[agent]` / `[user control]` markers, fullscreen attach/detach and a status bar (`Ctrl+]` detach); terminal rows show title, shell, working directory and size, with clickable fallbacks in empty and narrow layouts.
- **Subagent default model and viewer capabilities:** `Settings → Agent → Subagent settings` adds default-model setting and reset; in an interactive continuable Subagent viewer, `/model` switches the child model without touching the parent, and `Ctrl+V` pastes images into the child draft. The viewer supports `Ctrl+F` / `Ctrl+Shift+F` child search, `Ctrl+T` Todo, `Alt+T` Thinking and published visual actions; `$EDITOR` is available only to interactive direct children while one-shot and read-only nested viewers stay read-only. The Footer/status bar shows the child's own model and activity.
- **Host Schedule:** argument-free `/schedule` opens the Host Schedule manager for browsing, creating, editing, pausing/resuming, history and template-based creation (a template closes the current workspace first and then fills the main composer); `/schedule <text>` is rejected explicitly instead of being submitted to the model.
- **Auto-resume:** with the official optional `@deepseek-ai/dsh-session-auto-resume` plugin enabled, a new `/auto-resume` surface reviews and handles interrupted Sessions; the command is hidden from completions while unavailable, and actionable state changes only produce a non-intrusive notice.

#### Native Client and extension API

- **Native Client additions:** `forkSession(sourceSessionId, { atSeq? })` (delegates to official `session.fork` without activating or renaming the new Session), `listFiles(sessionId, { path })` (reads a Host workspace directory; use `'.'` for the root), Host Schedule reads/writes (`readScheduleDeliveryLimits` / `scheduleCatalog` / `listSchedules` / `readSchedule` / `readScheduleHistory` / `createSchedule` / `editSchedule` / `runSchedule`), Host MCP manager (`listMcpServers` / `probeMcpServer` / `restartMcpServer`), and `readPendingInteractions` / `answerQuestion` / `respondApproval` under `interactionMode: 'live-query'`. See the [Native Client guide](docs/user/native-client.md).

### Changed

- **Plugin Manager:** adds `U` for a read-only batch Registry update check (serial progress, abortable, pruned by inventory version with a truthful summary) and an explicit retry for plugins whose pending builds need approval on the Update result; aligns the DSH 0.3.0-rc.3 official base bundles (`@deepseek-ai/dsh-sdk-preset`, `@deepseek-ai/dsh-cua-mcp`, `@deepseek-ai/dsh-desktop-host`) and support copy; terminal tool calls (`terminal_open`, `terminal_close`, `terminal_list`, `user_terminal_list`, `user_terminal_read`) get clearer titles, summaries and safe fallback rendering.
- **Daemon setup and systemd state:** `daemon status` shows the actual `bind-host=` / `port=` and reports a loaded failed unit as `unit-state=failed`; install/uninstall clears verified failed systemd residuals on Linux. `/settings → Host → Daemon setup` performs one read-only `daemon status` first and offers platform/state-valid actions (Linux install/enable/disable/uninstall, macOS install/remove, Windows login-task install/remove without auto-querying Task Scheduler); in-TUI uninstall is withheld for a managed Host, and the Host is never started or stopped implicitly.
- **Workspaces and search:** the Session Workspace panel adds `Archive all sessions [A]` (second confirmation, reports active-Session refusals, deletes neither directories nor registrations); `/sessions`, `/tasks`, `/schedule`, pickers, keybindings, model directories and plugin lists use the official text-search index (fuzzy matching while preserving group order and within-group ranking); archived Sessions are hidden from history search and exact-text recall and return after unarchive.
- **Command experience:** optional `/side` and `/auto-resume` are hidden from PiTui command completion while unavailable; command errors no longer depend on a static allowlist, so non-empty errors and ordinary `info` notices render normally.
- **TUI / TSP panels and keybindings:** key IDs containing `+` work (such as `shift++`, `ctrl++`, `alt++`), and built-in defaults are restored after a leader-prefix collision; audit fixes cover overlay focus callback reentrancy, approval-queue transitions, Action Cards pointer dispatch, the MCP configuration form, model authorization lifecycle, Companion pane inline editing and Schedule preview sanitization. TSP native surfaces fix Work/History search state, shifted input history, image tool row refresh, folder-action exit, output-truncation markers, model/preset panels stuck in Selecting on superseded writes, Queue Manager paging/close and `/web` / `/acp` focus fences.
- **Extension and runtime robustness:** extension subscription listener errors are isolated, single-line chrome text budgets are enforced and mount cleanup is bounded; permission/preset roster failures are no longer treated as authoritative empty results; queue pull-back that loses recalled draft text after a Session switch now reports an error; Companion pane host adapters distinguish a confirmed absent pane from a failed query and avoid duplicate splits.

### Fixed

- **Shell and terminal progress:** fixes Shell cancellation versus infrastructure-failure classification (the official DSH gateway still folds post-abort RPC settlements into cancellation, so the distinction takes effect on the production path only once the gateway delivers a precise post-abort result; issue #908 stays open). After the main Agent finishes, a running background Job, child Agent or compaction keeps terminal progress in `working`; Remote disconnect or progress-stream failure atomically fails closed to idle and clears progress.
- **Remote / Host lifecycle:** fixes automatic Host-replacement recovery and client reexec rejecting the target package inside the compatible window when the running DSH version differs from the devDependency pin; local Native Client official Session waits are no longer truncated at the ~300-second HTTP response-header timeout and can complete longer single waits; fixes Remote 401/403 handling, the Windows Web opener timeout, empty-ID validation on `session/close`, ACP schema diagnostics and abort classification.
- **Sessions and Schedule:** fixes cleanup after a failed `/schedule` open and the schedule count/click route in the Footer `tasks` badge; fixes stale `Preparing` tool rows after a refold and dropped durable events for Companion Subagents; fixes Queue Manager and TSP model/preset panels getting stuck, paging and closing.
- **Rendering, media and Shell safety:** fixes SIXEL cancellations counted as encode failures or retries, SVG raster subscriber exceptions stopping later listeners, prototype-named tool titles rendering incorrectly, Focus timing pause windows lost across reloads, dropped custom Question answers, multiline read envelope parsing, and both missed and false danger-command detections for `rm` quoting, subshells, backslash-newline continuations and `--force` text.
- **Interaction and audit fixes:** fixes TUI panels/settings/Action Cards, overlay focus and approval transitions, key parsing and leader collisions, TSP native surface state/guards, extension error isolation and mount cleanup, and terminal-rendering interaction (long-line ANSI wrap copying, overlay text selection and click ownership, Settings list wheel/hover, Container/Box focus cleanup, Kitty graphics preemption and redraw).

## [0.7.0] - 2026-12-17

### Compatibility and upgrade

0.7.0 requires Node.js `^24.22.3 || >=26.13.1` and DSH `>=0.3.0-rc.2 <0.3.1-0`. The recommended exact pairing is DSH **0.3.0-rc.3**.

Finish in-flight Turns and Jobs, back up the Profile, Sessions and required data, and explicitly stop the old Host with its matching CLI before installing the matched new DSH and TUI; changing DSH runtime is not a hot upgrade. See the [compatibility guide](docs/user/dsh-compatibility.md) for data migration and rollback.

```sh
dsh --profile pi-tui daemon stop
```

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.3.0-rc.3
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.7.0
dsh --profile pi-tui
```

The companion CLI [dsh-pi-ctl](https://github.com/XMoon/dsh-pi-ctl) can also install or upgrade PiTUI:

```sh
npm install -g @xmoon76/dsh-pi-ctl@0.1.1
dsh-pi-ctl install 0.7.0
dsh-pi-ctl tui
```

For an existing PiTUI installation:

```sh
dsh-pi-ctl upgrade 0.7.0 --check
dsh-pi-ctl upgrade 0.7.0
```

CTL does not upgrade DSH or start/stop the Host automatically.

Historical compatible pairings: `@deepseek-ai/dsh@0.2.2-rc.5` + `@xmoon76/dsh-pi-tui@0.6.0`; `@deepseek-ai/dsh@0.2.2-rc.1` + `@xmoon76/dsh-pi-tui@0.5.6`.

### Breaking changes and migration

- **Direct runtime mode removed (Daemon-only):** `dsh-pi-tui` now runs exclusively in Daemon mode (independent local Host + terminal Client). Passing `DSH_PI_TUI_BACKEND=direct` fails closed with an actionable error; legacy Profile `tui-startup.backend: direct` entries are ignored and launch in Daemon mode; startup backend onboarding is removed; `/settings → Host` retains only the `Daemon setup` management entry; and exit confirmation retains only Daemon detach / stop-current-work choices.
- **Public package-root exports narrowed:** `@xmoon76/dsh-pi-tui` removes Direct in-process runner exports (`apply`, `name`, `inject`, `composeAgent`, `recordedPreset`, `resolveInitialCatalog`, and their Direct-only types). All other non-Direct root exports, `@xmoon76/dsh-pi-tui/extensions`, and `@xmoon76/dsh-pi-tui/native-client` remain available.
- **Legacy Direct local input history is no longer imported or displayed:** Daemon uses only Host-accepted history; existing legacy Direct input-history JSONL files are retained on disk and are not imported, displayed or deleted.

### Added

- **Action Cards:** completed root-Session answers can surface official proposals, with `/card` for Details, approval, dismissal or enabling; `Settings → Conversation → Action cards` provides the Host switch.
- **Per-occurrence Queue steering:** the Queue Manager's Browse action bar adds `Steer [S]` to steer the selected queued occurrence, including attachments, while the Session is running without changing its payload.
- **Automatic Client recovery after Host replacement:** after `daemon stop` / `daemon restart` on Linux and macOS, a safe idle PiTui Client waits up to 60 seconds for a compatible new Host in the same Profile, then reopens the same Session or sessionless view without starting or stopping a Host or replaying work; Windows remains manual.
- **Daemon Host HTTP port policy:** `dsh --profile pi-tui daemon port [auto|0|<port>]` inspects or saves the next-cold-start port policy; the default `auto` tries `127.0.0.1:3081` first. Saving does not change the running Host and takes effect after `daemon restart`; `daemon status` reports the actual port.
- **Official Chat preset:** the catalog is synced with DSH 0.3.0 and adds the built-in `chat` preset to `/preset`.

### Changed

- **DSH 0.3.0 tool cards and task labels:** improved `apply_patch` diffs and states, `web_search` / `web_fetch` metadata cards and new tool titles; Subagents show their name and description, and task rows drop redundant type prefixes.
- **Model and plugin information:** semantic-tone model badges in the selector; `/mcp` Details shows OAuth status and authorization details; Plugin Manager install/update results show logs and restart reasons.

### Fixed

- Fixed input and paint stalls while streaming with a long expanded Thinking block.
- Fixed Windows terminal exits that could hang during process cleanup.
- Fixed the Plugin Manager's Manage Computer Use action not opening Settings → Tools · Computer Use.

## [0.6.0] - 2026-12-13

### Compatibility and upgrade

0.6.0 requires Node.js ≥24.9.0 and DSH `>=0.2.2-rc.3 <0.2.3-0`. The recommended exact pairing is DSH **0.2.2-rc.5**.

**Important: this release is incompatible with DSH 0.2.3 and newer versions, including prereleases. Do not upgrade DSH independently to the latest version. DSH 0.2.2-rc.2 and older versions are also unsupported.**

The internal Host/Client protocol is now `dsh-pi-tui/local/3`, incompatible with an old `local/2` Host. Finish in-flight Turns and Jobs, back up the Profile and needed data, and explicitly stop the old Host with its matching CLI before installing the new release. A new Client never automatically stops or replaces an incompatible Host. If the package has already been updated, follow the controlled stop/restart procedure in the Daemon guide. Changing DSH runtime is not a hot upgrade.

```sh
dsh --profile pi-tui daemon stop
```

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.2.2-rc.5
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.6.0
dsh --profile pi-tui
```

**Install or upgrade with the companion CLI:** with a compatible DSH already installed, [dsh-pi-ctl](https://github.com/XMoon/dsh-pi-ctl) can check compatibility and install the specified version:

```sh
npm install -g @xmoon76/dsh-pi-ctl@0.1.0 --registry=https://registry.npmjs.org
dsh-pi-ctl --profile pi-tui install 0.6.0
dsh-pi-ctl --profile pi-tui tui
```

For an existing PiTUI installation, use:

```sh
dsh-pi-ctl --profile pi-tui upgrade 0.6.0 --check
dsh-pi-ctl --profile pi-tui upgrade 0.6.0
```

CTL does not automatically upgrade DSH or start, stop or restart the Host during installation or upgrade; follow the safe upgrade requirements above.

Historical compatible pairings: `@deepseek-ai/dsh@0.2.2-rc.1` + `@xmoon76/dsh-pi-tui@0.5.6`; `@deepseek-ai/dsh@0.2.1-rc.5` + `@xmoon76/dsh-pi-tui@0.5.5`. In-place rollback across DSH data versions is not guaranteed.

Direct remains available explicitly with `DSH_PI_TUI_BACKEND=direct dsh --profile pi-tui` (PowerShell: `$env:DSH_PI_TUI_BACKEND='direct'; dsh --profile pi-tui`) or `/settings → Host → Backend`; the environment override takes precedence over the Profile setting without saving it. The POSIX command prefix applies only to that invocation; the PowerShell assignment persists in the current shell, so run `Remove-Item Env:DSH_PI_TUI_BACKEND` or close that shell before returning to the Profile setting or default. If a Host still owns the Session, follow existing Writer and Host management rules for safe release rather than forcing ownership. Direct is planned for retirement and may be removed in the next release; this is not a promise of removal. The Daemon default does not automatically enable Web or ACP.

### Added

#### Companion CLI: dsh-pi-ctl

- **Management and agent automation:** an independently installed companion for Linux, macOS and Windows x64. Manage and observe Sessions, submit prompts and handle live interactions through the same local Daemon Host without another Agent Runtime. Companion version: [dsh-pi-ctl 0.1.0](https://github.com/XMoon/dsh-pi-ctl/releases/tag/v0.1.0) ([project and release status](https://github.com/XMoon/dsh-pi-ctl)).

#### Daemon by default

- **Daemon by default and first-run guidance:** Linux, macOS and Windows now start an independent Host when no backend is explicitly selected. Eligible ordinary cold launches offer a lightweight runtime choice; Later saves nothing. Existing explicit Direct users receive a one-time migration recommendation and can confirm Direct or switch to Daemon. Confirmed choices are not prompted repeatedly; existing explicit USER Daemon configurations start silently. A verified backend change requests safe exit and applies on the next launch, without a hot switch or automatic Host stop.
- **Unified Daemon setup:** `/settings → Host → Backend` offers optional service setup. Linux supports user-service installation and explicit login enablement; macOS offers login startup and recovery after abnormal exit; Windows registers a current ordinary user's login-only task, not a Windows Service or crash-recovery supervisor. Keep current setup and Later are available. Actual management outcomes and Linger guidance are shown without enabling Linger or automatically migrating, stopping or starting an existing Host.
#### Session Browser

- **Session Browser archive and Pin/Unpin:** archive, unarchive, pin and unpin Sessions. Archived Sessions are read-only and can be shown or hidden using the archive filter.
- **Selected Rename in the Session Browser:** choose Rename in a Session's Actions to edit and save that exact Session's title. The current Session reuses the existing writer admission; a cold Direct Session is told to Open first and is never implicitly opened; archived, migration-required, unknown-format and stale targets write nothing. A failed save is never retried automatically, and an unknown outcome is reported truthfully.
- **Selected Fork in the Session Browser:** choose Fork in a Session's Actions to create a new independent Session from the selected Session's latest completed turn and report its full Session id in the original list. The current Session, draft, working queue and Workspace next intent stay unchanged; the child is never opened automatically and still requires an explicit Open. Available in Direct and Daemon modes; archived, migration-required or stale targets create nothing.
- **Workspace management in the Session Browser:** select a registered Workspace folder and press F3 to rename it, move it up/down or remove it. Rename changes only the title; Move steps through the real Host order (the Current/Next shown-first promotion is not the Host order); Remove deletes only the registration, never its directory, files or Sessions, and stops no running task. Removing the Workspace chosen for the next new Session clears that choice to unselected.
- **Session Browser views:** Workspace, Tree and Flat grouping, Activity/Updated sorting, and Hide/Show/Only archive filtering. These preferences are Client-local and do not write Host configuration.

#### Native Client API

- **Windows support:** `@xmoon76/dsh-pi-tui/native-client` now supports Windows x64, alongside Linux/macOS, attaching to a local Daemon Host with the same official Session capabilities. Supports Windows Host identity verification and native absolute working directories.
- **Commands and subagent interaction:** Host commands with image/file attachments, and text, image and cancellation requests for native subagents (file attachments are not supported for subagents).
- **Prompt request tracking:** obtain the Request ID before submission and use `resolvePrompt` to read the outcome for an ordinary Session; receiving an ID does not mean the Host accepted the request.
- **Files, attachments and Jobs:** read files and image attachments without opening a Session; follow incremental Job output and request a stop.
- **Workspaces and settings:** create Sessions by Host working directory, archive/unarchive Sessions, and read or change Subagent model-selection settings for future new Sessions.
- **Session-scoped extensions:** System Prompt append and stdio / Streamable HTTP MCP Servers share Host resource management with ACP without changing global Profile configuration.
- **Subscription and API changes:** improved live state, history synchronization and connection invalidation. Existing APIs including Session subscriptions, Prompt resolution, Workspace return shapes and command outcomes have changed; see the [Native Client guide](docs/user/native-client.md).

Native Client requires Node.js 24.x (≥24.9.0) and exactly DSH 0.2.2-rc.5. It attaches only to an already running same-user local Host and does not start it.

### Changed

- Daemon automatic New uses Host-owned exclusive blank-Session allocation so ordinary TUI windows do not accidentally reuse the same blank Session. Explicit restore or selection of an existing Session still permits intentional sharing.
- Improved native Daemon identity checks, status classification, stopping and explicit restart while preserving existing systemd and launchd definitions and user configuration. Unproven targets or unmet startup prerequisites are refused rather than guessing a PID or falling back automatically.
- Improved runtime diagnostics and interactive-terminal isolation. Ordinary runtime logs use private role-specific Direct, Client and Host files under `$DSH_HOME/logs/pi-tui-runtime/`, avoiding diagnostic output over an active TUI or external editor.

### Security

- Fixed a WebSocket transport dependency vulnerability that could cause denial of service through process memory exhaustion (CVE-2026-140009).

### Fixed

- Fullscreen drag-copy omits layout padding and soft wraps while preserving real line breaks and code indentation. Fixed Windows Unicode clipboard corruption and unintended addition or removal of trailing line breaks in Windows/WSL, macOS and Wayland plain-text paste paths.
- Fixed a sessionless Daemon Client failing to exit or show whole-Host stop confirmation after saving Daemon→Direct; restored visible Remote results for `/preset` queries and changes, `/copy`, and `/yolo`.
- Fixed rewind borrowing the next Turn's human prompt when the selected Turn has only non-human messages, and a Preset observation leak when Session opening is cancelled.
- Fixed unreadable folded plan text during Regular-mode plan review, Footer navigation failing to reopen the model picker after dismissal or allowing unintended clicks while the save-location dialog is open, and inaccurate Task Quick Down keybinding guidance.
- Fixed Linux Host-discovery classification during process-exit races and macOS Native Client identity reads with an explicit DSH installation anchor.

## [0.5.9] - 2026-12-01

### Added

#### Daemon and cross-platform support

- **Native Windows Daemon mode:** Windows 11 x64 now supports an independent background Host, detachable TUI Clients, the official Web frontend and local ACP. The Host can keep running when the terminal closes or a Client exits; multiple clients share the same Agent Session. Supported for ordinary users with a local fixed-NTFS Profile and a real interactive terminal.
- **Cross-platform Daemon login startup:**
  - Linux: new `daemon enable` / `daemon disable` manage login startup through a systemd user service without affecting the running Host.
  - macOS: `daemon install --autostart` opts a new LaunchAgent into login startup and restart after abnormal exit.
  - Windows: `daemon install --autostart` registers a Task Scheduler login task for the current user, without failure recovery.
  - Startup is always opt-in and existing service definitions are not automatically rewritten.
- **Windows PowerShell support:** `!` / `!!` use the official DSH PowerShell execution path in Direct and Daemon, with Host working-directory and Session shell semantics.

#### ACP v1

- **Standard ACP stdio access:** external ACP clients can connect to an existing Daemon Host using `dsh --profile pi-tui acp stdio` without discovering the local socket or named pipe themselves.
- **Headless ACP management:** new `acp status|enable|disable` inspect and manage the current Profile's ACP listener without opening a TUI or implicitly starting the Host.
- **Multiple Sessions:** one ACP connection can manage up to eight Session Views, with listing, resume, history loading, close and reattachment. Closing an ACP View does not delete the shared Session.
- **Richer live interaction:** streamed responses, Thinking, tool progress, plan updates, approvals and interactive questions improve the live experience in external ACP clients.
- **Session modes and configuration:** compatible clients can inspect and change the current Session's model, Reasoning Effort, Plan Mode and Agent Team settings, discover available commands and Skills, and request manual context compaction.
- **Session-scoped MCP:** ACP clients can declare up to four stdio and Streamable HTTP MCP servers in aggregate per Session without changing global Profile MCP configuration.
- **Attachments and embedded resources:** accept standard ACP embedded text and file resources, and deliver file attachments from committed messages and tool results to compatible clients.
- **Session-scoped system prompt append:** compatible clients can append a system prompt for the current Session View via the standard `systemPrompt` append mode without changing global configuration.

ACP remains a default-off, same-OS-user local Limited ACP v1 interface, not a public network listener or a complete ACP implementation.

#### Terminal integration

- **OSC 7577 Program Resume Protocol:** provide exact resume commands for the current Session to compatible terminals such as Rex. Supported in Direct and Daemon; a compatible Daemon Client reload retains the record, and normal manual exit clears it. Automatic recovery depends on terminal protocol support and trust rules; record acceptance and manual replay of a Direct resume command have been verified.

### Changed

#### Session Workspace and history search

- **Faster Session lists:** live status updates and on-demand loading avoid waiting for every historical Session to finish reading its state; improve initial display, status refresh and reconnection for large lists.
- **More accurate Session status:** improved Needs, Working, Unread and Recent groups, aggregated Subagent activity, Late answer hints and unread indicators for work completed while the browser was closed.
- **New Session overview:** title-first rows reduce repeated directory information; the right pane shows available model, context, Activity, Goal and Usage details. Open the full read-only Inspector with `F2`.
- **Full Transcript reader:** press `Space` in `/sessions` to read the selected Session's complete committed Transcript without switching Sessions. Closing the reader preserves selection, search and expansion.
- **Improved Session search:** better list space usage, less layout jumping from status hints, and clearer search sources, matches, empty and unavailable states.
- **Rebuilt Daemon history search:** `Ctrl+R` searches Host-owned accepted inputs across Clients, Sessions and working directories and restores the original input. Incremental indexing, index reuse across Host restarts, progressive results during a cold rebuild and automatic next-page loading at the list tail improve browsing.
- **More natural input recall:** Up/Down in Daemon recalls the current Session's input history; an unused blank Session can temporarily borrow history from the same working directory until it accepts its first input.
- **Blank Session reuse:** when creating a Session or entering a known Workspace in Daemon, reuse eligible blank Sessions to reduce duplicates and prepare the Workspace Session before the first message.

#### Settings and configuration

- **Unified Settings design and interaction:** improved adaptive layouts on wide, split and narrow screens, with consistent selection, opening, editing, saving, back navigation, error feedback and mouse interaction.
- **Grouped configuration editing:** edit Parallel tool calls, Shell execution and Subagent settings directly in Details, with current and inherited values, staged edits where applicable, reset and explicit save.
- **Unified Web UI and ACP management:** `/web` and `/acp` open their respective Host Settings pages for live status, access details and next-start preferences.
- **Web Search / Fetch workbench:** adaptive List/Detail layout improves provider browsing, configuration, authorization status and switching.
- **MCP Servers workbench:** redesigned server list, Details, add, edit and delete flows improve long-content reading, narrow-screen operation and configuration feedback.
- **Redesigned Computer Use settings:** one overview for availability, system permissions, authorization and application access, plus an application workbench to revoke access or allow asking again.
- **Clearer configuration feedback:** consistent Saving, verified save, Not saved, No changes and unconfirmed outcome states prevent failure or uncertainty from appearing as success.

#### TUI and everyday interaction

- **Compact by default:** Profiles without an explicit display preference collapse execution details while keeping the conversation and work summaries. Existing Full, Compact or Focus preferences remain unchanged.
- **Redesigned Preset catalog and Details:** `/preset` offers searchable built-in and custom Presets, full descriptions and Mode Guides, clearly distinguishes current, next-session and default Presets, and never writes during browsing.
- **Improved Job Workspace:** adaptive multiline command previews, full command reading and one-click command copy, plus mouse access to output search, live follow and copying.
- **Improved automatic theme:** choose the light or dark palette from the actual terminal background and respond more reliably to terminal theme changes.

#### Daemon operations

- **Better Host tool discovery:** on Linux/macOS cold startup, append common user tool directories such as mise, asdf, Cargo, Go, Volta, Bun and pnpm so Agent shells and background Jobs can find installed tools while preserving inherited PATH precedence. Set `DSH_PI_TUI_HOST_PATH_MODE=inherit` to opt out.
- **More reliable Host management:** improved startup, stop, restart, connection recovery and compatibility reporting, with fewer unnecessary management operations and preservation of existing systemd and launchd configuration.
- **Better Host log diagnostics:** `daemon logs` reads available historical logs even when the Host failed to start or has exited, labels Linux journal, macOS launchd and Host log sources, and preserves readable output when another source fails.

### Fixed

- **Ctrl+C clears input first:** when an editable non-empty draft exists, the first Ctrl+C clears it instead of interrupting a working Agent. Empty input retains the existing cancellation behavior. The exit confirmation window is now three seconds; Ctrl+D is unchanged.
- Fix delayed Session and Workspace state, stale state after reconnection and inaccurate model configuration display in Daemon.
- Prevent `/model` from accidentally modifying the global default while the initial Session is being prepared; improve model selection cancellation and recovery.
- Fix manually expanded Activity or Thinking collapsing unexpectedly when scrolling up at the top of Subagent Viewer history.
- Fix repeated tool reminders, complete Skill catalog updates and eligible same-turn internal messages unexpectedly splitting Compact / Focus work groups.
- Fix missing PTC context images and context content not appearing with its associated work.
- Fix duplicate Focus status cards after in-session commands or manual compaction.
- Fix standalone compaction attributed to the previous turn and Activity durations incorrectly extended by later commands or work.
- Fix ACP treating DSH-injected context as another user's message and incorrectly rejecting a valid Prompt.
- Improve ACP stability during streaming, history replay, cancellation, connection close and output backpressure.
- Fix Windows Web URL opening, Shell completion acknowledgement and related process lifecycle issues.
- Fix incomplete terminal resume commands when a Preset is selected through an environment variable.

### Compatibility and upgrade

- Direct remains the default; Daemon requires explicit opt-in.
- Windows Daemon does not support `/reload-client`; exit and relaunch the Client to adopt an update.
- Linux, macOS and Windows have different login-start and failure-recovery capabilities; see the [Daemon guide](docs/user/daemon.md).
- Before changing the DSH Runtime, finish running work, stop the old Host and back up Profile and Session data. After updating the TUI, use `daemon restart` to explicitly adopt the new Host build; restarting interrupts work on that Host.

**Installation pairing:** Node.js ≥24.9.0, DSH ≥0.2.2-rc.3; DSH 0.2.2-rc.5 recommended.

~~~sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.2.2-rc.5
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.5.9
dsh --profile pi-tui
~~~
Compatible pairs for older DSH versions:

- `@deepseek-ai/dsh@0.2.2-rc.1` + `@xmoon76/dsh-pi-tui@0.5.6`
- `@deepseek-ai/dsh@0.2.1-rc.5` + `@xmoon76/dsh-pi-tui@0.5.5`

## [0.5.8] - 2026-11-22

### Added

#### Daemon mode (major 0.5.8 feature, Linux/macOS)

- **Independent Host, detachable TUI.** Direct remains the default. Daemon runs the Host independently so disconnecting a terminal does not end ongoing Agent work.
- **Shared Sessions across clients.** Multiple TUIs, the official Web frontend and local ACP clients can connect to one Host under the same Profile and access the same Agent Session.
- **How to enable it.** For a one-time Daemon launch, run:

  ```sh
  DSH_PI_TUI_BACKEND=daemon dsh --profile pi-tui
  ```

  Or choose `Daemon` in `/settings → General → Backend` and save; it takes effect on the next launch. The environment variable overrides only the current launch.
- **Host management.** Use `dsh --profile pi-tui daemon status|start|stop|restart|logs` to inspect and manage the Host. Optional `daemon install|uninstall` manages a Linux systemd user service or macOS LaunchAgent; a system service is not required.
- **Web and ACP access.** `dsh --profile pi-tui web status|enable|disable|url|open` controls the running official Web frontend without starting a TUI. `/acp` enables or disables the optional local ACP v1 listener for compatible clients.
- **Exit and updates.** In Daemon mode, `/exit` and `/quit` detach the current Client by default, with keep-working or stop choices when work is active. Use `daemon stop` to stop the Host; after a TUI update, `daemon restart` adopts the new Host build.

#### Other additions
- **Agent Team mode.** `/model` now displays an independent Agent Team toggle alongside separate model and Reasoning Effort controls, with confirmation before disabling a Team with recorded activity.
- **Work / Team Task Center.** `/tasks` gains Work and Team pages. Work shows current tasks and activity; the Root Session's Team page shows shared Team tasks and members. Each page supports navigation and search, with a type filter in Work. The Team page is read-only.
- **Clearer Subagent and Job lists.** Tracked Subagent trees expand by default at every level and can still be collapsed manually. Active Jobs remain in view while completed history stays behind a Show/Hide action (`j` in the fullscreen Task Center, `Alt+J` in the TSP Work Hub).
- **Expanded Settings.** Stage and save Subagent model/limit choices, Agent Loop parallel-tool limits and Shell execution limits. Web Search/Fetch, ACP autostart and Session-log upload settings follow the actual Host configuration with save/reset controls.
- **MCP and extensions.** Browse, probe, restart and configure MCP servers in Settings. Third-party packages gain Client-local `./tui` entrypoints, per-package configuration and persistent settings, with Host-installed status distinguished from current Client activation.
- **Workspace and Session navigation.** Session Browser is organized by Workspace folders. New `--session [id-or-query]` and `-c/--continue` launch options join improved sessionless Workspace selection, `@file` completion and Host directory browsing.
- **Queue and Host tools.** Manage pending prompts with `/queue` and a Dock shortcut; Daemon clients gain Host Shell, command-generated file delivery and official file uploads. Host Skills lists refresh when Workspace skills change.
- **Transcript reading and images.** More complete Full/Focus/Compact views, `Ctrl+F` visible-view search and `Ctrl+Shift+F` full-transcript search; improved tool/workflow disclosure, message copying, SVG/image previews and narrow layouts. The optional TSP renderer also gains native transcript and Task interactions.
- **macOS Computer Use settings.** Settings → Tools exposes Computer Use capabilities, OS permissions and application grants, with relevant request and management actions.
- **ACP v1 session-scoped model settings.** An attached ACP Session View can select the current Session model and, when the exact model supports reasoning efforts, its `thought_level`. `session/new` / `session/resume` can expose the options; `session/set_config_option` commits a Session-only selection and `config_option_update` notifies the current View. This **does not change the profile default model or TUI Save as Default** (#824).
- **Keyboard conflicts.** `/keybindings conflicts` opens the existing Keyboard shortcuts editor's Conflicts filter in the same Settings workspace, showing participants, scopes and sources with normal repair/write behavior. Switching between All and Conflicts does not alter settings (#820).

### Changed

- **Cancellation.** Busy `Ctrl+C` cancels the current work instead of exiting unexpectedly.
- **Plan, Goal and task feedback.** Plan Review can open the relevant plan content before deciding; Goal Dock adapts to terminal width; Task, Subagent and tool status is easier to locate in the transcript.
- **Submission and interaction.** Drafts clear only after the Host accepts them, and input can be queued during Compact. Fullscreen Tasks, History, Images, Settings and Questions have more complete mouse, wheel and back-navigation controls.
- **Direct/Daemon parity.** Better Remote Provider and account status, approvals, Web settings, Host command completion, Session resume and working-directory behavior.
- **Slash/Skill discovery.** Use `/` completion to discover commands and Skills and `/keybindings` for effective shortcuts. The redundant `/help` page is retired; bare `/skill` prints usage while `/skill <name> [args]` and `/<skill-name>` still work (#816).
- **Responsive text width.** Todo Dock summaries, Session Browser errors and Footer configuration previews now clip at their actual painted width rather than permanently losing text at fixed 40/48-character limits (#823).

### Fixed

- Fixed `Submitting…` / `Queued…` notices persisting after an accepted prompt and lost queued input during Compact.
- Fixed Session ownership and completion around `/new`, plus sessionless defaults not carrying saved model or Reasoning Effort into a new Session.
- Fixed `Ctrl+R` Current Session history changing with the working directory; improved completion ordering, ignored-file matches and Remote Host command candidates.
- Fixed terminal flicker and erased scrollback when off-screen content updates, plus Kitty images painting over dialogs.
- Fixed broken clicks and wheel paths in Question header tabs, Tasks, History, Images and Settings. Transient Footer notices no longer shift the Composer layout.
- Fixed macOS Daemon connection/startup races, cross-build Host management and Herdr Session recovery issues.
- **Fresh DSH Profile Client startup.** Installing only the TUI no longer leaves `@deepseek-ai/dsh-client-store`, Zustand or Immer missing when the Daemon Client mounts; the Client Store closure is bundled at build time and requires no manual profile peer installation (#821).
- **macOS native process identity.** Reuse the Koffi owned by the running DSH installation instead of installing a separate TUI runtime copy; native identity checks still fail closed without a hard-coded Koffi version gate (#819).
- **Split Client fatal diagnostics.** Missing Client modules and other startup errors now report a controlled classification and write a bounded private incident file under `$DSH_HOME/logs/pi-tui-client/`, without sending users to Host logs or suggesting a restart of a healthy Host (#818).
- **Host readiness without Web.** Web-only services are no longer treated as mandatory prerequisites when the official Web composition is disabled (#815).

### Install and upgrade

Version 0.5.8 requires **Node.js ≥24.9.0** and **DSH ≥0.2.2-rc.3**. The recommended pairing is **DSH 0.2.2-rc.5**:

~~~sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.2.2-rc.5
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.5.8
dsh --profile pi-tui
~~~

Upgrading from 0.5.6 also changes the DSH runtime. Finish in-flight work, stop the previous Host and back up Session/Profile data before installing the new pair. A running Daemon Host requires an explicit `daemon restart` to adopt a newly installed TUI build.

Previous pairings: `@deepseek-ai/dsh@0.2.2-rc.1` + `@xmoon76/dsh-pi-tui@0.5.6`; `@deepseek-ai/dsh@0.2.1-rc.5` + `@xmoon76/dsh-pi-tui@0.5.5`.

## [0.5.6] - 2026-11-08

### Installation and version pairing

This release requires DSH `>=0.2.2-rc.1`, targets `0.2.2-rc.1` for exact validation, and requires Node.js `>=24.9.0`. It is not compatible with DSH `0.2.1-rc.*`. Allow DSH's official native install scripts:

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.2.2-rc.1
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.5.6
dsh --profile pi-tui
```

Upgrading from `0.5.5` also requires changing DSH. Let Agent turns and background work finish, exit the old TUI/Host normally, and back up the Profile/patch, raw Session logs, Workspace and necessary Host resources or credential references. Hot upgrade is not supported. Data written under 0.2.2 semantics is not guaranteed readable by rc5 in place. To roll back, restore the backup into a separate directory and start the matching old DSH/TUI pair.

### Upgrade and security notes

- **DSH 0.2.2 no longer requires read-before-write by default.** Upstream now defaults `fs-observation-policy` to Off. Re-enable it with an official Profile override if needed; this extension does not change the setting for you.
- **`web_fetch` can reach localhost and private addresses.** Use Host network isolation, a proxy/firewall or an official tool pre-execute policy when access must be restricted; do not rely on a TUI URL rule.
- **Attachment storage is not Session-isolated within one Host.** Gateway/Peer method authorization remains the boundary; use separate Hosts and `DSH_HOME` directories for Session isolation.
- **Legacy `schedule/change` events do not migrate to Host Scheduled Tasks.** New `schedule_*` tools manage Host-wide tasks; old calls and results remain history.
- Historical pairings remain: `@deepseek-ai/dsh@0.2.1-rc.5` with `@xmoon76/dsh-pi-tui@0.5.5`, and `@deepseek-ai/dsh@0.2.0-rc.2` with `@xmoon76/dsh-pi-tui@0.5.2-rc.1`.

### Added

- **Host Schedule management.** PiTui Direct `/schedule` manages Host-wide tasks without a Session. The Host owns execution.
- **PiTui Session Workspace.** `/sessions`, `/search` and `/resume` group Sessions into Needs attention, Working and Recent, with Workspace scopes and a read-only `Space` Peek; `Enter` switches. In Direct mode, new Sessions including `/new` use the official Host Workspace. With a strictly empty main editor, two unmodified `←` presses within 600 ms open All workspaces; the first remains ordinary cursor movement.
- **Plugin version updates.** The Plugin Manager can inspect versions of third-party Registry Profile bundles the Host marks as updatable, then update after an explicit version choice and confirmation. Results follow the Host read-back; the running TUI cannot update itself from this page.
- **Shared file-delivery guidance.** Supported Agent presets receive official file-link, image-reference and `present` delivery guidance, independently of Web availability.
- **Pasted image paths become attachments.** In supported terminals, a recognized local absolute image path can be staged as an image attachment. Sending is blocked while it is read; a failed read keeps the path text.

### Changed

- **Breaking: DSH extension API.** DSH 0.2.2 removed `composeAgent(ctx, ModelSelectionRef)`. Extensions should use the Agent-scoped compose callback and `agent.model`; Profiles using only the built-in TUI need no change.
- **Breaking: chart/SVG references now use `sv2`.** `sv1_…`, `visual-ref-v1:` and `[dsh-visual-sv1_…]` are not migrated or parsed; old inline figures may fall back to text.
- **Ordinary Fork/Rewind Sessions are no longer shown as parent/child lineage.** DSH 0.2.2 treats them as independent Sessions; Session lineage represents Subagents only.
- **`/transcript` now exports official Session Markdown.** In Direct mode it uses the Host format, with user messages as blockquotes and process activity collapsible. `/export` ZIP behavior is unchanged.
- **Markdown bare-URL punctuation boundary changed.** Bare URLs stop at the first CJK/full-width punctuation, including balanced full-width parentheses. Visible text, explicit Markdown links and copied text are unchanged.

### Fixed

- **Inline attachment completion now reports success.** In the PiTui composer, accepted `/image` and `/attach` candidates show a notice after the draft write commits; refused writes no longer report false success.
- **Fixed the save race when exiting just after creating a Session.** `/new` followed immediately by `/exit` no longer reports a flush on an already-closed handle.
- **Clear stale program status on exit where supported.** The clear sequence is sent only when terminal Program Status reporting is enabled.

## [0.5.5] - 2026-11-03

### Installation and version pairing

This release validates against the published DSH `0.2.1-rc.5` and keeps the
minimum at `0.2.1-rc.2`. Installing DSH requires explicitly allowing its
native install scripts:

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.2.1-rc.5
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.5.5
dsh --profile pi-tui
```

Upgrading from the published `0.5.4`: let in-flight conversation turns and
background jobs finish, exit the old TUI/DSH process normally, then install
`0.5.5` with the official commands above and start it again. Do not install
the new package while the old version is still running and expect a
zero-interruption hot swap; this release makes no in-place lossless upgrade
promise for a live old Host. The published `0.5.4` and `0.5.3` remain
compatible with `0.2.1-rc.2`, `0.2.1-rc.3` and `0.2.1-rc.4`. Older DSH
releases keep their pairings unchanged: `@deepseek-ai/dsh@0.2.0-rc.2` uses
`@xmoon76/dsh-pi-tui@0.5.1` or `@xmoon76/dsh-pi-tui@0.5.2-rc.1`;
`@deepseek-ai/dsh@0.2.0-rc.1` (including `0.1.7-rc.2`) uses
`@xmoon76/dsh-pi-tui@0.5.0`, and `@deepseek-ai/dsh@0.1.7-rc.1` uses
`@xmoon76/dsh-pi-tui@0.4.8`.

### Added

- **SIXEL image support in the Direct terminal.** On Direct terminals that
  genuinely report SIXEL (such as Windows Terminal), conversation and draft
  images render inline, with an image workspace, a fullscreen viewer and SVG
  thumbnails/viewer; SIXEL images coexist with automatic scrollbars.

- **Native SIXEL support in tmux and Zellij.** A tmux pane renders SIXEL
  automatically when the server reports `sixel_support` and the display
  client is proven to support it; Zellij negotiates its graphics channel from
  real pane evidence and selects Kitty > SIXEL > text.

- **Subagent cards show the real agent identity.** Relay and settled cards
  display readable agent titles derived from the official projection and stay
  current with it; same-turn agent relays fold together with their work.

### Changed

- **Session switching and resume are decisive and truthful.** `/new`, a
  session switch or `/resume` no longer waits for the old turn to finish
  naturally — it stops the session being left immediately; `/resume` reports
  success by the real settled outcome, and a preserved queue is explained in
  the queue pane as waiting for the next prompt.

- **`PI_IMAGE_PROTOCOL` is now one explicit protocol selection across every
  backend.** It accepts `auto`, `kitty`, `sixel`, `iterm2` and `none`/`0`:
  explicit values try only the selected protocol and fall back to text instead
  of switching transports; unknown values fail startup. The real
  tmux/Zellij transport gates and DCS ownership stay unchanged.

- **Zellij + Windows Terminal automatic mode avoids the startup Kitty false
  positive.** An early Kitty `OK` no longer selects Kitty; when the pane's DA1
  and the local Zellij version qualify, SIXEL is used, otherwise text. Real
  Kitty and every other automatic environment keep Kitty priority.

### Fixed

- **Terminal progress writes are no longer silently dropped** on terminals
  without a stateful progress projection.

## [0.5.4] - 2026-10-29

### Installation and version pairing

This release validates against the published DSH `0.2.1-rc.4` and keeps the
minimum at `0.2.1-rc.2`. Installing DSH requires explicitly allowing its native
install scripts:

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.2.1-rc.4
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.5.4
dsh --profile pi-tui
```

The published `0.5.3` remains compatible with `0.2.1-rc.2`, `0.2.1-rc.3` and
`0.2.1-rc.4`. Older DSH releases keep their pairings unchanged:
`@deepseek-ai/dsh@0.2.0-rc.2` uses `@xmoon76/dsh-pi-tui@0.5.1` or
`@xmoon76/dsh-pi-tui@0.5.2-rc.1`; `@deepseek-ai/dsh@0.2.0-rc.1` (including
`0.1.7-rc.2`) uses `@xmoon76/dsh-pi-tui@0.5.0`, and
`@deepseek-ai/dsh@0.1.7-rc.1` uses `@xmoon76/dsh-pi-tui@0.4.8`.

### Changed

- **Settings is now the single full-screen workspace.** `/settings` and
  `/status` open the same workspace and land on the About home. Wide and medium
  terminals show a category rail beside the content; narrow terminals (under 76
  columns) show About directly. The fixed categories are About / Models /
  Account / Agent / Appearance / Conversation / Input & Terminal / Tools /
  Plugins, with Extensions appended only while the extension settings registry
  has rows. `Tab`/`Shift+Tab` move between regions and `←`/`Esc` step back.
  Every page shares one header, status line and bottom action bar; `/plugins`,
  `/footer`, `/statusline` and bare `/keybindings` are deep links into the same
  workspace. About shows versions, backend, the captured session identity,
  whole-session statistics, TTFB/throughput and Context occupancy, with `c` to
  copy the selected fact, `C` for the full report and `r` to refresh. The legacy
  main settings editor, the standalone plugin screen and the old `/status` page
  are gone, and configuration rows no longer have per-row copy buttons.

- **Images in tmux now attempt admission automatically.** A tmux server that
  meets the strict conditions no longer needs an explicit environment variable;
  `PI_TUI_TMUX_KITTY_IMAGES=0` or `PI_IMAGE_PROTOCOL=none/0` still disables the
  capability. No tmux configuration is modified automatically.

### Added

- **Models and Account workspaces.** Models lists the Host provider catalog,
  API-key presence (not a connectivity test), provider details, a masked editor,
  clear confirmations, the Add Provider wizard and provider-native sign-in. The
  home lists only configured providers; missing ones live in the Add Provider
  catalog, and the catalog and credentials are read once after the first frame
  so a large catalog never blocks the keyboard. Account shows sign-in state, the
  browser authorization URL, SSH tunnel guidance, independent wallets, exact
  attempt cancellation, refresh and a confirmed sign-out. DeepSeek Account
  sign-in uses the official `host-webserver` loopback callback on
  `127.0.0.1:0`; the TUI never receives a token or grant, `--help` opens no
  port, and `/login` / `/logout` open the matching page deep link.

- **Settings now edits every configuration field in place.** Appearance: Icon
  style and Status line mode. Conversation: Transcript detail, Thinking detail,
  Progress updates, Response style, Submit while busy and Git attribution.
  Input & Terminal: Home/End keys, Fullscreen, wheel lines, notifications,
  Terminal progress, Footer layout and Keyboard shortcuts. Agent: approval
  policy, default permission, subagent model allowlist and selection, and user
  shell sandbox. Tools: Web Search / Fetch and Visual tools. Extensions:
  dynamic settings grouped by plugin. Every write needs explicit confirmation
  and reports `Verified`, `Not saved` or `Outcome unknown` from the
  authoritative read-back; a saved `Fullscreen` preference applies after
  Settings closes normally.

- **Approvals now use a blocking action sheet in the editor seat.** The full
  Reason/Arguments body is readable in one scrollable area (no six-line
  argument preview). `y` allows once, `n` rejects, `Esc`/`Ctrl+C` cancels, `c`
  copies the raw arguments and `e` expands. Fullscreen can click the actually
  painted Allow once / Reject / Cancel actions and wheel the body; regular mode
  stays keyboard-only. Short viewports show the real compact payload or
  `Resize to inspect more`, never a cropped decision.

- **Terminal images are admitted by real capability.** Direct Kitty, Ghostty,
  WezTerm, Warp, Tern and terminals explicitly set to `PI_IMAGE_PROTOCOL=kitty`
  share one managed image lifecycle. A Zellij pane queries its current pane's
  live capability; tmux automatically attempts Unicode placeholders after
  `allow-passthrough=all`, the live identity checks and the single display
  client check pass, and an unknown terminal must return a matching
  `e=T,U=1;OK`. No reply, a plain `OK`, an error or a timeout stays text-only and
  never falls back to the legacy escape path. tmux Control Mode clients do not
  count as display clients. `PI_IMAGE_PROTOCOL=none/0` and
  `PI_TUI_TMUX_KITTY_IMAGES=0` still disable images; an older terminal that
  genuinely supports U1 may set `PI_TUI_TMUX_KITTY_PLACEHOLDERS=1`.

- **Kitty terminals support JPEG/WebP with draft and viewer previews.**
  Transcript thumbnails, the draft preview card and the fullscreen viewer share
  one bounded PNG derivative (WebP first frame, EXIF orientation, longest side
  768 pixels); the identity row keeps the original name, dimensions, format and
  byte count. The last draft image renders as a bounded card, fullscreen `x`
  deletes only that placeholder and `Ctrl+-` undoes it. The fullscreen info row
  `[-]`/`[+]` folds only that image, and clicking its body opens the read-only
  viewer. A new `/view-image` lists the current window's images; `Enter` views
  one and `Esc back` returns to the same list.

- **Ctrl+V, `/attach` and `/image` target the live editor and support inline
  completion.** Consecutive pastes commit in trigger order; text is inserted at
  the caret without sending or overwriting, and images get canonical
  placeholders. If the session, owner or editor seat changes, the old result
  never reaches the new draft. `/attach`, `/image` and Ctrl+V share the editor
  seat, draft store and Client cwd/file limits, and the TSP renderer can run
  them too. Typing `/ima` or `/att` anywhere in the body opens an inline
  dropdown; choosing a file replaces only the current fragment, keeps the
  surrounding text, never sends the draft, and one Undo restores the path text.

- **Delivered-files tail and the `/deliverables` panel.** A final answer's
  `present` files render as a compact tail of at most four files, two rows each
  (path relative to the current display subject's workspace plus description);
  beyond four it ends in `+N more · /deliverables`, and fullscreen can click
  `Browse all` and per-file `Details`. `/deliverables` has Files/Turns/Details
  with `↑↓`, `Enter`, `/` filtering, `T` to switch Turn, `C` to copy the raw
  Host path and `Esc` to go back or close. Details reads one 120-line page of
  Host text, never reads bytes for binary/document suffixes, and restarts from
  the beginning when the file changes. Panel text is mouse-selectable, the panel
  is centered, and a resize keeps its state.

- **Chart/SVG tools, the Visual tools switch and publication.** The resident
  `dsh_pi_tui_chart` (bars/spark, 2–12 labelled values and an optional unit) and
  `dsh_pi_tui_svg` (self-contained static SVG from a restricted safe subset)
  draw inside the existing Tool Card natively on Tern or with exact values,
  description or a bounded raster PNG elsewhere. `Settings → Tools → Visual
  tools` (default On) switches `dsh_pi_tui_chart`, `dsh_pi_tui_svg` and
  `present_visual` together. The model may publish 1–8 successful charts/SVGs
  from earlier steps of this session with `visual-ref-v1:sv1_…`; publication
  adds no session event, and figures appear in place or in order before the
  delivered files, at most once per ref. PiTUI offers `Copy Data`,
  `View`/`Copy SVG`, `Alt+V`/`Alt+C`/`Alt+O` and a fullscreen SVG reader;
  `/copy` copies the visible display body without a consumed marker line.

- **The experimental TSP renderer supports native tool cards, Work Hub, images
  and published figures.** Tool heads use the tool's declared kind
  (path/pattern), `run_code` children render as a `Child calls · N` tree,
  streaming arguments show a `Preparing <Tool>…` row, and tool-result images
  render natively in block order. `/tasks` and `/subagents` open the Work Hub
  (Needs attention / Subagents / Jobs); `Enter`/`View details` opens the
  read-only Work Details reader and `Back` returns to the same selection.
  Ctrl+V images, Dock draft thumbnails and historical images keep their order;
  published charts/SVGs render in place with a real `Copy` button and
  `Alt+V`/`Alt+C` select and copy.

### Fixed

- **Hot reload no longer exits a running TUI.** A re-mounted startup row used to
  mistake "the launcher was already ready" for "the TUI never mounted" and end
  the process with `required TUI surface did not mount`. Only a row that really
  witnessed that startup now makes the verdict; a cold start with a missing TUI
  still exits non-zero with guidance.

- **Shift+Tab no longer fails to switch permission presets.** The official
  `/permission` command used to receive an `undefined` signal and throw
  `Cannot read properties of undefined (reading 'aborted')`, leaving the preset
  unchanged. The existing lifecycle AbortSignal is now used on Direct and
  Remote alike.

- **Releasing an old extension handle no longer deletes a newer registration.**
  The six Stable registration slots — theme, autocomplete, keybinding, message
  renderer, tool renderer and editor — now release exactly once. Explicit
  `dispose()`, plugin Fiber unload and failed-registration rollback share one
  one-shot cleanup, so a newer registration, its health record and the theme
  unload notification are unaffected by an old handle.

## [0.5.3] - 2026-10-20

### Install and version pairing

This release raises the minimum DSH version to the published `0.2.1-rc.2`, which
is also the exact validation target. Installing DSH requires explicitly allowing
its native install scripts:

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.2.1-rc.2
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.5.3
dsh --profile pi-tui
```

`@deepseek-ai/dsh@0.2.1-rc.1` has no paired TUI. Older DSH releases keep their
pairings: `@deepseek-ai/dsh@0.2.0-rc.2` uses
`@xmoon76/dsh-pi-tui@0.5.1` or `@xmoon76/dsh-pi-tui@0.5.2-rc.1`;
`@deepseek-ai/dsh@0.2.0-rc.1` (including `0.1.7-rc.2`) uses
`@xmoon76/dsh-pi-tui@0.5.0`, and `@deepseek-ai/dsh@0.1.7-rc.1` uses
`@xmoon76/dsh-pi-tui@0.4.8`.

### Added

- **Plugin management now lives on one fullscreen page.** `/plugins` and the
  first-level `Plugins` category in Settings now open the same Plugin Manager:
  grouped as TUI & Extensions / Official DSH / Third-party / Experimental, with
  search, filters and both keyboard and mouse. The 14 official plugins come from
  the real DSH catalog: installed ones can be enabled or disabled, missing
  official ones can be installed after confirmation, and the page shows the
  installed version, scripts waiting for approval and whether a restart is needed.
- **Experimental plugins now say exactly what they can and cannot do in the
  terminal.** Each official experimental plugin shows its available surfaces and
  limits (some work only in the Web UI, some only through the existing
  tools/jobs/activity/`/skill`/title surfaces), and enabling one never turns that
  into "the Host supports it". The upgrade path is spelled out as well: upgrade
  with DSH, remove and reinstall from the profile, or leave it to external
  management; there is no in-place update or silent reinstall.
- **`/model` can select the `deepseek-flash` model that ships with DSH 0.2.1-rc.2.**
  Candidates come only from the DSH model catalog and are searched/submitted by
  the exact `(provider, model)` identity; the display name is never used as the ID.
- **When a session changes its working directory, the UI follows the new
  directory.** The footer, history, `!` shell, `@` completion, skill catalog and
  command execution read the directory that is actually in effect; the session
  list, archive export and new sessions still use the original project directory.
- **New `/settings → Other → Web Search / Fetch` entry.** It reuses the existing
  settings editor: choose either DeepSeek API, see where the API key comes from
  and edit the endpoint. A save counts only when the Host reads back the same
  value, so `Verified` appears only on a matching write and read-back. The default
  Messages/HTTP pair calls no billed API; `Share Original Question` sends at most
  128 characters of the triggering question (never the full history or system
  prompt), and the endpoint must be trusted HTTPS.
- **The Task Center shows tasks run by external providers.** They have no local
  child session, so they appear as their own row marked
  `External · no local session`; selecting one explains why, never opens a missing
  detail page and never offers Stop/Continue. Local child sessions are unchanged.

### Changed

- **Requires DeepSeek Harness `0.2.1-rc.2` and drops `0.2.1-rc.1`.** Older DSH
  releases keep their pairings (see the install notes above); when upgrading from
  an older DSH, pick the TUI version from that pairing.
- **The Settings Plugins page now has `Open Plugin Manager`.** Wide and medium
  layouts can click that row in the Rows column, or press Enter/Right; the narrow
  layout still opens it in one step.
- **Disabling or removing Auto Review now asks for confirmation first.** The
  confirmation explains that this can turn existing Auto sessions into Full
  access and that Auto Review is not a sandbox; it defaults to Cancel and changes
  nothing on the Host until confirmed.

- **Snapshot injections such as `time-context` no longer split one turn's
  Activity/Thought.** Compact folds them into the Activity, Focus hides them in
  the Thought and restores them in their original order when expanded, and Full
  keeps the original layout; same-turn background-job notices fold the same way,
  while idle wakeups and other Context stay separate.

### Fixed

- **The Plugin Manager no longer shows a fake `Enter` hint when the body has
  nothing to display.** In an 80×2 window with no body rows, the action bar no
  longer advertises `Enter` and Enter/Right cannot open an invisible card; `Esc`
  still works, and the search editor keeps its `Enter apply` hint because that
  action really runs.

- **Choosing the B03 Auto permission preset keeps the current permission in the
  footer.** Auto was missing from the built-in permission labels, so the badge
  disappeared when it was selected; it now shows `[auto]` (also in compact/plain
  formats).

- **Outgoing messages now carry the time zone of the process running the TUI.**
  The official `time-context` no longer reports
  `Browser time zone ... unavailable`: the Direct main session and continuable
  child follow-ups read the zone when the message is sent, Remote keeps reading it
  through the official `SessionFace`, and when no usable zone is available the
  message is refused before sending and the draft is restored instead of
  inventing one.

- **Text from the Host, models and tools is now filtered before it reaches the
  terminal.** Single-row text and multi-line prose are handled separately, so
  embedded terminal control sequences or line breaks can no longer split a row or
  add a phantom one; Job output keeps its allowed colour styles, and raw records,
  search and copy still use the original text.

- **Clicking the editor area with the mouse in fullscreen no longer disables Task
  Quick's `↓` entry or its `↓ view` hint**, and the editor's navigation-key
  priority, the history panel's key ownership and the panel focus state stay
  consistent.

- **A tool result's multi-line preview shows `…` only when something really is
  hidden.** A trailing newline used to count as an extra record (a false marker),
  while dropping records at the count limit could show nothing.

## [0.5.2-rc.1] - 2026-10-17

### Install and version pairing

This preview uses the same released DSH baseline as `0.5.1`: the peer floor stays
`>=0.2.0-rc.2` and the exact validation target stays `0.2.0-rc.2`. Installing DSH
requires explicitly allowing its native install scripts:

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.2.0-rc.2
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.5.2-rc.1
dsh --profile pi-tui
```

The older-runtime pairings are unchanged: `@deepseek-ai/dsh@0.2.0-rc.1` (including
`0.1.7-rc.2`) uses `@xmoon76/dsh-pi-tui@0.5.0`, and `@deepseek-ai/dsh@0.1.7-rc.1`
uses `@xmoon76/dsh-pi-tui@0.4.8`.

### Added

- **Task Quick is now an on-demand window.** With live tasks it still takes no rows by
  default: it appears below the whole Footer only when you press `↓` on the editor's
  last visible line, where `↑↓`/`PgUp`/`PgDn` select, `Enter` opens the existing detail
  for that real task identity, and `↑` (first row) or `Esc` returns to the editor with
  the draft preserved. The trailing `➜ Open Task Center…` row opens the full Task Center
  without counting as a task; the legacy modal Quick is retired.

- **`Ctrl+R` history search takes over the bottom editor seat.** The seat holds the query,
  the results and a Preview that soft-wraps the full prompt and scrolls on its own;
  `Enter` writes the entry back to the editor without submitting, and `Alt+C` copies it.
  Switching sessions closes the old seat immediately, so its actions and async results
  never land in the new session.

- **`/settings` is now a fullscreen workspace, and `Configured theme` and
  `Transcript display` write directly.** Three, two and one column are the same
  `categories → rows → detail` projection (`Right`/`Enter` move one level in, `Left`/
  `Esc` one level back), `R` re-reads and `C` copies the raw value, and a confirmed
  change goes through the existing serialized write path and is re-read from the
  authority — a failure is reported as `Not saved` or `Outcome unknown`, never as
  success.

- **A Job detail is now its own fullscreen workspace.** It shows the Job identity, its
  status and the `[GAP]`/`[ERROR]`/`[SETTLED]` facts, and `Tab` switches between the
  `Output` and `Command` pages. Output scrolls, searches, and follows the newest output
  by default (a manual browse pauses it until `End`), the Command page shows the
  unmodified original command and copies it, and the workspace never consumes the
  `job_output` cursor or writes session history.

- **The Footer's Performance item gains the whole-Session rate**, now sourced from the
  TUI's own Host projection: identical on Direct and Remote and unaffected by
  reconnects or paging, with the main session and a viewed child each showing their own
  Session's figures, and an ineligible scope omitted instead of shown as `0 tok/s`.

### Changed

- **A `/fork` that really switches to the new child session now says so.** The
  `Forked to a new session` notice appears once, and only while the child was actually
  adopted and that navigation is still in effect; a failed fork, a merely parked child
  or a superseded navigation stays silent, and the `/rewind`, `/new` and `/resume`
  feedback is unchanged.

- **Pickers and state markers share one visual vocabulary**: overlay pickers use a
  `primary` cursor and an `Esc`-last hint line, and `/settings` and `/preset` show the
  current value as a `[current]` / `[default]` chip.

- **The `▴ Collapse` tail row is removed from long user messages**, replaced by a click
  anywhere in the body.

- **In terminals without paste markers, a multi-line paste submits at the first
  `Enter`**; terminals that support paste markers are unchanged.

### Fixed

- Input is no longer lost after a new or switched Session: same-name Skill commands, an
  unacknowledged draft and `↑` recall all survive.

- The Footer's `↓ view` hint always matches the real admission: it is withheld while a
  modal owns the input or the action is disabled or rebound, and it returns with history
  browsing or a Todo fold that changes the Quick window's room.

- Viewing a child session no longer leaks the main session's facts, and the fullscreen
  `‹ back` is clickable.

- Plugin widgets no longer disappear in fullscreen; a zero-row grant is a legal empty
  projection.

- The nested `/settings → Keyboard shortcuts` subpage no longer fills the whole screen;
  standalone `/keybindings` is unchanged.

- Live and cold-start transcript grouping converge, so a restored session matches the
  live one.

- workflow cards settle only on the official terminal event and are no longer shown as
  `[interrupted]`.

- Task Browser Host labels are projected at the terminal boundary, so embedded
  ANSI/OSC/CSI never reaches the terminal.

> **Known limitations:** The OSC 7 pane working directory and the OSC 9;4 "waiting for
> input" refinement are currently enabled only for terminals identified as Tern.

## [0.5.1] - 2026-10-08

### Installation and version pairing

This stable release moves the exact DSH family used for development and
compatibility validation to the published `0.2.0-rc.2`, and the runtime peer
floor rises to `>=0.2.0-rc.2`; installing DSH requires explicitly allowing its
native install scripts:

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.2.0-rc.2
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.5.1
dsh --profile pi-tui
```

Users who must keep an older DSH: `@deepseek-ai/dsh@0.2.0-rc.1` and `0.1.7-rc.2`
use the released `@xmoon76/dsh-pi-tui@0.5.0`; `@deepseek-ai/dsh@0.1.7-rc.1` uses
`@xmoon76/dsh-pi-tui@0.4.8`.

### Added

- **Terminal-native progress and status reporting.** `/settings → Terminal
  progress` turns from a switch into four modes: `9;4+7501` (default), `9;4`,
  `7501` and `Off`. On top of the existing OSC 9;4 progress bar, the default
  also reports the Agent's semantic state through OSC 7501 (working, waiting
  for approval, waiting for an answer, done, error, idle): done/error is
  reported once a real run's last turn result is proven, an interrupted or
  cancelled run returns to idle, a proven final state is retained until exit,
  and a temporary handover (`$EDITOR`, a fullscreen round-trip) clears the live
  state first. Switching modes takes effect immediately, and a persisted `On`
  reads as the dual-protocol default. Both protocols are generic terminal
  protocols, not tied to one terminal: other terminals show whatever they
  support.

- **The pane's working directory follows the current Session (OSC 7).** It is
  re-reported after startup, a session switch, a fullscreen round-trip and an
  `$EDITOR` round-trip; a Direct session without an official cwd falls back to the
  launch directory, and a DSH Remote backend publishes nothing — a Host cwd is
  never leaked into the Client terminal (currently enabled only for terminals
  identified as Tern).

- **The subagent viewer now treats the child session as a real display subject
  and adds a single-line subject bar.** While a viewed child session is on
  screen, its model/preset/permission, context pressure and window, cumulative
  token usage, todos and working directory all come from that child session's
  own session state (`model ?` while the child has no model yet — never the
  parent's model) and update the moment their event lands; the main session's
  identity head card is hidden while viewing and returns on exit. The subject
  bar sits under the header and shows `‹ back`, the child label, `● running` /
  `○ inactive` and the child's own `provider/model @effort`; the old
  `[viewing subagent · …]` marker and the footer `view-scope` identity block no
  longer render (legacy custom layouts still load/edit/save). The extension API
  gains the optional `session.displaySubject` projection for the viewed child;
  the released session-snapshot semantics are unchanged — plugins still see only
  the live/main session, so entering or leaving a viewer never looks like a
  session switch.

- **Optional official Git commit attribution guidance (off by default).** When
  enabled, the Agent is instructed to add
  `Co-Authored-By: @xmoon76/dsh-pi-tui <dsh-pi-tui@xmoon.org>` to commits it
  creates; the `product-model` mode additionally adds
  `Assisted-By: <provider>/<model>`. This is Agent guidance, not
  repository-level enforcement: no Git hooks are installed, no commands are
  rewritten, no repositories are probed, and manual commits stay untouched.

- **Compact collapses settled historical process spans to their header.** Only
  the live or Preparing newest span of the current window keeps its `Think:` /
  `Action:` previews; a settled historical span collapses to its header (the
  `N actions · …` statistics stay), and a historical think-only span shows
  `Thought <duration>`.

- **Context entries that have arrived but not yet entered the model history are
  visible in the conversation tail.** A finished background job, a subagent
  settlement or another non-user Context no longer waits silently: it shows one
  bounded preview row in the original Context/User/Context order, leaves as soon
  as the Host takes it over, and never pulls the viewport away from where you are
  reading.

### Changed

- **The Question tool's input semantics converge to selection / editing /
  progression.** Multi-select questions toggle checkboxes with `Space` (or
  digits / clicks), while `Enter` only continues like `→` (skipping when
  unanswered); free text saves live, so an un-Enter-ed draft survives `Esc` and
  cross-question navigation; a saved custom answer shows its value on revisit
  (masked questions show bullets). Hints now read
  `space toggle · ↵ continue/review`.

- **The top header is strictly ONE physical line.** The session title is
  ANSI/CJK/emoji-safe truncated to the remaining cell width (ellipsized, then
  dropped when no cell remains) and no longer wraps at any width or display
  preset — a very long main title (especially while a child viewer is open) can
  no longer push the editor and pinned chrome off screen.

- **A mid-turn notice inside a collapsed Focus now renders outside the Thought.**
  The opening notice that woke the turn stays before the Thought; notices that
  arrive mid-turn (a background job finishing, a subagent settling) now render
  after the collapsed Thought (in raw chronological order when expanded) and
  stay reachable through full-text search.

- **Scrolling and repainting are faster in large sessions.** Plain scrolling and
  paging at a history boundary no longer remeasure the whole transcript
  geometry; a measured session of ~1.6 MB of text showed ~80% lower per-frame
  scroll CPU (an observation, not a CI threshold). Scroll, click and copy
  semantics are unchanged.

- **Command and settings discovery copy states conditional capabilities
  truthfully.** `!`/`!!`, the `/settings` local-shell sandbox row, `/title`,
  `/login`, `/logout`, `/transcript`, `/attach` and `/model` now spell out the
  "requires backend / Host support" condition; registration and behavior are
  unchanged.

### Fixed

- **A long user message can be expanded and collapsed symmetrically.** A single
  click anywhere on a collapsed bubble expands it, and a single click anywhere on
  an expanded bubble collapses it (the tail `▴ Collapse` control stays
  available); drag selection remains intact. Regular long-user markers advertise
  the effective key as `expand/collapse`.

### Compatibility

- **The DSH dependency baseline moves to the published `0.2.0-rc.2` family as a
  whole.** Every `@deepseek-ai/dsh-*` peer floor rises to `>=0.2.0-rc.2`, and the
  development/source qualification target pins exact `0.2.0-rc.2`. This line's
  Question lifecycle depends on contracts published only in rc.2 (the
  `userQuestions` Remotes and Session projection), so rc.1 and older families are
  no longer inside this line's declared compatibility range; older runtimes
  should pick their paired TUI line from the installation table above.

> **Known limitations:** Direct is still the production default; Remote is this
> project's own experimental composition that requires explicit configuration and
> its Host extension, and this release does not promise general availability. The
> OSC 7 pane working directory and the OSC 9;4 "waiting for input" refinement are
> currently enabled only for terminals identified as Tern.

## [0.5.0] - 2026-09-28

### Installation and version pairing

This stable release moves the exact DSH family used for development and
compatibility validation to the published `0.2.0-rc.1`; the runtime peer floor
stays `>=0.1.7-rc.2`, and the upgrade advice plus recovery command for old
runtimes now point at `0.2.0-rc.1`. Installing DSH requires explicitly
allowing its native install scripts, and `--allow-scripts` converges to the
three packages that genuinely run scripts (DSH `0.2.0-rc.1` pins Koffi to
`3.1.1`, so fresh Linux installs no longer need the remaining allowlist
entries):

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty @deepseek-ai/dsh@0.2.0-rc.1
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.5.0
dsh --profile pi-tui
```

Users who must keep an older DSH: `@deepseek-ai/dsh@0.1.7-rc.2` can keep the
released `@xmoon76/dsh-pi-tui@0.4.9` (this release keeps the same floor, so
upgrading to this version also runs); `@deepseek-ai/dsh@0.1.7-rc.1` uses
`@xmoon76/dsh-pi-tui@0.4.8`; the older `@deepseek-ai/dsh@0.1.6-alpha.2` uses
`@xmoon76/dsh-pi-tui@0.4.7-alpha.2`.

- **The official native implementation of the session write lease is confirmed
  as the `@deepseek-ai/node-addon-system/flock` prebuilt family, and this
  repository retires the obsolete `fs-ext` manual-build workaround.** Isolated
  install and compatibility environments no longer modify the official
  distribution; a missing native payload fails loudly as a distribution
  problem instead of a consumer-side node-gyp patch. DSH Source Mode
  validation likewise moved to the `0.2.0-rc.1` release commit and fully
  passed (the previous release waived it because the upstream rc.2 source
  tree could not self-clean).

### Fixed

- When many subagents are tracked, the Task Center no longer starts several full
  descendant traversals for one burst of lifecycle/tool/job/open invalidations:
  invalidations arriving while a refresh is in flight are coalesced into a single
  trailing refresh, so a new subagent is no longer pushed back by a refresh
  storm. The cost of one upstream recursive traversal is unchanged by this fix.

## [0.4.9] - 2026-09-25

### Installation and version pairing

This stable release moves the DSH compatibility target to the published
`0.1.7-rc.2` (peer floor `>=0.1.7-rc.2`): rc.2 retires the rc.1 preset
chooser-policy contract, introduces exact current-availability admission plus a
background default save for in-session model switches, and records dynamic tool
updates inside an already-running session. `0.4.8`/rc.1 remains the previous
released pairing; this line is a deletion-based adaptation on top of rc.1, not a
stacked compatibility branch. Installing DSH requires explicitly allowing its
native install scripts:

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,@google/genai,protobufjs,fs-ext @deepseek-ai/dsh@0.1.7-rc.2
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.4.9
dsh --profile pi-tui
```

To keep an older DSH runtime, install the TUI line paired with it:
`@deepseek-ai/dsh@0.1.7-rc.1` uses `@xmoon76/dsh-pi-tui@0.4.8`,
`@deepseek-ai/dsh@0.1.6-alpha.2` uses `@xmoon76/dsh-pi-tui@0.4.7-alpha.2`, and the
older DSH `0.1.5-rc.1`/`rc.2` family uses `@xmoon76/dsh-pi-tui@0.4.6`.

### Added

- **`/plugins`: manage the active profile's plugins and bundles from the TUI.** The new Plugin Manager drives the official DSH Plugin Manager and lists packages in classified sections: the `dsh-pi-tui` bundle currently providing this surface (Current TUI — read-only and self-protected, so it cannot be disabled/removed from its own screen); packages that are exactly associated with a live TUI extension contribution (TUI Extensions); and every other ordinary DSH plugin (DSH Plugins). It shows bundle metadata, declared plugin rows, enabled/read-only/removable state, compatibility errors and the configured registries, and performs enable/disable, remove (with a confirmation bound to the exact package identity) and install. Installation first runs the official inspect to show the package and the selected registry, then streams progress and logs with safe cancellation; closing the panel never cancels an install, reopening resumes the same request, and a lost response is reconciled through the official `waitForInstall` instead of installing twice. `/settings` gains a `Plugins  Manage…` row that lazily opens the same surface.

- **`/tasks`: open a Job to see non-consuming live output.** The Job detail now shows status, progress and the retained output tail through the official Job Controller `follow()` stream, and says so explicitly when earlier output was evicted. This is a read-only preview: it never consumes the model's `job_output` cursor, never affects completion notices, and never becomes session history. Esc returns to the same Task Center and Stop behavior is unchanged.

- **Startup no longer looks like a dead terminal: `Starting DSH…` while the Host Loader settles.** When an optional plugin keeps the Host Loader from settling (for example a remote MCP server whose initial connect or `tools/list` never answers), the TUI now writes a single `Starting DSH…` line before it starts waiting and clears it as soon as the Loader settles; non-TTY output stays silent. No timeout, no skipping a pending plugin, no half-composed Agent — the global readiness wait is simply visible.

### Fixed

- **`/quit`, `exit` and Ctrl+C no longer fail retirement with `retire phase failed ... phase=cancel` (`cannot read inbox state: its projection registration is not active`).** An interactive exit now cancels the current Direct Agent's first work synchronously BEFORE requesting `appExit`, so the Host root teardown can no longer unregister the inbox projection ahead of the later cancel; `idle → descendant drain → flush → dispose` still complete inside the watchdog-bounded `appExit` disposal, and the exit never awaits the full Host teardown. The cancel is deduplicated by Agent object identity, so the new Agent of a committed session transition is still cancelled, and a first cancel that throws is not recorded as done — the real retirement retries it.

- **A live Agent that loses its standing preset composition now fails loudly instead of silently addressing the model with a truncated request.** The profile mounts the official `@deepseek-ai/dsh-invariants` registry (enabling exactly the `@deepseek-ai/dsh-agent-preset-registry` check) plus the official `agent-preset-registry/invariant` companion: as soon as a live Agent is no longer joined to any preset, the next prompt assembly fails loud instead of sending a tool list that had collapsed to `subagent` alone. The TUI still does not remount, reparent or recreate an Agent — preset lifetime stays DSH-owned.

- **The exit resume hint no longer names the wrong profile when the TUI was started with the positional `dsh <profile>` form.** The hint used to scrape `process.argv` for `--profile`; under `dsh <name>` the launcher only synthesizes that flag for its own argument parsing and leaves `process.argv` untouched, so the hint fell back to the hardcoded `pi-tui` — wrong for `dsh tui`, `dsh rescue`, or any other non-`pi-tui` profile. It now reads the Host's official `profileContext.name`, which is correct for `--profile <name>`, `--profile=<name>`, `dsh <name>` and `--from-default-profile <name>` alike; only a profile-less mount (tests, an embedded surface) still falls back to the argv scrape.

### Improved

- **Task Center renames the user-visible `All` scope to `Tracked` and clarifies the footer job denominator as the current tracked roster.** A direct `/tasks` now opens the full Task Center on `[TRACKED]` (`A` toggles `ACTIVE` ↔ `TRACKED`; Quick→Full still preserves `ACTIVE`), making explicit that it lists the work the Job Registry / Subagent catalog currently tracks, not the session's execution history: DSH `0.1.7` temporarily registers foreground `bash`/`pwsh` work while it runs (observable and stoppable), removes the record when the command completes inside the foreground wait so the row leaves the Task Center with the registry (the Transcript tool card keeps the execution history), while handed-out background jobs stay visible in `TRACKED` after settlement as long as the registry retains them. The footer's job denominator (preferred density now reads `1/3 tracked jobs`) is likewise the current registry roster — it may shrink when upstream removes a record — never a session lifetime total (compact density keeps `1/3j`). No job history cache was added and background job retention is unchanged.

- **`/preset` is a normal command adjudicated by the official registry alone.** rc.2 retired the rc.1 `modeSelectionEnabled` deployment-visibility policy, so `0.4.9` deletes the whole TUI-side policy layer (the DTO field, the Direct/Remote adapter branches, the command-visibility cache and its background probe): `/preset` appears in completions and `/help` whenever the command catalog is healthy, and selectability is decided only by the official `agentPresets` registry at execution time. `/preset default <id>` validates and then persists without reading any policy roster, and a blank in-session switch still goes through the official select. After upgrading to rc.2, any leftover field in an old profile is ignored by DSH; the TUI never migrates or deletes it.

- **An in-session `/model` switch no longer waits for the default save.** The Direct session switch now matches rc.2: it first admits the exact current provider/model availability, normalizes through the official call config, commits `model/selection`, and returns immediately; the global-default save becomes best-effort background work whose failure is only diagnosed — it never rolls back the choice and never blocks the picker. The TUI's old default-write generation/reassert ordering is gone; overlapping writes are serialized by the official `AgentDefaultModel`. On the same Agent, an image-bearing prompt admission (including an explicit `/skill`) shares the official per-Agent serialization window with a `/model` switch: overlapping switches apply in call order, an image capability check can no longer pass under a model a concurrent switch already replaced, and text-only prompts stay unserialized.

- **rc.2 dynamic tool updates: a running session records official `developer/message` tool updates and the TUI tolerates them safely.** When the DSH Agent loop records `tool-addition`/`tool-removal` for a tool-registry change, `Session.toolHistory()` is the sole authority; the TUI invents no card and keeps Ctrl+F search, export, fork/rewind and all three display projections stable, with new regressions for very long multibyte tool output and for the next prompt after a long session. Note: enabling or disabling a bundle/plugin row through the Plugin Manager inside an installed profile returns the official rc.2 `restart-required` outcome (never a silent hot-apply), which the TUI presents as-is — this release makes no "no Session recreation required" hot-apply claim.

## [0.4.8] - 2026-09-24

### Installation and version pairing

This stable release moves the DSH compatibility target to the published
`0.1.7-rc.1` (peer floor `>=0.1.7-rc.1`): TUI preferences move into the
profile-owned plugin configuration, agent presets switch to the official
declarative registry, and background jobs, the sandbox shell, the task center,
and the remote read surfaces adopt the rc.1 runtime contracts. Installing DSH
requires explicitly allowing its native install scripts:

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,@google/genai,protobufjs,fs-ext @deepseek-ai/dsh@0.1.7-rc.1
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.4.8
dsh --profile pi-tui
```

To keep an older DSH runtime, install the TUI line paired with it:
`@deepseek-ai/dsh@0.1.6-alpha.2` uses `@xmoon76/dsh-pi-tui@0.4.7-alpha.2`, and
`@deepseek-ai/dsh@0.1.5-rc.2` uses `@xmoon76/dsh-pi-tui@0.4.6`; the older DSH
`0.1.1-rc.1`/`rc.2` uses `@xmoon76/dsh-pi-tui@0.3`.

### Added

- **Compatible with DeepSeek Harness `0.1.7-rc.1`: settings move to profile-owned plugin configuration and agent presets switch to the official declarative registry.** TUI preferences (theme, footer, display preset, notifications, key bindings, …) now live in the `tui-app` plugin's profile configuration; `/settings` changes apply immediately and persist per field. Existing preferences in the legacy `settings.yaml` migrate automatically on first start (including the Focus-preference convergence into display presets); the migration only reads the legacy file, is retryable, and never overwrites values changed after migration. The agent preset roster is now the official `standard` / `ptc` / `minimal` / `cordis` declarations (default selection and "set as default" are adjudicated by the Host), and the guessed alias mapping for the legacy `code` default is gone. The minimum runtime is now `dsh 0.1.7-rc.1`: background jobs, the sandbox shell, the task center, and the remote read surfaces adopt the rc.1 official runtime contracts (session-owned jobs, the shell execute/result lifecycle, official projections and job rosters for the task center) with existing interactive behavior unchanged.

- **Two independent communication settings: Progress updates and Response style.** `/settings` now separates the mid-turn update cadence (Milestones default / Frequent / Off) from the visible answer's density (Default / Concise / Explanatory); the next model step picks up the change without restarting the agent. Preferences are saved across sessions, never affect each other or the display preset, and Focus only suppresses the effective progress section (the saved cadence is untouched) while the response style stays active in Focus.

- **Long user messages collapse.** A text-only prompt longer than 10 terminal
  visual rows renders its first 4 rows, one
  `── N rows compacted · … to expand ──` marker, and its last 3 rows; `Ctrl+O`
  expands and collapses the long prompts within the most recent 3 USER turns, and
  fullscreen can expand a single message by clicking that marker row or a search
  hit. In fullscreen an expanded prompt gains a tail `▴ Collapse · …` control
  that collapses it with a plain click, and long input in the `steering…` lane
  folds by the same visual-row rule with its status line always visible. The
  decision uses the wrapped visual rows at the current width (CJK and emoji count
  their real cells) and is recomputed after a resize. Disclosure keeps the
  viewport — follow-latest keeps following and historical browsing stays on the
  same semantic row — and the tail control is fullscreen-only and never copied
  into the clipboard. Known limitation: a search jump expands the matched message
  but does not scroll onto the exact matched row.
- **A fullscreen `↓ Latest` hint.** Once the fullscreen transcript leaves the live
  tail (manual scroll-up or a browsed history window), the bottom shows a
  clickable `↓ Latest · <key>`; it takes the same path as `Ctrl+End` straight back
  to the GLOBAL latest and disappears again at the tail.
- **`/model` is now an immediate, searchable palette.** The panel opens at once
  with `Loading models…` and fills in place when the directory read settles;
  provider is a group only, one search covers provider/model names and ids, and
  `Enter` on a reasoning model focuses the inline effort on the same row
  (`←`/`→` pick, `Enter` commits, `Esc` returns). DSH session and global-default
  model semantics are unchanged.
- **`/settings` "Subagent allowed models" uses the same searchable grouped
  list.** `Enter` toggles an allowed route directly; the official whole-section
  write, last-route guard, serialized writes, and failure rollback are unchanged.
- **The Job detail overlay has its own bottom action hint.** A running job shows
  `S stop · Esc back`; once the job settles the Stop hint disappears and its key
  becomes a no-op, while `Esc back` stays visible under a long body, a short
  terminal, or a narrow width.
- **Accepted but not yet landed input stays visible and reads the official
  durable inbox projection.** A submitted steering or queued prompt shows a
  client-local echo in the queue pane or the conversation tail until its
  authoritative transcript lands; the echo is correlated with the authoritative
  message by request id, never by text, and recovers after a reconnect or
  restart. A writer held by another DSH instance or context now surfaces
  actionable quit-and-retry guidance instead of an internal diagnostic.

### Changed

- **Compact and Focus now share one collapsed `Think:` + `Action:` vocabulary, and both headers count `actions`.** The collapsed card no longer understands only genuine tool calls: the `Action:` slot shows the latest non-Thinking TURN-OWNED Process evidence in chronology — a genuine tool call, a live Preparing call, an LLM retry, or an unpaired tool-result diagnostic (honestly rendered as `Unpaired … result`, never disguised as a successful call). The header follows with `N actions · subtype ×count` (e.g. `7 actions · read ×3 · bash ×2 · +1`, where `+1` counts the remaining action SUBTYPES): a genuine tool contributes its `callCount` (a merged read group is still two calls), a retry occurrence contributes one, an orphan result and Preparing contribute nothing, and `ask_user_question` / `exit_plan_mode` stay owned by their interaction panel — neither occupying the Action slot nor counting. Focus and Activity share one classifier, selection rule, formatter and subtype ordering; singleton stats such as `1 action · read ×1` are never special-cased away. Tool stays the strict underlying semantic: a retry does not become a tool.
- **A `subagent/descriptor` no longer produces a transcript card at all.** It is the CHILD session's identity record (version / mode / provider / label), and a continuable child logs it BEFORE its first `turn/start` (upstream asserts `descriptorIndex < turnStartIndex`), so it belongs to no model turn. The child viewer keeps showing the child's label/mode/activity from its own authoritative state while the transcript body carries no synthetic `Subagent` identity card; the parent's own genuine `tool/call name=subagent` remains the delegation evidence and carries the Action. Old-window `N tool calls` counts no longer include descriptor rows.
- **A slash command is a real standalone transcript node with its own disclosure.** A command's lifecycle is session-level: DSH appends `command/run`/`command/done` as direct log-only events with **no model turn opened for them**, and the settled result renders outside model history (`/compact [running]` → `/compact [ok]`). The command card is an INDEPENDENT row: it is never an Activity member (it splits the surrounding Process run), never enters the `N actions`/`N tool calls` stats, and is never swallowed by the collapsed Focus `Action:` slot or Thought — so the common "agent finished, user runs `/compact` while idle" case keeps its feedback visible. Its fold stays independent of the Focus root, a long outcome stays operable (folded one-line preview, expanded full body), command-only sessions stay visible and searchable, and Ctrl+F reveals pre-turn/inter-turn/tail commands through the anchored window. A manual `/compact` fuses with its compaction card through the official `sourceCommandId`/`sourceEventSeq` relationship only (never name/text/adjacency matching): the compaction card becomes the single visible owner while the command's name/args/outcome stay searchable through it.
- **The Activity card loses its identity icon, and container chrome loses its outer indent.** The user-visible name stays `Activity` (the internal owner kind is unchanged) but its identity no longer varies by icon style: `▸ Activity` / `▾ Activity` (the `🧰` / `✦` glyphs and their icon semantic are removed), identified by the disclosure marker and the name alone. Focus, Activity, the pending Activity card and the Context cluster drop their decorative two-cell outer indent, so a collapsed container header and its expanded canonical rows share one transcript left edge (no more "collapsed indented, expanded flush" inversion). Genuine INTERNAL indentation stays: Thinking bodies, Tool payload/result insets, PTC child/grandchild trees, assistant/user wrapped continuations, and the standalone Context cards' (notice / relay / recall) own body — their header sits flush while the summary/payload, the relay body and its long-message marker are indented 2 cells, matching the Tool card's payload inset. That indent is applied after the body wraps at the reduced content budget, so a narrow terminal never overflows just to keep the lead.
- **The Activity header now shows the process span's OWN wall-clock duration.** The timing is a presentation-only sidecar sourced entirely from session event times (thinking, tool call/result, plus point evidence from retries), aggregated inside the existing single summary walk; running cards tick with the existing repaint heartbeat (no per-card timers), missing evidence omits the duration (never a fake `0s`), a consecutive-read group that spans turns drops its timing so an Activity span never crosses a turn boundary, and the Preparing → durable tool-call handoff keeps the earliest authoritative start so elapsed seconds no longer reset from `3s` to `0s`. Token usage stays on the Focus header (a turn-level fact); Activity aggregates a Process span, has no trustworthy per-span usage attribution, and therefore NEVER displays, estimates or allocates tokens.
- **Compact's Action slot now shows PTC active sub-calls like Focus.** For example `Code · Bash ×2 running`; width degradation preserves the running state before sacrificing root description text, and nested child start/settle refreshes the collapsed Activity card immediately.
- **Transcript-detail vocabulary convergence.** The `/settings` "Tool output" row becomes "Transcript detail" (Bulk expansion for recent collapsible transcript content); the Ctrl+O description becomes "Expand/collapse recent transcript detail" and Alt+T becomes "Expand/collapse thinking detail" (disclosure, not visibility); the Display description now reads "…Compact folds contiguous process into Activity spans"; `/help` uses the same wording with effective key labels.
- **The Advanced API gains `advanced.host.setTranscriptDetailExpanded()`.** The previous `setToolsExpanded()` remains as a deprecated alias driving the same runtime state (never a second field).
- **Fullscreen scrolling is smoother in large sessions and under Focus/Compact.** Pure scroll/repaint frames no longer remeasure the whole transcript geometry and rebuild per-row click identities every frame: the snapshot is rebuilt only when content, disclosure, image loading or terminal size actually changes (geometry epoch). Scroll frame time drops by roughly 37% on ~1500-block sessions, 27% under expanded Focus and 16% under Compact; click and copy hit semantics are unchanged (a press/release pair whose cell shifted between frames is still rejected).

- **Transcript disclosure, search and viewport now converge on one owner and reveal model.** Every hidden region has one operable owner on the current surface: the regular surface uses the shared `Ctrl+O` master for Work, Context clusters, ordinary folds, long/pending-user folds and the assistant delivered-files tail; when that key is unavailable (remapped away or disabled) those folds all fail open and no un-openable header or `(ctrl+o to expand)` hint is rendered. Delivered files have their own per-owner capability: fullscreen Compact/Focus, or any surface without the key, simply shows every file. Thinking stays Alt+T-owned and equally fails open (no compact card, no dead hint) on a regular surface without an effective Alt+T key. Expanded Focus now presents each contiguous Process run as an independently collapsible nested `Work` container (collapsed by default on fullscreen, openable by mouse or temporary search reveal; regular Focus keeps it fully revealed while its Thought is expanded), and an explicit Thought collapse returns that turn's nested Work to Compact depth. A mouse click on an internal blank row now collapses the NEAREST shared container (nested Work beats the outer Thought, a cluster-internal blank collapses the cluster, a boundary/global blank is inert). Search reveal is now a container path: navigation temporarily opens every hidden ancestor without writing manual state, an ordinary dismiss promotes those owners atomically, and an explicit collapse revokes the temporary reveal; search only reveals a genuinely hidden match (a fail-open or already-visible row mints no owner). Disclosure transitions still reuse the existing semantic viewport transactions (no second viewport model).
- **Conversation display now has one canonical Full/Focus/Compact preset state.** `/display` is the primary control and `/focus` remains compatible.
- **The Compact display preset is now available.** `/display compact`, the `display-preset` setting, and a persisted `displayPreset: compact` all activate Compact for real: the conversation and Assistant intermediate output stay visible in chronology, contiguous reasoning/tool process folds into `Activity` spans with Header + Think + Action previews (click or `Ctrl+O` to expand the raw process rows, with `Ctrl+O` as the bulk owner), injected `notice` / `relay` / `recall` context becomes standalone presentation (producer summary, Agent message, Session recall), and adjacent ambient injections (instructions/catalog/snapshot) collapse into an expandable Context cluster. Compact remains opt-in; the default is unchanged.
- **The Context cluster header now shows both the disclosure state and the Context identity.** The collapse/expand marker (`▸`/`▾`) is followed by the Context identity icon: `▸ 📎 Context · N injections` under emoji, `▸ ⋅ Context · N injections` under symbols, and `▸ Context · N injections` under minimal (the decorative icon disappears with no dangling space). The `Activity` header follows the marker-only rule instead (no Context-style identity icon).
- **Collapsed Focus absorbs mid-turn process notices into the Thought.** A `notice` that arrives while the Agent is already working (a background job finishing, a subagent settling) no longer occupies its own row: it is folded into the collapsed Thought and fully restored in raw chronology when Focus is expanded. A notice in the turn's opening foundation stays visible (it explains why the Agent resumed) and a mid-turn `relay` stays independently visible. A hidden mid-turn notice remains reachable through full-text search, which reveals it temporarily and restores the collapsed view on dismiss without creating new manual expansion state.
- **Rebuilding the presentation when search opens no longer scales quadratically with history size.** In a large session, the search-reveal re-projection now resolves the reveal owner once per projection epoch, with a benefit that grows with the history length.
- **Settled `ask_user_question` and `exit_plan_mode` (Plan review) cards are now surfaced as human-interaction evidence instead of being folded into Process.** Both are identified by tool identity only — the authoritative set is exactly these two, no new semantic class, and the set is never widened because a card looks rich or once required an approval: under Compact they become `Work` boundaries and render standalone (never counted toward the span tool count or the Tool preview); collapsed Focus hoists them out of the Thought like a user/steer or surfaced-context row (raw relative order, never across the committed-answer/steer ordering fence); expanded Focus restores their exact raw position; Full is unchanged. Their own expand/collapse is independent of the Focus root (collapsing the root does not reset them) and reuses the existing tool-card interaction (fullscreen click; the regular surface fails open per the existing capability). A still-running question or plan review is untouched — its panel keeps sole ownership and no duplicate settled-style card appears — and partially answered, skipped, cancelled or errored question cards stay independently readable. Every other tool (todo/goal/subagent/workflow/schedule/cordis/bash/edit/…) stays ordinary Process.
- **Question / Approval keep response ownership while read-only context inspection remains available.** While a response modal is open, fold, Thinking disclosure, fullscreen jump-latest, Todo presentation, and proven fullscreen presentation hits remain usable through direct or leader-bound inspection triggers; fixed Question / Approval response keys take precedence over conflicting global inspection remaps, while submit, session changes, and lifecycle actions remain protected.
- **Full-text search in long sessions is much faster.** Typing and stepping
  with `Enter`/`Shift+Enter` now rebuild the transcript tree at most ONCE per
  operation and no longer re-measure or re-render the entire window for every
  character; a same-window jump is near-instant and a cross-window jump performs
  exactly one necessary re-projection.
- **Rendered search matches are reused per live card.** When a card's rendered
  lines are unchanged, repeated navigation reuses its complete match results;
  changing the query rescans only the cached corpus, and changed card content
  rebuilds that corpus automatically without changing semantic `N/M` identity.
- **Anchor-only results navigate near usable rendered hits when possible.** In
  fullscreen, source-local or card-level rendered candidates are brought into
  view; a range that is already fully visible is left alone instead of being
  snapped back to a fixed position. Approximate navigation never upgrades a
  result to strong highlight and falls back to the honest source anchor when no
  rendered candidate exists.
- **The current search result is more prominent and follows the theme.** A
  provable current occurrence uses an explicit themed foreground/background
  block instead of relying on the terminal's inverse attribute; a
  source-anchored-only hit instead washes a weaker background over its owning
  card/source row, while every other hit stays weakly underlined — prominence
  never disguises an occurrence as "proven".
- **The transcript stays browsable and interactive while the search box is
  open.** In fullscreen you can keep scrolling with the wheel / `PageUp` /
  `PageDown`, drag the scrollbar, select and copy text, and expand/collapse
  cards with the mouse while the search box keeps keyboard focus
  (`Home`/`End`, `Ctrl+U`/`Ctrl+D` and typing still belong to the box); the
  editor, submit and other modals stay blocked by the search box.

- **Quick Tasks is now navigation-only.** The Footer `↓` Quick Tasks view
  responds only to the arrows, `Tab`, `Enter`, and `Esc`; every other key is a
  no-op (`S`/`/`/`T` no longer arm a stop, enter search, or switch views), `N` /
  `Shift+N` and Quick's `T` shortcut into the full view became the bottom "Open
  Task Center" row plus `Enter`, and the full Task Center gains `Shift+Tab`
  reverse type cycling.
- **Interrupted parked steering is presented accurately with its recovery path.**
  After the active turn is interrupted, a steering row still parked in the inbox
  reads `waiting for next turn…` and is consumed by the official next-wake
  semantics on the next ordinary prompt; an empty Ctrl+S then explains the
  recovery instead of silently no-opping.
- **The Focus header shows the real run state.** An open turn reads `Working`,
  `Waiting for approval · 12s`, or `Waiting for input · 12s`, and settles on
  `Turn complete`; time spent waiting on the user no longer counts toward the run
  duration.
- **The Focus compact Tool row uses the tool identity plus the official
  description.** A foreground Bash call shows `Bash · <description>` and a
  background card shows `<tool name> · <content description>`; an unknown custom
  tool keeps its raw name, and the full command stays in the expanded tool card.
- **A short fullscreen opens the Todo panel with 3 rows.** On terminals with at
  most 16 rows the compact Todo panel shows 3 items (5 otherwise), re-derived
  from the current height on resize.
- **Fullscreen drag selection and `/copy` share one clipboard policy.** Both
  attempt the terminal OSC 52 leg and the native helper leg independently, and a
  helper success no longer suppresses OSC 52; this fixes remote setups (e.g.
  ORCA/xterm.js) where a selection was copied to the remote host's clipboard.
- **File edit/write diff cards follow the official bounded contextual diff.**
  Shared context lines are no longer misreported as additions or deletions and
  sparse edits in large files stay exact; only a fragment past the official
  bounded edit search (256 edits) degrades to a coarse replacement, with the
  folded `+N/-M` totals derived from the same source as the expanded body.
- **A Task Center Job detail returns one level, and capturing-overlay focus
  restoration is unified.** Opening a Job **status detail** from Quick Tasks or
  the full Task Center returns with `Esc` to the same Task Center instance
  (selected row, scroll, filter, search, and disclosure preserved) before a
  second `Esc` returns to the editor; a subagent job that resolves to a child
  session still opens that transcript directly. After a close, a restored
  **capturing** overlay regains keyboard focus and the focused seat, a
  nonCapturing notice does not take focus or suppress its siblings, and a
  Question / Save Location settle or a fullscreen swap is an internal restore
  that keeps the current logical hierarchy, visibility and focus intent, and
  front order.
- **`/fork` and `/rewind` now use the official DSH Host fork semantics.** The
  Host owns the completed-turn cut, child identity, lineage, workspace, and
  model/preset composition; Direct and Remote follow the same semantics. A
  running `/fork` fixes its cut at fork admission instead of waiting for the old
  turn to finish, and if navigation is superseded, the published child remains
  available from the session list. The official Host fork cannot represent an
  empty-prefix child, so rewind is no longer offered for the first user turn.
- **Workspace membership is now shared with the Web surface.** The TUI profile
  mounts the official workspace service, and `/fork` of a session that belongs to
  a workspace puts the child in that same workspace, where Web lists it.

### Fixed

- **The collapsed Think preview no longer freezes on the first line.** In both the running and settled states the Think slot reads the latest logical line of the bounded reasoning tail: while streaming the window follows the right edge (the latest token stays visible), and when settled it head-truncates the latest line (previously a multiline reasoning body always rendered its first line, so the UI looked stuck while reasoning continued). Focus and Compact share one preview implementation via the new compact-process-preview authority module.
- **Restoring an old session no longer crashes when an injected-context source is missing or malformed.** A log row whose context source is empty or not an object degrades safely to a standalone generic Context row; unknown or future context forms are never mistaken for ambient injections and never fabricate a summary or sender.
- **Ctrl+F full-text search now works per occurrence, not per card.** The `N/M`
  counter and `↑`/`↓` step through every occurrence inside one card. Every
  visible match is marked weakly; the current occurrence uses the strongest
  style ONLY when its semantic occurrence can be proven to map to a rendered
  occurrence, otherwise it is anchored to the owning source region without a
  strong highlight (never a wrong one). Fullscreen follows the same rule
  instead of jumping to the window bottom.
- **Closing search keeps the current position and representable disclosure.** Closing with
  `Esc` or the search toggle no longer returns to the window that was visible before
  search; a card, Thought, PTC path, or Workflow Run/Phase temporarily opened to show
  the current result remains open when it has an existing user disclosure owner.
  Search highlights, search-only rows, reveals without a durable owner, and content the
  user explicitly collapsed during search are still cleared. `Ctrl+End` still returns
  explicitly to the latest content.
- **A session switch no longer leaves the previous search's current hit
  behind.** A new session never inherits the old session's search highlight or
  temporary reveal.

- **A failed TUI startup is no longer silently treated as an optional plugin
  failure.** When startup commits but the `tui-app` row never mounted, the bundle
  prints an actionable error and **exits nonzero**, never a warning-plus-success
  with a lingering process.
- **Preset-selection visibility follows the deployment policy.** With
  `modeSelectionEnabled` set to `false`, `/preset` no longer appears in the slash
  candidates or `/help` while typing it still fails closed under the official
  policy; an unavailable roster keeps the current presentation.
- **Fullscreen historical scroll position is no longer pulled back to the tail.**
  When the queue pane, other chrome, or a terminal resize changes the viewport
  height, a view that had scrolled away from the live tail keeps its position;
  only an explicit scroll to the end resumes following.

### Compatibility

- **PTC/workflow runtime aligned with the official composition.** The `ptc`
  preset receives its PTC runtime from the official `ptc-runtime` row, the TUI no
  longer inserts the retired `code-runtime-worker-thread` row, and the host-plane
  workflow row is aligned to the official `workflow-ptc`. This release's DSH peer
  floor is `>=0.1.7-rc.1`; a runtime below it gets its paired TUI line and the
  exact npm upgrade target from the startup notice.

> **Known limitation:** The production default backend remains Direct; remote attach is not supported.

## [0.4.7-alpha.2] - 2026-09-18

### Installation and version pairing

This release moves the `next` npm line's DSH compatibility target to
`0.1.6-alpha.2` (peer floor `>=0.1.6-alpha.2`). Its native install scripts must
be explicitly allowed:

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,@google/genai,protobufjs,fs-ext @deepseek-ai/dsh@0.1.6-alpha.2
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.4.7-alpha.2
dsh --profile pi-tui
```

To keep an older DSH runtime, install the TUI line paired with it:
`@deepseek-ai/dsh@0.1.6-alpha.1` uses `@xmoon76/dsh-pi-tui@0.4.7-alpha.1`, and
`@deepseek-ai/dsh@0.1.5-rc.2` uses `@xmoon76/dsh-pi-tui@0.4.6`.

### Changed

- **The DSH compatibility target moves to `0.1.6-alpha.2`.** Client Session lifetime now uses the official explicit reference ownership (`retain` / `release`), so the runtime peer floor rises to `>=0.1.6-alpha.2`. A Harness still on `0.1.6-alpha.1` gets an actionable startup upgrade notice (and may keep using the published `0.4.7-alpha.1` TUI line).
- **Pending input now reads the official durable inbox projection.** Queued/steering rows no longer depend on a transient in-session queue snapshot and recover after a reconnect or restart; a writer held by another DSH instance or context now surfaces actionable quit-and-retry guidance instead of an internal diagnostic.
- **`/fork` and `/rewind` now use the official DSH Host fork semantics.** The Host owns the completed-turn cut, child identity, lineage, workspace, and model/preset composition; Direct and Remote follow the same semantics.
- **A running `/fork` fixes its cut at fork admission.** It no longer waits for the old turn to finish; if navigation is superseded, the published child remains available from the session list.
- **Workspace membership is now shared with the Web surface.** The TUI profile mounts the official workspace service, and `/fork` of a session that belongs to a workspace puts the child in that same workspace, where Web lists it.
- **Rewind is no longer offered for the first user turn.** The official Host fork cannot represent an empty-prefix child.
- **Long user messages now collapse in both directions.** In fullscreen, an expanded prompt gains a tail `▴ Collapse · …` control that collapses it with a plain click (no longer `Ctrl+O` alone); long input in the `steering…` lane folds by the same visual-row rule with its status line always visible. Disclosure keeps the viewport — follow-latest keeps following and historical browsing stays on the same semantic row. The tail control is fullscreen-only, is never copied into the clipboard, and regular keeps `Ctrl+O` as its collapse owner without injecting terminal-native-selectable chrome into the scrollback.

## [0.4.7-alpha.1] - 2026-09-17

### Installation and version pairing

This release moves the `next` npm line's DSH compatibility target to
`0.1.6-alpha.1` (peer floor `>=0.1.6-alpha.1`). Its native install scripts must
be explicitly allowed:

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,@google/genai,protobufjs,fs-ext @deepseek-ai/dsh@0.1.6-alpha.1
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.4.7-alpha.1
dsh --profile pi-tui
```

To stay on the older DSH `0.1.5-rc.1`/`0.1.5-rc.2`, keep the stable
`@xmoon76/dsh-pi-tui@0.4.6`; for the older DSH `0.1.1-rc.1`/`rc.2` use
`@xmoon76/dsh-pi-tui@0.3`.

### Added

- **Long user messages collapse by default.** A text-only prompt longer than 10
  terminal visual rows renders its first 4 rows, one
  `── N rows compacted · … to expand ──` marker, and its last 3 rows, so a
  trailing instruction stays visible; `Ctrl+O` expands and collapses the long
  prompts within the most recent 3 USER turns, and fullscreen can expand a single
  message by clicking that marker row or a search hit. The decision uses the
  wrapped visual rows at the current width (CJK and emoji count their real cells)
  and is recomputed after a resize. Known limitation: a search jump expands the
  matched message but does not scroll onto the exact matched row.
- **A fullscreen `↓ Latest` hint.** Once the fullscreen transcript leaves the live
  tail (manual scroll-up or a browsed history window), the bottom shows a
  clickable `↓ Latest · <key>`; it takes the same path as `Ctrl+End` straight back
  to the GLOBAL latest and disappears again at the tail.
- **`/model` is now an immediate, searchable palette.** The panel opens at once
  with `Loading models…` and fills in place when the directory read settles;
  provider is a group only, one search covers provider/model names and ids, and
  `Enter` on a reasoning model focuses the inline effort on the same row
  (`←`/`→` pick, `Enter` commits, `Esc` returns). DSH session and global-default
  model semantics are unchanged.
- **`/settings` "Subagent allowed models" uses the same searchable grouped
  list.** `Enter` toggles an allowed route directly; the official whole-section
  write, last-route guard, serialized writes, and failure rollback are unchanged.
- **The Job detail overlay has its own bottom action hint.** A running job shows
  `S stop · Esc back`; once the job settles the Stop hint disappears and its key
  becomes a no-op, while `Esc back` stays visible under a long body, a short
  terminal, or a narrow width.
- **Accepted but not yet landed input stays visible.** A submitted steering or
  queued prompt shows a client-local echo in the queue pane or the conversation
  tail until its authoritative transcript lands; the echo is correlated with the
  authoritative message by request id, never by text.

### Improved

- **Quick Tasks is now navigation-only.** The Footer `↓` Quick Tasks view
  responds only to the arrows, `Tab`, `Enter`, and `Esc`; every other key is a
  no-op (`S`/`/`/`T` no longer arm a stop, enter search, or switch views), `N` /
  `Shift+N` and Quick's `T` shortcut into the full view became the bottom "Open
  Task Center" row plus `Enter`, and the full Task Center gains `Shift+Tab`
  reverse type cycling.
- **Interrupted parked steering is presented accurately with its recovery path.**
  After the active turn is interrupted, a steering row still parked in the inbox
  reads `waiting for next turn…` and is consumed by the official next-wake
  semantics on the next ordinary prompt; an empty Ctrl+S then explains the
  recovery instead of silently no-opping.
- **The Focus header shows the real run state.** An open turn reads `Working`,
  `Waiting for approval · 12s`, or `Waiting for input · 12s`, and settles on
  `Turn complete`; time spent waiting on the user no longer counts toward the run
  duration.
- **The Focus compact Tool row uses the tool identity plus the official
  description.** A foreground Bash call shows `Bash · <description>` and a
  background card shows `<tool name> · <content description>`; an unknown custom
  tool keeps its raw name, and the full command stays in the expanded tool card.
- **The collapsed Thinking preview follows the reasoning tail.** While reasoning
  streams, the one-line compact preview always shows the newest token, clipping
  overflow from the left, driven only by real reasoning deltas; a settled row
  still reads from the start of its line.
- **A short fullscreen opens the Todo panel with 3 rows.** On terminals with at
  most 16 rows the compact Todo panel shows 3 items (5 otherwise), re-derived
  from the current height on resize.
- **Fullscreen drag selection and `/copy` share one clipboard policy.** Both
  attempt the terminal OSC 52 leg and the native helper leg independently, and a
  helper success no longer suppresses OSC 52; this fixes remote setups (e.g.
  ORCA/xterm.js) where a selection was copied to the remote host's clipboard.
- **File edit/write diff cards follow DSH 0.1.6's bounded contextual diff.**
  Shared context lines are no longer misreported as additions or deletions and
  sparse edits in large files stay exact; only a fragment past the official
  bounded edit search (256 edits) degrades to a coarse replacement, with the
  folded `+N/-M` totals derived from the same source as the expanded body.
- **A Task Center Job detail returns one level, and capturing-overlay focus
  restoration is unified.** Opening a Job **status detail** from Quick Tasks or
  the full Task Center returns with `Esc` to the same Task Center instance
  (selected row, scroll, filter, search, and disclosure preserved) before a
  second `Esc` returns to the editor; a subagent job that resolves to a child
  session still opens that transcript directly. After a close, a restored
  **capturing** overlay regains keyboard focus and the focused seat, a
  nonCapturing notice does not take focus or suppress its siblings, and a
  Question / Save Location settle or a fullscreen swap is an internal restore
  that keeps the current logical hierarchy, visibility and focus intent, and
  front order.

### Fixed

- **A failed TUI startup is no longer silently treated as an optional plugin
  failure.** When startup commits but the `tui-app` row never mounted, the bundle
  prints an actionable error and **exits nonzero**, never a warning-plus-success
  with a lingering process.
- **Preset-selection visibility follows the deployment policy.** With
  `modeSelectionEnabled` set to `false`, `/preset` no longer appears in the slash
  candidates or `/help` while typing it still fails closed under the official
  policy; an unavailable roster keeps the current presentation.
- **Fullscreen historical scroll position is no longer pulled back to the tail.**
  When the queue pane, other chrome, or a terminal resize changes the viewport
  height, a view that had scrolled away from the live tail keeps its position;
  only an explicit scroll to the end resumes following.

### Compatibility

- **PTC/workflow runtime aligned with the official 0.1.6 composition.** The `ptc`
  preset receives its PTC runtime from the official `ptc-runtime` row, the TUI no
  longer inserts the retired `code-runtime-worker-thread` row, and the host-plane
  workflow row is aligned to the official `workflow-ptc`.

> **Known limitation:** The production default backend remains Direct; remote attach is not supported.

## [0.4.6] - 2026-09-13

### Installation and version pairing

This stable release keeps the same DSH compatibility range as 0.4.5: the minimum
is `0.1.5-rc.1`, and `0.1.5-rc.2` is also compatible. We recommend rc.2; its
native install scripts must be explicitly allowed:

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,@google/genai,protobufjs,fs-ext @deepseek-ai/dsh@0.1.5-rc.2
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.4.6
dsh --profile pi-tui
```

Do not pair this release with the historical DSH `0.1.3-alpha.2` line. Users who
must keep an older DSH should install the matching historical TUI: use
`@xmoon76/dsh-pi-tui@0.4.1` for DSH `0.1.2-rc.1`,
`@xmoon76/dsh-pi-tui@0.4.3-alpha.2` for DSH `0.1.3-alpha.2`, and
`@xmoon76/dsh-pi-tui@0.3` for the older DSH `0.1.1-rc.1`/`rc.2` line.

### Added

- **Explicit delivered-file presentation.** `present` tool cards now show a human-readable file list, while the final assistant answer summarizes the delivered paths and descriptions in a compact turn tail.

### Fixed

- **Focus live presentation stability.** Streaming Markdown in expanded Focus no longer jitters when content height grows or shrinks; historical updates, preparing-tool transitions, completion, and Focus/fullscreen changes release stale height baselines correctly while preserving explicit user scroll intent.

> **Known limitation:** The production default backend remains Direct; remote attach is not supported.

## [0.4.5] - 2026-09-11

### Installation and version pairing

This stable release has a minimum DSH version of `0.1.5-rc.1` and is also
compatible with `0.1.5-rc.2`. We recommend rc.2; its native install scripts
must be explicitly allowed:

```sh
npm install -g --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,@google/genai,protobufjs,fs-ext @deepseek-ai/dsh@0.1.5-rc.2
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.4.5
dsh --profile pi-tui
```

Do not pair this release with the historical DSH `0.1.3-alpha.2` line. Users
who must keep an older DSH should install the matching historical TUI: use
`@xmoon76/dsh-pi-tui@0.4.1` for DSH `0.1.2-rc.1`,
`@xmoon76/dsh-pi-tui@0.4.3-alpha.2` for DSH `0.1.3-alpha.2`, and
`@xmoon76/dsh-pi-tui@0.3` for the older DSH `0.1.1-rc.1`/`rc.2` line.

### Added

- **PTC / `run_code` nested tool tree.** Sub-calls inside a `run_code` program now
  render as a recursive tree under the root Code card instead of scattered top-level
  tool rows; Focus, `/search`, and Markdown export preserve the nesting and show a
  compact active-child hint.
- **Session presentation aligns with DSH Session semantics across V2/V3 persistence generations.**
  Live answers, tool results, Thinking, and cold-resumed sessions now render consistently;
  Focus, Transcript, and Stats no longer duplicate transient stream content.
- **`/search` converges into the Session Browser.** `/sessions`, `/resume`, and
  `/search` share one global view for session metadata and content; older sessions
  are searchable, and metadata filtering remains available when content search fails.
- **Unified attachment intake.** `@` mentions, `/image` arguments, and pasted content
  now share one pipeline, keeping image, file, placeholder, and draft submission
  behavior consistent.
- **Inline `/skill` references complete in drafts.** `/name` tokens can complete from
  the detached skill catalog; acceptance inserts only the reference, and the final
  ordinary prompt lets the Host inject the recognized skill.
- **Scalable Workflow UI.** Run/Phase cards show members for small runs and aggregate
  summaries, abnormal previews, and a filterable Task Viewer for large runs; completed,
  cancelled, and interrupted states are presented distinctly.
- **Workflow lifecycle/model parity with DSH alpha.2.** Workflow preserves complete run
  and member statuses, with cold replay, live records, search, and `/transcript` using
  the same result model.
- **`/export` saves the full Session archive.** The command now produces the
  official full Session-tree archive (descendants + attachments) and asks
  for a Client-local save directory after the command succeeds; the file
  name is fixed to the full Session id. The old single-log JSONL export is
  gone.
- **New `/transcript` command.** Saves a readable Markdown transcript of the
  current Session to a Client-local directory, with the same
  no-argument/save-location UX as `/export`.
- **Welcome card visual refresh.** The session-head card now shows an original round-backed whale ASCII mascot (five variants, one picked per process) with three responsive layouts: side-by-side (whale left, facts right) at 72+ columns, stacked (whale centered above the facts) at 24–71 columns, and a compact text layout (🐋 title) below 24 columns. The whale keeps a fixed cyan → blue brand gradient that does not follow theme switches; facts still render in full (long values wrap, never truncate); the idle invitation, the `setWelcomeCard()` contract, and fullscreen scroll/anchor/click mapping are unchanged.

### Changed

- **Updated builtin default Footer layout.** The default statusline (no custom Footer) now uses two rows: row 1 keeps permission, model, tasks, cwd, branch and extension items on the left, with plan state and Focus Mode on the right; row 2 composes token usage, cache hit, TTFB, throughput and the turn/step counters on the left (the semantic decomposition of the stats line), with the full context pressure (`used/window (percent)`) on the right. Users with a saved custom `footerLayout` are unaffected.

### Improved

- **Streaming tool preparation UX.** Preparing cards migrate more reliably
  around block completion: delayed names keep a bounded prefix, empty call
  ids migrate to the authoritative block-end id, and parallel previews keep
  independent bytes and summaries.
- **Content-block presentation.** Open opaque assistant blocks render
  immediately (no longer waiting for the stream to end), pending finals are
  fenced, stale confirmed assistant previews refresh, and the continuable
  subagent viewer keeps its viewing history.
- **Commands are decided by the whole LINE, not by the command name.** The DSH decision table
  (`CommandDescriptor.input`) distinguishes a `leadingInput` command (e.g. `/goal`), whose arguments are part of the
  invocation, from an execute-kind one (e.g. `/compact`), where only the BARE token is an invocation. Previously any
  name present in the command catalog sent the whole line to the command plane — `/compact anything` executed the
  command, ignored the busy queue/steer policy while running, and was even refused by the command attachment rule when
  it carried an image. Such a line now behaves exactly like an ordinary prompt: it follows the busy policy
  (queue/steer, and Ctrl+Enter takes the opposite), and its image is delivered to the model as a multimodal prompt.
  Real invocations — `/compact`, `/goal <objective>`, `/plan <message>` — still execute through the command plane, and
  the attachment rule only applies to a line a command actually claims.
- **`!`/`!!` shell lines refuse attachments instead of passing the placeholder to the shell.** The local shell never
  admitted or consumed drafts, so `!echo [image #1]` used to run with the placeholder as ordinary shell arguments and
  leave the image staged. The line is now refused like any other local command, and the draft comes back with its
  attachment intact.
- **Command attachments follow the command's own declaration.** A command may be invoked with attachments
  only when its descriptor declares `input.attachments`; anything else refuses the line up front
  (`/<name> does not accept attachments; remove them first`) instead of handing the host a placeholder with
  no payload. A declaring command receives the submitted images as encoded attachments on the host command
  call, and a command submission consumes them only after handler success — a failed command restores the
  draft WITH its attachments. File attachments are refused for commands (the host expects an upload receipt
  this client cannot produce yet). Skill invocations are unaffected: an explicit `/skill <name> [image #1]`
  and a skill wrapper stay agent-facing, so their images ride the delivered prompt instead of the command
  wire. The policy follows the FINAL authority: an unknown `/name [image #1]` line whose command only appears
  with the session (a session-scoped host command) is checked again after the session resolves — an undeclared
  command refuses it instead of running with an empty payload and consuming the draft.
- **An attachment-bearing `/name args` line is no longer treated as a client command.** A client command
  contribution claims the BARE `/name` token only, so a line such as `/deploy [image #1]` (an attachment
  always brings input with it) was never a contribution invocation: it is an ordinary multimodal submission
  that reaches the model — the plugin handler does not run and no "local command" attachment refusal is
  raised.
- **A plugin reload during a deferred start never runs the next generation.** If the contribution is
  unloaded/replaced while the first submission resolves its session (even under the same owner and id),
  the submitted command does **not** run the new handler and is **never** downgraded to a model prompt:
  the submission is aborted with `/<name> is no longer available` and the draft is restored for a retry.
- **Ctrl+Enter now follows the web submission semantics.** While the agent is running, Ctrl+Enter takes
  the **opposite** of the busy-Enter behavior: it steers under the default `busyEnter=queue` and queues
  under `busyEnter=steer` (an idle agent always queues). The old `app.input.queue` action is kept as a
  deprecated, key-less action, so a stored remap still means "queue" instead of being silently turned
  into the opposite behavior; the new `app.input.submitAccelerated` owns Ctrl+Enter.
- **Throughput statistics use observable decode throughput.** Footer tok/s now uses counted output
  tokens over the observable decode window; burst samples are not mixed with full LLM wall time or
  counts from other response stages.
- **Focus steer chronology is more reliable.** Early, late, and same-timestamp steer/answer events use
  the provable boundary; answers crossed by a steer are not lost or shown twice.

### Fixed

- **A stale command handle can no longer remove a newer registration.** A dispose handle names ONE registration:
  a repeated or late `dispose()` (a fiber cleanup arriving after an HMR reload re-registered the same id) no longer
  removes the newer contribution or drops its health record.
- **Text-input keyboard ownership is corrected.** Free-text editing no
  longer loses its line-editing keys to the parent: in Question's “Type
  something.” edit, `←/→` are the text cursor (previously they could commit
  and move on, or page back), and `Home/End/Ctrl+A/E/B/F/Delete` etc. all
  reach the shared Input. Optionless questions now use an explicit two-layer
  state: in the EDIT layer `←/→` move the text cursor, `↵` commits, and
  `Esc/Ctrl+C` only leave the edit for the NAVIGATION layer, where `↵`
  re-enters the edit, `←/→` page between questions (or skip), and
  `Esc/Ctrl+C` cancel the whole flow (previously Esc either stranded such a
  question in a half-dead, uneditable state or cancelled the whole flow
  outright). The Question edit-mode and Task Center search-mode footers only
  advertise what the current mode actually does (no more `↑↓ select` /
  `A active/all` list actions while typing). Transcript search now closes on
  Esc or Ctrl+C (the `app.transcript.search.close` defaults were extended —
  previously the overlay's Input swallowed Ctrl+C), and shows a
  `↵ next · ⇧↵ prev · esc/ctrl+c close` hint under the input. The
  `/keybindings` search box is rendered by the shared Input: full
  cursor/Home/End/Delete/word-move editing works, and the hint flips between
  `Esc: clear` (non-empty query) and `Esc: close`.
- **Direct sessions are now fully retired on exit.** Exiting the TUI now retires
  the main Agent, its continuable subagents and Agent-scoped background jobs in
  a fixed order: cancel the main Agent and await quiescence → drain continuable
  descendants → final persistence flush → release the AgentHandle. Previously
  the process could linger for ~5 minutes after exit while a continuable
  subagent stayed alive; exit now completes within seconds, and the diagnostics
  distinguish surface close, Host retirement and launcher exit. Session
  switches (/new, /fork, rewind, /sessions) also retire the old owner's
  continuable descendants after the commit.
- **Presentation details.** Diff presentation aligns with official DSH semantics
  (folded multi-hunk diffs stay bounded; edit headers and result parity are
  preserved); `@` file completion keeps full paths and fixes marquee routing
  and host cleanup; model selection survives fork and rewind; steers after a
  Focus thought are kept for non-user turns and opening steers are distinguished
  from mid-turn input; assistant tool-result presentation survives the
  presentation pipeline.
- **Session open/switch robustness.** Opening or switching sessions (/new,
  /resume, fork, rewind, /sessions) no longer drops state: the previous session
  stays visible and usable until the new one is ready, a failed initial bootstrap
  no longer strands the surface (retry still opens), the old Agent keeps write
  authority until the new session takes over, and late-arriving assistant stream
  fragments are reassembled per official semantics without half-built or
  orphan blocks.

### Compatibility

- **Client command contributions are bare-token invocations only (breaking).** DSH `matchEnter`
  parity: a contribution is a slash-MENU entry, so it claims the BARE `/name` token only — `/name args`
  is not an invocation. It is an ordinary submission that reaches the model (busy policy and
  attachments included), and the plugin `handler` never runs for it. Previously `/deploy prod` ran the
  plugin handler. A plugin that needs arguments should open its own picker from the bare command, or
  expose the capability to the model as a tool.
- **The extension API version is now 2 (breaking).** `api().apiVersion` reports `2` because the
  plugin command contribution contract below is a breaking change to the STABLE surface (removed
  `execution`/`argumentProvider`, required `handler`); `1` stays the M0–M3 foundation, so a plugin
  can tell the two schemas apart. A plugin still declaring the removed v1 shape is rejected at
  registration instead of being silently reinterpreted.
- **Plugin command contributions now follow the DSH client command model (breaking).** The
  `execution: 'local' | 'submission'` ownership metadata is REMOVED: a contribution IS a client-owned
  command (a required `handler`, no host descriptor) that joins the `/` menu and executes locally, never
  steered. A name that collides with the current host catalog FAILS the candidate synthesis as a whole
  (no menu rows are installed, the collision is recorded on the contribution's health and surfaced once,
  naming every colliding contribution of that failed pass)
  while the host command keeps its claim — it can never be downgraded to a model prompt. A contribution
  used to advertise a prompt-style name should simply not be registered (an unclaimed `/name args` line
  is already a prompt; the host-side skill owns discovery). `sessionless: true` runs the command before a
  session exists; the default `false` resolves/creates the session first. A collision with the SESSION's
  host catalog fails the whole candidate pass at synthesis time (upstream `source-failed` parity: the
  source's command rows are withdrawn until a synthesis succeeds again) while the host claims stay
  refreshed — input authority is never lost — and the collision is recorded on the contribution's health
  and surfaced once per identity/failure generation (the notice names every collision of that pass); a
  collision with the TUI's own static command names
  is rejected at registration. The never-wired `argumentProvider` field is removed too (use
  `registerAutocomplete`).
- **Standalone composition callers retain `ModelSelectionRef` compatibility.** The
  root `composeAgent(ctx, ref)` form remains supported, and its setup installs
  the caller-owned selection without requiring an Agent; the Direct runner
  continues to use the explicit Agent-local installer form.

> **Known limitation:** The production default backend remains Direct; remote
> attach is not supported.

## [0.4.3-alpha.2] - 2026-09-08

### Installation and version pairing

For this prerelease line, install the matching DSH first and then add the TUI
bundle into a profile:

```sh
npm install -g @deepseek-ai/dsh@0.1.3-alpha.2
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.4.3-alpha.2
dsh --profile pi-tui
```

Users who must keep an older DSH should pin the matching TUI:
`0.1.1-rc.2` → `@xmoon76/dsh-pi-tui@0.3`; `0.1.2-alpha.2`/`alpha.3` →
`@xmoon76/dsh-pi-tui@0.4.0-alpha.1`; `0.1.2-alpha.4`/`alpha.5` →
`@xmoon76/dsh-pi-tui@0.4.0-alpha.2`; `0.1.2-rc.1` →
`@xmoon76/dsh-pi-tui@0.4.1`. The complete version matrix and update/remove
commands are in the README's “Install into a DSH profile” section.

### Added

- **PTC / `run_code` nested tool tree.** Sub-calls dispatched inside a
  `run_code` program now render as a recursive sub-call tree under the root
  Code card: a full identity chain (`subCallId`/`parentCallId`/`rootCallId`)
  supports grandchild topology, and orphan start/settle facts are parked
  privately and connected when their parent appears — never promoted to
  top-level surface rows. The tree is aligned with Focus, display and search:
  in collapsed Focus, `run_code` stays the formal Tool slot with a compact
  active-child hint (e.g. `Bash running` / `Bash ×2 running` /
  `Bash +1 running`, with a width-degradation ladder); the `/search` corpus
  recursively includes sub-call descendants (matches locate the root Code
  card); markdown export keeps nested output.
- **Session presentation aligns with DSH v2 semantics.** The Direct adapter
  ingests official `agent/assistant-stream` live frames (completed-turn
  fences, revision-gap resynchronization); Transcript/Focus/Stats fold the
  transient plane; cold replay restores thinking from assistant/message
  blocks; the old durable assistant/chunk private path is gone.
- **`/search` converges into the Session Browser.** `/sessions`, `/resume`
  and `/search` now share one session browser: typing a query enters a global
  search view (local metadata matches ∪ content matches) that is never
  scoped by the workspace tabs, and hit snippets render on the matching
  session rows; when content search is unavailable or fails, local metadata
  filtering keeps working and the browser stays open.
- **Session content search aligns with official DSH semantics.** The Direct
  adapter now uses `sessionQuery.searchSessions()` (matching DSH master
  `ApiSessionList.search()`: visibility authorization, dedupe, cursor
  pagination, 20-result window), removing the old “newest 100 sessions +
  filterEvents” private rule — matches in old sessions are now found.
- **Unified attachment intake.** `@` mentions, `/image` arguments and pasted
  content share one attachment intake pipeline: a bounded signature probe
  separates images from generic files, generic files keep their metadata and
  stream at submit time, and placeholder/draft submission behavior is
  unified.
- **Inline `/skill` references complete in drafts.** A `/name` token at a
  whitespace boundary in a prompt-mode draft completes against the detached
  human skill catalog; accepting inserts the literal reference without
  submitting, and the final ordinary prompt lets the Host `dsh-tool-skill`
  pre-step inject every recognized skill.

### Improved

- **Streaming tool preparation UX.** Preparing cards migrate more reliably
  around block completion: delayed names keep a bounded prefix, empty call
  ids migrate to the authoritative block-end id, and parallel previews keep
  independent bytes and summaries.
- **Content-block presentation.** Open opaque assistant blocks render
  immediately (no longer waiting for the stream to end), pending finals are
  fenced, stale confirmed assistant previews refresh, and the continuable
  subagent viewer keeps its viewing history.

### Fixed

- **A stale command handle can no longer remove a newer registration.** A dispose handle names ONE registration:
  a repeated or late `dispose()` (a fiber cleanup arriving after an HMR reload re-registered the same id) no longer
  removes the newer contribution or drops its health record.
- **Text-input keyboard ownership is corrected.** Free-text editing no
  longer loses its line-editing keys to the parent: in Question's “Type
  something.” edit, `←/→` are the text cursor (previously they could
  commit and move on, or page back), and `Home/End/Ctrl+A/E/B/F/Delete`
  etc. all reach the shared Input. Optionless questions now use an
  explicit two-layer state: in the EDIT layer `←/→` move the text
  cursor, `↵` commits, and `Esc/Ctrl+C` only leave the edit for the
  NAVIGATION layer, where `↵` re-enters the edit, `←/→` page between
  questions (or skip), and `Esc/Ctrl+C` cancel the whole flow (previously
  Esc either stranded such a question in a half-dead, uneditable state
  or cancelled the whole flow outright). The Question edit-mode and Task
  Center search-mode footers only advertise what the current mode
  actually does (no more `↑↓ select` / `A active/all` list actions while
  typing). Transcript search now closes on Esc or Ctrl+C (the
  `app.transcript.search.close` defaults were extended — previously the
  overlay's Input swallowed Ctrl+C), and shows a
  `↵ next · ⇧↵ prev · esc/ctrl+c close` hint under the input. The
  `/keybindings` search box is rendered by the shared Input: full
  cursor/Home/End/Delete/word-move editing works, and the hint flips
  between `Esc: clear` (non-empty query) and `Esc: close`.
- **Direct sessions are now fully retired on exit.** Exiting the TUI now
  retires the main Agent, its continuable subagents and Agent-scoped
  background jobs in a fixed order: cancel the main Agent and await
  quiescence → drain continuable descendants → final persistence flush →
  release the AgentHandle. Previously the process could linger for ~5
  minutes after exit while a continuable subagent stayed alive; exit now
  completes within seconds, and the diagnostics distinguish surface close,
  Host retirement and launcher exit. Session switches (/new, /fork, rewind,
  /sessions) also retire the old owner's continuable descendants after the
  commit.
- **Presentation details.** Diff presentation aligns with official DSH
  semantics (folded multi-hunk diffs stay bounded; edit headers and result
  parity are preserved); `@` file completion keeps full paths and fixes
  marquee routing and host cleanup; model selection survives fork and
  rewind; steers after a Focus thought are kept for non-user turns and
  opening steers are distinguished from mid-turn input; assistant
  tool-result presentation survives the presentation pipeline.
- **Session open/switch robustness.** Opening or switching sessions (/new,
  /resume, fork, rewind, /sessions) no longer drops state: the previous
  session stays visible and usable until the new one is ready, a failed
  initial bootstrap no longer strands the surface (retry still opens), the
  old Agent keeps write authority until the new session takes over, and
  late-arriving assistant stream fragments are reassembled per official
  semantics without half-built or orphan blocks.

### Compatibility

- **The `next` line now requires DeepSeek Harness `0.1.3-alpha.2` or later.**
  The startup notice on an old runtime now gives the exact npm upgrade
  command (`npm install -g @deepseek-ai/dsh@0.1.3-alpha.2`) instead of
  referencing an unpublished master source baseline.
- **This release is validated against the exact npm `0.1.3-alpha.2` family.**
  The peer floor is `>=0.1.3-alpha.2`, dev/test dependencies and the frozen
  lockfile resolve to that exact family, and compatibility/preset/boundary
  smokes run against that family from the registry.

> **Known limitation:** The production default backend remains Direct; remote
> attach is not supported.

## [0.4.1] - 2026-09-04

### Installation and version pairing

For this stable release, install the matching DSH first and then add the TUI
bundle into a profile:

```sh
npm install -g @deepseek-ai/dsh@0.1.2-rc.1
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.4.1
dsh --profile pi-tui
```

Users who must keep DSH `0.1.1-rc.2` should use `@xmoon76/dsh-pi-tui@0.3`. The
complete version matrix and update/remove commands are in the README's “Install
into a DSH profile” section.

### Added

- **Streaming tool preparation cards.** Tool calls now show live cards during
  preparation; Focus also shows a compact summary of preparing tools and keeps a
  stable position when a tool name arrives late.

### Improved

- **Focus preparing projection.** Preparing-tool state keeps the correct order
  across the regular view, the expanded Focus view, and viewer changes; when a
  block ends it is migrated to the formal tool card or safely cleared.
- **Unified keyboard exit confirmation.** Built-in exit entries such as Ctrl+C
  and Ctrl+D require a same-key second press, so different keys cannot confirm
  one another. Ctrl+D remains editor-owned forward-delete for a non-empty draft,
  and custom exit-key mappings remain intact.

### Fixed

- Fixed preparing-tool identity migration across block completion and viewer
  changes, avoiding duplicate, misplaced, or incorrectly cleared cards from late
  events.
- Fixed exit-confirmation hints and editor/command-surface routing so narrow
  terminals retain the necessary prompt.

### Compatibility

- **Continue using DSH `0.1.2-rc.1`.** Version 0.4.1 retains the
  `>=0.1.2-rc.1` support range; users who must keep DSH `0.1.1-rc.2` should use
  `@xmoon76/dsh-pi-tui@0.3`.
- Version 0.4.1 retains the 0.4 line's Session and legacy-data compatibility.

> **Known limitation:** The production default backend remains Direct; remote
> attach is not supported.

## [0.4.0] - 2026-09-03

### Installation and version pairing

For this stable release, install the matching DSH first and then add the TUI
bundle into a profile:

```sh
npm install -g @deepseek-ai/dsh@0.1.2-rc.1
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.4.0
dsh --profile pi-tui
```

Users who must keep DSH `0.1.1-rc.2` should use `@xmoon76/dsh-pi-tui@0.3`;
users on the DSH `0.1.2-alpha.2`/`alpha.3` baseline should pin
`@xmoon76/dsh-pi-tui@0.4.0-alpha.1`, and users on the alpha.4/alpha.5 baseline
should pin `@xmoon76/dsh-pi-tui@0.4.0-alpha.2`. The complete matrix and
update/remove commands are in the README's “Install into a DSH profile” section.

### Added

- **Task Center.** `/tasks` is rebuilt as a three-layer task surface: footer
  badge → Quick Tasks (footer down, Active scope) → the full Task Center
  (`/tasks`, All scope). An explicit search mode treats printable keys as
  query text only — they can never fire destructive actions, and Esc exits
  search before closing the panel. `Stop` (`S` → `Y` confirmed) replaces the
  old bare-`i` interrupt and is re-validated at dispatch time against the
  session fence and the Agent registry. The footer badge shows separate
  running/total agent and job counts plus unacknowledged failure attention;
  opening either surface acknowledges only the failure rows actually visible.
- **Terminal completion notification.** When the main agent settles while the
  terminal is not focused, a system notification fires (OSC 9 / OSC 777 /
  bell, chosen by the terminal environment). It triggers only on a true
  settle — never on retries, compaction, queued continuations or subagent
  ends. `/settings` gains `Completion notification` mode (Unfocused / Always
  / Off) and method (Auto / OSC 9 / OSC 777 / Bell) rows.
- **`/settings` gains Subagent model selection.** The toggle and the
  "Subagent allowed models" route picker read and write the official
  `subagent-model-selection` settings section directly (default off;
  enabling requires at least one route; sampled at NEW session composition,
  never rewriting a running session).
- **Tool-card action payloads are first-class.** Compact tool cards show the
  action payload directly, expanded payloads keep their blank lines, and
  narrow/zero-width rows are handled explicitly.
- **Footer custom command items.** The `/footer` Add picker gains
  `+ Create Custom Command` — items with a refresh interval, timeout and
  semantic tone. Commands activate only from the USER-layer trusted source
  (project configuration can never supply or activate a command), and the
  render path never spawns.
- **`/model` selection is persisted per live Agent.** Each live Agent owns
  its own selection reference; the footer and `/model` follow the current
  Agent, with latest-wins fencing between the global default and
  session-local choices.
- **The Focus expanded view preserves user steer chronology.** The initial
  user stays before the Thought and later steers/users return to their
  actual chronological position; the compact Message becomes the third
  process slot (Think → Tool → Message) showing the newest up to three rows.
- **The fullscreen mouse-wheel step is configurable.** `/settings` gains a
  `Mouse wheel lines` row (1/2/3/5/8, default 1).
- **Todo panel interaction polish.** With five or fewer items the panel is a
  two-state summary ↔ list; rapid consecutive clicks coalesce into one
  gesture instead of flashing the panel away.
- **Long-session search is a stable indexed projection.** Fullscreen search
  uses stable item identities over a single corpus; a query iterates only
  the entries dirtied since the last run, and jumps anchor by the stable
  turn.
- **Status-line and `/status` context readings are unified and
  deduplicated.** Ordinary refreshes read the cache; `/status` forces one
  measurement into the cache, so the panel and footer can no longer
  disagree.

### Improved

- **`/sessions` and `/resume` are faster and cancellable.** The picker opens
  input-first (Enter while loading can never resume); each session gets one
  combined projection read (live rows read the in-memory snapshot, cold rows
  read the durable cache, and only genuine cache misses run a bounded
  observe); progressive enrichment is cancellable — closing, quitting or
  re-opening aborts the scan; `/resume <arg>` shares the same lifecycle.
- **Paste handling is more reliable.** A large paste followed by `Ctrl+G`
  no longer loses content in the external editor (`$EDITOR` sees the
  expanded text); outbound drafts (steer / submit / queue / subagent
  submission) expand paste markers uniformly instead of leaking literal
  markers onto the wire.
- **The editor submit binding is independent.** A dedicated
  `tui.editor.submit` binding (Editor-only) means question free-text and
  search boxes are no longer submitted by `submit: ctrl+x`-style configs.

### Fixed

- **Surfaces keep their state across terminal resizes.** The queue pane,
  todo panel, history-search overlay and approval dialog rebuild from raw
  state at the live geometry without losing component state, focus or
  overlay semantics.
- **The diff view no longer shows unprovable line numbers.** When the DSH
  FileDiff contract carries no hunk anchors, the gutter is hidden — absolute
  line numbers are never guessed.
- **The Focus expanded view keeps the initial user prompt before the
  Thought.** Injected system rows no longer push the first user message
  below the Thought.
- **The builtin todo summary returns after the panel closes.** With an
  extension host attached, closing the panel no longer leaves the dock's
  todo summary permanently empty.
- **Stability hardening.** The process slot is held until the final dispose
  and editor-mount/component disposal is hardened, reducing races on exit
  and HMR.
- Explicit cold resume shows startup progress before the TUI mounts
  (`Resuming session…` / `Preparing conversation…`) instead of a blank
  terminal that reads as a hang.
- Search overlay Next/Prev no longer skip newly arrived matches.
- A live tail append refreshes the whole read group, so search jumps never
  anchor a stale window.
- An instantly-exiting footer command child no longer crashes the TUI
  (EPIPE swallowed).

### Migration notes and compatibility

- **The 0.4 line moves to DeepSeek Harness 0.1.2.** The declared support
  range is `>=0.1.2-rc.1`; runtimes below rc.1 get a startup notice:
  alpha.4/alpha.5 fall back to `@xmoon76/dsh-pi-tui@0.4.0-alpha.2`,
  alpha.2/alpha.3 fall back to `@xmoon76/dsh-pi-tui@0.4.0-alpha.1`, and
  older runtimes fall back to 0.3.
- Development/test dependencies and the Source Mode pin move to
  `dsh-v0.1.2-rc.1`; the published peer floor stays `>=0.1.2-rc.1`.
- Agent preset identity is roster-aware; an omitted legacy `code` default
  falls back to `ptc` when the roster proves `code` is absent.
- Upstream alpha caveat: DSH 0.1.2-alpha.1 still has an upstream
  subagent-dispose caveat.

> **Known limitation:** the production default backend remains Direct; remote
> attach is not supported yet.

## [0.4.0-alpha.2] - 2026-09-03

### Installation and version pairing

For this prerelease, install the matching DSH first and then add the TUI bundle
into a profile:

```sh
npm install -g @deepseek-ai/dsh@0.1.2-alpha.5
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.4.0-alpha.2
dsh --profile pi-tui
```

Users who must keep DSH `0.1.1-rc.2` should use `@xmoon76/dsh-pi-tui@0.3`;
users on the DSH `0.1.2-alpha.2`/`alpha.3` baseline should pin
`@xmoon76/dsh-pi-tui@0.4.0-alpha.1`. The complete matrix and update/remove
commands are in the README's “Install into a DSH profile” section.

### Added

- **Task Center.** `/tasks` is rebuilt as a three-layer task surface: footer
  badge → Quick Tasks (footer down, Active scope) → the full Task Center
  (`/tasks`, All scope). An explicit search mode treats printable keys as
  query text only — they can never fire destructive actions, and Esc exits
  search before closing the panel. `Stop` (`S` → `Y` confirmed) replaces the
  old bare-`i` interrupt and is re-validated at dispatch time against the
  session fence and the Agent registry. The footer badge shows separate
  running/total agent and job counts plus unacknowledged failure attention;
  opening either surface acknowledges only the failure rows actually visible.
- **Terminal completion notification.** When the main agent settles while the
  terminal is not focused, a system notification fires (OSC 9 / OSC 777 /
  bell, chosen by the terminal environment). It triggers only on a true
  settle — never on retries, compaction, queued continuations or subagent
  ends. `/settings` gains `Completion notification` mode (Unfocused / Always
  / Off) and method (Auto / OSC 9 / OSC 777 / Bell) rows.
- **`/settings` gains Subagent model selection.** The toggle and the
  "Subagent allowed models" route picker read and write the official
  `subagent-model-selection` settings section directly (default off;
  enabling requires at least one route; sampled at NEW session composition,
  never rewriting a running session).
- **Tool-card action payloads are first-class.** Compact tool cards show the
  action payload directly, expanded payloads keep their blank lines, and
  narrow/zero-width rows are handled explicitly.

### Improved

- **`/sessions` and `/resume` are faster and cancellable.** The picker opens
  input-first (Enter while loading can never resume); each session gets one
  combined projection read (live rows read the in-memory snapshot, cold rows
  read the durable cache, and only genuine cache misses run a bounded
  observe); progressive enrichment is cancellable — closing, quitting or
  re-opening aborts the scan; `/resume <arg>` shares the same lifecycle.
- **Paste handling is more reliable.** A large paste followed by `Ctrl+G`
  no longer loses content in the external editor (`$EDITOR` sees the
  expanded text); outbound drafts (steer / submit / queue / subagent
  submission) expand paste markers uniformly instead of leaking literal
  markers onto the wire.
- **The editor submit binding is independent.** A dedicated
  `tui.editor.submit` binding (Editor-only) means question free-text and
  search boxes are no longer submitted by `submit: ctrl+x`-style configs.

### Fixed

- **Surfaces keep their state across terminal resizes.** The queue pane,
  todo panel, history-search overlay and approval dialog rebuild from raw
  state at the live geometry without losing component state, focus or
  overlay semantics.
- **The diff view no longer shows unprovable line numbers.** When the DSH
  FileDiff contract carries no hunk anchors, the gutter is hidden — absolute
  line numbers are never guessed.
- **The Focus expanded view keeps the initial user prompt before the
  Thought.** Injected system rows no longer push the first user message
  below the Thought.
- **The builtin todo summary returns after the panel closes.** With an
  extension host attached, closing the panel no longer leaves the dock's
  todo summary permanently empty.
- **Stability hardening.** The process slot is held until the final dispose
  and editor-mount/component disposal is hardened, reducing races on exit
  and HMR.

### Compatibility

- **The minimum DSH is raised to `>=0.1.2-alpha.4`** (from
  `>=0.1.2-alpha.2`). Runtimes below alpha.4 get a startup notice:
  alpha.2/alpha.3 fall back to `@xmoon76/dsh-pi-tui@0.4.0-alpha.1`, older
  runtimes fall back to 0.3.
- Development/test dependencies and the Source Mode pin move to
  `dsh-v0.1.2-alpha.5`; the published peer floor stays `>=0.1.2-alpha.4`.

> **Known limitation:** the production default backend remains Direct; remote
> attach is not supported yet.

## [0.4.0-alpha.1] - 2026-09-01

### Installation and version pairing

```sh
npm install -g @deepseek-ai/dsh@0.1.2-alpha.3
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@0.4.0-alpha.1
dsh --profile pi-tui
```

Users who must keep DSH `0.1.1-rc.2` should use `@xmoon76/dsh-pi-tui@0.3`.

### Added

- **Footer custom command items.** The `/footer` Add picker gains
  `+ Create Custom Command` — items with a refresh interval, timeout and
  semantic tone. Commands activate only from the USER-layer trusted source
  (project configuration can never supply or activate a command), and the
  render path never spawns.
- **`/model` selection is persisted per live Agent.** Each live Agent owns
  its own selection reference; the footer and `/model` follow the current
  Agent, with latest-wins fencing between the global default and
  session-local choices.
- **The Focus expanded view preserves user steer chronology.** The initial
  user stays before the Thought and later steers/users return to their
  actual chronological position; the compact Message becomes the third
  process slot (Think → Tool → Message) showing the newest up to three rows.
- **The fullscreen mouse-wheel step is configurable.** `/settings` gains a
  `Mouse wheel lines` row (1/2/3/5/8, default 1).
- **Todo panel interaction polish.** With five or fewer items the panel is a
  two-state summary ↔ list; rapid consecutive clicks coalesce into one
  gesture instead of flashing the panel away.
- **Long-session search is a stable indexed projection.** Fullscreen search
  uses stable item identities over a single corpus; a query iterates only
  the entries dirtied since the last run, and jumps anchor by the stable
  turn.
- **Status-line and `/status` context readings are unified and
  deduplicated.** Ordinary refreshes read the cache; `/status` forces one
  measurement into the cache, so the panel and footer can no longer
  disagree.

### Fixed

- Explicit cold resume shows startup progress before the TUI mounts
  (`Resuming session…` / `Preparing conversation…`) instead of a blank
  terminal that reads as a hang.
- Search overlay Next/Prev no longer skip newly arrived matches.
- A live tail append refreshes the whole read group, so search jumps never
  anchor a stale window.
- An instantly-exiting footer command child no longer crashes the TUI
  (EPIPE swallowed).

### Migration notes

- **0.4.0-alpha.1 moves to DeepSeek Harness 0.1.2.** The declared support
  range is `>=0.1.2-alpha.2`; users keeping DSH 0.1.1 should pin
  `@xmoon76/dsh-pi-tui@0.3`.
- Agent preset identity is roster-aware; an omitted legacy `code` default
  falls back to `ptc` when the roster proves `code` is absent.
- Upstream alpha caveat: DSH 0.1.2-alpha.1 still has an upstream
  subagent-dispose caveat.

## [0.3.6] - 2026-08-31

### Added

- `@` mentions and `/image` arguments share one file-completion engine
  (path parsing, ranking, quoting, directory continuation).
- Long sessions use a bounded transcript window (overlapping paging,
  `Ctrl+End` back to the latest, preserved window anchors).
- Submission has immediate feedback and an observable latency timeline
  (`Submitting…` / `Queued…`).

### Changed

- `/footer` saving is discoverable and transactional (Save changes / Unsaved
  states, Esc confirmation).
- Session writes use a fail-closed ownership model (owner lock +
  single-writer boundary).

### Fixed

- Async completion results always repaint the active screen.
- The footer honors the real available budget on narrow terminals, fullscreen
  changes and command surfaces.
- Transcript window changes, search and live follow no longer lose viewport
  anchors.

> **Known limitation:** the production default backend remains Direct; remote
> attach is not supported while M2–M8 are unfinished.

## [0.3.5] - 2026-08-28

### Added

- **The `/footer` configurator is redesigned as a hierarchical status-line
  editor.** Row Selector → Edit Row → Item Editor; `A` opens a searchable
  Add Picker; the preview and help are a fixed shell; the save key moves to
  `S`.
- **Footer supports user-defined static text items.** `+ Create Custom
  Text`, read only from the USER settings layer.
- **Builtin footer items expose meaningful finite styles.** Model /
  Permission / Working directory / Context / Token usage / Performance /
  Turns gain distinguishable variants.
- **Plugin theme selections are SOURCE-QUALIFIED
  (`plugin:<owner>/<id>`).** Plugin and file themes no longer share a bare
  name namespace; an unloaded plugin degrades deterministically to the
  built-in dark palette.
- **An `Icon style` setting** switches between Emoji, Symbols and Minimal
  structural icon palettes, applied immediately.
- **Keybindings are user-orchestrable.** Semantic actions resolved through a
  context-aware keymap; `/keybindings` shows the effective table,
  `conflicts` lists conflicts, `reload` re-reads, `reset` clears; `<leader>X`
  multi-key bindings; `DSH_PI_TUI_SAFE_KEYBINDINGS=1` ignores all overrides.
- **The `/help` and `/settings` key copy is key-neutral.** It never claims a
  physical key that a remap could make stale.
- **A trusted command status line (Claude/Kimi style).** `footer: command`
  hands the status surface to a user-configured command (JSON snapshot on
  stdin, stdout rendered, periodic refresh, fallback to the native layout on
  failure); only a USER-layer `footerCommand` is ever executed.

### Changed

- The footer is a composable, user-configurable surface (`custom` preset +
  versioned `footerLayout`).
- Plugins can contribute configurable footer items (`chrome.footer.item`
  slot).
- The question flow and task browser route keys through semantic component
  actions.

### Fixed

- Empty input no longer manufactures a message or a side effect (Enter /
  Ctrl+Enter / Ctrl+S are silent no-ops).
- Editor ↑/↓ history is projected onto the active session.
- Terminal window titles are human-readable (`dsh · <title>`, sanitized
  against ANSI/OSC).
- Ghost Tool Cards after compaction/prune are gone.

## [0.3.4] - 2026-08-25

### Added

- **Ctrl+R searches your input history.** A modal panel filters live; `Tab`
  cycles Current session / Current directory / All directories; bounded
  recent-first scanning (5000-line global budget); paged continuation;
  `Enter` puts the selection back into the editor for editing.
- **`/tasks` shows the full subagent lineage as a tree.** Depth indentation
  with `├─` connectors in stable pre-order; nested descendants are read-only.
- **The selected row's long label marquees** instead of truncating.

### Changed

- **Thinking blocks are disclosure, not visibility.** `Alt+T` is the one
  bulk owner; `Ctrl+O` owns only tool/system/compaction detail.
- **`!` / `!!` shell lines are a first-class editor mode.** The prompt
  itself becomes `!`/`!!`; pasting `!git status` lands as mode + command.
- **Local shell cards preview instead of flooding the screen.** A running
  card collapses to the newest 5 lines, a settled card to at most 20;
  `Alt+K` quick-dismisses settled cards.

### Fixed

- A startup-time TDZ (footer command lifecycle slots declared too late).
- Ctrl+V image paste works again on Linux Wayland/X11 (forced buffer
  encoding).
- Task overlays no longer draw a black mask beside the border.

## [0.3.3] - 2026-08-24

### Added

- **Continuable subagent viewers are interactive.** A live conversation
  surface with the child's own draft, FIFO delivery, and failed deliveries
  merged back into the draft; one-shot children stay read-only.
- **The task browser shows the subagent mode** (`continuable` / `one-shot`).
- **Focus Mode** folds a running turn's intermediate activity into a live
  Thought block; clicking expands it and streaming continues into the open
  region.
- **`Home/End keys` are configurable in `/settings`** (Input / Viewport).
- **`@`-file mentions reach the model as absolute paths.**
- **The task browser filters by row type** (Tab cycles All → subagent →
  bash → pwsh).
- **Pi-style rewind: `Esc Esc` (or `/rewind`)** forks the conversation from
  an earlier user turn; the original session is never modified.
- **`/fork` and `/rewind` share one fork chain.**

### Changed

- Esc never destroys your queue again (keepInbox semantics).
- `/sessions` scopes by directory (Current directory / All directories).
- The question review page is a pure review (Enter submits, Esc cancels,
  `←` returns).

### Fixed

- Session transitions are a single-writer transaction: a switch waits for
  the current activity, failures leave no half-created branch, and two
  processes can never write one session.
- The double-Esc rewind chord is truly consecutive.
- Fullscreen drag selection and `/copy` no longer fake a successful copy
  (tmux / platform helpers / OSC 52 fallback).
- The `Press Ctrl+C again to exit` hint lives in the footer for exactly the
  exit window.
- A settled background job card keeps its command.
- `@dir` completion no longer depends on a trailing slash.

## [0.3.2] - 2026-08-22

### Added

- **User input renders as a brand-blue bubble** with a matching `❯` prompt
  (overridable palette token).
- **`/image <path>` completes paths.**
- **Mixed image messages keep an inline `🖼️` placeholder.**
- **Fullscreen: click an attachment to collapse/expand the picture** (with a
  constant identity line).

### Fixed

- Injected context rows never leak their XML envelopes when expanded.
- The image summary marker `🖼️` (U+FE0F) no longer overlaps the filename.
- Write / skill / read_image cards fold their content, never the raw XML
  envelope.

## [0.3.1] - 2026-08-21

### Changed

- A startup gate explains an unsupported harness (detected version, minimum
  version, upgrade command).
- The `/login` surface separates the two credential planes in its copy.

## [0.3.0] - 2026-08-21

### Added

- **Provider-native sign-in.** `/login` understands the two credential
  planes: the API-key path and OAuth / device-code native login; secret
  prompts render masked.
- **`/logout` clears both credential planes.**

### Changed

- **Minimum compatible DeepSeek Harness is `dsh-v0.1.1-rc.1` or later** (no
  longer 0.1.0-rc.8).
- The header version badge shows the dsh version first, then the `tui-`
  version.

### Security

- Authorization secrets are never printed, logged, put in input history,
  written to the transcript, or shown in `/status`.

## [0.2.2] - 2026-08-21

### Added

- **Merged task browser as the single background surface.** `/tasks` opens
  one searchable list over jobs AND subagents; `/subagents` became an alias.
- **Alias registration for TUI commands** (`/quit`, `/resume`, `/rename`,
  `/subagents`).
- **Subagent-family tool cards show their model.**
- **`!` / `!!` shell lines complete like a real shell** (command names,
  `$VAR`, git subcommands).
- **Local shell sandbox preference.** User-typed commands bypass the dsh
  sandbox by default.
- **Question cards show their answers; goal cards are readable.** Folded
  previews never leak raw JSON.
- **Fullscreen todo dock click.**

### Changed

- Queue pane notice classification (user rows `❯` / notice rows `⏳`).
- Ctrl+J is no longer a host keybinding.
- `!` / `!!` run in the session workspace.

### Removed

- **`/queue` command removed outright.** The queue pane is the single queue
  surface.

### Fixed

- Alt+↑ dequeue only pulls the user's own messages back.
- The double-Ctrl+C exit chord is visible and forgiving (1.5s window +
  hint).
- Folded cards never leak raw JSON.

## [0.2.1] - 2026-08-21

### Changed

- The repository root is now the published package (no behavior change for
  npm consumers).

## [0.2.0] - 2026-08-21

### Added

- **Extension platform v1.** A third-party Cordis plugin can contribute
  chrome, widgets, slash commands, themes, settings rows, autocomplete,
  keybindings, renderers, overlays, and even replace the editor; plugins
  import only `@xmoon76/dsh-pi-tui/extensions` and are fully
  lifecycle-owned.
- **Tiered extension surface.** Stable `extensions` + `advanced`
  (experimental) + `unstable` (no compatibility guarantee).
- **`/login` can add a provider the deployment has never configured** (a
  guided wizard + endpoint model probing).
- **Real-plugin validation.** A vim modal editor, a questionnaire form and
  an interactive shell example.
- **`@dir/` mention completion reopens after Tab.**
- **`/sessions` and `/resume` categorize the session list** (Main / All /
  Subagents).
- **Faster session-title loading** (progressive batches + local cache).
- **Context-compaction progress and results** (notices + an expandable
  compaction card).
- **`/model` dismisses after applying an effort.**
- **The footer wraps on narrow terminals.**

### Changed

- A TUI surface has an explicit lifetime (generation / dispose).
- Ctrl+C and Esc follow pi's editor semantics.

### Security

- Plugin text can no longer inject terminal control sequences.

### Fixed

- The host can never be shadowed or stalled by a plugin.
- Editor replacement is safe (atomic handoff, stale handles become inert).
- Narrow terminals stay intact.

## [0.1.8] - 2026-08-18

### Changed

- The question dialog's back/skip verbs are now the arrow keys (`→` / `←` /
  `↑↓`).

### Fixed

- Arrow/Esc/Tab work again on Kitty-keyboard-protocol terminals (zellij,
  WezTerm, Windows Terminal, kitty).
- Skill slash commands no longer swallow the user's arguments.

## [0.1.7] - 2026-08-18

### Fixed

- A user-loaded skill now actually runs (an idle agent starts a fresh turn
  with it).
- The subagent transcript viewer no longer freezes the main transcript.

## [0.1.6] - 2026-08-18

### Added

- Open-time session lock (a second live process is refused; a crashed
  owner's stale lock is taken over automatically).
- Plain `exit` quits the TUI.
- `/login` and `/logout` resolve credential targets.
- Per-cwd input history stored as JSONL.
- Inline skill autocomplete in the editor.
- Web-parity tool cards (web results, todo checklists, plan review).
- Task browser panel (status dots, live ticking).

### Changed

- Background-subagent settlement notices leave the queue pane.
- Editor-area chrome (todo summary moves into the dock strip).

### Fixed

- Question dialog arrow keys scroll at the scrollport edges.
- Session repair strips the trailing empty zstd frame.

### Removed

- Dead `@deepseek-ai/dsh-session-query` peer dependency.

## [0.1.5] - 2026-08-17

### Added

- Surface catalog coordinator (resume prefetch, cold-skill reads).
- Unified question page scrollport (expand, scroll-position preservation).

## [0.1.4] - 2026-08-16

### Added

- Busy-Enter setting (Enter steers while the agent is running).
- `!` shell submits command + output to the session; `!!` stays local.
- Subagent viewer covering the editor with a read-only viewer bar.
- Task browser merges continuable subagents with the jobs registry.
- `/rename` alias of `/title`.

### Changed

- Question dialogs live in the editor seat.
- Transcript markdown reflows on resize.

## [0.1.3] - 2026-08-16

### Added

- Background jobs get their own surface (queue notices, footer badge, task
  browser, output viewer).
- Theme detection chain and diff tokens.
- `@` file mentions.
- `/quit` as a native alias of `/exit`.

### Changed

- Multi-row tool cards with command/diff previews.
- Performance: window projection, cross-turn read groups, message component
  cache.

### Fixed

- Question flows serialize FIFO.
- Repair-session (torn zstd tail safety, fsynced backup).
- Local-shell output is bounded.

## [0.1.2] - 2026-08-15

### Added

- Queued-input pane and `/queue` management; Ctrl+S steers the whole queue.
- `ask_user_question` rebuilt as a navigable flow with review.
- Session creation deferred until the first user message.
- `/yolo` alias; permission mode badge.
- Real LCS diff rendering for edit/write tool cards.

### Fixed

- Notify survives repaints.
- Slash-command autocomplete no longer lags a keystroke.

## [0.1.1] - 2026-08-15

### Fixed

- `@deepseek-ai/*` declared as peerDependencies (no duplicate copies in the
  profile).

## [0.1.0] - 2026-08-15

### Added

- First public release: `@xmoon76/dsh-pi-tui`, a TUI surface for DeepSeek
  Harness profiles (`dsh --profile pi-tui`), built on a vendored pi-tui
  fork and bundled as a single self-contained package.
- Transcript engine (windowing, incremental folding, web-parity tool
  cards).
- Approval dialogs and permission modes; a complete slash-command set.
- Fullscreen layout, Ctrl+F transcript search, theme system.
- Single-package release model.

[Unreleased]: https://github.com/XMoon/dsh-pi-tui/compare/v0.8.1...HEAD
[0.8.1]: https://github.com/XMoon/dsh-pi-tui/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/XMoon/dsh-pi-tui/compare/v0.7.1...v0.8.0
[0.7.1]: https://github.com/XMoon/dsh-pi-tui/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/XMoon/dsh-pi-tui/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/XMoon/dsh-pi-tui/compare/v0.5.9...v0.6.0
[0.5.9]: https://github.com/XMoon/dsh-pi-tui/compare/v0.5.8...v0.5.9
[0.5.8]: https://github.com/XMoon/dsh-pi-tui/compare/v0.5.6...v0.5.8
[0.5.6]: https://github.com/XMoon/dsh-pi-tui/compare/v0.5.5...v0.5.6
[0.5.5]: https://github.com/XMoon/dsh-pi-tui/compare/v0.5.4...v0.5.5
[0.5.4]: https://github.com/XMoon/dsh-pi-tui/compare/v0.5.3...v0.5.4
[0.5.3]: https://github.com/XMoon/dsh-pi-tui/compare/next-v0.5.2-rc.1...v0.5.3
[0.5.2-rc.1]: https://github.com/XMoon/dsh-pi-tui/compare/v0.5.1...next-v0.5.2-rc.1
[0.5.1]: https://github.com/XMoon/dsh-pi-tui/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/XMoon/dsh-pi-tui/compare/v0.4.9...v0.5.0
[0.4.9]: https://github.com/XMoon/dsh-pi-tui/compare/v0.4.8...v0.4.9
[0.4.8]: https://github.com/XMoon/dsh-pi-tui/compare/v0.4.6...v0.4.8
[0.4.7-alpha.2]: https://github.com/XMoon/dsh-pi-tui/compare/next-v0.4.7-alpha.1...next-v0.4.7-alpha.2
[0.4.7-alpha.1]: https://github.com/XMoon/dsh-pi-tui/compare/next-v0.4.3-alpha.2...next-v0.4.7-alpha.1
[0.4.6]: https://github.com/XMoon/dsh-pi-tui/compare/v0.4.5...v0.4.6
[0.4.5]: https://github.com/XMoon/dsh-pi-tui/compare/v0.4.1...v0.4.5
[0.4.3-alpha.2]: https://github.com/XMoon/dsh-pi-tui/compare/v0.4.1...next-v0.4.3-alpha.2
[0.4.1]: https://github.com/XMoon/dsh-pi-tui/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/XMoon/dsh-pi-tui/compare/v0.3.6...v0.4.0
[0.4.0-alpha.2]: https://github.com/XMoon/dsh-pi-tui/compare/next-v0.4.0-alpha.1...next-v0.4.0-alpha.2
[0.4.0-alpha.1]: https://github.com/XMoon/dsh-pi-tui/compare/v0.3.6...next-v0.4.0-alpha.1
[0.3.6]: https://github.com/XMoon/dsh-pi-tui/compare/v0.3.5...v0.3.6
[0.3.5]: https://github.com/XMoon/dsh-pi-tui/compare/v0.3.4...v0.3.5
[0.3.4]: https://github.com/XMoon/dsh-pi-tui/compare/v0.3.3...v0.3.4
[0.3.3]: https://github.com/XMoon/dsh-pi-tui/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/XMoon/dsh-pi-tui/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/XMoon/dsh-pi-tui/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/XMoon/dsh-pi-tui/compare/v0.2.2...v0.3.0
[0.2.2]: https://github.com/XMoon/dsh-pi-tui/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/XMoon/dsh-pi-tui/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/XMoon/dsh-pi-tui/compare/v0.1.8...v0.2.0
[0.1.8]: https://github.com/XMoon/dsh-pi-tui/compare/v0.1.7...v0.1.8
[0.1.7]: https://github.com/XMoon/dsh-pi-tui/compare/v0.1.6...v0.1.7
[0.1.6]: https://github.com/XMoon/dsh-pi-tui/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/XMoon/dsh-pi-tui/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/XMoon/dsh-pi-tui/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/XMoon/dsh-pi-tui/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/XMoon/dsh-pi-tui/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/XMoon/dsh-pi-tui/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/XMoon/dsh-pi-tui/releases/tag/v0.1.0
