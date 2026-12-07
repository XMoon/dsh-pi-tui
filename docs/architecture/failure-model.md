# Async failure & cancellation model

This is the contract that keeps the TUI's fire-and-forget work from leaking
unhandled rejections or misclassifying cancellations. It exists because a
bare `void somePromise()` in this codebase means the failure either crashes
nothing (silent), escapes to nowhere (unhandled rejection), or gets
misreported as a cancellation when it was a real failure.

## Diagnostics sink (`src/runtime/process/diagnostics.ts`)

`ctx.logger` is invisible in this process (no exporter), so the TUI's own
diagnostics go to a ROLE-SCOPED log file and, while the process has no
protected interactive terminal scope, to stderr:

```text
$DSH_HOME/logs/pi-tui-runtime/direct/runtime-<pid>.log
$DSH_HOME/logs/pi-tui-runtime/client/runtime-<pid>.log
$DSH_HOME/logs/pi-tui-runtime/host/runtime-<pid>.log
```

Direct and its in-process Host are `direct`; a Split surface Client process is
`client`; an explicit Host-only debug sink is `host`. `DSH_PI_TUI_LOG` names
one exact path (no role suffix); `off` or an empty value disables the ordinary
file; `DSH_PI_TUI_LOG_LEVEL` keeps its debug/info/warn/error parsing and the
`info` default. The file is LAZY: construction creates nothing, and the first
record at or above the file level creates the directory and appends. The role
default is owner-only `0600` (POSIX umask applies); an explicit path keeps its
original open-permission semantics. A failed write terminates that sink and
leaves one sink-loss record. Keep new lifecycle logging in diag, not just
ctx.logger — a log line that only goes to ctx.logger is a log line that never
exists here. Records that are persisted are never replayed.

While the real fd 2 is a TTY, the Direct runner and the Split surface Client
own ONE process diagnostic scope (shared across ESM/HMR generations):
`console.warn`/`console.error` — including third-party packages such as the
official connection notice — are appended to the same role file instead of the
renderer/editor-owned terminal. A record that cannot be persisted (log off,
filtered, write failure, disposed sink) is retained in ONE bounded process-wide
pending buffer (64 KiB total; ordinary/profile records capped at 48 KiB; 4 KiB
per record, UTF-8 safe and marked on truncation) and written once, through the
original descriptor, after the LAST real owner releases the terminal. The configured
`DSH_PI_TUI_LOG_LEVEL` is resolved once when the scope is created and filters
ordinary console/borrowed records; opt-in profile records are the only explicit
bypass. A real external editor child that inherited the terminal borrows the
same scope for its lifetime, so a retired app generation cannot flush
underneath it. An unproven terminal release gives the fence ONE meaning: the
protected TTY stays fenced until the process terminates, pending
physical-terminal delivery/replay is discarded, eligible ordinary file records
continue, and a legitimate redirected fd keeps its immediate output. The
registered runner disposer is the sole owner of the runner's diagnostic lease;
a fatal catch that still owns the pre-registration lease settles it, while a
transferred lease is settled only by that disposer after the complete teardown.
A legitimate stderr redirect is not intercepted: it keeps immediate stderr
output and normal file records. The Direct fatal line carries one explicit
terminal report flag so the real failure is still visible after a successful
file write. The Split Client entry keeps its single controlled human reporter.
Opt-in profile lines (search, scroll, transcript) use the same protection but
bypass the ordinary file level, and keep their original writer when no
protected terminal exists. The narrow
non-TTY model-listing tag special case in `src/startup.ts` remains only for a
legitimate fd-2 redirect; the interactive Direct path no longer installs it.

