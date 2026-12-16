# Concurrency, writer admission, and detach contract

This document owns the cross-process and in-process concurrency boundaries, writer serialization, generation fencing, and Client detach/teardown ordering. For exact types and implementations, read `src/app/**` and `src/runtime/**`.

## Two-layer ownership model

Concurrency safety is split into two distinct layers that must never be conflated:

1. **Cross-process / Host layer (DSH)**: `SessionHandle` + `SessionWriteLease` serialize mutations to a durable Session across processes and clients.
2. **In-process / Client-App layer**: `SessionTransitionGate`, `SessionOperationBarrier`, and monotonic session/epoch generations fence async callbacks so stale completions from a previous session, turn, or view can never mutate current UI state.

## Writer admission vs. control path

- **Single no-yield writer (`SessionRuntime.withWriter`)**: All session-mutating operations acquire the single writer admission synchronously without yielding prior to admission. Concurrent mutators are serialized or rejected according to the active barrier; no second writer queue may be invented.
- **Control path (`runControl`)**: Stop/abort/interrupt commands enter through the control path rather than waiting behind a blocked writer, so the user can always interrupt an active Turn.
- **Guard-free submit entry**: Composer submission does not pre-check an unauthoritative local "busy" cache to silently drop input; it hands the attempt to the authoritative admission/queue path so Host acceptance rules remain the single source of truth.

## Write outcomes (`WriteOutcome`)

Every session or settings write settles into a four-state union:

| Outcome | Meaning | Required caller behavior |
| --- | --- | --- |
| `committed` | Host accepted and settled the write. | Advance UI state (and clear draft only if the acceptance callback fired; see [surfaces.md](./surfaces.md)). |
| `rejected` | Host refused the write before mutation. | Surface error; safe to retain/restore draft. |
| `cancelled` | Caller/barrier cancelled before admission. | Clean up local pending state without error noise. |
| `indeterminate` | Settlement could not be observed (e.g. disconnect/timeout mid-flight). | **Never auto-retry**, never claim success, never silently discard draft without surfacing uncertainty. |

## Generation fencing & currentness

- Every async read, refresh, or callback captures the current session/workspace/epoch generation at dispatch and re-validates it on settlement before mutating state.
- A stale completion is dropped silently (never applied to a newer session or surface revision).
- Disposing an owner advances/invalidates its epoch so in-flight work cannot resurrect state into a destroyed component.

## Client detach scopes

Client detachment is **never** a Host Turn cancellation. All four detach scopes leave any running Host Turn/Agent alive:

1. **Navigation detach** (switching sessions, `/new`, opening another session): detaches the Client's live view from the old session without aborting its Host Turn.
2. **Surface revision detach** (remounting surface or switching renderer view): detaches old listeners while preserving Host session lifetime.
3. **Client exit** (`exit` / `SIGINT` / `SIGTERM`): tears down the Client cleanly; a Split-mode Daemon Host and its active Turns keep running.
4. **Transport / connection loss**: marks the Client disconnected and settles in-flight writes as `indeterminate` without cancelling Host execution.

## Runner teardown order & live-TUI slot

- Teardown executes strictly in order: **surface → retirement → transport**.
- Disposal is **non-truncating**: every stage runs in `finally` even if an earlier stage throws, routing secondary errors to diagnostics (see [failure-model.md](./failure-model.md)).
- Process-level live-TUI admission is **fail-closed**: only one active interactive TUI slot may own the terminal per process, and failure to acquire or release it cleanly never leaves raw terminal modes or stray listeners attached.
