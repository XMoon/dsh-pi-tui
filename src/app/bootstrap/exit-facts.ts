/**
 * The LIVE exit-intent facts.
 *
 * Extracted from the composition root so the exact source -> decision chain is
 * testable without a Cordis context: ONE synchronous capture of the full
 * Session scope (the SESSIONLESS generation included), the exact Remote
 * transport identity and the authoritative activity, plus the currentness read
 * the coordinator consumes at every confirmation.
 *
 * @module @xmoon76/dsh-pi-tui/app/bootstrap/exit-facts
 */

import type { ExitBackendKind, ExitSessionActivity } from '../../domain/command/policy.ts'
import type { SessionScope, SessionScopeAuthority } from '../session/scope.ts'
import type { ExitIntentFacts } from './exit-intent.ts'

/** The Remote transport read (the official Session facts port). */
export interface ExitIntentRemoteFacts {
  /** The official `SessionSnapshot.running` of the exact retained binding. */
  running(sessionId: string): boolean | undefined
  /** The official Connection-generation + exact-binding identity snapshot. */
  captureTransportToken(sessionId: string): unknown
  /** Whether the captured transport identity is still the live one. */
  isTransportTokenCurrent(sessionId: string, token: unknown): boolean
}

/** The active side conversation captured beside the main Session scope. */
export interface ExitIntentSideSnapshot {
  readonly ref: {
    readonly sideSessionId: string
    readonly parentSessionId: string
    readonly viewerGeneration: number
  }
  readonly running: boolean | undefined
  readonly transportToken?: unknown
}

/** The narrow composition seams the facts read. */
export interface ExitIntentFactSources {
  /** The backend selected for THIS process (always `'daemon'`). */
  backend(): ExitBackendKind
  /** The ONE session scope authority (capture + currentness). */
  scopes: Pick<SessionScopeAuthority, 'capture' | 'captureLive' | 'isCurrent'>
  /** Whether a submission admission currently holds the composer. */
  admissionPending(): boolean
  /** Whether an independent user-shell run is in flight. */
  shellRunning(): boolean
  /** The official Session facts (undefined = not observable). */
  remote?: ExitIntentRemoteFacts
  /** The active Side conversation's own identity and authoritative running
   *  fact (the exit decision is the union of Main and Side). */
  side?: {
    capture(): ExitIntentSideSnapshot | undefined
    isCurrent(snapshot: ExitIntentSideSnapshot): boolean
  }
}

/** The Remote Side identity/activity reads the exit facts capture. */
export interface RemoteSideExitFactReads {
  readonly activeRef: () => ExitIntentSideSnapshot['ref'] | undefined
  /** The authoritative retained-binding running fact; `undefined` means
   *  unobservable and must remain `undefined` (never a cached idle guess). */
  readonly running: (sessionId: string) => boolean | undefined
  readonly captureTransportToken: (sessionId: string) => unknown
  readonly isTransportTokenCurrent: (sessionId: string, token: unknown) => boolean
}

/** Build the Side fact adapter for Remote exit intent without collapsing an
 *  unobservable running bit into a local cached boolean. */
export function createRemoteSideExitFacts(
  reads: RemoteSideExitFactReads,
): NonNullable<ExitIntentFactSources['side']> {
  return {
    capture: () => {
      const ref = reads.activeRef()
      if (ref === undefined) return undefined
      return {
        ref,
        running: reads.running(ref.sideSessionId),
        transportToken: reads.captureTransportToken(ref.sideSessionId),
      }
    },
    isCurrent: (snapshot) => {
      const ref = reads.activeRef()
      return ref !== undefined
        && ref.sideSessionId === snapshot.ref.sideSessionId
        && ref.viewerGeneration === snapshot.ref.viewerGeneration
        && reads.isTransportTokenCurrent(snapshot.ref.sideSessionId, snapshot.transportToken) === true
    },
  }
}

const SESSIONLESS_TRANSPORT_SENTINEL = ''

/**
 * Build the ONE live fact source over the composition seams.
 */
export function createExitIntentFacts(sources: ExitIntentFactSources): ExitIntentFacts {
  const capture = (): ReturnType<ExitIntentFacts['capture']> => {
    const live = sources.scopes.captureLive()
    const scope = live ?? sources.scopes.capture()
    const shellRunning = sources.shellRunning()
    const side = sources.side?.capture()
    const transportToken = sources.remote?.captureTransportToken(live?.sessionId ?? SESSIONLESS_TRANSPORT_SENTINEL)
    const base = {
      scope,
      live,
      shellRunning,
      transportToken,
      ...(side === undefined ? {} : { side }),
    }
    if (live === undefined) {
      return {
        ...base,
        activity: sources.admissionPending() ? 'working' as ExitSessionActivity : 'idle' as ExitSessionActivity,
      }
    }
    if (sources.admissionPending() || shellRunning) {
      return { ...base, activity: 'working' as ExitSessionActivity }
    }
    const facts = sources.remote
    if (facts === undefined) {
      return {
        ...base,
        activity: side?.running === true ? 'working' as ExitSessionActivity : 'unknown' as ExitSessionActivity,
      }
    }
    if (!facts.isTransportTokenCurrent(live.sessionId, transportToken)) {
      return { ...base, activity: 'unknown' as ExitSessionActivity }
    }
    const running = facts.running(live.sessionId)
    const mainActivity: ExitSessionActivity = running === true
      ? 'working'
      : running === false ? 'idle' : 'unknown'
    if (side === undefined) return { ...base, activity: mainActivity }
    if (side.running === true) return { ...base, activity: 'working' }
    if (mainActivity === 'working') return { ...base, activity: 'working' }
    if (side.running === false && mainActivity === 'idle') return { ...base, activity: 'idle' }
    return {
      ...base,
      activity: 'unknown' as ExitSessionActivity,
    }
  }

  return {
    currentBackend: sources.backend,
    capture,
    isScopeCurrent: (scope: SessionScope, transportToken: unknown, side?: ExitIntentSideSnapshot): boolean => {
      if (!sources.scopes.isCurrent(scope)) return false
      const facts = sources.remote
      if (facts === undefined) return false
      if (!facts.isTransportTokenCurrent(scope.sessionId ?? SESSIONLESS_TRANSPORT_SENTINEL, transportToken)) return false
      if (side !== undefined && sources.side?.isCurrent(side) !== true) return false
      return true
    },
  }
}
