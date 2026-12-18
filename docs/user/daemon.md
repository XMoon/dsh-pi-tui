# Run dsh-pi-tui in daemon mode

Daemon mode gives one DSH Profile an independently running local Host and, on
Linux, macOS and native Windows x64, a terminal Client that attaches to it.
The Host can keep sessions and turns alive after the terminal Client
disconnects. It is a **local** mode, not a remote-network login or a second
session authority. On Windows the supported domain is an ordinary (non-elevated)
user and an ordinary local fixed-NTFS profile path; plain
`daemon install` remains unavailable, while explicit
`daemon install --autostart` can register one login-only task that starts the
Host at logon and never supervises or restarts it. The same independent Host,
management commands and official Web frontend work as on Linux/macOS, and ACP
uses the same profile-scoped local endpoint (a native Windows Named Pipe).

## Daemon-only runtime

Daemon is the sole runtime mode on Linux, macOS and Windows. The former
in-process Direct backend has been removed:

- `DSH_PI_TUI_BACKEND=direct` fails closed with `retired-backend` and never
  falls back.
- `DSH_PI_TUI_BACKEND=daemon` (or unset) launches in Daemon mode.
- Legacy Profile `tui-startup.backend: direct` entries are ignored and launch
  in Daemon mode without prompting.
- **/settings → Host** exposes the non-editable **Daemon setup** entry. Opening
  it runs one read-only `daemon status` for this Profile and shows the current
  service state with valid platform actions: Linux supports install, login
  autostart enable/disable and uninstall; macOS and Windows support install and
  remove (Windows does not automatically query its login task). No service is
  required to run, and setup never starts, stops or restarts the current Host.

Daemon mode requires a real interactive TTY on every supported platform. A
supported daemon launch authenticates or starts the Profile's one Host as
necessary; it does **not** automatically install a system service. On Windows a
launch from a real ConPTY terminal (Windows Terminal, PowerShell console, or a
real terminal host) is supported; a redirected/no-TTY launch fails closed. On
the Windows supported domain the terminal Client is a native process attached
to the same independent Host; closing it or using `/exit` leaves the Host
running, and only the explicit commands below stop it.

## Leave a Client or stop the Host

In daemon mode, `/exit` (alias `/quit`) closes the terminal Client; it is
**not** the same as stopping the Profile's background Host. A detached Host
may still have active work. For a deliberate Host shutdown use
`dsh --profile pi-tui daemon stop`.

Do not use a process kill or a guessed PID as a replacement for the
authenticated Profile control commands.

If a live Client sees its Host publication withdrawn or replaced after an
explicit `daemon stop` or `daemon restart`, it waits at most 60 seconds for a
replacement Host in the same Profile, then exits with manual resume guidance. A
crash that leaves the authenticated publication in place keeps the existing
unresponsive/retry behavior and does not start this wait. The Client does not
start a Host itself; `daemon stop` leaves the Host stopped.

## Inspect and manage one Profile

All commands below select the same Profile explicitly:

| Intent | Command |
|---|---|
| Inspect Host and manager state, including ACP when provable | `dsh --profile pi-tui daemon status` |
| Inspect or save the next-cold-start Host HTTP port policy | `dsh --profile pi-tui daemon port [auto\|0\|<port>]` |
| Start the Profile Host when needed | `dsh --profile pi-tui daemon start` |
| Stop the verified Profile Host | `dsh --profile pi-tui daemon stop` |
| Restart with manager/identity checks | `dsh --profile pi-tui daemon restart` |
| Inspect available Host logs | `dsh --profile pi-tui daemon logs` |
| Install the optional user service definition (Linux/macOS only; Windows plain install exits 3) | `dsh --profile pi-tui daemon install` |
| Install and enable login startup (Linux: install + enable, preserving existing unit bytes; macOS fresh installs: login + crash recovery; Windows fresh installs: login-only) | `dsh --profile pi-tui daemon install --autostart` |
| Enable the installed unit at login (Linux only; does not start the Host) | `dsh --profile pi-tui daemon enable` |
| Disable the installed unit at login (Linux only; does not stop the Host) | `dsh --profile pi-tui daemon disable` |
| Remove the owned user service definition (Linux/macOS) or the exact Windows login task | `dsh --profile pi-tui daemon uninstall` |

