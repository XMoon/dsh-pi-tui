/**
 * The narrow Client-root Session-allocation port consumed by the Remote
 * `SessionLifecycle`.
 *
 * The Daemon surface Client root owns ONE process-lifetime acquisition state
 * (exact kernel identity, monotonic revision, exact claim tokens and the main
 * reference wrappers they are bound to). The lifecycle adapter asks for ONE
 * acquisition scope per `create`/`open`, performs exactly one private Host
 * allocation/reservation inside it, binds the retained wrapper on success, and
 * ends the scope in a `finally`. This port deliberately cannot create/open a
 * Session, touch a binding, or own a navigation queue: the existing
 * `SessionTransitionGate` remains the ONE navigation admission.
 *
 * A composition without this port is not a Daemon Client: the lifecycle fails
 * closed instead of falling back to a shared `ClientSessions.create`.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/session-allocation-port
 */

import type { MainSurfaceReference } from './session-reference.ts'

/** One successful automatic allocation. */
export interface SessionAllocationGrant {
  /** The ACTUAL Host Session identity to admit through the official catalogue. */
  readonly sessionId: string
  /** The exact claim token (the successful acquisition revision). */
  readonly claimId: number
  /** The candidate this allocation named to the official create, when any.
   *  Correlation only — never proof of the actual created identity. */
  readonly requestedSessionId?: string
}

/** One automatic allocation intent inside an acquisition scope. */
export type SessionAllocationIntent =
  | {
      readonly kind: 'workspace-new'
      readonly workspaceId: string
      readonly agentPreset?: string
      /** Every original eligible blank candidate in original order. */
      readonly candidateIds: readonly string[]
    }
  | {
      readonly kind: 'fresh'
      readonly workspaceId: string
      readonly agentPreset?: string
      /** The pre-generated named fresh identity. */
      readonly sessionId: string
    }

/** One acquisition scope: exactly one private Host acquisition plus the
 *  optional binding of its retained main reference. */
export interface SessionAllocationAcquisition {
  /** Dispatch ONE `allocate`. Does NOT end the scope. */
  allocate(intent: SessionAllocationIntent): Promise<SessionAllocationGrant>
  /** Dispatch ONE `reserve`; `handoff` is only legal for a real reexec child
   *  restore. Does NOT end the scope. */
  reserve(sessionId: string, options?: { readonly handoff?: true }): Promise<SessionAllocationGrant>
  /** Bind the exact retained main reference to the grant. The returned wrapper
   *  keeps the claim in sync on its exact release; it is the wrapper the
   *  application must publish as the Session owner. */
  bind(grant: SessionAllocationGrant, reference: MainSurfaceReference): MainSurfaceReference
  /** Abandon an unbound grant (a failed post-allocation admission). */
  abort(grant?: SessionAllocationGrant): void
  /** End the scope; a coalesced sync may now dispatch. */
  end(): void
}

/** The Client-root allocation port. One instance per Daemon Client process. */
export interface SessionAllocationClientPort {
  /** Enter one acquisition scope. Re-entrant scopes are legal only because the
   *  existing transition gate serializes navigation; sync is held until ALL
   *  scopes end. `signal` is the caller's client-local navigation cancellation
   *  (never serialized). */
  beginAcquisition(signal?: AbortSignal): SessionAllocationAcquisition
  /** Whether this process currently holds a real main-surface claim for the
   *  Session (bound to a retained reference, not merely provisional). */
  hasBoundClaim(sessionId: string): boolean
  /** Keep this Session's real claims for a cross-PID reexec handoff. Returns
   *  false when no bound claim exists (the requester must refuse). */
  holdForHandoff(sessionId: string): boolean
  /** Keep this Session's real claims across a same-PID surface revision. */
  beginRevisionGap(sessionId: string | undefined): void
  /** Release the revision gap holds (the new revision's claims, if any, were
   *  bound in the meantime). */
  endRevisionGap(): void
  /** Root close: stop new scopes and attempt ONE final owned cut while the
   *  transport is still alive. Never fabricates an empty release. */
  dispose(): Promise<void>
}
