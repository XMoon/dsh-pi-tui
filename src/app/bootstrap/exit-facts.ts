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
    const transportToken = sources.remote?.captureTransportToken(live?.sessionId ?? SESSIONLESS_TRANSPORT_SENTINEL)
    const base = {
      scope,
      live,
      shellRunning,
      transportToken,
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
    if (facts === undefined) return { ...base, activity: 'unknown' as ExitSessionActivity }
    if (!facts.isTransportTokenCurrent(live.sessionId, transportToken)) {
      return { ...base, activity: 'unknown' as ExitSessionActivity }
    }
    const running = facts.running(live.sessionId)
    return {
      ...base,
      activity: running === true ? 'working' as ExitSessionActivity : running === false ? 'idle' as ExitSessionActivity : 'unknown' as ExitSessionActivity,
    }
  }

  return {
    currentBackend: sources.backend,
    capture,
    isScopeCurrent: (scope: SessionScope, transportToken: unknown): boolean => {
      if (!sources.scopes.isCurrent(scope)) return false
      const facts = sources.remote
      if (facts === undefined) return false
      return facts.isTransportTokenCurrent(scope.sessionId ?? SESSIONLESS_TRANSPORT_SENTINEL, transportToken)
    },
  }
}