`status` and `logs` are read-only observations: they neither create nor
start a Host or service definition. A manager's “running” state alone is
not Host readiness; an authenticated Host identity is required. If an
installed unit belongs to a different profile or its manager source is not the
Profile unit, control operations refuse rather than taking over an unknown
process. An existing same-Profile definition remains manageable as written on
both Linux and macOS; `install`, `start` and `restart` never rewrite it. On Linux,
apply your own unit or drop-in edits with `systemctl --user daemon-reload`. On
macOS, a loaded PID-less idle job is bootstrapped from the current plist so your
edits take effect. `compatibility` describes the
authenticated Host's required local wire/runtime compatibility, not equality with
the installed package bytes: `ready` reports `compatible`, `incompatible` reports
`incompatible`, `stopped`/`starting` report `compatibility=none`, and
`unresponsive`/`unknown` report `unknown`. Non-start daemon verbs (`logs`, `stop`,
`uninstall`, existing-definition `install` reuse, `enable`/`disable`, and
stopped `status`) do not require current
package resolution or unused runtime version metadata when inspecting or
managing an already-running or stopped target (live `status` reports
`host=unknown`/`compatibility=unknown` nonzero if `dshVersion` is unavailable,
while keeping provable `manager`/`pid`/`instance` identity); headless Web/ACP
controls retain their original business assembly and compatibility admission
while also not materializing the current build. A fresh
definition validates only the actual Node/entry/official anchor and stable-entry
mapping; unrelated `dist` files and retired build metadata are not admission
requirements. An independent detached `start`/`restart` retains the strict
actual-build and `dist/local-host.mjs` entry preflight, performed before the
first stop for `restart` and before creating any scope directory. An installed
managed definition executes your real command without a current-CLI package
preflight.

The Host HTTP port defaults to `auto`: each cold start probes `127.0.0.1:3081`
once and uses it when available. If that probe reports the preferred address in
use (or Windows reports `EACCES` for the default loopback bind), the Host
requests an OS-assigned port; other probe errors remain explicit startup
failures. The probe and the official bind are separate, so another process can
still take the preferred port in between; a failed real bind remains a startup
failure. Use `daemon port 0` to always request an OS-assigned port, or
`daemon port <port>` to require one fixed port without fallback. `daemon port`
without a value prints `port=auto`, `port=0`, or `port=<port>` for the next
cold start; an existing advanced `webserver` config override prints
`port=overridden` and `port-source=webserver` instead.

```sh
dsh --profile pi-tui daemon port
dsh --profile pi-tui daemon port 8080
dsh --profile pi-tui daemon port auto
dsh --profile pi-tui daemon port 0
dsh --profile pi-tui daemon restart
```

Saving a port prints `port=<policy>` on stdout and a stderr note that the
policy applies on the next Host cold start; it is configuration-only and does
not start, restart, or stop the Host. A running Host keeps its current listener
and identity until you explicitly run `daemon restart`. Ready `daemon status` appends
`port=<actual>` after the existing fields. An advanced `webserver` config
override is never rewritten, and a shared home patch or temporary `--patch`
override of the preference row is refused without writing; edit or remove that
override and retry. If `daemon start` or `daemon restart` reports a Host startup
or uncertain failure, check `daemon status` and `daemon logs` first. When the
log confirms a WebServer bind failure, run `daemon port auto` or
`daemon port <number>` for the same profile (or fix the advanced override),
confirm status, then start or restart the Host explicitly.

When `start` reuses an authenticated compatible Host it prints exactly
`profile=<sanitized name>`, `host=ready`, `compatibility=compatible`,
`pid=<authenticated pid>` and `instance=<8-character prefix>` — five
newline-terminated lines and nothing else. It reads no service definition,
queries no manager, walks no build and performs no `ensure`, spawn or write. A
plain successful `install` prints exactly `profile=<sanitized name>` and
`unit=<verified unit/label>`; the Windows login-task path prints
`profile=<sanitized name>` and `task=<full deterministic task name>`. On Linux,
`install --autostart` additionally prints `unit-file-state=<state>` and any
native enablement hint. Plain `install` does not read or authenticate a Host or
perform a post-install manager query; the native adapter verifies its own Task
Scheduler registration result.
A Windows `uninstall` prints `profile=<sanitized name>` and `task=none`,
whether the exact task existed or was removed. A POSIX `uninstall` prints
`profile=<sanitized name>` and `unit=none`, without reading the Host after
removing the definition. Cold `start` and `restart` retain the full status
block; `restart` also prints `previous=`. `stop`, `restart` and `uninstall`
print the interruption notice only when they actually stopped a live Host or
managed service, not on preflight refusal or no-op paths. Run `daemon status`
when you need full diagnostics.

