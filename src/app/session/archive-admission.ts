/**
 * The archive admission refusal and the ONE classification of the THREE
 * writer-admission refusals.
 *
 * A new write intent (prompt, queue mutation, title, model/preset, Host
 * command, shell execution) is admitted through `SessionRuntime.withWriter`,
 * which refuses it for exactly three distinct reasons:
 *
 * - the captured scope no longer owns the surface (`SessionScopeSupersededError`);
 * - a session transition froze the ordinary writers (`TransitionInProgressError`);
 * - the live archive view proves the Session archived, or cannot prove it
 *   unarchived (`SessionArchivedAdmissionError`, this module).
 *
 * The first two existed before SB-3 and keep their distinct user-visible
 * paths. The archive refusal is a PROVEN pre-dispatch refusal too — never a
 * generic command failure and never a retry — so every caller settles it the
 * same way: keep the exact draft/media, say why, dispatch nothing.
 *
 * @module @xmoon76/dsh-pi-tui/app/session/archive-admission
 */

import { TransitionInProgressError } from './operation-barrier.ts'
import { SessionScopeSupersededError } from './scope.ts'

/** Why a write/answer intent was refused by the archive admission. */
export type SessionArchiveRefusalReason = 'archived' | 'unknown'

/**
 * A new write/answer intent was refused because the Client's live archive
 * view proves the target archived, or cannot prove it unarchived. The typed
 * error lets every caller settle a known refusal instead of reporting a
 * generic failure (and never silently dropping the draft).
 */
export class SessionArchivedAdmissionError extends Error {
  readonly sessionId: string
  readonly reason: SessionArchiveRefusalReason

  constructor(sessionId: string, reason: SessionArchiveRefusalReason) {
    super(reason === 'archived'
      ? `Session ${sessionId} is archived`
      : `Session ${sessionId} archive state is unknown`)
    this.name = 'SessionArchivedAdmissionError'
    this.sessionId = sessionId
    this.reason = reason
  }
}

/** The ONE user-visible wording of an archive admission refusal. */
export function sessionArchivedAdmissionNotice(error: SessionArchivedAdmissionError): string {
  return error.reason === 'archived' ? SESSION_ARCHIVED_NOTICE : SESSION_ARCHIVE_UNKNOWN_NOTICE
}

export const SESSION_ARCHIVED_NOTICE = 'Session archived — resolve or unarchive'
/** The ONE user-visible wording of an unprovable archive state. */
export const SESSION_ARCHIVE_UNKNOWN_NOTICE = 'Session archive state is unknown — reopen the Session to continue'
/** The frozen-transition refusal wording (unchanged pre-SB-3 contract). */
export const SESSION_TRANSITION_NOTICE = 'a session transition is in progress — try again in a moment'
/** The stale-scope refusal wording (unchanged pre-SB-3 contract). */
export const SESSION_STALE_NOTICE = 'the session changed — try again'

/** One classified writer-admission refusal. */
export type SessionAdmissionRefusal =
  | { readonly kind: 'stale'; readonly notice: string }
  | { readonly kind: 'transition'; readonly notice: string }
  | { readonly kind: 'archived'; readonly notice: string }
  | { readonly kind: 'archive-unknown'; readonly notice: string }

/**
 * Classify ONE admission failure. `undefined` means the error is NOT a known
 * writer-admission refusal and keeps its ordinary failure path.
 */
export function sessionAdmissionRefusalOf(error: unknown): SessionAdmissionRefusal | undefined {
  if (error instanceof SessionArchivedAdmissionError) {
    return error.reason === 'archived'
      ? { kind: 'archived', notice: SESSION_ARCHIVED_NOTICE }
      : { kind: 'archive-unknown', notice: SESSION_ARCHIVE_UNKNOWN_NOTICE }
  }
  if (error instanceof SessionScopeSupersededError) {
    return { kind: 'stale', notice: SESSION_STALE_NOTICE }
  }
  if (error instanceof TransitionInProgressError) {
    return { kind: 'transition', notice: SESSION_TRANSITION_NOTICE }
  }
  return undefined
}

/** Whether one error is an archive admission refusal (any reason). */
export function isSessionArchivedAdmissionError(error: unknown): error is SessionArchivedAdmissionError {
  return error instanceof SessionArchivedAdmissionError
}
