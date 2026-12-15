/**
 * The application presentation bridge: composition glue for the Remote
 * presentation reads the composition root consumes.
 *
 * It connects ONLY the Remote presentation source bundle to narrow
 * composition-facing functions. It owns no `TranscriptFolder`, no
 * search/viewport state, no status derivation, no `TuiApp` rendering and no
 * event folding.
 *
 * @module @xmoon76/dsh-pi-tui/app/bootstrap/presentation-bridge
 */

import type { PresentationReadSnapshot } from '../../runtime/presentation-read-port.ts'
import type { RemoteApplicationSources } from '../application-runtime.ts'

/** The transport-neutral `{status, session.id}` live-session facts face. */
export interface LiveSessionFacts {
  readonly status: string
  readonly session: { readonly id: string }
}

/** The scope-checked input for an echo install (the live session subject). */
export interface LiveSessionScopeLike {
  readonly sessionId: string
}

/** The narrow values the presentation bridge composes; one cohesive lifetime. */
export interface PresentationBridgeDeps {
  /** The Remote presentation sources. */
  readonly remoteSources: RemoteApplicationSources
  /** The current owner's session id (the ownership core's authority). */
  readonly currentSessionId: () => string | undefined
}

/** The composition-facing presentation reads the root consumes. */
export interface PresentationBridge {
  /** Remote official jump-loop loadThrough off the exact retained binding. */
  loadThrough(sessionId: string, seq: number, signal?: AbortSignal): Promise<PresentationReadSnapshot | undefined>
  /** The Remote `{status, session.id}` projection (undefined when no owner). */
  remoteLiveSessionFacts(): LiveSessionFacts | undefined
  /** The scope-checked variant used by the echo install. */
  liveSessionFactsFor(scope: LiveSessionScopeLike): LiveSessionFacts | undefined
  /** The official `running` bit of the exact retained binding (Remote). */
  remoteRunningOf(sessionId: string): boolean | undefined
  /** The official whole-log `sessionStats` projection value (Remote; unknown-shaped). */
  sessionStatsProjectionOf(sessionId: string): unknown
  /** The §6.5 transport-identity fence the Remote compositions re-check. */
  remoteTransportFenceOf(sessionId: string): { isCurrent(): boolean }
}

/**
 * Compose the presentation reads over the Remote presentation sources.
 */
export function createPresentationBridge(deps: PresentationBridgeDeps): PresentationBridge {
  const { remoteSources, currentSessionId } = deps

  const loadThrough = async (
    sessionId: string,
    seq: number,
    signal?: AbortSignal,
  ): Promise<PresentationReadSnapshot | undefined> =>
    remoteSources.presentationReader.loadThrough(sessionId, seq, signal)

  const remoteLiveSessionFacts = (): LiveSessionFacts | undefined => {
    const sessionId = currentSessionId()
    if (sessionId === undefined) return undefined
    return {
      status: remoteSources.sessionFacts.running(sessionId) === true ? 'running' : 'idle',
      session: { id: sessionId },
    }
  }

  const liveSessionFactsFor = (scope: LiveSessionScopeLike): LiveSessionFacts | undefined => {
    const facts = remoteLiveSessionFacts()
    return facts !== undefined && facts.session.id === scope.sessionId ? facts : undefined
  }

  const remoteRunningOf = (sessionId: string): boolean | undefined =>
    remoteSources.sessionFacts.running(sessionId)

  const sessionStatsProjectionOf = (sessionId: string): unknown =>
    remoteSources.sessionFacts.sessionStatsProjection(sessionId)

  const remoteTransportFenceOf = (sessionId: string): { isCurrent(): boolean } => {
    const token = remoteSources.sessionFacts.captureTransportToken(sessionId)
    return {
      isCurrent: () => {
        if (token === undefined) return false
        return remoteSources.sessionFacts.isTransportTokenCurrent(sessionId, token)
      },
    }
  }

  return Object.freeze({
    loadThrough,
    remoteLiveSessionFacts,
    liveSessionFactsFor,
    remoteRunningOf,
    sessionStatsProjectionOf,
    remoteTransportFenceOf,
  })
}