On Windows, `daemon status`, cold `start`, `stop` and `restart` use the full
status block for the independent process: an authenticated Host reports
`manager=process`; no Host reports `manager=unmanaged`. `user-manager=not-checked`,
`unit=none`, no `systemctl`/`launchctl`; an authenticated Host reports its real
`acp=enabled|disabled|unavailable` state, and an enabled listener prints its
local Named Pipe address. The same independent `daemon status`, `stop` and
`restart` administrative identity checks also apply on Windows when an old
incompatible or cross-DSH Host is running in the same Profile (verified via its
Windows process identity and per-instance stop Event rather than POSIX signals),
while `start`, ACP/Web and Client attach refuse before authentication. Warm
`start` keeps the five-line Host-only output
above. Plain `install` exits 3 before any scope or manager work because Windows
has no service manager in this contract; `install --autostart` registers the one
login-only task, and `uninstall` removes it without reading, stopping or
supervising the Host. `status`, `start`, `stop`, `restart` and `logs` never query
Task Scheduler and never report a task-derived manager state.

`daemon logs` remains available when the Host is stopped, never became Ready,
or its authentication material is unusable. It reads the Profile's fixed
`host.log` on every platform, the deterministic user-unit journal on Linux, and
the two fixed private launchd streams on macOS. Sections identify the source
location only; historical content is not proof of the latest Host. `--lines N`
limits each source independently. A failed source adds a safe warning while
other readable content still exits 0; if no source has real content, the command
prints no log section and exits 4 with `LOG_SOURCE_UNAVAILABLE`. Output is
bounded and best-effort sanitized, so review it before sharing. Custom macOS
sinks are not discovered automatically: use the configured plist path directly
with `tail`, or inspect it with `launchctl print`. The
[daemon architecture contract](../architecture/host-daemon.md#daemon-management-commands)
owns source admission and file-safety boundaries.

`daemon logs` selects Host-process output only. A Split Client surface that
fails reports its own controlled line in the terminal and attempts a private
incident file at `$DSH_HOME/logs/pi-tui-client/startup-*.log` (`DSH_HOME`
defaults to `~/.dsh`; `DSH_PI_TUI_LOG=off` or an empty value suppresses the file).
See the [private diagnostic contract](../architecture/failure-model.md) for
file admission, privacy and explicit write failures. The incident file contains
the real stack and private local details; review it before sharing.

## Control the official Web frontend from the CLI

A running daemon Host can serve the official Web frontend. The headless CLI
inspects and controls that SAME Host without opening the TUI:

~~~sh
dsh --profile pi-tui daemon start
dsh --profile pi-tui web enable
dsh --profile pi-tui web url
~~~

The `web` verbs are supported on Linux, macOS and Windows. `web status` prints
`web=enabled`, `web=disabled`, `web=changing` or `web=unavailable`; `web
disable` withdraws the Web frontend again; `web open`
asks the default browser opener on the machine that runs the CLI to open the
authenticated URL. `web enable` never starts a Host: if the Host is not
running, every `web` command fails with `HOST_NOT_RUNNING` and asks you to run
`daemon start` first. An older Host build that predates the headless route is
reported as `WEB_CLI_UNAVAILABLE`; restart the Host from the current install to
adopt it.

The URL printed by `web url` contains a live Host launch token: treat it as a
temporary credential. It is printed only by that explicit command and is never
written to status output, logs or diagnostics. The product does not offer
automatic expiry, revocation or a short link, and it never modifies the
`127.0.0.1` address. To use it from another machine, set up your own SSH local
port forward to the Host machine and open the forwarded `127.0.0.1` URL there;
the token remains sensitive either way.

## Read the raw qualification records

`daemon logs` normally shows concise Host production lines (ready, startup or
cleanup failures, warnings and stop). A Host process started with
`DSH_PI_TUI_ENTRY_RECORDS=1` in its own environment writes the raw entry-record
JSONL stream instead, one JSON object per line.

The variable is read once when a Host process starts. It is not a Profile
setting, a management command or a runtime toggle, it never changes an already
running Host, and a value set only on the `dsh daemon start` command does not
reach a Host launched by systemd or launchd. For a managed Host, set it in that
service's environment (for example a systemd user-service drop-in with
`Environment=DSH_PI_TUI_ENTRY_RECORDS=1` followed by
`systemctl --user daemon-reload`, or the LaunchAgent environment) and restart
the Host explicitly. Raw records are debugging output containing internal
profile details; do not publish them.

