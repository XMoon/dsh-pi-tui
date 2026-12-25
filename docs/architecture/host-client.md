# Host/client architecture and Daemon contract

This document owns the long-lived Host/Client boundary: locality, semantic-port composition, Split-process transport invariants, Host vs. Client settings/feature authorities, currentness rules, and qualification tiers. Exact wire schemas, port interfaces, and implementations live in `src/runtime/**` and `src/app/**`.

## Locality

| Owner | Authoritative responsibilities |
| --- | --- |
| **Host-owned** | Agent, Session, subagents, jobs, tools, LLM/provider/model catalog, skills, agent presets, persistence, session search, approval/question authority, Host workspace/filesystem (`@file`, delivered files), MCP server manager, Plugin Manager packages/profiles, schedules, Agent Team/Workflow state, credentials & DeepSeek Account. |
| **Client-owned** | Mounted TUI/TSP surface, composer draft, local display disclosure (Compact/Full/Focus), overlays/focus, keybindings, local terminal sanitization, Client-local `./tui` extension UI slots. |

Load-bearing rules:
- **The Client process cwd/filesystem is never the Host workspace.** `@` file queries and delivered-file reads resolve against a live Host Session; the sessionless empty state issues no Host file discovery and never falls back to a Client cwd or path guess.
- **No leaked Host objects**: Host service instances, Cordis Context, Agent/Session handles, and raw persistence never cross the Host/Client boundary.

## Semantic ports and composition

- Each domain defines its own narrow typed semantic port in `src/runtime/**` — **never a `TuiBackend` god object**.
- **Acceptance authority**: A `committed` write outcome is **never** by itself draft-clear authority unless the explicit acceptance callback fired; an adapter that omits the callback cannot silently clear the user's composer draft.
- The former in-process composition is retired from `src/**` into a test-only carrier (`test/support/m3-inprocess/**`) for L5/L6 Remote tests; production imports and published bundle inclusion are forbidden.

## Public backend selection

- **Daemon is the sole public interactive backend** (Linux, macOS, and Windows native x64 local fixed-NTFS paths). `DSH_PI_TUI_BACKEND` unset or `daemon` selects it; `direct` is refused as `retired-backend` (fail-closed), and empty or other values fail closed. Never reintroduce a Direct runtime, fallback, compat layer, backend editor, automatic onboarding, `--backend` CLI flag, or `wire-local` alias.
- The daemon supervisor spawns one foreground Client (`dist/local-client.mjs`) and owns no Host: the Client authenticates/ensures the Profile Host itself, and the launcher never calls `ensureLocalHost`, binds a Host seat, or creates a Session/Agent/Writer.
- Under the daemon supervisor, Host-business Loader rows that do not gate on `tuiStartup` (visual tools, job/schedule services) and the `webserver` required entry are conditionally disabled so the short-lived supervisor PID introduces no second Host authority and never trips a required-entry startup failure.

## Split-process local Host transport

