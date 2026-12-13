/**
 * The typed archive admission refusal and its truthful user-visible notices.
 *
 * A new write intent (prompt, queue mutation, title, model/preset, Host
 * command, shell execution) is admitted through `SessionRuntime.withWriter`,
 * which refuses it when the live archive view proves the Session archived, or
 * cannot prove it unarchived (`SessionArchivedAdmissionError`, this module).
 * The archive refusal is a PROVEN pre-dispatch refusal — never a generic
 * command failure and never a retry — so every caller settles it the same way:
 * keep the exact draft/media, say why, dispatch nothing.
 *
 * @module @xmoon76/dsh-pi-tui/app/session/archive-admission
 */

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