## Optional OS supervision

Without a service definition, daemon mode can still use the independent
Host process. `daemon install` is an **explicit** opt-in to profile-scoped
supervision on Linux (verified systemd user unit) or macOS (user LaunchAgent);
Windows has no supervision definition, but explicit
`daemon install --autostart` registers one login-only Task Scheduler task that is
not supervision. Plain `install` on Windows is refused. `enable` and `disable`
are Linux-only: they submit one native `systemctl --user` request for the already
installed unit and refuse with `SERVICE_NOT_INSTALLED` (exit 3) when none exists. They do not
start, stop or rewrite a Host or a service definition, and a native exit 0 is
reported with the manager's actual `unit-file-state` (which may be `static`,
meaning systemd established no login enablement). Installing the definition is not an
implicit start, enable or restart, and does not migrate a live Host into a new
manager.

On Linux, add `--autostart` to `daemon install` to install or preserve the
owned unit's bytes and then natively enable it at login. If enablement fails,
the unit is kept and the error points to retrying `daemon enable`. On macOS,
add `--autostart` to a **fresh** install when you want launchd to
start this Profile's Host at your next GUI login (or any later load of the job)
and to restart it after an abnormal exit. On Windows, the same explicit option
registers one native login-only Task Scheduler task; it starts the Host at the
tested user's next interactive logon but never restarts it after a failure:

~~~sh
dsh --profile pi-tui daemon install --autostart
~~~

This does not start the Host now — run `daemon start` for that. On Windows the
task is a logon-start request only:
it has no failure recovery, no boot-before-login, no admin/service account and no
stored password; a running or queued task makes `daemon uninstall` exit 5 until
its short action settles, and the task itself is not shown as Host readiness or
as a manager in `daemon status`. It never changes an existing definition: for a
plist or task that already exists the flag only prints a stderr note saying the
existing definition was preserved, and the product never rewrites or repairs
user launchd/task configuration. To change an existing definition, inspect,
edit or remove it with the native manager (Task Scheduler on Windows), or
run `daemon uninstall` then `daemon install --autostart`; after the installed Node/DSH paths
move, explicitly uninstall and reinstall instead of repairing the definition.
`daemon stop` removes only the current loaded Host/job: the plist/task and its
login/recovery policy are kept, so a later login or an explicit `daemon start`
can start the Host again. On Windows, `daemon uninstall` removes only the exact
owned login task and does **not** stop an independent running Host; stop the
Host explicitly first if that is intended. The product never runs
`launchctl enable`/`disable`; your own launchd overrides (including a
`Disabled` state) and system policy take precedence. macOS offers no guarantee
that the Host is running before you log in, and interrupted work is neither
replayed nor recovered.

On Linux, a fresh unit carries `[Install] WantedBy=default.target` but stays
disabled until `daemon enable`. Because the user manager normally activates
`default.target` at login, that is when the Host starts; if you need it to run
before login or after logout, check `loginctl show-user "$(id -u)" -p Linger
--value`. A `enable` with Linger `no` prints a hint to run `loginctl
enable-linger`; the product never enables Linger for you. If an older unit is
reported `static`, add `[Install]` with `WantedBy=default.target` yourself and
reload the manager, or explicitly uninstall and reinstall with the current
version. A loaded unit that is failed with no main process is reported as
`unit-state=failed` by `daemon status`, not as inactive. `daemon disable` only withdraws login activation; it does not change
`Restart=on-failure`, and a running Host keeps running until you explicitly stop
it. `daemon uninstall` disables natively,
removes the owned definition if systemd did not already do so, and confirms it
is gone; sessions, credentials and the Profile are retained. On Windows,
`daemon uninstall` removes only the exact owned login task and leaves an
independent running Host untouched.

The `daemon stop`, `restart` and `uninstall` operations can interrupt
Host work. Check `daemon status` and the running sessions first.

