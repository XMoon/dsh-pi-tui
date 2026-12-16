# Local ACP v1 Host front-door contract

This document owns the Host-owned local Agent Client Protocol (ACP) v1 front door and its stdio bridge. It does **not** define a second Host, Agent, Session, or Writer — those authorities remain in [host-client.md](./host-client.md) and [concurrency.md](./concurrency.md). Implementation lives in `src/app/remote-process/local-acp-*.ts`, `src/app/remote-process/acp-stdio-entry.ts`, and `src/app/host/features/acp-access.ts`.

## Trusted-profile ACP stdio bridge

- Connects an external ACP client over `stdin`/`stdout` to the authenticated local Host's ACP front door for the selected Profile.
- **Target authority**: Resolves the endpoint through the existing authenticated Host/ACP authority; it **never** auto-starts a rogue Host or bypasses Profile authentication.
- `stdout` carries strictly JSON-RPC frames; human diagnostics go to `stderr` or the log sink only.

## Host-owned local ACP v1 front door (Unix socket)

- Exposed over one owner-only Unix domain socket on Linux/macOS and the **same** contract over one local Named Pipe on native Windows.
- Bound to the Host seat and Ready commit lifecycle: it is never a package export, a second Host, or an independent Session store.
- Enforces bounded connections and bounded session views per connection.

## Official session facts on the stable v1 wire

- Projects official DSH session facts onto the stable ACP v1 wire without importing private DSH persistence or re-implementing ACLs.
- **Commands, native Skills & manual compaction**: Published as a name-sorted display catalog (metadata only, never execution authority). Unsupported command names fail explicitly and never fall through to an arbitrary prompt or shell call.
- **`session/list`**: Answers from the authorized roster and **never** creates a View or mutates session state. Only rows with a provable standard absolute `cwd` are emitted.
- **`session/load` vs. `session/resume`**: Both obey the single-View-per-Session rule and at-most-one `resolveAgent` resume. Before any notification is emitted, `seq` must be strictly increasing and committed blocks remain immutable.
- **Same-connection reattach**: May refresh an existing attached View only when the held claim matches the exact live Agent/Session identity; it never spawns a duplicate Host seat.
- **Client system prompt append**: Frozen per connection at session lifecycle establishment. `override` and all unsupported modes are rejected with JSON-RPC `-32602` (invalid params) without widening the raw frame; omitted and `null` are equivalent.
- **Session-scoped error classes**: Empty `sessionId` is malformed params (`-32602`), never guessed by the Host. Non-empty unknown/inactive `sessionId` reports its exact session error class without triggering unintended Host side effects.
- **Read-only projections**: Auxiliary projections (e.g. todo/plan checklist) are strictly read-only — they never become an answer to an ACP `session/prompt`, and reset to `null` at each `turn/start` (retaining the finished checklist on `turn/end`).
