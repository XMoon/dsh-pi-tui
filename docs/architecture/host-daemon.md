# Profile-scoped Host daemon and management contract

This document owns the Profile-scoped Host process manager, Host startup environment, Host log emission, and Daemon/Web/ACP headless CLI contracts. Host/Client locality, backend selection, and Client detach remain in [host-client.md](./host-client.md). User-facing daemon setup lives in [../user/daemon.md](../user/daemon.md).

## Profile-scoped Host process manager

- One Host daemon instance is scoped to one DSH Profile.
- **OS supervision separation**: Optional OS service-manager integration (Linux `systemd --user`, macOS `launchd` LaunchAgent, Windows login task) governs **only** OS process supervision — never Host business services, wire carrier semantics, or Session/Writer authority.
- **Windows login task isolation**: The Windows login task is never queried or mutated implicitly by ordinary `status`/`start`/`stop`/`restart` commands unless explicitly managing OS supervision.

## Host startup environment

- When starting a detached Host daemon on POSIX (Linux/macOS), the launcher captures a clean, deterministic login/PATH environment so tools spawned by the Host resolve consistently even when launched under a minimal OS supervisor (`systemd`/`launchd`).
- Client processes and native Windows paths never run the POSIX login-environment probe.
- Candidate PATH entries are deduplicated without silently inventing nonexistent directories.

## Host log emission contract

- The Host log writer writes structured records to the profile's daemon log sink and **never filters, parses, or rewrites record content**.
- Clean shutdown after successful cleanup records a normal stop without dumping raw transport frames or secrets.
- Daemon startup/management failures surface actionable exit codes and stderr diagnostics without corrupting machine-readable stdout modes.

## Daemon management commands

- `dsh-pi-tui daemon <status|start|stop|restart|logs|port|...>` operates strictly on the target Profile's Host daemon.
- **Terminal independence**: Current terminal state (TTY vs. non-TTY, dimensions, active TUI) never selects, blocks, or redirects a management command.
- Management verbs never launch an interactive TUI, create a Session, or load Client UI artifacts.
- `daemon port [auto|0|<port>]` reads or saves the next-cold-start Host HTTP port policy through the official Profile ConfigEditor. It never starts, restarts, stops, or connects to a Host and never changes manager definitions. Saving rejects shared home-patch or temporary `--patch` overlay overrides without writing; an existing advanced `webserver` config override is reported as `port=overridden` / `port-source=webserver` and is never rewritten.
- Every authenticated ready `daemon status` appends `bind-host=<actual>` (the actual bound address literal; IPv6 is printed bare, after `acp-socket` and before `port=<actual>`) and then `port=<actual>` as the final line. No other Host state prints either line; config-only `daemon port` output never presents the policy as a live listener. Start/restart failures retain their existing exit classes and conditional guidance to inspect `daemon status` / `daemon logs` before changing the port policy or restarting explicitly.

### Headless Web CLI

- `dsh-pi-tui web ...` manages/queries the Host's official Web frontend headlessly: it never resolves a Client UI artifact, opens a TUI, or creates a Session.
- Uses the same Host readiness/liveness authority as `daemon status`.
- **Fail-closed exit code**: A missing, dead, or unverifiable Host exits with status **`3`**.

### Headless Remote CLI

- `dsh-pi-tui remote status` and `remote link` query the running Host headlessly: they skip the interactive TTY prerequisite and never start a Host, Client, TUI or Session.
- `remote status` reports the live reachability, listen origin and bound address/port, `publicUrl`, `trustedHosts`, `advertisedBaseUrl`, webserver override state, plaintext non-loopback HTTP warning, `publicUrl` trust warning, LAN auto-port advisory and the restart reminder. It never contains a token or URL query.
- `remote link` prints only the official authenticated login URL for the frozen `advertisedBaseUrl`. It works with `/web` OFF; `web url` and `web open` still require `/web` ON.
- A missing, dead or unverifiable Host exits **`3`**. Parent/root `--session`, `--continue`, `--preset` and `--relogin` flags are rejected with exit **`2`**.

### Headless ACP CLI

- `dsh-pi-tui acp ...` runs on the same headless launcher path and never resolves a Client UI artifact or opens a TUI.
- **Clean stdio invariant**: The ACP stdio bridge is a pure machine-protocol channel; management/bridge code must **never** write human-readable text, banners, or logs to `stdout` (which would corrupt JSON-RPC framing).
- Local ACP v1 wire semantics live in [host-acp.md](./host-acp.md).
