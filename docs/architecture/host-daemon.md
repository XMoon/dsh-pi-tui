# Profile-scoped Host daemon and management contract

This document owns the profile-scoped Host process-manager and administrative
daemon-command lifecycle. The canonical Host/Client locality, semantic ports,
backend selection and Client detach contract remain in
[host-client.md](./host-client.md). Do not duplicate that authority here.

## Profile-scoped Host process manager

The basic daemon is an independent Host process. A public `daemon` cold start
that finds no reusable authenticated Host brings one up without requiring any
system service manager. Manager facts govern only OS supervision, never Host
business services, the carrier or Session/Writer authority. Linux supports
optional systemd user supervision with native enablement default-off; macOS supports an explicit user-level launchd LaunchAgent. Windows keeps
the independent process and adds an explicit login-only Task Scheduler task;
that task is not Host supervision and never restarts the Host after an abnormal
exit. The supported platform domain, kernel seats,
authenticated carrier and attachment lifetime are defined by
[the Host transport contract](./host-client.md#split-process-local-host-transport).
The [daemon management commands](#daemon-management-commands) own the platform
verb and exit contracts. ACP ingress remains owned by [host-acp.md](./host-acp.md).

- **Manager vs. authentication authority.** The manager answers "how is the Host
  OS process supervised", never "is a Host ready". When a live Host is already
  reusable it is authenticated and reused before any manager work; the manager
  never replaces, adopts, kills or migrates a live Host (including a compatible
  different build or one without a product service definition). Readiness requires
  the full
  [authenticated Host identity handshake](./host-client.md#split-process-local-host-transport),
  not a manager observation.
  A systemd `ActiveState=active` / `systemctl start` returning 0, or a launchd
  job whose `launchctl print` reports `state = running` / `kickstart` returning
  0, is only a submitted request, never `Ready`. A native
  `UnitFileState=enabled` is an install-state fact, not Host readiness, proof of
  automatic startup or permission to stop the Host; `enable`/`disable` submit
  one native request and do not start, stop or rewrite a definition.
- **Windows is process-only, plus an explicit login-only task.** Its Host seat
  follows the Host transport contract above; its separate admin seat and
  per-instance stop Event follow the management contract below. The one native
  Scheduled Task is only a logon-start request: it is never a
  supervision/readiness authority, never creates `manager=task-scheduler`, and
  never restarts a Host. `daemon install --autostart` registers it and
  `daemon uninstall` queries the exact task; no other Windows management verb
  (`status`, `start`, `stop`, `restart`, `logs`) queries it.
- **The installed service definition is the ONLY manager-IO admission.** A
  public cold start first authenticates and reuses a live Host. Only when it
  must start one does it inspect whether THIS Profile has an installed service
  definition: no unit/plist (or no user-manager directory) means an immediate
  detached Host spawn with no user-manager probe and no
  `systemctl`/`launchctl` invocation at all, so a missing, broken or absent
  user manager cannot affect the basic daemon. An installed Linux unit must be
  loaded by the real manager with this Profile's identity metadata and
  canonical `FragmentPath`. Existing definitions are executed as written:
  `install`, `start` and `restart` never rewrite their bytes or drop-ins and
  never perform historical generated-entry/build migration. Linux user edits
  require the user to run `systemctl --user daemon-reload`. The unit is then
  started through exactly one `systemctl --user start <verified-name>`. An installed macOS LaunchAgent must
  be loaded by the real `gui/<uid>` launchd domain with this Profile's metadata,
  this Profile's binding (`DSH_HOME` and `SPLIT_PROCESS_PROFILE`), and a printed source file that
  is the canonical target of the exact plist path; it is started through
  `bootstrap` (only when not loaded) plus, only while the loaded job stays
  provably PID-less idle, one `kickstart`; an already submitted native start is
  left to the authenticated readiness wait. Managed start/restart
  does not preflight the current CLI package root, Node or `dist` against the
  user's command: the manager executes the real definition and the authenticated
  Host proves the result. A manager error, an unloaded service, a foreign source
  or a conflicting loaded definition is a
  hard `HOST_MANAGER_START_FAILED` /
  `HOST_MANAGER_UNIT_CONFLICT` and never degrades to a detached process.
- **Public vs. internal start boundary.** Only the real public surface launch —
  a strictly-decoded public Client launch envelope with no internal exact-id
  handoff — requests the public start (`hostStartPolicy: 'public'`). Internal
  qualification/peer/manual surface launches and the Client reexec handoff keep
  the exact historic detached process path and never consider a user service
  definition.
- **User-owned unit identity.** The systemd user unit belongs to the user. Its
  identity is the exact profile unit name
  (`dsh-pi-tui@<slug>-<scope prefix>.service`), `X-DshPiTuiOwner`, the FULL
  `X-DshPiTuiScopeId`, and the running manager's canonical `FragmentPath`
  matching the canonical target of that profile unit path. The target must be a
  readable regular file; an existing legal unit and a user-created symlink to
  such a target are supported. On both platforms fresh definitions write only
  the Owner marker and full ScopeId (plus the macOS Label). Existing same-scope
  definitions may retain retired `X-DshPiTuiProfileIdentity` and
  `X-DshPiTuiInstallBuild`; their presence, absence and values are ignored, their
  bytes are kept, and the current CLI manages them as-is. An older CLI may reject
  definitions generated without those retired fields. The user's installer
  layout is not judged: an
  existing unit/account directory may be 0755/0775, a
  legal directory symlink, a shared package store or a root-owned system install.
  Runtime directives — including `ExecStart`, `WorkingDirectory`, `Environment`,
  `Restart`, `ExecStartPre`, `ExecStop` and drop-ins — belong to the user and
  systemd and are not unit identity requirements. Host authentication and
  `MainPID` still prove readiness and supervision separately.
- **Explicit installation and reuse.** `daemon install` is the ONLY path that
  writes a unit. It requires a genuinely reachable systemd user manager, proven
  by a real bounded `systemctl --user` request BEFORE any write. The target is
  the fixed `<account-home>/.config/systemd/user`; it is NOT required to appear
  in the pre-write `UnitPath`, because systemd omits a still-empty directory
  from that property. A FRESH unit name is also checked against the LIVE manager
  first: when the manager already runs this exact unit name from another
  existing file (a foreign service), the install refuses before any write or
  reload. Only a cached `FragmentPath` that is definitively missing (ENOENT —
  an obsolete cache of a removed file) may be reloaded away; an inaccessible or
  otherwise unresolvable loaded source stays refused. The initial definition is
  created atomically as 0600 with no-overwrite, uses only the actual
  Node/entry/official-anchor facts, stable-entry mapping and minimal official
  environment anchors needed to render and launch it, and carries no token,
  Cookie, secret, one-shot backend selector or qualification injection. A fresh default unit carries
   `[Install] WantedBy=default.target`, but `install` never enables it: native
   enablement stays default-off until an explicit `daemon enable`. Unrelated
  `dist` payload and retired build metadata are not install admission. It is
  never enabled, started, stopped or restarted. A fresh unit launches the stable
  LEXICAL Profile entry
  (`<profile>/node_modules/@xmoon76/dsh-pi-tui/dist/local-host.mjs`) after
  proving that path resolves to the current official install, so the generated
  file does not freeze a physical package-store path. A same-identity unit is
  reused without restoring runtime defaults and without being rewritten. A FRESHLY created unit always gets exactly one
  `daemon-reload` BEFORE any cached `LoadState`/`FragmentPath` check (even when
  the manager still caches an older definition at the same path), so a later
  `start` cannot dispatch a stale `ExecStart`. Only the post-reload
  `LoadState`/`FragmentPath` proves the load. A rejected reload, failed
  verification, `not-found` or foreign `FragmentPath` requires rollback of
  exactly the file this install created; a failed rollback is reported as
  failure, never silent reuse or removal of a replacement. An existing loaded
  same-identity unit is not
  reloaded on reinstall, while an existing verified unit the manager has not
  loaded gets that one reload before `FragmentPath` verification. A foreign
  identity or mismatched canonical `FragmentPath` is
  `HOST_MANAGER_UNIT_CONFLICT` and is never overwritten. Installing a unit
  beside a running independent Host does not migrate it: the Host keeps running
  and is still `manager=process`.
- **User-owned macOS LaunchAgent identity.** The LaunchAgent belongs to the
  user. Its identity is the exact label `com.xmoon.dsh-pi-tui.<scope-prefix>`
  and the regular, non-symlink file
  `<account-home>/Library/LaunchAgents/<label>.plist`; the file must carry
  `X-DshPiTuiOwner`, the FULL `X-DshPiTuiScopeId` and the current file
  `(dev,ino,content)`. The account home is the OS account
  home, never `$HOME`/`DSH_HOME`. A live job is attributed only when
  `launchctl print` reports a `LaunchAgent` whose `path` is the canonical
  target of that exact file, whose profile binding (`DSH_HOME` and
  `SPLIT_PROCESS_PROFILE`) matches the installed Profile, and — when a live
  Host exists beside it — whose real `pid` equals the live Host PID;
  `SPLIT_PROCESS_DSH_ANCHOR` belongs to startup configuration, not LaunchAgent
  ownership.
  The program/arguments, working directory, stdout/stderr sinks, `RunAtLoad`,
  `KeepAlive`, triggers, umask and any extra environment keys are the user's
  own launchd configuration and are executed as written; they are not identity
  requirements. Every mutating transition re-proves the captured file identity
  and, when a live Host is named, the loaded job PID immediately before the
  manager call: a changed file or job is refused before bootstrap, kickstart,
  bootout or unlink. The default job is created with `RunAtLoad=false` and
  `KeepAlive=false`: installation never enables login startup and launchd never
  auto-restarts the Host after a crash. A FRESH definition installed with the
  explicit `daemon install --autostart` opt-in instead carries
  `RunAtLoad=true` and `KeepAlive={SuccessfulExit=false}`, so launchd — not the
  product — owns the login-time start, the initial load-start, abnormal-exit
  restart, throttling and any user override; the product never rewrites those
  keys in an existing definition. The two private launchd logs are the
  DEFAULT sinks; a stopped/unloaded plist does not govern an independent Host.
- **Explicit macOS installation and reuse.** `daemon install` is the ONLY path
  that writes this Profile's LaunchAgent service definition, atomically as 0600
  and never overwriting an existing file; it requires a queryable `gui/<uid>`
  domain and a same-label job
  that is not loaded from another source, and it never `bootstrap`s,
  `kickstart`s, enables or restarts a job, or migrates a running independent
  Host. Only a FRESH definition requested with `--autostart` prepares this
  Profile's private runtime scope and the two default log sinks before the
  definition is published, because the login-startup job cannot create them
  itself; a plain install and every existing-definition reuse create no scope.
  A fresh `--autostart` install is still install-only: it does not load or start
  the Host now, and reusing an existing definition with the flag preserves its
  bytes and adds one stderr note instead of changing its policy.
  A FRESH plist names the stable lexical
  entry `<profileDir>/node_modules/@xmoon76/dsh-pi-tui/dist/local-host.mjs`,
  which survives an official profile package upgrade; the resolver proves that
  named entry resolves to the very same physical Host entry the official
  profile facts name and that the nearest manifest above it is this installed
  product package. An existing same-identity plist is reused byte-for-byte; a
  foreign identity, symlink, other scope/profile or foreign loaded job is
  refused. `daemon start` proves the captured file identity and the profile launch
  binding (`DSH_HOME` and `SPLIT_PROCESS_PROFILE`) before any `bootstrap`, then executes the user's
  launchd configuration as written: a custom program that never becomes a real
  authenticated Host fails truthfully with no detached fallback, and no user
  runtime directive is defaulted or rewritten. A verified loaded-but-IDLE job
  (`not running`, no PID) is unloaded and re-bootstrapped from the CURRENT
  on-disk plist before it is started, so an off-disk user edit is the definition
  launchd executes. A real PID or launchd's own `spawn scheduled` transition is
  already a submitted start request: it is left to the authenticated readiness
  wait and never booted out, re-bootstrapped or kickstarted again, while any
  other unconfirmed state is refused. `daemon install` never migrates or
  rewrites a plist.
  `daemon uninstall` removes only that verified
  plist and, when the job is loaded from it, `bootout`s only that verified job
  after proving manager settlement and captured kernel terminal exit before
  unlinking; a PID mismatch or an active job beside an independent Host is
  refused. It keeps the private logs, Sessions, Workspace and credentials, and
  leaves a running independent Host untouched.
- **Stop/log ownership.** An independent Host writes its private `host.log` and
  has no periodic auto-restart. A supervised Host restarts only per its own
  configured native policy — the LaunchAgent's `KeepAlive` and the systemd
  unit's `Restart` — which is independent of login enablement and of whether
  this product generated the definition. Host stop remains
  the Host's own `runProfile` shutdown owner; the manager only sends the OS
  signal (`systemctl stop` or a verified `launchctl bootout`), and a Client
  exit/crash never stops the Host. A verified loaded LaunchAgent without an
  authenticated Host record (`running` with a real PID, PID-less
  `spawn scheduled`, or `not running` without a PID) remains explicitly
  manageable by `stop`, `restart`, and `uninstall`: synchronous final-query and
  kernel-identity capture proves process exit before completion, replacement
  start, or plist removal, without claiming an interrupted live Session when
  no running PID was present.

## Host startup environment

The real Linux/macOS Host entry performs ONE startup environment bootstrap
before the official profile boot snapshots `process.env`: it appends the
common user and platform tool directories that already exist (the user home's
`.local/bin` and `bin`, the mise/asdf shims, the Cargo/Go/Volta/Bun/pnpm
directories and the platform package-manager plus system directories) to the
PATH inherited from the OS manager or the detached launcher. The inherited PATH
keeps its exact bytes and order, so an explicitly configured service PATH keeps
precedence and a same-name system tool may win; only `process.env.PATH`
changes, no shell, Client or Profile environment is imported, and the service
definition, manager identity and other environment variables are untouched.
`DSH_PI_TUI_HOST_PATH_MODE=inherit` in the ACTUAL Host environment disables the
augmentation completely; unset or `augment` is the default, and any other value
is a fixed startup failure. The bootstrap runs once on a Linux/macOS Host cold
start (systemd, launchd, detached and internal process qualification); Direct,
Client and Windows paths never run it, and a candidate directory that appears
later requires a Host restart to be adopted.

## Host log emission contract

The Host process owns the bytes written to its stdout/stderr sinks; `daemon
logs` only reads, bounds and sanitizes fixed diagnostic sources (see the logs
bullet below) and never filters, parses or rewrites record content.

- By default a Host writes a SMALL human-readable production stream: one
  `dsh-pi-tui host: ready (profile=<profile>, pid=<pid>)` line at Ready, one
  line for a startup failure, cleanup failure, warning or warning/error
  diagnostic, one line when Web or ACP autostart becomes enabled, and one line
  when the Host stopped after a successful cleanup. It never writes the raw
  qualification entry records (`m4a0` JSONL), the complete
  `services`/`ownerEntries`/`entries` readiness snapshot or internal control
  receipts to the user-visible log.
- `DSH_PI_TUI_ENTRY_RECORDS=1` in the ACTUAL Host process environment restores
  the complete original JSONL record stream on stdout: one JSON object per
  line, the original fields and order, no additional human lines. It is read
  once when the module loads and affects only a newly started process; it is
  not a Profile setting, management command or runtime toggle, and a `dsh
  daemon start`/`logs` CLI environment is not automatically the Host
  environment of a systemd unit or launchd job.
- A record written through an explicitly provided sink always receives the
  original record unchanged, regardless of the switch. That channel carries
  structural tests, the real surface Client's private `0600` record file and
  business injection probes.
- The default never silences a real startup or cleanup failure: its concise
  line carries the existing phase/code/step and bounded single-line error text
  (never a stack). The log is an explanation only; the Host business owner
  still decides readiness, the failure exit code and whether to stop or
  restart.

## Daemon management commands

`dsh --profile pi-tui daemon status|start|stop|restart|logs|install|uninstall|enable|disable` is the ONE
public management grammar. It is nested under the existing command, needs no
interactive TTY, and operates on the official `profileContext` Profile alone: the
`DSH_PI_TUI_BACKEND` environment value, the persisted `tui-startup.backend` value
and the current terminal state never select, block or redirect a management
command. A management command publishes one typed intent to the same
`tuiDaemonStartup` service and the same launcher row; it resolves no Client
artifact, opens no Direct/Remote TUI, creates no Session/Agent/Writer and starts
no Host unless `start`/`restart` asks for one. `status`, `start`, `stop`,
`restart` and `logs` are supported on Linux, macOS and Windows. Linux attributes
OS supervision through the verified systemd user unit; macOS attributes it
through an explicit user-level launchd LaunchAgent when this Profile has one
installed, and otherwise manages the independent Host process. Windows has no
service manager: every verified Host is `manager=process`; plain `install` is
unsupported before any scope or manager work (exit 3), while
`install --autostart` registers one explicit login-only Task Scheduler task and
`uninstall` removes it. `enable`/`disable` remain unsupported on every non-Linux
platform. The Windows login task is never queried by `status`/`start`/`stop`/
`restart`/`logs`; only Task Scheduler owns that logon-start request. Linux
`enable`/`disable` act on this Profile's already installed, manager-verified unit
through one native `systemctl --user enable|disable` call; they neither
start/stop a Host nor create or rewrite a definition, and require an existing
owned unit (exit 3 otherwise). Neither POSIX platform requires a service manager
for the basic daemon. `daemon install --autostart` is a fresh-definition option
on macOS (launchd login + failure recovery) and Windows (login-only); on every
other platform it is refused as unsupported (exit 3, empty stdout) before any
scope, admin-seat or manager IO, and the Linux install-then-`enable` split
remains the only systemd startup opt-in. On macOS the
supported domain is the current user's `gui/<uid>` domain: system LaunchDaemons,
`sudo`, login items and automatic `enable`/`disable` are not used. `--help`
provides neither startup service.

The exit and error taxonomy is fixed: `0` success (including a confirmed
`stopped`, an idempotent stop and an uninstall with no owned unit), `2` CLI usage,
`3` unsupported platform or identity/ownership refusal, `4` manager/OS failure or
an unavailable log source, `5` busy/timeout/transition-uncertain. Errors print
`dsh-pi-tui daemon: <STABLE_CODE>: <sanitized reason>`; raw Error text, command
argv, absolute private paths, Cookies, tokens and Host URLs never reach
stdout/stderr.

Success output is verb-scoped. A warm `start` that reuses an authenticated
compatible Host prints exactly five newline-terminated lines, in order:
`profile=<sanitized name>`, `host=ready`, `compatibility=compatible`,
`pid=<authenticated pid>` and `instance=<original 8-character prefix>`; it emits
no other stdout. A successful `install` prints exactly `profile=<sanitized name>`
and `unit=<verified unit/label>` (Windows: `task=<full deterministic task
name>`) and no other stdout. An `install --autostart` prints those same two
lines and never claims a startup state; when the definition already exists its
bytes/task are preserved and stdout is unchanged, while one stderr note says the
existing definition was preserved and the flag applies only to a new
installation. A Windows `uninstall` prints `profile=<sanitized name>` and
`task=none`, whether the exact task existed or was removed. A POSIX
`uninstall` prints the honest service-removal block (`profile=<sanitized name>`,
`manager=unmanaged`, `user-manager=not-checked`, `host=unknown`, `unit=none`,
`unit-state=not-found`, `unit-file-state=not-found` on Linux,
`compatibility=unknown`, no `pid`/`instance`), without performing post-removal
Host readiness, HTTP authentication, or current-package metadata queries; run
`daemon status` to observe live Host readiness. A successful Linux
   `enable`/`disable` prints exactly `profile=<sanitized name>`,
   `unit=<verified name>` and `unit-file-state=<actual native state>` and no
   other stdout; a native exit 0 with legacy `static` is reported as `static`,
   not as a claim of automatic startup, and Linger notices are stderr hints
   only. `status`, a cold `start`
and `restart` retain the full status block; `restart` prefixes it with
`previous=` and prints the interruption notice. Non-start verbs (`status`,
`logs`, `stop`, existing-definition `install` reuse, `uninstall`,
`enable`/`disable`) resolve a metadata-free profile scope without requiring
current package resolution or unused runtime version metadata; if `status`
observes a live Host whose `dshVersion` is unavailable, it exits nonzero with
`host=unknown` and `compatibility=unknown` while retaining provable
`manager`/`pid`/`instance` identity when `/connect` succeeds. Warm `start` and
`install` instead emit only the narrow fields they observe; scripts requiring
full diagnostics run `status`. An
`install` reads or authenticates no Host and performs no post-install
Host/status/manager query; only a fresh definition reads current entry/runtime
inputs, and the native adapter verifies its own registration result.

- **Status is a pure read.** The management command performs no Host
  control-plane mutation: it does not create the profile run directory or a
  service definition, does not reload/start/stop the manager, starts no Host, Session, Agent
  or TUI, and writes no credential, setting or job. The surrounding official
  DSH Profile Boot keeps its existing behavior; this contract is about the
  management control plane, not a claim that the whole CLI process is
  write-free. `status` may read the private scope files, query the manager and
  run the official authenticated `/connect` handshake. Its stable `key=value`
  block carries `profile`, `manager`, `user-manager`, `host`, `unit`,
  `unit-state` and `compatibility` (plus a bounded `pid`/`instance` while one
  is live). On Linux the block also carries `unit-file-state=<native
   UnitFileState>`, `not-found` when this Profile has no owned definition and
   `unknown` when the query fails; native tokens such as `static`, `linked` and
   `indirect` are preserved verbatim, never collapsed to a boolean or treated as
   readiness. When the authenticated Host is `ready`, `status` also makes ONE
  read-only observation through the Owner-only `/api/pi-tui.acp-status` route
  and appends `acp=enabled|disabled|unavailable`; `acp-socket=<public local endpoint
  address>` is appended ONLY when that same Host's ACP controller proves
  the listener `enabled`. Every other outcome (no Host, an
  unauthenticated/unreadable/incompatible Host, a failed, invalid or
  foreign-instance response, `changing` or a Host-reported `unavailable`)
  prints `acp=unavailable` and never a guessed `disabled`. The ACP observation
  never changes the manager/Host verdict, stderr or exit code, and none of the
  other management verbs performs it. With no installed service definition the command issues NO manager query and
  reports `user-manager=not-checked`; `user-manager=available|error` only
  describes the real manager query (`systemctl show` or `launchctl print`) of an
  installed service definition, and no absence is inferred or reported as
  `absent`. On macOS the installed fact is the verified LaunchAgent plist: with
  no plist the command never inspects a unit path, resolves a systemd runtime
  directory or invokes `systemctl`/`journalctl`/`launchctl`, and reports
  `user-manager=not-checked`, `unit=none`, `unit-state=not-found`; an
  authenticated live Host is `manager=process` alongside its Host state
  (`host=ready`, or `host=incompatible` when administrative identity succeeds on
  an incompatible Host), and with no live Host (or when authentication fails)
  the macOS status is `manager=unmanaged` (`host=stopped` when stopped). With an owned
  plist it reports `unit=<label>`, the real `launchctl print` outcome as
  `user-manager=available|error`, and `unit-state` as the actual launchd job
  state (`running`, `not-running`, `spawn-scheduled`, `not-found` or `unknown`);
  `manager=launchd` only when the printed source is that plist's canonical
  target, the Profile binding (`DSH_HOME` and `SPLIT_PROCESS_PROFILE`) matches and the real job PID equals the
  authenticated Host PID. A loaded job in flux or a foreign/stale source is
  never attributed and stays fail-closed. On Windows there is no service
  definition or manager query at all: `status` always reports
  `user-manager=not-checked`, `unit=none`, `unit-state=not-found`; an
  authenticated live Host is `manager=process` (`host=ready|incompatible`), and
  no live Host (or unauthenticated Host) is `manager=unmanaged`.
  It never invokes `systemctl` or `launchctl`, and it never queries the Windows
  login task: that task is not a service definition and `unit`/`unit-state`
  stay `none`/`not-found`. The ACP observation is the same authenticated
  `GET /api/pi-tui.acp-status` read as on the other platforms, and an enabled
  listener prints its local Named Pipe address. `manager`
  names the VERIFIED supervision attribution: `systemd` only when the loaded
  unit's `MainPID` equals the authenticated Host PID, `launchd` only when the
  printed job source and Profile binding (`DSH_HOME` and `SPLIT_PROCESS_PROFILE`)
  match and its real PID equals the authenticated Host
  PID, `process` for a verified independent Host (even when a user bus
  exists), otherwise `unmanaged`; it never means "a manager executable exists".
  `unit` is the installed service-definition fact and is independent of
  `manager`. A manager active state or a registry PID is not readiness: a
  supervised but unauthenticated Host is `starting`/`unresponsive`, and an
  unreadable/contradictory state is `unknown`.
  For the systemd manager, an `activating` unit is a Host that may still come up: it is
  reported `starting` (never `stopped`) even before any `MainPID` exists, while
  any other unconfirmed transition (`deactivating`, `reloading`, an unrecognized
  `ActiveState`) beside a live Host keeps the authenticated `host=ready` truth,
  reports `manager=unmanaged` (neither independent-process nor systemd
  supervision is proven), and exits nonzero (the supervisor may retire it
  before any caller acts). An `active`/`activating` unit whose `MainPID` is
  NOT the authenticated Host's PID is an ownership refusal, and an ended unit
  (`inactive`/`failed`) beside a live Host supervises nothing. `MainPID=0` alone
  never proves a Host is stopped.
  A missing Host with no unit conflict is `stopped` and exit 0; manager error,
  unsafe/foreign unit, incompatible protocol/DSH and unverifiable liveness are
  nonzero and are never reported as `stopped`. `compatibility` reports the
  required local wire/runtime compatibility proven by the final Host state:
   `ready` is `compatible`, `incompatible` is `incompatible`, `stopped` and
   `starting` are `none`, and `unresponsive`/`unknown` are `unknown`. It is not an
   installed-bytes comparison or an admission gate, and it does not materialize
   the current build. Logs and the headless Web/ACP controls do not materialize
   the current build.
- **start reuses before it creates.** `start` first performs a Host-only
  observation and reuses an authenticated compatible Host, so a warm start is
  idempotent on the same `instanceId` — including while the user manager is
  erroring: reuse needs no manager, so a manager error never fails that path
  (`status` still reports the same combination nonzero, because its question —
  "is everything confirmed?" — includes the supervisor). That path reads no
  service definition, queries no manager, walks no build, and performs no
  `ensure`, spawn or write. Otherwise it creates only the needed 0700 scope run
  directory (including the private launchd log sinks on macOS) and asks the
  existing `ensureLocalHost({hostStartPolicy:'public'})` to bring one up, then
  waits for authenticated readiness. A cold `start` returns the full status
  block. A manager error never degrades to the process fallback. An actual
  detached start retains the strict actual-build preflight; an independent
  restart completes that preflight before its first stop. An existing physical
  entry is never repaired: if it still runs a Host, the real identity is
  reported; if its package was removed, native start/authentication may fail
  with no detached fallback. A live unauthenticated/incompatible Host is never
  replaced or killed.
- **stop needs proven supervision.** A loaded `active`/`activating`/
  `deactivating`/`reloading` profile unit whose `MainPID` matches the live
  Host (or with no live Host registry) is stopped only through
  `systemctl --user stop <verified-name>`, after synchronous final-query and
  kernel-identity capture, followed by a bounded wait for manager settlement
  (`inactive`/`failed` with `MainPID=0`, or `not-found`) and original-process
  terminal exit; while `deactivating`/`reloading` stay uncertain on `status`,
  explicit management commands still operate on that verified unit. An
  independent authenticated Host — no service definition, a unit reported
  `inactive`/`failed` with `MainPID=0`, an installed but unloaded unit, or a
  plist whose job is not loaded or `not running` without a PID — is stopped
  only by one SIGTERM to the verified original PID after re-authentication,
  re-checking the kernel starttime and the Host entry command shape; no current
  disk entry or installed manifest proof is required, and this routing does not
  depend on whether the machine happens to have systemd. The Linux post-signal
  wait uses the discovery classifier for the original Host: `gone`, a different
  birth, or a same-birth terminal `Z`/`X`/`x` state is stopped; `unknown` remains
  uncertain. It does not wait for an external parent to reap a zombie.
  On macOS the same independent-process branch proves the schema-2 Darwin kernel
  identity instead: after the fresh authenticated handshake one
  `assertRecordedHostKernelIdentityCurrent()` read must prove the SAME kernel
  process, and a `gone`/`different`/`unknown` observation or a replaced registry
  instance is refused with ZERO signals. A loaded macOS LaunchAgent whose printed source and
  profile binding match is stopped only through `launchctl bootout` of that
  verified job after synchronous final-query and kernel-birth capture, followed
  by manager settlement and the bounded kernel-identity wait (even when no Host
  registry exists yet); a PID-less `spawn scheduled` or idle job is cancelled or
  booted out without claiming an interrupted live Session. A stop removes the current loaded job, not the
  installed definition: the verified plist and its login/recovery policy are
  retained, so a later GUI login or load — or an explicit `daemon start` — may
  start the Host again, and the product never disables the user's own launchd
  override. The bounded wait then requires that recorded kernel identity to
  become `gone`/`different`; `unknown` stays uncertainty and is never treated as
  stopped. On Windows an independent authenticated Host is stopped only through
  its exact per-instance native Event: the command opens the recorded PID with
  `PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE`, proves the same token SID
  and creation FILETIME, verifies the instance Event's existing-object private
  boundary, calls `SetEvent` once, and waits on the ORIGINAL held handle to become
  terminal without reopening by PID; it never sends SIGTERM, `taskkill` or
  `TerminateProcess`. A `gone`/`different`/`unknown` observation, a replaced
  registry instance, a
  missing Event or a different process identity is refused without a signal.
  No platform invokes `readLinuxStarttime`/`/proc` or a Linux abstract admin
  seat on macOS, and Windows never invokes a POSIX `/proc`, UID or signal path.
  The Host's existing `SIGTERM` process-lifetime admission (POSIX) or native
  Event admission (Windows) still runs the one official `runProfile`
  `shutdownOwner.shutdown()`; the management command adds no second shutdown
  owner, RPC or SIGKILL.
  No process group and no `pkill`. A live Host beside an active unit with a
  different `MainPID`, a unit in an unrecognized or contradictory state, a foreign
  or wrong-scope unit, or an unreadable manager is refused instead of being
  signalled. A timeout is exit 5
  and never escalates to SIGKILL or claims `stopped`.
- **Authentication or compatibility failure is reported, not auto-recovered.**
  A live Host that fails the Cookie/identity/starttime handshake is
  `unresponsive`; one whose protocol or DSH runtime differs is `incompatible`.
  `daemon status` runs the administrative identity authentication chain for an
  incompatible Host as a read-only diagnosis: when identity proves, it keeps
  `host=incompatible` (never `ready`), truthful `pid`/`instance`, and verified
  supervision (`manager=process` only when proven independent, or
  `manager=systemd`/`launchd` when the active verified unit/job PID matches);
  when identity fails, it reports `host=incompatible` (with authentication
  failure details) and `manager=unmanaged`. Business paths (`start`, ACP/Web,
  Client attach) always refuse an incompatible Host before authentication. An
  explicit `stop`/`restart` can recover an **independent** incompatible Host (no
  owning service definition, or an ended/idle definition with no PID) only when
  both identity authentication and OS kernel currentness succeed, delivering one
  verified POSIX `SIGTERM` (Linux/macOS) or one Windows process handle wait plus
  per-instance Event signal (Windows never uses `SIGTERM` or `/proc`); identity
  or currentness failure refuses without signalling. `restart` starts a new Host
  only after the old instance is confirmed terminal and the scope shows no live
  successor. Both failures are nonzero diagnostics, and the product never
  restarts, stops, rewrites or enables a service definition on its own. An
  explicit `stop`, `restart` or `uninstall` may still act on an already-verified
  current-Profile native service when the manager is available and its
  `MainPID`/printed PID matches the live Host PID (or there is no live registry
  Host), using verified systemd (`active`/`activating`/`deactivating`/
  `reloading`) and launchd (`running`+PID / PID-less `spawn scheduled` / idle)
  routes with synchronous final-query and kernel-identity terminal capture:
  readiness and compatibility are Host
  verdicts, not the service-ownership verdict. Manager inspection or query
  failures, ownership conflicts, or unconfirmed supervision states take
  precedence over Host diagnostics and prevent destructive action; an independent
  target without an authenticated and current identity cannot be stopped.
  A restart still stops the old instance and proves a new authenticated Ready
  instance; a failed recovery reports the real failure. A live-Host typed
  refusal (`LocalScopeError` protocol/DSH/authentication class) prints the
  controlled code, states that the Host was not stopped, and points at `daemon
  status`, `daemon logs` and an explicitly user-chosen `daemon restart` for the
  ACTIVE profile; it never tells the user to signal a PID and never promises
  that recovery will succeed. A Client-local startup failure — for example a
  missing Client dependency — is a different owner: the terminal names the
  controlled Client classification and the private
  `$DSH_HOME/logs/pi-tui-client/startup-*.log` incident file, is not available
  from `daemon logs`, and does not suggest a Host restart. A
  Client-handoff/reexec failure keeps its dedicated expected-Host restore line
  instead: the Host was not stopped or replaced, and the user starts a
  compatible Client manually, because restarting the Host is not the recovery
  for a replaced expected Client instance.
- **restart and uninstall are ONE explicit transition.** `restart` stops, awaits
  a confirmed old-instance exit, and only then starts a new instance; a stop
  that is unknown, failed or still running forbids the start. Both platforms
  execute the owned definition as written: `restart` never rewrites a unit,
  plist or drop-in and attempts no generated-entry/build migration. A fresh
  definition already uses the stable lexical entry, so a normal same-runtime
  adoption needs only an explicit restart. A user-authored command may run
  another compatible build; `compatibility=compatible` does not claim that the
  installed bytes were adopted. On Linux
  and macOS, an explicit `daemon restart` stops the old target, proves its
  kernel identity terminal, checks that no live successor remains in the scope,
  and starts only through the selected verified service definition when one
  exists (failing closed if that definition disappears or breaks, with zero
  detached fallback), then verifies an authenticated Ready Host under the
  expected native manager. A managed restart can stop the old Host and then fail to
  start a new one when the real command or target is broken; there is no
  rollback, retry, fallback or dry-run parser for user-owned directives, and the
  failure is reported through the existing committed/uncertain taxonomy.
   On Linux/macOS an `install` writes and verifies this Profile's service
  definition (plus the fresh `--autostart` scope/log preparation already
  specified above); it never starts, stops, enables or migrates anything, so a
  running independent Host keeps its instance and stays `manager=process`. `uninstall` is idempotent when no service definition is
  installed; it stops only a running verified systemd unit whose `MainPID` matches
  the live Host (or with no conflicting live Host) and only a verified loaded
  LaunchAgent after proving manager and captured kernel terminal before removal.
  On Linux it disables the owned unit natively before removal and unlinks/reloads only when that native disable left a definition in place; native disable is not a Host terminal proof. On macOS it unlinks only this Profile's verified path; any needed Linux reload follows the unlink.
  An existing same-scope definition is uninstallable without reinstalling the
  build that originally generated it.
  An `inactive`/unloaded unit or unloaded plist needs no Host stop: on Linux the
  native disable still runs before any remaining definition is removed; on macOS
  the verified plist is unlinked. An independent running Host is left untouched;
  that successful result claims no interrupted Session. On Windows,
  `install --autostart` is the ONE accepted install (plain `install` is refused
  before scope/seat) and `uninstall` removes only the exact owned Ready/Disabled
  login task; an absent task is idempotent, a running/queued/unknown task exits
  5, a foreign task or a different user's task exits 3, and no Host is read,
  stopped or supervised. The login task is the only persistent definition; it
  never becomes a manager attribution, and `status`/`start`/`stop`/`restart`/
  `logs` never query Task Scheduler. Login enablement and
  `Restart=on-failure` are separate facts: disabling withdraws activation at the
  user manager's default target and does not change the unit's restart policy.
  For a symlink the unlink leaves its source target
  intact; drop-in files and launchd private logs are also retained. It never
  removes the Profile, `DSH_HOME`, Sessions, credentials, `launch.json` or
  another Profile's service, and it never kills an independent Host. A reload
  failure is reported as a failure, never as a completed uninstall. A cold
  `start` never spawns a second Host beside a manager-started one and never
  silently rewrites a user-custom unit or plist. Cold `start`/`restart` exit 0
  requires post-ensure verification of the verified Host identity (fresh
  registry, live kernel identity, expected native manager when a unit/plist was
  targeted, plus a new `instanceId` for `restart`) without issuing a second
  `/connect` roundtrip; detached `start`/`restart` validates
  `dist/local-host.mjs` and materializes the build before creating a scope
  directory or stopping a live predecessor. `stop` needs `host=stopped`
  (confirmed from native termination and fresh registry/kernel process facts
  without runtime compatibility checks); POSIX `uninstall` skips Host/manager
  IO entirely when no owned definition exists, limits host registry/kernel
  identity checks to owned-definition pre-stop fencing, and confirms removal
  directly against the owned file/plist path. Warm
  `start` and `install` instead follow their narrow Host-only and native-adapter
  contracts above. A Ready observation never outranks a supervision/ownership
  failure, and an uninstall whose OS actions committed but whose confirmation
  failed reports the failure (no reinstall, no rollback).
- **logs are fixed historical diagnostics, not current Host attribution.** The
  command reads the canonical scope's `host.log` on every platform. Linux also
  reads the journal selected by the deterministic Profile user-unit name;
  macOS also reads the two fixed private launchd stdout/stderr files. It does
  not discover custom launchd sinks, query a manager, inspect a registry,
  authenticate a Host or materialize the current build. Source labels identify
  only the location; no PID, active state or timestamp proves an instance, and
  log access grants no control permission.
- Each source is bounded and best-effort sanitized before the per-source
  `--lines` display limit. A real source failure adds a short safe warning
  without discarding other readable content; any real content exits 0. Missing
  or empty output is skipped, and no real content is `LOG_SOURCE_UNAVAILABLE`
  / exit 4 with no log section. There is no arbitrary path input, directory
  scan, source history or business side effect.
- Fixed files retain their object boundary: POSIX opens no-follow and
  non-blocking and admits only an opened regular file. Windows relies on OS
  read permission and rejects an identifiable final symlink or non-file before
  an ordinary read. These diagnostic reads do not change private creation,
  writing or credential boundaries.
- **Mutating verbs serialize per Profile, not globally.** `start`, `stop`,
  `restart`, `install`, `uninstall`, `enable` and `disable` hold one short-lived profile-scoped admin
  seat. Linux holds the abstract socket name
  (`\0dsh-pi-tui-admin-<scope prefix>`); macOS holds the existing Darwin `admin`
  `O_EXLOCK` seat file in the account-home seat chain beside the Host singleton
  (`seat-admin-<scopeId>.lock`), claimed through `bindDarwinKernelSeat`;
  Windows holds a separate purpose-derived `Global\` named mutex with the same
  private boundary as the Host seat. `status` and `logs` take no seat and
  create no directory. The kernel releases the claim when the command exits, so
  there is no persistent lock file or second state machine. A second
  concurrent mutating command for the same Profile gets `DAEMON_CONTROL_BUSY`
  and exit 5 before any Host/service mutation; another Profile is unaffected. A
  normal Client cold start keeps its existing Host kernel-singleton semantics
  and takes no admin seat. On macOS `install`/`uninstall` take the same admin
  seat before writing or removing the verified LaunchAgent plist; a plain
  `install` and every `uninstall` create no profile runtime scope — the sole
  exception is a fresh `install --autostart`, which creates the private scope
  and the default log sinks before publishing that plist (see above).
- **Running-work boundary.** `stop`/`restart` are explicit user Host control and
  can interrupt a running Session, accepted Turn, tool or pending Interaction;
  `uninstall` prints the same warning only when it actually stopped a running
  unit, and `install` never prints it. The official Host `runProfile` shutdown
  remains the only shutdown owner and the management command never answers,
  cancels, replays or rolls back a pending business result. The CLI prints a
  stable line that current work may be interrupted and that unsettled writes are
  not replayed automatically.

### Headless Web CLI

`dsh --profile pi-tui web status|enable|disable|url|open` is the ONE headless
Web control grammar. It is nested under the same command, needs no interactive
TTY, publishes one typed `web-control` intent to the same launcher row, and
never resolves a Client artifact, opens a Direct/Remote TUI, creates a
Session/Agent/Writer, replaces a Host or starts a Host. `web` and `web --help`
are pure help and publish no service. The verbs are supported on Linux, macOS
and Windows; `--session`, `--continue` and `--preset` are refused before any
Host probe, in either argument position.

Every verb operates on the official `profileContext` Profile and the current
same-scope authenticated Host only: the read-only scope facts, official
`/connect` Cookie, identity echo and fresh kernel identity are the same local
authority `daemon status` uses. A missing/dead/unverifiable Host exits `3`
with `HOST_NOT_RUNNING` / `HOST_IDENTITY_REFUSED` / `HOST_AUTH_FAILED`; none of
the five verbs starts a Host. `status` prints one `web=<state>` line for any
legal Host state and exits `0`; `enable`/`disable` print the Host-reached state
(`0` only when it matches the request, `4` for a settled `unavailable`, `5`
with `WEB_OUTCOME_UNCONFIRMED` for a still-changing or mismatched state), and a
write whose response is lost is reported as unknown without any automatic
retry. `url` prints exactly one official authenticated URL on stdout and
nothing else; `open` asks the local OS opener on the CLI machine and reports
only `browser=requested`, never that a Browser page loaded. The URL contains
the Host's official launch token: it must be treated as a credential, is never
logged or embedded in diagnostics, and the product offers no automatic expiry
or revocation. The Host's own `PiTuiWebAccess` service remains the only Web
state authority and the only mutation writer.

### Headless ACP CLI

`dsh --profile pi-tui acp status|enable|disable` is the ONE headless ACP
management grammar. The three verbs are nested under the existing `acp`
command, need no interactive TTY, publish one typed `acp-control` intent to the
same launcher row, and never resolve a Client artifact, open a Direct/Remote
TUI, create a Session/Agent/Writer, spawn the ACP stdio adapter, install or
start/stop a Host, or enable a Profile `autoStart`. `acp stdio` remains the
machine protocol bridge and the management verbs never write human text into
that stream; `acp` and `acp --help` are pure help and publish no service. The
verbs are supported on Linux, macOS and Windows; `--session`, `--continue` and
`--preset` are refused before any Host probe, in either argument position.

Every verb operates on the official `profileContext` Profile and the current
same-scope authenticated Host only: the read-only scope facts, official
`/connect` Cookie, identity echo and fresh kernel identity are the same local
authority the Web CLI uses, and no verb starts a Host.

- **Status is a pure read.** `acp status` performs exactly ONE observation
  through the existing Owner-only `GET /api/pi-tui.acp-status` route and
  prints exactly one `acp=enabled|disabled|changing|unavailable` line with exit
  `0`. It never issues a write, never creates the profile run directory and
  never starts a Host. Only a genuine authenticated same-instance answer is
  printed; an old Host without the route, a timeout, a malformed/foreign reply
  or any other unprovable outcome exits `4` with `ACP_CLI_UNAVAILABLE`, an
  empty stdout and never a guessed `disabled`. The observation is independent
  of the compressed `daemon status` summary: `acp status` reports the Host's
  real four-state vocabulary, while `daemon status` keeps its existing
  `enabled|disabled|unavailable` projection.
- **One write, one route.** `acp enable|disable` sends exactly ONE
  authenticated Owner-only `POST /api/pi-tui.acp-control` with the current
  instance id and the requested operation; the Host-entry's ONE ACP runtime
  controller remains the only listener owner. The CLI never connects to the
  public local endpoint, never opens a second controller and never starts a Host.
  Runtime toggling does not rewrite the profile `acp-autostart` preference, does
  not stop the Host/Agent/Session/TUI, and disabling closes existing ACP peers,
  stops accepting new ones and retires the owned endpoint (the POSIX inode or the
  Windows Named Pipe name).
- **Fixed write result contract.** A reply that proves the requested target was
  reached prints `acp=enabled|disabled` and exits `0`. A verified settled
  `unavailable` prints `acp=unavailable` and exits `4` with `ACP_UNAVAILABLE`.
  A reply that proves a `changing` or target-mismatched state prints that actual
  state and exits `5` with `ACP_OUTCOME_UNCONFIRMED`. A deterministic
  pre-dispatch refusal keeps the empty-stdout taxonomy: missing/dead Host exits
  `3` with `HOST_NOT_RUNNING` (the message names the explicit
  `daemon start` next step but never performs it), authentication refusal exits
  `3` with `HOST_AUTH_FAILED`, wrong instance/identity exits `3` with
  `HOST_IDENTITY_REFUSED`, and an unsupported platform, old Host without the
  route, or strict schema/media/method rejection exits `4` with
  `ACP_CLI_UNAVAILABLE`. A lost response, timeout, abort, unverifiable reply or
  Host `503` after dispatch exits `5` with `ACP_OUTCOME_UNCONFIRMED`: the write
  may have committed, the CLI never replays it and never claims it did not
  happen.
- **One-shot ownership.** The ACP management arm uses the existing one-shot
  `DaemonControlRunner` lifecycle: the operation starts only on the real
  cold-ready commit, is aborted by its fiber disposal, settles `appExit` exactly
  once, and maps an unexpected local throw to
  `dsh-pi-tui acp: ACP_CLI_UNAVAILABLE` rather than a daemon/Web/stdio code.
  Every failure line is one stable `dsh-pi-tui acp: <CODE>: <sanitized reason>`
  line; raw Error text, argv, private paths, socket paths, Cookies and Host
  URLs never reach stdout/stderr.