The Daemon surface Client is a separate process and owns a SEPARATE fatal
diagnostics contract (`src/app/remote-process/client-fatal-diagnostics.ts`).
A real surface fatal attempts one private incident artifact at
`$DSH_HOME/logs/pi-tui-client/startup-*.log` (disabled by `DSH_PI_TUI_LOG=off`
or an empty value). POSIX uses directory `0700` / file `0600`; Windows creates
its private directory with a protected owner-only DACL and verifies the file's
inherited ACL before writing any payload. Windows product-owned objects must
satisfy the [shared private-object policy](./host-client.md#split-process-local-host-transport).
The user's shared `logs` parent is never chmodded or ACL-rewritten; on Windows
it may be a user-chosen junction/symlink resolving to an ordinary directory.
The artifact contains bounded, redacted error details and cause chains, not a
shareable report: arbitrary secrets cannot be guaranteed redacted. It is never
created on successful start. The terminal receives one controlled Client line
and a locator or explicit disabled/unavailable diagnostic.
A diagnostic IO failure is best effort: it never replaces the primary error,
changes its exit code or adds a second stop. The role-scoped runtime log above
is not this incident file, and neither is the Host daemon's own log.

## Detached tasks (`src/runtime/process/tasks.ts`)

Rule: **never a bare `void somePromise()`**. Two entries, both taking a TASK
FACTORY that is invoked SYNCHRONOUSLY before the helper returns:

- `runDetached(label, () => task, opts)` — work with no result consumer;
  cancellation is DEBUG, other failure is WARN, with notification for a
  task-classified recoverable failure.
- `runOwned(label, () => task, { isCancellation?, onResult, onCancel, onError })`
  — result-consuming work, with the distinct failure phases below.

Why a synchronous factory: ownership actions (e.g. Ctrl+G's `stop()`) take
effect immediately, and a synchronous throw is converted to a rejection and
classified like any other failure — nothing escapes classification.

## The failure phases are distinct (the core trap)

For `runOwned`:

1. **TASK phase** (factory throw / task rejection) — classifies
   cancellations using the error shape (`isCancellation`,
   `cancellationError(...)`) plus the task-local `isCancellation` predicate
   (use it when only the task knows it was cancelled:
   `() => localSignal.aborted`, `() => this.disposed`). Records DEBUG for
   cancellations, ERROR for failures.
2. **`onResult`** is the RESULT CONSUMER. Its sync/async failure is a
   PRIMARY failure — ERROR + `onError`, **never a cancellation**, regardless
   of error shape (even an AbortError) or task-local state, because the task
   already settled.
3. **`onCancel` / `onError`** are TERMINAL side-effect handlers and the
   task-local classifier. Their own sync/async failures land exactly once in
   the `${label} handler failed` sink, are never re-classified or repeated,
   and produce zero unhandled rejections. Thrown values are never mutated,
   including primitives, null and frozen errors.

## Error observation (`src/runtime/process/errors.ts`)

Error observation is SYNC-TOTAL: describing any legal thrown value (hostile
Proxy/getter/coercion) can never make a chain reject. Honest limit: an
observer that spawns its OWN detached async work while being observed (e.g.
`void Promise.reject(...)` inside `toString`) is OUTSIDE the contract — do
not describe this module as a strict "any legal value, zero side effects"
guarantee.

## Lifecycle roots are equally total

Startup and exit (`src/index.ts` root catch, `src/app/bootstrap/exit.ts`) protect every
step individually (diag, cleanup, hint, exit), so no throw can skip
teardown or leak a rejection. The Client entry's three existing fatal owners
(the outer pre-entry catch, the body catch and the single `stop` coordinator)
each report through the one Client fatal writer; the body catch does not report
when the stop coordinator already owns the failure, so one fatal writes one
file and one terminal line. The Direct owned-session retirement
(`src/runtime/direct/owned-session-retirement.ts`) is equally total: every
phase failure is recorded and the remaining phases still run. Which phases
run depends on the retirement MODE (the mode orders live in
`docs/architecture/concurrency.md`): a live-Host transition executes the
explicit durable flush before the dispose, while shutdown/HMR/parked
retirements rely on DSH's close/drain settlement and run no explicit flush —
a hostile rejection can never skip the remaining phases of either mode,
least of all the handle dispose.

## Host fork settlement

`/fork` and `/rewind` separate Host publication from local navigation:

- `rejected` means no child was published and the current surface remains;
- `published-with-error` carries an authoritative child id when publication
  succeeded but follow-up addressing or workspace work failed;
- `indeterminate` means the result is not knowable and is never retried;
- `forked` is a known published child, while `superseded` means a newer local
  navigation owns the visible surface.

Navigation supersession is not Host cancellation. A published Direct child
that is not selected is parked in the runner-owned owner pool and can later be
claimed by `/sessions`; teardown retires every still-parked owner exactly once.
Remote uses one official `ClientSessions.fork()` call and preserves a known
published identity rather than issuing a second attempt.

## Where the contract is wired in

- Owned callbacks do CORRECTNESS FIRST (draft restore, card settle,
  controller release) and best-effort formatting/notify afterwards, all
  through the shared `safeErrorMessage`.
- UI-layer modules receive the owned entry by injection
  (`TuiAppEvents.runOwned`, `SubmenuDeps.runOwned`) — never their own bare
  `void`.
- The external-editor hook is a BOUND pair in `TuiAppEvents`:
  `openExternalEditor` requires `runOwned` (type union + constructor check),
  and the launch is SINGLE-FLIGHT with the ownership latch cleared in the
  outermost `finally` — a `stop`/`start` throw can never leave it stuck.

## The bare-`void` allowlist (and its static guard)

The ONLY bare-`void` exceptions are the task helpers' own terminal sinks and
explicitly allowed startup/exit lifecycle roots, which carry a same-line
`allowlist` comment. The [static guard](../../test/app/rules.test.ts) detects
common single-line discards; it is not a substitute for review or type-aware
floating-promise detection.

## Operation identity: text equality is NOT operation identity

Draft restore deduplication once compared `current === submitted` text and
`endsWith` suffixes to make "restore the same draft twice" idempotent. That
text-level dedup silently dropped one of TWO INDEPENDENT operations that
happen to carry the same text: two separate Ctrl+S submits of the same
string that both fail/stale must both restore their drafts, because each
corresponds to exactly one user operation. Content-based dedup is only safe
for idempotence of the SAME operation retried — identify operations by the
capture-then-write identity the runner actually checks (the CAPTURED agent
object plus the session generation via `sessionUnchanged`; a full steer also
re-validates the queue snapshot), never by text equality. Test with a second
identical draft plus a third different draft typed mid-failure.