- **Kernel admission authority**: Platform-owned — Linux uses abstract `AF_UNIX` sockets; macOS uses owner-only filesystem Unix sockets; Windows uses purpose-derived `Global\` named mutexes with an owner-only DACL plus named pipes.
- **Wire protocol (`dsh-pi-tui/local/3`)**: Required Host/Client wire contract. Handshake requires exact protocol and matching DSH runtime version (older `local/2` is retired).
- **Replacement-Host Client handoff (Linux / macOS, PiTui surface)**: When an explicit Host stop or restart withdraws or replaces the authenticated Host publication, a safe Client may wait boundedly for one different compatible live successor in the same Profile scope and, only when the installed Client advertises the capability, start it as a fresh opener for the same committed Session or sessionless state. It never spawns, stops or restarts a Host; the child re-authenticates the exact successor and reopens from durable state without replaying interrupted work. A crash that leaves the publication in place keeps the existing unresponsive/retry behavior and is not a recovery watchdog. Same-Host manual transfer keeps its existing connected handoff; automatic replacement is unavailable with local unsent content or a reload refusal, on Windows, and on the TSP surface.
- **Daemon TUI main-view occupancy**: Tracks active main-view ownership and automatic `/new` / sessionless first-owner birth facts; it is **not** a second current-Session authority, navigation gate, or persisted store. Local `local/3` occupancy stays keyed by the exact kernel process identity and keeps its PID/handoff contract. Remote Clients obtain a per-root lease from a private authenticated lifecycle stream (`piTuiRemoteClient/open`) over the official mux: the Host generates the random lease id, scopes it to the exact peer object plus the process-stable client id, and invalidates it on stream cancel, socket close, peer disposal or same-scope replacement. Allocation, PromptPresence and CompanionDraft add lease-aware calls over the same Host business state and verify the exact invoking peer object and the currently active lease on every request and after awaits. Lease invalidation clears only wire claim tokens (never a held official reference), a new lease recovers still-held records in sequence, and remote dispose releases occupancy solely through exact lease invalidation without a terminal sync. Presence votes and Draft watcher targets use the same per-window key (`peer:` locally, `lease:` remotely), so two windows behind one cookie-backed peer never share occupancy, votes or acknowledgements. The Client root publishes an immutable `(generation, leaseId)` snapshot: a new authenticated generation opens one lease automatically, and a same-generation logical cancel reopens only on a real acquisition or an explicit presence submit.
- **Remote transport boundary**: The same transport handles a remote Host through a canonical trailing-slash base URL; every HTTP request and WebSocket upgrade must stay on the base origin and pathname prefix (so reverse-proxy subpaths work and `//` or `..` escapes are refused). Cookie material is a root-owned read-only revision source captured once per dispatch. A CURRENT 401/403 is a synchronous fatal that closes all wrappers and sockets with no replay or reconnect; stale cookie-revision or connection-generation failures affect only their own call. Remote readiness verifies `/api/pi-tui.remote-host` against the exact DSH runtime version and the Host instance identity, and fails closed when that instanceId changes across reconnect.
- **Daemon Host HTTP network policy**: The profile's `pi-tui-web-preferences` stores the next cold-start policy: `port` (`auto`, OS-assigned `0`, or strict `1..65535`), a concrete non-wildcard `bindHost` (IPv4/IPv6 literal; wildcard addresses and non-loopback IPv6 zones are refused), an optional `publicUrl` (canonical absolute http(s) root ending in `/`), and explicit `trustedHosts` bare `host[:port]` authorities. `publicUrl` is never auto-added to `trustedHosts`. Each real Host cold start resolves the two-axis policy once: the listen axis freezes `webserver.config.{host,port}` into its private cold-start overlay unless an existing advanced `webserver` config override owns the listener (which is never rewritten), while `publicUrl` and `trustedHosts` stay effective even then. `auto` probes the product default `3081` on the configured `bindHost` and falls back to `0` only for address-in-use (or Windows `EACCES`); `EADDRNOTAVAIL` and other probe failures fail startup and never fall back to loopback or `0`. Configuration edits never migrate a running listener. The official `webServer.getOrigin()` and authenticated Host identity remain the sole actual-origin authority: `daemon port` reports policy only (and is not blocked by a malformed network field) and authenticated ready `daemon status` reports the actual `bind-host=<actual>` and `port=<actual>`. The frozen advertised base feeds the owner-only login link and `GET /api/pi-tui.remote-host`.
- OS supervision and daemon CLI are owned by [host-daemon.md](./host-daemon.md); the local ACP v1 front door is owned by [host-acp.md](./host-acp.md).

## Host-owned authorities over the Split wire

