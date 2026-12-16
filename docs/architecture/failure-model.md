# Async failure & cancellation model

This contract prevents fire-and-forget work in the TUI from leaking unhandled rejections, corrupting terminal output, or misclassifying failures as cancellations. Source authorities live in `src/runtime/process/`.

## Diagnostics sink (`src/runtime/process/diagnostics.ts`)

- Structured diagnostics write to the configured log sink (default file mode `0600` under POSIX umask; explicit paths keep their permissions).
- Persisted records are never replayed.
- Diagnostics never write raw bytes to a renderer/editor-owned terminal. A record that cannot be persisted (logging disabled, I/O error) is dropped without throwing.

## Detached tasks (`src/runtime/process/tasks.ts`)

- **Rule: never use a bare `void somePromise()`.** Every detached async task enters through the managed task helpers, passing a synchronous task factory `() => Promise<T>`.
- **Why a synchronous factory:** ownership actions (e.g. `Ctrl+G` `stop()`, single-flight latches) must take effect synchronously before the first `await` yields.

## The failure phases are distinct (core invariant)

1. **Primary task failure** is always logged as an ERROR and routed to `onError` — **never** reclassified as a cancellation, even if the task was aborted or superseded concurrently.
2. **Handler / cleanup failure** (`onError` / `onCancel` / `finally` throwing) is routed to the `${label} handler failed` sink, is never re-classified or repeated, and produces zero unhandled rejections.
3. Thrown values are never mutated.

## Error observation (`src/runtime/process/errors.ts`)

- Error formatting/observation is total: hostile thrown values (Proxy, throwing getters, broken `toString`) can never cause an error observer or task chain to reject.
- Honest boundary: a hostile getter that spawns a stray `void Promise.reject(...)` as a side effect of `toString()` is outside the contract.

## Lifecycle roots are equally total

- Process startup, shutdown, and teardown paths must never leak unhandled rejections.
- The Client entry's fatal owners each report through the single Client fatal writer; the body catch does not double-report.
- Client teardown releases its local reference and reports failure without taking ownership of Host persistence.

## Host fork settlement

Write/fork operations settle into one of four explicit outcomes (see [concurrency.md](./concurrency.md)):
- `committed`: Host accepted and persisted/executed the mutation.
- `rejected`: Host refused before mutation (safe to restore draft or surface error).
- `cancelled`: Explicitly aborted before admission.
- `indeterminate`: Transport/process outcome cannot be proven — **never retried automatically**, and never claimed as committed or rejected.

## Where the contract is wired in

- Surface and submenu actions route through the injected `runOwned` boundary (`TuiAppEvents.runOwned`, `SubmenuDeps.runOwned`) — never local bare `void`.
- Single-flight operations (such as external editor launch) clear their ownership latch in the outermost `finally` so a `stop()`/`start()` throw can never leave the UI stuck.

## The bare-`void` allowlist and static guard

Any intentional exception to the no-bare-`void` rule must carry an explicit `allowlist` comment and be permitted by the static guard in [test/architecture/runner-rules.vitest.ts](../../test/architecture/runner-rules.vitest.ts).

## Operation identity: text equality is NOT operation identity

- Draft restoration, queue reconciliation, and failure handling identify operations by unique operation/request identity (`requestId` / `rpcId` / token), **never by text equality**.
- Two distinct submissions with identical text that both fail or become stale must both restore/reconcile independently.
