/**
 * The ordinary session-switch transaction — the canonical ordering shared by
 * /new and `/sessions` switch/resume:
 *
 * ```text
 * 1. ALL TUI-owned preflight (preset/composition/stale checks — BEFORE the
 *    DSH boundary, so failures abort with ZERO side effects)
 * 2. create/resume — a rejection is NEVER retried (no same-ID recovery):
 *    the old session stays current and the user may retry
 * 3. COMMIT — a synchronous critical section (generation bump, live
 *    replacement)
 * 4. RETIRE — release the replaced Client reference, then initialize the
 *    committed target's live surface and catalog without waiting for Host
 *    idle. Child surface/catalog work is best-effort and the committed child
 *    always stands.
 * ```
 *
 * The caller holds the transition gate and the barrier admission (`freeze →
 * currentness → admitted-writer drain`) before this module's phases run.
 *
 * The DSH SessionWriteLease (kernel flock) is the ONLY cross-process writer
 * authority, so the transaction performs no TUI-side lock bookkeeping: the
 * TUI's physical owner.lock / lease / cooling / PINNED stack is removed
 * legacy. `isDurablePublished` and the publication taxonomy are GONE: a
 * post-DSH rejection is never unlocked, never retried, never fallen back —
 * the old session simply stays current.
 * @module @xmoon76/dsh-pi-tui/app/session/transition
 */

import { safeErrorMessage } from '../../runtime/process/errors.ts'
import type { LiveSessionScope } from './scope.ts'

/** Post-commit readiness summary produced by one transition's real hydrate and
 *  live-catalog seams. Never a second global state machine. */
export interface TransitionReadinessSummary {
  readonly hydrateReady: boolean
  readonly catalogReady: boolean
  readonly failures: readonly string[]
}

/** The settled outcome of a transition. A failure carries the RAW abort so a
 *  caller can read a machine-readable cause (e.g. a `LifecycleError` with
 *  `ownership: "superseded"` or a published Session identity) instead of only
 *  a formatted message. */
export type TransitionOutcome<T> =
  | {
    ok: true
    next: T
    ownerReplaced?: boolean
    degraded?: boolean
    committedScope?: LiveSessionScope
    readiness?: TransitionReadinessSummary
  }
  | { ok: false; message: string; error?: unknown }

/** The caller-owned transition steps. */
export interface TransitionSteps<T> {
  /** The child's identity when the caller knows it before create. Remote
   * explicit New intentionally omits it: the Host's returned identity is the
   * only committed target. */
  target: { id?: string; header?: { cwd?: string } }
  /** ALL TUI-owned preflight — runs BEFORE the DSH boundary. A throw
   * aborts with zero side effects. */
  prepare?: () => Promise<void> | void
  /** Actual-id handoff only: revalidate the original operation at the
   *  synchronous pre-map commit boundary. Never re-capture a newer scope. */
  isCommitCurrent?: () => boolean
  /** Called synchronously right after the new owner is published into the
   *  ownership core, before any post-commit await (hydrate/catalog). */
  onPublished?: () => void
  /** Create or resume the child. A rejection is NEVER retried: the old
   * session stays current and the caller may retry. */
  create: () => Promise<T>
}

/** The narrow host surface the orchestration drives. */
export interface TransitionHost<T> {
  /** Synchronous COMMIT: generation bump, live replacement. */
  commit(next: T): void
  /** Async teardown AFTER the commit: release the replaced Client reference
   * then initialize the committed target's surface/catalog. Every failure is
   * recorded; the committed child always stands. */
  retireOld(next: T): Promise<void>
  /** Record one phase failure (the host owns the diagnostics sink). */
  recordFailure(phase: string, error: unknown): void
}

/** Run one session transition in the canonical order. Must be called inside
 * the session-transition gate by the caller (the single-writer rule). */
export async function runTransitionTo<T>(
  host: TransitionHost<T>,
  steps: TransitionSteps<T>,
): Promise<TransitionOutcome<T>> {
  // Phase 1 — ALL TUI-owned preflight, BEFORE the DSH boundary: a failure
  // aborts with zero side effects.
  if (steps.prepare !== undefined) {
    try {
      await steps.prepare()
    } catch (error) {
      host.recordFailure('prepare', error)
      return { ok: false, message: `transition failed: ${safeErrorMessage(error)}`, error }
    }
  }
  // Phase 2 — create/resume. A rejection is NEVER retried (no same-ID
  // recovery): the old session stays current and the caller may retry.
  let next: T
  try {
    next = await steps.create()
  } catch (error) {
    host.recordFailure('create', error)
    return { ok: false, message: `transition failed: ${safeErrorMessage(error)}`, error }
  }
  // Phase 3 — COMMIT: a synchronous critical section, no awaits.
  host.commit(next)
  // Phase 4 — RETIRE: release the replaced Client reference, then initialize
  // the committed target's surface/catalog; failures are recorded.
  try {
    await host.retireOld(next)
  } catch (error) {
    host.recordFailure('retire', error)
  }
  return { ok: true, next }
}