From the TUI, `/settings → Host → Daemon setup` (`Setup [S]` or the painted
`Daemon setup…` entry) opens an OS-service view that first performs one
read-only `daemon status` check for this Profile. It shows the current service
state and the actions valid for that platform and state: Linux can install a
user service (optionally enabling login autostart), enable or disable login
autostart, and uninstall it; macOS can install a user service (optionally with
automatic startup for a new LaunchAgent) or remove it; Windows can start the
daemon at login or remove the login task. Windows does not automatically query
the Task Scheduler, so its login task state is shown as not queried. When the
current Host is managed by the installed service, uninstall is not offered in
the TUI; when an independent running Host sits beside an installed service, the
view only points to `dsh --profile <profile> daemon restart` outside the TUI.
Existing definitions are preserved. Linux Linger remains an account-level
setting that setup never changes. Later, Keep current setup and Back perform no
mutating management IO (opening or retrying the view only reads `daemon
status`). Only explicit confirmation runs the selected Profile's single
management operation, with actual results and notes shown in plain language.
Setup never starts, stops, restarts or migrates the current Host.

## Host tool discovery (PATH)

A Host started by systemd, launchd or the detached launcher does not run an
interactive login shell. Before the official profile boot it appends the common
user and platform tool directories that already exist to its inherited PATH, so
Agent shells, background Jobs and child processes can find installed tools
without repeating `mise exec` or editing `.zshrc`. The inherited PATH keeps its
order: a tool directory already configured in the service PATH stays first, and
a same-name system tool may win. The durable contract is owned by the
[daemon architecture contract](../architecture/host-daemon.md#host-startup-environment);
the no-bootstrap escape hatch is `DSH_PI_TUI_HOST_PATH_MODE=inherit` in the
**actual Host environment**.

An existing managed Host already keeps its old process environment. After
upgrading, check that no important work is running and restart it; reinstalling
the service is not required:

~~~sh
dsh --profile pi-tui daemon status
dsh --profile pi-tui daemon restart
~~~

For a Linux systemd user unit, put the opt-out in a user drop-in below
`[Service]`, reload the manager and restart explicitly:

~~~ini
# ~/.config/systemd/user/dsh-pi-tui@<...>.service.d/50-host-environment.conf
[Service]
Environment=DSH_PI_TUI_HOST_PATH_MODE=inherit
~~~

~~~sh
systemctl --user daemon-reload
dsh --profile pi-tui daemon restart
~~~

For a macOS LaunchAgent, add `DSH_PI_TUI_HOST_PATH_MODE` with the value
`inherit` to that plist's `EnvironmentVariables` dictionary and restart with
the management command. A variable passed only to the `dsh daemon start` CLI
does not reach a Host started by systemd or launchd. For a detached cold start,
pass the variable in the calling shell; it does not change an already running
Host:

~~~sh
DSH_PI_TUI_HOST_PATH_MODE=inherit dsh --profile pi-tui daemon start
~~~

Inspect the Host's own environment from a connected Client (`!` or the Agent
Bash tool) with `command -v <tool>` or `printf '%s\n' "$PATH"`; do not publish
the complete environment. A tool that is installed later under a directory
that already existed is found without a restart; a newly created candidate
directory is adopted on the next Host cold start. To force one same-name tool
ahead of others, order it explicitly in the service PATH.

## Adopt an installed update (Linux / macOS)

Package updates belong to the official plugin command. The daemon never
self-updates, and a normal plugin install does not stop the running Host:

~~~sh
dsh plugin --profile pi-tui -- add @xmoon76/dsh-pi-tui@<version>
~~~

This section covers a PiTui package update within the SAME DSH runtime and
Profile. For a **first adoption** from an older running Host that predates the
root-owned Host Runtime, finish in-flight work, explicitly stop the old Host
(`dsh --profile pi-tui daemon stop`), run the official plugin install, and start
it again — an already-running pre-migration Host does not gain retroactive
live-upgrade protection. Once running a Host with the root-owned runtime, a
normal same-DSH package install does not require stopping the Host first: the
running Host keeps its actual build, and a compatible newer Client can attach to
it under the same required Host/Client wire protocol (`dsh-pi-tui/local/3`) and
exact DSH runtime. This does not promise lossless hot-upgrade across arbitrary
third-party plugins, cross-DSH runtime changes, or arbitrary package-mapping
moves. To adopt the currently installed build as the Profile Host, restart it
explicitly:

~~~sh
dsh --profile pi-tui daemon restart
~~~

