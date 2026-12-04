/**
 * Direct selected-Session title write (SB-4B).
 *
 * The ONLY non-current acquisition is a read-only borrow of an exact Agent
 * already owned by this application: the current owner or an entry in the
 * runner's parked-owner pool. The adapter never claims, parks, releases,
 * disposes or resumes; it re-proves the exact registered Agent/Session and the
 * root archive fact in the synchronous dispatch stack, then calls the official
 * `sessionTitle.rename` receiver.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/direct/selected-session-title-direct
 */

import type {
  SelectedSessionTitleAdmission,
  SelectedSessionTitleAdmissionRequest,
  SelectedSessionTitleOutcome,
  SelectedSessionTitlePort,
  SelectedSessionTitleRequest,
} from '../selected-session-title-port.ts'
import { safeErrorMessage } from '../process/errors.ts'

/** The Owner-accepted Direct cold support limit. */
export const DIRECT_OPEN_REQUIRED_NOTICE = 'Open this session before renaming (Direct mode)'
/** A known migration-required target is never implicitly opened or renamed. */
export const DIRECT_TITLE_MIGRATION_NOTICE = 'Open this session to complete migration before renaming'
/** A target with no exact app-owned live owner is not a title writer. */
export const DIRECT_TITLE_UNAVAILABLE_NOTICE = 'Session title unavailable'

/** The minimal exact Agent face the adapter needs. */
export interface DirectSelectedTitleAgentLike {
  readonly session: { readonly id: string }
}

/** The official synchronous title service subset. */
interface DirectTitleServiceLike {
  rename(session: unknown, title: string): { readonly title: string; readonly eventSeq: number }
}

export interface DirectSelectedSessionTitleDeps {
  /** Resolved through the existing Direct session-writer Host coupling. */
  readonly titles: DirectTitleServiceLike | undefined
  /** The exact current-or-parked Agent of this application, never an arbitrary
   *  `agents.get` lookup. */
  readonly borrowedAgentFor: (sessionId: string) => DirectSelectedTitleAgentLike | undefined
  /** The live Host registry reads, used only to re-prove the borrowed object. */
  readonly liveAgentFor: (sessionId: string) => DirectSelectedTitleAgentLike | undefined
  readonly liveSessionFor: (sessionId: string) => { readonly id: string } | undefined
  /** The ONE Client-root archive fact. */
  readonly archiveEligibility: (sessionId: string) => 'current' | 'archived' | 'unknown'
}

function isTitleInvalid(error: unknown): boolean {
  try {
    return error instanceof Error && error.name === 'SessionTitleInvalidError'
  } catch {
    return false
  }
}

export class DirectSelectedSessionTitle implements SelectedSessionTitlePort {
  private readonly deps: DirectSelectedSessionTitleDeps

  constructor(deps: DirectSelectedSessionTitleDeps) {
    this.deps = deps
  }

  admitNonCurrent(request: SelectedSessionTitleAdmissionRequest): SelectedSessionTitleAdmission {
    if (this.deps.borrowedAgentFor(request.sessionId) !== undefined) return { kind: 'editable' }
    if (request.formatStatus === 'migration-required') {
      return { kind: 'unavailable', message: DIRECT_TITLE_MIGRATION_NOTICE }
    }
    return { kind: 'open-required', message: DIRECT_OPEN_REQUIRED_NOTICE }
  }

  async renameCurrent(sessionId: string, title: string): Promise<SelectedSessionTitleOutcome> {
    return this.renameExact(sessionId, title)
  }

  async renameNonCurrent(request: SelectedSessionTitleRequest): Promise<SelectedSessionTitleOutcome> {
    if (request.signal?.aborted === true) return { kind: 'stale' }
    const agent = this.deps.borrowedAgentFor(request.sessionId)
    if (agent === undefined) {
      // No exact app-owned current/parked owner: never fall back to an
      // arbitrary registered Agent or to a cold acquisition.
      if (request.formatStatus === 'migration-required') {
        return { kind: 'refused', code: 'session/migration-required', message: DIRECT_TITLE_MIGRATION_NOTICE }
      }
      return { kind: 'open-required', message: DIRECT_OPEN_REQUIRED_NOTICE }
    }
    return this.renameExact(request.sessionId, request.title, agent)
  }

  private async renameExact(
    sessionId: string,
    title: string,
    borrowed?: DirectSelectedTitleAgentLike,
  ): Promise<SelectedSessionTitleOutcome> {
    const agent = borrowed ?? this.deps.borrowedAgentFor(sessionId)
    if (agent === undefined) return { kind: 'open-required', message: DIRECT_OPEN_REQUIRED_NOTICE }
    // Re-prove the exact object identity and liveness in this synchronous cut.
    if (this.deps.liveAgentFor(sessionId) !== agent) return { kind: 'stale' }
    if (this.deps.liveSessionFor(sessionId) !== agent.session) return { kind: 'stale' }
    const archive = this.deps.archiveEligibility(sessionId)
    if (archive === 'archived') {
      return { kind: 'refused', code: 'session/archived', message: 'Archived sessions cannot be renamed' }
    }
    if (archive === 'unknown') {
      return { kind: 'unavailable', message: 'Session archive state is unavailable' }
    }
    const titles = this.deps.titles
    if (titles === undefined) {
      return { kind: 'unavailable', message: 'Renaming is unavailable: this deployment mounts no session-title service' }
    }
    // DISPATCHED: from here on a failure cannot be reported as a proven
    // pre-write refusal (except the official typed invalid-title error).
    try {
      const snapshot = titles.rename(agent.session, title)
      return { kind: 'committed', title: snapshot.title, seq: Number(snapshot.eventSeq) }
    } catch (error) {
      if (isTitleInvalid(error)) {
        return { kind: 'refused', code: 'session/title-invalid', message: safeErrorMessage(error) }
      }
      return { kind: 'indeterminate', message: `title write failed after dispatch: ${safeErrorMessage(error)}` }
    }
  }
}
