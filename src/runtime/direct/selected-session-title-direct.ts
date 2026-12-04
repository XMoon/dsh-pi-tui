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
  SelectedSessionTitleAuthority,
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
  /** Read the official EXACT live title projection of the admitted Agent.
   *  Undefined is unknown and never a title/absence proof. */
  readonly exactTitleFor: (agent: DirectSelectedTitleAgentLike) => { readonly title: string | null } | undefined
  /** The ONE Client-root archive fact. */
  readonly archiveEligibility: (sessionId: string) => 'current' | 'archived' | 'unknown'
}

interface DirectAuthority extends SelectedSessionTitleAuthority {
  readonly kind: 'current' | 'non-current'
  readonly agent: DirectSelectedTitleAgentLike
  readonly session: { readonly id: string }
}

function directAuthorityOf(
  authority: SelectedSessionTitleAuthority | undefined,
  sessionId: string,
  kind: 'current' | 'non-current',
): DirectAuthority | undefined {
  if (authority === undefined || authority.sessionId !== sessionId || authority.kind !== kind) return undefined
  const candidate = authority as Partial<DirectAuthority>
  if (candidate.agent === undefined || candidate.session === undefined) return undefined
  if (candidate.agent.session.id !== sessionId || candidate.session.id !== sessionId) return undefined
  return candidate as DirectAuthority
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

  private admissionOf(sessionId: string, kind: 'current' | 'non-current'): SelectedSessionTitleAdmission {
    const agent = this.deps.borrowedAgentFor(sessionId)
    if (agent === undefined) {
      return kind === 'current'
        ? { kind: 'unavailable', message: DIRECT_TITLE_UNAVAILABLE_NOTICE }
        : { kind: 'open-required', message: DIRECT_OPEN_REQUIRED_NOTICE }
    }
    if (this.deps.liveAgentFor(sessionId) !== agent
      || this.deps.liveSessionFor(sessionId) !== agent.session) {
      return { kind: 'unavailable', message: DIRECT_TITLE_UNAVAILABLE_NOTICE }
    }
    const archive = this.deps.archiveEligibility(sessionId)
    if (archive !== 'current') {
      return { kind: 'unavailable', message: archive === 'archived' ? 'Archived sessions cannot be renamed' : 'Session archive state is unavailable' }
    }
    if (this.deps.titles === undefined) {
      return { kind: 'unavailable', message: 'Renaming is unavailable: this deployment mounts no session-title service' }
    }
    const authority: DirectAuthority = { kind, sessionId, agent, session: agent.session }
    return { kind: 'editable', authority }
  }

  admitCurrent(sessionId: string): SelectedSessionTitleAdmission {
    return this.admissionOf(sessionId, 'current')
  }

  admitNonCurrent(request: SelectedSessionTitleAdmissionRequest): SelectedSessionTitleAdmission {
    if (this.deps.borrowedAgentFor(request.sessionId) !== undefined) {
      return this.admissionOf(request.sessionId, 'non-current')
    }
    if (request.formatStatus === 'migration-required') {
      return { kind: 'unavailable', message: DIRECT_TITLE_MIGRATION_NOTICE }
    }
    return { kind: 'open-required', message: DIRECT_OPEN_REQUIRED_NOTICE }
  }

  async renameCurrent(
    sessionId: string,
    title: string,
    authority: SelectedSessionTitleAuthority,
    canDispatch?: () => boolean,
    expectedTitle?: string | null,
  ): Promise<SelectedSessionTitleOutcome> {
    if (canDispatch !== undefined && !canDispatch()) return { kind: 'stale' }
    const original = directAuthorityOf(authority, sessionId, 'current')
    if (original === undefined) return { kind: 'stale' }
    return this.renameExact(sessionId, title, original, canDispatch, expectedTitle)
  }

  async renameNonCurrent(
    request: SelectedSessionTitleRequest,
    authority: SelectedSessionTitleAuthority,
  ): Promise<SelectedSessionTitleOutcome> {
    if (request.signal?.aborted === true) return { kind: 'stale' }
    const original = directAuthorityOf(authority, request.sessionId, 'non-current')
    if (original === undefined) return { kind: 'stale' }
    // The original exact parked/current pool membership must still be the same
    // object. A same-id re-registration is a replacement, never this intent.
    if (this.deps.borrowedAgentFor(request.sessionId) !== original.agent) return { kind: 'stale' }
    return this.renameExact(request.sessionId, request.title, original, request.canDispatch, request.expectedTitle)
  }

  private async renameExact(
    sessionId: string,
    title: string,
    authority: DirectAuthority,
    canDispatch?: () => boolean,
    expectedTitle?: string | null,
  ): Promise<SelectedSessionTitleOutcome> {
    const agent = authority.agent
    // Re-prove the exact object identity and liveness in this synchronous cut.
    if (this.deps.liveAgentFor(sessionId) !== agent) return { kind: 'stale' }
    if (this.deps.liveSessionFor(sessionId) !== agent.session) return { kind: 'stale' }
    if (this.deps.borrowedAgentFor(sessionId) !== agent) return { kind: 'stale' }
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
    if (canDispatch !== undefined && !canDispatch()) return { kind: 'stale' }
    if (expectedTitle !== undefined) {
      const exact = this.deps.exactTitleFor(agent)
      if (exact === undefined || !Object.is(exact.title, expectedTitle)) return { kind: 'stale' }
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