This stops the verified Profile Host, waits for its kernel process to exit, and
asks the owned native definition to start a fresh Host. Fresh definitions use the
stable lexical entry `<profileDir>/node_modules/@xmoon76/dsh-pi-tui/dist/local-host.mjs`,
so a normal same-runtime stable-entry upgrade needs only this explicit restart;
`install`, `start` and `restart` never rewrite an existing unit, plist or drop-in.
After user edits, apply Linux changes with `systemctl --user daemon-reload`; a
loaded macOS job with no PID is re-bootstrapped from the current plist. A custom
`ExecStart` or launch command is executed as written, so it may run another
wire/runtime-compatible build; `compatibility=compatible` does not prove that
the installed bytes were adopted. A managed restart can stop the old Host and
then fail to start the new one when the real command or target is broken. There
is no rollback, retry, fallback or dry-run parser for user-owned directives; the
failure is reported truthfully. `restart` is an explicit user interruption: it
can interrupt a running Session, Job or Interaction and does not promise that
in-flight work survives the Host change.

After an explicit update and `daemon restart` that withdraws or replaces the
Host publication, on Linux and macOS a live PiTui Client connected to the stopped
Host that has no local unsent content, active interaction or reload refusal
waits up to 60 seconds for a compatible replacement Host in the same Profile. It
then starts the installed Client build to reopen the same committed Session (or
the sessionless view). It never starts, stops or restarts a Host and does not
replay interrupted work. A Host crash that leaves the publication in place keeps
the existing unresponsive/retry behavior instead of this automatic handoff.
Windows remains manual. If no successor becomes
available or automatic recovery is unavailable, the Client prints the committed
Session, the exact manual resume command (the public command can start a Host),
and states that local unsent content is not restored by exiting.

**Across a DSH runtime upgrade (including the earlier `local/2` → `local/3` boundary)**,
the same-protocol hot-upgrade path above does not apply. A newer Client refuses
an older or cross-DSH reachable Host with `HOST_PROTOCOL_INCOMPATIBLE` before
authentication and never stops, replaces or starts a second Host on its own.
Finish important work first. If the new CLI is already installed while the old
Host is still running, `daemon status` reports it as `incompatible`. The new
CLI's explicit `daemon stop` and `daemon restart` can stop either an independent
Host whose administrative identity it authenticates or a verified current-Profile
`systemd` unit or `launchd` LaunchAgent — including pre-Ready startup,
`spawn scheduled`, `deactivating`/`reloading`, or a plist with an older
`SPLIT_PROCESS_DSH_ANCHOR` (the stop may interrupt running work, as above).
`daemon uninstall` removes only that verified native service definition (after
stopping any owned native service, even before Host readiness) and never stops an
independent Host. When `daemon restart` selects an installed service definition,
it executes the user definition as written and fails rather than falling back to
a detached Host if that definition vanishes or fails after the old Host stops. An
independent Host whose identity cannot be proven, or any supervision conflict or
unconfirmed manager state, is refused: use the matching CLI or the native manager
directly, and never guess the PID or force-kill it. `local/3` does not by itself change the Session JSONL/Workspace data
format or the package SemVer; across DSH runtime versions, follow the DSH
compatibility guide and official migration behavior.

An old physical entry is never repaired automatically. Check the actual launch
entry before upgrading or restarting. If it still runs an old Host, the product
reports that Host's real identity; if its package was removed, native
start/authentication may fail with no detached fallback. Edit the native
definition to the stable entry while preserving your other settings (and reload
the Linux manager), or, for a fully default service, explicitly stop, uninstall,
install and start it again. Sessions, credentials and the Profile are retained;
there is no automatic backup or migration.

The current CLI can manage an old same-scope definition; an older CLI may reject
a definition generated in the new format. Before downgrading or reinstalling an
old CLI while a new-format definition exists, use the new CLI to stop and
uninstall it first, preserving any service customization you need, then install
and start the service with the old CLI. This is not required for a normal
upgrade.

Changing the DSH runtime itself is not a hot upgrade. For a published old
pairing, finish in-flight work, back up the Profile and data, stop the old
Host, and install a supported DSH/TUI pair before a cold start; see the
[DSH compatibility guide](dsh-compatibility.md) and the release notes. Do not
read this same-DSH update path as a cross-DSH migration guarantee.

A service definition belongs to the current Profile and is managed through the
native system service tools. The product preserves user-written bytes; it does
not update a generated launch field or retire metadata on start or restart.

## Optional local ACP listener