- **Host composition**: The Host Profile's Loader is the composition authority for official Host business services (`src/app/host/pi-tui-host-runtime-owner.ts`); Client entries hold no root Host business teardown authority.
- **Companion draft relay**: The private `piTuiCompanionDraft` endpoint is an Owner-only, bounded, non-persistent Host relay from a Side companion to live main-Client watchers. The main Client remains the sole Composer draft authority: the Host never stores draft text, a companion claims insertion only after an explicit `'inserted'` acknowledgement for its request, and refusal, timeout, unavailable/older Host, or an oversized quote falls back to the companion's local clipboard with an honest notice. Watch frames carry the Host deadline so an expired delivery is never inserted; an acknowledgement arriving after the deadline is ignored. `local/3` stays backward compatible when the optional endpoint is absent.
- **Companion panel relay**: Plugged-in panel frames cross an Owner-only, bounded, non-persistent Host relay between the main Client and a companion renderer. The main Client remains the sole plugin execution authority and the companion process loads no plugin code; the Host keeps no plugin state beyond in-flight view frames and persists nothing. When the Host lacks the capability or refuses a channel open, the main Client falls back to fullscreen.
- **Sessionless Host discovery and completion (retired on the Client)**: The Client issues no workspace-scoped `piTuiFileReferences/listWorkspace` or `piTuiHostUserShell/completeWorkspace` requests; selecting a Host Workspace immediately binds a real blank Session. Those Host endpoints remain only for `local/3` cross-build compatibility.
- **Sessionless default-model write (retired on the Client)**: The Client performs no sessionless default-model save; `/model` requires a live Session. The Owner-only Host `piTuiDefaultModel/saveSelection` endpoint remains only for `local/3` cross-build compatibility.
- **Canonical TUI preferences & migration**: Single-sourced through the official Settings authority; Remote clients read/write typed descriptors over the Settings wire, never local shadow files.
- **Per-Turn TUI prompt policy**: A same-Session fact frozen **once per Turn** until `turn/end` clears it; sessionless views never receive per-Turn prompt policy sections.
- **Typed settings sub-domains** (subagent, agent-loop, shell-execution, session-log, saved preset default, per-package extension config): Consumers address typed semantic sub-domains, never raw namespaces or JSON paths. Reset is always the official field `unset` (never `set(inherited)`). Unobservable write settlement is `outcome-unconfirmed` / `indeterminate`, never claimed as success. Unavailable/unreadable settings report explicit status rather than fabricated defaults.
- **Official Web frontend**: Availability follows the shipped official Client dependency closure, including the official `device-hub`, `ui-device-info` and `remote-connection` rows (the `webApp`-dependent `remote-connection` row enables after the SPA runtime and withdraws before it). Web ON/OFF and profile recomposition never touch the always-on `authentication-token` login peers. Auth links/tokens are generated only for explicit user actions (Open Browser / Copy Link / Remote login) and never stored in logs or preferences; `publicUrl` is the advertised base while `trustedHosts` remains an explicit authorization decision.
- **MCP server management & Plugin Manager**: Single Host manager per Profile. Client UI never invents catalog/bundle facts or mutates profile files directly.
- **Credentials & DeepSeek Account**: Provider-native auth, stored credential records, and exact-Session approval/sandbox policy cross the wire through dedicated typed ports; raw secrets never appear in diagnostics or generic config reads.
- **Session artifacts & history**: Official Markdown export (`formatSessionMarkdown`), archive reads, delivered-file reads, accepted input-history search, Host Schedules, Agent Team boards, and Workflow terminal-state (`tool-workflow/*`) are all Host-owned read/write authorities.

## Client composition, Session references and the real surface

- **Client-local external `./tui` loading**: Loads through the Client's existing official Cordis Loader with awaited Fiber cleanup; a bare module resolver is never a lifecycle authority.
- **Session references**: Client surfaces hold typed Session references and generation fences, never live Host handles.
- **Client detach & surface revisions**: Detaching a Client, switching sessions, or remounting the surface never cancels a running Host Turn (see [concurrency.md](./concurrency.md)). Pending Host interactions (approvals/questions) remain Host-owned until settled or explicitly cancelled.

## Currentness, operation ownership and request ids

- Every mutation carries a unique request/operation ID (`requestId` / `rpcId`). Text equality is never operation identity.
- Responses and async projections are fenced by monotonic session/surface/authority generations; stale results are dropped silently.
- Terminal status and request-zone metadata reflect the authoritative Host projection — never inferred from local timer heuristics or visual adjacency.

## Coupling and architecture gates

Architecture tests under `test/architecture/**` and `pnpm gate:boundary` / `pnpm gate:architecture` enforce port boundaries, zero Host-service leaks into `src/tui/**`, and no retired in-process/Direct imports in `src/**`.

## Qualification tiers

Verification claims must match the tier actually exercised (see also [../guides/testing.md](../guides/testing.md)):

| Tier | What it proves | Cannot claim |
| --- | --- | --- |
| **Unit / contract** | Pure domain logic, port contracts, failure/generation invariants. | Real cross-process socket/pipe transport or terminal rendering. |
| **Split-process Vitest E2E** | Real Host + Client processes over `local/3` wire, detach, restart, and business flows. | Real OS service manager (`systemd`/`launchd`) or physical terminal GUI rendering. |
| **Fresh single-package smoke** | Built tarball/install boots and runs cleanly outside the monorepo workspace. | Full feature matrix. |
| **Live terminal / tmux / Tern pane** | Real terminal emulator rendering, focus, mouse, and visual geometry. | Generalizing across unmeasured terminal builds. |
