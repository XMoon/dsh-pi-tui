/**
 * The session ownership seams consumed by the session layer (A2 §3.3).
 *
 * These types are CONSUMER-owned (`app/session`): a backend implements them,
 * and `app/session` never sees an `Agent` or an `AgentHandle`. Identity is
 * always the opaque `SessionOwnerRef`.
 *
 * The retirement semantics below are the ones the OFFICIAL session lifecycle
 * requires (the DSH session-close order); a backend adapter maps them onto its
 * own implementation. They must not be reshaped to mirror what the Direct
 * backend happens to do internally.
 * @module @xmoon76/dsh-pi-tui/app/session/owner-access
 */

import type { SessionHandle } from '../../runtime/session-lifecycle-port.ts'
import type { WriteOutcome } from '../../runtime/session-writer-port.ts'
import type { SessionOwnerRef } from './subject.ts'

/** A backend's implementation of the opaque owner mapping. */
export interface SessionOwnerAccess {
  /** Resolve the opaque owner of one lifecycle handle (backend-side mapping). */
  fromHandle(handle: SessionHandle): SessionOwnerRef | undefined
  /** The session id of one registered opaque owner (throws when unknown). */
  sessionId(owner: SessionOwnerRef): string
  /** The backend's stable completion identity for one owner. */
  completionIdentity(owner: SessionOwnerRef): string | undefined
}

/** One contained retirement failure. `phase` is a BACKEND-defined diagnostic
 *  label (the consumer only prints it); it is never a cross-backend contract. */
export interface SessionRetirementFailure {
  readonly phase: string
  readonly error: string
}

/** The retirement outcome: every contained failure, never a throw, plus the
 *  SEMANTIC fact the surface acts on. */
export interface SessionRetirementReport {
  readonly failures: readonly SessionRetirementFailure[]
  /** The failure that means the latest events may not be persisted, if any. */
  readonly durabilityFailure: SessionRetirementFailure | undefined
}

/**
 * The owner retirement the session layer needs: release the Client retained
 * reference and support explicit user Stop (`cancel` + `whenIdleOrAbort`).
 * Ordinary Client navigation detaches the Client view without stopping the
 * Host Turn.
 */
export interface SessionOwnerRetirement {
  /** Await the owner's quiescence and report which condition ended the wait:
   *  `true` when `signal` aborted first, `false` when the EXACT owner was
   *  OBSERVED settling by itself, and `'unobservable'` when the exact owner
   *  generation can no longer be observed (a replaced/retired Remote binding or
   *  a changed Connection generation). `'unobservable'` is NOT proof of idle
   *  and must never be consumed as one. */
  whenIdleOrAbort(
    owner: SessionOwnerRef,
    signal: AbortSignal,
  ): Promise<boolean | 'unobservable'>
  /** ONE-SHOT user cancel of this EXACT owner's current work, preserving its
   *  pending inbox (the Busy Esc / Stop semantic). The backend addresses the
   *  captured owner generation itself and returns the shared write settlement —
   *  only `committed` means the backend accepted the cancel; a stale/gone
   *  generation is `cancelled`, a proven refusal is `rejected`, and an
   *  unproven carrier failure is `indeterminate` (never retried). */
  cancel(owner: SessionOwnerRef): Promise<WriteOutcome<undefined>>
  /** Release the exact Client reference for this owner. */
  retire(owner: SessionOwnerRef, mode: 'transition' | 'shutdown'): Promise<SessionRetirementReport>
}