The split Host can expose an optional Host-owned ACP v1 listener, which is
default-off. It is not a Direct-backend listener or a second Host authority. Its
Profile auto-start preference and the **current** running listener state are
separate controls. `daemon status` shows a local endpoint only for a listener
that has been positively verified as enabled; never guess one from the
home/profile path. The same listener and `acp` CLI are supported on Linux, macOS
and native Windows:

| Platform | Verified local endpoint |
|---|---|
| Linux | `<scope>/acp.sock` (the documented logical path; the Client derives it from the authenticated profile setup) |
| macOS | `/private/tmp/dpt-<uid>-<scope40>/acp.sock` |
| Windows | `\\.\pipe\dsh-pi-tui-acp-<scopeId>` |

The endpoint is local IPC, not a network listener. On Windows the Host applies a
protected owner-only DACL that also denies the NETWORK SID before it reports the
listener enabled; only the same ordinary OS user can connect.

From an attached Split Client, `/acp` can inspect or change the current
listener state without creating a Session or updating the next-launch
preference. The headless `acp status|enable|disable` commands do the same from
an ordinary terminal without opening a TUI or starting a Host; the
[daemon management contract](../architecture/host-daemon.md#headless-acp-cli)
owns their exact stdout/exit behavior.

### External ACP client over stdio

An ACP client can use the official stdio bridge instead of opening the local
endpoint itself. The bridge still targets the SAME running Host and existing
Session View; it does not start a Host or enable the listener:

~~~sh
# The Host must already be ready and its ACP listener enabled.
dsh --profile pi-tui daemon start
dsh --profile pi-tui daemon status        # look for acp=enabled

# Run your ACP client as a child process and speak ACP v1 over its stdio.
dsh --profile pi-tui acp stdio
~~~

PowerShell:

~~~powershell
dsh --profile pi-tui daemon start
dsh --profile pi-tui daemon status        # look for acp=enabled
dsh --profile pi-tui acp stdio
~~~

Start the bridge from an ACP client that owns its stdin/stdout; do not run it
interactively expecting TUI output. It requires the default trusted Profile to
keep stdout protocol-clean: a user-added profile plugin that writes to stdout
during Profile Boot can contaminate the stream. If the Host is absent, the
listener is disabled or the target is unavailable, the command exits without
starting anything and writes a fixed `ACP_STDIO_*` diagnostic to stderr. The
bridge never auto-starts the Host; run `dsh --profile pi-tui daemon start` and
enable ACP from a connected TUI (`/acp`) or with
`dsh --profile pi-tui acp enable` first.

For contributor-level process, authentication, ACP admission and Client
detach guarantees, see [Host/Client](../architecture/host-client.md),
[daemon process ownership](../architecture/host-daemon.md) and
[ACP listener contract](../architecture/host-acp.md).

## Local ACP v1 SDK client example

This example uses the official `@agentclientprotocol/sdk@1.4.0` client and the authenticated local Host's ACP endpoint. ACP must first be enabled for the target Profile; the listener remains **default OFF** and is enabled only through the explicit runtime control or the profile's next-launch `autoStart` preference. Install the SDK in an **independent Node.js ≥24.9.0 project** and save the example as `acp-client.mjs`. Obtain the endpoint from `dsh --profile pi-tui daemon status`: the `acp-socket=` line is emitted only after the Host positively verifies the listener. Pass that exact value as `ACP_SOCKET`; do not derive an endpoint from the profile directory. Run the example from a directory that the Host Workspace Controller will admit; an available model and credentials are also required.

~~~sh
npm install @agentclientprotocol/sdk@1.4.0
dsh --profile pi-tui daemon status
ACP_SOCKET=/path/to/verified/acp.sock \
ACP_MCP_COMMAND=/absolute/path/to/a/trusted-stdio-mcp-server \
node acp-client.mjs
~~~

This is a **local** IPC endpoint (Unix socket on Linux/macOS, Named Pipe on
Windows), not a network listener. The same `node:net` client example connects to
the Windows pipe address unchanged. PowerShell:

~~~powershell
$env:ACP_SOCKET='\\.\pipe\dsh-pi-tui-acp-<scopeId>'
$env:ACP_MCP_COMMAND='C:\absolute\path\to\a\trusted-stdio-mcp-server.exe'
node acp-client.mjs
~~~

An ACP `session/new|resume|load.mcpServers` stdio declaration starts that
absolute executable as the Host's own user for the Session. Treat it as running
a local command: use only your own same-user, explicitly enabled ACP endpoint and
a server you trust. A standard Streamable HTTP declaration uses the explicit
`type: "http"` form instead, for example:

~~~js
const httpServers = [{
  name: 'http-tools',
  type: 'http',
  url: 'https://mcp.example.test/mcp',
  headers: [{ name: 'Authorization', value: 'Bearer <your-token>' }],
}]
~~~

This is an MCP HTTP endpoint, not the local ACP transport (which remains a
same-user local Unix socket or Windows Named Pipe). Use the endpoint you actually trust and its final URL;
header values are real credentials and must not be shared in screenshots,
logs or diagnostics. Legacy SSE remains unsupported because no official DSH
transport exists.

The Host accepts at most four stdio/HTTP servers per Session in aggregate,
rejects relative commands, malformed arguments/environment, malformed HTTP
URLs/headers and duplicate normalized names, and rejects unadvertised
transports before any Host effect. A stdio child uses the exact Session cwd;
an HTTP-only declaration does not need a stdio child cwd (the ACP request's own
cwd still has its normal Session/Workspace meaning). The declaration is
never saved in the Profile or Host-wide MCP settings. Omit `ACP_MCP_COMMAND`
(and any HTTP declaration) to create a Session with no MCP server. HTTP follows
the official provider's normal redirect and error behavior; arbitrary
non-`Authorization` headers are not guaranteed to be stripped on a cross-origin
redirect and upstream error text is not guaranteed to be fully redacted once a
server returns it. This is the same accepted upstream limitation described in
[the ACP contract](../architecture/host-acp.md#host-owned-local-acp-v1-front-door-unix-socket).

```js
// acp-client.mjs — run from an independent Node.js client project
import { connect } from 'node:net'
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'

const path = process.env.ACP_SOCKET
if (path === undefined || path === '') {
  throw new Error('ACP_SOCKET must name the verified acp-socket endpoint from `dsh --profile pi-tui daemon status`')
}

const socket = connect(path)
await new Promise((resolve, reject) => {
  socket.once('connect', resolve)
  socket.once('error', reject)
})
const app = acp.client({ name: 'local-acp-example' })
  .onNotification(acp.methods.client.session.update, ({ params }) => {
    console.log(JSON.stringify(params.update))
  })
const connection = app.connect(acp.ndJsonStream(Writable.toWeb(socket), Readable.toWeb(socket)))
try {
  await connection.agent.request(acp.methods.agent.initialize, {
    protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {},
  })
  const mcpServers = process.env.ACP_MCP_COMMAND === undefined
    ? []
    : [{ name: 'local-tools', command: process.env.ACP_MCP_COMMAND, args: [], env: [] }]
  const first = await connection.agent.request(acp.methods.agent.session.new, {
    cwd: process.cwd(), mcpServers,
  })
  try {
    const second = await connection.agent.request(acp.methods.agent.session.new, {
      cwd: process.cwd(), mcpServers,
    })
    try {
      for (const [name, sessionId] of [['first', first.sessionId], ['second', second.sessionId]]) {
        const result = await connection.agent.request(acp.methods.agent.session.prompt, {
          sessionId, prompt: [{ type: 'text', text: `Hello from ${name}` }],
        })
        console.log(`${name} stopReason:`, result.stopReason)
      }
    } finally {
      await connection.agent.request(acp.methods.agent.session.close, { sessionId: second.sessionId })
    }
  } finally {
    await connection.agent.request(acp.methods.agent.session.close, { sessionId: first.sessionId })
  }
} finally {
  connection.close()
  socket.destroy()
}
```

To borrow an existing Session, use `session.resume({ sessionId, cwd, mcpServers })` instead of `session.new`; a resume always uses the Session's original Host cwd for any stdio MCP child (an HTTP-only declaration does not use the cwd), and a different request cwd only produces a redacted diagnostic. One ACP connection may borrow up to eight Session Views, while an individual Session permits only one ACP View at a time; concurrent TUI views are unaffected. `session.close` detaches its exact view without deleting the shared Host Session, and closing an unknown or inactive Session is an idempotent success with no Host side effect. When a TUI turn is still using an MCP tool, the close returns `{}` after detaching only the ACP View: the Agent, Session and MCP lease/transport remain alive until their real Host terminal facts settle, then the Host retires the exact MCP lease. A second ACP View cannot attach that Session while an unconfirmed cleanup keeps the lease fenced. The Host's live ACP status and the next-launch auto-start preference are separate controls.
